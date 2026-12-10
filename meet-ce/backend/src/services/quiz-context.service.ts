import type { MeetRoomMemberTokenMetadata } from '@openvidu-meet/typings';
import { MeetRoomMemberRole } from '@openvidu-meet/typings';
import { createHash, randomBytes } from 'crypto';
import { inject, injectable } from 'inversify';
import type { ParticipantInfo } from 'livekit-server-sdk';
import { z } from 'zod';
import { MeetParticipantHelper } from '../helpers/participant.helper.js';
import { RoomMemberAccessDenied, validateCurrentRoomMember } from '../helpers/room-member-access.helper.js';
import { OpenViduMeetError } from '../models/error.model.js';
import { LiveKitService } from './livekit.service.js';
import { PluginActivationService } from './plugin-activation.service.js';
import { QuizRosterVersionService } from './quiz-roster-version.service.js';
import { RedisService } from './redis.service.js';
import { TokenService } from './token.service.js';

const grantSchema = z
	.object({
		roomId: z.string().min(1),
		callId: z.string().min(1),
		activationId: z.uuid(),
		participantIdentity: z.string().min(1),
		subjectId: z.string().min(1),
		expiresAt: z.number(),
		iat: z.number(),
		memberId: z.string().optional(),
		userId: z.string().optional()
	})
	.strict();
type Grant = z.infer<typeof grantSchema>;
export const quizDenied = () =>
	new OpenViduMeetError('Forbidden', 'Quiz identification or current access required', 403);
export const quizUnavailable = () =>
	new OpenViduMeetError('Service Unavailable', 'Quiz host authority unavailable', 503);
const invalidGrant = () => new OpenViduMeetError('Unauthorized', 'Invalid or expired Quiz grant', 401);
const foreignBinding = () => new OpenViduMeetError('Not Found', 'Quiz call binding not found', 404);
const hash = (value: string) => createHash('sha256').update(value).digest('base64url');

@injectable()
export class QuizContextService {
	constructor(
		@inject(TokenService) private readonly tokens: TokenService,
		@inject(LiveKitService) private readonly livekit: LiveKitService,
		@inject(PluginActivationService) private readonly activations: PluginActivationService,
		@inject(RedisService) private readonly redis: RedisService,
		@inject(QuizRosterVersionService) private readonly versions: QuizRosterVersionService
	) {}

	async launch(roomId: string, activationId: string, roomMemberToken: string) {
		let claims;
		let metadata: MeetRoomMemberTokenMetadata;

		try {
			claims = await this.tokens.verifyToken(roomMemberToken);
			metadata = this.tokens.parseRoomMemberTokenMetadata(claims.metadata!);
		} catch {
			throw invalidGrant();
		}

		if (metadata.roomId !== roomId) throw foreignBinding();

		if (!claims.sub || !claims.exp || !metadata.permissions.meetingJoin) throw quizDenied();

		await this.validateAccess(metadata, claims.sub);
		const room = await this.livekit.getRoom(roomId);
		await this.activations.requireActiveQuiz(room.sid, activationId);
		const participant = await this.currentParticipant(roomId, claims.sub);
		const current = await this.eligible(room.sid, roomId, participant);

		if (!current || current.subjectId !== this.subject(room.sid, metadata)) throw quizDenied();

		await this.requireCall(roomId, room.sid);
		const expiresAt = Math.min(Date.now() + 300_000, claims.exp * 1000);

		if (expiresAt <= Date.now()) throw invalidGrant();

		const grant: Grant = {
			roomId,
			callId: room.sid,
			activationId,
			participantIdentity: claims.sub,
			subjectId: current.subjectId,
			expiresAt,
			iat: metadata.iat,
			...(metadata.memberId && { memberId: metadata.memberId }),
			...(metadata.userId && { userId: metadata.userId })
		};
		const accessToken = randomBytes(32).toString('base64url');
		const ttl = expiresAt - Date.now();

		if (ttl <= 0) throw invalidGrant();

		if (!(await this.redis.setIfNotExists(this.key(accessToken), JSON.stringify(grant), ttl))) {
			throw quizUnavailable();
		}

		return {
			schemaVersion: 1,
			launchParams: {
				call: { id: room.sid },
				user: {
					id: current.subjectId,
					displayName: participant.name || current.subjectId,
					isGuest: !metadata.userId
				},
				session: { id: participant.identity }
			},
			activationId,
			roomId,
			runtimeCallId: room.sid,
			subjectId: current.subjectId,
			permissions: this.permissions(current.role),
			apiBaseUrl: '/apps/plugin-quiz/api/v1',
			accessToken,
			expiresAt: new Date(expiresAt).toISOString()
		};
	}

	async verify(accessToken: string, activationId: string) {
		const stored = await this.redis.get(this.key(accessToken));

		if (!stored) throw invalidGrant();

		const grant = grantSchema.parse(JSON.parse(stored));

		if (grant.expiresAt <= Date.now()) throw invalidGrant();

		if (grant.activationId !== activationId) throw foreignBinding();

		await this.requireCall(grant.roomId, grant.callId);
		await this.activations.requireActiveQuiz(grant.callId, activationId);
		await this.validateAccess(grant, grant.participantIdentity);
		const participant = await this.currentParticipant(grant.roomId, grant.participantIdentity);
		const current = await this.eligible(grant.callId, grant.roomId, participant);

		if (!current || current.subjectId !== grant.subjectId) throw quizDenied();

		await this.requireCall(grant.roomId, grant.callId);

		if (grant.expiresAt <= Date.now()) throw invalidGrant();

		return {
			activationId,
			callId: grant.callId,
			roomId: grant.roomId,
			subjectId: current.subjectId,
			pluginId: 'quiz',
			participantIdentity: participant.identity,
			role: current.role,
			permissions: this.permissions(current.role),
			expiresAt: new Date(grant.expiresAt).toISOString(),
			identified: true
		};
	}

	async roster(roomId: string, callId: string) {
		const version = await this.versions.reserve(callId);
		await this.requireCall(roomId, callId);
		const capturedAt = new Date().toISOString();
		const participants = await this.livekit.listStandardParticipants(roomId);
		const members = [];

		for (const participant of participants) {
			const member = await this.eligible(callId, roomId, participant);

			if (member) members.push(member);
		}

		await this.requireCall(roomId, callId);

		if (members.length > 10_000) throw quizUnavailable();

		return {
			roomId,
			callId,
			capturedAt,
			version,
			members: members.sort((a, b) => a.subjectId.localeCompare(b.subjectId))
		};
	}

	async lifecycle(callId: string, roomId?: string) {
		// A successful FULL lookup is required. No activation/Redis/browser dependency, no swallowed errors.
		const rooms = await this.livekit.listRooms();

		if (!Array.isArray(rooms) || rooms.some((room) => !room.sid || !room.name)) throw quizUnavailable();

		const room = rooms.find((room) => room.sid === callId);

		if (room && roomId && room.name !== roomId) throw foreignBinding();

		return {
			roomId: room?.name ?? roomId ?? null,
			callId,
			state: room ? 'ACTIVE' : 'ENDED',
			observedAt: new Date().toISOString(),
			endedAt: null
		};
	}

	private async requireCall(roomId: string, callId: string) {
		if ((await this.livekit.getRoom(roomId)).sid !== callId) throw foreignBinding();
	}

	private async currentParticipant(roomId: string, identity: string) {
		try {
			const participant = await this.livekit.getParticipant(roomId, identity);

			if (!this.livekit.isStandardParticipant(participant)) throw quizDenied();

			return participant;
		} catch (error) {
			if (error instanceof OpenViduMeetError && error.statusCode === 404) throw quizDenied();

			throw error;
		}
	}

	private async eligible(callId: string, roomId: string, participant: ParticipantInfo) {
		let metadata;

		try {
			metadata = MeetParticipantHelper.parseOwnMeetingMetadata(participant);
		} catch {
			return null;
		}

		if (metadata.roomId !== roomId || !metadata.permissions.meetingJoin || (!metadata.userId && !metadata.memberId))
			return null;

		try {
			await this.validateAccess(metadata, participant.identity);
		} catch (error) {
			if (error instanceof OpenViduMeetError && error.statusCode === 403) return null;

			throw error;
		}

		return {
			subjectId: this.subject(callId, metadata),
			participantIdentity: participant.identity,
			role: MeetParticipantHelper.extractRole(participant)
		};
	}

	private async validateAccess(metadata: Parameters<typeof validateCurrentRoomMember>[0], identity: string) {
		try {
			await validateCurrentRoomMember(metadata, identity);
		} catch (error) {
			if (error instanceof RoomMemberAccessDenied) throw quizDenied();

			throw error;
		}
	}

	private subject(callId: string, metadata: { userId?: string; memberId?: string }) {
		if (!metadata.userId && !metadata.memberId) throw quizDenied();

		return (
			'quiz:' +
			hash(JSON.stringify([callId, metadata.userId ? 'account' : 'guest', metadata.userId ?? metadata.memberId]))
		);
	}

	private permissions(role: MeetRoomMemberRole) {
		return role === MeetRoomMemberRole.MODERATOR
			? ['quiz:read', 'quiz:answer', 'quiz:manage']
			: ['quiz:read', 'quiz:answer'];
	}

	private key(token: string) {
		return 'quiz:grant:' + hash(token);
	}
}

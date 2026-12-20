import type { MeetRoomMemberTokenMetadata } from '@openvidu-meet/typings';
import { createHash, randomBytes } from 'crypto';
import { inject, injectable, LazyServiceIdentifier } from 'inversify';
import type { ParticipantInfo } from 'livekit-server-sdk';
import { z } from 'zod';
import { MeetParticipantHelper } from '../helpers/participant.helper.js';
import {
	RoomMemberAccessDenied,
	validateCurrentRoomMember,
	type RoomMemberAccess
} from '../helpers/room-member-access.helper.js';
import { OpenViduMeetError } from '../models/error.model.js';
import { LiveKitService } from './livekit.service.js';
import { PluginActivationService } from './plugin-activation.service.js';
import { PluginRosterVersionService } from './plugin-roster-version.service.js';
import { RedisService } from './redis.service.js';
import { PluginServiceAuthService, type PluginIntegration } from './plugin-service-auth.service.js';
import { TokenService } from './token.service.js';

const grantSchema = z
	.object({
		roomId: z.string().min(1),
		callId: z.string().min(1),
		activationId: z.uuid(),
		pluginId: z.string().min(1),
		pluginVersion: z.string().min(1),
		registryId: z.string().min(1),
		audience: z.string().min(1),
		participantIdentity: z.string().min(1),
		subjectId: z.string().min(1),
		expiresAt: z.number(),
		iat: z.number(),
		memberId: z.string().optional(),
		userId: z.string().optional()
	})
	.strict();
type Grant = z.infer<typeof grantSchema>;
export const pluginDenied = () => new OpenViduMeetError('Forbidden', 'Current platform access required', 403);
export const pluginUnavailable = () =>
	new OpenViduMeetError('Service Unavailable', 'Plugin authority unavailable', 503);
const invalidGrant = () => new OpenViduMeetError('Unauthorized', 'Invalid or expired plugin grant', 401);
const foreignBinding = () => new OpenViduMeetError('Not Found', 'Plugin call binding not found', 404);
const hash = (value: string) => createHash('sha256').update(value).digest('base64url');

// Resolve from the version selected at activation. Never use a browser-supplied URL.
function registeredApi(ui: { url: string } | null): string {
	try {
		if (!ui) throw pluginUnavailable();

		const entry = new URL(ui.url);
		const api = new URL('api/v1', entry);

		if (
			entry.protocol !== 'https:' ||
			entry.username ||
			entry.password ||
			entry.href !== ui.url ||
			api.href.length > 2048 ||
			/[\\%\s]/.test(api.href)
		)
			throw pluginUnavailable();

		return api.href;
	} catch {
		throw pluginUnavailable();
	}
}

@injectable()
export class PluginContextService {
	constructor(
		@inject(TokenService) private readonly tokens: TokenService,
		@inject(LiveKitService) private readonly livekit: LiveKitService,
		@inject(PluginActivationService) private readonly activations: PluginActivationService,
		@inject(RedisService) private readonly redis: RedisService,
		@inject(PluginRosterVersionService) private readonly versions: PluginRosterVersionService,
		@inject(new LazyServiceIdentifier(() => PluginServiceAuthService))
		private readonly services: Pick<PluginServiceAuthService, 'get'>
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

		if (!claims.sub || !claims.exp || !metadata.permissions.meetingJoin) throw pluginDenied();

		await this.validateAccess(metadata, claims.sub);
		const room = await this.livekit.getRoom(roomId);
		const registration = await this.activations.requireActivePlugin(room.sid, activationId);
		const integration = this.services.get(registration.pluginId);

		if (!integration.scopes.includes('grant.verify')) throw pluginDenied();

		const apiBaseUrl = registeredApi(registration.ui);

		const participant = await this.currentParticipant(roomId, claims.sub);
		const current = await this.member(registration.pluginId, room.sid, roomId, participant);

		if (!current || current.subjectId !== this.subject(registration.pluginId, room.sid, metadata, claims.sub))
			throw pluginDenied();

		await this.requireCall(roomId, room.sid);
		const expiresAt = Math.min(Date.now() + 300_000, claims.exp * 1000);

		if (expiresAt <= Date.now()) throw invalidGrant();

		const grant: Grant = {
			pluginId: registration.pluginId,
			pluginVersion: registration.pluginVersion,
			registryId: registration.registryId,
			audience: apiBaseUrl,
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
			throw pluginUnavailable();
		}

		return {
			schemaVersion: 2,
			pluginId: registration.pluginId,
			activationId,
			roomId,
			runtimeCallId: room.sid,
			...current,
			apiBaseUrl,
			accessToken,
			expiresAt: new Date(expiresAt).toISOString()
		};
	}

	async verify(accessToken: string, activationId: string, service: PluginIntegration) {
		const stored = await this.redis.get(this.key(accessToken));

		if (!stored) throw invalidGrant();

		const grant = grantSchema.parse(JSON.parse(stored));

		if (grant.expiresAt <= Date.now()) throw invalidGrant();

		if (grant.activationId !== activationId || grant.pluginId !== service.pluginId) throw foreignBinding();

		const activation = await this.activations.requireActivePlugin(grant.callId, activationId);

		if (
			activation.pluginId !== grant.pluginId ||
			registeredApi(activation.ui) !== grant.audience ||
			activation.pluginVersion !== grant.pluginVersion ||
			activation.registryId !== grant.registryId
		)
			throw foreignBinding();

		const participant = await this.currentParticipant(grant.roomId, grant.participantIdentity);
		const current = await this.member(service.pluginId, grant.callId, grant.roomId, participant, grant);

		if (!current || current.subjectId !== grant.subjectId) throw pluginDenied();

		// Check AFTER membership: a replaced room cannot recover its old unique LiveKit SID.
		// This binds the observed participant to the issued call without a redundant earlier RPC.
		await this.requireCall(grant.roomId, grant.callId);

		if (grant.expiresAt <= Date.now()) throw invalidGrant();

		return {
			schemaVersion: 2,
			pluginId: service.pluginId,
			activationId,
			roomId: grant.roomId,
			runtimeCallId: grant.callId,
			...current,
			audience: grant.audience,
			scopes: ['plugin.api'],
			expiresAt: new Date(grant.expiresAt).toISOString(),
			checkedAt: new Date().toISOString()
		};
	}

	async roster(activationId: string, service: PluginIntegration) {
		const activation = await this.activations.serviceActivation(activationId, service.pluginId, true);
		const callId = activation.callId;
		const room = (await this.rooms()).find((value) => value.sid === callId);

		if (!room) throw foreignBinding();

		const roomId = room.name;
		const version = await this.versions.reserve(callId);
		await this.requireCall(roomId, callId);
		const capturedAt = new Date().toISOString();
		const participants = await this.livekit.listStandardParticipants(roomId);
		const members = [];

		for (const participant of participants) {
			const member = await this.member(service.pluginId, callId, roomId, participant);

			if (member) members.push(member);
		}

		await this.requireCall(roomId, callId);

		if (members.length > 10_000) throw pluginUnavailable();

		return {
			schemaVersion: 2,
			pluginId: service.pluginId,
			activationId,
			roomId,
			runtimeCallId: callId,
			observedAt: new Date().toISOString(),
			capturedAt,
			version,
			members: members.sort((a, b) => a.subjectId.localeCompare(b.subjectId))
		};
	}

	async lifecycle(activationId: string, service: PluginIntegration) {
		const activation = await this.activations.serviceActivation(activationId, service.pluginId, false);
		const rooms = await this.rooms();
		const room = rooms.find((value) => value.sid === activation.callId);
		return {
			schemaVersion: 2,
			pluginId: service.pluginId,
			activationId,
			runtimeCallId: activation.callId,
			roomId: room?.name ?? null,
			state: room ? 'ACTIVE' : 'ENDED',
			observedAt: new Date().toISOString(),
			endedAt: null
		};
	}

	private async rooms() {
		const rooms = await this.livekit.listRooms();

		if (!Array.isArray(rooms) || rooms.some((room) => !room.sid || !room.name)) throw pluginUnavailable();

		return rooms;
	}

	private async requireCall(roomId: string, callId: string) {
		if ((await this.livekit.getRoom(roomId)).sid !== callId) throw foreignBinding();
	}

	private async currentParticipant(roomId: string, identity: string) {
		try {
			const participant = await this.livekit.getParticipant(roomId, identity);

			if (!this.livekit.isStandardParticipant(participant)) throw pluginDenied();

			return participant;
		} catch (error) {
			if (error instanceof OpenViduMeetError && error.statusCode === 404) throw pluginDenied();

			throw error;
		}
	}

	private async member(
		pluginId: string,
		callId: string,
		roomId: string,
		participant: ParticipantInfo,
		original?: RoomMemberAccess
	) {
		let metadata;

		try {
			metadata = MeetParticipantHelper.parseOwnMeetingMetadata(participant);
		} catch {
			return null;
		}

		if (metadata.roomId !== roomId || !metadata.permissions.meetingJoin) return null;

		try {
			if (
				original &&
				original.roomId === metadata.roomId &&
				original.memberId === metadata.memberId &&
				original.userId === metadata.userId
			) {
				// The same current epochs/revocation record must accept BOTH issuance times.
				// Validate the older time once; nothing is cached beyond this request.
				await this.validateAccess(
					{ ...metadata, iat: Math.min(original.iat, metadata.iat) },
					participant.identity
				);
			} else {
				if (original) await this.validateAccess(original, participant.identity);

				await this.validateAccess(metadata, participant.identity);
			}
		} catch (error) {
			if (error instanceof OpenViduMeetError && error.statusCode === 403) return null;

			throw error;
		}

		return {
			subjectId: this.subject(pluginId, callId, metadata, participant.identity),
			session: { id: participant.identity },
			identity: { kind: this.identityKind(metadata), identified: !!(metadata.userId || metadata.memberId) },
			platformRole: MeetParticipantHelper.extractRole(participant),
			platformPermissions: { ...metadata.permissions }
		};
	}

	private async validateAccess(metadata: Parameters<typeof validateCurrentRoomMember>[0], identity: string) {
		try {
			await validateCurrentRoomMember(metadata, identity);
		} catch (error) {
			if (error instanceof RoomMemberAccessDenied) throw pluginDenied();

			throw error;
		}
	}

	private identityKind(metadata: { userId?: string; memberId?: string }): 'account' | 'personal-member' | 'session' {
		return metadata.userId ? 'account' : metadata.memberId ? 'personal-member' : 'session';
	}

	private subject(
		pluginId: string,
		callId: string,
		metadata: { userId?: string; memberId?: string },
		session: string
	) {
		return (
			'ps1:' +
			hash(
				JSON.stringify([
					'plugin-subject-v1',
					pluginId,
					callId,
					this.identityKind(metadata),
					metadata.userId ?? metadata.memberId ?? session
				])
			)
		);
	}

	private key(token: string) {
		return 'plugin:grant:v2:' + hash(token);
	}
}

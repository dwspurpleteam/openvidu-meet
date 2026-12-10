import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { MEET_PERMISSION_KEYS, MeetRoomMemberUIBadge } from '@openvidu-meet/typings';
import type { MeetRoomMemberTokenMetadata, MeetRoomMemberPermissions } from '@openvidu-meet/typings';
import { ParticipantInfo, Room, AccessToken } from 'livekit-server-sdk';
import express from 'express';
import request from 'supertest';
import { container } from '../../../src/config/dependency-injector.config.js';
import { MEET_ENV } from '../../../src/environment.js';
import { OpenViduMeetError } from '../../../src/models/error.model.js';
import { RoomRepository } from '../../../src/repositories/room.repository.js';
import { RoomMemberRepository } from '../../../src/repositories/room-member.repository.js';
import { ParticipantTokenRevocationService } from '../../../src/services/participant-token-revocation.service.js';
import { UserService } from '../../../src/services/user.service.js';
import { TokenService } from '../../../src/services/token.service.js';
import { LoggerService } from '../../../src/services/logger.service.js';
import { QuizContextService } from '../../../src/services/quiz-context.service.js';
import { QuizServiceAuthService } from '../../../src/services/quiz-service-auth.service.js';
import { quizLaunchRouter, quizServiceRouter } from '../../../src/routes/quiz-context.routes.js';

const activationId = '799f032c-0260-4b80-b9ad-7b05ab39a2cb';
const otherActivation = '799f032c-0260-4b80-b9ad-7b05ab39a2cc';
const roomId = 'room-1',
	callId = 'RM_current';
const permissions = Object.fromEntries(
	MEET_PERMISSION_KEYS.map((key) => [key, true])
) as unknown as MeetRoomMemberPermissions;
const logger = { debug: jest.fn(), error: jest.fn(), warn: jest.fn() } as unknown as LoggerService;

describe('Quiz host authority', () => {
	let service: QuizContextService;
	let tokens: TokenService;
	let metadata: MeetRoomMemberTokenMetadata;
	let participant: ParticipantInfo;
	let rooms: Room[];
	let stored: Map<string, string>;
	let revoked: boolean, missing: boolean, unavailable: boolean, active: boolean;
	let roomEpoch: number, memberEpoch: number, userEpoch: number;
	let members: ParticipantInfo[];
	let deps: ConstructorParameters<typeof QuizContextService>;
	let version: number;
	beforeEach(() => {
		revoked = missing = unavailable = false;
		active = true;
		roomEpoch = memberEpoch = userEpoch = 0;
		version = 0;
		metadata = {
			roomId,
			userId: 'account',
			memberId: 'account',
			iat: Date.now(),
			permissions,
			badge: MeetRoomMemberUIBadge.MODERATOR
		} as MeetRoomMemberTokenMetadata;
		participant = new ParticipantInfo({
			identity: 'account',
			name: 'Account',
			kind: 0,
			metadata: JSON.stringify(metadata)
		});
		members = [participant];
		rooms = [new Room({ sid: callId, name: roomId })];
		stored = new Map();
		tokens = new TokenService(logger);
		const redis = {
			get: async (key: string) => {
				if (unavailable) throw new Error('dependency secret');
				return stored.get(key) ?? null;
			},
			setIfNotExists: async (key: string, value: string) => {
				if (unavailable) throw new Error('redis');
				stored.set(key, value);
				return true;
			}
		};
		deps = [
			tokens,
			{
				getRoom: async () => {
					if (unavailable) throw new Error('livekit');
					return rooms[0];
				},
				getParticipant: async () => {
					if (missing) throw new OpenViduMeetError('Not Found', 'missing', 404);
					return participant;
				},
				listStandardParticipants: async () => members.filter((p) => p.kind === 0),
				isStandardParticipant: (p: ParticipantInfo) => p.kind === 0,
				listRooms: async () => {
					if (unavailable) throw new Error('livekit');
					return rooms;
				}
			},
			{
				requireActiveQuiz: async (_call: string, id: string) => {
					if (!active || id !== activationId) throw new OpenViduMeetError('Not Found', 'foreign', 404);
				}
			},
			redis,
			{ reserve: async () => ++version }
		] as unknown as ConstructorParameters<typeof QuizContextService>;
		service = new QuizContextService(...deps);
		const original = container.get.bind(container);
		jest.spyOn(container, 'get').mockImplementation(((key: unknown) => {
			if (key === RoomRepository)
				return {
					findByRoomId: async () => {
						if (unavailable) throw new Error('mongo');
						return { rolesUpdatedAt: roomEpoch };
					}
				};
			if (key === RoomMemberRepository)
				return { findByRoomAndMemberId: async () => ({ permissionsUpdatedAt: memberEpoch }) };
			if (key === UserService) return { getUser: async () => ({ roleUpdatedAt: userEpoch }) };
			if (key === ParticipantTokenRevocationService) return { isRevoked: async () => revoked };
			if (key === QuizContextService) return service;
			if (key === QuizServiceAuthService)
				return {
					validate: (key: unknown) => {
						if (key !== 'test-service-key') throw new OpenViduMeetError('Unauthorized', 'wrong', 401);
					}
				};
			return original(key as never);
		}) as typeof container.get);
	});
	afterEach(() => {
		jest.restoreAllMocks();
	});
	const signed = (metadata: MeetRoomMemberTokenMetadata, ttl = 120) =>
		new AccessToken(MEET_ENV.LIVEKIT_API_KEY, MEET_ENV.LIVEKIT_API_SECRET, {
			identity: 'account',
			ttl,
			metadata: JSON.stringify(metadata)
		}).toJwt();
	const app = () => express().use(express.json()).use('/rooms', quizLaunchRouter).use('/quiz', quizServiceRouter);
	const issue = async () => service.launch(roomId, activationId, await signed(metadata));

	it('issues 256 bit grant, caps session TTL, stores only hash/context, verifies current permissions', async () => {
		const launch = await issue();
		expect(launch.accessToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(Date.parse(launch.expiresAt) - Date.now()).toBeLessThanOrEqual(120_000);
		expect(JSON.stringify([...stored])).not.toContain(launch.accessToken);
		expect(launch.launchParams.call.id).toBe(callId);
		expect(launch.launchParams.session.id).toBe(participant.identity);
		const verified = await service.verify(launch.accessToken, activationId);
		expect(verified).toMatchObject({ subjectId: launch.subjectId, role: 'moderator', identified: true });
		expect(verified.permissions).toContain('quiz:manage');
		metadata.badge = MeetRoomMemberUIBadge.OTHER;
		participant.metadata = JSON.stringify(metadata);
		expect((await service.verify(launch.accessToken, activationId)).permissions).not.toContain('quiz:manage');
		expect(
			Date.parse((await service.launch(roomId, activationId, await signed(metadata, 3600))).expiresAt) -
				Date.now()
		).toBeLessThanOrEqual(300_000);
	});
	it('rejects unknown, expired and foreign grants', async () => {
		await expect(service.verify('a'.repeat(43), activationId)).rejects.toMatchObject({ statusCode: 401 });
		const launch = await issue();
		await expect(service.verify(launch.accessToken, otherActivation)).rejects.toMatchObject({ statusCode: 404 });
		const [key, value] = [...stored][0];
		stored.set(key, JSON.stringify({ ...JSON.parse(value), expiresAt: 1 }));
		await expect(service.verify(launch.accessToken, activationId)).rejects.toMatchObject({ statusCode: 401 });
	});
	it.each(['revocation', 'room permissions', 'member permissions', 'user role', 'membership', 'activation', 'call'])(
		'rechecks %s on every verify',
		async (change) => {
			const launch = await issue();
			if (change === 'revocation') revoked = true;
			if (change === 'room permissions') roomEpoch = metadata.iat + 1;
			if (change === 'member permissions') memberEpoch = metadata.iat + 1;
			if (change === 'user role') userEpoch = metadata.iat + 1;
			if (change === 'membership') missing = true;
			if (change === 'activation') active = false;
			if (change === 'call') rooms[0].sid = 'RM_new';
			await expect(service.verify(launch.accessToken, activationId)).rejects.toMatchObject({
				statusCode: ['activation', 'call'].includes(change) ? 404 : 403
			});
		}
	);
	it('rejects foreign room/activation and anonymous participants, accepts identified personal guests', async () => {
		await expect(service.launch('other-room', activationId, await signed(metadata))).rejects.toMatchObject({
			statusCode: 404
		});
		await expect(service.launch(roomId, otherActivation, await signed(metadata))).rejects.toMatchObject({
			statusCode: 404
		});
		delete metadata.userId;
		delete metadata.memberId;
		participant.metadata = JSON.stringify(metadata);
		await expect(issue()).rejects.toMatchObject({ statusCode: 403 });
		metadata.memberId = 'personal-link';
		participant.metadata = JSON.stringify(metadata);
		const guest = await issue();
		expect(guest.launchParams.user.isGuest).toBe(true);
		expect((await issue()).subjectId).toBe(guest.subjectId);
	});
	it('keeps subject across token refresh and service restart; scopes it to call', async () => {
		const first = await issue();
		metadata.iat += 1;
		participant.metadata = JSON.stringify(metadata);
		service = new QuizContextService(...deps);
		expect((await issue()).subjectId).toBe(first.subjectId);
		rooms[0].sid = 'RM_new';
		expect((await issue()).subjectId).not.toBe(first.subjectId);
	});
	it('filters anonymous, foreign metadata, revoked and service identities from full roster', async () => {
		members.push(
			new ParticipantInfo({
				identity: 'anonymous',
				kind: 0,
				metadata: JSON.stringify({ ...metadata, memberId: undefined, userId: undefined })
			}),
			new ParticipantInfo({ identity: 'service', kind: 4, metadata: participant.metadata }),
			new ParticipantInfo({ identity: 'foreign', kind: 0 })
		);
		expect((await service.roster(roomId, callId)).members).toEqual([
			{ subjectId: (await issue()).subjectId, participantIdentity: 'account', role: 'moderator' }
		]);
		revoked = true;
		expect((await service.roster(roomId, callId)).members).toEqual([]);
		await expect(service.roster(roomId, 'RM_old')).rejects.toMatchObject({ statusCode: 404 });
	});
	it('lifecycle works after deactivation, without grant or known room; never infers end from outage', async () => {
		active = false;
		revoked = true;
		stored.clear();
		expect(await service.lifecycle(callId)).toMatchObject({ state: 'ACTIVE', roomId });
		rooms = [new Room({ sid: 'RM_new', name: roomId })];
		expect(await service.lifecycle(callId, roomId)).toMatchObject({ state: 'ENDED' });
		rooms = [];
		expect(await service.lifecycle(callId)).toMatchObject({ state: 'ENDED', roomId: null, endedAt: null });
		expect(await service.lifecycle(callId, roomId)).toMatchObject({ state: 'ENDED', roomId });
		unavailable = true;
		await expect(service.lifecycle(callId)).rejects.toThrow();
	});
	it('rejects lost join permission and changed trusted identity, fails closed on roster storage errors', async () => {
		const launch = await issue();
		metadata.permissions.meetingJoin = false;
		participant.metadata = JSON.stringify(metadata);
		await expect(service.verify(launch.accessToken, activationId)).rejects.toMatchObject({ statusCode: 403 });
		metadata.permissions.meetingJoin = true;
		metadata.userId = 'another';
		participant.metadata = JSON.stringify(metadata);
		await expect(service.verify(launch.accessToken, activationId)).rejects.toMatchObject({ statusCode: 403 });
		deps[4] = {
			reserve: async () => {
				throw new Error('mongo unavailable');
			}
		} as never;
		service = new QuizContextService(...deps);
		const response = await request(app())
			.get(`/quiz/rooms/${roomId}/calls/${callId}/roster`)
			.set('X-Quiz-Service-Key', 'test-service-key');
		expect(response.status).toBe(503);
	});

	it('HTTP denies wrong service key and client identities, suppresses dependency errors and URL tokens', async () => {
		const launch = await issue();
		const denied = await request(app())
			.post('/quiz/context/verify')
			.set('X-Quiz-Service-Key', 'wrong')
			.send({ accessToken: launch.accessToken, activationId });
		expect(denied.status).toBe(401);
		expect(denied.headers['cache-control']).toBe('no-store');
		const injected = await request(app())
			.post('/quiz/context/verify')
			.set('X-Quiz-Service-Key', 'test-service-key')
			.send({ accessToken: launch.accessToken, activationId, role: 'moderator' });
		expect(injected.status).toBe(422);
		const urlToken = await request(app()).post(
			`/rooms/${roomId}/plugin-activations/${activationId}/launch-context?roomMemberToken=secret`
		);
		expect(urlToken.status).toBe(422);
		unavailable = true;
		const failed = await request(app())
			.post('/quiz/context/verify')
			.set('X-Quiz-Service-Key', 'test-service-key')
			.send({ accessToken: launch.accessToken, activationId });
		expect(failed.status).toBe(503);
		expect(JSON.stringify(failed.body)).not.toMatch(/dependency secret|accessToken|test-service-key/);
		const lifecycle = await request(app())
			.get(`/quiz/calls/${callId}/lifecycle`)
			.set('X-Quiz-Service-Key', 'test-service-key');
		expect(lifecycle.status).toBe(503);
		expect(lifecycle.body.state).toBeUndefined();
	});
});

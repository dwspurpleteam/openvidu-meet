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
import { PluginContextService } from '../../../src/services/plugin-context.service.js';
import { PluginServiceAuthService } from '../../../src/services/plugin-service-auth.service.js';
import { pluginLaunchRouter, pluginServiceRouter } from '../../../src/routes/plugin-context.routes.js';

const activationId = '799f032c-0260-4b80-b9ad-7b05ab39a2cb';
const otherActivation = '799f032c-0260-4b80-b9ad-7b05ab39a2cc';
const roomId = 'room-1',
	callId = 'RM_current';
const permissions = Object.fromEntries(
	MEET_PERMISSION_KEYS.map((key) => [key, true])
) as unknown as MeetRoomMemberPermissions;
const integration = {
	pluginId: 'probe',
	serviceKeyFile: 'unused',
	allowedSources: ['127.0.0.1'],
	scopes: ['grant.verify', 'call.roster.read', 'call.lifecycle.read'] as ('grant.verify' | 'call.roster.read' | 'call.lifecycle.read')[]
};
const logger = { debug: jest.fn(), error: jest.fn(), warn: jest.fn() } as unknown as LoggerService;

describe('Quiz host authority', () => {
	let service: PluginContextService;
	let tokens: TokenService;
	let metadata: MeetRoomMemberTokenMetadata;
	let participant: ParticipantInfo;
	let rooms: Room[];
	let stored: Map<string, string>;
	let frontend: string;
	let revoked: boolean, missing: boolean, unavailable: boolean, active: boolean;
	let roomEpoch: number, memberEpoch: number, userEpoch: number;
	let members: ParticipantInfo[];
	let deps: ConstructorParameters<typeof PluginContextService>;
	let version: number;
	beforeEach(() => {
		revoked = missing = unavailable = false;
		active = true;
		frontend = 'https://plugins.example/apps/probe/?theme=dark#panel';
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
				requireActivePlugin: async (_call: string, id: string) => {
					if (!active || id !== activationId) throw new OpenViduMeetError('Not Found', 'foreign', 404);
					return {
						pluginId: 'probe',
						pluginVersion: '1',
						registryId: 'local',
						ui: { url: frontend }
					};
				},
				serviceActivation: async (id: string, plugin: string, needsActive: boolean) => {
					if (id !== activationId || plugin !== 'probe' || (needsActive && !active))
						throw new OpenViduMeetError('Not Found', 'foreign', 404);
					return { callId, pluginId: 'probe', pluginVersion: '1', registryId: 'local' };
				}
			},
			redis,
			{ reserve: async () => ++version },
			{ get: () => integration }
		] as unknown as ConstructorParameters<typeof PluginContextService>;
		service = new PluginContextService(...deps);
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
			if (key === PluginContextService) return service;
			if (key === PluginServiceAuthService)
				return {
					validate: (key: unknown) => {
						if (key !== 'Bearer test-service-key')
							throw new OpenViduMeetError('Unauthorized', 'wrong', 401);
						return integration;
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
	const app = () => express().use(express.json()).use('/rooms', pluginLaunchRouter).use('/quiz', pluginServiceRouter);
	const issue = async () => service.launch(roomId, activationId, await signed(metadata));

	it('binds the API to the registered frontend directory and rejects a changed destination', async () => {
		const launch = await issue();
		expect(launch.apiBaseUrl).toBe('https://plugins.example/apps/probe/api/v1');
		frontend = 'https://plugins.example/other/';
		await expect(service.verify(launch.accessToken, activationId, integration)).rejects.toMatchObject({ statusCode: 404 });
	});

	it.each(['http://plugins.example/', 'https://user@plugins.example/', 'https://plugins.example/a/../b/'])(
		'rejects unsafe registry URL %s',
		async (url) => {
			frontend = url;
			await expect(issue()).rejects.toThrow('unavailable');
		}
	);

	it('issues 256 bit grant, caps session TTL, stores only hash/context, verifies current permissions', async () => {
		const launch = await issue();
		expect(launch.accessToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(Date.parse(launch.expiresAt) - Date.now()).toBeLessThanOrEqual(120_000);
		expect(JSON.stringify([...stored])).not.toContain(launch.accessToken);
		expect(launch.runtimeCallId).toBe(callId);
		expect(launch.session.id).toBe(participant.identity);
		const verified = await service.verify(launch.accessToken, activationId, integration);
		expect(verified).toMatchObject({
			subjectId: launch.subjectId,
			platformRole: 'moderator',
			identity: { identified: true }
		});
		expect(verified.platformPermissions.meetingJoin).toBe(true);
		metadata.badge = MeetRoomMemberUIBadge.OTHER;
		participant.metadata = JSON.stringify(metadata);
		expect((await service.verify(launch.accessToken, activationId, integration)).platformRole).toBe('speaker');
		expect(
			Date.parse((await service.launch(roomId, activationId, await signed(metadata, 3600))).expiresAt) -
				Date.now()
		).toBeLessThanOrEqual(300_000);
	});
	it('isolates valid foreign service principals and preserves stopped lifecycle only for owner', async () => {
		const launch = await issue();
		const foreign = { ...integration, pluginId: 'other' };
		await expect(service.verify(launch.accessToken, activationId, foreign)).rejects.toMatchObject({
			statusCode: 404
		});
		await expect(service.roster(activationId, foreign)).rejects.toMatchObject({ statusCode: 404 });
		await expect(service.lifecycle(activationId, foreign)).rejects.toMatchObject({ statusCode: 404 });
		active = false;
		await expect(service.roster(activationId, integration)).rejects.toMatchObject({ statusCode: 404 });
		expect((await service.lifecycle(activationId, integration)).state).toBe('ACTIVE');
	});
	it.each(['original', 'current'])('rejects a stale %s issuance when current access reads are shared within verify',
		async (stale) => {
			const launch = await issue();
			const issued = metadata.iat;
			metadata.iat = stale === 'original' ? issued + 100 : issued - 100;
			memberEpoch = stale === 'original' ? issued + 50 : issued - 50;
			participant.metadata = JSON.stringify(metadata);
			await expect(service.verify(launch.accessToken, activationId, integration)).rejects.toMatchObject({
				statusCode: 403
			});
		}
	);

	it('requires the operation scope even with a valid service credential', async () => {
		const previous = integration.scopes;
		integration.scopes = ['grant.verify'];
		try {
			const response = await request(app())
				.get(`/quiz/activations/${activationId}/roster`)
				.set('Authorization','Bearer test-service-key');
			expect(response.status).toBe(403);
			expect(response.body.code).toBe('SCOPE_DENIED');
		} finally {
			integration.scopes = previous;
		}
	});

	it('rejects unknown, expired and foreign grants', async () => {
		await expect(service.verify('a'.repeat(43), activationId, integration)).rejects.toMatchObject({
			statusCode: 401
		});
		const launch = await issue();
		await expect(service.verify(launch.accessToken, otherActivation, integration)).rejects.toMatchObject({
			statusCode: 404
		});
		const [key, value] = [...stored][0];
		stored.set(key, JSON.stringify({ ...JSON.parse(value), expiresAt: 1 }));
		await expect(service.verify(launch.accessToken, activationId, integration)).rejects.toMatchObject({
			statusCode: 401
		});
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
			await expect(service.verify(launch.accessToken, activationId, integration)).rejects.toMatchObject({
				statusCode: ['activation', 'call'].includes(change) ? 404 : 403
			});
		}
	);
	it('rejects a call replaced while current participant facts are being read', async () => {
		const launch = await issue();
		jest.spyOn(deps[1], 'getParticipant').mockImplementation(async () => {
			rooms[0].sid = 'RM_replaced';
			return participant;
		});
		await expect(service.verify(launch.accessToken, activationId, integration)).rejects.toMatchObject({
			statusCode: 404
		});
	});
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
		expect((await issue()).identity).toEqual({ kind: 'session', identified: false });
		metadata.memberId = 'personal-link';
		participant.metadata = JSON.stringify(metadata);
		const guest = await issue();
		expect(guest.identity.kind === 'personal-member').toBe(true);
		expect((await issue()).subjectId).toBe(guest.subjectId);
	});
	it('keeps subject across token refresh and service restart; scopes it to call', async () => {
		const first = await issue();
		metadata.iat += 1;
		participant.metadata = JSON.stringify(metadata);
		service = new PluginContextService(...deps);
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
		expect((await service.roster(activationId, integration)).members).toHaveLength(2);
		expect((await service.roster(activationId, integration)).members[0].identity).toBeDefined();
		revoked = true;
		expect((await service.roster(activationId, integration)).members).toEqual([]);
		await expect(service.roster(otherActivation, integration)).rejects.toMatchObject({ statusCode: 404 });
	});
	it('lifecycle works after deactivation, without grant or known room; never infers end from outage', async () => {
		active = false;
		revoked = true;
		stored.clear();
		expect(await service.lifecycle(activationId, integration)).toMatchObject({ state: 'ACTIVE', roomId });
		rooms = [new Room({ sid: 'RM_new', name: roomId })];
		expect(await service.lifecycle(activationId, integration)).toMatchObject({ state: 'ENDED' });
		rooms = [];
		expect(await service.lifecycle(activationId, integration)).toMatchObject({
			state: 'ENDED',
			roomId: null,
			endedAt: null
		});
		expect(await service.lifecycle(activationId, integration)).toMatchObject({ state: 'ENDED', roomId: null });
		unavailable = true;
		await expect(service.lifecycle(activationId, integration)).rejects.toThrow();
	});
	it('rejects lost join permission and changed trusted identity, fails closed on roster storage errors', async () => {
		const launch = await issue();
		metadata.permissions.meetingJoin = false;
		participant.metadata = JSON.stringify(metadata);
		await expect(service.verify(launch.accessToken, activationId, integration)).rejects.toMatchObject({
			statusCode: 403
		});
		metadata.permissions.meetingJoin = true;
		metadata.userId = 'another';
		participant.metadata = JSON.stringify(metadata);
		await expect(service.verify(launch.accessToken, activationId, integration)).rejects.toMatchObject({
			statusCode: 403
		});
		deps[4] = {
			reserve: async () => {
				throw new Error('mongo unavailable');
			}
		} as never;
		service = new PluginContextService(...deps);
		const response = await request(app())
			.get(`/quiz/activations/${activationId}/roster`)
			.set('Authorization', 'Bearer test-service-key');
		expect(response.status).toBe(503);
	});

	it('HTTP denies wrong service key and client identities, suppresses dependency errors and URL tokens', async () => {
		const launch = await issue();
		const denied = await request(app())
			.post(`/quiz/activations/${activationId}/grants/verify`)
			.set('Authorization', 'Bearer wrong')
			.send({ accessToken: launch.accessToken });
		expect(denied.status).toBe(401);
		expect(denied.headers['cache-control']).toBe('no-store');
		const injected = await request(app())
			.post(`/quiz/activations/${activationId}/grants/verify`)
			.set('Authorization', 'Bearer test-service-key')
			.send({ accessToken: launch.accessToken, role: 'moderator' });
		expect(injected.status).toBe(422);
		const urlToken = await request(app()).post(
			`/rooms/${roomId}/plugin-activations/${activationId}/launch-context?roomMemberToken=secret`
		);
		expect(urlToken.status).toBe(422);
		unavailable = true;
		const failed = await request(app())
			.post(`/quiz/activations/${activationId}/grants/verify`)
			.set('Authorization', 'Bearer test-service-key')
			.send({ accessToken: launch.accessToken });
		expect(failed.status).toBe(503);
		expect(JSON.stringify(failed.body)).not.toMatch(/dependency secret|accessToken|test-service-key/);
		const lifecycle = await request(app())
			.get(`/quiz/activations/${activationId}/lifecycle`)
			.set('Authorization', 'Bearer test-service-key');
		expect(lifecycle.status).toBe(503);
		expect(lifecycle.body.state).toBeUndefined();
	});
});

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { MEET_PERMISSION_KEYS, MeetRoomMemberUIBadge } from '@openvidu-meet/typings';
import type { MeetRoomMemberPermissions, MeetRoomMemberTokenMetadata } from '@openvidu-meet/typings';
import { Redis } from 'ioredis';
import mongoose from 'mongoose';
import { AccessToken } from 'livekit-server-sdk';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import request from 'supertest';
import { randomBytes, randomUUID } from 'crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readFileSync } from 'fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { container } from '../../src/config/dependency-injector.config.js';
import { MEET_ENV } from '../../src/environment.js';
import { LiveKitService } from '../../src/services/livekit.service.js';
import { PluginActivationService } from '../../src/services/plugin-activation.service.js';
import { PluginContextService } from '../../src/services/plugin-context.service.js';
import { PluginServiceAuthService } from '../../src/services/plugin-service-auth.service.js';
import { PluginRosterVersionService } from '../../src/services/plugin-roster-version.service.js';
import { RedisService } from '../../src/services/redis.service.js';
import { TokenService } from '../../src/services/token.service.js';
import { LoggerService } from '../../src/services/logger.service.js';
import { RoomRepository } from '../../src/repositories/room.repository.js';
import { RoomMemberRepository } from '../../src/repositories/room-member.repository.js';
import { MeetRoomModel } from '../../src/models/mongoose-schemas/room.schema.js';
import { MeetRoomMemberModel } from '../../src/models/mongoose-schemas/room-member.schema.js';
import { ParticipantTokenRevocationService } from '../../src/services/participant-token-revocation.service.js';
import { pluginLaunchRouter, pluginServiceRouter } from '../../src/routes/plugin-context.routes.js';

// Dedicated real MongoDB/Redis required. LiveKit and Manager are HTTP protocol fixtures,
// exercising the production clients and schemas without running a media cluster.
describe('Quiz HTTP + real persistence + host contracts', () => {
	const roomId = 'quiz-test-room',
		callId = 'RM_quiz_test',
		memberId = 'personal-link';
	const activationId = randomUUID(),
		credential = randomBytes(32).toString('base64url');
	const otherActivationId = randomUUID();
	const secretDirectory = mkdtempSync(join(tmpdir(), 'quiz-host-'));
	const keyFile = join(secretDirectory, 'key');
	const otherCredential = randomBytes(32).toString('base64url');
	const otherKeyFile = join(secretDirectory, 'other-key');
	const configFile = join(secretDirectory, 'config');
	const integration = {
		pluginId: 'quiz',
		launchEnabled: true,
		apiBaseUrl: 'https://plugins.example/api',
		serviceKeyFile: keyFile,
		allowedSources: ['127.0.0.1', '::1'],
		scopes: ['grant.verify', 'call.roster.read', 'call.lifecycle.read'] as ('grant.verify' | 'call.roster.read' | 'call.lifecycle.read')[]
	};
	const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as LoggerService;
	const env = {
		config: MEET_ENV.PLUGIN_INTEGRATION_CONFIG_FILE,
		manager: MEET_ENV.PLUGIN_MANAGER_URL,
		livekit: MEET_ENV.LIVEKIT_URL_PRIVATE
	};
	let redis: Redis, service: PluginContextService, livekit: LiveKitService, redisService: RedisService;
	let app: ReturnType<typeof express>;
	let bindings: Map<unknown, unknown>;
	let pluginState = 'ACTIVE',
		live = true,
		livekitFailure = false,
		managerFailure = false;
	let slowFirst = false;
	let releaseFirst: (() => void) | undefined;
	let firstRead: (() => void) | undefined;
	const metadata: MeetRoomMemberTokenMetadata = {
		roomId,
		memberId,
		iat: Date.now(),
		badge: MeetRoomMemberUIBadge.MODERATOR,
		permissions: Object.fromEntries(
			MEET_PERMISSION_KEYS.map((key) => [key, true])
		) as unknown as MeetRoomMemberPermissions
	};
	const fixture = createServer(async (req, res) => {
		res.setHeader('content-type', 'application/json');
		if (req.url?.startsWith('/v1/activations/')) {
			if (managerFailure) {
				res.writeHead(503).end('{}');
				return;
			}
			res.end(
				JSON.stringify({
					activationId: req.url === '/v1/activations/' + otherActivationId ? otherActivationId : activationId,
					callId,
					pluginId: req.url === '/v1/activations/' + otherActivationId ? 'probe' : 'quiz',
					requestedVersion: '1',
					requestedRegistryId: 'local',
					pluginVersion: '1',
					registryId: 'local',
					state: pluginState,
					failureCode: null
				})
			);
			return;
		}
		if (livekitFailure) {
			res.writeHead(503).end('{}');
			return;
		}
		if (req.url?.endsWith('/ListRooms')) {
			res.end(JSON.stringify({ rooms: live ? [{ sid: callId, name: roomId }] : [] }));
			return;
		}
		if (req.url?.endsWith('/ListParticipants')) {
			if (slowFirst) {
				slowFirst = false;
				firstRead?.();
				await new Promise<void>((resolve) => {
					releaseFirst = resolve;
				});
			}
			res.end(
				JSON.stringify({
					participants: [
						{ identity: memberId, name: 'Guest', kind: 'STANDARD', metadata: JSON.stringify(metadata) },
						{ identity: 'agent', kind: 'AGENT' }
					]
				})
			);
			return;
		}
		if (req.url?.endsWith('/GetParticipant')) {
			res.end(
				JSON.stringify({
					identity: memberId,
					name: 'Guest',
					kind: 'STANDARD',
					metadata: JSON.stringify(metadata)
				})
			);
			return;
		}
		res.writeHead(404).end('{}');
	});
	const schema = JSON.parse(readFileSync(new URL('../contracts/host.schema.json', import.meta.url), 'utf8'));
	const ajv = new Ajv2020({ strict: true });
	addFormats.default(ajv);
	ajv.addSchema(schema);
	const contract = (name: string, value: unknown) => {
		const validate = ajv.compile({ $ref: `${schema.$id}#/$defs/${name}` });
		expect({ valid: validate(value), errors: validate.errors }).toEqual({ valid: true, errors: null });
	};
	beforeAll(async () => {
		if (!process.env.QUIZ_TEST_MONGO_URI || !process.env.QUIZ_TEST_REDIS_URL)
			throw new Error('Dedicated QUIZ_TEST_MONGO_URI and QUIZ_TEST_REDIS_URL required');
		await mongoose.connect(process.env.QUIZ_TEST_MONGO_URI, {
			dbName: 'quiz_test_' + randomBytes(8).toString('hex'),
			serverSelectionTimeoutMS: 3000
		});
		redis = new Redis(process.env.QUIZ_TEST_REDIS_URL, { maxRetriesPerRequest: 1 });
		await redis.ping();
		await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
		const url = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
		MEET_ENV.LIVEKIT_URL_PRIVATE = MEET_ENV.PLUGIN_MANAGER_URL = url;
		writeFileSync(keyFile, credential);
		writeFileSync(otherKeyFile, otherCredential);
		writeFileSync(
			configFile,
			JSON.stringify({
				schemaVersion: 1,
				plugins: [
					integration,
					{
						...integration,
						pluginId: 'probe',
						apiBaseUrl: 'https://plugins.example/different-prefix',
						serviceKeyFile: otherKeyFile
					}
				]
			})
		);
		MEET_ENV.PLUGIN_INTEGRATION_CONFIG_FILE = configFile;
		livekit = new LiveKitService(logger);
		redisService = Object.assign(Object.create(RedisService.prototype), {
			redisPublisher: redis,
			logger
		}) as RedisService;
		const activations = new PluginActivationService(
			...([{}, livekit, {}, redisService, {}] as unknown as ConstructorParameters<typeof PluginActivationService>)
		);
		// Use the existing activation service's storage prefix rather than assuming it in the test.
		const { RedisKeyName } = await import('../../src/models/redis.model.js');
		await redis.set(
			RedisKeyName.PLUGIN_ACTIVATIONS + 'manager:' + callId,
			JSON.stringify([
				{
					pluginId: 'quiz',
					pluginVersion: '1',
					activationId,
					registryId: 'local',
					ui: { url: 'https://plugins.example/ui' }
				},
				{
					pluginId: 'probe',
					pluginVersion: '1',
					activationId: otherActivationId,
					registryId: 'local',
					ui: { url: 'https://plugins.example/another-client' }
				}
			])
		);
		const memberRepo = new RoomMemberRepository(logger),
			roomRepo = new RoomRepository(logger, memberRepo);
		await MeetRoomModel.collection.insertOne({ roomId, rolesUpdatedAt: 0 } as never);
		await MeetRoomMemberModel.collection.insertOne({ roomId, memberId, permissionsUpdatedAt: 0 } as never);
		service = new PluginContextService(
			new TokenService(logger),
			livekit,
			activations,
			redisService,
			new PluginRosterVersionService(),
			new PluginServiceAuthService()
		);
		bindings = new Map<unknown, unknown>([
			[PluginContextService, service],
			[PluginServiceAuthService, new PluginServiceAuthService()],
			[RoomRepository, roomRepo],
			[RoomMemberRepository, memberRepo],
			[ParticipantTokenRevocationService, new ParticipantTokenRevocationService(redisService)]
		]);
		const original = container.get.bind(container);
		jest.spyOn(container, 'get').mockImplementation(((key: unknown) =>
			bindings.has(key) ? bindings.get(key) : original(key as never)) as typeof container.get);
		app = express().use(express.json()).use('/rooms', pluginLaunchRouter).use('/quiz', pluginServiceRouter);
	});
	afterAll(async () => {
		jest.restoreAllMocks();
		releaseFirst?.();
		fixture.closeAllConnections();
		await new Promise<void>((resolve) => fixture.close(() => resolve()));
		if (redis) await redis.quit();
		if (mongoose.connection.readyState) await mongoose.connection.dropDatabase();
		await mongoose.disconnect();
		MEET_ENV.PLUGIN_INTEGRATION_CONFIG_FILE = env.config;
		MEET_ENV.PLUGIN_MANAGER_URL = env.manager;
		MEET_ENV.LIVEKIT_URL_PRIVATE = env.livekit;
		rmSync(secretDirectory, { recursive: true });
	});
	it('launches and verifies signed personal link token through HTTP and validates all host shapes', async () => {
		const token = await new AccessToken(MEET_ENV.LIVEKIT_API_KEY, MEET_ENV.LIVEKIT_API_SECRET, {
			identity: memberId,
			ttl: 120,
			metadata: JSON.stringify(metadata)
		}).toJwt();
		const launch = await request(app)
			.post(`/rooms/${roomId}/plugin-activations/${activationId}/launch-context`)
			.set('x-room-member-token', 'Bearer ' + token)
			.send({ schemaVersion: 2 });
		expect(launch.status).toBe(200);
		contract('launch', launch.body);
		const verified = await request(app)
			.post(`/quiz/activations/${activationId}/grants/verify`)
			.set('Authorization', 'Bearer ' + credential)
			.send({ accessToken: launch.body.accessToken });
		expect(verified.status).toBe(200);
		contract('principal', verified.body);
		// A second valid service key is authenticated, but owns neither the grant nor activation.
		const foreignVerify = await request(app)
			.post(`/quiz/activations/${activationId}/grants/verify`)
			.set('Authorization', 'Bearer ' + otherCredential)
			.send({ accessToken: launch.body.accessToken });
		expect(foreignVerify.status).toBe(404);
		for (const operation of ['roster', 'lifecycle']) {
			const foreign = await request(app)
				.get(`/quiz/activations/${activationId}/${operation}`)
				.set('Authorization', 'Bearer ' + otherCredential);
			expect(foreign.status).toBe(404);
			expect(foreign.body.state).toBeUndefined();
			expect(foreign.body.members).toBeUndefined();
		}
		const keys = await redis.keys('plugin:grant:v2:*');
		expect(keys).toHaveLength(1);
		expect(await redis.pttl(keys[0])).toBeLessThanOrEqual(120_000);
		expect(await redis.get(keys[0])).not.toContain(token);
		expect(keys[0]).not.toContain(launch.body.accessToken);
		const otherLaunch = await request(app)
			.post(`/rooms/${roomId}/plugin-activations/${otherActivationId}/launch-context`)
			.set('x-room-member-token', 'Bearer ' + token)
			.send({ schemaVersion: 2 });
		expect(otherLaunch.status).toBe(200);
		contract('launch', otherLaunch.body);
		expect(otherLaunch.body.pluginId).toBe('probe');
		expect(otherLaunch.body.apiBaseUrl).toBe('https://plugins.example/different-prefix');
		expect(otherLaunch.body.subjectId).not.toBe(launch.body.subjectId);
		expect(
			(
				await request(app)
					.post(`/quiz/activations/${otherActivationId}/grants/verify`)
					.set('Authorization', 'Bearer ' + otherCredential)
					.send({ accessToken: otherLaunch.body.accessToken })
			).status
		).toBe(200);
		expect(
			(
				await request(app)
					.post(`/quiz/activations/${otherActivationId}/grants/verify`)
					.set('Authorization', 'Bearer ' + credential)
					.send({ accessToken: otherLaunch.body.accessToken })
			).status
		).toBe(404);
		contract('roster', await service.roster(activationId, integration));
		contract('lifecycle', await service.lifecycle(activationId, integration));
		managerFailure = true;
		expect(
			(
				await request(app)
					.post(`/quiz/activations/${activationId}/grants/verify`)
					.set('Authorization', 'Bearer ' + credential)
					.send({ accessToken: launch.body.accessToken })
			).status
		).toBe(503);
		managerFailure = false;
		pluginState = 'STOPPED';
		expect(
			(
				await request(app)
					.post(`/quiz/activations/${activationId}/grants/verify`)
					.set('Authorization', 'Bearer ' + credential)
					.send({ accessToken: launch.body.accessToken })
			).status
		).toBe(404);
		pluginState = 'ACTIVE';

		await new ParticipantTokenRevocationService(redisService).revokeIssuedTokens(roomId, memberId);
		expect(
			(
				await request(app)
					.post(`/quiz/activations/${activationId}/grants/verify`)
					.set('Authorization', 'Bearer ' + credential)
					.send({ accessToken: launch.body.accessToken })
			).status
		).toBe(403);
	});
	it('reserves unique increasing versions in parallel, retains order after restart and Redis flush', async () => {
		const versions = await Promise.all(
			Array.from({ length: 30 }, () => new PluginRosterVersionService().reserve(callId))
		);
		expect(new Set(versions).size).toBe(30);
		await redis.flushdb(); // Dedicated test Redis only; production never resets the Mongo sequence.
		const next = await new PluginRosterVersionService().reserve(callId);
		expect(next).toBeGreaterThan(Math.max(...versions));
		slowFirst = true;
		const read = new Promise<void>((resolve) => {
			firstRead = resolve;
		});
		const older = service.roster(activationId, integration);
		await read;
		const newer = await service.roster(activationId, integration);
		releaseFirst?.();
		const olderSnapshot = await older;
		expect(olderSnapshot.version).toBeLessThan(newer.version);
		expect(Date.parse(olderSnapshot.capturedAt)).toBeLessThanOrEqual(Date.parse(newer.capturedAt));
	});
	it('lifecycle after deactivate and unknown room is authoritative; outage cannot be ENDED', async () => {
		pluginState = 'STOPPED';
		managerFailure = false;
		expect(await service.lifecycle(activationId, integration)).toMatchObject({ state: 'ACTIVE', roomId });
		live = false;
		expect(await service.lifecycle(activationId, integration)).toMatchObject({ state: 'ENDED', roomId: null });
		livekitFailure = true;
		const response = await request(app)
			.get(`/quiz/activations/${activationId}/lifecycle`)
			.set('Authorization', 'Bearer ' + credential);
		expect(response.status).toBe(503);
		expect(response.body.state).toBeUndefined();
	});
	it('real scoped credential rejects admin/wrong keys and remains out of responses and logs', async () => {
		for (const key of ['wrong', MEET_ENV.INITIAL_API_KEY, credential + 'x']) {
			expect(
				(
					await request(app)
						.get(`/quiz/activations/${activationId}/lifecycle`)
						.set('Authorization', 'Bearer ' + key)
				).status
			).toBe(401);
		}
		expect(JSON.stringify((logger.error as jest.Mock).mock.calls)).not.toContain(credential);
	});
	it('rejects direct service-port callers even with the key and spoofed forwarding headers', async () => {
		const previous = bindings.get(PluginServiceAuthService),
			sources = integration.allowedSources;
		integration.allowedSources = ['172.30.43.2'];
		writeFileSync(configFile, JSON.stringify({ schemaVersion: 1, plugins: [integration] }));
		bindings.set(PluginServiceAuthService, new PluginServiceAuthService());
		try {
			const response = await request(app)
				.get(`/quiz/activations/${activationId}/lifecycle`)
				.set('Authorization', 'Bearer ' + credential)
				.set('X-Forwarded-For', '172.30.43.2')
				.set('Forwarded', 'for=172.30.43.2');
			expect(response.status).toBe(403);
			expect(JSON.stringify(response.body)).not.toContain(credential);
		} finally {
			bindings.set(PluginServiceAuthService, previous);
			integration.allowedSources = sources;
		}
	});
});

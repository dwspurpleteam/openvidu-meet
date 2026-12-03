import { describe, expect, it } from '@jest/globals';
import '../../../src/config/dependency-injector.config.js';
import { MeetingPresenceService } from '../../../src/services/meeting-presence.service.js';
import type { LoggerService } from '../../../src/services/logger.service.js';
import type { RedisService } from '../../../src/services/redis.service.js';

class FakeRedis {
	store = new Map<string, string>();
	async getKeys(pattern: string): Promise<string[]> {
		return [...this.store.keys()].filter((key) => key.startsWith(pattern.slice(0, -1)));
	}
	async getMany(keys: string[]): Promise<(string | null)[]> {
		return keys.map((key) => this.store.get(key) ?? null);
	}
	async delete(keys: string[]): Promise<number> {
		return keys.filter((key) => this.store.delete(key)).length;
	}
	async updateMeetingPresence(keys: string[], value: string, _ttl: number, joined: boolean): Promise<void> {
		if (joined) {
			if (!this.store.has(keys[2])) {
				this.store.set(keys[0], value);
				this.store.set(keys[1], value);
			}
		} else {
			this.store.set(keys[2], '1');
			for (const key of [keys[0], keys[1]]) this.store.delete(key);
		}
	}
}

const createService = () => {
	const redis = new FakeRedis();
	return {
		redis,
		service: new MeetingPresenceService(redis as unknown as RedisService, { warn: () => {} } as unknown as LoggerService)
	};
};

describe('meeting presence', () => {
	it('keeps a replacement session when the previous session leaves late', async () => {
		const { service } = createService();
		await service.upsertUserInRoom('user', 'room', 'user', 'old');
		await service.upsertUserInRoom('user', 'room', 'user', 'new');
		await service.removeUserFromRoom('user', 'room', 'old');
		expect(await service.getUserMeetings('user')).toEqual([{ roomId: 'room', participantIdentity: 'user' }]);
		await service.removeUserFromRoom('user', 'room', 'new');
		expect(await service.getUserMeetings('user')).toEqual([]);
	});

	it('ignores a join delivered after the same session has left', async () => {
		const { service } = createService();
		await service.removeUserFromRoom('user', 'room', 'old');
		await service.upsertUserInRoom('user', 'room', 'user', 'old');
		expect(await service.getUserMeetings('user')).toEqual([]);
	});

	it('keeps different sessions and reads old entries during rollout', async () => {
		const { redis, service } = createService();
		redis.store.set('ov_meet:active_meeting_by_user:user:room', 'old-identity');
		redis.store.set('ov_meet:active_meeting_by_room:room:user', 'old-identity');
		await service.upsertUserInRoom('user', 'room', 'new-identity', 'sid');
		expect(await service.getUserMeetings('user')).toEqual([
			{ roomId: 'room', participantIdentity: 'old-identity' },
			{ roomId: 'room', participantIdentity: 'new-identity' }
		]);
		await service.removeUserFromRoom('user', 'room', 'old-sid');
		expect(await service.getUserMeetings('user')).toEqual([
			{ roomId: 'room', participantIdentity: 'old-identity' },
			{ roomId: 'room', participantIdentity: 'new-identity' }
		]);
		await service.removeRoomFromAllUsers('room');
		expect(await service.getUserMeetings('user')).toEqual([]);
	});

	it('cleans up only sessions of the specified room', async () => {
		const { service } = createService();
		await service.upsertUserInRoom('user', 'first', 'user-1', 'sid-1');
		await service.upsertUserInRoom('user', 'second', 'user-2', 'sid-2');
		await service.upsertUserInRoom('other', 'first', 'other', 'sid-3');
		await service.removeRoomFromAllUsers('first');
		expect(await service.getUserMeetings('user')).toEqual([{ roomId: 'second', participantIdentity: 'user-2' }]);
		expect(await service.getUserMeetings('other')).toEqual([]);
	});

	it('cleans up only sessions of the specified user', async () => {
		const { service } = createService();
		await service.upsertUserInRoom('user', 'first', 'user', 'sid-1');
		await service.upsertUserInRoom('user', 'second', 'user', 'sid-2');
		await service.upsertUserInRoom('other', 'first', 'other', 'sid-3');
		await service.removeUserFromAllRooms('user');
		expect(await service.getUserMeetings('user')).toEqual([]);
		expect(await service.getUserMeetings('other')).toEqual([{ roomId: 'first', participantIdentity: 'other' }]);
	});
});

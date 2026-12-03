import { inject, injectable } from 'inversify';
import ms from 'ms';
import { INTERNAL_CONFIG } from '../config/internal-config.js';
import { RedisKeyName } from '../models/redis.model.js';
import { LoggerService } from './logger.service.js';
import { RedisService } from './redis.service.js';

interface SessionPresence {
	userId: string;
	roomId: string;
	participantIdentity: string;
	participantSid: string;
}

export interface ActiveMeetingPresence {
	roomId: string;
	participantIdentity: string;
}

@injectable()
export class MeetingPresenceService {
	private readonly PRESENCE_TTL_MS = ms(INTERNAL_CONFIG.MEETING_PRESENCE_TTL);

	constructor(
		@inject(RedisService) protected redisService: RedisService,
		@inject(LoggerService) protected logger: LoggerService
	) {}

	async upsertUserInRoom(userId: string, roomId: string, participantIdentity: string, participantSid: string): Promise<void> {
		const presence = { userId, roomId, participantIdentity, participantSid };
		await this.redisService.updateMeetingPresence(this.getSessionKeys(presence), JSON.stringify(presence), this.PRESENCE_TTL_MS, true);
	}

	async removeUserFromRoom(userId: string, roomId: string, participantSid: string): Promise<void> {
		const presence = { userId, roomId, participantIdentity: '', participantSid };
		await this.redisService.updateMeetingPresence(this.getSessionKeys(presence), '', this.PRESENCE_TTL_MS, false);
	}

	/**
	 * Retrieves all active room mappings for a user.
	 *
	 * @param userId User identifier.
	 * @returns List of active room-presence entries for the user.
	 */
	async getUserMeetings(userId: string): Promise<ActiveMeetingPresence[]> {
		const userPattern = `${RedisKeyName.USER_ACTIVE_MEETING}${userId}:*`;
		const userKeys = await this.redisService.getKeys(userPattern);

		const identities = await this.redisService.getMany(userKeys);
		const legacy = userKeys
			.map((key, index) => {
				const roomId = this.extractRoomIdFromUserKey(key, userId);
				const participantIdentity = identities[index];
				return roomId && participantIdentity ? { roomId, participantIdentity } : undefined;
			})
			.filter((presence): presence is ActiveMeetingPresence => !!presence);
		const sessions = await this.getSessions(`${RedisKeyName.USER_ACTIVE_SESSION}${this.encode(userId)}:*`);
		const unique = new Map<string, ActiveMeetingPresence>();

		for (const presence of [...legacy, ...sessions]) {
			unique.set(JSON.stringify([presence.roomId, presence.participantIdentity]), {
				roomId: presence.roomId,
				participantIdentity: presence.participantIdentity
			});
		}

		return [...unique.values()];
	}

	/**
	 * Removes all user-presence entries associated with a room.
	 *
	 * This is typically called when a meeting/room ends to prevent stale user-room
	 * links from remaining in Redis.
	 *
	 * @param roomId Room identifier.
	 */
	async removeRoomFromAllUsers(roomId: string): Promise<void> {
		const roomPattern = `${RedisKeyName.ROOM_ACTIVE_MEETING}${roomId}:*`;
		const roomKeys = await this.redisService.getKeys(roomPattern);

		const sessions = await this.getSessions(`${RedisKeyName.ROOM_ACTIVE_SESSION}${this.encode(roomId)}:*`);
		const sessionKeys = sessions.flatMap((session) => this.getSessionKeys(session).slice(0, 2));
		const userKeys = roomKeys
			.map((roomKey) => this.extractUserIdFromRoomKey(roomKey, roomId))
			.filter((userId): userId is string => !!userId)
			.map((userId) => this.getUserRoomKey(userId, roomId));

		if (roomKeys.length || userKeys.length || sessionKeys.length) {
			await this.redisService.delete([...roomKeys, ...userKeys, ...sessionKeys]);
		}
	}

	/**
	 * Removes all room-presence entries associated with a user.
	 *
	 * This is typically called during account cleanup/deletion.
	 *
	 * @param userId User identifier.
	 */
	async removeUserFromAllRooms(userId: string): Promise<void> {
		const userPattern = `${RedisKeyName.USER_ACTIVE_MEETING}${userId}:*`;
		const userKeys = await this.redisService.getKeys(userPattern);

		const sessions = await this.getSessions(`${RedisKeyName.USER_ACTIVE_SESSION}${this.encode(userId)}:*`);
		const sessionKeys = sessions.flatMap((session) => this.getSessionKeys(session).slice(0, 2));
		const roomKeys = userKeys
			.map((userKey) => this.extractRoomIdFromUserKey(userKey, userId))
			.filter((roomId): roomId is string => !!roomId)
			.map((roomId) => this.getRoomUserKey(roomId, userId));

		if (userKeys.length || roomKeys.length || sessionKeys.length) {
			await this.redisService.delete([...userKeys, ...roomKeys, ...sessionKeys]);
		}
	}

	private encode(value: string): string {
		return Buffer.from(value).toString('base64url');
	}

	private getSessionKeys(presence: SessionPresence): string[] {
		const user = this.encode(presence.userId);
		const room = this.encode(presence.roomId);
		const sid = this.encode(presence.participantSid);
		return [
			`${RedisKeyName.USER_ACTIVE_SESSION}${user}:${room}:${sid}`,
			`${RedisKeyName.ROOM_ACTIVE_SESSION}${room}:${user}:${sid}`,
			`${RedisKeyName.LEFT_SESSION}${room}:${sid}`
		];
	}

	private async getSessions(pattern: string): Promise<SessionPresence[]> {
		const keys = await this.redisService.getKeys(pattern);
		const values = await this.redisService.getMany(keys);
		return values.flatMap((value) => {
			if (!value) return [];

			try {
				const presence: unknown = JSON.parse(value);

				if (
					presence && typeof presence === 'object' &&
					'userId' in presence && typeof presence.userId === 'string' &&
					'roomId' in presence && typeof presence.roomId === 'string' &&
					'participantIdentity' in presence && typeof presence.participantIdentity === 'string' &&
					'participantSid' in presence && typeof presence.participantSid === 'string'
				) return [presence as SessionPresence];
			} catch {
				this.logger.warn('Invalid meeting presence entry');
			}

			return [];
		});
	}

	/**
	 * Builds the user-to-room presence key.
	 *
	 * @param userId User identifier.
	 * @param roomId Room identifier.
	 * @returns Redis key for user->room presence.
	 */
	private getUserRoomKey(userId: string, roomId: string): string {
		return `${RedisKeyName.USER_ACTIVE_MEETING}${userId}:${roomId}`;
	}

	/**
	 * Builds the room-to-user presence key.
	 *
	 * @param roomId Room identifier.
	 * @param userId User identifier.
	 * @returns Redis key for room->user presence.
	 */
	private getRoomUserKey(roomId: string, userId: string): string {
		return `${RedisKeyName.ROOM_ACTIVE_MEETING}${roomId}:${userId}`;
	}

	/**
	 * Extracts roomId from a user->room key.
	 *
	 * @param key Redis key in user->room format.
	 * @param userId User identifier expected in the key.
	 * @returns Extracted roomId or undefined when key format is invalid.
	 */
	private extractRoomIdFromUserKey(key: string, userId: string): string | undefined {
		const prefix = `${RedisKeyName.USER_ACTIVE_MEETING}${userId}:`;

		if (!key.startsWith(prefix)) {
			this.logger.warn(`Unexpected user presence key format: '${key}'`);
			return undefined;
		}

		return key.slice(prefix.length) || undefined;
	}

	/**
	 * Extracts userId from a room->user key.
	 *
	 * @param key Redis key in room->user format.
	 * @param roomId Room identifier expected in the key.
	 * @returns Extracted userId or undefined when key format is invalid.
	 */
	private extractUserIdFromRoomKey(key: string, roomId: string): string | undefined {
		const prefix = `${RedisKeyName.ROOM_ACTIVE_MEETING}${roomId}:`;

		if (!key.startsWith(prefix)) {
			this.logger.warn(`Unexpected room presence key format: '${key}'`);
			return undefined;
		}

		return key.slice(prefix.length) || undefined;
	}
}

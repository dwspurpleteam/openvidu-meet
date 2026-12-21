import type { MeetRoomMemberTokenMetadata } from '@openvidu-meet/typings';
import { container } from '../config/dependency-injector.config.js';
import { RoomMemberRepository } from '../repositories/room-member.repository.js';
import { RoomRepository } from '../repositories/room.repository.js';
import { ParticipantTokenRevocationService } from '../services/participant-token-revocation.service.js';
import { UserService } from '../services/user.service.js';

export type RoomMemberAccess = Pick<MeetRoomMemberTokenMetadata, 'iat' | 'roomId' | 'memberId' | 'userId'>;

// Shared by room-member authentication and plugin introspection. Storage errors propagate.
export async function validateCurrentRoomMember(
	metadata: RoomMemberAccess,
	participantIdentity?: string
): Promise<void> {
	const { iat, roomId, memberId, userId } = metadata;

	const roomRepository = container.get(RoomRepository);
	const room = await roomRepository.findByRoomId(roomId, ['rolesUpdatedAt']);

	// Always validate room role/access updates for any room member token
	if (!room || iat < room.rolesUpdatedAt) {
		throw new RoomMemberAccessDenied();
	}

	const tokenRevocationService = container.get(ParticipantTokenRevocationService);

	if (participantIdentity && (await tokenRevocationService.isRevoked(roomId, participantIdentity, iat))) {
		throw new RoomMemberAccessDenied();
	}

	// If the token has a memberId, validate that permissions haven't been updated after token issuance
	if (memberId) {
		const roomMemberRepository = container.get(RoomMemberRepository);
		const roomMember = await roomMemberRepository.findByRoomAndMemberId(roomId, memberId, ['permissionsUpdatedAt']);

		// If member not found or permissions were updated after token issuance, invalidate token
		if (!roomMember || iat < roomMember.permissionsUpdatedAt) {
			throw new RoomMemberAccessDenied();
		}
	}

	// If the token is associated with a user, validate user role wasn't updated after token issuance
	if (userId) {
		const userService = container.get(UserService);
		const user = await userService.getUser(userId, ['roleUpdatedAt']);

		// If user not found or role was updated after token issuance, invalidate token
		if (!user || iat < user.roleUpdatedAt) {
			throw new RoomMemberAccessDenied();
		}
	}
}

export class RoomMemberAccessDenied extends Error {}

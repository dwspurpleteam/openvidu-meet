import { describe, expect, it, jest } from '@jest/globals';
import type { MeetRoomRoles } from '@openvidu-meet/typings';
import '../../../src/config/dependency-injector.config.js';
import { RoomMemberService } from '../../../src/services/room-member.service.js';

describe('room role permission updates', () => {
	it('notifies each member after saving their updated permissions', async () => {
		const calls: string[] = [];
		const service = Object.assign(Object.create(RoomMemberService.prototype) as object, {
			logger: { verbose: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn() },
			getAllRoomMembers: async () => ({
				members: [
					{ memberId: 'alice', baseRole: 'speaker', customPermissions: {} },
					{ memberId: 'bob', baseRole: 'speaker', customPermissions: {} }
				],
				isTruncated: false
			}),
			computeEffectivePermissions: () => ({ meetingJoin: true }),
			roomMemberRepository: {
				updatePartial: async (_room: string, id: string) => {
					calls.push(`save:${id}`);
				}
			},
			notifyParticipantPermissionsUpdate: async (_room: string, id: string) => {
				calls.push(`notify:${id}`);
			}
		}) as unknown as RoomMemberService;

		await service.updateAllRoomMemberPermissions('room', {} as MeetRoomRoles);
		for (const id of ['alice', 'bob']) {
			expect(calls.indexOf(`save:${id}`)).toBeGreaterThanOrEqual(0);
			expect(calls.indexOf(`notify:${id}`)).toBeGreaterThan(calls.indexOf(`save:${id}`));
		}
	});
});

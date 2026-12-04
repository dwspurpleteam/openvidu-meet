import { describe, expect, it, jest } from '@jest/globals';
import type { ParticipantInfo } from 'livekit-server-sdk';
import '../../../src/config/dependency-injector.config.js';
import { LiveKitService } from '../../../src/services/livekit.service.js';

const buildService = () => {
	const listParticipants = jest.fn<() => Promise<ParticipantInfo[]>>();
	const getParticipant = jest.fn<() => Promise<ParticipantInfo>>();
	const service = Object.assign(Object.create(LiveKitService.prototype) as object, {
		lk: { room: { listParticipants, getParticipant } },
		logger: { warn: jest.fn(), debug: jest.fn() }
	}) as unknown as LiveKitService;
	return { service, listParticipants, getParticipant };
};

describe('LiveKit participant lookup', () => {
	it('checks participant identities returned by LiveKit', async () => {
		const { service, listParticipants } = buildService();
		listParticipants.mockResolvedValue([{ identity: 'present' } as ParticipantInfo]);
		await expect(service.participantExists('room', 'present')).resolves.toBe(true);
		await expect(service.participantExists('room', 'absent')).resolves.toBe(false);
	});

	it('checks whether a room has participants', async () => {
		const { service, listParticipants } = buildService();
		listParticipants.mockResolvedValueOnce([]).mockResolvedValueOnce([{ identity: 'present' } as ParticipantInfo]);
		await expect(service.roomHasParticipants('room')).resolves.toBe(false);
		await expect(service.roomHasParticipants('room')).resolves.toBe(true);
	});

	it.each([{ status: 404 }, { code: 'not_found' }])('recognizes a missing participant or room: %p', async (error) => {
		const { service, listParticipants, getParticipant } = buildService();
		listParticipants.mockRejectedValue(error);
		getParticipant.mockRejectedValue(error);
		await expect(service.participantExists('room', 'participant')).resolves.toBe(false);
		await expect(service.roomHasParticipants('room')).resolves.toBe(false);
		await expect(service.getParticipant('room', 'participant')).rejects.toMatchObject({ statusCode: 404 });
	});

	it.each([{ status: 503 }, { cause: { code: 'ETIMEDOUT' } }, { status: 401 }])(
		'propagates an unavailable LiveKit lookup: %p',
		async (error) => {
			const { service, listParticipants, getParticipant } = buildService();
			listParticipants.mockRejectedValue(error);
			getParticipant.mockRejectedValue(error);
			await expect(service.participantExists('room', 'participant')).rejects.toMatchObject({ statusCode: 503 });
			await expect(service.roomHasParticipants('room')).rejects.toMatchObject({ statusCode: 503 });
			await expect(service.getParticipant('room', 'participant')).rejects.toMatchObject({ statusCode: 503 });
		}
	);
});

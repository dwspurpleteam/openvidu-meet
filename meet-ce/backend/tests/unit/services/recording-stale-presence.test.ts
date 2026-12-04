import { describe, expect, it, jest } from '@jest/globals';
import type { MeetRecordingInfo } from '@openvidu-meet/typings';
import '../../../src/config/dependency-injector.config.js';
import { RecordingScheduledTasksService } from '../../../src/services/recording-scheduled-tasks.service.js';

class TestRecordingScheduledTasksService extends RecordingScheduledTasksService {
	evaluate(recording: MeetRecordingInfo): Promise<boolean> {
		return this.evaluateAndAbortStaleRecording(recording);
	}
}

describe('stale recording cleanup', () => {
	it('does not abort a recording when participant presence cannot be determined', async () => {
		const failure = new Error('LiveKit unavailable');
		const updateRecordingStatus = jest.fn();
		const stopEgress = jest.fn();
		const service = Object.assign(Object.create(TestRecordingScheduledTasksService.prototype) as object, {
			logger: { warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
			livekitService: {
				getInProgressRecordingsEgress: async () => [{ egressId: 'egress', updatedAt: 1n }],
				roomExists: async () => true,
				roomHasParticipants: async () => {
					throw failure;
				},
				stopEgress
			},
			recordingService: { updateRecordingStatus }
		}) as unknown as TestRecordingScheduledTasksService;

		await expect(
			service.evaluate({ recordingId: 'room--egress--id', roomId: 'room' } as MeetRecordingInfo)
		).rejects.toBe(failure);
		expect(updateRecordingStatus).not.toHaveBeenCalled();
		expect(stopEgress).not.toHaveBeenCalled();
	});
});

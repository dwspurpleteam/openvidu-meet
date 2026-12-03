import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { Request, Response } from 'express';
import '../../../src/config/dependency-injector.config.js';
import { container } from '../../../src/config/dependency-injector.config.js';
import { lkWebhookHandler } from '../../../src/controllers/livekit-webhook.controller.js';
import { LivekitWebhookService } from '../../../src/services/livekit-webhook.service.js';
import { LoggerService } from '../../../src/services/logger.service.js';
import { MutexService } from '../../../src/services/mutex.service.js';

describe('LiveKit webhook ownership', () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});

	it('returns 503 without processing when ownership lookup fails', async () => {
		const process = jest.fn();
		const service = {
			getEventFromWebhook: async () => ({ id: 'event-1', event: 'room_started' }),
			webhookEventBelongsToOpenViduMeet: async () => {
				throw new Error('database unavailable');
			},
			handleRoomStarted: process
		};
		const logger = { warn: jest.fn(), verbose: jest.fn(), debug: jest.fn() };
		const mutex = { withLock: jest.fn() };
		jest.spyOn(container, 'get').mockImplementation(((id: unknown) => {
			if (id === LivekitWebhookService) return service;
			if (id === LoggerService) return logger;
			if (id === MutexService) return mutex;
			throw new Error('unexpected service');
		}) as typeof container.get);
		const response = { status: jest.fn().mockReturnThis(), send: jest.fn().mockReturnThis() };
		const request = { body: '{}', get: () => undefined };

		await lkWebhookHandler(request as unknown as Request, response as unknown as Response);

		expect(response.status).toHaveBeenCalledWith(503);
		expect(response.send).toHaveBeenCalled();
		expect(mutex.withLock).not.toHaveBeenCalled();
		expect(process).not.toHaveBeenCalled();
	});
});

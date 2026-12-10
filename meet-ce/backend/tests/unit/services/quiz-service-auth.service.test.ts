import { afterAll, afterEach, describe, expect, it } from '@jest/globals';
import { randomBytes } from 'crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { MEET_ENV } from '../../../src/environment.js';
import { QuizServiceAuthService } from '../../../src/services/quiz-service-auth.service.js';

const configuredFile = MEET_ENV.QUIZ_SERVICE_KEY_FILE;
const adminKey = MEET_ENV.INITIAL_API_KEY;
const directory = mkdtempSync(join(tmpdir(), 'quiz-service-auth-'));
afterEach(() => {
	MEET_ENV.QUIZ_SERVICE_KEY_FILE = configuredFile;
	MEET_ENV.INITIAL_API_KEY = adminKey;
});
afterAll(() => {
	rmSync(directory, { recursive: true });
});
describe('scoped Quiz credential', () => {
	it('fails closed without configuration and with invalid/missing secret files', () => {
		MEET_ENV.QUIZ_SERVICE_KEY_FILE = '';
		expect(() => new QuizServiceAuthService().validate('anything')).toThrow('unavailable');
		MEET_ENV.QUIZ_SERVICE_KEY_FILE = join(directory, 'missing');
		expect(() => new QuizServiceAuthService()).toThrow('unavailable');
		writeFileSync(join(directory, 'short'), 'short');
		MEET_ENV.QUIZ_SERVICE_KEY_FILE = join(directory, 'short');
		expect(() => new QuizServiceAuthService()).toThrow('unavailable');
	});
	it('accepts dedicated 256 bit key, rejects admin reuse and all wrong inputs', () => {
		const key = randomBytes(32).toString('base64url'),
			path = join(directory, 'valid');
		writeFileSync(path, key);
		MEET_ENV.QUIZ_SERVICE_KEY_FILE = path;
		const auth = new QuizServiceAuthService();
		expect(() => auth.validate(key)).not.toThrow();
		for (const input of [undefined, [key], key + 'x', key.slice(1), 'a'.repeat(1000)]) {
			expect(() => auth.validate(input)).toThrow('Invalid Quiz service credential');
		}
		MEET_ENV.INITIAL_API_KEY = key;
		expect(() => new QuizServiceAuthService()).toThrow('unavailable');
	});
});

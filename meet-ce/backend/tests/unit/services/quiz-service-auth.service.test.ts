import { afterAll, afterEach, describe, expect, it } from '@jest/globals';
import { randomBytes } from 'crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { MEET_ENV } from '../../../src/environment.js';
import { QuizServiceAuthService } from '../../../src/services/quiz-service-auth.service.js';

const configuredFile = MEET_ENV.QUIZ_SERVICE_KEY_FILE;
const adminKey = MEET_ENV.INITIAL_API_KEY;
const sources = MEET_ENV.QUIZ_SERVICE_ALLOWED_SOURCES;
const directory = mkdtempSync(join(tmpdir(), 'quiz-service-auth-'));
afterEach(() => {
	MEET_ENV.QUIZ_SERVICE_KEY_FILE = configuredFile;
	MEET_ENV.INITIAL_API_KEY = adminKey;
	MEET_ENV.QUIZ_SERVICE_ALLOWED_SOURCES = sources;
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
		MEET_ENV.QUIZ_SERVICE_ALLOWED_SOURCES = ['127.0.0.1', '::1'];
		const auth = new QuizServiceAuthService();
		expect(() => auth.validate(key, '127.0.0.1')).not.toThrow();
		for (const input of [undefined, [key], key + 'x', key.slice(1), 'a'.repeat(1000)]) {
			expect(() => auth.validate(input, '::ffff:127.0.0.1')).toThrow('Invalid Quiz service credential');
		}
		MEET_ENV.INITIAL_API_KEY = key;
		expect(() => new QuizServiceAuthService()).toThrow('unavailable');
	});
	it('requires explicit literal TCP sources and rejects absent, foreign and malformed sources', () => {
		const key = randomBytes(32).toString('base64url'),
			path = join(directory, 'source-test');
		writeFileSync(path, key);
		MEET_ENV.QUIZ_SERVICE_KEY_FILE = path;
		for (const list of [[], ['proxy.example'], ['0.0.0.0/0']]) {
			MEET_ENV.QUIZ_SERVICE_ALLOWED_SOURCES = list;
			expect(() => new QuizServiceAuthService()).toThrow('unavailable');
		}
		MEET_ENV.QUIZ_SERVICE_ALLOWED_SOURCES = ['172.30.43.2'];
		const auth = new QuizServiceAuthService();
		expect(() => auth.validate(key, '::ffff:172.30.43.2')).not.toThrow();
		for (const remote of [undefined, '127.0.0.1', '172.30.43.3', '172.30.43.2,127.0.0.1']) {
			expect(() => auth.validate(key, remote)).toThrow('source denied');
		}
	});
});

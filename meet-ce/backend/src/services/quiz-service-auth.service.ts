import { createHash, timingSafeEqual } from 'crypto';
import { readFileSync } from 'fs';
import { injectable } from 'inversify';
import { MEET_ENV } from '../environment.js';
import { OpenViduMeetError } from '../models/error.model.js';
import { quizUnavailable } from './quiz-context.service.js';

@injectable()
export class QuizServiceAuthService {
	private digest?: Buffer;

	constructor() {
		if (!MEET_ENV.QUIZ_SERVICE_KEY_FILE) return;

		try {
			const key = readFileSync(MEET_ENV.QUIZ_SERVICE_KEY_FILE, 'utf8').trim();

			if (!/^[A-Za-z0-9_-]{43}$/.test(key) || key === MEET_ENV.INITIAL_API_KEY) throw quizUnavailable();

			this.digest = this.hash(key);
		} catch {
			throw quizUnavailable();
		}
	}

	validate(key: unknown): void {
		if (!this.digest) throw quizUnavailable();

		if (typeof key !== 'string' || key.length > 256 || !timingSafeEqual(this.digest, this.hash(key))) {
			throw new OpenViduMeetError('Unauthorized', 'Invalid Quiz service credential', 401);
		}
	}

	private hash(key: string) {
		return createHash('sha256').update(key).digest();
	}
}

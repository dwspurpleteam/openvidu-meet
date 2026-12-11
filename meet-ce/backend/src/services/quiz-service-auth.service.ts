import { createHash, timingSafeEqual } from 'crypto';
import { readFileSync } from 'fs';
import { isIP } from 'net';
import { injectable } from 'inversify';
import { MEET_ENV } from '../environment.js';
import { OpenViduMeetError } from '../models/error.model.js';
import { quizUnavailable } from './quiz-context.service.js';

@injectable()
export class QuizServiceAuthService {
	private digest?: Buffer;
	private readonly allowedSources = new Set<string>();

	constructor() {
		if (!MEET_ENV.QUIZ_SERVICE_KEY_FILE) return;

		try {
			const key = readFileSync(MEET_ENV.QUIZ_SERVICE_KEY_FILE, 'utf8').trim();

			if (!/^[A-Za-z0-9_-]{43}$/.test(key) || key === MEET_ENV.INITIAL_API_KEY) throw quizUnavailable();

			for (const configured of MEET_ENV.QUIZ_SERVICE_ALLOWED_SOURCES) {
				const address = this.address(configured);

				if (!address) throw quizUnavailable();

				this.allowedSources.add(address);
			}

			if (!this.allowedSources.size) throw quizUnavailable();

			this.digest = this.hash(key);
		} catch {
			throw quizUnavailable();
		}
	}

	validate(key: unknown, remoteAddress?: string): void {
		if (!this.digest) throw quizUnavailable();

		const source = this.address(remoteAddress);

		if (!source || !this.allowedSources.has(source)) {
			throw new OpenViduMeetError('Forbidden', 'Quiz service source denied', 403);
		}

		if (typeof key !== 'string' || key.length > 256 || !timingSafeEqual(this.digest, this.hash(key))) {
			throw new OpenViduMeetError('Unauthorized', 'Invalid Quiz service credential', 401);
		}
	}

	private address(value: unknown): string | undefined {
		if (typeof value !== 'string') return;

		const address = value.startsWith('::ffff:') ? value.slice(7) : value;

		if (!isIP(address)) return;

		try {
			return isIP(address) === 6 ? new URL('http://[' + address + ']').hostname.slice(1, -1) : address;
		} catch {
			return;
		}
	}

	private hash(key: string) {
		return createHash('sha256').update(key).digest();
	}
}

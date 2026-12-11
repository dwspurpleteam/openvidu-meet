import { createHash, timingSafeEqual } from 'crypto';
import { readFileSync } from 'fs';
import { isIP } from 'net';
import { injectable } from 'inversify';
import { z } from 'zod';
import { MEET_ENV } from '../environment.js';
import { OpenViduMeetError } from '../models/error.model.js';

const apiUrl = z
	.string()
	.max(2048)
	.refine((value) => {
		try {
			const url = new URL(value);
			return (
				url.protocol === 'https:' &&
				!url.username &&
				!url.password &&
				!url.search &&
				!url.hash &&
				url.href === value &&
				!value.endsWith('/') &&
				!/[\\%\s]/.test(value)
			);
		} catch {
			return false;
		}
	});
const integration = z
	.object({
		pluginId: z.string().min(1).max(256),
		launchEnabled: z.boolean(),
		apiBaseUrl: apiUrl,
		serviceKeyFile: z.string().min(1),
		allowedSources: z.array(z.string().refine((ip) => !!isIP(ip))).min(1),
		scopes: z.array(z.enum(['grant.verify', 'call.roster.read', 'call.lifecycle.read']))
	})
	.strict();
const config = z.object({ schemaVersion: z.literal(1), plugins: z.array(integration).max(128) }).strict();
export type PluginIntegration = z.infer<typeof integration>;
const unavailable = () => new OpenViduMeetError('Service Unavailable', 'Plugin integration unavailable', 503);

@injectable()
export class PluginServiceAuthService {
	private readonly entries: { value: PluginIntegration; digest: Buffer }[] = [];
	constructor() {
		if (!MEET_ENV.PLUGIN_INTEGRATION_CONFIG_FILE) return;

		try {
			const parsed = config.parse(JSON.parse(readFileSync(MEET_ENV.PLUGIN_INTEGRATION_CONFIG_FILE, 'utf8')));

			for (const value of parsed.plugins) {
				const key = readFileSync(value.serviceKeyFile, 'utf8').trim();
				const digest = this.hash(key);

				if (
					!/^[A-Za-z0-9_-]{43}$/.test(key) ||
					key === MEET_ENV.INITIAL_API_KEY ||
					this.entries.some(
						(entry) => entry.value.pluginId === value.pluginId || timingSafeEqual(entry.digest, digest)
					)
				)
					throw unavailable();

				this.entries.push({ value, digest });
			}
		} catch {
			throw unavailable();
		}
	}

	get(pluginId: string): PluginIntegration {
		const entry = this.entries.find((item) => item.value.pluginId === pluginId);

		if (!entry) throw unavailable();

		return entry.value;
	}

	validate(header: unknown, remoteAddress?: string): PluginIntegration {
		if (typeof header !== 'string' || !/^Bearer [A-Za-z0-9_-]{43}$/.test(header)) {
			throw new OpenViduMeetError('Unauthorized', 'Invalid service credential', 401);
		}

		const digest = this.hash(header.slice(7));
		const entry = this.entries.find((item) => timingSafeEqual(item.digest, digest));

		if (!entry) throw new OpenViduMeetError('Unauthorized', 'Invalid service credential', 401);

		const source = remoteAddress?.replace(/^::ffff:/, '');

		if (!source || !entry.value.allowedSources.includes(source)) {
			throw new OpenViduMeetError('Forbidden', 'Service source denied', 403);
		}

		return entry.value;
	}

	private hash(key: string) {
		return createHash('sha256').update(key).digest();
	}
}

import { createHash, timingSafeEqual } from 'crypto';
import { lookup } from 'node:dns/promises';
import { readFileSync } from 'fs';
import { isIP } from 'net';
import { injectable } from 'inversify';
import { z } from 'zod';
import { MEET_ENV } from '../environment.js';
import { OpenViduMeetError } from '../models/error.model.js';

const serviceName = /^docker:[a-z][a-z0-9-]{0,62}$/;

async function matchesSource(sources: string[], address: string): Promise<boolean> {
	if (sources.includes(address)) return true;

	for (const source of sources) {
		if (!serviceName.test(source)) continue;

		const peers = await lookup(source.slice('docker:'.length), { all: true });

		if (peers.some((peer) => peer.address === address)) return true;
	}

	return false;
}

const integration = z
	.object({
		pluginId: z.string().min(1).max(256),
		serviceKey: z.string().min(1).optional(),
		serviceKeyFile: z.string().min(1).optional(),
		allowedSources: z.array(z.string().refine((source) => !!isIP(source) || serviceName.test(source))).min(1),
		scopes: z.array(z.enum(['grant.verify', 'call.roster.read', 'call.lifecycle.read']))
	})
	.strict();
const config = z.object({ schemaVersion: z.literal(1), plugins: z.array(integration).max(128) }).strict();
export type PluginIntegration = Omit<z.infer<typeof integration>, 'serviceKey' | 'serviceKeyFile'>;
const unavailable = () => new OpenViduMeetError('Service Unavailable', 'Plugin integration unavailable', 503);

@injectable()
export class PluginServiceAuthService {
	private readonly entries: { value: PluginIntegration; digest: Buffer }[] = [];
	constructor() {
		if (!MEET_ENV.PLUGIN_INTEGRATION_CONFIG_FILE) return;

		try {
			const parsed = config.parse(JSON.parse(readFileSync(MEET_ENV.PLUGIN_INTEGRATION_CONFIG_FILE, 'utf8')));

			for (const { serviceKey, serviceKeyFile, ...value } of parsed.plugins) {
				if (Boolean(serviceKey) === Boolean(serviceKeyFile)) throw unavailable();

				const key = serviceKeyFile ? readFileSync(serviceKeyFile, 'utf8').trim() : serviceKey;

				if (!key || !/^[A-Za-z0-9_-]{43}$/.test(key)) throw unavailable();

				const digest = this.hash(key);

				if (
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

	async validate(header: unknown, remoteAddress?: string): Promise<PluginIntegration> {
		if (typeof header !== 'string' || !/^Bearer [A-Za-z0-9_-]{43}$/.test(header)) {
			throw new OpenViduMeetError('Unauthorized', 'Invalid service credential', 401);
		}

		const digest = this.hash(header.slice(7));
		const entry = this.entries.find((item) => timingSafeEqual(item.digest, digest));

		if (!entry) throw new OpenViduMeetError('Unauthorized', 'Invalid service credential', 401);

		const source = remoteAddress?.replace(/^::ffff:/, '');

		if (!source || !(await matchesSource(entry.value.allowedSources, source))) {
			throw new OpenViduMeetError('Forbidden', 'Service source denied', 403);
		}

		return entry.value;
	}

	private hash(key: string) {
		return createHash('sha256').update(key).digest();
	}
}

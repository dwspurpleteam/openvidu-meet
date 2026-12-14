import { afterAll, afterEach, describe, expect, it } from '@jest/globals';
import { randomBytes } from 'crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { MEET_ENV } from '../../../src/environment.js';
import { PluginServiceAuthService } from '../../../src/services/plugin-service-auth.service.js';
const previous = MEET_ENV.PLUGIN_INTEGRATION_CONFIG_FILE;
const admin = MEET_ENV.INITIAL_API_KEY;
const directory = mkdtempSync(join(tmpdir(), 'plugin-service-auth-'));
const file = join(directory, 'config');
const key = randomBytes(32).toString('base64url');
const keyFile = join(directory, 'key');
writeFileSync(keyFile, key);
function configure(patch: object = {}) {
	MEET_ENV.PLUGIN_INTEGRATION_CONFIG_FILE = file;
	writeFileSync(
		file,
		JSON.stringify({
			schemaVersion: 1,
			plugins: [
				{
					pluginId: 'probe',
					launchEnabled: true,
					apiBaseUrl: 'https://plugins.example/probe/api',
					serviceKeyFile: keyFile,
					allowedSources: ['127.0.0.1'],
					scopes: ['grant.verify'],
					...patch
				}
			]
		})
	);
}
afterEach(() => {
	MEET_ENV.PLUGIN_INTEGRATION_CONFIG_FILE = previous;
	MEET_ENV.INITIAL_API_KEY = admin;
});
afterAll(() => {
	rmSync(directory, { recursive: true });
});
describe('per-plugin service credential', () => {
	it('fails closed without configuration and with invalid config, key or destination', () => {
		MEET_ENV.PLUGIN_INTEGRATION_CONFIG_FILE = '';
		expect(() => new PluginServiceAuthService().validate('Bearer ' + key, '127.0.0.1')).toThrow();
		for (const patch of [
			{ serviceKeyFile: join(directory, 'missing') },
			{ allowedSources: [] },
			{ allowedSources: ['0.0.0.0/0'] },
			{ apiBaseUrl: 'http://plugins.example/api' },
			{ apiBaseUrl: 'https://user@plugins.example/api' },
			{ apiBaseUrl: 'https://plugins.example/a/../api' },
			{ apiBaseUrl: 'https://plugins.example/api?key=value' },
			{ scopes: ['admin'] }
		]) {
			configure(patch);
			expect(() => new PluginServiceAuthService()).toThrow('unavailable');
		}
	});
	it('authenticates its identity and rejects bad keys, sources and admin reuse', () => {
		configure();
		const auth = new PluginServiceAuthService();
		expect(auth.validate('Bearer ' + key, '::ffff:127.0.0.1').pluginId).toBe('probe');
		for (const input of [undefined, [key], key, 'Bearer ' + key + 'x', 'Bearer ' + key.slice(1)]) {
			expect(() => auth.validate(input, '127.0.0.1')).toThrow('Invalid service credential');
		}
		for (const source of [undefined, '172.30.43.3', '127.0.0.1,172.30.43.2']) {
			expect(() => auth.validate('Bearer ' + key, source)).toThrow('source denied');
		}
		MEET_ENV.INITIAL_API_KEY = key;
		expect(() => new PluginServiceAuthService()).toThrow('unavailable');
	});
});

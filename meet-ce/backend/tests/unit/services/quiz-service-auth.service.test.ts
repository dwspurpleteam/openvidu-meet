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
	it('fails closed without configuration and with invalid config, key or destination', async () => {
		MEET_ENV.PLUGIN_INTEGRATION_CONFIG_FILE = '';
		await expect(new PluginServiceAuthService().validate('Bearer ' + key, '127.0.0.1')).rejects.toThrow();
		for (const patch of [
			{ serviceKeyFile: join(directory, 'missing') },
			{ serviceKeyFile: undefined },
			{ serviceKey: key },
			{ serviceKeyFile: undefined, serviceKey: 'invalid' },
			{ allowedSources: [] },
			{ allowedSources: ['docker:example.org'] },
			{ allowedSources: ['0.0.0.0/0'] },
			{ apiBaseUrl: 'https://plugins.example/api' },
			{ launchEnabled: true },
			{ scopes: ['admin'] }
		]) {
			configure(patch);
			expect(() => new PluginServiceAuthService()).toThrow('unavailable');
		}
	});

	it('reads an inline key without exposing it in the plugin identity', async () => {
		configure({ serviceKeyFile: undefined, serviceKey: key });
		const auth = new PluginServiceAuthService();
		const plugin = await auth.validate('Bearer ' + key, '127.0.0.1');

		expect(plugin).toEqual({ pluginId: 'probe', allowedSources: ['127.0.0.1'], scopes: ['grant.verify'] });
		expect(auth.get('probe')).toEqual(plugin);
	});

	it('checks the service address and still requires its own key', async () => {
		configure({ allowedSources: ['docker:localhost'] });
		const auth = new PluginServiceAuthService();

		await expect(auth.validate('Bearer ' + key, '127.0.0.1')).resolves.toMatchObject({ pluginId: 'probe' });
		await expect(auth.validate('Bearer ' + key, '192.0.2.1')).rejects.toThrow('source denied');
		await expect(auth.validate(undefined, '127.0.0.1')).rejects.toThrow('Invalid service credential');
	});

	it('authenticates its identity and rejects bad keys, sources and admin reuse', async () => {
		configure();
		const auth = new PluginServiceAuthService();
		expect((await auth.validate('Bearer ' + key, '::ffff:127.0.0.1')).pluginId).toBe('probe');
		for (const input of [undefined, [key], key, 'Bearer ' + key + 'x', 'Bearer ' + key.slice(1)]) {
			await expect(auth.validate(input, '127.0.0.1')).rejects.toThrow('Invalid service credential');
		}
		for (const source of [undefined, '172.30.43.3', '127.0.0.1,172.30.43.2']) {
			await expect(auth.validate('Bearer ' + key, source)).rejects.toThrow('source denied');
		}
		MEET_ENV.INITIAL_API_KEY = key;
		expect(() => new PluginServiceAuthService()).toThrow('unavailable');
	});
});

import { describe, expect, it } from 'vitest';
import { buildRestPlugins, createRestApp } from '../../src/index.ts';

describe('starter option names', () => {
  it('refuses a misspelt name and says which names exist', () => {
    expect(() => createRestApp({ databse: { type: 'memory' } } as never)).toThrow(
      /'databse' is not an option of the starter.*\bdatabase\b/,
    );
    expect(() => buildRestPlugins({ realtime: { webscoket: {} } } as never)).toThrow(
      /'realtime\.webscoket' is not an option.*\bwebsocket\b/,
    );
  });

  it.each(['x', 1, true, []])('refuses %j in place of the options', (options) => {
    expect(() => createRestApp(options as never)).toThrow("rest-starter: 'options' must be");
  });

  it('leaves out health, metrics and OpenAPI for false, and their routes with them', async () => {
    const off = { health: false, metrics: false, openapi: false } as const;
    const names = buildRestPlugins(off).map((plugin) => plugin.name);
    expect(names).toEqual([
      'runtime',
      'config-plugin',
      'logger-plugin',
      'validation-plugin',
      'http-security-plugin',
      'decorator-plugin',
    ]);
    const paths = ['/health', '/live', '/metrics', '/openapi.json', '/docs'];
    const statuses = async (options: Parameters<typeof createRestApp>[0]) => {
      const app = createRestApp({ ...options, logger: { level: 'error' } });
      await app.start();
      try {
        return await Promise.all(
          paths.map(async (url) => (await app.inject({ method: 'GET', url })).statusCode),
        );
      } finally {
        await app.stop();
      }
    };
    expect(await statuses(off)).toEqual(paths.map(() => 404));
    expect((await statuses({})).slice(0, 4)).toEqual([200, 200, 200, 200]);
  });
});

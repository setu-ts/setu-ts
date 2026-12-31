/**
 * Startup warning for routes an earlier route always answers.
 *
 * Every reported pair is proven by a real request: the earlier handler
 * answers. Pairs that must not be reported are proven the other way, with
 * both handlers answering.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, IPluginContext, LogMetadata } from '@setu-ts/common';
import { createApplication } from '../../src/application/application.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { recordingLogger } from '../fixtures/recording-logger.ts';
import type { LogCall } from '../fixtures/recording-logger.ts';

/** The fake runtime every application in this file needs. */
function runtimePlugin(): IPlugin {
  const fake = createFakeRuntime();
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
    },
  };
}

const PREFIX = 'Routes that an earlier route always answers: ';

/** The warn calls carrying the unreachable-route warning. */
function unreachableWarnings(calls: readonly LogCall[]): LogCall[] {
  return calls.filter((call) => call.level === 'warn' && call.message.startsWith(PREFIX));
}

/** The `unreachable` metadata of one warning, as `{ route, answeredBy }` pairs. */
function unreachableMetadata(call: LogCall): Array<{ route: string; answeredBy: string }> {
  const metadata = call.metadata as LogMetadata;
  return metadata['unreachable'] as Array<{ route: string; answeredBy: string }>;
}

describe('unreachable routes at start', () => {
  it('warns once for a renamed parameter and a trailing slash, and the earlier route answers', async () => {
    const calls: LogCall[] = [];
    const app = createApplication({ plugins: [runtimePlugin(), recordingLogger(calls)] });
    app.router.get('/r/:id', (c) => c.response.json({ handler: 'first' }));
    app.router.get('/r/:slug', (c) => c.response.json({ handler: 'second' }));
    app.router.get('/a', (c) => c.response.json({ handler: 'a' }));
    app.router.get('/a/', (c) => c.response.json({ handler: 'a-slash' }));
    await app.start();
    try {
      const warnings = unreachableWarnings(calls);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toBe(
        'Routes that an earlier route always answers: ' +
          'GET /r/:slug (GET /r/:id, registered by the application), ' +
          'GET /a/ (GET /a, registered by the application).',
      );
      expect(unreachableMetadata(warnings[0]!)).toEqual([
        { route: 'GET /r/:slug', answeredBy: 'GET /r/:id' },
        { route: 'GET /a/', answeredBy: 'GET /a' },
      ]);
      expect(await (await app.inject({ method: 'GET', url: '/r/42' })).json()).toEqual({
        handler: 'first',
      });
      expect(await (await app.inject({ method: 'GET', url: '/a/' })).json()).toEqual({
        handler: 'a',
      });
    } finally {
      await app.stop();
    }
  });

  it('names the plugin that registered the earlier route', async () => {
    const calls: LogCall[] = [];
    const firstPlugin: IPlugin = {
      name: 'first-plugin',
      version: '1.0.0',
      register(ctx: IPluginContext): void {
        ctx.router.get('/r/:id', (c) => c.response.json({ handler: 'first' }));
        ctx.router.get('/r/:slug', (c) => c.response.json({ handler: 'second' }));
      },
    };
    const app = createApplication({
      plugins: [runtimePlugin(), recordingLogger(calls), firstPlugin],
    });
    await app.start();
    try {
      const warnings = unreachableWarnings(calls);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toBe(
        'Routes that an earlier route always answers: ' +
          "GET /r/:slug (GET /r/:id, registered by plugin 'first-plugin').",
      );
      expect(await (await app.inject({ method: 'GET', url: '/r/42' })).json()).toEqual({
        handler: 'first',
      });
    } finally {
      await app.stop();
    }
  });

  it('warns for a parameter route written with a trailing slash after the plain one', async () => {
    const calls: LogCall[] = [];
    const app = createApplication({ plugins: [runtimePlugin(), recordingLogger(calls)] });
    app.router.get('/r/:id', (c) => c.response.json({ handler: 'first' }));
    app.router.get('/r/:id/', (c) => c.response.json({ handler: 'second' }));
    await app.start();
    try {
      const warnings = unreachableWarnings(calls);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toBe(
        'Routes that an earlier route always answers: ' +
          'GET /r/:id/ (GET /r/:id, registered by the application).',
      );
      expect(await (await app.inject({ method: 'GET', url: '/r/42' })).json()).toEqual({
        handler: 'first',
      });
    } finally {
      await app.stop();
    }
  });

  it('warns for two wildcard routes that both end with a slash', async () => {
    const calls: LogCall[] = [];
    const app = createApplication({ plugins: [runtimePlugin(), recordingLogger(calls)] });
    app.router.get('/r/:id/*/', (c) => c.response.json({ handler: 'first' }));
    app.router.get('/r/:slug/*/', (c) => c.response.json({ handler: 'second' }));
    await app.start();
    try {
      expect(unreachableWarnings(calls).flatMap(unreachableMetadata)).toEqual([
        { route: 'GET /r/:slug/*/', answeredBy: 'GET /r/:id/*/' },
      ]);
      const answer = await app.inject({ method: 'GET', url: '/r/1/x/' });
      expect(answer.json()).toEqual({ handler: 'first' });
    } finally {
      await app.stop();
    }
  });

  it('reports every later route against the first claimant', async () => {
    const calls: LogCall[] = [];
    const app = createApplication({ plugins: [runtimePlugin(), recordingLogger(calls)] });
    app.router.get('/r/:id', (c) => c.response.json({ handler: 'first' }));
    app.router.get('/r/:slug', (c) => c.response.json({ handler: 'second' }));
    app.router.get('/r/:name', (c) => c.response.json({ handler: 'third' }));
    await app.start();
    try {
      const warnings = unreachableWarnings(calls);
      expect(warnings).toHaveLength(1);
      expect(unreachableMetadata(warnings[0]!)).toEqual([
        { route: 'GET /r/:slug', answeredBy: 'GET /r/:id' },
        { route: 'GET /r/:name', answeredBy: 'GET /r/:id' },
      ]);
      expect(await (await app.inject({ method: 'GET', url: '/r/42' })).json()).toEqual({
        handler: 'first',
      });
    } finally {
      await app.stop();
    }
  });

  it('does not warn for /a after /a/, and both answer', async () => {
    const calls: LogCall[] = [];
    const app = createApplication({ plugins: [runtimePlugin(), recordingLogger(calls)] });
    app.router.get('/a/', (c) => c.response.json({ handler: 'a-slash' }));
    app.router.get('/a', (c) => c.response.json({ handler: 'a' }));
    await app.start();
    try {
      expect(unreachableWarnings(calls)).toHaveLength(0);
      expect(await (await app.inject({ method: 'GET', url: '/a/' })).json()).toEqual({
        handler: 'a-slash',
      });
      expect(await (await app.inject({ method: 'GET', url: '/a' })).json()).toEqual({
        handler: 'a',
      });
    } finally {
      await app.stop();
    }
  });

  it('does not warn across methods, and both answer', async () => {
    const calls: LogCall[] = [];
    const app = createApplication({ plugins: [runtimePlugin(), recordingLogger(calls)] });
    app.router.get('/m/:id', (c) => c.response.json({ handler: 'get' }));
    app.router.post('/m/:slug', (c) => c.response.json({ handler: 'post' }));
    await app.start();
    try {
      expect(unreachableWarnings(calls)).toHaveLength(0);
      expect(await (await app.inject({ method: 'GET', url: '/m/1' })).json()).toEqual({
        handler: 'get',
      });
      expect(await (await app.inject({ method: 'POST', url: '/m/1' })).json()).toEqual({
        handler: 'post',
      });
    } finally {
      await app.stop();
    }
  });

  it('does not warn across declared versions under a header strategy, and both answer', async () => {
    const calls: LogCall[] = [];
    const app = createApplication({
      versioning: { strategy: 'header', header: 'X-API-Version' },
      plugins: [runtimePlugin(), recordingLogger(calls)],
    });
    app.router.get('/items/:id', {
      version: '1',
      handler: (c) => c.response.json({ handler: 'v1' }),
    });
    app.router.get('/items/:slug', {
      version: '2',
      handler: (c) => c.response.json({ handler: 'v2' }),
    });
    await app.start();
    try {
      expect(unreachableWarnings(calls)).toHaveLength(0);
      expect(
        await (
          await app.inject({
            method: 'GET',
            url: '/items/1',
            headers: { 'x-api-version': '1' },
          })
        ).json(),
      ).toEqual({ handler: 'v1' });
      expect(
        await (
          await app.inject({
            method: 'GET',
            url: '/items/1',
            headers: { 'x-api-version': '2' },
          })
        ).json(),
      ).toEqual({ handler: 'v2' });
    } finally {
      await app.stop();
    }
  });

  it('warns for the same declared version under a header strategy', async () => {
    const calls: LogCall[] = [];
    const app = createApplication({
      versioning: { strategy: 'header', header: 'X-API-Version' },
      plugins: [runtimePlugin(), recordingLogger(calls)],
    });
    app.router.get('/items/:id', {
      version: '1',
      handler: (c) => c.response.json({ handler: 'first' }),
    });
    app.router.get('/items/:slug', {
      version: '1',
      handler: (c) => c.response.json({ handler: 'second' }),
    });
    await app.start();
    try {
      const warnings = unreachableWarnings(calls);
      expect(warnings).toHaveLength(1);
      expect(unreachableMetadata(warnings[0]!)).toEqual([
        { route: 'GET /items/:slug', answeredBy: 'GET /items/:id' },
      ]);
      expect(
        await (
          await app.inject({
            method: 'GET',
            url: '/items/1',
            headers: { 'x-api-version': '1' },
          })
        ).json(),
      ).toEqual({ handler: 'first' });
    } finally {
      await app.stop();
    }
  });

  it('caps the warning at 20 entries plus a count', async () => {
    const calls: LogCall[] = [];
    const app = createApplication({ plugins: [runtimePlugin(), recordingLogger(calls)] });
    app.router.get('/cap/:id', (c) => c.response.json({ handler: 'first' }));
    for (let index = 1; index <= 25; index++) {
      app.router.get(`/cap/:name${index}`, (c) => c.response.json({ handler: 'later' }));
    }
    await app.start();
    try {
      const warnings = unreachableWarnings(calls);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toContain('(and 5 more).');
      expect(warnings[0]?.message).toContain('GET /cap/:name20');
      expect(warnings[0]?.message).not.toContain('GET /cap/:name21');
      expect(unreachableMetadata(warnings[0]!)).toHaveLength(20);
      expect(await (await app.inject({ method: 'GET', url: '/cap/1' })).json()).toEqual({
        handler: 'first',
      });
    } finally {
      await app.stop();
    }
  });

  it('does not warn when no logger is registered', async () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    app.router.get('/r/:id', (c) => c.response.json({ handler: 'first' }));
    app.router.get('/r/:slug', (c) => c.response.json({ handler: 'second' }));
    await app.start();
    try {
      expect(await (await app.inject({ method: 'GET', url: '/r/42' })).json()).toEqual({
        handler: 'first',
      });
    } finally {
      await app.stop();
    }
  });

  it('does not check a route registered after start', async () => {
    const calls: LogCall[] = [];
    const app = createApplication({ plugins: [runtimePlugin(), recordingLogger(calls)] });
    app.router.get('/late/:id', (c) => c.response.json({ handler: 'first' }));
    await app.start();
    try {
      expect(unreachableWarnings(calls)).toHaveLength(0);
      app.router.get('/late/:slug', (c) => c.response.json({ handler: 'second' }));
      expect(unreachableWarnings(calls)).toHaveLength(0);
      expect(await (await app.inject({ method: 'GET', url: '/late/1' })).json()).toEqual({
        handler: 'first',
      });
    } finally {
      await app.stop();
    }
  });
});

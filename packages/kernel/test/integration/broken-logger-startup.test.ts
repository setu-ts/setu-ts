/**
 * A logger registered by hand never decides whether the application starts.
 *
 * `LoggerPlugin` contains a broken sink itself. A logger put in the registry
 * directly has nothing around it but the kernel's own guard.
 */
import process from 'node:process';
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, IPlugin, IPluginContext } from '@setu-ts/common';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createApplication } from '../../src/index.ts';
import { unusedPort } from '../../../../test/node-helpers.ts';

/** A logger whose every method is `method`, a plain function rather than a spy. */
function loggerOf(method: (message: string) => unknown): ILogger {
  const logger = {
    level: 'trace',
    fatal: method,
    error: method,
    warn: method,
    info: method,
    debug: method,
    trace: method,
    child: method,
  };
  return logger as unknown as ILogger;
}

function throwing(lines: string[]): ILogger {
  return loggerOf((message) => {
    lines.push(message);
    throw new Error('sink');
  });
}

function rejecting(lines: string[]): ILogger {
  return loggerOf((message) => {
    lines.push(message);
    return Promise.reject(new Error('sink'));
  });
}

/** Registers `value` under `token` before the plugins that use it. */
function provide(token: string, value: object): IPlugin {
  return {
    name: `provide-${token}`,
    version: '1.0.0',
    priority: 100,
    provides: [token],
    register: (ctx) => ctx.services.register(token, value),
  };
}

/** Logs through `ctx.logger` while registering, as many plugins do. */
function chatty(use: (ctx: IPluginContext) => void): IPlugin {
  return { name: 'chatty', version: '1.0.0', register: use };
}

/** Runs `work` and returns the rejections nothing handled meanwhile. */
async function unhandledDuring(work: () => Promise<void>): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const record = (reason: unknown): void => void unhandled.push(reason);
  process.on('unhandledRejection', record);
  try {
    await work();
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    process.off('unhandledRejection', record);
  }
  return unhandled;
}

describe('a broken logger registered by hand', () => {
  it('lets the application listen and stop when its methods reject', async () => {
    const lines: string[] = [];
    const unhandled = await unhandledDuring(async () => {
      const app = createApplication({
        plugins: [RuntimePlugin(), provide(CAPABILITIES.LOGGER, rejecting(lines))],
      });
      await app.start({ port: await unusedPort(), hostname: '127.0.0.1' });
      await app.stop();
    });
    expect(lines).toContain('Server listening');
    expect(unhandled).toEqual([]);
  });

  it('starts with a route whose response schema nothing enforces', async () => {
    const lines: string[] = [];
    const app = createApplication({
      plugins: [RuntimePlugin(), provide(CAPABILITIES.LOGGER, throwing(lines))],
    });
    app.router.get('/documented', {
      schema: { response: { 200: { type: 'object' } } },
      handler: (ctx) => ctx.response.json({ ok: true }),
    });
    await app.start();
    expect(lines).toEqual([expect.stringContaining('GET /documented 200')]);
    expect((await app.inject({ method: 'GET', url: '/documented' })).statusCode).toBe(200);
    await app.stop();
  });

  it.each([
    ['throwing', throwing],
    ['rejecting', rejecting],
  ])('does not reach a plugin that logs through ctx.logger (%s)', async (_label, broken) => {
    const lines: string[] = [];
    const unhandled = await unhandledDuring(async () => {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          provide(CAPABILITIES.LOGGER, broken(lines)),
          chatty((ctx) => {
            ctx.logger?.debug('registered');
            ctx.logger?.child({ plugin: 'chatty' }).info('from the child');
          }),
        ],
      });
      await app.start();
      await app.stop();
    });
    expect(lines).toEqual(expect.arrayContaining(['registered', 'from the child']));
    expect(unhandled).toEqual([]);
  });

  it('contains a failed cleanup report', async () => {
    const lines: string[] = [];
    const unhandled = await unhandledDuring(async () => {
      const app = createApplication({
        plugins: [RuntimePlugin(), provide(CAPABILITIES.LOGGER, rejecting(lines))],
      });
      app.router.get('/', (ctx) => {
        ctx.defer?.(() => {
          throw new Error('cleanup');
        });
        return ctx.response.json({});
      });
      await app.start();
      expect((await app.inject({ method: 'GET', url: '/' })).statusCode).toBe(200);
      await app.stop();
    });
    expect(lines).toContain('Deferred request cleanup failed');
    expect(unhandled).toEqual([]);
  });
});

describe('ctx.logger', () => {
  it('is one wrapper per registered logger, while the registry keeps the original', async () => {
    const first = loggerOf(() => {});
    const second = loggerOf(() => {});
    const seen: Array<ILogger | undefined> = [];
    let registered: ILogger | undefined;
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        chatty((ctx) => {
          seen.push(ctx.logger);
          ctx.services.register(CAPABILITIES.LOGGER, first);
          seen.push(ctx.logger, ctx.logger);
          ctx.services.register(CAPABILITIES.LOGGER, second, { override: true });
          seen.push(ctx.logger);
          seen.push(Object.getOwnPropertyDescriptor(ctx, 'logger')?.value as ILogger);
          registered = ctx.services.get<ILogger>(CAPABILITIES.LOGGER);
        }),
      ],
    });
    await app.start();
    await app.stop();
    expect(seen[0]).toBeUndefined();
    expect(seen[1]).not.toBe(first);
    expect(seen[2]).toBe(seen[1]);
    expect(seen[3]).not.toBe(seen[1]);
    expect(seen[4]).toBe(seen[3]);
    expect(registered).toBe(second);
  });
});

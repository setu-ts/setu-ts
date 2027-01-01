/**
 * What the process says when it stops, fails or is cut off, and the shutdown
 * drain: the fatal-error log, the stop and drain lines, the configurable drain
 * bound, the drain-start hook for the adapter, and a stop during start.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { FatalErrorOrigin, IHttpAdapter, IPlugin, IPluginContext } from '@setu-ts/common';

import { createApplication, StartCancelledError } from '../../src/index.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { recordingLogger, withMessage } from '../fixtures/recording-logger.ts';
import type { LogCall } from '../fixtures/recording-logger.ts';

type Fake = ReturnType<typeof createFakeRuntime>;

/** A runtime plugin over a fake, with an optional hook into its context. */
function runtimeWith(
  fake: Fake,
  onRegister?: (ctx: IPluginContext) => void,
  adapter: IHttpAdapter = fake.adapter,
): IPlugin {
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
      ctx.services.register(CAPABILITIES.HTTP_ADAPTER, adapter);
      onRegister?.(ctx);
    },
  };
}

/** Lets pending promise callbacks run. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Advances the fake clock in drain-poll steps, letting the drain loop run between them. */
async function advance(fake: Fake, ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += 50) {
    fake.tick(50);
    await flush();
  }
}

/** A promise with its resolver exposed. */
function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Whether a promise has settled after the queue drains. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await flush();
  return done;
}

describe('fatal-error log (V13-11)', () => {
  it('subscribes once at start, logs a fatal line, and unsubscribes at stop', async () => {
    const fake = createFakeRuntime();
    const handlers: ((error: unknown, origin: FatalErrorOrigin) => void)[] = [];
    let unsubscribed = 0;
    Object.assign(fake.runtime, {
      onFatalError: (handler: (error: unknown, origin: FatalErrorOrigin) => void) => {
        handlers.push(handler);
        return () => {
          unsubscribed++;
        };
      },
    });
    const calls: LogCall[] = [];
    const app = createApplication({ plugins: [runtimeWith(fake), recordingLogger(calls)] });
    await app.start();
    expect(handlers).toHaveLength(1);

    handlers[0]!(new Error('boom'), 'unhandledRejection');
    const [line] = withMessage(calls, 'Process failed');
    expect(line?.level).toBe('fatal');
    expect(line?.metadata).toMatchObject({
      origin: 'unhandledRejection',
      error: 'Error: boom',
    });

    const stopping = app.stop();
    await advance(fake, 100);
    await stopping;
    expect(unsubscribed).toBe(1);
  });

  it('unsubscribes after a failed start and is silent without a logger', async () => {
    const fake = createFakeRuntime();
    const handlers: ((error: unknown, origin: FatalErrorOrigin) => void)[] = [];
    let unsubscribed = 0;
    Object.assign(fake.runtime, {
      onFatalError: (handler: (error: unknown, origin: FatalErrorOrigin) => void) => {
        handlers.push(handler);
        return () => {
          unsubscribed++;
        };
      },
    });
    const app = createApplication({
      plugins: [
        runtimeWith(fake, (ctx) => {
          ctx.lifecycle.onInit(() => {
            throw new Error('init failed');
          });
        }),
      ],
    });
    await expect(app.start()).rejects.toThrow('init failed');
    expect(unsubscribed).toBe(1);
    // No logger: the handler is a no-op rather than a throw.
    expect(() => handlers[0]!(new Error('late'), 'uncaughtException')).not.toThrow();
  });
});

it('logs a hook that fails after a failed start and keeps the start error', async () => {
  const calls: LogCall[] = [];
  const app = createApplication({
    plugins: [
      recordingLogger(calls),
      runtimeWith(createFakeRuntime(), (ctx) => {
        for (const phase of ['onStopping', 'onShutdown', 'onClose'] as const) {
          ctx.lifecycle[phase](() => {
            throw new Error(`${phase} failed`);
          });
        }
        ctx.lifecycle.onInit(() => {
          throw new Error('init failed');
        });
      }),
    ],
  });
  await expect(app.start()).rejects.toThrow('init failed');
  const lines = withMessage(calls, 'A hook failed after a failed start');
  expect(lines.map(({ level }) => level)).toEqual(['warn', 'warn', 'warn']);
  expect(lines.map(({ metadata }) => metadata?.error)).toEqual([
    expect.stringContaining('onStopping failed'),
    expect.stringContaining('onShutdown failed'),
    expect.stringContaining('onClose failed'),
  ]);
});

describe('stop and drain log lines (V13-13)', () => {
  it('logs stopping, drain finished and stopped', async () => {
    const fake = createFakeRuntime();
    const calls: LogCall[] = [];
    const app = createApplication({ plugins: [runtimeWith(fake), recordingLogger(calls)] });
    await app.start({ port: 4200 });
    const stopping = app.stop();
    await advance(fake, 100);
    await stopping;

    expect(withMessage(calls, 'Server stopping')[0]).toMatchObject({
      level: 'info',
      metadata: { inFlight: 0 },
    });
    expect(withMessage(calls, 'Shutdown drain finished')[0]).toMatchObject({
      level: 'info',
      metadata: { remaining: 0, timedOut: false },
    });
    const [stopped] = withMessage(calls, 'Server stopped');
    expect(stopped?.level).toBe('info');
    expect(typeof stopped?.metadata?.['durationMs']).toBe('number');
    const order = calls.map((call) => call.message);
    expect(order.indexOf('Server stopping')).toBeLessThan(order.indexOf('Shutdown drain finished'));
    expect(order.indexOf('Shutdown drain finished')).toBeLessThan(order.indexOf('Server stopped'));
  });

  it('warns when the drain times out and when a hook fails', async () => {
    const fake = createFakeRuntime();
    const calls: LogCall[] = [];
    const held = deferred();
    const app = createApplication({
      plugins: [
        runtimeWith(fake, (ctx) => {
          ctx.lifecycle.onShutdown(() => {
            throw new Error('shutdown hook failed');
          });
        }),
        recordingLogger(calls),
      ],
    });
    app.router.get('/held', async (ctx) => {
      await held.promise;
      return ctx.response.text('late');
    });
    await app.start({ port: 4201, drainTimeoutMs: 100 });
    void app.inject({ method: 'GET', url: '/held' });
    await flush();

    const stopping = app.stop();
    stopping.catch(() => undefined);
    await advance(fake, 200);
    await expect(stopping).rejects.toThrow('shutdown hook failed');

    expect(withMessage(calls, 'Shutdown drain finished')[0]).toMatchObject({
      level: 'warn',
      metadata: { remaining: 1, timedOut: true },
    });
    expect(withMessage(calls, 'Server stopped')[0]).toMatchObject({
      level: 'warn',
      metadata: { error: 'Error: shutdown hook failed' },
    });
    held.resolve();
  });

  it('stops an application that never listened with a single line', async () => {
    const fake = createFakeRuntime();
    const calls: LogCall[] = [];
    const app = createApplication({ plugins: [runtimeWith(fake), recordingLogger(calls)] });
    await app.start();
    await app.stop();
    expect(calls.map((call) => call.message)).toEqual(['Server stopped']);
  });

  it('still reports a timed-out drain of an application that never listened', async () => {
    const fake = createFakeRuntime();
    const calls: LogCall[] = [];
    const held = deferred();
    const app = createApplication({
      plugins: [runtimeWith(fake), recordingLogger(calls)],
    });
    app.router.get('/held', async (ctx) => {
      await held.promise;
      return ctx.response.text('late');
    });
    await app.start({ drainTimeoutMs: 100 });
    void app.inject({ method: 'GET', url: '/held' });
    await flush();

    const stopping = app.stop();
    await advance(fake, 200);
    await stopping;

    const messages = calls.map((call) => call.message);
    expect(messages).not.toContain('Server stopping');
    expect(withMessage(calls, 'Shutdown drain finished')).toEqual([
      expect.objectContaining({
        level: 'warn',
        metadata: expect.objectContaining({ timedOut: true }),
      }),
    ]);
    expect(messages).toContain('Server stopped');
    held.resolve();
  });
});

describe('the drain bound is one setting (V13-26)', () => {
  it('waits up to drainTimeoutMs for an in-flight request', async () => {
    const fake = createFakeRuntime();
    const held = deferred();
    const app = createApplication({ plugins: [runtimeWith(fake)] });
    app.router.get('/held', async (ctx) => {
      await held.promise;
      return ctx.response.text('done');
    });
    await app.start({ port: 4202, drainTimeoutMs: 20_000 });
    const response = app.inject({ method: 'GET', url: '/held' });
    await flush();

    const stopping = app.stop();
    await advance(fake, 15_000);
    expect(await settled(stopping)).toBe(false);
    held.resolve();
    expect((await response).body).toBe('done');
    await advance(fake, 100);
    await stopping;
  });

  it('cuts the drain at 10 s by default', async () => {
    const fake = createFakeRuntime();
    const app = createApplication({ plugins: [runtimeWith(fake)] });
    app.router.get('/held', () => new Promise<never>(() => {}));
    await app.start({ port: 4203 });
    void app.inject({ method: 'GET', url: '/held' });
    await flush();
    const stopping = app.stop();
    await advance(fake, 9_900);
    expect(await settled(stopping)).toBe(false);
    await advance(fake, 200);
    await stopping;
  });

  it.each([-1, 1.5, Number.NaN, 2_147_483_648, '5000'])(
    'refuses drainTimeoutMs %s before any plugin registers',
    async (value) => {
      const fake = createFakeRuntime();
      let registered = false;
      const app = createApplication({
        plugins: [
          runtimeWith(fake, () => {
            registered = true;
          }),
        ],
      });
      await expect(app.start({ drainTimeoutMs: value as number })).rejects.toThrow(TypeError);
      expect(registered).toBe(false);
      // Refused before registration, so the start is retryable.
      await app.start();
      expect(registered).toBe(true);
    },
  );
});

describe('drain start reaches the adapter (V13-23)', () => {
  it('calls beginDrain once, after the stopping hooks', async () => {
    const fake = createFakeRuntime();
    const order: string[] = [];
    const adapter = Object.assign(fake.adapter, {
      beginDrain: () => {
        order.push('beginDrain');
      },
    });
    const app = createApplication({
      plugins: [
        runtimeWith(
          fake,
          (ctx) => {
            ctx.lifecycle.onStopping(() => {
              order.push('stopping');
            });
          },
          adapter,
        ),
      ],
    });
    await app.start({ port: 4204 });
    const stopping = app.stop();
    await advance(fake, 100);
    await stopping;
    expect(order).toEqual(['stopping', 'beginDrain']);
  });

  it('survives a throwing beginDrain and skips it when not listening', async () => {
    const fake = createFakeRuntime();
    const calls: LogCall[] = [];
    let drains = 0;
    const adapter = Object.assign(fake.adapter, {
      beginDrain: () => {
        drains++;
        throw new Error('no sessions');
      },
    });
    const app = createApplication({
      plugins: [runtimeWith(fake, undefined, adapter), recordingLogger(calls)],
    });
    await app.start({ port: 4205 });
    const stopping = app.stop();
    await advance(fake, 100);
    await stopping;
    expect(drains).toBe(1);
    expect(withMessage(calls, 'Beginning the shutdown drain failed')[0]?.level).toBe('warn');

    const notListening = createApplication({ plugins: [runtimeWith(fake, undefined, adapter)] });
    await notListening.start();
    const second = notListening.stop();
    await advance(fake, 100);
    await second;
    expect(drains).toBe(1);
  });
});

describe('a stop during start cancels the start (V13-43)', () => {
  it('rejects start, runs the stop hooks in order, and never listens', async () => {
    const fake = createFakeRuntime();
    const calls: LogCall[] = [];
    const hanging = deferred();
    const ran: string[] = [];
    let signal: AbortSignal | undefined;
    let pluginCtx!: IPluginContext;
    const app = createApplication({
      plugins: [
        runtimeWith(fake, (ctx) => {
          pluginCtx = ctx;
          signal = ctx.signal;
          ctx.lifecycle.onClose(() => {
            ran.push('close');
          });
          ctx.lifecycle.onStopping(() => {
            ran.push('stopping');
          });
          ctx.lifecycle.onShutdown(() => {
            ran.push('shutdown');
          });
          ctx.lifecycle.onInit(() => hanging.promise);
        }),
        recordingLogger(calls),
      ],
    });
    const starting = app.start({ port: 4206 });
    starting.catch(() => undefined);
    await flush();

    await app.stop();
    await expect(starting).rejects.toBeInstanceOf(StartCancelledError);
    expect(ran).toEqual(['stopping', 'shutdown', 'close']);
    expect(signal?.aborted).toBe(true);
    expect(withMessage(calls, 'Startup cancelled')[0]?.level).toBe('warn');

    // The abandoned hook finishes later and registers a close hook: it runs at
    // once, and the application still never listens.
    hanging.resolve();
    pluginCtx.lifecycle.onClose(() => {
      ran.push('late close');
    });
    await flush();
    expect(ran).toEqual(['stopping', 'shutdown', 'close', 'late close']);
    expect(fake.adapter.listening).toBe(false);
    // A second stop returns at once.
    await app.stop();
  });

  it('closes a server whose listen resolved after the cancellation', async () => {
    const fake = createFakeRuntime();
    const bound = deferred<object>();
    let closed: unknown;
    const adapter: IHttpAdapter = {
      setHandler: () => undefined,
      fetch: () => new Response(null),
      listen: () => bound.promise,
      close: (handle) => {
        closed = handle;
        return Promise.resolve();
      },
    };
    const app = createApplication({ plugins: [runtimeWith(fake, undefined, adapter)] });
    const starting = app.start({ port: 4207 });
    starting.catch(() => undefined);
    await flush();
    await app.stop();
    await expect(starting).rejects.toBeInstanceOf(StartCancelledError);
    const handle = { server: 'late' };
    bound.resolve(handle);
    await flush();
    expect(closed).toBe(handle);
  });

  it('leaves nothing listening over repeated cancelled starts', async () => {
    for (let cycle = 0; cycle < 20; cycle++) {
      const fake = createFakeRuntime();
      const app = createApplication({
        plugins: [
          runtimeWith(fake, (ctx) => {
            ctx.lifecycle.onBootstrap(() => new Promise<never>(() => {}));
          }),
        ],
      });
      const starting = app.start({ port: 4300 + cycle });
      starting.catch(() => undefined);
      await flush();
      await app.stop();
      await expect(starting).rejects.toBeInstanceOf(StartCancelledError);
      expect(fake.adapter.listening).toBe(false);
    }
  });

  it('waits for a start that is already failing without calling it cancelled (code-review L2)', async () => {
    const fake = createFakeRuntime();
    const calls: LogCall[] = [];
    const closing = deferred();
    const app = createApplication({
      plugins: [
        runtimeWith(fake, (ctx) => {
          ctx.lifecycle.onClose(() => closing.promise);
          ctx.lifecycle.onInit(() => {
            throw new Error('init failed');
          });
        }),
        recordingLogger(calls),
      ],
    });
    const starting = app.start({ port: 4209 });
    starting.catch(() => undefined);
    await flush();
    // The failed start is now running its close hooks.
    const stopping = app.stop();
    // stop() waits for the failing start's close hooks.
    expect(await settled(stopping)).toBe(false);
    closing.resolve();
    await expect(starting).rejects.toThrow('init failed');
    await stopping;
    expect(withMessage(calls, 'Startup cancelled')).toHaveLength(0);
  });

  it('cancels a start that a plugin stops synchronously from register() (CodeRabbit)', async () => {
    const fake = createFakeRuntime();
    let stopping: Promise<void> | undefined;
    const app = createApplication({
      plugins: [
        runtimeWith(fake, (ctx) => {
          stopping = ctx.app.stop();
        }),
      ],
    });
    await expect(app.start({ port: 4211 })).rejects.toBeInstanceOf(StartCancelledError);
    await stopping;
    expect(fake.adapter.listening).toBe(false);
  });

  /** Schedules `stop()` `depth` microtasks from now, recording when it was called. */
  function stopAfter(
    app: { stop(): Promise<void> },
    depth: number,
    events: string[],
    stops: Promise<void>[],
  ): void {
    let chain = Promise.resolve();
    for (let i = 0; i < depth; i++) chain = chain.then(() => undefined);
    void chain.then(() => {
      events.push('stop');
      stops.push(app.stop());
    });
  }

  const DEPTHS = [1, 2, 3, 4, 5, 6, 7, 8];

  /** Settles a start, returning how it ended. */
  async function outcome(starting: Promise<void>): Promise<'resolved' | 'cancelled'> {
    try {
      await starting;
      return 'resolved';
    } catch (error) {
      expect(error).toBeInstanceOf(StartCancelledError);
      return 'cancelled';
    }
  }

  it.each(DEPTHS)(
    'starts no step after stop(), and leaves no bind open, for a stop %i microtask(s) after a bootstrap hook (code review)',
    async (depth) => {
      const fake = createFakeRuntime();
      const events: string[] = [];
      const stops: Promise<void>[] = [];
      const closed: unknown[] = [];
      const adapter = {
        setHandler: () => {},
        listen: () => {
          events.push('listen');
          return Promise.resolve('handle');
        },
        close: (h: unknown) => {
          closed.push(h);
          return Promise.resolve();
        },
        fetch: () => Promise.resolve(new Response(null)),
      } as unknown as IHttpAdapter;
      const app = createApplication({
        plugins: [
          runtimeWith(
            fake,
            (ctx) => ctx.lifecycle.onBootstrap(() => stopAfter(app, depth, events, stops)),
            adapter,
          ),
        ],
      });
      await outcome(app.start({ port: 4213 }));
      await Promise.all(stops);
      await flush();
      // listen, if it ran at all, began before stop() was called ...
      if (events.includes('listen')) {
        expect(events.indexOf('listen')).toBeLessThan(events.indexOf('stop'));
        // ... and whatever was bound is closed, by the cancellation or the shutdown.
        expect(closed).toEqual(['handle']);
      }
    },
  );

  it.each(DEPTHS)(
    "never starts the next plugin's register() after a stop %i microtask(s) after one (code review)",
    async (depth) => {
      const fake = createFakeRuntime();
      const events: string[] = [];
      const stops: Promise<void>[] = [];
      const app = createApplication({
        plugins: [
          runtimeWith(fake, () => stopAfter(app, depth, events, stops)),
          { name: 'second', version: '1.0.0', register: () => void events.push('second register') },
        ],
      });
      await outcome(app.start({ port: 4214 }));
      await Promise.all(stops);
      if (events.includes('second register')) {
        expect(events.indexOf('second register')).toBeLessThan(events.indexOf('stop'));
      }
    },
  );

  it.each(DEPTHS)(
    'closes the bind exactly once for a stop %i microtask(s) after listen resolves, cancelled or shut down (code review)',
    async (depth) => {
      const fake = createFakeRuntime();
      const calls: LogCall[] = [];
      const events: string[] = [];
      const stops: Promise<void>[] = [];
      const closed: unknown[] = [];
      const adapter = {
        setHandler: () => {},
        listen: () => {
          const bound = Promise.resolve('handle');
          void bound.then(() => stopAfter(app, depth, events, stops));
          return bound;
        },
        close: (h: unknown) => {
          closed.push(h);
          return Promise.resolve();
        },
        fetch: () => Promise.resolve(new Response(null)),
      } as unknown as IHttpAdapter;
      const app = createApplication({
        plugins: [runtimeWith(fake, undefined, adapter), recordingLogger(calls)],
      });
      const ended = await outcome(app.start({ port: 4215 }));
      await Promise.all(stops);
      await flush();
      expect(closed).toEqual(['handle']);
      // A start that resolved was not cancelled; one that was cancelled rejected.
      expect(withMessage(calls, 'Startup cancelled').length > 0).toBe(ended === 'cancelled');
    },
  );

  /** A logger plugin that runs `onInfo` for each info line, recording them. */
  function reactingLogger(onInfo: (message: string) => void, lines: string[]): IPlugin {
    const logger = {
      level: 'info',
      fatal: () => {},
      error: () => {},
      warn: (message: string) => void lines.push(message),
      info: (message: string) => {
        lines.push(message);
        onInfo(message);
      },
      debug: () => {},
      trace: () => {},
      child: () => logger,
    };
    return {
      name: 'reacting-logger',
      version: '1.0.0',
      provides: [CAPABILITIES.LOGGER],
      register(ctx: IPluginContext) {
        ctx.services.register(CAPABILITIES.LOGGER, logger as never);
      },
    };
  }

  it('shuts down normally when a logger stops the app from the listening line (CodeRabbit)', async () => {
    const fake = createFakeRuntime();
    const lines: string[] = [];
    let stopping: Promise<void> | undefined;
    const app = createApplication({
      plugins: [
        runtimeWith(fake),
        reactingLogger((message) => {
          if (message === 'Server listening') stopping = app.stop();
        }, lines),
      ],
    });
    await app.start({ port: 4216 });
    await stopping;
    expect(lines).not.toContain('Startup cancelled');
    expect(lines).toContain('Server stopped');
  });

  it('shares one shutdown when a logger calls stop() from the stopping line (CodeRabbit)', async () => {
    const fake = createFakeRuntime();
    const lines: string[] = [];
    let shutdowns = 0;
    let nested: Promise<void> | undefined;
    const app = createApplication({
      plugins: [
        runtimeWith(fake, (ctx) => ctx.lifecycle.onShutdown(() => void shutdowns++)),
        reactingLogger((message) => {
          if (message === 'Server stopping') nested = app.stop();
        }, lines),
      ],
    });
    await app.start({ port: 4217 });
    const outer = app.stop();
    expect(nested).toBe(outer);
    await outer;
    expect(shutdowns).toBe(1);
    expect(lines.filter((line) => line === 'Server stopping')).toHaveLength(1);
  });

  it('cancels once when a logger calls stop() from the cancellation line (code review)', async () => {
    const fake = createFakeRuntime();
    const warnings: string[] = [];
    const nested: Promise<void>[] = [];
    const first = deferred();
    const logger = {
      level: 'info',
      fatal: () => {},
      error: () => {},
      warn: (message: string) => {
        warnings.push(message);
        if (message === 'Startup cancelled') nested.push(app.stop());
      },
      info: () => {},
      debug: () => {},
      trace: () => {},
      child: () => logger,
    };
    const loggerPlugin: IPlugin = {
      name: 'stopping-logger',
      version: '1.0.0',
      provides: [CAPABILITIES.LOGGER],
      register(ctx: IPluginContext) {
        ctx.services.register(CAPABILITIES.LOGGER, logger as never);
      },
    };
    const app = createApplication({
      plugins: [
        runtimeWith(fake, (ctx) => ctx.lifecycle.onInit(() => first.promise)),
        loggerPlugin,
      ],
    });
    const starting = app.start({ port: 4219 });
    starting.catch(() => undefined);
    await flush();
    const stopping = app.stop();
    await expect(starting).rejects.toBeInstanceOf(StartCancelledError);
    await stopping;
    expect(warnings.filter((line) => line === 'Startup cancelled')).toHaveLength(1);
    expect(nested).toHaveLength(1);
    expect(nested[0]).toBe(stopping);
  });

  it('never waits past a 1 ms drain bound for a poll (CodeRabbit)', async () => {
    const fake = createFakeRuntime();
    const app = createApplication({ plugins: [runtimeWith(fake)] });
    app.router.get('/hang', () => new Promise<never>(() => {}));
    await app.start({ port: 4218, drainTimeoutMs: 1 });
    void app.dispatch!(new Request('http://localhost/hang'));
    await flush();
    let stopped = false;
    void app.stop().then(() => {
      stopped = true;
    });
    await flush();
    fake.tick(1);
    await flush();
    expect(stopped).toBe(true);
  });

  it('runs no further startup hook once the start is cancelled (CodeRabbit)', async () => {
    const fake = createFakeRuntime();
    const first = deferred();
    const ran: string[] = [];
    const app = createApplication({
      plugins: [
        runtimeWith(fake, (ctx) => {
          ctx.lifecycle.onInit(async () => {
            ran.push('init 1');
            await first.promise;
          });
          ctx.lifecycle.onInit(() => {
            ran.push('init 2');
          });
          ctx.lifecycle.onBootstrap(() => {
            ran.push('bootstrap');
          });
        }),
      ],
    });
    const starting = app.start({ port: 4212 });
    starting.catch(() => undefined);
    await flush();
    const stopping = app.stop();
    await expect(starting).rejects.toBeInstanceOf(StartCancelledError);
    await stopping;
    first.resolve();
    await flush();
    expect(ran).toEqual(['init 1']);
  });

  it('cancels a start that stop() reaches in the same turn', async () => {
    const fake = createFakeRuntime();
    const app = createApplication({ plugins: [runtimeWith(fake)] });
    const starting = app.start({ port: 4208 });
    starting.catch(() => undefined);
    const stopping = app.stop();
    await expect(starting).rejects.toBeInstanceOf(StartCancelledError);
    await stopping;
    expect(fake.adapter.listening).toBe(false);
  });
});

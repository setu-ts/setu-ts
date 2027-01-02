import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IHttpAdapter, IPlugin, IPluginContext, ServerHandle } from '@setu-ts/common';

import { createApplication } from '../../src/application/application.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/** Creates a runtime provider with an adapter that can fail while closing. */
function runtimePlugin(
  close: IHttpAdapter['close'] = () => Promise.resolve(),
  fake = createFakeRuntime(),
): IPlugin {
  const adapter: IHttpAdapter = {
    setHandler: (handler) => fake.adapter.setHandler(handler),
    fetch: (request) => fake.adapter.fetch(request),
    listen: (port, hostname) => fake.adapter.listen(port, hostname),
    close,
  };
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
      ctx.services.register(CAPABILITIES.HTTP_ADAPTER, adapter);
    },
  };
}

/** Creates a promise whose completion the test controls. */
function deferred(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (reason: unknown) => void;
} {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

describe('application shutdown sequence', () => {
  it('runs all three phases after a failed start and keeps the startup error', async () => {
    const ran: string[] = [];
    const failure = new Error('init failed');
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'hooks',
          version: '1.0.0',
          register(ctx): void {
            for (const n of [1, 2]) {
              const run = (phase: string) => (): void => {
                ran.push(`${phase} ${n}`);
                throw new Error(`${phase} failed`);
              };
              ctx.lifecycle.onClose(run('close'));
              ctx.lifecycle.onShutdown(run('shutdown'));
              ctx.lifecycle.onStopping(run('stopping'));
            }
            ctx.lifecycle.onInit(() => {
              ctx.lifecycle.onBootstrap(() => {
                ctx.lifecycle.onStopping(() => void ran.push('never'));
              });
              throw failure;
            });
          },
        },
      ],
    });

    await expect(app.start()).rejects.toBe(failure);
    expect(ran).toEqual([
      'stopping 2',
      'stopping 1',
      'shutdown 2',
      'shutdown 1',
      'close 2',
      'close 1',
    ]);
    await app.stop();
    expect(ran).toHaveLength(6);
  });

  it('runs later shutdown hooks and every close hook after a shutdown failure', async () => {
    const ran: string[] = [];
    const failure = new Error('shutdown failed');
    const plugin: IPlugin = {
      name: 'hooks',
      version: '1.0.0',
      register(ctx): void {
        ctx.lifecycle.onShutdown(() => {
          ran.push('shutdown-first');
        });
        ctx.lifecycle.onShutdown(() => {
          ran.push('shutdown-middle');
          throw failure;
        });
        ctx.lifecycle.onShutdown(() => {
          ran.push('shutdown-last');
        });
        ctx.lifecycle.onClose(() => {
          ran.push('close-first');
        });
        ctx.lifecycle.onClose(() => {
          ran.push('close-second');
        });
      },
    };
    const app = createApplication({ plugins: [runtimePlugin(), plugin] });
    await app.start();

    await expect(app.stop()).rejects.toBe(failure);
    expect(ran).toEqual([
      'shutdown-last',
      'shutdown-middle',
      'shutdown-first',
      'close-second',
      'close-first',
    ]);
  });

  it('runs shutdown and close hooks after the adapter close rejects', async () => {
    const ran: string[] = [];
    const failure = new Error('adapter close failed');
    const plugin: IPlugin = {
      name: 'hooks',
      version: '1.0.0',
      register(ctx): void {
        ctx.lifecycle.onShutdown(() => {
          ran.push('shutdown');
        });
        ctx.lifecycle.onClose(() => {
          ran.push('close');
        });
      },
    };
    const app = createApplication({
      plugins: [runtimePlugin(() => Promise.reject(failure)), plugin],
    });
    await app.start({ port: 4100 });

    await expect(app.stop()).rejects.toBe(failure);
    expect(ran).toEqual(['shutdown', 'close']);
  });

  it('aggregates stopping and close failures in shutdown-step order', async () => {
    const ran: string[] = [];
    const stoppingFailure = new Error('stopping failed');
    const closeFailure = new Error('close failed');
    const plugin: IPlugin = {
      name: 'hooks',
      version: '1.0.0',
      register(ctx): void {
        ctx.lifecycle.onStopping(() => {
          ran.push('stopping');
          throw stoppingFailure;
        });
        ctx.lifecycle.onClose(() => {
          ran.push('close');
          throw closeFailure;
        });
      },
    };
    const app = createApplication({ plugins: [runtimePlugin(), plugin] });
    await app.start();

    const failure = await app.stop().then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError)) throw new Error('expected AggregateError');
    expect(failure.message).toBe('One or more shutdown steps failed.');
    expect(failure.errors).toEqual([stoppingFailure, closeFailure]);
    expect(ran).toEqual(['stopping', 'close']);
  });

  it('resolves when no shutdown hook rejects', async () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    await app.start();
    await expect(app.stop()).resolves.toBeUndefined();
  });

  it('calls adapter close before the first shutdown hook', async () => {
    const ran: string[] = [];
    const plugin: IPlugin = {
      name: 'record-shutdown',
      version: '1.0.0',
      register(ctx): void {
        ctx.lifecycle.onShutdown(() => {
          ran.push('shutdown');
        });
        ctx.lifecycle.onClose(() => {
          ran.push('close');
        });
      },
    };
    const app = createApplication({
      plugins: [
        runtimePlugin(() => {
          ran.push('adapter.close');
          return Promise.resolve();
        }),
        plugin,
      ],
    });
    await app.start({ port: 4103 });

    await app.stop();

    expect(ran).toEqual(['adapter.close', 'shutdown', 'close']);
  });

  it.each([
    { drainTimeoutMs: 100, elapsed: 60, expected: 40 },
    { drainTimeoutMs: 30, elapsed: 40, expected: 0 },
  ])(
    'passes the remaining drain time to close ($expected ms)',
    async ({ drainTimeoutMs, elapsed, expected }) => {
      const fake = createFakeRuntime();
      const entered = deferred();
      const release = deferred();
      const close = vi.fn<IHttpAdapter['close']>(() => Promise.resolve());
      const app = createApplication({ plugins: [runtimePlugin(close, fake)] });
      app.router.get('/pending', async (ctx) => {
        entered.resolve();
        await release.promise;
        return ctx.response.text('done');
      });
      await app.start({ port: 0, drainTimeoutMs });
      const request = app.inject({ method: 'GET', url: '/pending' });
      await entered.promise;
      const stop = app.stop();
      if (expected > 0) {
        release.resolve();
        await request;
      }
      fake.tick(elapsed);
      await stop;
      // The kernel also passes `onCut`, the callback for a limit reached
      // before every answer was sent.
      expect(close).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ graceMs: expected, onCut: expect.any(Function) }),
      );
      release.resolve();
      await request;
    },
  );

  it('works with an adapter whose close takes only a server handle', async () => {
    const close = vi.fn((_handle: ServerHandle) => Promise.resolve());
    const app = createApplication({ plugins: [runtimePlugin(close)] });
    await app.start({ port: 0 });
    await app.stop();
    expect(close).toHaveBeenCalledTimes(1);
    expect(close.mock.calls[0]?.[0]).toBeDefined();
  });

  it('captures a synchronous adapter close throw and still runs every hook', async () => {
    const failure = new Error('synchronous adapter close failure');
    const ran: string[] = [];
    const plugin: IPlugin = {
      name: 'record-shutdown',
      version: '1.0.0',
      register(ctx): void {
        ctx.lifecycle.onShutdown(() => {
          ran.push('shutdown');
        });
        ctx.lifecycle.onClose(() => {
          ran.push('close');
        });
      },
    };
    const app = createApplication({
      plugins: [
        runtimePlugin(() => {
          throw failure;
        }),
        plugin,
      ],
    });
    await app.start({ port: 4104 });

    await expect(app.stop()).rejects.toBe(failure);
    expect(ran).toEqual(['shutdown', 'close']);
  });

  it('runs the close hooks before waiting for an adapter close that they release', async () => {
    const closing = deferred();
    const ran: string[] = [];
    const plugin: IPlugin = {
      name: 'hooks',
      version: '1.0.0',
      register(ctx): void {
        ctx.lifecycle.onShutdown(() => {
          ran.push('shutdown');
        });
        ctx.lifecycle.onClose(() => {
          ran.push('close');
          closing.resolve();
        });
      },
    };
    const app = createApplication({ plugins: [runtimePlugin(() => closing.promise), plugin] });
    await app.start({ port: 4101 });

    try {
      const stopping = app.stop();
      const settledBeforeRelease = await Promise.race([
        stopping.then(
          () => true,
          () => true,
        ),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 25)),
      ]);
      const ranBeforeRelease = [...ran];
      closing.resolve();
      await stopping;
      expect(settledBeforeRelease).toBe(true);
      expect(ranBeforeRelease).toEqual(['shutdown', 'close']);
      expect(ran).toEqual(['shutdown', 'close']);
    } finally {
      closing.resolve();
    }
  });

  it('captures a close rejection while shutdown hooks run without an unhandled rejection', async () => {
    const closeFailure = new Error('adapter close failed');
    const closing = deferred();
    const ran: string[] = [];
    let hookStarted = false;
    let rejectedDuringHook = false;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const plugin: IPlugin = {
      name: 'hooks',
      version: '1.0.0',
      register(ctx): void {
        ctx.lifecycle.onShutdown(async () => {
          hookStarted = true;
          ran.push('shutdown');
          await new Promise<void>((resolve) => setTimeout(resolve, 25));
          ran.push('shutdown-settled');
        });
        ctx.lifecycle.onClose(() => {
          ran.push('close');
        });
      },
    };
    const app = createApplication({
      plugins: [
        runtimePlugin(() => {
          setTimeout(() => {
            rejectedDuringHook = hookStarted;
            closing.reject(closeFailure);
          }, 0);
          return closing.promise;
        }),
        plugin,
      ],
    });
    await app.start({ port: 4102 });
    process.on('unhandledRejection', onUnhandled);

    try {
      await expect(app.stop()).rejects.toBe(closeFailure);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(rejectedDuringHook).toBe(true);
      expect(ran).toEqual(['shutdown', 'shutdown-settled', 'close']);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      closing.resolve();
    }
  });
});

describe('shutdown hook deadlines', () => {
  it.each([
    ['stopping', 'onStopping', 30_000],
    ['shutdown', 'onShutdown', 20],
    ['close', 'onClose', 20],
  ] as const)('bounds a %s hook and runs the later hook', async (phase, register, ms) => {
    const fake = createFakeRuntime();
    const clear = vi.spyOn(fake.runtime, 'clearTimeout');
    const timed = deferred();
    const pending = deferred();
    const later = vi.fn();
    const warn = vi.fn();
    const logger = {
      level: 'warn' as const,
      fatal: vi.fn(),
      error: vi.fn(),
      warn,
      info: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn(),
      child: () => logger,
    };
    const app = createApplication({
      plugins: [
        runtimePlugin(undefined, fake),
        {
          name: 'deadline-owner',
          version: '1.0.0',
          provides: [CAPABILITIES.LOGGER],
          register(ctx) {
            ctx.services.register(CAPABILITIES.LOGGER, logger);
            ctx.lifecycle[register](later);
            ctx.lifecycle.onInit(() => {
              ctx.lifecycle[register](() => {
                timed.resolve();
                return pending.promise;
              });
            });
          },
        },
      ],
    });
    await app.start(ms === 30_000 ? {} : { hookTimeoutMs: ms });
    const stopped = expect(app.stop()).rejects.toThrow(
      `Plugin 'deadline-owner' ${phase} hook timed out after ${ms} ms.`,
    );
    await timed.promise;
    fake.tick(ms - 1);
    expect(later).not.toHaveBeenCalled();
    fake.tick(ms);
    await stopped;
    expect(later).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      'Shutdown hook timed out',
      expect.objectContaining({
        plugin: 'deadline-owner',
        phase,
        timeoutMs: ms,
      }),
    );
    pending.reject(new Error('late rejection'));
  });

  it('waits for a hook without a timer when hookTimeoutMs is zero', async () => {
    const fake = createFakeRuntime();
    const timer = vi.spyOn(fake.runtime, 'setTimeout');
    const pending = deferred();
    const entered = deferred();
    const app = createApplication({
      plugins: [
        runtimePlugin(undefined, fake),
        {
          name: 'waiter',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onShutdown(() => {
              entered.resolve();
              return pending.promise;
            });
          },
        },
      ],
    });
    await app.start({ hookTimeoutMs: 0 });
    const completed = vi.fn();
    const stopping = app.stop().then(completed);
    await entered.promise;
    fake.tick(100_000);
    expect(completed).not.toHaveBeenCalled();
    expect(timer).not.toHaveBeenCalled();
    pending.resolve();
    await stopping;
    expect(completed).toHaveBeenCalledTimes(1);
  });

  it.each([-1, 1.1, Infinity, NaN, 2_147_483_648, '20', null])(
    'rejects invalid hookTimeoutMs %s before plugins register',
    async (value) => {
      const register = vi.fn();
      const app = createApplication({
        plugins: [
          runtimePlugin(),
          {
            name: 'registration',
            version: '1.0.0',
            register,
          },
        ],
      });
      await expect(app.start({ hookTimeoutMs: value as number })).rejects.toThrow(/hookTimeoutMs/);
      expect(register).not.toHaveBeenCalled();
      await app.start();
      await app.stop();
    },
  );

  it.each(['failure', 'cancellation'] as const)('bounds cleanup after startup %s', async (kind) => {
    const fake = createFakeRuntime();
    const inStartup = deferred();
    const inClose = deferred();
    const later = vi.fn();
    const original = new Error('startup error');
    const app = createApplication({
      plugins: [
        runtimePlugin(undefined, fake),
        {
          name: 'startup-owner',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onClose(later);
            ctx.lifecycle.onClose(() => {
              inClose.resolve();
              return new Promise<void>(() => {});
            });
            ctx.lifecycle.onInit(() => {
              inStartup.resolve();
              if (kind === 'failure') throw original;
              return new Promise<void>(() => {});
            });
          },
        },
      ],
    });
    const startup = app.start({ hookTimeoutMs: 20 });
    const failed =
      kind === 'failure'
        ? expect(startup).rejects.toBe(original)
        : expect(startup).rejects.toMatchObject({ name: 'StartCancelledError' });
    await inStartup.promise;
    // The start's own error is the one reported; the hook's timeout is logged.
    const stopped = kind === 'cancellation' ? app.stop() : undefined;
    await inClose.promise;
    fake.tick(20);
    await failed;
    await stopped;
    expect(later).toHaveBeenCalledTimes(1);
  });

  it('reports a timeout from a hook registered by another hook alongside a failure', async () => {
    const fake = createFakeRuntime();
    const entered = deferred();
    const original = new Error('other hook failed');
    const app = createApplication({
      plugins: [
        runtimePlugin(undefined, fake),
        {
          name: 'nested-owner',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onStopping(() => {
              ctx.lifecycle.onShutdown(() => {
                entered.resolve();
                return new Promise<void>(() => {});
              });
            });
            ctx.lifecycle.onClose(() => {
              throw original;
            });
          },
        },
        { name: 'last-plugin', version: '1.0.0', register() {} },
      ],
    });
    await app.start({ hookTimeoutMs: 20 });
    const stopped = expect(app.stop()).rejects.toMatchObject({
      name: 'AggregateError',
      errors: [
        expect.objectContaining({ message: expect.stringMatching(/nested-owner.*shutdown/) }),
        original,
      ],
    });
    await entered.promise;
    fake.tick(20);
    await stopped;
  });
});

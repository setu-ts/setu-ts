import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IHttpAdapter, IPlugin, IPluginContext } from '@setu-ts/common';

import { createApplication } from '../../src/application/application.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/** Creates a runtime provider with an adapter that can fail while closing. */
function runtimePlugin(close: () => Promise<void> = () => Promise.resolve()): IPlugin {
  const fake = createFakeRuntime();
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

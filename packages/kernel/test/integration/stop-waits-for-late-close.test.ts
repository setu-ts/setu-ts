/**
 * A close hook a cancelled start registers while it unwinds is waited for by
 * `stop()`. A start that failed before any plugin ran leaves the lifecycle's
 * close phase marked as begun; on the retry that stale state must not reach
 * the second attempt, or a hook a still-connecting plugin registers lands on
 * the detached late-close path and `stop()` resolves while it is still
 * running. The control runs the same sequence on an application whose first
 * start never failed.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, IPluginContext } from '@setu-ts/common';

import { createApplication } from '../../src/index.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/** Lets pending promise callbacks run. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** A promise with its resolver exposed. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** A runtime plugin over a fake, with an optional hook into its context. */
function runtimeWith(fake: ReturnType<typeof createFakeRuntime>): IPlugin {
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
    },
  };
}

/** A plugin whose dependency nothing provides, so plugin resolution refuses the start. */
function unsatisfiable(): IPlugin {
  return {
    name: 'unsatisfiable',
    version: '1.0.0',
    dependencies: [CAPABILITIES.DATABASE],
    register(): void {},
  };
}

interface Plan {
  readonly runtime: ReturnType<typeof createFakeRuntime>;
  readonly gate: { promise: Promise<void>; resolve: () => void };
  /** Set when the connecting plugin's register began and stayed pending. */
  entered: boolean;
  /** Set by the close hook when its work is done. */
  hookEnded: boolean;
}

/** The plugins of the retried start: a gate hook and a plugin still connecting. */
function planPlugins(plan: Plan): IPlugin[] {
  return [
    runtimeWith(plan.runtime),
    {
      name: 'gate',
      version: '1.0.0',
      register(ctx) {
        // Runs during the cancelled start's stopping phase: it releases the
        // still-connecting plugin below, while the close phase has not begun.
        ctx.lifecycle.onStopping(() => plan.gate.resolve());
      },
    },
    {
      name: 'connector',
      version: '1.0.0',
      register(ctx) {
        plan.entered = true;
        return plan.gate.promise.then(() => {
          ctx.lifecycle.onClose(async () => {
            await flush();
            plan.hookEnded = true;
          });
        });
      },
    },
  ];
}

describe('stop waits for a close hook registered while a cancelled start unwinds', () => {
  it('waits after a first start that failed at plugin resolution', async () => {
    const plan: Plan = {
      runtime: createFakeRuntime(),
      gate: deferred(),
      entered: false,
      hookEnded: false,
    };
    const app = createApplication({ plugins: [unsatisfiable()] });
    await expect(app.start()).rejects.toThrow();

    app.unregister('unsatisfiable');
    for (const plugin of planPlugins(plan)) app.register(plugin);

    const second = app.start();
    while (!plan.entered) await flush();
    await app.stop();
    // The close hook ran to completion inside the stop: it was awaited.
    expect(plan.hookEnded).toBe(true);
    await expect(second).rejects.toThrow();
  });

  it('waits the same way without a failed first start', async () => {
    const plan: Plan = {
      runtime: createFakeRuntime(),
      gate: deferred(),
      entered: false,
      hookEnded: false,
    };
    const app = createApplication({ plugins: planPlugins(plan) });
    const starting = app.start();
    while (!plan.entered) await flush();
    await app.stop();
    expect(plan.hookEnded).toBe(true);
    await expect(starting).rejects.toThrow();
  });
});

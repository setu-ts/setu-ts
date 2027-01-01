/**
 * Tests for `DatabaseProvider` load lifecycle: overlapping polls, loads that
 * outlive `stop()`, and the `requestTimeoutMs` bound.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { ILogger } from '@setu-ts/common';
import { DatabaseProvider } from '../../src/providers/database-provider.ts';
import type { FlagDefinition, IFlagStore } from '../../src/interfaces/index.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

/** Lets started work run on: a load reaches the store a few microtasks after it starts. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** A store whose every load waits for the test to settle it by hand. */
class ManualStore implements IFlagStore {
  readonly loads: Array<Deferred<Readonly<Record<string, FlagDefinition>>>> = [];

  loadFlags(): Promise<Readonly<Record<string, FlagDefinition>>> {
    const load = deferred<Readonly<Record<string, FlagDefinition>>>();
    this.loads.push(load);
    return load.promise;
  }

  /** The load with this number, once it has reached the store. */
  async load(index: number): Promise<Deferred<Readonly<Record<string, FlagDefinition>>>> {
    await flush();
    return this.loads[index]!;
  }
}

interface DeadlineTimer {
  readonly handle: string;
  readonly ms: number;
  readonly fire: () => void;
}

function timedRuntime(): {
  readonly runtime: FakeRuntimeServices;
  readonly deadlines: DeadlineTimer[];
  readonly intervalArms: () => number;
} {
  const runtime = new FakeRuntimeServices();
  const deadlines: DeadlineTimer[] = [];
  let counter = 0;
  runtime.setTimeout = ((fn: () => void, ms: number): unknown => {
    const handle = `deadline-${++counter}`;
    const timer: DeadlineTimer = {
      handle,
      ms,
      fire: () => {
        fn();
      },
    };
    deadlines.push(timer);
    return handle;
  }) as typeof runtime.setTimeout;
  runtime.clearTimeout = ((handle: unknown): void => {
    const index = deadlines.findIndex((timer) => timer.handle === handle);
    if (index >= 0) deadlines.splice(index, 1);
  }) as typeof runtime.clearTimeout;
  let arms = 0;
  const originalSetInterval = runtime.setInterval.bind(runtime);
  runtime.setInterval = ((fn: () => void, ms: number): unknown => {
    arms += 1;
    return originalSetInterval(fn, ms);
  }) as typeof runtime.setInterval;
  return { runtime, deadlines, intervalArms: () => arms };
}

function recordingLogger(): { readonly logger: ILogger; readonly warnings: string[] } {
  const warnings: string[] = [];
  const logger: ILogger = {
    level: 'debug',
    fatal: (): void => {},
    error: (): void => {},
    warn: (msg: string): void => {
      warnings.push(msg);
    },
    info: (): void => {},
    debug: (): void => {},
    trace: (): void => {},
    child: (): ILogger => logger,
  };
  return { logger, warnings };
}

function poll(runtime: FakeRuntimeServices): Promise<void> {
  return runtime.capturedCallback!() as unknown as Promise<void>;
}

async function startWithInitial(
  provider: DatabaseProvider,
  store: ManualStore,
  initial: Readonly<Record<string, FlagDefinition>>,
): Promise<void> {
  const start = provider.start();
  (await store.load(0)).resolve(initial);
  await start;
}

describe('DatabaseProvider overlapping loads', () => {
  it('skips a poll due while a load is running', async () => {
    const store = new ManualStore();
    const { runtime } = timedRuntime();
    const provider = new DatabaseProvider({ store }, runtime);
    await startWithInitial(provider, store, { initial: { enabled: true } });

    const first = poll(runtime);
    const second = poll(runtime);
    await second;
    await flush();
    expect(store.loads).toHaveLength(2);

    (await store.load(1)).resolve({ polled: { enabled: true } });
    await first;
    expect(provider.isEnabled('initial')).toBe(false);
    expect(provider.isEnabled('polled')).toBe(true);
    await provider.stop();
  });

  it('changes nothing when a load finishes after stop()', async () => {
    const store = new ManualStore();
    const { runtime, intervalArms } = timedRuntime();
    const { logger, warnings } = recordingLogger();
    const provider = new DatabaseProvider({ store }, runtime, logger);
    await startWithInitial(provider, store, { stable: { enabled: true } });

    const pending = poll(runtime);
    await provider.stop();
    (await store.load(1)).resolve({
      bad: { enabled: 'yes' },
      fresh: { enabled: true },
    } as never);
    await pending;

    expect(provider.isEnabled('stable')).toBe(true);
    expect(provider.isEnabled('fresh')).toBe(false);
    expect(provider.status()).toEqual({ healthy: true });
    expect(warnings).toHaveLength(0);
    expect(intervalArms()).toBe(1);
  });

  it('arms no timer when stop() happens during start()', async () => {
    const store = new ManualStore();
    const { runtime, intervalArms } = timedRuntime();
    const provider = new DatabaseProvider({ store }, runtime);

    const start = provider.start();
    await provider.stop();
    (await store.load(0)).resolve({ late: { enabled: true } });
    await start;

    expect(intervalArms()).toBe(0);
    expect(provider.isEnabled('late')).toBe(false);
    expect(provider.status()).toEqual({ healthy: true });
  });

  it('keeps the newer start when the old load finishes last after stop() then start()', async () => {
    const store = new ManualStore();
    const { runtime, intervalArms } = timedRuntime();
    const provider = new DatabaseProvider({ store }, runtime);

    const firstStart = provider.start();
    await provider.stop();
    const secondStart = provider.start();
    (await store.load(1)).resolve({ second: { enabled: true } });
    await secondStart;
    expect(provider.isEnabled('second')).toBe(true);
    expect(intervalArms()).toBe(1);

    (await store.load(0)).resolve({ first: { enabled: true } });
    await firstStart;
    expect(provider.isEnabled('second')).toBe(true);
    expect(provider.isEnabled('first')).toBe(false);
    expect(intervalArms()).toBe(1);
    await provider.stop();
  });
});

describe('DatabaseProvider restarted while an old load never ends', () => {
  it('polls again after stop() and start()', async () => {
    const store = new ManualStore();
    const { runtime } = timedRuntime();
    const provider = new DatabaseProvider({ store, requestTimeoutMs: 0 }, runtime);
    await startWithInitial(provider, store, { stable: { enabled: true } });
    const abandoned = poll(runtime);

    await provider.stop();
    const restart = provider.start();
    (await store.load(2)).resolve({ restarted: { enabled: true } });
    await restart;
    const next = poll(runtime);
    await flush();
    expect(store.loads).toHaveLength(4);

    // The old load ends while the new poll runs: the new poll still counts as running.
    (await store.load(1)).resolve({ old: { enabled: true } });
    await abandoned;
    await poll(runtime);
    await flush();
    expect(store.loads).toHaveLength(4);
    (await store.load(3)).resolve({ polled: { enabled: true } });
    await next;
    expect(provider.isEnabled('old')).toBe(false);
    expect(provider.isEnabled('polled')).toBe(true);
    await provider.stop();
  });
});

describe('DatabaseProvider failed polls', () => {
  it('keeps the last flags and reports unhealthy on a failed poll, then clears it on a good one', async () => {
    const store = new ManualStore();
    const { runtime } = timedRuntime();
    const { logger, warnings } = recordingLogger();
    const provider = new DatabaseProvider({ store }, runtime, logger);
    await startWithInitial(provider, store, { stable: { enabled: true } });

    const failed = poll(runtime);
    (await store.load(1)).reject(new Error('store down'));
    await failed;
    expect(provider.isEnabled('stable')).toBe(true);
    expect(provider.status()).toEqual({ healthy: false, detail: 'store down' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('DatabaseProvider poll failed');

    const recovered = poll(runtime);
    (await store.load(2)).resolve({ recovered: { enabled: true } });
    await recovered;
    expect(provider.status()).toEqual({ healthy: true });
    expect(provider.isEnabled('recovered')).toBe(true);
    await provider.stop();
  });

  it('still excludes a malformed definition and logs it once', async () => {
    const store = new ManualStore();
    const { runtime } = timedRuntime();
    const { logger, warnings } = recordingLogger();
    const provider = new DatabaseProvider({ store }, runtime, logger);
    await startWithInitial(provider, store, {
      bad: { enabled: 'yes' },
      good: { enabled: true },
    } as never);

    expect(provider.isEnabled('bad')).toBe(false);
    expect(provider.isEnabled('good')).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`'store.loadFlags()["bad"].enabled'`);
    await provider.stop();
  });
});

describe('DatabaseProvider requestTimeoutMs', () => {
  it('bounds a load by the default 5000 ms on the runtime timers', async () => {
    const store = new ManualStore();
    const { runtime, deadlines } = timedRuntime();
    const provider = new DatabaseProvider({ store }, runtime);

    const start = provider.start();
    await flush();
    expect(deadlines.map((timer) => timer.ms)).toContain(5000);
    (await store.load(0)).resolve({});
    await start;
    await provider.stop();
  });

  it('arms no bound when requestTimeoutMs is 0', async () => {
    const store = new ManualStore();
    const { runtime, deadlines } = timedRuntime();
    const provider = new DatabaseProvider({ store, requestTimeoutMs: 0 }, runtime);

    const start = provider.start();
    await flush();
    expect(deadlines).toHaveLength(0);
    (await store.load(0)).resolve({ on: { enabled: true } });
    await start;
    expect(provider.isEnabled('on')).toBe(true);
    await provider.stop();
  });

  it.each([0, 1.5, 5000])('accepts requestTimeoutMs %s', (requestTimeoutMs) => {
    const store = new ManualStore();
    expect(
      () => new DatabaseProvider({ store, requestTimeoutMs }, new FakeRuntimeServices()),
    ).not.toThrow();
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 2147483648, '5000'])(
    'refuses requestTimeoutMs %s',
    (requestTimeoutMs) => {
      expect(
        () =>
          new DatabaseProvider(
            { store: new ManualStore(), requestTimeoutMs: requestTimeoutMs as number },
            new FakeRuntimeServices(),
          ),
      ).toThrow(RangeError);
      expect(
        () =>
          new DatabaseProvider(
            { store: new ManualStore(), requestTimeoutMs: requestTimeoutMs as number },
            new FakeRuntimeServices(),
          ),
      ).toThrow(
        'options.requestTimeoutMs must be a finite number between 0 and 2147483647 milliseconds (0 disables the bound).',
      );
    },
  );

  it('stops start() when the first load passes the limit, and ignores its late answer', async () => {
    const store = new ManualStore();
    const { runtime, deadlines, intervalArms } = timedRuntime();
    const provider = new DatabaseProvider({ store, requestTimeoutMs: 100 }, runtime);

    const start = provider.start();
    await flush();
    expect(deadlines).toHaveLength(1);
    deadlines[0]!.fire();
    await expect(start).rejects.toThrow(
      '[feature-flags] DatabaseProvider load timed out after 100 ms',
    );
    expect(intervalArms()).toBe(0);

    (await store.load(0)).resolve({ late: { enabled: true } });
    await flush();
    expect(provider.isEnabled('late')).toBe(false);
    expect(intervalArms()).toBe(0);
  });

  it('treats a timed-out poll as a failed poll, loads again on the next poll, and ignores the late answer', async () => {
    const store = new ManualStore();
    const { runtime, deadlines } = timedRuntime();
    const provider = new DatabaseProvider({ store, requestTimeoutMs: 100 }, runtime);
    await startWithInitial(provider, store, { stable: { enabled: true } });

    const timedOut = poll(runtime);
    await flush();
    expect(deadlines).toHaveLength(1);
    deadlines[0]!.fire();
    await timedOut;
    expect(provider.isEnabled('stable')).toBe(true);
    expect(provider.status()).toEqual({
      healthy: false,
      detail: '[feature-flags] DatabaseProvider load timed out after 100 ms',
    });

    const next = poll(runtime);
    await flush();
    expect(store.loads).toHaveLength(3);
    (await store.load(2)).resolve({ fresh: { enabled: true } });
    await next;
    expect(provider.status()).toEqual({ healthy: true });
    expect(provider.isEnabled('fresh')).toBe(true);

    (await store.load(1)).resolve({ stale: { enabled: true } });
    await flush();
    expect(provider.isEnabled('stale')).toBe(false);
    expect(provider.isEnabled('fresh')).toBe(true);
    expect(provider.status()).toEqual({ healthy: true });
    await provider.stop();
  });
});

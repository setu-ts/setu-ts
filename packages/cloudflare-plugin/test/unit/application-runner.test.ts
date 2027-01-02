import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { IKernelApplication } from '@setu-ts/kernel';

import { createApplicationRunner, type WorkerApplication } from '../../src/index.ts';

interface ITestApplication extends WorkerApplication {
  name(): Promise<string>;
}

function setup() {
  const log = {
    built: [] as string[],
    stopped: [] as string[],
    hold: undefined as Promise<void> | undefined,
  };
  const kept: Promise<unknown>[] = [];
  const run = createApplicationRunner(
    (env): Promise<ITestApplication> => {
      const name = String(env.NAME);
      log.built.push(name);
      return Promise.resolve({
        async start() {
          if (env.START instanceof Promise) await env.START;
          if (env.FAIL) throw new Error('boot failed');
        },
        stop() {
          log.stopped.push(name);
          return env.STOP_FAIL ? Promise.reject(new Error('stop failed')) : Promise.resolve();
        },
        async name() {
          if (log.hold !== undefined) await log.hold;
          return name;
        },
      });
    },
    (promise) => kept.push(promise),
  );
  return { run, log, kept };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function useName(
  run: ReturnType<typeof setup>['run'],
  env: Record<string, unknown>,
): Promise<string> {
  return run(env, (app) => app.name());
}

describe('one application per binding environment', () => {
  it('reuses one application while every request carries the same env', async () => {
    const { run, log } = setup();
    const env = { NAME: 'a' };
    expect(await Promise.all([useName(run, env), useName(run, env)])).toEqual(['a', 'a']);
    expect(await useName(run, env)).toBe('a');
    expect(log.built).toEqual(['a']);
    expect(log.stopped).toEqual([]);
  });

  it('serves a new env from a new app built from it', async () => {
    const { run, log } = setup();
    expect(await useName(run, { NAME: 'old' })).toBe('old');
    expect(await useName(run, { NAME: 'new' })).toBe('new');
    expect(log.built).toEqual(['old', 'new']);
  });

  it('alternates between two envs without rebuilding or stopping either', async () => {
    const { run, log } = setup();
    const a = { NAME: 'a' };
    const b = { NAME: 'b' };
    for (let i = 0; i < 20; i++) {
      expect(await useName(run, i % 2 === 0 ? a : b)).toBe(i % 2 === 0 ? 'a' : 'b');
    }
    await settle();
    expect(log.built).toEqual(['a', 'b']);
    expect(log.stopped).toEqual([]);
  });

  it('stops the least recently used app when a third env arrives', async () => {
    const { run, log } = setup();
    const a = { NAME: 'a' };
    const b = { NAME: 'b' };
    await useName(run, a);
    await useName(run, b);
    await useName(run, a); // b is now the least recently used
    expect(await useName(run, { NAME: 'c' })).toBe('c');
    await settle();
    expect(log.stopped).toEqual(['b']);
    expect(await useName(run, a)).toBe('a');
    expect(log.built).toEqual(['a', 'b', 'c']);
  });

  it('retires an app once a rollout has moved every request off it', async () => {
    const { run, log } = setup();
    await useName(run, { NAME: 'old' });
    const current = { NAME: 'new' };
    for (let i = 0; i < 99; i++) await useName(run, current);
    await settle();
    expect(log.stopped).toEqual([]);
    await useName(run, current);
    await settle();
    expect(log.stopped).toEqual(['old']);
  });

  it('keeps the working app while the new env keeps failing to start', async () => {
    const { run, log } = setup();
    const good = { NAME: 'good' };
    await useName(run, good);
    const broken = { NAME: 'broken', FAIL: true };
    for (let i = 0; i < 120; i++) {
      await expect(useName(run, broken)).rejects.toThrow('boot failed');
    }
    await settle();
    expect(log.stopped).toEqual([]);
    expect(await useName(run, good)).toBe('good');
  });

  it('does not stop a retired app while a request is still using it', async () => {
    const { run, log } = setup();
    const a = { NAME: 'a' };
    await useName(run, a);
    let releaseHold = () => {};
    log.hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const inFlight = useName(run, a);
    await settle();
    log.hold = undefined;
    await useName(run, { NAME: 'b' });
    await useName(run, { NAME: 'c' }); // pushes a out of the cache
    await settle();
    expect(log.stopped).toEqual([]);
    releaseHold();
    expect(await inFlight).toBe('a');
    await settle();
    expect(log.stopped).toEqual(['a']);
  });

  it('retries a failed boot instead of caching the failure', async () => {
    const { run, log } = setup();
    const failing = { NAME: 'bad', FAIL: true };
    await expect(useName(run, failing)).rejects.toThrow('boot failed');
    await expect(useName(run, failing)).rejects.toThrow('boot failed');
    expect(log.built).toEqual(['bad', 'bad']);
  });

  it('keeps a newer application when an older boot fails late', async () => {
    const { run, log } = setup();
    // The old env's boot is still in flight when the bindings change.
    const start = Promise.withResolvers<void>();
    const stale = expect(useName(run, { NAME: 'stale', START: start.promise })).rejects.toThrow(
      'late',
    );
    const fresh = { NAME: 'fresh' };
    expect(await useName(run, fresh)).toBe('fresh');
    start.reject(new Error('late'));
    await stale;
    expect(await useName(run, fresh)).toBe('fresh');
    expect(log.built).toEqual(['stale', 'fresh']);
    expect(log.stopped).toEqual([]);
  });

  it('ignores a late failure from a boot that was evicted and replaced', async () => {
    const { run, log } = setup();
    const start = Promise.withResolvers<void>();
    const env: Record<string, unknown> = { NAME: 'x', START: start.promise };
    const first = expect(useName(run, env)).rejects.toThrow('late');
    // Two other envs start while x's first boot is in flight, pushing it out.
    await useName(run, { NAME: 'a' });
    await useName(run, { NAME: 'b' });
    delete env.START;
    expect(await useName(run, env)).toBe('x');
    start.reject(new Error('late'));
    await first;
    expect(await useName(run, env)).toBe('x');
    expect(log.built).toEqual(['x', 'a', 'b', 'x']);
  });
});

it('keeps separate applications when two runners receive the same env', async () => {
  const env = { NAME: 'shared' };
  const first = setup();
  const second = setup();
  await useName(first.run, env);
  await useName(second.run, env);
  expect(first.log.built).toEqual(['shared']);
  expect(second.log.built).toEqual(['shared']);
});

it('hands each startup to waitUntil once', async () => {
  const { run, kept } = setup();
  const start = Promise.withResolvers<void>();
  const env = { NAME: 'a', START: start.promise };
  const uses = Promise.all([useName(run, env), useName(run, env)]);
  start.resolve();
  await uses;
  expect(kept).toHaveLength(1);
  expect(await useName(run, { NAME: 'b' })).toBe('b');
  expect(kept).toHaveLength(2);
});

describe('a startup the request cannot wait for', () => {
  /** Lets a test fail one request's wait while the startup itself goes on. */
  function loseWaits(count: number): ((error: Error) => void)[] {
    const lose: ((error: Error) => void)[] = [];
    const original = Promise.prototype.catch;
    const startup = new Set<Promise<unknown>>();
    vi.spyOn(Promise.prototype, 'catch').mockImplementation(function (
      this: Promise<unknown>,
      onRejected,
    ) {
      // The first call passes startup to waitUntil.
      if (startup.size === 0) startup.add(this);
      else if (startup.has(this) && lose.length < count) {
        return new Promise((_, reject) => lose.push(reject)).then(undefined, onRejected);
      }
      return original.call(this, onRejected);
    });
    return lose;
  }
  afterEach(() => vi.restoreAllMocks());

  it('starts again after an invocation loses its startup wait', async () => {
    const { run, log } = setup();
    const start = Promise.withResolvers<void>();
    const env = { NAME: 'x', START: start.promise };
    const lose = loseWaits(1);
    const first = expect(useName(run, env)).rejects.toThrow('lost');
    lose[0](new Error('lost'));
    await first;
    const replacement = useName(run, env);
    start.resolve();
    expect(await replacement).toBe('x');
    expect(await useName(run, env)).toBe('x');
    expect(log.built).toEqual(['x', 'x']);
  });

  it('keeps the replacement when a second invocation loses its startup wait', async () => {
    const { run, log } = setup();
    const start = Promise.withResolvers<void>();
    const env = { NAME: 'x', START: start.promise };
    const lose = loseWaits(2);
    const first = expect(useName(run, env)).rejects.toThrow('lost');
    const second = expect(useName(run, env)).rejects.toThrow('lost');
    lose[0](new Error('lost'));
    await first;
    const replacement = useName(run, env);
    start.resolve();
    expect(await replacement).toBe('x');
    // The second wait on the forgotten startup fails only now.
    lose[1](new Error('lost'));
    await second;
    expect(await useName(run, env)).toBe('x');
    expect(log.built).toEqual(['x', 'x']);
  });
});

it.each([false, true])(
  'retries a build failure and keeps startup alive (synchronous: %s)',
  async (synchronous) => {
    const failure = new Error('build failed');
    const start = vi.fn(() => Promise.resolve());
    const stop = vi.fn(() => Promise.resolve());
    const build = vi
      .fn<() => WorkerApplication | Promise<WorkerApplication>>()
      .mockImplementationOnce(() => {
        if (synchronous) throw failure;
        return Promise.reject(failure);
      })
      .mockReturnValue({ start, stop });
    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
    const run = createApplicationRunner(build, waitUntil);
    const env = {};
    const use = vi.fn(() => Promise.resolve('ready'));

    await expect(run(env, use)).rejects.toBe(failure);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(use).not.toHaveBeenCalled();
    await expect(run(env, use)).resolves.toBe('ready');
    expect(build).toHaveBeenCalledTimes(2);
    expect(waitUntil).toHaveBeenCalledTimes(2);
    expect(start.mock.calls).toEqual([[]]);
  },
);

it('accepts kernel applications and preserves the application type', () => {
  expectTypeOf<IKernelApplication>().toExtend<WorkerApplication>();
  expectTypeOf(createApplicationRunner<IKernelApplication>)
    .returns.parameter(1)
    .parameter(0)
    .toEqualTypeOf<IKernelApplication>();
});

it('releases a retired application when its handler rejects', async () => {
  const { run, log } = setup();
  await expect(
    run({ NAME: 'a' }, () => Promise.reject(new Error('request failed'))),
  ).rejects.toThrow('request failed');
  await useName(run, { NAME: 'b' });
  await useName(run, { NAME: 'c' });
  await settle();
  expect(log.stopped).toEqual(['a']);
});

it.each([false, true])(
  'releases a retired application when its batch ends (rejects: %s)',
  async (rejects) => {
    const { run, log } = setup();
    const hold = Promise.withResolvers<void>();
    const batch = run({ NAME: 'a' }, () => hold.promise);
    const observed = rejects
      ? expect(batch).rejects.toThrow('batch failed')
      : expect(batch).resolves.toBeUndefined();
    await settle();
    await useName(run, { NAME: 'b' });
    await useName(run, { NAME: 'c' });
    expect(log.stopped).toEqual([]);
    if (rejects) hold.reject(new Error('batch failed'));
    else hold.resolve();
    await observed;
    await settle();
    expect(log.stopped).toEqual(['a']);
  },
);

it('shares one application across handlers and retries startup failures', async () => {
  const { run, log } = setup();
  const env = { NAME: 'shared' };
  await expect(useName(run, env)).resolves.toBe('shared');
  for (const queue of ['messages', 'jobs']) {
    await expect(run(env, async (app) => queue + ':' + (await app.name()))).resolves.toBe(
      queue + ':shared',
    );
  }
  expect(log.built).toEqual(['shared']);
  const broken = { NAME: 'bad', FAIL: true };
  const batch = vi.fn(() => Promise.resolve());
  for (let i = 0; i < 2; i++) await expect(run(broken, batch)).rejects.toThrow('boot failed');
  expect(batch).not.toHaveBeenCalled();
  expect(log.built).toEqual(['shared', 'bad', 'bad']);
  await useName(run, { NAME: 'next' });
  await useName(run, { NAME: 'last' });
  await settle();
  expect(log.stopped).toContain('shared');
});

it('keeps serving after a retired application fails to stop', async () => {
  const { run, log } = setup();
  await useName(run, { NAME: 'old', STOP_FAIL: true });
  await useName(run, { NAME: 'next' });
  const current = { NAME: 'current' };
  await useName(run, current);
  await settle();
  expect(log.stopped).toEqual(['old']);
  await expect(useName(run, current)).resolves.toBe('current');
});

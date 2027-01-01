import { describe, expect, it, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, IPlugin, IScheduler, RetryOptions } from '@setu-ts/common';
import { refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import { SchedulerLockUnavailableError } from '../../src/errors.ts';
import { SchedulerPlugin } from '../../src/index.ts';
import type {
  DistributedLockOptions,
  IDistributedLock,
  SchedulerJobDefinition,
  SchedulerPluginOptions,
} from '../../src/index.ts';
import { resolveLock } from '../../src/lock/distributed-lock.ts';
import { MemoryLock } from '../../src/lock/memory-lock.ts';
import { SchedulerService } from '../../src/services/scheduler-service.ts';
import {
  attachSchedulerCollector,
  detachSchedulerCollector,
} from '../../src/services/scheduler-service.ts';
import { SchedulerObservationCollector } from '../../src/diagnostics/scheduler-observations.ts';
import { FakeRuntime } from '../fixtures/fake-runtime.ts';

type Case =
  | { kind: Parameters<typeof refusedValues>[0]; accept: readonly string[]; control: unknown }
  | { skip: string };

/** Runs a build that may refuse at once or later, as one promise. */
function attempt(
  build: (key: string, value: unknown) => unknown,
  key: string,
  value: unknown,
): Promise<unknown> {
  return new Promise((resolve) => resolve(build(key, value)));
}

function cases<T>(
  name: string,
  table: Record<keyof Required<T>, Case>,
  build: (key: string, value: unknown) => unknown,
): void {
  describe(name, () => {
    for (const [key, row] of Object.entries<Case>(table)) {
      if ('skip' in row) continue;
      it(`${key} accepts its declared values`, async () => {
        for (const input of refusedValues(row.kind, row.accept)) {
          await expect(attempt(build, key, input.make()), input.label).rejects.toThrow(key);
        }
        await expect(attempt(build, key, row.control)).resolves.not.toThrow();
      });
    }
  });
}

const lock: IDistributedLock = {
  acquire: () => Promise.resolve('token'),
  release: () => Promise.resolve(),
};

cases<SchedulerPluginOptions>(
  'SchedulerPlugin options',
  {
    timeZone: { skip: 'time-zone.test.ts and scheduler-plugin.test.ts have its values.' },
    distributedLock: { kind: 'object', accept: ['undefined'], control: { lock } },
    jobs: { kind: 'textList', accept: ['undefined'], control: [] },
    behaviors: { kind: 'textList', accept: ['undefined'], control: [] },
    diagnostics: { skip: 'scheduler-observations.test.ts has its values.' },
    drainTimeoutMs: { kind: 'timerMs', accept: ['undefined', 'zero'], control: 0 },
  },
  (key, value) =>
    // `jobs` and `behaviors` are lists of anything here: their entries have their own tests.
    (key === 'jobs' || key === 'behaviors') && Array.isArray(value)
      ? value.length === 0
        ? SchedulerPlugin({ [key]: value })
        : Promise.reject(new Error(key))
      : SchedulerPlugin({ [key]: value }),
);

/** What the Redis lock calls on its client. */
const client = {
  set: () => Promise.resolve('OK'),
  quit: () => Promise.resolve(),
  eval: () => Promise.resolve(1),
} as unknown as NonNullable<DistributedLockOptions['client']>;

cases<DistributedLockOptions>(
  'distributedLock options',
  {
    enabled: { kind: 'boolean', accept: ['undefined'], control: false },
    keyPrefix: { kind: 'text', accept: ['undefined'], control: 'test:' },
    storage: { kind: 'oneOf', accept: ['undefined'], control: 'redis' },
    url: { kind: 'text', accept: ['undefined'], control: 'redis://127.0.0.1:6379' },
    client: { kind: 'object', accept: ['undefined'], control: client },
    lock: { kind: 'object', accept: ['undefined'], control: lock },
    ttlMs: { kind: 'number', accept: ['undefined'], control: 86_400_000 },
    acquireTimeoutMs: { skip: 'distributed-lock.test.ts has its values.' },
    commandTimeoutMs: { skip: 'distributed-lock.test.ts has its values.' },
  },
  (key, value) =>
    SchedulerPlugin({
      distributedLock: {
        enabled: false,
        ...(key === 'storage' ? { keyPrefix: 'test:' } : {}),
        [key]: value,
      } as DistributedLockOptions,
    }),
);

async function connected(): Promise<{ service: SchedulerService; runtime: FakeRuntime }> {
  const runtime = new FakeRuntime();
  const service = new SchedulerService(runtime, new MemoryLock(runtime));
  await service.connect();
  return { service, runtime };
}

cases<RetryOptions>(
  'retry options',
  {
    limit: { kind: 'number', accept: ['undefined'], control: 3 },
    delayMs: { skip: 'scheduler-time-validation.test.ts has its values.' },
    backoff: { kind: 'oneOf', accept: ['undefined'], control: 'exponential' },
  },
  async (key, value) => {
    const { service } = await connected();
    const retry = { limit: 2, delayMs: 1, backoff: 'fixed', [key]: value } as RetryOptions;
    await service.delay('job', 1, () => {}, { retry });
  },
);

describe('ttlMs, retry.limit', () => {
  it.each([0, -1, 1.5, Infinity, NaN])(
    'refuses %s, which is no whole number above 0',
    async (n) => {
      expect(() => SchedulerPlugin({ distributedLock: { lock, ttlMs: n } })).toThrow(RangeError);
      const { service } = await connected();
      await expect(
        service.every('job', 10, () => {}, { retry: { limit: n, delayMs: 0, backoff: 'fixed' } }),
      ).rejects.toThrow(RangeError);
    },
  );
});

describe('the client of the shared lock', () => {
  it.each(['set', 'quit', 'eval'])('is refused at once without %s', (method) => {
    const distributedLock: DistributedLockOptions = {
      enabled: true,
      storage: 'redis',
      keyPrefix: 'test:',
      client: { ...client, [method]: 1 } as never,
    };
    expect(() => SchedulerPlugin({ distributedLock })).toThrow(
      /'distributedLock\.client'.*needs: set, quit, eval/,
    );
  });

  it.each([null, 'abc'])('is an object, not %j', (value) => {
    const distributedLock = {
      enabled: true,
      storage: 'redis',
      keyPrefix: 'test:',
      client: value as never,
    } as const;
    expect(() => SchedulerPlugin({ distributedLock })).toThrow(TypeError);
    expect(() => SchedulerPlugin({ distributedLock })).toThrow("'distributedLock.client'");
  });
});

describe('which lock the options choose', () => {
  it.each<[string, DistributedLockOptions]>([
    ['enabled alone', { enabled: true }],
    ['storage alone', { storage: 'redis', keyPrefix: 'test:' }],
    ['a url alone', { url: 'redis://127.0.0.1:6379' }],
    ['a client alone', { client }],
    ['a lock with an unused storage', { lock, storage: 'redis', keyPrefix: 'test:' }],
  ])('refuses %s', (_name, distributedLock) => {
    expect(() => SchedulerPlugin({ distributedLock })).toThrow(TypeError);
    expect(() => SchedulerPlugin({ distributedLock })).toThrow('distributedLock.enabled');
  });

  it.each<[string, DistributedLockOptions]>([
    ['nothing', {}],
    ['a lock alone', { lock }],
    ['a bound alone', { acquireTimeoutMs: 100 }],
    ['an enabled lock', { enabled: true, lock }],
    ['an enabled Redis lock', { enabled: true, storage: 'redis', keyPrefix: 'test:' }],
    [
      'a disabled Redis lock',
      { enabled: false, storage: 'redis', keyPrefix: 'test:', url: 'redis://127.0.0.1:6379' },
    ],
  ])('accepts %s', (_name, distributedLock) => {
    expect(() => SchedulerPlugin({ distributedLock })).not.toThrow();
  });

  it('refuses a lock without its two methods', () => {
    const halves: Partial<IDistributedLock>[] = [
      { acquire: lock.acquire },
      { release: lock.release },
    ];
    for (const half of halves) {
      const given = half as IDistributedLock;
      expect(() => SchedulerPlugin({ distributedLock: { lock: given } })).toThrow(TypeError);
    }
  });

  it('uses the lock given, and a process-local one when enabled is false', async () => {
    const runtime = new FakeRuntime();
    expect(await resolveLock({ distributedLock: { lock } }, runtime)).toBe(lock);
    expect(await resolveLock({ distributedLock: { enabled: true, lock } }, runtime)).toBe(lock);
    expect(
      await resolveLock({ distributedLock: { enabled: false, lock } }, runtime),
    ).toBeInstanceOf(MemoryLock);
  });
});

describe('job names and handlers', () => {
  const kinds = ['cron', 'every', 'delay'] as const;
  function add(
    service: IScheduler,
    kind: (typeof kinds)[number],
    name: unknown,
    handler: unknown,
  ): Promise<void> {
    const job = handler as () => void;
    if (kind === 'cron') return service.cron(name as string, '* * * * *', job);
    return service[kind](name as string, 10, job);
  }

  it.each(kinds)('%s refuses a name that cannot name a job', async (kind) => {
    const { service, runtime } = await connected();
    for (const name of [undefined, null, '', ' \t', 'line\nbreak', 7, Symbol('x'), {}]) {
      await expect(add(service, kind, name, () => {})).rejects.toThrow(
        'a job name must be non-blank text without control characters',
      );
    }
    expect(runtime.getPendingTimerCount()).toBe(0);
    await expect(add(service, kind, ' Tidy: café ', () => {})).resolves.toBeUndefined();
    await service.disconnect();
  });

  it.each(kinds)(
    '%s refuses a handler that is no function, and keeps the name free',
    async (kind) => {
      const { service, runtime } = await connected();
      for (const handler of [undefined, null, {}, 'run', Promise.resolve()]) {
        await expect(add(service, kind, 'job', handler)).rejects.toThrow(
          "Job 'job': the handler must be a function",
        );
      }
      expect(runtime.getPendingTimerCount()).toBe(0);
      await expect(add(service, kind, 'job', () => {})).resolves.toBeUndefined();
      await service.disconnect();
    },
  );

  it.each(kinds)('%s refuses options that are no object', async (kind) => {
    const { service, runtime } = await connected();
    for (const { label, make } of refusedValues('object', ['undefined'])) {
      const options = make() as never;
      const added =
        kind === 'cron'
          ? service.cron('job', '* * * * *', () => {}, options)
          : service[kind]('job', 10, () => {}, options);
      await expect(added, label).rejects.toThrow("Job 'job': 'options'");
    }
    expect(runtime.getPendingTimerCount()).toBe(0);
    await service.disconnect();
  });

  it('cron refuses an expression that is no text', async () => {
    const { service } = await connected();
    await expect(service.cron('job', undefined as unknown as string, () => {})).rejects.toThrow(
      'five fields',
    );
  });
});

async function startWith(options: SchedulerPluginOptions, later?: IPlugin): Promise<IScheduler> {
  const app = createApplication({
    plugins: [RuntimePlugin(), SchedulerPlugin(options), ...(later === undefined ? [] : [later])],
  });
  try {
    await app.start();
    return app.services.get<IScheduler>(CAPABILITIES.SCHEDULER);
  } finally {
    await app.stop();
  }
}

describe('declared jobs', () => {
  const good: SchedulerJobDefinition = {
    trigger: 'every',
    name: 'good',
    intervalMs: 60_000,
    handler: () => {},
  };

  it.each<[string, unknown, string]>([
    ['an unknown trigger', { ...good, trigger: 'hourly' }, "[1] (name 'good'): "],
    ['no trigger', { ...good, trigger: undefined }, "[1] (name 'good'): "],
    ['no object', null, "SchedulerPlugin({ jobs })[1]: scheduler-plugin: 'job'"],
    ['an unusable name', { ...good, name: 'a\nb' }, 'SchedulerPlugin({ jobs })[1]: '],
    ['no handler', { ...good, name: 'other', handler: undefined }, "[1] (name 'other'): "],
  ])('refuses an entry with %s, naming it', async (_name, entry, message) => {
    const bad = entry as SchedulerJobDefinition;
    const first = { ...good, name: 'first' };
    await expect(startWith({ jobs: [first, bad] })).rejects.toThrow(message);
    await expect(startWith({ jobs: [first, () => bad] })).rejects.toThrow(message);
    await expect(startWith({ jobs: [first, good] })).resolves.toBeDefined();
  });

  it('refuses a behavior without a handle function, from a factory too', async () => {
    const passing = { handle: (_context: unknown, next: () => Promise<void>) => next() };
    for (const entry of [undefined, null, {}, { handle: 1 }] as never[]) {
      expect(() => SchedulerPlugin({ behaviors: [passing, entry] })).toThrow("'behaviors[1]");
      await expect(startWith({ behaviors: [passing, () => entry] })).rejects.toThrow(
        /behaviors(\[| \}\)\[)1\]/,
      );
    }
  });

  it('checks the handler before the behaviours wrap it', async () => {
    const passing = { handle: (_context: unknown, next: () => Promise<void>) => next() };
    const seen: string[] = [];
    const probe: IPlugin = {
      name: 'probe',
      version: '1.0.0',
      async register(ctx) {
        const scheduler = ctx.services.get<IScheduler>(CAPABILITIES.SCHEDULER);
        const none = undefined as unknown as () => void;
        for (const add of [
          () => scheduler.cron('a', '* * * * *', none),
          () => scheduler.every('b', 10, none),
          () => scheduler.delay('c', 10, none),
        ]) {
          await add().catch((error: Error) => seen.push(error.message));
        }
      },
    };
    await startWith({ behaviors: [passing] }, { ...probe, dependencies: ['scheduler'] });
    expect(seen).toEqual(['a', 'b', 'c'].map((n) => `Job '${n}': the handler must be a function`));
  });
});

describe('what a custom lock answers', () => {
  function logger(): { logger: ILogger; lines: string[] } {
    const lines: string[] = [];
    const at = (level: string) => (message: string) => void lines.push(`${level} ${message}`);
    const made = { error: at('error'), warn: at('warn'), info: at('info'), debug: at('debug') };
    return { logger: made as unknown as ILogger, lines };
  }

  async function run(answer: unknown, options: { acquireTimeoutMs?: number; fires?: number } = {}) {
    const runtime = new FakeRuntime();
    const { logger: log, lines } = logger();
    const released: unknown[] = [];
    let current = answer;
    const custom = {
      acquire: () => Promise.resolve(current),
      release: (_key: string, token: unknown) => {
        released.push(token);
        return Promise.resolve();
      },
    } as unknown as IDistributedLock;
    const service = new SchedulerService(runtime, custom, {
      logger: log,
      acquireTimeoutMs: options.acquireTimeoutMs ?? 1000,
    });
    const collector = new SchedulerObservationCollector(
      'test',
      new Map([['job', 'job']]),
      runtime.now.bind(runtime),
      runtime.hrtime.bind(runtime),
    );
    attachSchedulerCollector(service, collector);
    await service.connect();
    const handler = vi.fn();
    await service.every('job', 100, handler);
    for (let i = 0; i < (options.fires ?? 1); i++) await runtime.advance(100);
    const health = service.createHealthIndicator();
    return {
      handler,
      lines,
      released,
      health,
      runtime,
      lockFailed: () =>
        collector.snapshot().records.reduce((sum, record) => sum + record.lockFailed, 0),
      set: (next: unknown) => void (current = next),
      close: async () => {
        detachSchedulerCollector(service);
        await service.disconnect();
      },
    };
  }

  const unusable = [undefined, true, false, '', 1, {}, ['token']];

  it.each(unusable)('does not run a job for %j', async (answer) => {
    for (const acquireTimeoutMs of [0, 1000]) {
      const seen = await run(answer, { acquireTimeoutMs, fires: 3 });
      expect(seen.handler).not.toHaveBeenCalled();
      expect(seen.released).toEqual([]);
      expect(seen.lines.filter((line) => line.startsWith('warn'))).toHaveLength(1);
      expect(seen.lines.filter((line) => line.startsWith('error'))).toEqual([]);
      expect(seen.lockFailed()).toBeGreaterThan(0);
      expect(await seen.health()).toMatchObject({
        status: 'up',
        data: { lock: { reachable: false } },
      });
      await seen.close();
    }
  });

  it('rejects a one-shot registration when the lock returns an unusable answer', async () => {
    const runtime = new FakeRuntime();
    const custom = { ...lock, acquire: () => Promise.resolve(true as never) };
    const service = new SchedulerService(runtime, custom);
    await service.connect();
    const handler = vi.fn();
    await expect(service.delay('job', 100, handler)).rejects.toBeInstanceOf(
      SchedulerLockUnavailableError,
    );
    expect(handler).not.toHaveBeenCalled();
    expect(runtime.getPendingTimerCount()).toBe(0);
    await service.disconnect();
  });

  it('runs the job for a token, and not while another instance holds it', async () => {
    const held = await run(null);
    expect(held.handler).not.toHaveBeenCalled();
    expect(held.lines.filter((line) => !line.startsWith('debug'))).toEqual([]);
    expect(await held.health()).toMatchObject({ data: { lock: { reachable: 'unknown' } } });
    await held.close();

    const seen = await run('token');
    expect(seen.handler).toHaveBeenCalledTimes(1);
    expect(seen.released).toEqual(['token']);
    await seen.close();
  });

  it('recovers once the lock answers properly', async () => {
    const seen = await run(true);
    seen.set('token');
    await seen.runtime.advance(100);
    expect(seen.handler).toHaveBeenCalledTimes(1);
    expect(await seen.health()).toMatchObject({ data: { lock: { reachable: 'unknown' } } });
    await seen.close();
  });

  it.each<[unknown, unknown]>([
    [true, true],
    [false, false],
    [undefined, 'unknown'],
    ['yes', false],
    [1, false],
    [null, false],
  ])('reads a health answer of %j as %j', async (answer, reachable) => {
    const runtime = new FakeRuntime();
    const service = new SchedulerService(runtime, {
      ...lock,
      isHealthy: () => Promise.resolve(answer as boolean),
    });
    await service.connect();
    expect(await service.createHealthIndicator()()).toMatchObject({
      status: 'up',
      data: { lock: { reachable } },
    });
    await service.disconnect();
  });
});

it('refuses the old retry delay key even when delayMs is set', async () => {
  const { service } = await connected();
  const retry = { limit: 2, delayMs: 10, delay: undefined, backoff: 'fixed' as const };
  await expect(service.every('job', 100, () => {}, { retry })).rejects.toThrow(
    /retry\.delay.*retry\.delayMs/,
  );
});

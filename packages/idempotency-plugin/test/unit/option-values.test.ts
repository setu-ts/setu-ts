import { describe, expect, it } from 'vitest';
import type {
  IIdempotencyStore,
  ITransactionalIdempotencyStore,
  IdempotentIngressOptions,
  IdempotentRouteOptions,
  IdempotentWithinOptions,
  ILogger,
  IngressContext,
  IRequestContext,
  ResponseSnapshot,
} from '@setu-ts/common';
import { refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import type {
  IdempotencyPluginOptions,
  IdempotencyStoreConfig,
  TransactionalIdempotencyOptions,
  TransactionalIdempotencyPurgeOptions,
} from '../../src/interfaces/index.ts';
import type { IdempotentIngressCommonOptions } from '@setu-ts/common';
import { IdempotencyPlugin } from '../../src/plugin/idempotency-plugin.ts';
import { idempotent } from '../../src/middleware/idempotent.ts';
import { idempotentIngress } from '../../src/ingress/idempotent-ingress.ts';
import { createHttpMiddleware } from '../../src/middleware/http-middleware.ts';
import {
  resolveDefaults,
  resolveRouteOptions,
  validateIngressOptionShape,
  validatePluginOptionShape,
  validateRouteOptionShape,
} from '../../src/core/options.ts';
import { createIngressBehavior } from '../../src/ingress/ingress-behavior.ts';
import { resolveIngressOptions } from '../../src/core/options.ts';
import { createIdempotencyIndicator } from '../../src/health/indicator.ts';
import type { IRedisIdempotencyClient } from '../../src/interfaces/index.ts';
import { resolveWithinOptions } from '../../src/within/within-options.ts';
import { IdempotencyRefusedError } from '../../src/errors.ts';
import { MemoryIdempotencyStore } from '../../src/stores/memory-store.ts';
import { createClockRuntime } from '../fixtures/clock-runtime.ts';

type Case =
  | {
      kind: Parameters<typeof refusedValues>[0];
      accept: readonly string[];
      control: unknown;
      below?: unknown;
      above?: unknown;
      extraRefused?: readonly unknown[];
    }
  | { skip: string };

function cases<T>(
  name: string,
  table: Record<keyof Required<T>, Case>,
  build: (key: string, value: unknown) => unknown,
  display: (key: string) => string = (key) => key,
): void {
  describe(name, () => {
    for (const [key, row] of Object.entries<Case>(table)) {
      if ('skip' in row) continue;
      it(`${key} accepts its declared values`, () => {
        for (const input of refusedValues(row.kind, row.accept)) {
          const value = input.make();
          if (value instanceof Promise) void value.catch(() => undefined);
          expect(() => build(key, value), input.label).toThrow(display(key));
        }
        for (const value of row.extraRefused ?? []) {
          expect(() => build(key, value)).toThrow(display(key));
        }
        if (row.below !== undefined) {
          expect(() => build(key, row.below)).toThrow(display(key));
        }
        if (row.above !== undefined) {
          expect(() => build(key, row.above)).toThrow(display(key));
        }
        expect(() => build(key, row.control)).not.toThrow();
      });
    }
  });
}

function transactionalStub(): ITransactionalIdempotencyStore {
  return {
    find: () => Promise.resolve(undefined),
    run: <R>() => Promise.resolve(1 as R),
    purge: () => Promise.resolve(0),
    verify: () => Promise.resolve(),
  };
}

function customStoreStub(): IIdempotencyStore {
  return {
    name: 'stub',
    connect: () => Promise.resolve(),
    claim: () => Promise.resolve({ outcome: 'claimed' as const, takeover: false }),
    complete: () => Promise.resolve('settled' as const),
    release: () => Promise.resolve('lost' as const),
  };
}

function fakeRedisClient(): IRedisIdempotencyClient {
  return {
    eval: () => Promise.resolve('settled'),
    ping: () => Promise.resolve('PONG'),
    quit: () => Promise.resolve('OK'),
    call: () => Promise.resolve(['maxmemory-policy', 'noeviction']),
  };
}

type MemoryArm = Extract<IdempotencyStoreConfig, { type: 'memory' }>;
type RedisUrlArm = Extract<IdempotencyStoreConfig, { type: 'redis'; url: string }>;
type RedisClientArm = Extract<
  IdempotencyStoreConfig,
  { type: 'redis'; client: IRedisIdempotencyClient }
>;
type CustomArm = Extract<IdempotencyStoreConfig, { type: 'custom' }>;

cases<IdempotencyPluginOptions>(
  'IdempotencyPlugin options',
  {
    store: {
      kind: 'object',
      accept: ['undefined'],
      control: { type: 'memory' },
      extraRefused: [null, 'memory', [], { type: 'bogus' }],
    },
    leaseMs: { kind: 'number', accept: ['undefined', 'one'], control: 60_000 },
    ingressLeaseMs: { kind: 'number', accept: ['undefined', 'one'], control: 30_000 },
    ttlMs: { kind: 'number', accept: ['undefined', 'one'], control: 86_400_000 },
    maxResponseBytes: { kind: 'number', accept: ['undefined', 'zero', 'one'], control: 262_144 },
    transactional: {
      kind: 'object',
      accept: ['undefined'],
      control: { store: transactionalStub() },
      extraRefused: [null, 'x', [], {}],
    },
  },
  (key, value) => IdempotencyPlugin({ [key]: value } as unknown as IdempotencyPluginOptions),
);

cases<MemoryArm>(
  'memory store arm',
  {
    type: { kind: 'oneOf', accept: [], control: 'memory' },
    maxEntries: { kind: 'number', accept: ['undefined', 'one'], control: 100_000 },
    maxEntriesPerScope: { kind: 'number', accept: ['undefined', 'one'], control: 1_000 },
    maxBytes: { kind: 'number', accept: ['undefined'], control: 67_108_864 },
  },
  (key, value) =>
    IdempotencyPlugin({
      store: { type: 'memory', [key]: value } as unknown as IdempotencyStoreConfig,
    }),
  (key) => `store.${key}`,
);

cases<RedisUrlArm>(
  'redis url store arm',
  {
    type: { kind: 'oneOf', accept: [], control: 'redis' },
    namespace: { kind: 'text', accept: ['marked text'], control: 'shop' },
    url: { kind: 'text', accept: ['marked text'], control: 'redis://x' },
    client: { skip: 'Must be absent on this arm; the plugin refuses a client with a URL.' },
    commandTimeoutMs: { kind: 'number', accept: ['undefined', 'zero', 'one'], control: 15_000 },
    keyPrefix: { kind: 'text', accept: ['undefined'], control: 'setu:idempotency:' },
  },
  (key, value) =>
    IdempotencyPlugin({
      store: {
        type: 'redis',
        namespace: 'shop',
        url: 'redis://x',
        [key]: value,
      } as unknown as IdempotencyStoreConfig,
    }),
  (key) => `store.${key}`,
);

cases<RedisClientArm>(
  'redis client store arm',
  {
    type: { kind: 'oneOf', accept: [], control: 'redis' },
    namespace: { kind: 'text', accept: ['marked text'], control: 'shop' },
    client: {
      kind: 'object',
      accept: ['undefined'],
      control: fakeRedisClient(),
      extraRefused: [{}, { eval: () => {} }, null],
    },
    url: { skip: 'Must be absent on this arm; the plugin refuses a URL with a client.' },
    keyPrefix: { kind: 'text', accept: ['undefined'], control: 'setu:idempotency:' },
  },
  (key, value) =>
    IdempotencyPlugin({
      store: {
        type: 'redis',
        namespace: 'shop',
        client: fakeRedisClient(),
        [key]: value,
      } as unknown as IdempotencyStoreConfig,
    }),
  (key) => `store.${key}`,
);

cases<CustomArm>(
  'custom store arm',
  {
    type: { kind: 'oneOf', accept: [], control: 'custom' },
    store: {
      kind: 'object',
      accept: [],
      control: customStoreStub(),
      extraRefused: [{}, { name: 'x' }, null],
    },
  },
  (key, value) =>
    IdempotencyPlugin({
      store: {
        type: 'custom',
        store: customStoreStub(),
        [key]: value,
      } as unknown as IdempotencyStoreConfig,
    }),
  (key) => `store.${key}`,
);

cases<TransactionalIdempotencyOptions>(
  'transactional options',
  {
    store: {
      kind: 'object',
      accept: ['function'],
      control: transactionalStub(),
      extraRefused: [{}, { find: () => {} }, null],
    },
    ttlMs: { kind: 'number', accept: ['undefined'], control: 86_400_000 },
    storeTimeoutMs: { kind: 'number', accept: ['undefined', 'one'], control: 5_000 },
    maxResultBytes: { kind: 'number', accept: ['undefined'], control: 65_536 },
    purge: {
      kind: 'object',
      accept: ['undefined'],
      control: { schedule: true },
      extraRefused: [null, 'x', [], { schedule: 'yes' }],
    },
  },
  (key, value) =>
    IdempotencyPlugin({
      transactional: {
        store: transactionalStub(),
        [key]: value,
      } as unknown as TransactionalIdempotencyOptions,
    }),
  (key) => `transactional.${key}`,
);

cases<TransactionalIdempotencyPurgeOptions>(
  'transactional purge options',
  {
    schedule: { kind: 'boolean', accept: ['undefined'], control: true },
    intervalMs: { kind: 'number', accept: ['undefined', 'one'], control: 60_000 },
    batch: { kind: 'number', accept: ['undefined', 'one'], control: 100 },
  },
  (key, value) =>
    IdempotencyPlugin({
      transactional: {
        store: transactionalStub(),
        purge: { [key]: value } as unknown as TransactionalIdempotencyPurgeOptions,
      },
    }),
  (key) => `transactional.purge.${key}`,
);

cases<IdempotentRouteOptions>(
  'route options',
  {
    key: {
      kind: 'object',
      accept: ['function', 'undefined'],
      control: { header: 'Idempotency-Key' },
      extraRefused: [{}, { header: '' }, { bodyField: '' }, 'Idempotency-Key', 5, null],
    },
    required: { kind: 'boolean', accept: ['undefined'], control: true },
    principal: { kind: 'oneOf', accept: ['undefined'], control: 'required' },
    namespace: {
      kind: 'text',
      accept: ['undefined', 'text with trailing format character'],
      control: 'orders',
    },
    fingerprint: {
      kind: 'func',
      accept: ['undefined'],
      control: () => 'fp',
      extraRefused: ['bogus', '', null, 5],
    },
    leaseMs: { kind: 'number', accept: ['undefined', 'one'], control: 60_000 },
    ttlMs: { kind: 'number', accept: ['undefined', 'one'], control: 86_400_000 },
    response: { kind: 'oneOf', accept: ['undefined'], control: 'full' },
    maxResponseBytes: { kind: 'number', accept: ['undefined', 'zero', 'one'], control: 262_144 },
    replayHeaders: {
      kind: 'textList',
      accept: ['undefined'],
      control: ['x-custom'],
      extraRefused: [['set-cookie'], ['bad name'], 'x-custom', [5], null],
    },
    redaction: {
      kind: 'object',
      accept: [
        'undefined',
        'empty record',
        'class instance',
        'marked invalid key',
        'marked record',
        'boxed boolean',
        'map',
        'resolving promise',
        'rejecting promise',
        'empty list',
        'marked list',
        'empty text entry',
        'entry with leading space',
        'hole',
        'undefined entry',
        'null entry',
        'marked invalid entry',
      ],
      control: { fields: {} },
      extraRefused: ['nope', null, 5],
    },
  },
  (key, value) => idempotent({ [key]: value } as unknown as IdempotentRouteOptions),
);

cases<IdempotentIngressCommonOptions>(
  'ingress common options',
  {
    key: {
      kind: 'oneOf',
      accept: ['undefined', 'function'],
      control: 'auto',
      extraRefused: ['bogus', '', null, 5],
    },
    fingerprint: {
      kind: 'oneOf',
      accept: ['undefined', 'function'],
      control: 'payload',
      extraRefused: ['raw', '', null, 5],
    },
    scope: {
      kind: 'func',
      accept: ['undefined'],
      control: () => 'tenant-1',
      extraRefused: ['x', null, 5],
    },
    leaseMs: { kind: 'number', accept: ['undefined', 'one'], control: 30_000 },
    ttlMs: { kind: 'number', accept: ['undefined', 'one'], control: 86_400_000 },
  },
  (key, value) =>
    idempotentIngress({ topics: ['t'], [key]: value } as unknown as IdempotentIngressOptions),
);

interface IngressTargets {
  readonly topics: readonly string[];
  readonly jobNames?: readonly string[];
}

cases<IngressTargets>(
  'ingress allow-list targets',
  {
    topics: {
      kind: 'textList',
      accept: ['entry with leading space', 'marked invalid entry'],
      control: ['t'],
      extraRefused: [[], [''], ['a'.repeat(513)], 't', [5], null],
    },
    jobNames: {
      kind: 'textList',
      accept: ['undefined', 'entry with leading space', 'marked invalid entry'],
      control: ['j'],
      extraRefused: [[], [''], ['a'.repeat(513)], 'j', [5], null],
    },
  },
  (key, value) =>
    idempotentIngress({ topics: ['t'], [key]: value } as unknown as IdempotentIngressOptions),
);

cases<IdempotentWithinOptions>(
  'within options',
  {
    key: {
      kind: 'text',
      accept: [],
      control: 'k-1',
      extraRefused: ['has space', 'k"1', 5, null],
    },
    namespace: { kind: 'text', accept: [], control: 'orders.create' },
    scope: { kind: 'text', accept: ['empty text'], control: 't1:u1' },
    fingerprint: { skip: 'Any canonical-JSON value; checked when the call runs.' },
    ttlMs: { kind: 'number', accept: ['undefined'], control: 120_000 },
  },
  (key, value) =>
    resolveWithinOptions(
      {
        key: 'k-1',
        namespace: 'orders.create',
        scope: 't1:u1',
        [key]: value,
      } as unknown as IdempotentWithinOptions,
      { ttlMs: 86_400_000 },
    ),
);

/** A recording HTTP store. */
function httpStore() {
  const calls = { claim: 0 };
  const store: IIdempotencyStore = {
    name: 'recording',
    connect: () => Promise.resolve(),
    claim: () => {
      calls.claim += 1;
      return Promise.resolve({ outcome: 'claimed' as const, takeover: false });
    },
    complete: () => Promise.resolve('settled' as const),
    release: () => Promise.resolve('settled' as const),
  };
  return { store, calls };
}

function httpCtx() {
  const request = {
    method: 'POST',
    path: '/orders',
    url: 'https://example.test/orders',
    headers: new Headers({ 'Idempotency-Key': 'key-1' }),
    user: { id: 'u1' },
    json: () => Promise.resolve({}),
    bytes: () => Promise.resolve(new Uint8Array([1])),
  };
  const statuses: number[] = [];
  const response = {
    status: (code: number) => {
      statuses.push(code);
      return response;
    },
    header: () => response,
    json: () => undefined,
    send: () => undefined,
    snapshot: () =>
      ({ streaming: false, status: 200, headers: new Headers(), body: 'ok' }) as ResponseSnapshot,
  };
  return {
    statuses,
    ctx: {
      request,
      response,
      state: new Map(),
      services: { has: () => false, get: () => undefined },
    } as unknown as IRequestContext,
  };
}

function httpMiddleware(store: IIdempotencyStore, options: IdempotentRouteOptions) {
  const defaults = resolveDefaults(undefined);
  return createHttpMiddleware(
    {
      transactionalConfigured: false,
      store,
      runtime: createClockRuntime(),
      logger: () => undefined,
      defaults,
    },
    resolveRouteOptions(options, defaults),
  );
}

function ingressBehavior(store: IIdempotencyStore, options: IdempotentIngressOptions) {
  return createIngressBehavior(
    {
      transactionalConfigured: false,
      store,
      runtime: createClockRuntime(),
      logger: () => undefined,
      defaults: resolveDefaults(undefined),
    },
    resolveIngressOptions(options, resolveDefaults(undefined)),
  );
}

function message(): IngressContext {
  return {
    kind: 'messaging',
    name: 't',
    payload: { amount: 1 },
    consumer: 'c1',
    headers: { 'x-setu-deduplication-id': 'evt-1' },
  };
}

describe('whole option sets', () => {
  it.each([null, false, 0, '', 'text', []])('refuses %j in place of the options', (value) => {
    expect(() => IdempotencyPlugin(value as never)).toThrow("'options'");
    expect(() => idempotent(value as never)).toThrow("'options'");
    expect(() => idempotentIngress(value as never)).toThrow("'options'");
  });

  it.each<[string, () => unknown]>([
    ['ttlMs', () => IdempotencyPlugin({ ttlMs: 0 })],
    ['store.maxEntries', () => IdempotencyPlugin({ store: { type: 'memory', maxEntries: 0 } })],
    ['key', () => idempotentIngress({ topics: ['t'], key: 'other' as never })],
    ['options', () => IdempotencyPlugin(null as never)],
  ])('puts %s in the option of the error', (option, build) => {
    expect(build).toThrow(expect.objectContaining({ option }));
  });

  it('reads options a class instance inherits', () => {
    class Shared {
      get topics(): readonly string[] {
        return ['orders'];
      }
    }
    expect(resolveIngressOptions(new Shared(), resolveDefaults(undefined)).topics).toEqual([
      'orders',
    ]);
  });
});

describe('members read once', () => {
  /** An options object whose `member` answers `first`, then `later`. */
  function changing(member: string, first: unknown, later: unknown): object {
    let reads = 0;
    return Object.defineProperty({}, member, {
      enumerable: true,
      get: () => (reads++ === 0 ? first : later),
    });
  }

  it.each<[string, unknown, unknown]>([
    ['namespace', 'orders', '\0'],
    ['replayHeaders', ['x-order'], ['set-cookie']],
  ])('keeps the %s of a route that was checked', (member, first, later) => {
    const copy = validateRouteOptionShape(changing(member, first, later) as IdempotentRouteOptions);
    expect(copy[member as 'namespace']).toEqual(first);
  });

  it.each<[string, IdempotencyStoreConfig]>([
    ['memory', { type: 'memory', maxEntries: 5, maxEntriesPerScope: 2, maxBytes: 1_048_576 }],
    [
      'Redis address',
      {
        type: 'redis',
        namespace: 'orders',
        keyPrefix: 'app',
        url: 'redis://cache:6379',
        commandTimeoutMs: 250,
      },
    ],
    [
      'Redis client',
      { type: 'redis', namespace: 'orders', keyPrefix: 'app', client: fakeRedisClient() },
    ],
    ['custom', { type: 'custom', store: new MemoryIdempotencyStore() }],
  ])('keeps every member of a %s store', (_name, store) => {
    expect(validatePluginOptionShape({ store }).store).toEqual(store);
  });

  it('keeps the store that was checked', () => {
    const given = { type: 'memory' as const, maxEntries: 5 };
    const { store } = validatePluginOptionShape({ store: given });
    given.maxEntries = NaN;
    expect(store).toEqual({ type: 'memory', maxEntries: 5 });
  });

  it('keeps a member that was not given as not given', () => {
    const route = (member: string) =>
      validateRouteOptionShape(changing(member, undefined, 'later') as IdempotentRouteOptions);
    for (const member of ['namespace', 'required', 'principal', 'redaction']) {
      expect(route(member)).toEqual({});
    }
    expect(validatePluginOptionShape(changing('leaseMs', undefined, -1))).toEqual({});
  });

  it.each(['topics', 'jobNames'] as const)('keeps the %s that were checked', (member) => {
    const given = ['orders'];
    const copy = validateIngressOptionShape(
      changing(member, given, ['']) as IdempotentIngressOptions,
    );
    given[0] = '';
    expect(copy[member]).toEqual(['orders']);
  });
});

describe('HTTP callback answers', () => {
  it('refuses a fingerprint answer that is not text without running the handler', async () => {
    for (const answer of [undefined, null, 1, {}]) {
      const { store, calls } = httpStore();
      let next = 0;
      await expect(
        httpMiddleware(store, { fingerprint: () => Promise.resolve(answer as string) })(
          httpCtx().ctx,
          () => {
            next += 1;
            return Promise.resolve();
          },
        ),
      ).rejects.toThrow('fingerprint');
      expect(next).toBe(0);
      expect(calls.claim).toBe(0);
    }
  });

  it.each(['', ' '])('hashes the blank answer %j like any other text', async (answer) => {
    const { store, calls } = httpStore();
    let next = 0;
    await httpMiddleware(store, { fingerprint: () => answer })(httpCtx().ctx, () => {
      next += 1;
      return Promise.resolve();
    });
    expect(next).toBe(1);
    expect(calls.claim).toBe(1);
  });

  it('uses an async fingerprint answer', async () => {
    const { store, calls } = httpStore();
    let next = 0;
    await httpMiddleware(store, { fingerprint: () => Promise.resolve('fp-1') })(
      httpCtx().ctx,
      () => {
        next += 1;
        return Promise.resolve();
      },
    );
    expect(next).toBe(1);
    expect(calls.claim).toBe(1);
  });

  it.each<[string, unknown]>([
    ['an empty string', ''],
    ['blank text', ' '],
    ['a number', 42],
    ['null', null],
    ['false', false],
  ])('answers 400 to %s from a key callback, required or not', async (_label, answer) => {
    for (const required of [true, false]) {
      const { store, calls } = httpStore();
      const { ctx, statuses } = httpCtx();
      let next = 0;
      await httpMiddleware(store, {
        key: () => Promise.resolve(answer as string),
        required,
      })(ctx, () => {
        next += 1;
        return Promise.resolve();
      });
      expect(statuses).toEqual([400]);
      expect(next).toBe(0);
      expect(calls.claim).toBe(0);
    }
  });

  it('keeps undefined from a key callback as a missing key', async () => {
    const { store, calls } = httpStore();
    let next = 0;
    await httpMiddleware(store, { key: () => Promise.resolve(undefined), required: false })(
      httpCtx().ctx,
      () => {
        next += 1;
        return Promise.resolve();
      },
    );
    expect(next).toBe(1);
    expect(calls.claim).toBe(0);
  });
});

describe('ingress callback answers', () => {
  it('refuses a fingerprint answer that is not text without running the handler', async () => {
    const { store, calls } = httpStore();
    let next = 0;
    await expect(
      ingressBehavior(store, {
        topics: ['t'],
        fingerprint: () => Promise.resolve(1 as unknown as string),
      }).handle(message(), () => {
        next += 1;
        return Promise.resolve();
      }),
    ).rejects.toThrow('fingerprint');
    expect(next).toBe(0);
    expect(calls.claim).toBe(0);
  });

  it('hashes an empty answer like any other text', async () => {
    const { store, calls } = httpStore();
    let next = 0;
    await ingressBehavior(store, { topics: ['t'], fingerprint: () => '' }).handle(message(), () => {
      next += 1;
      return Promise.resolve();
    });
    expect(next).toBe(1);
    expect(calls.claim).toBe(1);
  });

  it('uses an async fingerprint answer', async () => {
    const { store, calls } = httpStore();
    let next = 0;
    await ingressBehavior(store, {
      topics: ['t'],
      fingerprint: () => Promise.resolve('fp-1'),
    }).handle(message(), () => {
      next += 1;
      return Promise.resolve();
    });
    expect(next).toBe(1);
    expect(calls.claim).toBe(1);
  });

  it.each<[string, unknown, string]>([
    ['a number', 42, 'key-invalid'],
    ['null', null, 'key-invalid'],
    ['an empty string', '', 'key-invalid'],
    ['undefined', undefined, 'key-missing'],
  ])('refuses %s from a key callback', async (_label, answer, reason) => {
    const { store, calls } = httpStore();
    let next = 0;
    await expect(
      ingressBehavior(store, {
        topics: ['t'],
        key: () => Promise.resolve(answer as string),
      }).handle(message(), () => {
        next += 1;
        return Promise.resolve();
      }),
    ).rejects.toMatchObject({ name: 'IdempotencyRefusedError', reason });
    expect(next).toBe(0);
    expect(calls.claim).toBe(0);
  });

  it('uses an async key answer', async () => {
    const { store, calls } = httpStore();
    let next = 0;
    await ingressBehavior(store, { topics: ['t'], key: () => Promise.resolve('k-1') }).handle(
      message(),
      () => {
        next += 1;
        return Promise.resolve();
      },
    );
    expect(next).toBe(1);
    expect(calls.claim).toBe(1);
  });

  it.each<[string, unknown]>([
    ['blank text', ' '],
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
  ])('refuses %s from a scope callback as a missing key', async (_label, answer) => {
    const { store, calls } = httpStore();
    let next = 0;
    const refused = ingressBehavior(store, {
      topics: ['t'],
      scope: () => Promise.resolve(answer as string),
    }).handle(message(), () => {
      next += 1;
      return Promise.resolve();
    });
    await expect(refused).rejects.toBeInstanceOf(IdempotencyRefusedError);
    await expect(refused).rejects.toMatchObject({
      reason: 'key-missing',
      message: expect.stringContaining("'scope'"),
    });
    expect(next).toBe(0);
    expect(calls.claim).toBe(0);
  });

  it('uses an async scope answer', async () => {
    const { store, calls } = httpStore();
    let next = 0;
    await ingressBehavior(store, {
      topics: ['t'],
      scope: () => Promise.resolve('tenant-1'),
    }).handle(message(), () => {
      next += 1;
      return Promise.resolve();
    });
    expect(next).toBe(1);
    expect(calls.claim).toBe(1);
  });
});

describe('isHealthy answers', () => {
  function probingStore(answer: unknown): IIdempotencyStore {
    return {
      name: 'custom',
      connect: () => Promise.resolve(),
      claim: () => Promise.resolve({ outcome: 'claimed' as const, takeover: false }),
      complete: () => Promise.resolve('settled' as const),
      release: () => Promise.resolve('lost' as const),
      isHealthy: () => Promise.resolve(answer as boolean),
    };
  }

  it('reports a non-boolean answer as down and says why', async () => {
    const warnings: string[] = [];
    const indicator = createIdempotencyIndicator(
      probingStore('yes'),
      createClockRuntime(),
      () => 'connected',
      () => ({ warn: (text: string) => warnings.push(text) }) as unknown as ILogger,
    );
    const result = await indicator();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("'isHealthy'");
    expect(result.status).toBe('down');
    expect(result.data?.reachable).toBe(false);
  });

  it('reports an undefined answer as down', async () => {
    const indicator = createIdempotencyIndicator(
      probingStore(undefined),
      createClockRuntime(),
      () => 'connected',
    );
    expect((await indicator()).status).toBe('down');
  });

  it('reports true as up', async () => {
    const indicator = createIdempotencyIndicator(
      probingStore(true),
      createClockRuntime(),
      () => 'connected',
    );
    expect((await indicator()).status).toBe('up');
  });
});

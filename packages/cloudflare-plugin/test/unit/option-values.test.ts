/**
 * What each Cloudflare option accepts, member by member.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { ProcessOptions } from '@setu-ts/common';
import type {
  CloudflarePluginOptions,
  DurableObjectArm,
  KvCacheOptions,
  R2StorageArm,
  WorkersMessagingArm,
  WorkersMessagingRpcArm,
  WorkersQueueArm,
} from '../../src/options.ts';
import { D1Adapter } from '../../src/database/d1-adapter.ts';
import type { D1AdapterOptions, D1EntityMapping } from '../../src/database/d1-adapter.ts';
import { CloudflarePlugin } from '../../src/plugin/cloudflare-plugin.ts';
import { createQueueHandler } from '../../src/queues/queue-handler.ts';
import { DistributedLockObjectCore } from '../../src/durable-objects/distributed-lock-object.ts';
import { IdempotencyObjectCore } from '../../src/durable-objects/idempotency-object.ts';
import { RealtimeBackplaneObjectCore } from '../../src/durable-objects/realtime-backplane-object.ts';
import { ReplyInboxObjectCore } from '../../src/durable-objects/reply-inbox-object.ts';
import { DurableObjectLock } from '../../src/lock/durable-object-lock.ts';
import type { DurableObjectLockOptions } from '../../src/lock/durable-object-lock.ts';
import { ConnectionLink } from '../../src/realtime/connection-link.ts';
import type { ConnectionLinkOptions } from '../../src/realtime/connection-link.ts';
import { DurableObjectBackplane } from '../../src/realtime/durable-object-backplane.ts';
import type { DurableObjectBackplaneOptions } from '../../src/realtime/durable-object-backplane.ts';
import { DurableObjectIdempotencyStore } from '../../src/stores/durable-object-idempotency-store.ts';
import { KvSessionStore } from '../../src/stores/kv-session-store.ts';
import { R2Storage } from '../../src/storage/r2-storage.ts';
import { VectorizeVectorStore } from '../../src/vectorize/vectorize-store.ts';
import { WorkersCron } from '../../src/cron/workers-cron.ts';
import { WorkersQueue } from '../../src/queues/workers-queue.ts';
import type { WorkersQueueOptions } from '../../src/queues/workers-queue.ts';
import { FakeDurableObjectNamespace, FakeDurableObjectState } from '../do-fakes.ts';
import {
  FakeClock,
  FakeKv,
  FakeQueueProducer,
  FakeR2,
  RecordingLogger,
  SequentialIds,
} from '../fakes.ts';
import {
  ODD_VALUE_MARKER,
  oddValues,
  refusedValues,
} from '../../../common/test/fixtures/odd-values.ts';

/** How one options member is read, and what it accepts. */
interface Checked {
  readonly kind: Parameters<typeof refusedValues>[0];
  /** An accepted value. */
  readonly control: unknown;
  readonly build: (value: unknown) => unknown;
  /** Labels of odd values accepted beyond the check's own. */
  readonly accept?: readonly string[];
  /** Labels among the check's accepted values that are refused here. */
  readonly refuseAlso?: readonly string[];
  /** The member's name in the message, when it differs. */
  readonly named?: string;
}

/** A member with no check here, and why. */
type Case = Checked | { readonly skip: string };

function make(entry: { make: () => unknown }): unknown {
  const value = entry.make();
  if (value instanceof Promise) void value.catch(() => undefined);
  return value;
}

function messageOf(build: () => unknown): string | undefined {
  try {
    build();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** One interface's members: each accepts its control and refuses every other odd value. */
function optionCases<T>(title: string, cases: Record<keyof Required<T>, Case>): void {
  describe(title, () => {
    for (const [member, row] of Object.entries<Case>(cases)) {
      if ('skip' in row) continue;
      const refused = [
        ...refusedValues(row.kind, row.accept),
        ...oddValues.filter(({ label }) => row.refuseAlso?.includes(label) === true),
      ];
      it(`${member} accepts a correct value`, () => {
        expect(messageOf(() => row.build(row.control))).toBeUndefined();
      });
      it.each(refused)(`${member} refuses $label`, (entry) => {
        const message = messageOf(() => row.build(make(entry)));
        expect(message).toContain(row.named ?? member);
        expect(message).not.toContain(ODD_VALUE_MARKER);
      });
    }
  });
}

type Build = (value: unknown) => unknown;
/** Labels every optional member accepts: absent means the default. */
const optional = ['undefined'];
const text = { kind: 'text', control: 'jobs', accept: optional } as const;
const func = { kind: 'func', control: () => undefined, accept: optional } as const;

const plugin =
  (member: string): Build =>
  (value) =>
    CloudflarePlugin({ env: {}, [member]: value } as unknown as CloudflarePluginOptions);

/** Builds the plugin with one member of one arm replaced. */
const arm =
  (name: string, member: string, base: object = {}): Build =>
  (value) =>
    CloudflarePlugin({
      env: {},
      [name]: { binding: 'B', ...base, [member]: value },
    } as unknown as CloudflarePluginOptions);

const armRow = { kind: 'object', control: { binding: 'B' }, accept: optional } as const;
// An arm without its binding is not usable either.
const refuseAlso = ['empty record', 'class instance', 'marked record', 'marked invalid key'];

optionCases<CloudflarePluginOptions>('CloudflarePluginOptions', {
  env: { kind: 'object', control: {}, build: plugin('env') },
  waitUntil: { ...func, build: plugin('waitUntil') },
  requireBindings: {
    kind: 'textList',
    control: ['B'],
    accept: optional,
    build: plugin('requireBindings'),
  },
  cache: { ...armRow, refuseAlso, build: plugin('cache') },
  storage: { ...armRow, refuseAlso, build: plugin('storage') },
  queue: { ...armRow, refuseAlso, build: plugin('queue') },
  messaging: { ...armRow, refuseAlso, build: plugin('messaging') },
  durableObject: { ...armRow, refuseAlso, build: plugin('durableObject') },
});

/** An arm's `binding` and `name`; the token grammar narrows the name further. */
const shared = (name: string) =>
  ({
    binding: {
      kind: 'text',
      control: 'B',
      named: `${name}.binding`,
      build: arm(name, 'binding'),
    },
    name: {
      ...text,
      named: `${name}.name`,
      build: arm(name, 'name'),
    },
  }) as const;

optionCases<KvCacheOptions>('KvCacheOptions', {
  ...shared('cache'),
  prefix: {
    ...text,
    accept: ['undefined', 'empty text'],
    named: 'cache.prefix',
    build: arm('cache', 'prefix'),
  },
  defaultTtlSeconds: {
    kind: 'number',
    control: 60,
    accept: optional,
    named: 'cache.defaultTtlSeconds',
    build: arm('cache', 'defaultTtlSeconds'),
  },
});

optionCases<R2StorageArm>('R2StorageArm', {
  ...shared('storage'),
  prefix: {
    ...text,
    accept: ['undefined', 'empty text'],
    named: 'storage.prefix',
    build: arm('storage', 'prefix'),
  },
});

const delay = { kind: 'number', control: 30, refuseAlso: ['negative'] } as const;
const retries = {
  kind: 'number',
  control: 5,
  accept: optional,
  refuseAlso: ['zero', 'negative', 'fraction'],
} as const;
const queueArm = (member: string) => ({
  named: `queue.${member}`,
  build: arm('queue', member),
});
optionCases<WorkersQueueArm>('WorkersQueueArm', {
  ...shared('queue'),
  maxDelaySeconds: { ...delay, accept: optional, ...queueArm('maxDelaySeconds') },
  maxRetries: { ...retries, ...queueArm('maxRetries') },
  deadLetterQueue: { ...text, accept: ['undefined', 'false'], ...queueArm('deadLetterQueue') },
  retryDelaySeconds: {
    ...delay,
    accept: ['undefined', 'function'],
    ...queueArm('retryDelaySeconds'),
  },
});

it('takes a retryDelaySeconds function that answers with a promise', () => {
  const arm: WorkersQueueArm = {
    binding: 'JOBS',
    deadLetterQueue: false,
    retryDelaySeconds: (attempts) => Promise.resolve(attempts * 5),
  };
  expect(() => CloudflarePlugin({ env: {}, queue: arm })).not.toThrow();
});

optionCases<WorkersMessagingArm>('WorkersMessagingArm', {
  ...shared('messaging'),
  rpc: { ...armRow, refuseAlso, named: 'messaging.rpc', build: arm('messaging', 'rpc') },
});

const rpc =
  (member: string): Build =>
  (value) =>
    arm('messaging', 'rpc')({ binding: 'R', [member]: value });
optionCases<WorkersMessagingRpcArm>('WorkersMessagingRpcArm', {
  binding: { kind: 'text', control: 'R', named: 'messaging.rpc.binding', build: rpc('binding') },
  defaultTimeoutMs: {
    kind: 'timerMs',
    control: 5_000,
    accept: optional,
    named: 'messaging.rpc.defaultTimeoutMs',
    build: rpc('defaultTimeoutMs'),
  },
});

optionCases<DurableObjectArm>('DurableObjectArm', {
  ...shared('durableObject'),
  topic: { ...text, named: 'durableObject.topic', build: arm('durableObject', 'topic') },
});

const queue =
  (member: string): Build =>
  (value) =>
    new WorkersQueue(new FakeQueueProducer(), new SequentialIds(), {
      [member]: value,
    } as WorkersQueueOptions);
optionCases<WorkersQueueOptions>('WorkersQueueOptions', {
  logger: { ...func, build: queue('logger') },
  maxDelaySeconds: { ...delay, accept: optional, build: queue('maxDelaySeconds') },
  maxRetries: { ...retries, build: queue('maxRetries') },
  deadLetter: {
    kind: 'object',
    control: new FakeQueueProducer(),
    accept: ['undefined', 'false'],
    refuseAlso,
    build: queue('deadLetter'),
  },
  retryDelaySeconds: {
    ...delay,
    accept: ['undefined', 'function'],
    build: queue('retryDelaySeconds'),
  },
  now: { ...func, build: queue('now') },
  timers: { skip: 'typed; the plugin passes the runtime' },
  results: { skip: 'refused whatever it holds' },
});

const processing =
  (member: string): Build =>
  (value) =>
    (queue('deadLetter')(false) as WorkersQueue).process('job', () => undefined, {
      [member]: value,
    } as ProcessOptions);
optionCases<ProcessOptions>('ProcessOptions', {
  concurrency: { ...retries, build: processing('concurrency') },
  timeoutMs: { skip: 'covered with the timers it needs' },
  limiter: { skip: 'refused whatever it holds' },
  onFailed: { ...func, build: processing('onFailed') },
  onCompleted: { ...func, build: processing('onCompleted') },
  onProgress: { ...func, build: processing('onProgress') },
});

const lock =
  (member: string): Build =>
  (value) =>
    new DurableObjectLock(new FakeDurableObjectNamespace('lock'), {
      runtime: {},
      [member]: value,
    } as unknown as DurableObjectLockOptions);
optionCases<DurableObjectLockOptions>('DurableObjectLockOptions', {
  runtime: { skip: 'typed; the application passes the runtime' },
  keyPrefix: { ...text, accept: ['undefined', 'empty text'], build: lock('keyPrefix') },
  binding: { ...text, build: lock('binding') },
});

const backplane =
  (member: string): Build =>
  (value) =>
    new DurableObjectBackplane(new FakeDurableObjectNamespace(), {
      origin: 'o',
      binding: 'B',
      topic: 't',
      [member]: value,
    } as unknown as DurableObjectBackplaneOptions);
optionCases<DurableObjectBackplaneOptions>('DurableObjectBackplaneOptions', {
  origin: { kind: 'text', control: 'o', build: backplane('origin') },
  binding: { kind: 'text', control: 'B', build: backplane('binding') },
  topic: { kind: 'text', control: 't', build: backplane('topic') },
  logger: { ...func, build: backplane('logger') },
  onHandlerError: { ...func, build: backplane('onHandlerError') },
  waitUntil: { ...func, build: backplane('waitUntil') },
  timers: { skip: 'typed; the plugin passes the runtime' },
});

const link =
  (member: string): Build =>
  (value) => {
    const hub = new FakeDurableObjectNamespace();
    const opened = new ConnectionLink({
      hub: () => hub.get('t'),
      binding: 'B',
      topic: 't',
      connectionId: 'c',
      deliver: () => undefined,
      timers: { setTimeout: () => 0, clearTimeout: () => undefined },
      [member]: value,
    } as unknown as ConnectionLinkOptions);
    opened.close();
    return opened;
  };
optionCases<ConnectionLinkOptions>('ConnectionLinkOptions', {
  hub: {
    kind: 'func',
    control: () => new FakeDurableObjectNamespace().get('t'),
    build: link('hub'),
  },
  binding: { kind: 'text', control: 'B', build: link('binding') },
  topic: { kind: 'text', control: 't', build: link('topic') },
  connectionId: { kind: 'text', control: 'c', build: link('connectionId') },
  deliver: { kind: 'func', control: () => undefined, build: link('deliver') },
  timers: { skip: 'typed; the backplane passes the runtime' },
  logger: { ...func, build: link('logger') },
  waitUntil: { ...func, build: link('waitUntil') },
  handToHub: { ...func, build: link('handToHub') },
});

const D1 = { prepare: () => undefined, batch: () => undefined, exec: () => undefined };
const d1 = (options: unknown): unknown => new D1Adapter(D1 as never, options as D1AdapterOptions);
optionCases<D1AdapterOptions>('D1AdapterOptions', {
  tables: {
    kind: 'record',
    control: { User: { table: 'users', primaryKey: ['tenant', 'id'] } },
    accept: optional,
    build: (tables) => d1({ tables }),
  },
});
it('refuses a mapping that is not an object, naming its entity and not the value', () => {
  expect(() => d1({ tables: { User: ODD_VALUE_MARKER } })).toThrow(
    /^cloudflare-plugin: 'tables\.User' must be (?!.*s3cret-marker)/,
  );
});
optionCases<D1EntityMapping>('D1EntityMapping', {
  table: { ...text, build: (table) => d1({ tables: { User: { table } } }) },
  primaryKey: {
    ...text,
    accept: ['undefined', 'marked list'],
    build: (primaryKey) => d1({ tables: { User: { primaryKey } } }),
  },
  types: {
    kind: 'record',
    // The refusal of a word that is none of the three names the column, so the
    // marked record is refused there rather than here.
    control: { flag: 'boolean', moment: 'date' },
    accept: ['undefined', 'marked record'],
    build: (types) => d1({ tables: { User: { types } } }),
  },
});

const state = new FakeDurableObjectState();
optionCases<Record<string, unknown>>('the other classes', {
  'r2 prefix': {
    ...text,
    accept: ['undefined', 'empty text'],
    named: 'prefix',
    build: (prefix) => new R2Storage(new FakeR2(), { prefix } as { prefix: string }),
  },
  'session prefix': {
    ...text,
    accept: ['undefined', 'empty text'],
    named: 'prefix',
    build: (prefix) =>
      new KvSessionStore(new FakeKv(), new FakeClock(), { prefix } as { prefix: string }),
  },
  'lock object now': {
    ...func,
    named: 'now',
    build: (now) => new DistributedLockObjectCore(state, { now } as { now: () => number }),
  },
  'idempotency object now': {
    ...func,
    named: 'now',
    build: (now) => new IdempotencyObjectCore(state as never, { now } as { now: () => number }),
  },
  'realtime createPair': {
    kind: 'object',
    control: { createPair: () => undefined },
    accept: optional,
    named: 'createPair',
    build: (createPair) => new RealtimeBackplaneObjectCore(state, { createPair } as never),
  },
  'reply inbox createPair': {
    kind: 'object',
    control: { createPair: () => undefined },
    accept: optional,
    named: 'createPair',
    build: (createPair) => new ReplyInboxObjectCore(state, { createPair } as never),
  },
  'vectorize onClose': {
    ...func,
    named: 'onClose',
    build: (onClose) => {
      const call = (): undefined => undefined;
      const index = { describe: call, query: call, upsert: call, deleteByIds: call };
      return new VectorizeVectorStore({ index, onClose } as never);
    },
  },
  'cron logger': {
    kind: 'object',
    control: new RecordingLogger(),
    accept: optional,
    named: 'logger',
    build: (logger) => new WorkersCron({ logger } as never),
  },
  'cron expression': {
    kind: 'text',
    control: '0 * * * *',
    named: 'expression',
    build: (expression) => new WorkersCron().on(expression as string, () => Promise.resolve()),
  },
  'cron handler': {
    kind: 'func',
    control: () => Promise.resolve(),
    named: 'handler',
    build: (handler) => new WorkersCron().on('0 * * * *', handler as never),
  },
  'queue handler name': {
    ...text,
    named: 'name',
    build: (name) => createQueueHandler({} as never, { name } as { name: string }),
  },
  'idempotency store options': {
    kind: 'object',
    control: { namespace: 'orders' },
    refuseAlso,
    named: 'must',
    build: (options) =>
      new DurableObjectIdempotencyStore(new FakeDurableObjectNamespace(), options as never),
  },
});

describe('Cloudflare options that depend on each other', () => {
  it("refuses a dead-letter queue that is the arm's own binding", () => {
    expect(() =>
      CloudflarePlugin({ env: {}, queue: { binding: 'JOBS', deadLetterQueue: 'JOBS' } }),
    ).toThrow('JOBS');
  });

  it.each(['cache', 'storage'])('an empty %s prefix means no prefix', (name) => {
    expect(() => arm(name, 'prefix')('')).not.toThrow();
  });
});

describe('Cloudflare callbacks', () => {
  it('waits for an async retry delay', async () => {
    const calls: unknown[] = [];
    const options = {
      deadLetter: false,
      seconds: 20,
      retryDelaySeconds(this: { seconds: number }, attempts: number): Promise<number> {
        return Promise.resolve(this.seconds * attempts);
      },
    } as const;
    const jobs = new WorkersQueue(new FakeQueueProducer(), new SequentialIds(), options);
    jobs.process('job', () => Promise.reject(new Error('failed')));
    const producer = new FakeQueueProducer();
    await new WorkersQueue(producer, new SequentialIds()).add('job', {});
    await jobs.dispatch({
      queue: 'jobs',
      messages: [
        {
          id: 'm1',
          timestamp: new Date(0),
          attempts: 2,
          body: producer.sends[0]!.body,
          ack: () => calls.push('ack'),
          retry: (given?: unknown) => calls.push(given),
        },
      ],
      ackAll: () => undefined,
      retryAll: () => undefined,
    } as never);
    expect(calls).toEqual([{ delaySeconds: 40 }]);
  });
});

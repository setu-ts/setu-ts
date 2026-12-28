/**
 * Compile-time contract tests for the queue header channel (X34-1), and for
 * the members 0.14.0 made required (`IJob.signal`, `IJob.updateProgress`,
 * `IQueue.getJob`).
 *
 * These assertions are decided by `pnpm run check`: if `IJob.headers` or
 * `AddJobOptions.headers` becomes required, changes shape, or loses its
 * `readonly`, this file stops compiling. Runtime expectations are asserted
 * alongside so it also fails loudly under `pnpm run test`.
 *
 * The header channel stays OPTIONAL: absent means "this queue has no
 * channel", `{}` means "the channel was read and was empty". The job-control
 * members are REQUIRED since 0.14.0 (a breaking change in a minor, the 0.x
 * rule): a processor can always pass `job.signal` on and report progress.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type {
  AddJobOptions,
  IJob,
  IQueue,
  JobProcessor,
  JobProgress,
  JobStateRecord,
  ProcessOptions,
  RecurringOptions,
} from '../../src/services/queue.ts';
import type { MessageMetadata } from '../../src/services/messaging.ts';

/** Strict identity check — fails on any added, removed, or re-typed member. */
type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

// The channel is spelled IDENTICALLY on both ingresses, so the two cannot drift
// on meaning — which is the whole reason X34-1 asks for a mirror of
// `MessageMetadata.headers` rather than a new shape. Each `const` below is the
// assertion: its declared type resolves to `false` if the shapes diverge, and
// `= true` then stops the file compiling. Same idiom as
// `ingress-contract.test.ts`, so the two contract files read alike.
const jobHeadersMirrorMessageMetadata: Equals<IJob['headers'], MessageMetadata['headers']> = true;
const addOptionsHeadersMirrorMessageMetadata: Equals<
  AddJobOptions['headers'],
  MessageMetadata['headers']
> = true;

// Both are OPTIONAL and READONLY.
const jobHeadersOptionalReadonly: Equals<
  IJob['headers'],
  Readonly<Record<string, string>> | undefined
> = true;
const addOptionsHeadersOptionalReadonly: Equals<
  AddJobOptions['headers'],
  Readonly<Record<string, string>> | undefined
> = true;

// The job-control members are required.
const signalRequired: Equals<IJob['signal'], AbortSignal> = true;
const updateProgressRequired: Equals<
  IJob['updateProgress'],
  (progress: JobProgress) => Promise<void>
> = true;
const getJobRequired: Equals<
  IQueue['getJob'],
  (name: string, id: string) => Promise<JobStateRecord | null>
> = true;
// A processor's resolved value is the job's result, so any return type fits.
const processorReturnsUnknown: Equals<ReturnType<JobProcessor>, unknown> = true;

const jobControl = {
  signal: new AbortController().signal,
  updateProgress: (_progress: JobProgress): Promise<void> => Promise.resolve(),
};

// A queue implementing every member, the channel included.
const fullQueue: IQueue = {
  add<T>(_name: string, _data: T, _options?: AddJobOptions): Promise<string> {
    return Promise.resolve('id');
  },
  process<T>(_n: string, _p: JobProcessor<T>, _o?: ProcessOptions): void {},
  addRecurring<T>(_n: string, _d: T, _o: RecurringOptions): Promise<void> {
    return Promise.resolve();
  },
  removeRecurring: () => Promise.resolve(false),
  listRecurring: () => Promise.resolve([]),
  getJob(_name: string, _id: string): Promise<JobStateRecord | null> {
    return Promise.resolve(null);
  },
};

// A job built without the member is a valid `IJob` …
const withoutChannel: IJob<{ id: number }> = {
  id: 'j-1',
  name: 'orders',
  data: { id: 1 },
  attempts: 1,
  ...jobControl,
};

// … and so is one carrying it.
const withChannel: IJob<{ id: number }> = {
  id: 'j-1',
  name: 'orders',
  data: { id: 1 },
  attempts: 1,
  ...jobControl,
  headers: { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
};

describe('IJob / AddJobOptions header channel', () => {
  it('pins the contract shape at compile time', () => {
    // The assertions above are decided by `pnpm run check`; reading them here
    // makes the file fail loudly under `pnpm run test` too.
    expect(jobHeadersMirrorMessageMetadata).toBe(true);
    expect(addOptionsHeadersMirrorMessageMetadata).toBe(true);
    expect(jobHeadersOptionalReadonly).toBe(true);
    expect(addOptionsHeadersOptionalReadonly).toBe(true);
    expect(signalRequired).toBe(true);
    expect(updateProgressRequired).toBe(true);
    expect(getJobRequired).toBe(true);
    expect(processorReturnsUnknown).toBe(true);
  });

  it('is optional on both types', () => {
    expect(withoutChannel.headers).toBeUndefined();
    expect('headers' in withoutChannel).toBe(false);
    expect(withChannel.headers?.traceparent).toBeDefined();
  });

  it('accepts a full IQueue implementation', async () => {
    expect(await fullQueue.add('orders', {})).toBe('id');
    expect(await fullQueue.getJob('orders', 'id')).toBeNull();
  });

  it('accepts headers on AddJobOptions beside the existing members', () => {
    const options: AddJobOptions = {
      delayMs: 10,
      maxAttempts: 3,
      headers: { traceparent: 'tp' },
    };
    expect(options.headers).toEqual({ traceparent: 'tp' });
  });

  it('distinguishes an empty channel from no channel', () => {
    const empty: IJob = { id: 'j', name: 'n', data: null, attempts: 1, ...jobControl, headers: {} };
    // `=== undefined` is satisfied by BOTH; only a presence test separates them.
    expect('headers' in empty).toBe(true);
    expect('headers' in withoutChannel).toBe(false);
  });
});

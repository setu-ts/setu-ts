import { once, EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { finished } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { QueueShutdownError } from '@setu-ts/common';
import { AttemptTimeout } from '../../src/processors/job-timeout.ts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runJob } from '../../src/processors/job-processor.ts';
import type { IJob, JobProgress } from '@setu-ts/common';
import type { StoredJob } from '../../src/interfaces/index.ts';
import type { IRuntimeServices } from '@setu-ts/common';

/**
 * Fake runtime for testing.
 */
class FakeRuntime implements IRuntimeServices {
  #now: number = Date.now();

  platform(): 'deno' | 'node' | 'bun' | 'cloudflare-workers' {
    return 'deno';
  }

  version(): string {
    return '1.0.0';
  }

  hostname(): string {
    return 'localhost';
  }

  now(): number {
    return this.#now;
  }

  uuid(): string {
    return 'test-uuid';
  }

  randomBytes(_length: number): Uint8Array {
    return new Uint8Array(0);
  }

  get subtle(): SubtleCrypto {
    throw new Error('Not implemented');
  }

  hrtime(): number {
    return this.#now;
  }

  setInterval(_fn: () => void, _ms: number): number {
    return 1;
  }

  clearInterval(_handle: number): void {}

  setTimeout(_fn: () => void, _ms: number): number {
    return 1;
  }

  clearTimeout(_handle: number): void {}

  get env(): Readonly<Record<string, string | undefined>> {
    return {};
  }

  exit(_code?: number): never {
    throw new Error('Exit called');
  }
}

describe('runJob', () => {
  let runtime: FakeRuntime;
  let adapter: {
    ack: (name: string, id: string) => Promise<void>;
    requeue: (name: string, id: string, availableAtMs: number, attempts: number) => Promise<void>;
    deadLetter: (name: string, id: string, nowMs: number) => Promise<void>;
    ackCalled: boolean;
    requeueCalls: Array<{ name: string; id: string; availableAtMs: number; attempts: number }>;
    deadLetterCalled: boolean;
  };

  beforeEach(() => {
    runtime = new FakeRuntime();
    adapter = {
      ackCalled: false,
      requeueCalls: [],
      deadLetterCalled: false,
      ack: (_name: string, _id: string) => {
        adapter.ackCalled = true;
        return Promise.resolve();
      },
      requeue: (name: string, id: string, availableAtMs: number, attempts: number) => {
        adapter.requeueCalls.push({ name, id, availableAtMs, attempts });
        return Promise.resolve();
      },
      deadLetter: (_name: string, _id: string, _nowMs: number) => {
        adapter.deadLetterCalled = true;
        return Promise.resolve();
      },
    };
  });

  describe('on success', () => {
    it('calls ack', async () => {
      const job: StoredJob = {
        id: '1',
        name: 'test',
        data: {},
        attempts: 1,
        maxAttempts: 3,
        availableAtMs: Date.now(),
      };

      await runJob(runtime, adapter, job, async (_job) => {
        // Success
      });

      expect(adapter.ackCalled).toBe(true);
      expect(adapter.requeueCalls.length).toBe(0);
      expect(adapter.deadLetterCalled).toBe(false);
    });
  });

  describe('on failure', () => {
    it('calls requeue when attempts < maxAttempts', async () => {
      const job: StoredJob = {
        id: '1',
        name: 'test',
        data: {},
        attempts: 1,
        maxAttempts: 3,
        availableAtMs: Date.now(),
      };

      await runJob(runtime, adapter, job, () => {
        throw new Error('Test error');
      });

      expect(adapter.ackCalled).toBe(false);
      expect(adapter.requeueCalls.length).toBe(1);
      expect(adapter.requeueCalls[0].attempts).toBe(2); // attempts + 1
      expect(adapter.deadLetterCalled).toBe(false);
    });

    it('calls deadLetter when attempts === maxAttempts', async () => {
      const job: StoredJob = {
        id: '1',
        name: 'test',
        data: {},
        attempts: 3,
        maxAttempts: 3,
        availableAtMs: Date.now(),
      };

      await runJob(runtime, adapter, job, () => {
        throw new Error('Test error');
      });

      expect(adapter.ackCalled).toBe(false);
      expect(adapter.requeueCalls.length).toBe(0);
      expect(adapter.deadLetterCalled).toBe(true);
    });
  });

  describe('IJob shape', () => {
    it('passes IJob with id, name, data, attempts to processor', async () => {
      const job: StoredJob = {
        id: '1',
        name: 'test',
        data: { foo: 'bar' },
        attempts: 1,
        maxAttempts: 3,
        availableAtMs: Date.now(),
      };

      const received: IJob[] = [];
      await runJob(runtime, adapter, job, (j) => {
        received.push(j);
      });

      // No timeout and no progress sink were threaded: the job is the INERT
      // shape (plan M149 F1) — an already-aborted signal and a progress call
      // that resolves without writing or notifying.
      const receivedJob = received[0]!;
      expect(receivedJob.id).toBe('1');
      expect(receivedJob.name).toBe('test');
      expect(receivedJob.data).toEqual({ foo: 'bar' });
      expect(receivedJob.attempts).toBe(1);
      expect(receivedJob.signal.aborted).toBe(true);
      await expect(receivedJob.updateProgress(50)).resolves.toBeUndefined();
    });
  });

  // Retro review (Part 5): the processor's error was caught to drive
  // requeue/dead-letter and then DISCARDED, so a failing job was silent —
  // nothing logged the reason anywhere.
  describe('failure reporting', () => {
    it('reports the retry with the job context and the error', async () => {
      const reported: Array<{
        message: string;
        error: unknown;
        meta: Record<string, unknown> | undefined;
      }> = [];
      const job: StoredJob<{ x: number }> = {
        id: 'j1',
        name: 'send-email',
        data: { x: 1 },
        attempts: 1,
        maxAttempts: 3,
        availableAtMs: 0,
      };

      await runJob(
        runtime,
        adapter,
        job,
        () => {
          throw new Error('smtp refused');
        },
        (message, error, meta) => reported.push({ message, error, meta }),
      );

      expect(reported).toHaveLength(1);
      expect(reported[0].message).toContain('retrying');
      expect((reported[0].error as Error).message).toBe('smtp refused');
      expect(reported[0].meta).toEqual({
        job: 'j1',
        name: 'send-email',
        attempts: 1,
        maxAttempts: 3,
        retryInMs: 2000,
      });
    });

    it('reports the dead-letter at the final attempt', async () => {
      const reported: string[] = [];
      const job: StoredJob<{ x: number }> = {
        id: 'j2',
        name: 'send-email',
        data: { x: 1 },
        attempts: 3,
        maxAttempts: 3,
        availableAtMs: 0,
      };

      await runJob(
        runtime,
        adapter,
        job,
        () => {
          throw new Error('still failing');
        },
        (message) => reported.push(message),
      );

      expect(reported).toEqual(['queue job failed — dead-lettered']);
    });

    it('works without a report sink (the parameter is optional)', async () => {
      const job: StoredJob<{ x: number }> = {
        id: 'j3',
        name: 'send-email',
        data: { x: 1 },
        attempts: 1,
        maxAttempts: 3,
        availableAtMs: 0,
      };
      await runJob(runtime, adapter, job, () => {
        throw new Error('boom');
      });
      expect(adapter.requeueCalls).toHaveLength(1);
    });
  });
});

/**
 * M98f — the processor outcome and the settlement are separate signals. The
 * metric hook fires only AFTER a resolving settlement call; the
 * diagnostics hook fires only AFTER the adapter's promise settled, with
 * `failed` when it rejected — and the rejection is then rethrown unchanged.
 */
describe('runJob — outcome versus settlement (M98f)', () => {
  const runtime = new FakeRuntime();

  /** An adapter that logs call order and can be made to reject. */
  function settlingAdapter(log: string[], reject: string | null = null) {
    const settle = (kind: string) => () => {
      log.push(`${kind}:called`);
      return new Promise<void>((resolve, rejectPromise) => {
        queueMicrotask(() => {
          log.push(`${kind}:settled`);
          if (reject === kind) {
            rejectPromise(new Error(`${kind} refused`));
          } else {
            resolve();
          }
        });
      });
    };
    return { ack: settle('ack'), requeue: settle('requeue'), deadLetter: settle('deadLetter') };
  }

  function job(attempts: number): StoredJob {
    return {
      id: 'raw-id',
      name: 'n',
      data: { secret: 'payload-canary' },
      attempts,
      maxAttempts: 3,
      availableAtMs: 0,
      headers: { traceparent: 'header-canary' },
      claimToken: 'claim-canary',
    };
  }

  const matrix = [
    {
      label: 'completed → acknowledged',
      attempts: 1,
      fail: false,
      kind: 'ack',
      metric: 'completed',
      outcome: 'completed',
      settlement: 'acknowledged',
    },
    {
      label: 'retryable error → requeued',
      attempts: 1,
      fail: true,
      kind: 'requeue',
      metric: 'retried',
      outcome: 'retryable-error',
      settlement: 'requeued',
    },
    {
      label: 'terminal error → dead-lettered',
      attempts: 3,
      fail: true,
      kind: 'deadLetter',
      metric: 'dead_lettered',
      outcome: 'terminal-error',
      settlement: 'dead-lettered',
    },
  ] as const;

  for (const row of matrix) {
    it(`reports ${row.label} after the settlement settled, metric after`, async () => {
      const log: string[] = [];
      const observed: unknown[][] = [];
      await runJob(
        runtime,
        settlingAdapter(log),
        job(row.attempts),
        () => {
          if (row.fail) {
            throw new Error('processor canary');
          }
        },
        undefined,
        {
          onProcessorOutcome: (_name, outcome) => log.push(`metric:${outcome}`),
          onAttemptSettled: (...args) => {
            log.push('observer');
            observed.push(args);
          },
        },
      );
      expect(log).toEqual([
        `${row.kind}:called`,
        `${row.kind}:settled`,
        'observer',
        `metric:${row.metric}`,
      ]);
      expect(observed).toEqual([[row.outcome, row.settlement]]);
      // The observer signature carries no payload, header, claim or error.
      expect(JSON.stringify(observed)).not.toMatch(/canary|raw-id/);
    });

    it(`reports a rejected ${row.kind} as failed and rethrows it unchanged`, async () => {
      const log: string[] = [];
      const observed: unknown[][] = [];
      const run = runJob(
        runtime,
        settlingAdapter(log, row.kind),
        job(row.attempts),
        () => {
          if (row.fail) {
            throw new Error('processor canary');
          }
        },
        undefined,
        {
          onAttemptSettled: (...args) => observed.push(args),
          onProcessorOutcome: () => log.push('metric'),
        },
      );
      await expect(run).rejects.toThrow(`${row.kind} refused`);
      expect(observed).toEqual([[row.outcome, 'failed']]);
      expect(log).not.toContain('metric');
    });
  }

  it('makes identical adapter calls with the observer absent, present or throwing', async () => {
    const runs = async (hooks?: Parameters<typeof runJob>[5]) => {
      const log: string[] = [];
      await runJob(
        runtime,
        settlingAdapter(log),
        job(1),
        () => {
          throw new Error('x');
        },
        () => {},
        hooks,
      );
      return log;
    };
    const absent = await runs();
    const present = await runs({ onAttemptSettled: () => {} });
    const throwing = await runs({
      onAttemptSettled: () => {
        throw new Error('observer canary');
      },
    });
    expect(present).toEqual(absent);
    expect(throwing).toEqual(absent);
  });

  it('reports a throwing observer through the sink and still settles', async () => {
    const reported: string[] = [];
    const log: string[] = [];
    await runJob(
      runtime,
      settlingAdapter(log),
      job(1),
      () => {},
      (message) => {
        reported.push(message);
      },
      {
        onAttemptSettled: () => {
          throw new Error('observer canary');
        },
      },
    );
    expect(log).toEqual(['ack:called', 'ack:settled']);
    expect(reported).toEqual(['queue diagnostics observer threw']);
  });
});

import { withIngressBehaviors } from '../../src/processors/job-processor.ts';

/** An IJob literal with the members 0.14.0 made required. */
function makeIJob(): IJob {
  return {
    id: 'j',
    name: 'build',
    data: {},
    attempts: 1,
    signal: new AbortController().signal,
    updateProgress: (_progress: JobProgress) => Promise.resolve(),
  };
}

it('holds dispatch until the behavior gate resolves and retains a rejected gate', async () => {
  const processor = vi.fn();
  const ready = Promise.withResolvers<void>();
  const wrapped = withIngressBehaviors(processor, [], ready.promise);
  const job = makeIJob();
  const pending = wrapped(job);
  expect(processor).not.toHaveBeenCalled();
  ready.resolve();
  await pending;
  expect(processor).toHaveBeenCalledTimes(1);
  await wrapped(job);
  expect(processor).toHaveBeenCalledTimes(2);
  const failed = Promise.withResolvers<void>();
  const blocked = withIngressBehaviors(processor, [], failed.promise);
  const rejected = expect(blocked(job)).rejects.toThrow('startup refused');
  failed.reject(new Error('startup refused'));
  await rejected;
  await expect(blocked(job)).rejects.toThrow('startup refused');
  expect(processor).toHaveBeenCalledTimes(2);
});

it('reports an intentional discard only after the final settlement resolves', async () => {
  const pending = Promise.withResolvers<'discarded'>();
  const deadLetter = vi.fn(() => pending.promise);
  const observed = vi.fn();
  const onFailed = vi.fn();
  const completion = runJob(
    new FakeRuntime(),
    { ack: () => Promise.resolve(), requeue: () => Promise.resolve(), deadLetter },
    { id: '1', name: 'drop', data: {}, attempts: 1, maxAttempts: 1, availableAtMs: 0 },
    () => {
      throw new Error('failed');
    },
    undefined,
    { onFailed, onAttemptSettled: observed },
  );
  for (let n = 0; n < 10; n++) await Promise.resolve();
  expect(onFailed).toHaveBeenCalledOnce();
  expect(deadLetter).toHaveBeenCalledOnce();
  expect(observed).not.toHaveBeenCalled();
  pending.resolve('discarded');
  await completion;
  expect(observed).toHaveBeenCalledExactlyOnceWith('terminal-error', 'discarded');
});

/**
 * A rejection counts as stopped by the drain only when BOTH hold: this
 * attempt's own signal was aborted by the drain — not by its time limit —
 * and the rejection is the answer to that abort. Everything else is a normal
 * failure.
 */

/** The job every recognition row runs. */
const stoppedJob: StoredJob = {
  id: '1',
  name: 'test',
  data: {},
  attempts: 1,
  maxAttempts: 3,
  availableAtMs: 0,
};

/** An adapter that records every settle call with all its arguments. */
function recordingAdapter() {
  return {
    ack: vi.fn(async (..._args: unknown[]) => {}),
    requeue: vi.fn(async (..._args: unknown[]) => {}),
    deadLetter: vi.fn(async (..._args: unknown[]) => {}),
  };
}

/** Wraps a chain of `depth` errors around the given reason. */
function wrapped(depth: number, reason: unknown): unknown {
  let error: Error = reason as Error;
  for (let link = 0; link < depth; link++) error = new Error('outer', { cause: error });
  return error;
}

describe('runJob stopped by the drain', () => {
  const each = async (
    run: (live: IJob, timeout: AttemptTimeout) => unknown,
  ): Promise<{
    adapter: ReturnType<typeof recordingAdapter>;
    onFailed: ReturnType<typeof vi.fn>;
  }> => {
    const runtime = new FakeRuntime();
    const adapter = recordingAdapter();
    const onFailed = vi.fn();
    const timeout = new AttemptTimeout({
      runtime,
      timeoutMs: undefined,
      jobId: stoppedJob.id,
      jobName: stoppedJob.name,
      warn: () => {},
    });
    const hooks = { timeout, updateProgress: async (): Promise<void> => {}, onFailed };
    await runJob(
      runtime,
      adapter as never,
      stoppedJob,
      (live) => run(live, timeout),
      undefined,
      hooks as never,
    );
    return { adapter, onFailed };
  };

  const expectGivenBack = ({
    adapter,
    onFailed,
  }: {
    adapter: ReturnType<typeof recordingAdapter>;
    onFailed: ReturnType<typeof vi.fn>;
  }): void => {
    expect(adapter.requeue).toHaveBeenCalledTimes(1);
    // The attempt is not spent, and the job waits none.
    expect(adapter.requeue.mock.calls[0]).toEqual(['test', '1', expect.any(Number), 1, '1', 0]);
    expect(adapter.ack).not.toHaveBeenCalled();
    expect(adapter.deadLetter).not.toHaveBeenCalled();
    expect(onFailed).not.toHaveBeenCalled();
  };

  it('gives the job back for the reason of the signal itself', async () => {
    const result = await each((live, timeout) => {
      timeout.abortForShutdown();
      throw live.signal.reason;
    });
    expectGivenBack(result);
  });

  it.each(['timers', 'events', 'streams'])(
    'gives the job back for the abort error of node %s, given the signal',
    async (kind) => {
      const result = await each(async (live, timeout) => {
        timeout.abortForShutdown();
        if (kind === 'timers') await sleep(60_000, undefined, { signal: live.signal });
        else if (kind === 'events')
          await once(new EventEmitter(), 'never', { signal: live.signal });
        else await finished(new PassThrough(), { signal: live.signal });
      });
      expectGivenBack(result);
    },
  );

  it('gives the job back for the reason wrapped in one error and in eight', async () => {
    for (const depth of [1, 8]) {
      const result = await each((_live, timeout) => {
        timeout.abortForShutdown();
        throw wrapped(depth, timeout.signal.reason);
      });
      expectGivenBack(result);
    }
  });

  it('gives the job back for an own AbortError thrown after the drain aborted the signal', async () => {
    const result = await each(async (live, timeout) => {
      timeout.abortForShutdown();
      await new Promise<void>((done) => {
        if (live.signal.aborted) done();
        else live.signal.addEventListener('abort', () => done());
      });
      throw new DOMException('stopped by my own abort error', 'AbortError');
    });
    expectGivenBack(result);
  });

  it('spends the attempt for the reason wrapped in nine errors', async () => {
    const { adapter, onFailed } = await each((_live, timeout) => {
      timeout.abortForShutdown();
      throw wrapped(9, timeout.signal.reason);
    });
    expect(adapter.requeue).toHaveBeenCalledTimes(1);
    // A normal failure: the next attempt number, and the default backoff.
    expect(adapter.requeue.mock.calls[0]![3]).toBe(2);
    expect(adapter.requeue.mock.calls[0]![5]).toBe(2000);
    expect(adapter.ack).not.toHaveBeenCalled();
    expect(onFailed).not.toHaveBeenCalled();
  });

  it('spends the attempt for an unrelated error after the drain aborted the signal', async () => {
    const { adapter } = await each((_live, timeout) => {
      timeout.abortForShutdown();
      throw new Error('disk full');
    });
    expect(adapter.requeue).toHaveBeenCalledTimes(1);
    expect(adapter.requeue.mock.calls[0]![3]).toBe(2);
  });

  it('spends the attempt for an unrelated error while nothing has aborted the signal', async () => {
    const { adapter } = await each(() => {
      throw new Error('disk full');
    });
    expect(adapter.requeue).toHaveBeenCalledTimes(1);
    expect(adapter.requeue.mock.calls[0]![3]).toBe(2);
  });

  it('spends the attempt for an own AbortError while nothing stops the attempt', async () => {
    const { adapter } = await each(() => {
      throw new DOMException('my own abort', 'AbortError');
    });
    expect(adapter.requeue).toHaveBeenCalledTimes(1);
    expect(adapter.requeue.mock.calls[0]![3]).toBe(2);
  });

  it.each([
    {
      label: 'a cause chain that loops',
      make: (_live: IJob, timeout: AttemptTimeout): unknown => {
        timeout.abortForShutdown();
        const loop = new Error('loop');
        loop.cause = loop;
        return loop;
      },
    },
    {
      label: 'a value that throws when it is read',
      make: (_live: IJob, timeout: AttemptTimeout): unknown => {
        timeout.abortForShutdown();
        const revoked = Proxy.revocable({}, {});
        revoked.revoke();
        return revoked.proxy;
      },
    },
  ])('spends the attempt for $label, without hanging', async ({ make }) => {
    const { adapter } = await each((live, timeout) => {
      throw make(live, timeout);
    });
    expect(adapter.requeue).toHaveBeenCalledTimes(1);
    expect(adapter.requeue.mock.calls[0]![3]).toBe(2);
  });

  it('records a success when the handler catches the abort and returns', async () => {
    const { adapter, onFailed } = await each(async (live, timeout) => {
      timeout.abortForShutdown();
      await new Promise<void>((done) => {
        if (live.signal.aborted) done();
        else live.signal.addEventListener('abort', () => done());
      });
      // The abort was caught: the handler ends normally.
      return 'settled anyway';
    });
    expect(adapter.ack).toHaveBeenCalledTimes(1);
    expect(adapter.requeue).not.toHaveBeenCalled();
    expect(onFailed).not.toHaveBeenCalled();
  });

  it('spends the attempt for a shutdown error thrown while nothing stops the attempt', async () => {
    const { adapter, onFailed } = await each(() => {
      throw new QueueShutdownError();
    });
    expect(adapter.requeue).toHaveBeenCalledTimes(1);
    expect(adapter.requeue.mock.calls[0]![3]).toBe(2);
    expect(adapter.deadLetter).not.toHaveBeenCalled();
    expect(onFailed).not.toHaveBeenCalled();
  });
});

/**
 * Plan M149 D1 — the per-attempt timeout on the Cloudflare queue: the signal
 * aborts with a `JobTimeoutError` at the deadline, the attempt settles through
 * the normal retry/dead-letter path at once, the delivery's slot is HELD until
 * the abandoned processor settles, the attempt is inert, and the
 * still-running warning fires once per attempt.
 */
import { describe, expect, it, vi } from 'vitest';
import type { IJob } from '@setu-ts/common';
import { JobTimeoutError } from '@setu-ts/common';

import { CloudflareUnsupportedError } from '../../src/errors.ts';
import { WorkersQueue } from '../../src/queues/workers-queue.ts';
import type { QueueTimers } from '../../src/queues/workers-queue.ts';
import {
  FakeQueueBatch,
  FakeQueueMessage,
  FakeQueueProducer,
  RecordingLogger,
  SequentialIds,
} from '../fakes.ts';

/** Manual timers, the way a test drives a deadline. */
function manualTimers(): QueueTimers & { fire(): void; armed: number[] } {
  const armed: number[] = [];
  const pending: Array<{ fn: () => void }> = [];
  return {
    armed,
    pending,
    setTimeout(fn: () => void, ms: number) {
      armed.push(ms);
      pending.push({ fn });
      return (pending.length - 1) as never;
    },
    clearTimeout(handle: never) {
      delete pending[handle as unknown as number];
    },
    fire() {
      for (const { fn } of pending.splice(0)) fn();
    },
  } as QueueTimers & { fire(): void; armed: number[] };
}

function build(logger: RecordingLogger, timers?: QueueTimers): WorkersQueue {
  return new WorkersQueue(new FakeQueueProducer(), new SequentialIds(), {
    logger: () => logger,
    deadLetter: new FakeQueueProducer(),
    ...(timers === undefined ? {} : { timers }),
  });
}

/** Waits until `done()` is true, bounded, for the dispatch cadence. */
async function until(done: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(done(), 'condition not reached within the bound').toBe(true);
}

function delivered(attempts = 1, timeoutMs?: number): FakeQueueMessage {
  return new FakeQueueMessage(
    'cf-id-1',
    {
      v: 1,
      name: 'resize',
      id: 'id-1',
      data: {},
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    },
    attempts,
  );
}

describe('the WorkersQueue timeout (plan M149 D1)', () => {
  it('aborts the signal with a JobTimeoutError at the deadline, retries the attempt, and HOLDS the slot until the processor settles', async () => {
    const logger = new RecordingLogger();
    const timers = manualTimers();
    const queue = build(logger, timers);
    const signals: AbortSignal[] = [];
    let release: (() => void) | undefined;
    let runningNow = 0;
    let maxConcurrent = 0;
    queue.process(
      'resize',
      (job: IJob) => {
        signals.push(job.signal);
        runningNow++;
        maxConcurrent = Math.max(maxConcurrent, runningNow);
        return new Promise<void>((resolve) => {
          release = () => {
            runningNow--;
            resolve();
          };
        });
      },
      { timeoutMs: 500 },
    );

    const batch = new FakeQueueBatch('q', [delivered()]);
    // M3: the dispatch does NOT resolve while the abandoned processor runs —
    // the slot is held. Drive the deadline, observe, then release.
    const running = queue.dispatch(batch);
    await Promise.resolve();
    await Promise.resolve();
    expect(signals[0]!.aborted).toBe(false);
    timers.fire();
    await until(() => signals[0]!.aborted);

    expect(signals[0]!.reason).toBeInstanceOf(JobTimeoutError);
    // The attempt went through the normal failure path: retried.
    await until(() => batch.messages[0]!.disposition === 'retried');
    // M3: the slot is still held while the abandoned processor runs.
    await until(() => runningNow === 1);
    expect(runningNow).toBe(1);
    expect(maxConcurrent).toBe(1);

    release?.();
    await running;
    await Promise.resolve();
    expect(runningNow).toBe(0);
  });

  it('a job-level envelope timeoutMs wins over the processor default', async () => {
    const logger = new RecordingLogger();
    const timers = manualTimers();
    const queue = build(logger, timers);
    const seen: number[] = [];
    let release: (() => void) | undefined;
    queue.process(
      'resize',
      (job: IJob) => {
        void job;
        seen.push(timers.armed[0]!);
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      { timeoutMs: 5_000 },
    );

    const batch = new FakeQueueBatch('q', [delivered(1, 250)]);
    const running = queue.dispatch(batch);
    await Promise.resolve();
    await Promise.resolve();
    expect(timers.armed[0]).toBe(250);
    timers.fire();
    await until(() => batch.messages[0]!.disposition === 'retried');
    release?.();
    await running;
  });

  it('makes the timed-out attempt INERT: updateProgress neither notifies nor throws (F1)', async () => {
    const logger = new RecordingLogger();
    const timers = manualTimers();
    const queue = build(logger, timers);
    const onProgress = vi.fn();
    const seen: IJob[] = [];
    let release: (() => void) | undefined;
    queue.process(
      'resize',
      async (job) => {
        seen.push(job);
        await job.updateProgress(10);
        onProgress.mockClear();
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      { timeoutMs: 500, onProgress },
    );

    const running = queue.dispatch(new FakeQueueBatch('q', [delivered()]));
    await until(() => seen.length >= 1);
    timers.fire();
    await until(() => seen[0]!.signal.aborted);

    const job = seen[0]!;
    onProgress.mockClear();
    await expect(job.updateProgress(90)).resolves.toBeUndefined();
    expect(onProgress).not.toHaveBeenCalled();
    release?.();
    await running;
  });

  it('a late resolve settles nothing, and one warn per attempt names the still-running processor', async () => {
    const logger = new RecordingLogger();
    const timers = manualTimers();
    const queue = build(logger, timers);
    const onCompleted = vi.fn();
    let release: (() => void) | undefined;
    queue.process(
      'resize',
      () => {
        return new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        });
      },
      { timeoutMs: 500, onCompleted },
    );

    const batch = new FakeQueueBatch('q', [delivered()]);
    const running = queue.dispatch(batch);
    // The deadline fires, then the LATE warning is armed one further 500 ms.
    timers.fire();
    await until(() => batch.messages[0]!.disposition === 'retried');
    expect(onCompleted).not.toHaveBeenCalled();
    expect(logger.records.filter((r) => r.message.includes('still running'))).toHaveLength(0);

    // The late warning fires while the processor still runs — exactly once.
    timers.fire();
    timers.fire();
    const warned = logger.records.filter((r) => r.message.includes('still running'));
    expect(warned).toHaveLength(1);

    // The processor resolves late: no handler runs, nothing settles.
    release?.();
    await running;
    expect(onCompleted).not.toHaveBeenCalled();
  });

  it('refuses a timeoutMs without timers at add AND process, and validates the bound', async () => {
    const logger = new RecordingLogger();
    const queue = build(logger);
    expect(() => queue.process('resize', () => Promise.resolve(), { timeoutMs: 500 })).toThrow(
      /timers/,
    );
    const timers = manualTimers();
    const timed = build(logger, timers);
    expect(() => timed.process('resize', () => Promise.resolve(), { timeoutMs: 0 })).toThrow(
      RangeError,
    );
    expect(() => timed.process('resize', () => Promise.resolve(), { timeoutMs: 1.5 })).toThrow(
      RangeError,
    );
    await expect(timed.add('resize', {}, { timeoutMs: 0 })).rejects.toThrow(RangeError);
    // M2: add() refuses timeoutMs on a queue built without timers, exactly as
    // the option's JSDoc promises — a producer cannot send a limit the
    // consumer cannot arm.
    await expect(queue.add('resize', {}, { timeoutMs: 500 })).rejects.toThrow(
      CloudflareUnsupportedError,
    );
    await expect(queue.add('resize', {}, { timeoutMs: 500 })).rejects.toThrow(/timers/);
  });

  it('carries AddJobOptions.timeoutMs through the envelope', async () => {
    const logger = new RecordingLogger();
    const producer = new FakeQueueProducer();
    const carrying = new WorkersQueue(producer, new SequentialIds(), {
      logger: () => logger,
      deadLetter: new FakeQueueProducer(),
      timers: manualTimers(),
    });
    await carrying.add('resize', {}, { timeoutMs: 1_000 });
    const body = producer.sends.at(0)?.body as { timeoutMs?: number };
    expect(body.timeoutMs).toBe(1_000);
  });
});

describe('the still-running warning is per attempt, with no per-isolate set', () => {
  it('two attempts of the same job each warn (no unbounded per-id set)', async () => {
    const logger = new RecordingLogger();
    const timers = manualTimers();
    const queue = build(logger, timers);
    let attempts = 0;
    let release: (() => void) | undefined;
    queue.process(
      'resize',
      () => {
        attempts++;
        return new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        });
      },
      { timeoutMs: 500 },
    );

    // Attempt 1: deadline + late warning fire; the processor settles late, so
    // the platform redelivers the message.
    const batch = new FakeQueueBatch('q', [delivered(1)]);
    const first = queue.dispatch(batch);
    // The bounded runner starts the processor on its first ticks; the
    // deadline is armed by then.
    await Promise.resolve();
    await Promise.resolve();
    timers.fire();
    await until(() => batch.messages[0]!.disposition === 'retried');
    timers.fire();
    await until(
      () => logger.records.filter((r) => r.message.includes('still running')).length === 1,
    );
    release?.();
    await first;

    // Attempt 2 (the retry): it warns AGAIN — nothing deduped it by id.
    const secondBatch = new FakeQueueBatch('q', [delivered(2)]);
    const second = queue.dispatch(secondBatch);
    await Promise.resolve();
    await Promise.resolve();
    timers.fire();
    await until(() => secondBatch.messages[0]!.disposition === 'retried');
    timers.fire();
    await until(
      () => logger.records.filter((r) => r.message.includes('still running')).length === 2,
    );
    release?.();
    await second;
    expect(attempts).toBe(2);
  });
});

/**
 * The wait a job or a retry waits reaches the store as whole milliseconds:
 * the service passes `waitMs` on every `enqueue` and `requeue`, one helper
 * rounds `delayMs` and every `retryDelayMs` result up, and the Memory store
 * goes by the wait when one is given and by `availableAtMs` when it is not.
 */
import { describe, expect, it, vi } from 'vitest';
import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import type { StoredJob } from '../../src/interfaces/index.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

const T0 = 1000;

interface Harness {
  runtime: FakeRuntimeServices;
  adapter: MemoryQueue;
  enqueue: ReturnType<typeof vi.spyOn>;
  requeue: ReturnType<typeof vi.spyOn>;
  service: QueueService;
}

/** A service over a Memory queue whose `enqueue` and `requeue` calls are recorded. */
async function harness(options?: {
  retryDelayMs?: number | ((attempts: number) => number);
  drainTimeoutMs?: number;
}): Promise<Harness> {
  const runtime = new FakeRuntimeServices(T0);
  const adapter = new MemoryQueue();
  const enqueue = vi.spyOn(adapter, 'enqueue');
  const requeue = vi.spyOn(adapter, 'requeue');
  const service = new QueueService(adapter, runtime, {
    pollIntervalMs: 100,
    ...(options?.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }),
    ...(options?.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: options.drainTimeoutMs }),
  });
  await service.connect();
  return { runtime, adapter, enqueue, requeue, service };
}

/** Lets the dispatched work settle without moving the fake clock. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

describe('the wait the service passes to the store (waitMs)', () => {
  it('passes 0 for a job added without a delay, and the delay for one with it', async () => {
    const { enqueue, service } = await harness();
    await service.add('build', {});
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'build' }), 0);
    expect(enqueue.mock.calls[0]?.[0]?.availableAtMs).toBe(T0);

    await service.add('build', { n: 2 }, { delayMs: 500 });
    const call = enqueue.mock.calls[1] as unknown as [StoredJob, number];
    expect(call[1]).toBe(500);
    expect(call[0].availableAtMs).toBe(T0 + 500);
    await service.disconnect();
  });

  it('passes the retry wait on the requeue after a failure', async () => {
    const { runtime, requeue, service } = await harness({ retryDelayMs: 250 });
    service.process('build', () => {
      throw new Error('job');
    });
    await service.add('build', {});
    await runtime.advanceMs(100);
    await settle();
    expect(requeue).toHaveBeenCalledTimes(1);
    const call = requeue.mock.calls[0] as unknown as [
      string,
      string,
      number,
      number,
      string,
      number,
    ];
    expect(call[5]).toBe(250);
    expect(call[2]).toBe(runtime.now() + 250);
    expect(Number.isInteger(call[5])).toBe(true);
    await service.disconnect();
  });

  it('passes 0 when a job is given back at stop', async () => {
    const { runtime, requeue, service } = await harness({ drainTimeoutMs: 0 });
    // A processor that stops when its signal aborts: the drain's shutdown
    // rejection gives the job back instead of spending an attempt.
    service.process(
      'build',
      (job) =>
        new Promise((_resolve, reject) => {
          if (job.signal.aborted) reject(job.signal.reason);
          else job.signal.addEventListener('abort', () => reject(job.signal.reason));
        }),
    );
    await service.add('build', {});
    await runtime.advanceMs(100);
    await service.disconnect();
    await settle();
    expect(requeue).toHaveBeenCalledTimes(1);
    const call = requeue.mock.calls[0] as unknown as [
      string,
      string,
      number,
      number,
      string,
      number,
    ];
    expect(call[5]).toBe(0);
  });

  it('makes a recurring delivery immediately available', async () => {
    const { runtime, adapter, service } = await harness();
    await service.addRecurring('beat', {}, { cron: '* * * * *' });
    // The next minute boundary after T0, when the cron entry first fires.
    await runtime.advanceMs(60_100);
    await expect(adapter.reserve('beat', 2, 60_000)).resolves.toMatchObject([
      { name: 'beat', availableAtMs: 60_000 },
    ]);
    await service.disconnect();
  });
});

describe('whole milliseconds (roundWaitMs)', () => {
  it.each([
    { label: '0.4', delayMs: 0.4, wait: 1 },
    { label: '599.93', delayMs: 599.93, wait: 600 },
    { label: '1500.5', delayMs: 1500.5, wait: 1501 },
  ])('rounds delayMs $label up to $wait ms', async ({ delayMs, wait }) => {
    const { enqueue, service } = await harness();
    await service.add('build', {}, { delayMs });
    const [job, waitMs] = enqueue.mock.calls[0] as unknown as [StoredJob, number];
    expect(waitMs).toBe(wait);
    expect(job.availableAtMs).toBe(T0 + wait);
    await service.disconnect();
  });

  it.each([
    { label: 'the number 599.93', retryDelayMs: 599.93, wait: 600 },
    {
      label: 'a function returning 1500.5',
      retryDelayMs: () => 1500.5,
      wait: 1501,
    },
    { label: 'a function returning 0.4', retryDelayMs: () => 0.4, wait: 1 },
  ])('rounds a retryDelayMs $label up to $wait ms', async ({ retryDelayMs, wait }) => {
    const { runtime, requeue, service } = await harness({ retryDelayMs });
    service.process('build', () => {
      throw new Error('job');
    });
    await service.add('build', {});
    await runtime.advanceMs(100);
    await settle();
    const call = requeue.mock.calls[0] as unknown as [
      string,
      string,
      number,
      number,
      string,
      number,
    ];
    expect(call[5]).toBe(wait);
    expect(call[2]).toBe(runtime.now() + wait);
    await service.disconnect();
  });

  it('never hands a fraction of a jitter function to the store', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.1234);
    try {
      const { runtime, requeue, service } = await harness({
        retryDelayMs: () => Math.random() * 1000,
      });
      service.process('build', () => {
        throw new Error('job');
      });
      await service.add('build', {});
      await runtime.advanceMs(100);
      await settle();
      const call = requeue.mock.calls[0] as unknown as [
        string,
        string,
        number,
        number,
        string,
        number,
      ];
      expect(call[5]).toBe(124);
      expect(call[2]).toBe(runtime.now() + 124);
      await service.disconnect();
    } finally {
      random.mockRestore();
    }
  });
});

describe('what delayMs and retryDelayMs refuse and limit stays the same', () => {
  it.each([NaN, Infinity, -Infinity])(
    'refuses a delayMs of %s and stores nothing',
    async (delayMs) => {
      const { enqueue, service } = await harness();
      await expect(service.add('build', {}, { delayMs })).rejects.toThrow(RangeError);
      expect(enqueue).not.toHaveBeenCalled();
      await service.disconnect();
    },
  );

  it('keeps a negative delay legal, due at once, with a wait of 0', async () => {
    const { enqueue, service } = await harness();
    await service.add('build', {}, { delayMs: -5.9 });
    const [job, waitMs] = enqueue.mock.calls[0] as unknown as [StoredJob, number];
    expect(waitMs).toBe(0);
    expect(job.availableAtMs).toBe(T0);
    await service.disconnect();
  });

  it('clamps a retry delay just under the limit with a fraction to the limit, not past it', async () => {
    const { runtime, requeue, service } = await harness({
      retryDelayMs: 2_147_483_646.5,
    });
    service.process('build', () => {
      throw new Error('job');
    });
    await service.add('build', {});
    await runtime.advanceMs(100);
    await settle();
    const call = requeue.mock.calls[0] as unknown as [
      string,
      string,
      number,
      number,
      string,
      number,
    ];
    expect(call[5]).toBe(2_147_483_647);
    expect(call[2]).toBe(runtime.now() + 2_147_483_647);
    await service.disconnect();
  });

  it('clamps a retry delay a fraction over the limit back to the limit', async () => {
    const { runtime, requeue, service } = await harness({
      retryDelayMs: () => 2_147_483_647.5,
    });
    service.process('build', () => {
      throw new Error('job');
    });
    await service.add('build', {});
    await runtime.advanceMs(100);
    await settle();
    const call = requeue.mock.calls[0] as unknown as [
      string,
      string,
      number,
      number,
      string,
      number,
    ];
    expect(call[5]).toBe(2_147_483_647);
    await service.disconnect();
  });

  it('keeps a retry function returning a negative fraction at 0', async () => {
    const { runtime, requeue, service } = await harness({ retryDelayMs: () => -2.5 });
    service.process('build', () => {
      throw new Error('job');
    });
    await service.add('build', {});
    await runtime.advanceMs(100);
    await settle();
    const call = requeue.mock.calls[0] as unknown as [
      string,
      string,
      number,
      number,
      string,
      number,
    ];
    expect(call[5]).toBe(0);
    expect(call[2]).toBe(runtime.now());
    await service.disconnect();
  });
});

describe('the Memory store called directly', () => {
  it('goes by availableAtMs without a waitMs', async () => {
    const clock = { now: T0 };
    const queue = new MemoryQueue({ now: () => clock.now, results: false });
    await queue.connect();
    await queue.enqueue(job('carried', T0 + 5000));
    expect(await queue.reserve('work', 1, clock.now)).toEqual([]);
    clock.now = T0 + 5000;
    expect((await queue.reserve('work', 1, clock.now)).map((j) => j.id)).toEqual(['carried']);
    await queue.disconnect();
  });

  it('goes by waitMs from its own clock when one is given', async () => {
    const clock = { now: T0 };
    const queue = new MemoryQueue({ now: () => clock.now, results: false });
    await queue.connect();
    // The carried time is far later; the wait decides.
    await queue.enqueue(job('waited', T0 + 500_000), 100);
    clock.now = T0 + 99;
    expect(await queue.reserve('work', 1, clock.now)).toEqual([]);
    clock.now = T0 + 100;
    expect((await queue.reserve('work', 1, clock.now)).map((j) => j.id)).toEqual(['waited']);
    await queue.disconnect();
  });

  it('requeues by waitMs from its own clock when one is given', async () => {
    const clock = { now: T0 };
    const queue = new MemoryQueue({ now: () => clock.now, results: false });
    await queue.connect();
    await queue.enqueue(job('again', T0));
    const [reserved] = await queue.reserve('work', 1, clock.now);
    // The carried time is far later; the wait decides.
    await queue.requeue('work', reserved.id, T0 + 500_000, 2, reserved.claimToken, 50);
    clock.now = T0 + 49;
    expect(await queue.reserve('work', 1, clock.now)).toEqual([]);
    clock.now = T0 + 50;
    expect((await queue.reserve('work', 1, clock.now)).map((j) => j.id)).toEqual(['again']);
    await queue.disconnect();
  });

  it('goes by availableAtMs even with a wait when built without a clock', async () => {
    const queue = new MemoryQueue();
    await queue.connect();
    await queue.enqueue(job('carried', 8000), 5);
    expect(await queue.reserve('work', 1, 7999)).toEqual([]);
    expect((await queue.reserve('work', 1, 8000)).map((j) => j.id)).toEqual(['carried']);
    await queue.disconnect();
  });
});

/** A stored job for `name` due at `availableAtMs`. */
function job(id: string, availableAtMs: number): StoredJob {
  return { id, name: 'work', data: {}, attempts: 0, maxAttempts: 3, availableAtMs };
}

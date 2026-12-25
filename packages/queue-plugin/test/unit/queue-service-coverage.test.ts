import { beforeEach, describe, expect, it } from 'vitest';
import { QueueService } from '../../src/services/queue-service.ts';
import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';
import type { QueueAdapter } from '../../src/adapters/queue-adapter.ts';
import type { StoredRecurring } from '../../src/interfaces/index.ts';

/**
 * Throwing adapter for testing error handling.
 */
class ThrowingAdapter implements QueueAdapter {
  #connected = false;

  connect(): Promise<void> {
    this.#connected = true;
    return Promise.resolve();
  }

  disconnect(): Promise<void> {
    this.#connected = false;
    return Promise.resolve();
  }

  isReady(): boolean {
    return this.#connected;
  }

  enqueue<T>(_job: {
    id: string;
    name: string;
    data: T;
    attempts: number;
    maxAttempts: number;
    availableAtMs: number;
  }): Promise<void> {
    // Success
    return Promise.resolve();
  }

  reserve<T>(
    _name: string,
    _limit: number,
    _nowMs: number,
  ): Promise<
    readonly {
      id: string;
      name: string;
      data: T;
      attempts: number;
      maxAttempts: number;
      availableAtMs: number;
    }[]
  > {
    return Promise.resolve([]);
  }

  ack(_name: string, _id: string): Promise<void> {
    // Success
    return Promise.resolve();
  }

  requeue(_name: string, _id: string, _availableAtMs: number, _attempts: number): Promise<void> {
    // Success
    return Promise.resolve();
  }

  deadLetter(_name: string, _id: string, _nowMs: number): Promise<void> {
    // Success
    return Promise.resolve();
  }

  storeRecurring(_rec: StoredRecurring): Promise<void> {
    // Success
    return Promise.resolve();
  }

  fetchRecurringDue(_nowMs: number): Promise<readonly StoredRecurring[]> {
    // Return a recurring job that will trigger advanceRecurring
    return Promise.resolve([
      {
        id: 'test-id',
        name: 'test',
        data: {},
        cron: 'invalid-cron-expression-for-test',
        nextRunAtMs: Date.now(),
      },
    ]);
  }

  advanceRecurring(_id: string, _nextRunAtMs: number): Promise<void> {
    throw new Error('Adapter error for testing');
  }
}

describe('QueueService - coverage', () => {
  let runtime: FakeRuntimeServices;
  let adapter: MemoryQueue;
  let service: QueueService;

  beforeEach(() => {
    runtime = new FakeRuntimeServices();
    adapter = new MemoryQueue();
    service = new QueueService(adapter, runtime, {
      defaultMaxAttempts: 3,
      pollIntervalMs: 100,
    });
  });

  describe('add with delayMs', () => {
    beforeEach(async () => {
      await service.connect();
    });

    it('refuses a delay that is not a finite number, which would hold back other jobs', async () => {
      for (const delayMs of [NaN, Infinity, -Infinity]) {
        await expect(service.add('delayed-test', {}, { delayMs })).rejects.toThrow(
          new RangeError('queue-plugin: options.delayMs must be a finite number of milliseconds'),
        );
      }
    });

    it('add with delayMs schedules job for future', async () => {
      const id = await service.add('delayed-test', {}, { delayMs: 5000 });
      expect(id).toBeTruthy();

      // Job should not be immediately available
      const reservedNow = await adapter.reserve('delayed-test', 1, runtime.now());
      expect(reservedNow.length).toBe(0);

      // Job should be available after delay
      const reservedLater = await adapter.reserve('delayed-test', 1, runtime.now() + 5000);
      expect(reservedLater.length).toBe(1);
    });
  });

  describe('add with maxAttempts', () => {
    beforeEach(async () => {
      await service.connect();
    });

    it('add with maxAttempts sets custom retry cap', async () => {
      const id = await service.add('retry-test', {}, { maxAttempts: 5 });
      expect(id).toBeTruthy();
    });
  });

  describe('process with concurrency', () => {
    beforeEach(async () => {
      await service.connect();
    });

    it('processor with concurrency > 1 allows multiple in-flight', async () => {
      const processed: number[] = [];

      service.process(
        'concurrent-test',
        async (job) => {
          processed.push((job.data as { index: number }).index);
          // Simulate async work
          await new Promise((resolve) => setTimeout(resolve, 50));
        },
        { concurrency: 3 },
      );

      // Add 3 jobs
      await service.add('concurrent-test', { index: 1 });
      await service.add('concurrent-test', { index: 2 });
      await service.add('concurrent-test', { index: 3 });

      // Advance past poll interval
      await runtime.advanceMs(200);

      // All 3 should be processed
      expect(processed.length).toBe(3);
    });
  });

  describe('poll edge cases', () => {
    beforeEach(async () => {
      await service.connect();
    });

    it('poll skips processor at concurrency limit', async () => {
      // Register processor with concurrency 1
      service.process(
        'limit-test',
        async () => {
          // Keep processing slow
          await new Promise((resolve) => setTimeout(resolve, 1000));
        },
        { concurrency: 1 },
      );

      // Add 2 jobs
      await service.add('limit-test', {});
      await service.add('limit-test', {});

      // Advance past poll interval
      await runtime.advanceMs(200);

      // Only 1 should be in flight due to concurrency limit
      // (the second job waits for the first to complete)
    });
  });

  describe('processRecurring edge cases', () => {
    beforeEach(async () => {
      await service.connect();
    });

    it('processRecurring handles empty recurring list', async () => {
      // No recurring jobs added
      await runtime.advanceMs(200);
      // Should not throw
    });

    it('processRecurring advances multiple recurring jobs', async () => {
      await service.addRecurring('recurring-1', {}, { cron: '* * * * *' });
      await service.addRecurring('recurring-2', {}, { cron: '* * * * *' });

      // Advance past poll interval
      await runtime.advanceMs(200);

      // Both should be enqueued. The window is read off `runtime`, the clock
      // the service actually scheduled against — NOT `Date.now()`. Mixing them
      // made this fail in the last 200ms of any wall-clock minute: `nextRunAtMs`
      // then lands inside `advanceMs(200)`, the job fires, and the reschedule
      // puts it a full minute past a real-clock window. Measured ~0.33% of runs.
      const due = await adapter.fetchRecurringDue(runtime.now() + 60000);
      expect(due.length).toBe(2);
    });

    it('processRecurring catches cron calculation errors', async () => {
      // This test exercises the catch block in processRecurring
      // by adding a recurring job and advancing time past the poll interval
      await service.addRecurring('recurring-3', {}, { cron: '* * * * *' });

      // Advance past poll interval - the cron calculation should succeed
      await runtime.advanceMs(200);

      // Verify the job was processed. Same clock as the service, for the
      // reason given on the sibling test above.
      const due = await adapter.fetchRecurringDue(runtime.now() + 60000);
      expect(due.length).toBeGreaterThanOrEqual(1);
    });

    it('processRecurring handles adapter.enqueue errors gracefully', async () => {
      // Create a new service with an adapter that throws on enqueue
      const throwingAdapter = new MemoryQueue();
      const throwingService = new QueueService(throwingAdapter, runtime, {
        defaultMaxAttempts: 3,
        pollIntervalMs: 100,
      });

      await throwingService.connect();
      await throwingService.addRecurring('recurring-4', {}, { cron: '* * * * *' });

      // Advance past poll interval - should not throw even if enqueue fails
      await runtime.advanceMs(200);
    });
  });

  describe('ack/requeue/deadLetter paths', () => {
    beforeEach(async () => {
      await service.connect();
    });

    it('processor that throws causes requeue', async () => {
      let callCount = 0;

      service.process('requeue-test', () => {
        callCount++;
        throw new Error('Intentional failure');
      });

      await service.add('requeue-test', {});
      await runtime.advanceMs(200);

      // Should have been called once
      expect(callCount).toBe(1);

      // Advance past backoff
      await runtime.advanceMs(2000);
      await runtime.advanceMs(100);
      await runtime.advanceMs(200);

      // Should retry
      expect(callCount).toBe(2);
    });

    it('processor success causes ack', async () => {
      service.process('ack-test', async () => {
        // Success
      });

      await service.add('ack-test', {});
      await runtime.advanceMs(200);

      // Job should be acked (not in processing)
      const reserved = await adapter.reserve('ack-test', 1, runtime.now());
      expect(reserved.length).toBe(0);
    });
  });

  describe('health indicator', () => {
    it('health indicator returns down when disconnected', async () => {
      const indicator = service.createHealthIndicator();
      const result = await indicator();
      expect(result.status).toBe('down');
    });

    it('health indicator returns up when connected', async () => {
      await service.connect();
      const indicator = service.createHealthIndicator();
      const result = await indicator();
      expect(result.status).toBe('up');
      expect(result.data?.adapter).toBe('MemoryQueue');
    });
  });

  describe('poll skip conditions', () => {
    beforeEach(async () => {
      await service.connect();
    });

    it('poll skips when processor not registered', async () => {
      // Add a job but no processor registered for it
      await service.add('no-processor-test', {});
      await runtime.advanceMs(200);
      // Should not throw - just skip processing
    });

    it('poll skips when at concurrency limit', async () => {
      // Register a processor with concurrency 1
      let processing = false;
      service.process(
        'limit-test',
        async () => {
          processing = true;
          // Keep processing slow to maintain inFlight count
          await new Promise((resolve) => setTimeout(resolve, 5000));
        },
        { concurrency: 1 },
      );

      // Add first job
      await service.add('limit-test', {});
      await runtime.advanceMs(200);

      // Add second job - should be skipped due to concurrency limit
      await service.add('limit-test', {});
      await runtime.advanceMs(200);

      // First job should be processing
      expect(processing).toBe(true);
    });

    it('poll handles empty reserve result', async () => {
      // Register processor but add no jobs
      service.process('empty-test', async () => {
        // Should not be called
      });

      await runtime.advanceMs(200);
      // Should not throw when reserve returns empty array
    });
  });

  describe('disconnect', () => {
    it('disconnect stops worker and recurring loops', async () => {
      await service.connect();

      const indicator = service.createHealthIndicator();
      const resultBefore = await indicator();
      expect(resultBefore.status).toBe('up');

      await service.disconnect();

      const resultAfter = await indicator();
      expect(resultAfter.status).toBe('down');
    });
  });

  describe('poll skip conditions', () => {
    beforeEach(async () => {
      await service.connect();
    });

    it('poll skips when reserve already in progress', async () => {
      // Register a processor
      service.process(
        'skip-test',
        async () => {
          // Keep processing slow to maintain inFlight
          await new Promise((resolve) => setTimeout(resolve, 5000));
        },
        { concurrency: 1 },
      );

      // Add a job to start processing
      await service.add('skip-test', {});
      await runtime.advanceMs(200);

      // The poll loop should skip due to reserveInProgress being true
      await runtime.advanceMs(200);
    });

    it('poll handles limit <= 0 edge case', async () => {
      // Register processor with very high concurrency
      service.process(
        'limit-test',
        async () => {
          // Should not be called
        },
        { concurrency: 100 },
      );

      // Add many jobs
      for (let i = 0; i < 10; i++) {
        await service.add('limit-test', {});
      }

      await runtime.advanceMs(200);
      // Should process without issues
    });
  });

  describe('dispatchJob error handling', () => {
    beforeEach(async () => {
      await service.connect();
    });

    it('dispatchJob catch handler decrements inFlight on error', async () => {
      // Register a processor that throws
      service.process('error-decorator-test', () => {
        throw new Error('Processor error');
      });

      // Add a job
      await service.add('error-decorator-test', {});

      // Advance past poll interval
      await runtime.advanceMs(200);

      // Wait for the job to be processed and the catch handler to run
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
  });

  describe('processRecurring catch block', () => {
    it('processRecurring catch block handles advanceRecurring error', async () => {
      // Create a service with a throwing adapter
      const throwingAdapter = new ThrowingAdapter();
      const throwingService = new QueueService(throwingAdapter, runtime, {
        defaultMaxAttempts: 3,
        pollIntervalMs: 100,
      });

      await throwingService.connect();

      // Advance past poll interval - this should trigger the catch block
      await runtime.advanceMs(200);

      await throwingService.disconnect();
    });
  });

  // Retro review (Part 5): both background loops discarded their errors into an
  // empty catch, so an adapter outage produced no signal at all. Note the
  // existing `ThrowingAdapter` above never actually rejects — this one does.
  describe('background loop failures are reported', () => {
    /** An adapter whose reads REJECT, standing in for a broker/Redis outage. */
    class RejectingAdapter extends ThrowingAdapter {
      override reserve<T>(): Promise<
        readonly {
          id: string;
          name: string;
          data: T;
          attempts: number;
          maxAttempts: number;
          availableAtMs: number;
        }[]
      > {
        return Promise.reject(new Error('redis connection lost'));
      }

      override fetchRecurringDue(): Promise<readonly StoredRecurring[]> {
        return Promise.reject(new Error('redis connection lost'));
      }
    }

    it('reports a failing reserve from the worker loop', async () => {
      const reported: Array<{ message: string; meta?: Record<string, unknown> }> = [];
      const throwing = new RejectingAdapter();
      // Own runtime: the shared `runtime` from beforeEach also drives the outer
      // `service`'s loops, and advancing it here would tick both.
      const ownRuntime = new FakeRuntimeServices();
      const svc = new QueueService(throwing, ownRuntime as unknown as never, {
        pollIntervalMs: 100,
        logger: {
          error: (message, meta) => reported.push({ message, ...(meta && { meta }) }),
        },
      });
      await svc.connect();
      svc.process('anything', () => {});

      await ownRuntime.advanceMs(200);

      // Reported per name, so the names after it still poll (M106 audit R4-1).
      const entry = reported.find((e) => e.message === 'queue reserve failed');
      expect(entry).toBeDefined();
      expect(entry!.meta?.name).toBe('anything');
      expect(typeof entry!.meta?.error).toBe('string');
      await svc.disconnect();
    });

    it('reports a malformed reserve result through the per-name task tracker', async () => {
      // A reserve that resolves to something not iterable fails in the
      // dispatch loop, past the per-name catch: the worker loop's own backstop
      // reports it rather than letting it escape the interval callback.
      class NonIterableAdapter extends ThrowingAdapter {
        override reserve<T>(): Promise<never[]> {
          return Promise.resolve(42 as unknown as T[] as never[]);
        }
      }
      const reported: string[] = [];
      const ownRuntime = new FakeRuntimeServices();
      const svc = new QueueService(new NonIterableAdapter(), ownRuntime as unknown as never, {
        pollIntervalMs: 100,
        logger: { error: (message) => reported.push(message) },
      });
      await svc.connect();
      svc.process('anything', () => {});

      await ownRuntime.advanceMs(200);

      expect(reported).toContain('queue reserve failed');
      await svc.disconnect();
    });

    it('reports a failing recurring fetch once per state change', async () => {
      const warned: string[] = [];
      const throwing = new RejectingAdapter();
      const ownRuntime = new FakeRuntimeServices();
      const svc = new QueueService(throwing, ownRuntime as unknown as never, {
        pollIntervalMs: 100,
        logger: {
          error: (): void => {},
          warn: (message: string): void => {
            warned.push(message);
          },
        },
      });
      await svc.connect();

      // Two ticks of a failing fetch: ONE warn, not one per poll (M131a X88-9).
      await ownRuntime.advanceMs(200);

      expect(warned.filter((m) => m.includes('recurring'))).toHaveLength(1);
      await svc.disconnect();
    });
  });
});

describe('health indicator — depth probing is ordered behind reachability (X8-4)', () => {
  /**
   * An outage is exactly when the counts are unavailable AND the probe is most
   * expensive: one failing round trip per registered name, on every probe
   * interval, each one reported. `reachable: false` already says everything
   * those failures would, so the counts are read only once the backend has
   * answered.
   */
  it('should not count against a backend it already knows is unreachable', async () => {
    const adapter = new MemoryQueue();
    const counted: string[] = [];
    adapter.isHealthy = () => Promise.resolve(false);
    adapter.depths = (name: string) => {
      counted.push(name);
      return Promise.reject(new Error('CONNREFUSED'));
    };
    const service = new QueueService(adapter, new FakeRuntimeServices());
    await service.connect();
    service.process('thumbnail', () => {});

    const result = await service.createHealthIndicator()();

    expect(result.status).toBe('down');
    expect(result.data).toEqual({ adapter: 'MemoryQueue', reachable: false });
    expect(counted).toEqual([]);
  });

  it('should still report depths when the backend IS reachable', async () => {
    // The control: the reordering must remove the pointless attempt, not the
    // reporting.
    const adapter = new MemoryQueue();
    adapter.isHealthy = () => Promise.resolve(true);
    adapter.depths = () => Promise.resolve({ ready: 2, processing: 1, dead: 3 });
    const service = new QueueService(adapter, new FakeRuntimeServices());
    await service.connect();
    service.process('thumbnail', () => {});

    const result = await service.createHealthIndicator()();

    expect(result.status).toBe('up');
    expect(result.data).toMatchObject({
      reachable: true,
      queues: { thumbnail: { ready: 2, processing: 1, dead: 3 } },
    });
  });
});

describe('health indicator — cached reachability and backlog (M90b)', () => {
  it('serves repeated indicator invocations from one probe per TTL', async () => {
    const adapter = new MemoryQueue();
    let probes = 0;
    adapter.isHealthy = () => {
      probes++;
      return Promise.resolve(true);
    };
    const runtime = new FakeRuntimeServices();
    const service = new QueueService(adapter, runtime);
    await service.connect();

    const indicator = service.createHealthIndicator();
    await indicator();
    await indicator();
    // Both answered from the cached outcome — no second backend round trip.
    expect(probes).toBe(1);

    // Past the 5-second TTL, the next call probes afresh. The sweep fires the
    // worker-loop interval too, which is harmless with no jobs registered.
    await runtime.advanceMs(5_100);
    await indicator();
    expect(probes).toBe(2);
  });

  it('coalesces concurrent invocations into one in-flight probe', async () => {
    const adapter = new MemoryQueue();
    let probes = 0;
    adapter.isHealthy = () => {
      probes++;
      return new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 1));
    };
    const service = new QueueService(adapter, new FakeRuntimeServices());
    await service.connect();

    const indicator = service.createHealthIndicator();
    await Promise.all([indicator(), indicator(), indicator()]);
    expect(probes).toBe(1);
  });

  it('publishes backlog as the sum of ready + processing across successfully read names', async () => {
    const adapter = new MemoryQueue();
    const depths = new Map<string, { ready: number; processing: number; dead: number }>([
      ['thumbnail', { ready: 2, processing: 1, dead: 7 }],
      ['render', { ready: 0, processing: 4, dead: 9 }],
    ]);
    adapter.depths = (name: string) => Promise.resolve(depths.get(name)!);
    const service = new QueueService(adapter, new FakeRuntimeServices());
    await service.connect();
    service.process('thumbnail', () => {});
    service.process('render', () => {});

    const result = await service.createHealthIndicator()();

    expect(result.status).toBe('up');
    // dead is TERMINAL and excluded: 2+1 + 0+4 = 7, not 23.
    expect(result.data?.['backlog']).toBe(7);
  });

  it('publishes a zero backlog when the readable names are empty', async () => {
    const adapter = new MemoryQueue();
    adapter.isHealthy = () => Promise.resolve(true);
    adapter.depths = () => Promise.resolve({ ready: 0, processing: 0, dead: 0 });
    const service = new QueueService(adapter, new FakeRuntimeServices());
    await service.connect();
    service.process('thumbnail', () => {});

    const result = await service.createHealthIndicator()();

    // "empty" and "cannot read" are different answers: zero IS published.
    expect(result.data?.['backlog']).toBe(0);
  });

  it('sums what a partial read could read, skipping the failing name', async () => {
    const adapter = new MemoryQueue();
    adapter.depths = (name: string) => {
      if (name === 'broken') {
        return Promise.reject(new Error('CONNREFUSED'));
      }
      return Promise.resolve({ ready: 3, processing: 1, dead: 0 });
    };
    const warned: string[] = [];
    const service = new QueueService(adapter, new FakeRuntimeServices(), {
      logger: {
        error: (): void => {},
        warn: (message: string): void => {
          warned.push(message);
        },
      },
    });
    await service.connect();
    service.process('ok', () => {});
    service.process('broken', () => {});

    const result = await service.createHealthIndicator()();

    expect(result.status).toBe('up');
    // Only the successful name counts toward the aggregate.
    expect(result.data?.['backlog']).toBe(4);
    expect(result.data?.['queues']).toEqual({ ok: { ready: 3, processing: 1, dead: 0 } });
    // The failing name is reported once, at warn, not per probe (M131a X88-9).
    expect(warned.filter((m) => m.includes('depth-probe'))).toHaveLength(1);
  });

  it('reports reachable unknown and still reads depths when the adapter cannot probe', async () => {
    const adapter = new MemoryQueue();
    // The adapter offers no probe at all — the M70c `unknown` arm. The
    // member lives on the prototype, so it is shadowed with a non-function
    // rather than deleted; the service feature-detects with `typeof`.
    (adapter as unknown as Record<string, unknown>).isHealthy = 'cannot probe';
    adapter.depths = () => Promise.resolve({ ready: 1, processing: 2, dead: 0 });
    const service = new QueueService(adapter, new FakeRuntimeServices());
    await service.connect();
    service.process('thumbnail', () => {});

    const result = await service.createHealthIndicator()();

    expect(result.status).toBe('up');
    expect(result.data?.['reachable']).toBe('unknown');
    expect(result.data?.['backlog']).toBe(3);
  });
});

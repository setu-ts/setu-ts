import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueuePlugin } from '../../src/plugin/queue-plugin.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';
import { createFakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import type { IJob, IQueue } from '@setu-ts/common';

/**
 * Fake services registry.
 */
class FakeServicesRegistry {
  #services: Map<string, unknown> = new Map();

  register<T>(token: string, service: T): void {
    this.#services.set(token, service);
  }

  get<T>(token: string): T {
    const service = this.#services.get(token);
    if (!service) {
      throw new Error(`Service not found: ${token}`);
    }
    return service as T;
  }

  has(token: string): boolean {
    return this.#services.has(token);
  }
}

/**
 * Fake health services.
 */
class FakeHealthServices {
  #indicators: Map<string, () => Promise<{ status: string; data: unknown }>> = new Map();

  register(name: string, indicator: () => Promise<{ status: string; data: unknown }>): void {
    this.#indicators.set(name, indicator);
  }

  async check(): Promise<Record<string, { status: string; data: unknown }>> {
    const result: Record<string, { status: string; data: unknown }> = {};
    for (const [name, indicator] of this.#indicators.entries()) {
      result[name] = await indicator();
    }
    return result;
  }
}

/**
 * Fake lifecycle services.
 */
class FakeLifecycleServices {
  #onCloseHandlers: Array<() => Promise<void>> = [];
  #onStoppingHandlers: Array<() => Promise<void>> = [];

  onBootstrap(): void {}
  onInit(): void {}
  onClose(handler: () => Promise<void>): void {
    this.#onCloseHandlers.push(handler);
  }

  onStopping(handler: () => Promise<void>): void {
    this.#onStoppingHandlers.push(handler);
  }

  async triggerStopping(): Promise<void> {
    for (const handler of this.#onStoppingHandlers) {
      await handler();
    }
  }

  async triggerClose(): Promise<void> {
    for (const handler of this.#onCloseHandlers) {
      await handler();
    }
  }
}

/**
 * Fake context.
 */
class FakeContext {
  services: FakeServicesRegistry;
  health: FakeHealthServices;
  lifecycle: FakeLifecycleServices;
  runtime: FakeRuntimeServices;

  constructor(runtime: FakeRuntimeServices) {
    this.services = new FakeServicesRegistry();
    this.health = new FakeHealthServices();
    this.lifecycle = new FakeLifecycleServices();
    this.runtime = runtime;
  }

  /** The registered logger, as the kernel's `ctx.logger` finds it. */
  get logger(): unknown {
    return this.services.has('logger') ? this.services.get('logger') : undefined;
  }
}

/** Poll interval used by every plugin instance under test. */
const POLL_MS = 100;

describe('QueuePlugin integration', () => {
  let runtime: FakeRuntimeServices;
  let ctx: FakeContext;

  beforeEach(() => {
    runtime = new FakeRuntimeServices();
    ctx = new FakeContext(runtime);
  });

  it('registers and adds a job', async () => {
    const plugin = QueuePlugin({ adapter: 'memory', pollIntervalMs: POLL_MS });
    await plugin.register(ctx as never);

    const queue = ctx.services.get<IQueue>('queue');

    const jobId = await queue.add('send-email', { to: 'test@example.com' });
    expect(typeof jobId).toBe('string');
    expect(jobId.length).toBeGreaterThan(0);
  });

  it('delivers the job to its processor and acks it (no re-delivery)', async () => {
    const plugin = QueuePlugin({ adapter: 'memory', pollIntervalMs: POLL_MS });
    await plugin.register(ctx as never);

    const queue = ctx.services.get<IQueue>('queue');

    const delivered: IJob<{ to: string }>[] = [];
    queue.process<{ to: string }>('send-email', (job) => {
      delivered.push(job);
    });

    const jobId = await queue.add('send-email', { to: 'ada@example.com' });
    await runtime.advanceMs(POLL_MS * 2);

    expect(delivered.length).toBe(1);
    expect(delivered[0]?.id).toBe(jobId);
    expect(delivered[0]?.name).toBe('send-email');
    expect(delivered[0]?.data).toEqual({ to: 'ada@example.com' });
    expect(delivered[0]?.attempts).toBe(1);

    // An acked job leaves the queue: further poll ticks must not redeliver it.
    await runtime.advanceMs(POLL_MS * 5);
    expect(delivered.length).toBe(1);
  });

  it('retries a failing job with backoff, then dead-letters it at maxAttempts', async () => {
    const plugin = QueuePlugin({ adapter: 'memory', pollIntervalMs: POLL_MS });
    await plugin.register(ctx as never);

    const queue = ctx.services.get<IQueue>('queue');

    const attempts: number[] = [];
    queue.process('failing-job', (job) => {
      attempts.push(job.attempts);
      throw new Error('processor failed');
    });

    await queue.add('failing-job', {}, { maxAttempts: 2 });

    // First delivery.
    await runtime.advanceMs(POLL_MS * 2);
    expect(attempts).toEqual([1]);

    // Backoff for the second attempt is computeBackoffMs(2) = 2000ms.
    await runtime.advanceMs(2000 + POLL_MS * 2);
    expect(attempts).toEqual([1, 2]);

    // At maxAttempts the job is dead-lettered, never delivered again.
    await runtime.advanceMs(30_000);
    expect(attempts).toEqual([1, 2]);
  });

  it('enqueues a recurring job on its cron tick and processes it', async () => {
    const plugin = QueuePlugin({ adapter: 'memory', pollIntervalMs: POLL_MS });
    await plugin.register(ctx as never);

    const queue = ctx.services.get<IQueue>('queue');

    const ticks: IJob<{ count: number }>[] = [];
    queue.process<{ count: number }>('tick', (job) => {
      ticks.push(job);
    });

    await queue.addRecurring('tick', { count: 0 }, { cron: '* * * * *' });

    // Nothing is due before the next minute boundary.
    expect(ticks.length).toBe(0);

    // Advance past the next cron fire time; the recurring loop enqueues a
    // concrete job and the worker loop delivers it to the same-name processor.
    await runtime.advanceMs(120_000);

    expect(ticks.length).toBeGreaterThanOrEqual(1);
    expect(ticks[0]?.name).toBe('tick');
    expect(ticks[0]?.data).toEqual({ count: 0 });
  });

  it('supports multiple named instances under distinct tokens', async () => {
    const plugin1 = QueuePlugin({ adapter: 'memory', name: 'foreground', pollIntervalMs: POLL_MS });
    const plugin2 = QueuePlugin({ adapter: 'memory', name: 'background', pollIntervalMs: POLL_MS });

    await plugin1.register(ctx as never);
    await plugin2.register(ctx as never);

    const foreground = ctx.services.get<IQueue>('queue.foreground');
    const background = ctx.services.get<IQueue>('queue.background');

    expect(foreground).toBeDefined();
    expect(background).toBeDefined();
    expect(foreground).not.toBe(background);

    // Each instance keeps its own jobs: a processor on one never sees the
    // other's work.
    const seen: string[] = [];
    foreground.process('work', () => {
      seen.push('foreground');
    });
    background.process('work', () => {
      seen.push('background');
    });

    await foreground.add('work', {});
    await runtime.advanceMs(POLL_MS * 2);

    expect(seen).toEqual(['foreground']);
  });

  it('registers a health indicator per instance under its own token', async () => {
    const plugin = QueuePlugin({ adapter: 'memory', name: 'background', pollIntervalMs: POLL_MS });
    await plugin.register(ctx as never);

    const health = await ctx.health.check();
    expect(health['queue.background']).toBeDefined();
    expect(health['queue.background']?.status).toBe('up');
    expect(health['queue.background']?.data).toEqual({ adapter: 'MemoryQueue', reachable: true });
  });

  it('rabbitmq adapter: adds and processes a job through the recording fixture', async () => {
    const fakeConn = createFakeAmqpConnection();

    const plugin = QueuePlugin({
      adapter: 'rabbitmq',
      client: fakeConn,
      prefix: 'test.integration',
      pollIntervalMs: POLL_MS,
    });
    await plugin.register(ctx as never);

    const queue = ctx.services.get<IQueue>('queue');

    const delivered: IJob<{ message: string }>[] = [];
    queue.process<{ message: string }>('test-job', (job) => {
      delivered.push(job);
    });

    const jobId = await queue.add('test-job', { message: 'hello rabbitmq' });
    await vi.waitFor(async () => {
      // Declaring the shared delay levels takes more than one poll.
      await runtime.advanceMs(POLL_MS);
      expect(delivered.length).toBe(1);
    });
    expect(delivered[0]?.id).toBe(jobId);
    expect(delivered[0]?.data.message).toBe('hello rabbitmq');
    expect(delivered[0]?.attempts).toBe(1);
  });

  it('rabbitmq adapter: retry path - job fails, requeues, and is re-delivered at attempts+1', async () => {
    const fakeConn = createFakeAmqpConnection();

    const plugin = QueuePlugin({
      adapter: 'rabbitmq',
      client: fakeConn,
      prefix: 'test.retry',
      pollIntervalMs: POLL_MS,
      defaultMaxAttempts: 3,
    });
    await plugin.register(ctx as never);

    const queue = ctx.services.get<IQueue>('queue');

    const attempts: number[] = [];
    queue.process('retry-job', (job) => {
      attempts.push(job.attempts);
      if (job.attempts < 3) {
        // Fail on first two attempts
        throw new Error('fail again');
      }
      // Succeed on third attempt
    });

    await queue.add('retry-job', { shouldFail: true }, { maxAttempts: 3 });

    // First delivery fails at attempt 1
    await vi.waitFor(async () => {
      // Declaring the shared delay levels takes more than one poll.
      await runtime.advanceMs(POLL_MS);
      expect(attempts).toEqual([1]);
    });

    // Trigger the TTL expiry to simulate delay queue expiry
    // The job should have been requeued to the delay queue with backoff
    const channel = await fakeConn.createChannel();
    await vi.waitFor(() => {
      expect(
        [...fakeConn.broker.queues].some(
          ([queue, entries]) => queue.startsWith('test.retry.delay.') && entries.length === 1,
        ),
      ).toBe(true);
    });
    channel.expireDelayed('test.retry.retry-job.ready');

    // Advance for second delivery (attempt 2)
    await runtime.advanceMs(POLL_MS * 2);
    expect(attempts).toEqual([1, 2]);

    // Trigger TTL expiry again for third attempt
    await vi.waitFor(() => {
      expect(
        [...fakeConn.broker.queues].some(
          ([queue, entries]) => queue.startsWith('test.retry.delay.') && entries.length === 1,
        ),
      ).toBe(true);
    });
    channel.expireDelayed('test.retry.retry-job.ready');

    // Advance for third delivery (attempt 3 - success)
    await runtime.advanceMs(POLL_MS * 2);
    expect(attempts).toEqual([1, 2, 3]);
  });

  it('rabbitmq adapter: dead-letter path - job at maxAttempts lands in dead queue', async () => {
    const fakeConn = createFakeAmqpConnection();

    const plugin = QueuePlugin({
      adapter: 'rabbitmq',
      client: fakeConn,
      prefix: 'test.dlq',
      pollIntervalMs: POLL_MS,
      defaultMaxAttempts: 2,
    });
    await plugin.register(ctx as never);

    const queue = ctx.services.get<IQueue>('queue');

    const attempts: number[] = [];
    queue.process('dlq-job', (job) => {
      attempts.push(job.attempts);
      throw new Error('always fails');
    });

    await queue.add('dlq-job', {}, { maxAttempts: 2 });

    // First delivery fails at attempt 1
    await vi.waitFor(async () => {
      // Declaring the shared delay levels takes more than one poll.
      await runtime.advanceMs(POLL_MS);
      expect(attempts).toEqual([1]);
    });

    // Trigger TTL expiry for second attempt
    const channel = await fakeConn.createChannel();
    await vi.waitFor(() => {
      expect(
        [...fakeConn.broker.queues].some(
          ([queue, entries]) => queue.startsWith('test.dlq.delay.') && entries.length === 1,
        ),
      ).toBe(true);
    });
    channel.expireDelayed('test.dlq.dlq-job.ready');
    await runtime.advanceMs(POLL_MS * 2);
    expect(attempts).toEqual([1, 2]);

    // At this point the job should be dead-lettered
    // Check that it's in the dead queue buffer
    const deadQueueName = 'test.dlq.dlq-job.dead';
    const deadMessages = channel.getReadyBuffer(deadQueueName);
    expect(deadMessages.length).toBe(1);

    // The dead-lettered job should never be re-delivered
    // Advance time and confirm no further deliveries
    await runtime.advanceMs(POLL_MS * 5);
    expect(attempts).toEqual([1, 2]);
  });

  it('lifecycle hook disconnects the queue on close', async () => {
    const plugin = QueuePlugin({ adapter: 'memory', pollIntervalMs: POLL_MS });
    await plugin.register(ctx as never);

    const queue = ctx.services.get<IQueue>('queue');

    const jobId = await queue.add('test', {});
    expect(jobId).toBeTruthy();

    await ctx.lifecycle.triggerClose();

    // The adapter is disconnected, so further enqueues fail.
    await expect(queue.add('test2', {})).rejects.toThrow('not connected');

    // The health indicator reports the queue as down once closed.
    const health = await ctx.health.check();
    expect(health['queue']?.status).toBe('down');
  });

  it('rabbitmq adapter: lifecycle hook disconnects the queue on close', async () => {
    const fakeConn = createFakeAmqpConnection();

    const plugin = QueuePlugin({
      adapter: 'rabbitmq',
      client: fakeConn,
      prefix: 'test.lifecycle',
      pollIntervalMs: POLL_MS,
    });
    await plugin.register(ctx as never);

    const queue = ctx.services.get<IQueue>('queue');

    const jobId = await queue.add('test', {});
    expect(jobId).toBeTruthy();

    await ctx.lifecycle.triggerClose();

    // The adapter is disconnected, so further enqueues fail.
    await expect(queue.add('test2', {})).rejects.toMatchObject({ name: 'BackendUnavailableError' });

    // The health indicator reports the queue as down once closed.
    const health = await ctx.health.check();
    expect(health['queue']?.status).toBe('down');
  });

  // Retro review (Part 5): a failing job used to be completely silent — the
  // error was caught to drive requeue/dead-letter and then discarded, and both
  // background loops swallowed theirs into an empty catch.
  it('reports a failing job through the registered logger capability', async () => {
    const entries: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = [];
    const logger = {
      fatal: () => {},
      error: (message: string, meta?: Record<string, unknown>) =>
        entries.push({ level: 'error', message, ...(meta !== undefined && { meta }) }),
      warn: (message: string, meta?: Record<string, unknown>) =>
        entries.push({ level: 'warn', message, ...(meta !== undefined && { meta }) }),
      info: () => {},
      debug: () => {},
      trace: () => {},
      level: 'info' as const,
      child: () => logger,
    };
    ctx.services.register('logger', logger);

    const plugin = QueuePlugin({ adapter: 'memory', pollIntervalMs: POLL_MS });
    await plugin.register(ctx as never);
    const queue = ctx.services.get<IQueue>('queue');

    queue.process('send-email', () => {
      throw new Error('smtp refused');
    });
    await queue.add('send-email', { to: 'ada@example.com' });
    await runtime.advanceMs(POLL_MS * 2);

    const failure = entries.find((e) => e.message.includes('queue job failed'));
    expect(failure).toBeDefined();
    expect(failure!.level).toBe('error');
    expect(failure!.meta?.error).toBe('smtp refused');
    expect(failure!.meta?.name).toBe('send-email');
  });

  it('keeps running when no logger is registered', async () => {
    const plugin = QueuePlugin({ adapter: 'memory', pollIntervalMs: POLL_MS });
    await plugin.register(ctx as never);
    const queue = ctx.services.get<IQueue>('queue');

    const seen: number[] = [];
    queue.process('t', (job) => {
      seen.push(job.attempts);
      throw new Error('always fails');
    });
    await queue.add('t', {}, { maxAttempts: 1 });
    await runtime.advanceMs(POLL_MS * 3);

    // Delivered once, dead-lettered, no crash, nothing logged anywhere.
    expect(seen).toEqual([1]);
  });

  it('survives a logger that itself throws, and reports a non-Error throw', async () => {
    const seen: string[] = [];
    let first = true;
    const logger = {
      fatal: () => {},
      error: (message: string, meta?: Record<string, unknown>) => {
        if (first) {
          first = false;
          throw new Error('logger exploded');
        }
        seen.push(`${message}:${String(meta?.error)}`);
      },
      warn: () => {},
      info: () => {},
      debug: () => {},
      trace: () => {},
      level: 'info' as const,
      child: () => logger,
    };
    ctx.services.register('logger', logger);

    const plugin = QueuePlugin({ adapter: 'memory', pollIntervalMs: POLL_MS });
    await plugin.register(ctx as never);
    const queue = ctx.services.get<IQueue>('queue');

    // First failure: the logger throws. The worker loop must keep going.
    queue.process('a', () => {
      throw new Error('first');
    });
    await queue.add('a', {}, { maxAttempts: 1 });
    await runtime.advanceMs(POLL_MS * 2);

    // Second failure throws a NON-Error value, which must still be reported.
    queue.process('b', () => {
      throw 'plain string';
    });
    await queue.add('b', {}, { maxAttempts: 1 });
    await runtime.advanceMs(POLL_MS * 2);

    expect(seen.some((entry) => entry.includes('plain string'))).toBe(true);
  });
});

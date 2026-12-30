/**
 * One job name holds one processor: the second registration refuses with a
 * `DuplicateProcessorError` and the first stands — on the service, through
 * the traced queue, and with ingress behaviours configured. Two different
 * names never collide.
 */
import { DuplicateProcessorError } from '@setu-ts/common';
import type { IIngressBehavior, IQueue } from '@setu-ts/common';
import { describe, expect, it, vi } from 'vitest';
import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import { QueuePlugin } from '../../src/plugin/queue-plugin.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import { TracedQueue } from '../../src/tracing/traced-queue.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';
import { fakeTelemetry } from '../fixtures/fake-telemetry.ts';

describe('DuplicateProcessorError', () => {
  it('names the job and keeps a stable name', () => {
    const error = new DuplicateProcessorError('send-email');
    expect(error.name).toBe('DuplicateProcessorError');
    expect(error.jobName).toBe('send-email');
    expect(error.message).toContain('"send-email"');
  });

  it('refuses a second registration on the service, and the first still runs', async () => {
    const runtime = new FakeRuntimeServices(1000);
    const adapter = new MemoryQueue();
    const service = new QueueService(adapter, runtime, { pollIntervalMs: 100 });
    const first = vi.fn();
    service.process('build', first);
    expect(() => service.process('build', () => {})).toThrow(DuplicateProcessorError);
    expect(() => service.process('build', () => {})).toThrow(/"build"/);

    // Two different names are fine.
    expect(() => service.process('mail', () => {})).not.toThrow();

    await service.connect();
    await service.add('build', {});
    await runtime.advanceMs(200);
    expect(first).toHaveBeenCalledTimes(1);
    await service.disconnect();
  });

  it('refuses a second registration through the traced queue, and the first still runs', async () => {
    const runtime = new FakeRuntimeServices(1000);
    const adapter = new MemoryQueue();
    const service = new QueueService(adapter, runtime, { pollIntervalMs: 100 });
    const queue: IQueue = new TracedQueue(service, fakeTelemetry().service);
    const first = vi.fn();
    queue.process('build', first);
    expect(() => queue.process('build', () => {})).toThrow(DuplicateProcessorError);
    await service.connect();
    await queue.add('build', {});
    await runtime.advanceMs(200);
    expect(first).toHaveBeenCalledTimes(1);
    await service.disconnect();
  });

  it('refuses a second registration with behaviours configured, and the first still runs', async () => {
    const behavior: IIngressBehavior = {
      handle: (_ctx, next) => next(),
    };
    const runtime = new FakeRuntimeServices(1000);
    const registered = new Map<string, unknown>();
    const plugin = QueuePlugin({
      adapter: 'memory',
      pollIntervalMs: 100,
      behaviors: [behavior],
    });
    await plugin.register({
      runtime,
      services: {
        has: (): boolean => false,
        register: (token: string, value: unknown): void => {
          registered.set(String(token), value);
        },
      },
      health: { register: (): void => {} },
      lifecycle: {
        onBootstrap: (): void => {},
        onClose: (): void => {},
        onInit: (): void => {},
        onStopping: (): void => {},
      },
    } as never);
    const app = registered.get('queue') as IQueue;
    const first = vi.fn();
    app.process('build', first);
    expect(() => app.process('build', () => {})).toThrow(DuplicateProcessorError);
    await app.add('build', {});
    await runtime.advanceMs(300);
    expect(first).toHaveBeenCalledTimes(1);
  });
});

/**
 * Plan M149 D2 (§4.1) — the `results` option is refused at construction on
 * the adapters that keep no job records, and threaded into the ones that do.
 */
import { describe, expect, it } from 'vitest';

import { QueuePlugin } from '../../src/plugin/queue-plugin.ts';
import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

describe('the results option (plan M149 D2)', () => {
  it('is refused at construction on the rabbitmq adapter', () => {
    expect(() => QueuePlugin({ adapter: 'rabbitmq', results: { maxBytes: 1024 } })).toThrow(
      /options\.results is not supported by the rabbitmq adapter/,
    );
  });

  it('is refused at construction on the sqs adapter', () => {
    expect(() =>
      QueuePlugin({
        adapter: 'sqs',
        sqs: { queues: { email: 'https://sqs.local/email' } },
        results: false,
      }),
    ).toThrow(/options\.results is not supported by the sqs adapter/);
  });

  it('validates the bounds at construction, before any application exists', () => {
    expect(() => QueuePlugin({ results: { maxBytes: 0 } })).toThrow(RangeError);
    expect(() => QueuePlugin({ results: { retainCompletedMs: 1.5 } })).toThrow(RangeError);
    expect(() => QueuePlugin({ results: { retainFailedMs: -1 } })).toThrow(RangeError);
    expect(() => QueuePlugin({ results: { maxRecords: 0 } })).toThrow(RangeError);
    expect(() => QueuePlugin({ adapter: 'memory', results: false })).not.toThrow();
    expect(() => QueuePlugin({ adapter: 'memory', results: { maxBytes: 1024 } })).not.toThrow();
  });

  it('threads the bounds into the Memory adapter, which trims by them', async () => {
    const runtime = new FakeRuntimeServices(1_000);
    const adapter = new MemoryQueue({
      now: () => runtime.now(),
      results: { maxRecords: 1 },
    });
    await adapter.connect();
    await adapter.enqueue({
      id: 'a',
      name: 'x',
      data: {},
      attempts: 0,
      maxAttempts: 3,
      availableAtMs: 0,
    });
    await adapter.enqueue({
      id: 'b',
      name: 'x',
      data: {},
      attempts: 0,
      maxAttempts: 3,
      availableAtMs: 0,
    });
    await adapter.reserve('x', 10, 0);
    // Finish both: the finished-record bound keeps one.
    await adapter.ack('x', 'a', 'a', '{"first":true}');
    await adapter.ack('x', 'b', 'b', '{"second":true}');
    expect(await adapter.getJobRecord('x', 'a')).toBeNull();
    expect((await adapter.getJobRecord('x', 'b'))?.result).toEqual({ second: true });
    await adapter.disconnect();
  });
});

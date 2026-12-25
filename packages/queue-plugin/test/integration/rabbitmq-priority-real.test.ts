/**
 * Plan M149 D4 — RabbitMQ priority against the live broker: the ready queue
 * delivers larger priorities first, and a RETRIED job keeps its message
 * priority through the delay queue's dead-letter round trip (plan F3).
 *
 * Guarded on `RABBITMQ_URL` through `skip`, so an absent backend reports the
 * suite skipped rather than passed.
 */
import { connect } from 'amqplib';
import { describe, expect, it } from 'vitest';
import type { IRuntimeServices } from '@setu-ts/common';
import type { StoredJob } from '../../src/interfaces/index.ts';

import { RabbitMqQueue } from '../../src/adapters/rabbitmq-queue.ts';

function realRuntime(): IRuntimeServices {
  return {
    platform: () => 'node',
    version: () => process.version,
    hostname: () => 'test',
    now: () => Date.now(),
    hrtime: () => Number(process.hrtime.bigint() / 1_000_000n),
    uuid: () => crypto.randomUUID(),
    randomBytes: (length: number) => crypto.getRandomValues(new Uint8Array(length)),
    get subtle(): SubtleCrypto {
      return crypto.subtle;
    },
    setTimeout: (fn, ms) => setTimeout(fn, ms) as never,
    clearTimeout: (handle) => clearTimeout(handle as never),
    setInterval: (fn, ms) => setInterval(fn, ms) as never,
    clearInterval: (handle) => clearInterval(handle as never),
    env: process.env as Readonly<Record<string, string | undefined>>,
    exit: (code?: number) => process.exit(code),
  } as IRuntimeServices;
}

describe('RabbitMQ priority', { skip: process.env['RABBITMQ_URL'] === undefined }, () => {
  it(
    'delivers the higher priority first, and a retried job keeps its priority',
    { timeout: 30_000 },
    async () => {
      const url = process.env['RABBITMQ_URL']!;
      const prefix = `m149prio.${crypto.randomUUID()}`;
      const queue = new RabbitMqQueue(realRuntime(), { url, prefix });
      try {
        await queue.connect();
        const name = 'email';
        await queue.enqueue({
          id: 'low',
          name,
          data: {},
          attempts: 1,
          maxAttempts: 3,
          availableAtMs: 0,
        });
        await queue.enqueue({
          id: 'high',
          name,
          data: {},
          attempts: 1,
          maxAttempts: 3,
          availableAtMs: 0,
          priority: 9,
        });

        // The broker itself orders the ready queue: 9 before 0.
        const first = await queue.reserve(name, 5, Date.now());
        expect(first.map((job) => job.id)).toEqual(['high', 'low']);

        // Retry the priority-9 job through the delay queue, for long enough that
        // a fresh priority-0 job is ready before it. The dead-letter exchange
        // delivers the replacement at the level the requeue re-set, so 9 beats
        // the job that arrived first.
        await queue.requeue(name, 'high', Date.now() + 500, 2, first[0]!.claimToken!);
        await queue.enqueue({
          id: 'fresh-low',
          name,
          data: {},
          attempts: 1,
          maxAttempts: 3,
          availableAtMs: 0,
        });
        // The order says something only once both jobs are ready, and the retried
        // one arrives when its delay expires. A reserve before that would take
        // the fresh job alone, so ask the broker for the count instead.
        const observer = await connect(url);
        try {
          const channel = await observer.createChannel();
          const deadline = Date.now() + 10_000;
          while ((await channel.checkQueue(`${prefix}.${name}.ready`)).messageCount < 2) {
            if (Date.now() > deadline) throw new Error('both jobs never became ready');
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        } finally {
          await observer.close();
        }
        const second: readonly StoredJob[] = await queue.reserve(name, 5, Date.now());
        expect(second.map((job) => job.id)).toEqual(['high', 'fresh-low']);
        expect(second[0]!.priority).toBe(9);
        expect(second[0]!.attempts).toBe(2);
      } finally {
        await queue.disconnect().catch(() => undefined);
      }
    },
  );
});

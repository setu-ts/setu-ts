/**
 * An unreachable broker does not use up a row's attempts: a publish that fails
 * while the broker is unreachable keeps the row `pending` with its attempt
 * count unchanged, ends the sweep so no further row is published, and retries
 * once the broker accepts. An ordinary failure still exhausts the attempts and
 * logs one line naming the row.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { ILogger, LogMetadata } from '@setu-ts/common';
import { BackendOutcomeUnknownError, BackendUnavailableError } from '@setu-ts/common';

import type { OutboxSweepResult } from '../../../src/index.ts';
import {
  countingObserver,
  flush,
  outboxHarness,
  row,
  rows,
  type OrderEvent,
  type OutboxHarness,
} from '../../fixtures/outbox.ts';

const RELAY = { sweepDeadlineMs: 1000, publishTimeoutMs: 100, storeTimeoutMs: 100 };

/** An outage refusal, as a broker arm raises before the send. */
const unavailable = (): Promise<void> =>
  Promise.reject(new BackendUnavailableError('test', { cause: null }));

/** A logger recording every error line. */
function recordingLogger(): {
  logger: ILogger;
  errors: { message: string; metadata: LogMetadata | undefined }[];
} {
  const errors: { message: string; metadata: LogMetadata | undefined }[] = [];
  const logger: ILogger = {
    level: 'error',
    fatal: () => {},
    error: (message, metadata) => {
      errors.push({ message, metadata });
    },
    warn: () => {},
    info: () => {},
    debug: () => {},
    trace: () => {},
    child: () => logger,
  };
  return { logger, errors };
}

describe('a broker outage does not use up attempts', () => {
  it('keeps the row pending with zero attempts across 20 sweeps, then publishes on recovery', async () => {
    const h = await outboxHarness({ options: { relay: { maxAttempts: 3 } } });
    const id = await h.write({ n: 1 });
    h.broker.behaviour = unavailable;
    for (let i = 0; i < 20; i++) {
      h.clock.advanceWall(60_000);
      await h.sweep();
    }
    const stored = await row(h.db, id);
    expect(stored!.status).toBe('pending');
    expect(stored!.attempts).toBe(0);
    expect(stored!.lastError).toBeTruthy(); // the operator is still told
    h.broker.behaviour = undefined;
    h.clock.advanceWall(60_000);
    await h.sweep();
    await h.sweep();
    expect((await row(h.db, id))!.status).toBe('sent');
    expect(h.broker.published).toHaveLength(1);
  });

  const PROBES: readonly [string, (() => Promise<boolean | undefined>) | undefined][] = [
    ['false', () => Promise.resolve(false)],
    ['undefined', undefined],
    ['rejecting', () => Promise.reject(new Error('probe failed'))],
    ['never settling', () => new Promise<boolean | undefined>(() => {})],
  ];

  it.each(PROBES)(
    'treats the relay’s own publish timeout as an outage with reachability %s',
    async (label, reachable) => {
      const h = await outboxHarness({
        options: { relay: RELAY },
        ...(reachable !== undefined ? { reachable } : {}),
      });
      const id = await h.write({ n: 1 });
      h.broker.behaviour = () => new Promise<void>(() => {}); // the publish hangs
      const sweep = h.sweep();
      await flush();
      await h.clock.advance(100); // the publish's own bound fires
      if (label === 'never settling') {
        await flush();
        await h.clock.advance(100); // the reachability question's bound fires
      }
      const result = await sweep;
      expect(result.endedBy).toBe('broker-unavailable');
      expect(result.failures).toBe(1);
      const stored = await row(h.db, id);
      expect(stored!.status).toBe('pending');
      expect(stored!.attempts).toBe(0);
      expect(h.clock.timerCount()).toBe(0);
    },
  );

  it('raises attempts and fails the row when the broker is reachable', async () => {
    const h = await outboxHarness({
      options: { relay: { maxAttempts: 3 } },
      reachable: () => Promise.resolve(true),
    });
    const id = await h.write({ n: 1 });
    h.broker.behaviour = () =>
      Promise.reject(new BackendOutcomeUnknownError('test', { cause: null }));
    for (let i = 0; i < 6; i++) {
      h.clock.advanceWall(60_000);
      await h.sweep();
    }
    const stored = await row(h.db, id);
    expect(stored!.status).toBe('failed');
    expect(stored!.attempts).toBe(3);
  });

  it('tries exactly one publish per sweep during an outage over 50 due rows', async () => {
    const h = await outboxHarness({ options: { relay: { maxAttempts: 3 } } });
    for (let n = 1; n <= 50; n++) await h.write({ n });
    h.broker.behaviour = unavailable;
    for (let i = 0; i < 50; i++) {
      const before = h.broker.calls.length;
      const result = await h.sweep();
      expect(result.endedBy).toBe('broker-unavailable');
      expect(h.broker.calls.length - before).toBe(1);
    }
    expect(h.broker.calls).toHaveLength(50);
    const all = await rows(h.db);
    expect(all).toHaveLength(50);
    expect(all.every((r) => r.status === 'pending' && r.attempts === 0)).toBe(true);
  });

  it('never publishes a second row of an ordering key before the first', async () => {
    const h = await outboxHarness({ options: { relay: { maxAttempts: 3 } } });
    await h.write({ key: 'K', n: 1 });
    await h.write({ key: 'K', n: 2 });
    h.broker.behaviour = unavailable;
    for (let i = 0; i < 6; i++) {
      h.clock.advanceWall(60_000);
      await h.sweep();
    }
    // Only the first row was ever tried; the second waits behind its key.
    expect(h.broker.calls.length).toBeGreaterThan(0);
    expect(h.broker.calls.every((c) => (c.message.data as OrderEvent).n === 1)).toBe(true);
    expect(h.broker.published).toEqual([]);
    h.broker.behaviour = undefined;
    h.clock.advanceWall(60_000);
    await h.sweep();
    await h.sweep();
    await h.sweep();
    expect(h.broker.sequence()).toEqual([1, 2]);
  });

  it('never waits longer than 60 s before retrying an outage', async () => {
    const h = await outboxHarness({
      options: { relay: { baseBackoffMs: 100_000, maxBackoffMs: 300_000 } },
    });
    const id = await h.write({ n: 1 });
    const now = h.clock.runtime.now();
    h.broker.behaviour = unavailable;
    await h.sweep();
    const stored = await row(h.db, id);
    expect(stored!.availableAt).toBe(now + 60_000);
  });

  it('still counts the failed publish in metrics during an outage', async () => {
    const observer = countingObserver();
    const h = await outboxHarness({ options: { relay: { maxAttempts: 3 } }, observer });
    await h.write({ n: 1 });
    h.broker.behaviour = unavailable;
    await h.sweep();
    expect(observer.counts.publishFailed).toBe(1);
    expect(observer.counts.poisoned).toBeUndefined();
  });

  it('queues no follow-up for a dispatch sweep that ends broker-unavailable', async () => {
    const h = await outboxHarness({ options: { relay: { maxAttempts: 3 } } });
    await h.write({ n: 1 });
    h.broker.behaviour = unavailable;
    h.service.dispatch();
    await flush();
    expect(h.broker.calls).toHaveLength(1);
    expect(h.clock.timerCount()).toBe(0);
    expect(h.service.instanceSignals().lastSweep?.endedBy).toBe('broker-unavailable');
  });
});

describe('ending the scheduled sweeps', () => {
  it.each<[string, (h: OutboxHarness) => unknown]>([
    ['dispatch()', (h) => h.service.dispatch()],
    ['sweep()', (h) => h.service.sweep()],
  ])('stops the scheduled sweep before its first row, not %s', async (_name, publish) => {
    const h = await outboxHarness();
    await h.write({ n: 1 });
    h.service.endScheduledSweeps();
    expect((await h.service.sweepOnSchedule()).endedBy).toBe('closing');
    expect(h.broker.calls).toHaveLength(0);
    publish(h);
    await flush();
    expect(h.broker.sequence()).toEqual([1]);
  });

  /** Two rows, of which the first is being published until `release()`. */
  async function publishing(
    start: (h: OutboxHarness) => Promise<OutboxSweepResult>,
  ): Promise<{ h: OutboxHarness; started: Promise<OutboxSweepResult>; release: () => void }> {
    const h = await outboxHarness();
    await h.write({ n: 1 });
    await h.write({ n: 2 });
    const gate = Promise.withResolvers<void>();
    h.broker.behaviour = () => (h.broker.calls.length === 1 ? gate.promise : undefined);
    const started = start(h);
    await flush();
    expect(h.broker.calls).toHaveLength(1);
    return { h, started, release: gate.resolve };
  }

  it('releases a relay job that waits for a sweep of the application', async () => {
    const { h, started, release } = await publishing((h) => h.service.sweep());
    const scheduled = h.service.sweepOnSchedule();
    h.service.endScheduledSweeps();
    expect((await scheduled).endedBy).toBe('closing');
    expect(h.broker.published).toEqual([]);
    release();
    expect((await started).published).toBe(2);
  });

  it('lets a relay job wait for a sweep of the application until then', async () => {
    const { h, started, release } = await publishing((h) => h.service.sweep());
    const scheduled = h.service.sweepOnSchedule();
    release();
    expect(await scheduled).toBe(await started);
  });

  it.each([
    [false, [1, 2]],
    [true, [1]],
  ])('sweep() goes on after the relay sweep it joined; closing: %s', async (closing, expected) => {
    const { h, started, release } = await publishing((h) => h.service.sweepOnSchedule());
    const asked = h.service.sweep();
    h.service.endScheduledSweeps();
    const closed = closing ? h.service.close() : undefined;
    release();
    expect((await started).endedBy).toBe('closing');
    expect((await asked).endedBy === 'closing').toBe(closing);
    await closed;
    expect(h.broker.sequence()).toEqual(expected);
  });

  it('sweep() shares a relay sweep that runs to its end', async () => {
    const { h, started, release } = await publishing((h) => h.service.sweepOnSchedule());
    const asked = h.service.sweep();
    release();
    expect(await asked).toBe(await started);
    expect(h.broker.sequence()).toEqual([1, 2]);
  });
});

describe('a row that becomes failed logs one line', () => {
  it('logs the row id, topic and attempts once, with no envelope or error text', async () => {
    const { logger, errors } = recordingLogger();
    const h = await outboxHarness({
      options: { relay: { maxAttempts: 1 } },
      logger: () => logger,
    });
    const id = await h.write({ n: 1 });
    h.broker.behaviour = () => Promise.reject(new Error('an unroutable message'));
    await h.sweep();
    expect((await row(h.db, id))!.status).toBe('failed');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe('outbox: a row became failed');
    expect(errors[0]!.metadata).toMatchObject({
      rowId: id,
      topic: 'orders.placed.v1',
      attempts: 1,
    });
    const serialized = JSON.stringify(errors[0]);
    expect(serialized).not.toContain('an unroutable message');
    expect(serialized).not.toContain('envelope');
  });

  it('logs nothing for an outage, which leaves the row pending', async () => {
    const { logger, errors } = recordingLogger();
    const h = await outboxHarness({
      options: { relay: { maxAttempts: 1 } },
      logger: () => logger,
    });
    const id = await h.write({ n: 1 });
    h.broker.behaviour = unavailable;
    await h.sweep();
    expect((await row(h.db, id))!.status).toBe('pending');
    expect(errors).toEqual([]);
  });

  it('logs one line for an undecodable row, naming the row without a topic', async () => {
    const { logger, errors } = recordingLogger();
    const h = await outboxHarness({ logger: () => logger });
    const id = await h.write({ n: 1 });
    // Corrupt the stored envelope so the row cannot be decoded.
    await h.db.getRepository('Outbox').update(id, { envelope: 'not json' });
    await h.sweep();
    expect((await row(h.db, id))!.status).toBe('failed');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.metadata).toMatchObject({ rowId: id, attempts: 0 });
    expect(errors[0]!.metadata).not.toHaveProperty('topic');
  });

  it('a throwing logger does not fail the sweep', async () => {
    const logger = {
      level: 'error',
      fatal: () => {},
      error: () => {
        throw new Error('the logger broke');
      },
      warn: () => {},
      info: () => {},
      debug: () => {},
      trace: () => {},
      child: () => logger,
    } as unknown as ILogger;
    const h = await outboxHarness({
      options: { relay: { maxAttempts: 1 } },
      logger: () => logger,
    });
    const id = await h.write({ n: 1 });
    h.broker.behaviour = () => Promise.reject(new Error('an unroutable message'));
    const result = await h.sweep();
    expect(result.poisoned).toBe(1);
    expect((await row(h.db, id))!.status).toBe('failed');
  });
});

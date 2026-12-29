/**
 * Cache work that follows a transaction: one shared queue where a process
 * outlives its requests, one line per request or transaction where I/O ends with its
 * request. The pieces of one transaction keep the order they were added in,
 * and a piece of one transaction never holds the work of another.
 *
 * @module
 */
/* eslint-disable require-await -- the pieces stand in for async cache writes */
import { describe, expect, it } from 'vitest';
import { SettledWorkQueue } from '../../src/services/settled-work.ts';

interface Gate {
  readonly promise: Promise<void>;
  open: () => void;
}

/** A piece the test holds until it opens the gate. */
function gate(): Gate {
  const held = Promise.withResolvers<void>();
  return { promise: held.promise, open: (): void => held.resolve() };
}

/** Lets every started microtask chain finish. */
async function settle(): Promise<void> {
  for (let n = 0; n < 20; n++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('SettledWorkQueue with separate lines', () => {
  it('a piece that never ends does not hold the work of another transaction', async () => {
    const handed: Promise<unknown>[] = [];
    const queue = new SettledWorkQueue((promise) => {
      handed.push(promise);
    }, true);
    const written: string[] = [];
    const first = gate();
    const transactions: object[] = [{}, {}];

    queue.add(async () => {
      await first.promise;
      written.push('first');
    }, transactions[0]);
    await settle();
    expect(written).toEqual([]);

    queue.add(async () => {
      written.push('second');
    }, transactions[1]);
    await settle();
    // The second transaction's piece ran although the first never ended.
    expect(written).toEqual(['second']);

    first.open();
    await settle();
    expect(written).toEqual(['second', 'first']);
    expect(handed.length).toBe(2);
  });

  it('pieces of one transaction keep their order, also when the first is slow', async () => {
    const queue = new SettledWorkQueue(undefined, true);
    const written: string[] = [];
    const slow = gate();
    const transaction = {};
    queue.add(async () => {
      await slow.promise;
      written.push('slow');
    }, transaction);
    queue.add(async () => {
      written.push('fast');
    }, transaction);
    await settle();
    expect(written).toEqual([]);
    slow.open();
    await settle();
    expect(written).toEqual(['slow', 'fast']);
  });

  it('a waitUntil that throws changes nothing', async () => {
    const queue = new SettledWorkQueue(() => {
      throw new Error('no request to extend');
    }, true);
    const transaction = {};
    const written: string[] = [];
    queue.add(async () => {
      written.push('one');
    }, transaction);
    queue.add(async () => {
      written.push('two');
    }, transaction);
    await settle();
    expect(written).toEqual(['one', 'two']);
  });

  it('a piece without a transaction starts at once', async () => {
    const queue = new SettledWorkQueue(undefined, true);
    const written: string[] = [];
    queue.add(async () => {
      written.push('free');
    });
    await settle();
    expect(written).toEqual(['free']);
  });
});

describe('SettledWorkQueue with one shared queue', () => {
  it('keeps its order over transactions', async () => {
    const queue = new SettledWorkQueue(undefined);
    const written: string[] = [];
    const slow = gate();
    queue.add(async () => {
      await slow.promise;
      written.push('first transaction');
    }, {});
    queue.add(async () => {
      written.push('second transaction');
    }, {});
    await settle();
    // The shared queue waits for the slow piece before the next one runs.
    expect(written).toEqual([]);
    slow.open();
    await settle();
    expect(written).toEqual(['first transaction', 'second transaction']);
  });

  it('a waitUntil that throws changes nothing', async () => {
    const queue = new SettledWorkQueue(() => {
      throw new Error('no request to extend');
    });
    const written: string[] = [];
    queue.add(async () => {
      written.push('one');
    });
    queue.add(async () => {
      written.push('two');
    });
    await settle();
    expect(written).toEqual(['one', 'two']);
  });
});

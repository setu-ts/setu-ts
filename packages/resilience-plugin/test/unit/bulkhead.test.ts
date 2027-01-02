import { describe, expect, it, vi } from 'vitest';
import { Bulkhead, validateBulkheadPolicy } from '../../src/patterns/bulkhead.ts';
import { BulkheadFullError } from '../../src/errors.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const tick = () => Promise.resolve();

it('ignores an abort callback already queued when the waiter was admitted', async () => {
  const bulkhead = new Bulkhead({ maxConcurrent: 1, maxQueue: 1 });
  const first = deferred<string>();
  const held = bulkhead.run(() => first.promise);
  const controller = new AbortController();
  let dispatched: EventListener | undefined;
  const signal = new Proxy(controller.signal, {
    get(target, key) {
      if (key === 'addEventListener') {
        return (type: string, listener: EventListener, options: AddEventListenerOptions) => {
          if (type === 'abort') {
            dispatched = listener;
          }
          target.addEventListener(type, listener, options);
        };
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  let calls = 0;
  const waiting = bulkhead.run(() => {
    calls++;
    return Promise.resolve('admitted');
  }, signal);
  first.resolve('finished');
  await held;
  expect(await waiting).toBe('admitted');
  controller.abort(new Error('late cancellation'));
  dispatched!(new Event('abort'));
  expect(calls).toBe(1);
  expect(bulkhead.active).toBe(0);
  expect(await bulkhead.run(() => Promise.resolve('next'))).toBe('next');
});

async function expectReject(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
}

describe('validateBulkheadPolicy', () => {
  it.each([0, -1, 1.5, NaN, -Infinity])('refuses maxConcurrent %s', (maxConcurrent) => {
    expect(() => validateBulkheadPolicy({ maxConcurrent }, 'bulkhead')).toThrow(
      new RangeError('bulkhead: maxConcurrent must be a safe integer of at least 1, or Infinity'),
    );
  });

  it.each([1, Infinity])('accepts maxConcurrent %s', (maxConcurrent) => {
    expect(() => validateBulkheadPolicy({ maxConcurrent }, 'bulkhead')).not.toThrow();
  });

  it.each([-1, 1.5, NaN])('refuses maxQueue %s', (maxQueue) => {
    expect(() => validateBulkheadPolicy({ maxConcurrent: 1, maxQueue }, 'bulkhead')).toThrow(
      new RangeError('bulkhead: maxQueue must be a safe integer of at least 0, or Infinity'),
    );
  });

  it.each([0, Infinity])('accepts maxQueue %s', (maxQueue) => {
    expect(() => validateBulkheadPolicy({ maxConcurrent: 1, maxQueue }, 'bulkhead')).not.toThrow();
  });

  it('accepts an absent maxQueue', () => {
    expect(() => validateBulkheadPolicy({ maxConcurrent: 1 }, 'bulkhead')).not.toThrow();
  });

  it('returns a copy of the policy, not the input object', () => {
    const input = { maxConcurrent: 2, maxQueue: 3 };
    const returned = validateBulkheadPolicy(input, 'bulkhead');
    expect(returned).not.toBe(input);
    expect(returned).toEqual({ maxConcurrent: 2, maxQueue: 3 });
    expect(Object.isFrozen(returned)).toBe(true);
  });
});

describe('Bulkhead policy validation', () => {
  it('reads each field once and enforces the first-read value', async () => {
    let maxConcurrentReads = 0;
    let maxQueueReads = 0;
    const policy = {
      get maxConcurrent(): number {
        maxConcurrentReads++;
        return maxConcurrentReads === 1 ? 1 : 0;
      },
      get maxQueue(): number {
        maxQueueReads++;
        return 0;
      },
    };
    const b = new Bulkhead(policy);
    expect(maxConcurrentReads).toBe(1);
    expect(maxQueueReads).toBe(1);

    // The enforced limit is the first-read value (1): a second concurrent call
    // is shed, not admitted under the 0 the getter would now return.
    const d1 = deferred<string>();
    const held = b.run(() => d1.promise);
    const err = await expectReject(b.run(() => Promise.resolve('x')));
    expect(err instanceof BulkheadFullError).toBe(true);
    d1.resolve('done');
    expect(await held).toBe('done');
  });
});

describe('Bulkhead', () => {
  it('runs a call and returns to zero in-flight after it settles', async () => {
    const b = new Bulkhead({ maxConcurrent: 1 });
    const result = await b.run(() => Promise.resolve('ok'));
    expect(result).toBe('ok');
    expect(b.active).toBe(0);
  });

  it('runs up to maxConcurrent concurrently, queues the next, and sheds overflow', async () => {
    const b = new Bulkhead({ maxConcurrent: 2, maxQueue: 1 });
    const d1 = deferred<string>();
    const d2 = deferred<string>();
    const d3 = deferred<string>();

    const p1 = b.run(() => d1.promise);
    const p2 = b.run(() => d2.promise);
    expect(b.active).toBe(2);

    const p3 = b.run(() => d3.promise); // queued (queue length now 1)

    // Concurrency saturated AND queue full → overflow is shed.
    const err = await expectReject(b.run(() => Promise.resolve('overflow')));
    expect(err instanceof BulkheadFullError).toBe(true);

    // Free a slot → the queued call is promoted into it.
    d1.resolve('a');
    expect(await p1).toBe('a');
    await tick;

    d3.resolve('c');
    expect(await p3).toBe('c');
    d2.resolve('b');
    expect(await p2).toBe('b');

    await Promise.all([p1, p2, p3]);
    expect(b.active).toBe(0);
  });

  it('sheds immediately when maxQueue defaults to 0', async () => {
    const b = new Bulkhead({ maxConcurrent: 1 });
    const d1 = deferred<string>();
    const p1 = b.run(() => d1.promise);
    expect(b.active).toBe(1);

    const err = await expectReject(b.run(() => Promise.resolve('x')));
    expect(err instanceof BulkheadFullError).toBe(true);

    d1.resolve('done');
    expect(await p1).toBe('done');
    expect(b.active).toBe(0);
  });
});

describe('Bulkhead cancellation', () => {
  it('rejects without queueing when the signal is already aborted', async () => {
    const bulkhead = new Bulkhead({ maxConcurrent: 1, maxQueue: 1 });
    const controller = new AbortController();
    const reason = new Error('cancelled before start');
    controller.abort(reason);
    let calls = 0;

    let caught: unknown;
    try {
      await bulkhead.run(() => {
        calls++;
        return Promise.resolve('x');
      }, controller.signal);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(reason);
    expect(calls).toBe(0);
    expect(bulkhead.active).toBe(0);
  });

  it('rejects a queued waiter on abort and never runs its protected call', async () => {
    const bulkhead = new Bulkhead({ maxConcurrent: 1, maxQueue: 2 });
    const gate = Promise.withResolvers<string>();
    let queuedCalls = 0;

    // Occupy the only slot.
    const holder = bulkhead.run(() => gate.promise);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bulkhead.active).toBe(1);

    const controller = new AbortController();
    const queued = bulkhead.run(() => {
      queuedCalls++;
      return Promise.resolve('should never run');
    }, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bulkhead.queued).toBe(1);

    const reason = new Error('caller went away');
    controller.abort(reason);

    let caught: unknown;
    try {
      await queued;
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(reason);
    // The defect this closes: a cancelled waiter used to keep its queue slot
    // and eventually execute.
    expect(queuedCalls).toBe(0);
    expect(bulkhead.queued).toBe(0);

    gate.resolve('done');
    await holder;
    expect(bulkhead.active).toBe(0);
  });

  it('frees queue depth immediately so a later waiter is admitted', async () => {
    const bulkhead = new Bulkhead({ maxConcurrent: 1, maxQueue: 1 });
    const gate = Promise.withResolvers<string>();
    const holder = bulkhead.run(() => gate.promise);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const controller = new AbortController();
    const abandoned = bulkhead.run(() => Promise.resolve('a'), controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bulkhead.queued).toBe(1);

    controller.abort(new Error('gone'));
    await expect(abandoned).rejects.toThrow('gone');

    // Depth was released synchronously, so this does NOT hit BulkheadFullError.
    const admitted = bulkhead.run(() => Promise.resolve('b'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bulkhead.queued).toBe(1);

    gate.resolve('done');
    await holder;
    expect(await admitted).toBe('b');
  });

  it('hands the protected call a live signal when none is supplied', async () => {
    const bulkhead = new Bulkhead({ maxConcurrent: 1 });
    let seen: boolean | undefined;
    await bulkhead.run((signal) => {
      seen = signal.aborted;
      return Promise.resolve('ok');
    });
    expect(seen).toBe(false);
  });
});

describe('Bulkhead keep-alive', () => {
  it('hands each admitted call to keepAlive, and the handed promise settles only after the slot is free', async () => {
    const handed: Promise<unknown>[] = [];
    const bulkhead = new Bulkhead({ maxConcurrent: 1, maxQueue: 1 }, (work) => {
      handed.push(work);
    });
    const gate = deferred<string>();
    const held = bulkhead.run(() => gate.promise);
    const queued = bulkhead.run(() => Promise.resolve('admitted'));
    await tick();
    expect(handed.length).toBe(2);
    let settled = 0;
    void handed[1]!.then(
      () => {
        settled++;
      },
      () => {
        settled++;
      },
    );
    // The queued call has not been admitted: its handed promise is still pending.
    expect(bulkhead.queued).toBe(1);
    expect(settled).toBe(0);
    gate.resolve('done');
    expect(await held).toBe('done');
    expect(await queued).toBe('admitted');
    expect(settled).toBe(1);
  });

  it('a refused call rejects with the same error object and nothing is handed over', async () => {
    const handed: Promise<unknown>[] = [];
    const bulkhead = new Bulkhead({ maxConcurrent: 1 }, (work) => {
      handed.push(work);
    });
    const gate = deferred<string>();
    const held = bulkhead.run(() => gate.promise);
    await expect(bulkhead.run(() => Promise.resolve('x'))).rejects.toThrow(BulkheadFullError);
    // Only the admitted call was handed over; the refused one contributed nothing.
    expect(handed.length).toBe(1);
    gate.resolve('done');
    await held;
  });

  it('a keepAlive that throws changes nothing for the caller', async () => {
    const bulkhead = new Bulkhead({ maxConcurrent: 1, maxQueue: 1 }, () => {
      throw new Error('no request to extend');
    });
    const gate = deferred<string>();
    const held = bulkhead.run(() => gate.promise);
    const queued = bulkhead.run(() => Promise.resolve('admitted'));
    gate.resolve('done');
    expect(await held).toBe('done');
    expect(await queued).toBe('admitted');
    expect(bulkhead.active).toBe(0);
  });

  it('without keepAlive every call runs as before', async () => {
    const bulkhead = new Bulkhead({ maxConcurrent: 1, maxQueue: 1 });
    const gate = deferred<string>();
    const held = bulkhead.run(() => gate.promise);
    const queued = bulkhead.run(() => Promise.resolve('admitted'));
    await expect(bulkhead.run(() => Promise.resolve('overflow'))).rejects.toThrow(
      BulkheadFullError,
    );
    gate.resolve('done');
    expect(await held).toBe('done');
    expect(await queued).toBe('admitted');
    expect(bulkhead.active).toBe(0);
  });

  it('leaves no unhandled rejection behind', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const handed: Promise<unknown>[] = [];
      const bulkhead = new Bulkhead({ maxConcurrent: 1, maxQueue: 1 }, (work) => {
        // The real wiring absorbs the rejection; the test does the same.
        void work.then(
          () => {},
          () => {},
        );
        handed.push(work);
      });
      const gate = deferred<string>();
      const held = bulkhead.run(() => gate.promise);
      const failing = bulkhead.run(() => Promise.reject(new Error('call failed')));
      gate.resolve('done');
      await held;
      await expect(failing).rejects.toThrow('call failed');
      expect(handed.length).toBe(2);
      // Let every settlement reach the process before judging.
      for (let n = 0; n < 20; n++) await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('Bulkhead request hold', () => {
  /** A bulkhead of one slot whose holds are counted. */
  function held(): { bulkhead: Bulkhead; open: () => number; taken: () => number } {
    let open = 0;
    let taken = 0;
    const bulkhead = new Bulkhead({ maxConcurrent: 1, maxQueue: 1 }, undefined, () => {
      open++;
      taken++;
      return () => {
        open--;
      };
    });
    return { bulkhead, open: () => open, taken: () => taken };
  }

  it('holds the request while a call waits and ends the hold once the slot is granted', async () => {
    const { bulkhead, open, taken } = held();
    const first = deferred<string>();
    const second = deferred<string>();
    const running = bulkhead.run(() => first.promise);
    const waiting = bulkhead.run(() => second.promise);
    expect(open()).toBe(1);
    first.resolve('one');
    expect(await running).toBe('one');
    await tick();
    // The waiting call runs now, on its own work.
    expect(bulkhead.active).toBe(1);
    expect(open()).toBe(0);
    second.resolve('two');
    expect(await waiting).toBe('two');
    expect(taken()).toBe(1);
  });

  it('ends the hold when the waiting call is aborted', async () => {
    const { bulkhead, open } = held();
    const gate = deferred<string>();
    const running = bulkhead.run(() => gate.promise);
    const controller = new AbortController();
    const waiting = bulkhead.run(() => Promise.resolve('never'), controller.signal);
    expect(open()).toBe(1);
    controller.abort(new Error('client left'));
    await expect(waiting).rejects.toThrow('client left');
    expect(open()).toBe(0);
    gate.resolve('done');
    await running;
  });

  it('takes no hold for a call that runs or is refused at once', async () => {
    const { bulkhead, open, taken } = held();
    const gate = deferred<string>();
    const running = bulkhead.run(() => gate.promise);
    expect(taken()).toBe(0);
    const waiting = bulkhead.run(() => Promise.resolve('two'));
    await expect(bulkhead.run(() => Promise.resolve('x'))).rejects.toThrow(BulkheadFullError);
    expect(taken()).toBe(1);
    gate.resolve('one');
    await Promise.all([running, waiting]);
    expect(open()).toBe(0);
  });
});

describe('Bulkhead slot hand-over', () => {
  /** What the plugin passes on Cloudflare Workers; elsewhere it passes nothing. */
  const onWorkers = (): (() => void) => () => {};

  /**
   * Fills the one slot, queues one call, ends the first and lets a further call
   * arrive `turns` turns later. Returns the highest number of calls at once.
   */
  async function peakWithArrivalAfter(turns: number): Promise<number> {
    const bulkhead = new Bulkhead({ maxConcurrent: 1, maxQueue: 5 });
    const gate = deferred<void>();
    let running = 0;
    let peak = 0;
    const job = (until?: Promise<void>) => async () => {
      peak = Math.max(peak, ++running);
      await (until ?? new Promise((resolve) => setTimeout(resolve, 0)));
      running--;
    };
    const calls = [bulkhead.run(job(gate.promise)), bulkhead.run(job())];
    gate.resolve();
    for (let turn = 0; turn < turns; turn++) await tick();
    calls.push(bulkhead.run(job()));
    await Promise.all(calls);
    expect([bulkhead.active, bulkhead.queued]).toEqual([0, 0]);
    return peak;
  }

  it('stays at the limit when a call arrives before the woken one starts', async () => {
    const peaks: number[] = [];
    for (let turns = 0; turns < 12; turns++) peaks.push(await peakWithArrivalAfter(turns));
    expect(peaks).toEqual(Array.from({ length: 12 }, () => 1));
  });

  it('passes the slot on when the woken call is aborted before it starts', async () => {
    const bulkhead = new Bulkhead({ maxConcurrent: 1, maxQueue: 2 });
    const controller = new AbortController();
    const order: string[] = [];
    // The abort lands after the wake-up: the first call's slot has moved on when
    // the waiter detaches its listener, and the waiter has not started yet.
    const signal = new Proxy(controller.signal, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]): unknown => {
          const result: unknown = Reflect.apply(value, target, args);
          if (key === 'removeEventListener') controller.abort(new Error('client left'));
          return result;
        };
      },
    });
    const gate = deferred<void>();
    const first = bulkhead.run(() => gate.promise);
    const aborted = bulkhead.run(() => Promise.resolve(order.push('aborted')), signal);
    const next = bulkhead.run(() => Promise.resolve(order.push('next')));
    const refused = expectReject(aborted);
    gate.resolve();
    await first;
    expect(await refused).toEqual(new Error('client left'));
    await next;
    expect(order).toEqual(['next']);
    expect([bulkhead.active, bulkhead.queued]).toEqual([0, 0]);
  });

  it.each([
    ['off Workers', undefined],
    ['on Workers', onWorkers],
  ])('is empty again after success, failure and abort (%s)', async (_name, holdRequest) => {
    const handed: Promise<unknown>[] = [];
    const bulkhead = new Bulkhead(
      { maxConcurrent: 1, maxQueue: 3 },
      (work) => void handed.push(work.catch(() => {})),
      holdRequest,
    );
    const controller = new AbortController();
    const results = Promise.allSettled([
      bulkhead.run(() => Promise.resolve('ok')),
      bulkhead.run(() => Promise.reject(new Error('failed'))),
      bulkhead.run(() => Promise.resolve('never'), controller.signal),
      bulkhead.run(() => Promise.resolve('last')),
    ]);
    expect([bulkhead.active, bulkhead.queued]).toEqual([1, 3]);
    controller.abort(new Error('client left'));
    expect((await results).map((result) => result.status)).toEqual([
      'fulfilled',
      'rejected',
      'rejected',
      'fulfilled',
    ]);
    await Promise.all(handed);
    expect(handed).toHaveLength(4);
    expect([bulkhead.active, bulkhead.queued]).toEqual([0, 0]);
  });

  it('on Workers wakes every waiting call in order and stays at the limit', async () => {
    const bulkhead = new Bulkhead({ maxConcurrent: 2, maxQueue: 9 }, undefined, onWorkers);
    const order: number[] = [];
    let running = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 9 }, (_, index) =>
        bulkhead.run(async () => {
          order.push(index);
          peak = Math.max(peak, ++running);
          await new Promise((resolve) => setTimeout(resolve, 0));
          running--;
        }),
      ),
    );
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(peak).toBe(2);
    expect([bulkhead.active, bulkhead.queued]).toEqual([0, 0]);
  });

  it.each(['synchronous', 'asynchronous'] as const)(
    'does not admit extra calls while queued callers and %s failures share a slot',
    async (mode) => {
      const bulkhead = new Bulkhead({ maxConcurrent: 1, maxQueue: 2 }, undefined, onWorkers);
      const gate = deferred<void>();
      const running = bulkhead.run(() => gate.promise);
      const waiting = [
        bulkhead.run(() => Promise.resolve()),
        bulkhead.run(() => Promise.resolve()),
      ];
      const failure = new Error('job failed');
      const failedCall = (): Promise<void> => {
        if (mode === 'synchronous') throw failure;
        return Promise.reject(failure);
      };
      const arriving = gate.promise.then(() =>
        Promise.all(Array.from({ length: 100 }, () => expectReject(bulkhead.run(failedCall)))),
      );
      gate.resolve();
      const failures = await arriving;
      await Promise.all([running, ...waiting]);
      expect(failures.filter((error) => error === failure)).toHaveLength(1);
      expect(failures.filter((error) => error instanceof BulkheadFullError)).toHaveLength(99);
    },
  );

  describe('on Workers, calls told of a free slot', () => {
    /** One slot and one place: A runs, B waits, and `told` runs once B is told. */
    function toldCall(told: (bulkhead: Bulkhead) => void, signal?: AbortSignal) {
      const bulkhead = new Bulkhead({ maxConcurrent: 1, maxQueue: 1 }, undefined, onWorkers);
      const gate = deferred<void>();
      const a = bulkhead.run(() => gate.promise);
      const b = bulkhead.run(() => Promise.resolve('b'), signal);
      // Runs after the slot was freed and before B looks at it.
      void gate.promise.then(() => told(bulkhead));
      gate.resolve();
      return { bulkhead, a, b };
    }

    it('keep their place when a new call takes the slot, and then queue again', async () => {
      const seen: unknown[] = [];
      const c = deferred<void>();
      const { bulkhead, a, b } = toldCall((it) => {
        seen.push([it.active, it.queued]);
        void it.run(() => c.promise);
        seen.push([it.active, it.queued]);
        it.run(() => Promise.resolve()).catch((error: unknown) => seen.push(error));
      });
      await a;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(seen).toEqual([[0, 1], [1, 1], expect.any(BulkheadFullError)]);
      expect([bulkhead.active, bulkhead.queued]).toEqual([1, 1]);
      c.resolve();
      expect(await b).toBe('b');
      expect([bulkhead.active, bulkhead.queued]).toEqual([0, 0]);
    });

    it('leave the count when they take the slot', async () => {
      const { bulkhead, b } = toldCall(() => {});
      expect(await b).toBe('b');
      expect([bulkhead.active, bulkhead.queued]).toEqual([0, 0]);
    });

    it.each([false, true])(
      'leave the count when aborted before they look (slot taken: %s)',
      async (taken) => {
        const controller = new AbortController();
        const c = deferred<void>();
        const { bulkhead, b } = toldCall((it) => {
          if (taken) void it.run(() => c.promise);
          controller.abort(new Error('left'));
        }, controller.signal);
        await expect(b).rejects.toThrow('left');
        expect([bulkhead.active, bulkhead.queued]).toEqual([taken ? 1 : 0, 0]);
        const d = bulkhead.run(() => Promise.resolve('d'));
        c.resolve();
        expect(await d).toBe('d');
        expect([bulkhead.active, bulkhead.queued]).toEqual([0, 0]);
      },
    );

    it('hold a place only for a while when their request has ended', async () => {
      const bulkhead = new Bulkhead({ maxConcurrent: 1, maxQueue: 1 }, undefined, onWorkers);
      const gate = deferred<void>();
      const a = bulkhead.run(() => gate.promise);
      // Workers drops the continuations of a request that has ended.
      vi.stubGlobal(
        'Promise',
        class<T> extends Promise<T> {
          constructor(executor: (resolve: () => void, reject: () => void) => void) {
            super(() => {});
            executor(
              () => {},
              () => {},
            );
          }
        },
      );
      try {
        void bulkhead.run(() => Promise.resolve('gone'));
      } finally {
        vi.unstubAllGlobals();
      }
      gate.resolve();
      await a;
      expect([bulkhead.active, bulkhead.queued]).toEqual([0, 1]);
      const c = deferred<string>();
      const running = bulkhead.run(() => c.promise);
      await expect(bulkhead.run(() => Promise.resolve('d'))).rejects.toThrow(BulkheadFullError);
      c.resolve('c');
      expect(await running).toBe('c');
      expect([bulkhead.active, bulkhead.queued]).toEqual([0, 0]);
      const e = deferred<string>();
      const next = [bulkhead.run(() => e.promise), bulkhead.run(() => Promise.resolve('f'))];
      e.resolve('e');
      expect(await Promise.all(next)).toEqual(['e', 'f']);
    });

    it('never pass maxQueue while calls keep arriving', async () => {
      const bulkhead = new Bulkhead({ maxConcurrent: 1, maxQueue: 1 }, undefined, onWorkers);
      let left = 30;
      let peak = 0;
      let refused = 0;
      const calls: Promise<unknown>[] = [];
      const add = (): void => {
        const gate = deferred<void>();
        calls.push(
          bulkhead
            .run(() => {
              setTimeout(gate.resolve, 0);
              return gate.promise;
            })
            .catch(() => void refused++),
        );
        void gate.promise.then(() => {
          if (left-- > 0) for (const next of [add, add]) next();
          peak = Math.max(peak, bulkhead.queued);
        });
      };
      add();
      add();
      await vi.waitFor(() => expect([left <= 0, bulkhead.active]).toEqual([true, 0]));
      await Promise.all(calls);
      expect(peak).toBe(1);
      expect(refused).toBeGreaterThan(0);
      expect(bulkhead.queued).toBe(0);
    });
  });

  it.each([
    [1, 1],
    [2, 3],
    [4, 8],
  ])(
    'on Workers keeps to %i running and %i waiting calls whenever new calls arrive',
    async (maxConcurrent, maxQueue) => {
      const ticks = async (count: number): Promise<void> => {
        for (let n = 0; n < count; n++) await tick();
      };
      for (let arrival = 0; arrival < 8; arrival++) {
        const bulkhead = new Bulkhead({ maxConcurrent, maxQueue }, undefined, onWorkers);
        const open: (() => void)[] = [];
        // Accepted calls that have not finished, counted outside the bulkhead.
        let held = 0;
        const settled: Promise<unknown>[] = [];
        const callAll = (): void => {
          for (let n = 0; n < maxConcurrent + maxQueue; n++) {
            held++;
            // Every third call waits for its gate; the others end at once.
            const body =
              n % 3 === 0
                ? () => new Promise<void>((resolve) => open.push(resolve))
                : () => Promise.resolve();
            const leave = (): void => void held--;
            settled.push(bulkhead.run(body).then(leave, leave));
          }
        };
        let peak = 0;
        for (let round = 0; round < 60; round++) {
          for (const resolve of open.splice(0)) resolve();
          await ticks(arrival);
          callAll();
          peak = Math.max(peak, bulkhead.active + bulkhead.queued);
          await ticks(20);
          peak = Math.max(peak, held, bulkhead.active + bulkhead.queued);
        }
        expect([arrival, peak]).toEqual([arrival, maxConcurrent + maxQueue]);
        while (held > 0) {
          for (const resolve of open.splice(0)) resolve();
          await tick();
        }
        await Promise.all(settled);
        expect([bulkhead.active, bulkhead.queued]).toEqual([0, 0]);
      }
    },
  );

  it('on Workers a waiting call whose request has ended keeps no slot', async () => {
    const bulkhead = new Bulkhead({ maxConcurrent: 1, maxQueue: 1 }, undefined, onWorkers);
    const gate = deferred<void>();
    const first = bulkhead.run(() => gate.promise);
    // Workers drops the continuations of a request that has ended: waking the
    // waiter then does nothing. A promise that ignores its settlement does the same.
    let ran = false;
    vi.stubGlobal(
      'Promise',
      class<T> extends Promise<T> {
        constructor(
          executor: (resolve: (value: T) => void, reject: (reason: unknown) => void) => void,
        ) {
          super(() => {});
          executor(
            () => {},
            () => {},
          );
        }
      },
    );
    try {
      void bulkhead.run(() => {
        ran = true;
        return first;
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(bulkhead.queued).toBe(1);
    gate.resolve();
    await first;
    expect(await bulkhead.run(() => Promise.resolve('later'))).toBe('later');
    expect(await bulkhead.run(() => Promise.resolve('later still'))).toBe('later still');
    expect(ran).toBe(false);
    expect([bulkhead.active, bulkhead.queued]).toEqual([0, 0]);
  });
});

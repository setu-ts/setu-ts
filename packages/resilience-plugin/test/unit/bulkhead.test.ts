import { describe, expect, it } from 'vitest';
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

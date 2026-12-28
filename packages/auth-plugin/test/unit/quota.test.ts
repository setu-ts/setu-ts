/* eslint-disable require-await -- Test doubles preserve asynchronous provider and service contracts. */
import { describe, expect, it, vi } from 'vitest';
import { createQuota, MemoryQuotaStore, QuotaExceededError } from '../../src/index.ts';
import type { IQuotaStore, QuotaOptions } from '../../src/index.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

function setup(overrides: Partial<QuotaOptions> = {}) {
  const runtime = createFakeRuntime(Date.UTC(2026, 0, 31, 23, 59, 59, 999));
  const store = new MemoryQuotaStore(runtime);
  const options = {
    name: 'spend',
    limit: 10,
    window: 'utc-day' as const,
    store,
    runtime,
    ...overrides,
  };
  return { quota: createQuota(options), runtime, store, options };
}

describe('createQuota', () => {
  it.each(['', 1, null])('V12-134 refuses invalid message %j before storing', (message) => {
    expect(() => setup({ message: message as string })).toThrow(
      'Quota message must be a non-empty string',
    );
  });
  it.each(['utc-day', 'utc-month', 1000] as const)(
    'M139c reads settled usage and a new %s window without charging',
    async (window) => {
      const { quota, runtime, store } = setup({ limit: 100, window });
      const reserve = vi.spyOn(store, 'reserve');
      await quota.settle(await quota.reserve('tenant', 40), 30);
      const end = window === 1000 ? Math.ceil(runtime.now() / 1000) * 1000 : Date.UTC(2026, 1, 1);
      expect(await quota.usage('tenant')).toEqual({
        used: 30,
        limit: 100,
        remaining: 70,
        windowEndsAt: end,
      });
      expect(await quota.usage('other')).toMatchObject({ used: 0, remaining: 100 });
      expect(await quota.usage('tenant')).toMatchObject({ used: 30 });
      expect(reserve).toHaveBeenCalledOnce();
      runtime.setNow(end);
      expect(await quota.usage('tenant')).toMatchObject({ used: 0, remaining: 100 });
    },
  );
  it('M139c resolves callback limits, clamps remaining and shares policy/key storage', async () => {
    let limit: number | undefined = 100;
    const callback = vi.fn((key: string) => {
      expect(key).toBe('tenant');
      return Promise.resolve(limit);
    });
    const { quota, options } = setup({ limit: callback });
    await quota.reserve('tenant', 40);
    limit = 10;
    expect(await quota.usage('tenant')).toMatchObject({ used: 40, limit: 10, remaining: 0 });
    limit = undefined;
    expect(await quota.usage('tenant')).toMatchObject({
      used: 40,
      limit: undefined,
      remaining: undefined,
    });
    expect(callback).toHaveBeenCalledTimes(3);
    expect(await createQuota({ ...options, name: 'other' }).usage('tenant')).toMatchObject({
      used: 0,
    });
    limit = -1;
    await expect(quota.usage('tenant')).rejects.toThrow(TypeError);
    const error = new Error('limit lookup failed');
    await expect(
      createQuota({ ...options, limit: () => Promise.reject(error) }).usage('tenant'),
    ).rejects.toBe(error);
  });
  it('M139c uses one key refusal table through reserve and usage before storage', async () => {
    const { quota, store } = setup();
    const read = vi.spyOn(store, 'read');
    const reserve = vi.spyOn(store, 'reserve');
    for (const key of ['', 'x'.repeat(513), 'é'.repeat(257), '\ud800', null, 1]) {
      for (const call of [() => quota.reserve(key as string, 0), () => quota.usage(key as string)])
        await expect(call()).rejects.toThrow(
          'Quota key must be well-formed, non-empty and at most 512 UTF-8 bytes',
        );
    }
    expect(read).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    await quota.reserve('é'.repeat(256), 1);
    expect(await quota.usage('é'.repeat(256))).toMatchObject({ used: 1 });
  });
  it('admits at the boundary, refuses above it, and freezes receipts', async () => {
    const { quota } = setup();
    const receipt = await quota.reserve('tenant', 10);
    expect(receipt).toEqual({ key: 'tenant', amount: 10, windowId: '2026-01-31' });
    expect(Object.isFrozen(receipt)).toBe(true);
    await expect(quota.reserve('tenant', 1)).rejects.toMatchObject({
      name: 'QuotaExceededError',
      policyName: 'spend',
      retryAfterSeconds: 1,
    });
    await expect(quota.reserve('other', 10)).resolves.toMatchObject({ amount: 10 });
  });

  it('refunds, adds extra usage and settles/releases only once, including concurrently', async () => {
    const { quota } = setup();
    const receipt = await quota.reserve('tenant', 8);
    await Promise.all([quota.settle(receipt, 4), quota.release(receipt)]);
    const extra = await quota.reserve('tenant', 6);
    await quota.settle(extra, 8);
    await expect(quota.reserve('tenant', 0)).rejects.toBeInstanceOf(QuotaExceededError);
    await quota.release(extra);
    await expect(quota.reserve('tenant', 1)).rejects.toBeInstanceOf(QuotaExceededError);
  });

  it('release makes the held units available again', async () => {
    const { quota } = setup();
    await quota.release(await quota.reserve('tenant', 10));
    await expect(quota.reserve('tenant', 10)).resolves.toMatchObject({ amount: 10 });
  });

  it('refuses forged and foreign reservations without touching storage (O4)', async () => {
    const adjust = vi.fn<IQuotaStore['adjust']>().mockResolvedValue();
    const { quota, options } = setup();
    const foreign = await quota.reserve('tenant', 10);
    const other = createQuota({
      ...options,
      store: { read: vi.fn().mockResolvedValue(0), reserve: vi.fn(), adjust },
    });
    for (const receipt of [
      foreign,
      { ...foreign },
      Object.freeze({ key: 'tenant', windowId: '2026-01-31', amount: 100 }),
    ]) {
      await expect(other.settle(receipt, 0)).rejects.toThrow(TypeError);
      await expect(other.release(receipt)).rejects.toThrow(TypeError);
    }
    expect(adjust).not.toHaveBeenCalled();
  });

  it.each([NaN, Infinity, -Infinity, -1, 0.5, 2 ** 53, 2 ** 53 + 2])(
    'refuses hostile units %s before the store (O3)',
    async (amount) => {
      const { options } = setup();
      const reserve = vi
        .fn<IQuotaStore['reserve']>()
        .mockResolvedValue({ admitted: true, used: 0 });
      const adjust = vi.fn<IQuotaStore['adjust']>().mockResolvedValue();
      const quota = createQuota({
        ...options,
        store: { read: vi.fn().mockResolvedValue(0), reserve, adjust },
      });
      await expect(quota.reserve('tenant', amount)).rejects.toThrow(TypeError);
      expect(reserve).not.toHaveBeenCalled();
      const receipt = await quota.reserve('tenant', 1);
      await expect(quota.settle(receipt, amount)).rejects.toThrow(TypeError);
      expect(adjust).not.toHaveBeenCalled();
      expect(() => createQuota({ ...options, limit: amount })).toThrow(TypeError);
      reserve.mockClear();
      await expect(
        createQuota({
          ...options,
          store: { read: vi.fn().mockResolvedValue(0), reserve, adjust },
          limit: () => amount,
        }).reserve('tenant', 1),
      ).rejects.toThrow(TypeError);
      expect(reserve).not.toHaveBeenCalled();
    },
  );

  it('bounds keys in UTF-8 bytes (O7)', async () => {
    const { quota } = setup();
    for (const key of ['', 'x'.repeat(513), 'é'.repeat(257), '\uD800'])
      await expect(quota.reserve(key, 0)).rejects.toThrow(TypeError);
    await expect(quota.reserve('é'.repeat(256), 0)).resolves.toMatchObject({ amount: 0 });
  });

  it('propagates throwing/rejecting callbacks without reserving and records unlimited usage', async () => {
    const { options } = setup();
    const reserve = vi.fn<IQuotaStore['reserve']>().mockResolvedValue({ admitted: true, used: 1 });
    const adjust = vi.fn<IQuotaStore['adjust']>().mockResolvedValue();
    const fault = new Error('limit unavailable');
    for (const limit of [
      () => {
        throw fault;
      },
      () => Promise.reject(fault),
    ]) {
      await expect(
        createQuota({
          ...options,
          store: { read: vi.fn().mockResolvedValue(0), reserve, adjust },
          limit,
        }).reserve('tenant', 1),
      ).rejects.toBe(fault);
    }
    expect(reserve).not.toHaveBeenCalled();
    const quota = createQuota({
      ...options,
      store: { read: vi.fn().mockResolvedValue(0), reserve, adjust },
      limit: async (key) => {
        expect(key).toBe('tenant');
        return undefined;
      },
    });
    const receipt = await quota.reserve('tenant', 1);
    expect(reserve.mock.calls[0]?.[3]).toBeUndefined();
    await quota.settle(receipt, 3);
    expect(adjust).toHaveBeenCalledWith(
      'spend:tenant',
      '2026-01-31',
      2,
      Date.UTC(2026, 1, 2),
      expect.any(String),
    );
  });

  it.each(['utc-day', 'utc-month', 1000] as const)(
    'keeps settlement in the reserved %s window across its boundary',
    async (window) => {
      const { options, runtime, store } = setup({ window });
      const adjust = vi.spyOn(store, 'adjust');
      const quota = createQuota(options);
      const receipt = await quota.reserve('tenant', 10);
      runtime.setNow(Date.UTC(2026, 1, 1));
      const next = await quota.reserve('tenant', 10);
      expect(next.windowId).not.toBe(receipt.windowId);
      expect(next.windowId).toBe(
        window === 'utc-day'
          ? '2026-02-01'
          : window === 'utc-month'
            ? '2026-02'
            : String(Math.floor(runtime.now() / 1000)),
      );
      await quota.release(receipt);
      expect(adjust.mock.calls[0]?.[1]).toBe(receipt.windowId);
      await expect(quota.reserve('tenant', 1)).rejects.toBeInstanceOf(QuotaExceededError);
    },
  );

  it('isolates named policies sharing one store', async () => {
    const { quota, options } = setup();
    await quota.reserve('tenant', 10);
    await expect(
      createQuota({ ...options, name: 'other' }).reserve('tenant', 10),
    ).resolves.toBeDefined();
  });

  describe('settling a receipt', () => {
    /** A quota whose store admits every reservation and answers `adjust` through the double. */
    function withAdjust(adjust: IQuotaStore['adjust']) {
      const { options } = setup();
      return createQuota({
        ...options,
        store: {
          read: vi.fn<IQuotaStore['read']>().mockResolvedValue(0),
          reserve: vi.fn<IQuotaStore['reserve']>().mockResolvedValue({ admitted: true, used: 0 }),
          adjust,
        },
      });
    }

    it('retries a failed settlement with the same adjustment id', async () => {
      const adjust = vi
        .fn<IQuotaStore['adjust']>()
        .mockRejectedValueOnce(new Error('answer lost'))
        .mockResolvedValue(undefined);
      const quota = withAdjust(adjust);
      const receipt = await quota.reserve('tenant', 10);
      await expect(quota.settle(receipt, 4)).rejects.toThrow('answer lost');
      await expect(quota.settle(receipt, 4)).resolves.toBeUndefined();
      expect(adjust).toHaveBeenCalledTimes(2);
      expect(adjust.mock.calls[1]).toEqual(adjust.mock.calls[0]);
    });

    it('counts a settlement once when the store applied it and the answer was lost', async () => {
      const { options, store } = setup();
      let loseAnswer = true;
      const calls: number[] = [];
      // The wrapper applies the adjustment and then fails, as a connection does that drops
      // after Redis ran the script. A retry that carried no id would charge the delta twice.
      const quota = createQuota({
        ...options,
        store: {
          read: (key, windowId) => store.read(key, windowId),
          reserve: (...args) => store.reserve(...args),
          adjust: async (...args) => {
            calls.push(args[2]);
            await store.adjust(...args);
            if (loseAnswer) {
              loseAnswer = false;
              throw new Error('answer lost');
            }
          },
        },
      });
      const receipt = await quota.reserve('tenant', 10);
      await expect(quota.settle(receipt, 4)).rejects.toThrow('answer lost');
      await quota.settle(receipt, 4);
      expect(calls).toEqual([-6, -6]);
      expect(await quota.usage('tenant')).toMatchObject({ used: 4 });
    });

    it('tries a receipt again for 30 minutes after its first attempt, and then refuses', async () => {
      const { options, runtime, store } = setup({ window: 'utc-month' });
      let loseAnswer = true;
      const adjust = vi.fn<IQuotaStore['adjust']>(async (...args) => {
        await store.adjust(...args);
        if (loseAnswer) throw new Error('answer lost');
      });
      const quota = createQuota({
        ...options,
        store: {
          read: (key, windowId) => store.read(key, windowId),
          reserve: (...args) => store.reserve(...args),
          adjust,
        },
      });
      const start = runtime.now();
      const at = (elapsed: number, monotonic = elapsed) => {
        runtime.setNow(start + elapsed);
        runtime.setHrtime(monotonic);
      };
      const receipt = await quota.reserve('tenant', 10);
      // Work may take longer than the retry time: it starts with the first attempt.
      at(7_200_000);
      await expect(quota.settle(receipt, 6)).rejects.toThrow('answer lost');
      at(7_200_000 + 1_800_000);
      await expect(quota.settle(receipt, 6)).rejects.toThrow('answer lost');
      loseAnswer = false;
      // By now the store has forgotten the id and would apply the difference again.
      at(7_200_000 + 3_600_001);
      await expect(quota.settle(receipt, 6)).rejects.toThrow('cannot be repeated');
      await expect(quota.release(receipt)).rejects.toThrow('cannot be repeated');
      // The machine slept, so only the wall clock moved; then the wall clock was set back.
      at(7_200_000 + 3_600_001, 7_200_001);
      await expect(quota.settle(receipt, 6)).rejects.toThrow('cannot be repeated');
      at(7_200_000, 7_200_000 + 3_600_001);
      await expect(quota.settle(receipt, 6)).rejects.toThrow('cannot be repeated');
      expect(adjust).toHaveBeenCalledTimes(2);
      expect(await store.read('spend:tenant', receipt.windowId)).toBe(6);
    });

    it('joins two settlements of one receipt that start together', async () => {
      const adjust = vi.fn<IQuotaStore['adjust']>().mockRejectedValue(new Error('store down'));
      const quota = withAdjust(adjust);
      const receipt = await quota.reserve('tenant', 10);
      const outcomes = await Promise.allSettled([quota.settle(receipt, 4), quota.release(receipt)]);
      expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'rejected']);
      expect(adjust).toHaveBeenCalledOnce();
    });

    it('treats a store that throws synchronously like one that rejects', async () => {
      const adjust = vi.fn<IQuotaStore['adjust']>((): never => {
        throw new Error('synchronous failure');
      });
      const quota = withAdjust(adjust);
      const receipt = await quota.reserve('tenant', 10);
      const outcomes = await Promise.allSettled([
        quota.settle(receipt, 4),
        quota.settle(receipt, 4),
      ]);
      expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'rejected']);
      expect(adjust).toHaveBeenCalledOnce();
      // The failure left the receipt open, so a later call reaches the store again.
      await expect(quota.settle(receipt, 4)).rejects.toThrow('synchronous failure');
      expect(adjust).toHaveBeenCalledTimes(2);
    });

    it('makes no further call once a receipt has settled', async () => {
      const adjust = vi.fn<IQuotaStore['adjust']>().mockResolvedValue(undefined);
      const quota = withAdjust(adjust);
      const receipt = await quota.reserve('tenant', 10);
      await Promise.all([quota.settle(receipt, 4), quota.release(receipt)]);
      await quota.settle(receipt, 7);
      await quota.release(receipt);
      expect(adjust).toHaveBeenCalledOnce();
    });

    it('gives each receipt its own adjustment id, drawn from the runtime and kept off the receipt', async () => {
      const { options, runtime } = setup();
      const uuid = vi.spyOn(runtime, 'uuid');
      const adjust = vi.fn<IQuotaStore['adjust']>().mockResolvedValue(undefined);
      const quota = createQuota({
        ...options,
        store: {
          read: vi.fn<IQuotaStore['read']>().mockResolvedValue(0),
          reserve: vi.fn<IQuotaStore['reserve']>().mockResolvedValue({ admitted: true, used: 0 }),
          adjust,
        },
      });
      const [first, second] = await Promise.all([
        quota.reserve('tenant', 1),
        quota.reserve('tenant', 1),
      ]);
      // One id per reservation, made when the receipt is issued.
      expect(uuid).toHaveBeenCalledTimes(2);
      await quota.settle(first, 1);
      await quota.settle(second, 1);
      expect(adjust.mock.calls[0]?.[4]).toBe(uuid.mock.results[0]?.value);
      expect(adjust.mock.calls[1]?.[4]).toBe(uuid.mock.results[1]?.value);
      expect(adjust.mock.calls[0]?.[4]).not.toBe(adjust.mock.calls[1]?.[4]);
      expect(Object.keys(first)).toEqual(['key', 'windowId', 'amount']);
    });

    it('still refuses a bad amount and a foreign receipt while a settlement is in flight', async () => {
      let release: () => void = () => {};
      const adjust = vi.fn<IQuotaStore['adjust']>(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const quota = withAdjust(adjust);
      const receipt = await quota.reserve('tenant', 10);
      const inFlight = quota.settle(receipt, 4);
      await expect(quota.settle(receipt, -1)).rejects.toThrow(TypeError);
      const foreign = await withAdjust(adjust).reserve('tenant', 1);
      await expect(quota.settle(foreign, 4)).rejects.toThrow(TypeError);
      expect(adjust).toHaveBeenCalledOnce();
      release();
      await inFlight;
    });
  });

  it('validates policy names and windows once at construction', () => {
    const { options } = setup();
    for (const name of ['', 'Upper', 'a:b', 'a b'])
      expect(() => createQuota({ ...options, name })).toThrow(TypeError);
    for (const window of [0, -1, 0.5, NaN, Infinity, 2 ** 53])
      expect(() => createQuota({ ...options, window })).toThrow(TypeError);
  });

  describe('store and runtime method checks', () => {
    /** A complete store double; each case removes one method or replaces the whole value. */
    const completeStore = (): Record<string, unknown> => ({
      read: (): Promise<number> => Promise.resolve(0),
      reserve: (): Promise<{ admitted: boolean; used: number }> =>
        Promise.resolve({ admitted: true, used: 0 }),
      adjust: (): Promise<void> => Promise.resolve(),
    });

    /** A complete runtime double; each case removes one method or replaces the whole value. */
    const completeRuntime = (): Record<string, unknown> => ({
      now: (): number => Date.UTC(2026, 0, 31),
      hrtime: (): number => 0,
      uuid: (): string => 'r-1',
    });

    it.each(['read', 'reserve', 'adjust'])(
      'refuses a store whose %s is missing, when the quota is built',
      (method) => {
        const { options } = setup();
        const store = completeStore();
        delete store[method];
        let caught: unknown;
        try {
          createQuota({ ...options, store: store as unknown as IQuotaStore });
        } catch (error) {
          caught = error;
        }
        expect(caught, method).toBeInstanceOf(TypeError);
        expect((caught as Error).message, method).toBe(
          `createQuota: 'store.${method}' must be a function; received undefined. Supply a callback.`,
        );
      },
    );

    it.each(['now', 'hrtime', 'uuid'])(
      'refuses a runtime whose %s is missing, when the quota is built',
      (method) => {
        const { options } = setup();
        const runtime = completeRuntime();
        delete runtime[method];
        let caught: unknown;
        try {
          createQuota({ ...options, runtime: runtime as never });
        } catch (error) {
          caught = error;
        }
        expect(caught, method).toBeInstanceOf(TypeError);
        expect((caught as Error).message, method).toBe(
          `createQuota: 'runtime.${method}' must be a function; received undefined. Supply a callback.`,
        );
      },
    );

    it.each([
      ['null', null],
      ['a list', [() => Promise.resolve(0)]],
      ['text', 'ledger'],
      ['a promise', Promise.resolve(completeStore())],
    ])('refuses a store that is %s', (_label, store) => {
      const { options } = setup();
      let caught: unknown;
      try {
        createQuota({ ...options, store } as never);
      } catch (error) {
        caught = error;
      }
      expect(caught, _label).toBeInstanceOf(TypeError);
      expect((caught as Error).message, _label).toMatch(/'store(\.\w+)?' must be/);
    });

    it('refuses an empty store by naming the first method it lacks', () => {
      const { options } = setup();
      let caught: unknown;
      try {
        createQuota({ ...options, store: {} as IQuotaStore });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as Error).message).toMatch(
        /'store\.[a-z]+' must be a function; received undefined/,
      );
    });

    it.each([
      ['null', null],
      ['a list', [() => 0]],
      ['text', 'runtime'],
      ['a promise', Promise.resolve(completeRuntime())],
    ])('refuses a runtime that is %s', (_label, runtime) => {
      const { options } = setup();
      let caught: unknown;
      try {
        createQuota({ ...options, runtime } as never);
      } catch (error) {
        caught = error;
      }
      expect(caught, _label).toBeInstanceOf(TypeError);
      expect((caught as Error).message, _label).toMatch(/'runtime(\.\w+)?' must be/);
    });

    it('refuses an empty runtime by naming the first method it lacks', () => {
      const { options } = setup();
      let caught: unknown;
      try {
        createQuota({ ...options, runtime: {} as never });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as Error).message).toMatch(
        /'runtime\.[a-z]+' must be a function; received undefined/,
      );
    });

    it('accepts any object that carries the methods', () => {
      const { options } = setup();
      const store = Object.assign(new Map(), completeStore()) as unknown as IQuotaStore;
      const runtime = Object.assign(() => 0, completeRuntime());
      expect(() => createQuota({ ...options, store, runtime: runtime as never })).not.toThrow();
    });

    it('drives reserve, settlement and usage through a store built by a class whose methods use this', async () => {
      const runtime = createFakeRuntime(Date.UTC(2026, 0, 31, 23, 59, 59, 999));

      class Ledger {
        readonly usedByKey = new Map<string, number>();

        read(key: string): Promise<number> {
          return Promise.resolve(this.usedByKey.get(key) ?? 0);
        }

        reserve(
          key: string,
          _windowId: string,
          amount: number,
        ): Promise<{ admitted: boolean; used: number }> {
          const used = (this.usedByKey.get(key) ?? 0) + amount;
          this.usedByKey.set(key, used);
          return Promise.resolve({ admitted: true, used });
        }

        adjust(key: string, _windowId: string, delta: number): Promise<void> {
          const used = Math.max(0, (this.usedByKey.get(key) ?? 0) + delta);
          this.usedByKey.set(key, used);
          return Promise.resolve();
        }
      }

      const store = new Ledger();
      const quota = createQuota({ name: 'ledger', store, limit: 10, window: 'utc-day', runtime });
      const receipt = await quota.reserve('tenant', 4);
      await quota.settle(receipt, 6);
      expect(await quota.usage('tenant')).toEqual({
        used: 6,
        limit: 10,
        remaining: 4,
        windowEndsAt: Date.UTC(2026, 1, 1),
      });
      // The methods ran on the instance itself: `this` saw the amounts.
      expect(store.usedByKey.get('ledger:tenant')).toBe(6);
    });
  });
});

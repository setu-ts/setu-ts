import { WorkersResponse } from '../../../../../test/node-helpers.ts';
import { afterAll, beforeAll } from 'vitest';
const nativeResponse = globalThis.Response;
beforeAll(() => {
  globalThis.Response = WorkersResponse;
});
afterAll(() => {
  globalThis.Response = nativeResponse;
});
/**
 * `KvSessionStore` — the ISessionStore contract takes its TTL in milliseconds,
 * which is where a unit conversion bug would live, so the conversion and the
 * 60-second floor are both pinned here.
 */

import { describe, expect, it } from 'vitest';
import { BackendUnavailableError } from '@setu-ts/common';
import type { KvPutOptions } from '../../../src/index.ts';
import { CloudflareUnsupportedError, KvSessionStore } from '../../../src/index.ts';
import { FakeClock, FakeKv } from '../../fakes.ts';

function store(options?: { prefix?: string }): {
  kv: FakeKv;
  clock: FakeClock;
  sessions: KvSessionStore;
} {
  const kv = new FakeKv();
  const clock = new FakeClock();
  return { kv, clock, sessions: new KvSessionStore(kv, clock, options) };
}

describe('KvSessionStore', () => {
  it('writes and reads a session back', async () => {
    const { sessions } = store();
    await sessions.write('abc', { userId: 42 }, 60_000);
    expect(await sessions.read('abc')).toEqual({ userId: 42 });
  });

  it('reads an unknown id as null', async () => {
    const { sessions } = store();
    expect(await sessions.read('never-written')).toBeNull();
  });

  it('prefixes keys with session: by default, so a shared namespace is safe', async () => {
    const { kv, sessions } = store();
    await sessions.write('abc', {}, 60_000);
    expect([...kv.entries.keys()]).toEqual(['session:abc']);
  });

  it('honors a configured prefix', async () => {
    const { kv, sessions } = store({ prefix: 'sess/' });
    await sessions.write('abc', {}, 60_000);
    expect([...kv.entries.keys()]).toEqual(['sess/abc']);
  });

  it('converts a millisecond TTL to seconds and floors it physically', async () => {
    const { kv, sessions } = store();

    // 1 second, expressed in ms — well under KV's 60s floor.
    await sessions.write('short', { a: 1 }, 1000);

    expect(kv.puts.at(0)?.options?.expirationTtl).toBe(60);
    expect(JSON.parse(kv.puts.at(0)?.value ?? '').e).toBe(new FakeClock().now() + 1000);
  });

  it('expires logically on the millisecond deadline, not on KV floor', async () => {
    const { clock, sessions } = store();
    await sessions.write('short', { a: 1 }, 1000);

    clock.advance(999);
    expect(await sessions.read('short')).toEqual({ a: 1 });

    clock.advance(2);
    expect(await sessions.read('short')).toBeNull();
  });

  it('drops the row when a read finds it logically expired', async () => {
    const { kv, clock, sessions } = store();
    await sessions.write('short', { a: 1 }, 1000);
    clock.advance(2000);

    await sessions.read('short');

    expect(kv.deletes).toEqual(['session:short']);
  });

  it('converts a TTL above the floor without rounding it down', async () => {
    const { kv, sessions } = store();
    await sessions.write('long', {}, 7_200_000); // 2 hours
    expect(kv.puts.at(0)?.options?.expirationTtl).toBe(7200);
  });

  it('reports from destroy() whether a live session was removed', async () => {
    const { kv, sessions } = store();
    await sessions.write('abc', { userId: 1 }, 60_000);

    expect(await sessions.destroy('abc')).toBe(true);
    expect(await sessions.destroy('abc')).toBe(false);
    expect(kv.entries.has('session:abc')).toBe(false);
  });

  it('never deletes a key it does not own', async () => {
    // A cache store with no prefix can share this namespace; reading an id that
    // happens to collide with a foreign key must not remove that key.
    const { kv, sessions } = store({ prefix: '' });
    await kv.put('some-other-row', JSON.stringify({ not: 'ours' }));

    expect(await sessions.read('some-other-row')).toBeNull();
    expect(kv.entries.has('some-other-row')).toBe(true);
    expect(kv.deletes).toEqual([]);
  });

  it('issues exactly one delete when destroying an expired session', async () => {
    const { kv, clock, sessions } = store();
    await sessions.write('abc', { userId: 1 }, 1000);
    clock.advance(2000);

    expect(await sessions.destroy('abc')).toBe(false);
    expect(kv.deletes).toEqual(['session:abc']);
  });

  it('reports destroy() of an expired session as false', async () => {
    const { clock, sessions } = store();
    await sessions.write('abc', { userId: 1 }, 1000);
    clock.advance(2000);

    expect(await sessions.destroy('abc')).toBe(false);
  });

  describe('one-write-per-second retry', () => {
    /**
     * A KV that refuses a configured number of writes exactly as the platform
     * refuses a second write to one key within a second: an error whose
     * message carries `429`.
     */
    class RateLimitedKv extends FakeKv {
      #remaining = 0;

      refuseWrites(times: number): void {
        this.#remaining = times;
      }

      override put(key: string, value: string, options?: KvPutOptions): Promise<void> {
        if (this.#remaining > 0) {
          this.#remaining -= 1;
          return Promise.reject(new Error('429 Too Many Requests: please retry after 1 second'));
        }
        return super.put(key, value, options);
      }
    }

    /** A clock whose `setTimeout` records, so a test fires the waits by hand. */
    class ManualTimerClock {
      #now = 1_700_000_000_000;
      readonly scheduled: { readonly fn: () => void; readonly ms: number }[] = [];

      now(): number {
        return this.#now;
      }

      setTimeout(fn: () => void, ms: number): unknown {
        this.scheduled.push({ fn, ms });
        return this.scheduled.length;
      }

      clearTimeout(): void {}

      /** Fires the oldest scheduled callback, removing it. */
      fireFirst(): void {
        this.scheduled.shift()?.fn();
      }
    }

    /** Lets a refused put's catch run and schedule its retry. */
    async function tick(): Promise<void> {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }

    function rateLimitedStore(times: number): {
      kv: RateLimitedKv;
      clock: ManualTimerClock;
      sessions: KvSessionStore;
    } {
      const kv = new RateLimitedKv();
      kv.refuseWrites(times);
      const clock = new ManualTimerClock();
      return { kv, clock, sessions: new KvSessionStore(kv, clock) };
    }

    it('waits out the refusal and lands the write on the retry', async () => {
      const { kv, clock, sessions } = rateLimitedStore(1);

      const write = sessions.write('abc', { userId: 1 }, 60_000);
      await tick();
      expect(clock.scheduled).toHaveLength(1);
      expect(clock.scheduled[0]?.ms).toBe(1_100);

      clock.fireFirst();
      await expect(write).resolves.toBeUndefined();
      // Only the retry landed, and it carries the session.
      expect(kv.puts).toHaveLength(1);
      expect(await sessions.read('abc')).toEqual({ userId: 1 });
    });

    it('answers a second refusal with the backend-unavailable fault', async () => {
      const { clock, sessions } = rateLimitedStore(2);

      const write = sessions.write('abc', { userId: 1 }, 60_000);
      await tick();
      clock.fireFirst();

      const error = await write.then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(BackendUnavailableError);
      // BackendUnavailableError answers 503 through its status hint.
      expect(error instanceof Error && error.message.length > 0).toBe(true);
    });

    it('passes a refusal that is not the write limit through unchanged', async () => {
      const kv = new FakeKv();
      const clock = new ManualTimerClock();
      kv.put = (): Promise<void> => Promise.reject(new Error('binding outage'));
      const sessions = new KvSessionStore(kv, clock);

      const caught = await sessions.write('abc', {}, 60_000).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect((caught as Error).message).toBe('binding outage');
      // Nothing waited, so nothing was scheduled.
      expect(clock.scheduled).toHaveLength(0);
    });

    it('does not retry on a clock with no timer', async () => {
      const kv = new RateLimitedKv();
      kv.refuseWrites(1);
      const clock = new FakeClock();
      const sessions = new KvSessionStore(kv, clock);

      const caught = await sessions.write('abc', {}, 60_000).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect((caught as Error).message).toContain('429');
      expect(kv.puts).toHaveLength(0);
    });

    it('rejects a replaced write while letting the newer retry land', async () => {
      const { kv, clock, sessions } = rateLimitedStore(2);

      const older = sessions.write('abc', { v: 'older' }, 60_000);
      await tick();
      const newer = sessions.write('abc', { v: 'newer' }, 60_000);
      await tick();
      expect(clock.scheduled).toHaveLength(2);

      const olderWait = clock.scheduled[0];
      const newerWait = clock.scheduled[1];
      // The older wait fires first.
      olderWait?.fn();
      await expect(older).rejects.toBeInstanceOf(BackendUnavailableError);
      newerWait?.fn();
      await expect(newer).resolves.toBeUndefined();

      expect(await sessions.read('abc')).toEqual({ v: 'newer' });
      // The older data never landed, not even between the two retries.
      expect(kv.puts).toHaveLength(1);
      expect(JSON.parse(kv.puts[0]?.value ?? '')?.v).toEqual({ v: 'newer' });
    });

    /** A KV whose first write is refused only once the test says so. */
    class HeldRefusalKv extends FakeKv {
      refuse: (() => void) | undefined;

      override put(key: string, value: string, options?: KvPutOptions): Promise<void> {
        if (this.refuse !== undefined) return super.put(key, value, options);
        const { promise, reject } = Promise.withResolvers<void>();
        this.refuse = () => reject(new Error('429 Too Many Requests'));
        return promise;
      }
    }

    it.each([
      [
        'a newer write',
        (s: KvSessionStore) => s.write('abc', { v: 'newer' }, 60_000),
        { v: 'newer' },
      ],
      ['a destroy', (s: KvSessionStore) => s.destroy('abc'), null],
    ])(
      '%s during the first attempt cancels its retry',
      async (_name, then: (s: KvSessionStore) => Promise<unknown>, expected) => {
        const kv = new HeldRefusalKv();
        const clock = new ManualTimerClock();
        const sessions = new KvSessionStore(kv, clock);
        const older = sessions.write('abc', { v: 'older' }, 60_000);
        await tick();
        await then(sessions);
        kv.refuse?.();
        await expect(older).rejects.toBeInstanceOf(BackendUnavailableError);
        expect(clock.scheduled).toHaveLength(0);
        expect(await sessions.read('abc')).toEqual(expected);
      },
    );

    it('ends a replaced or destroyed refresh quietly, because nothing is lost', async () => {
      const { kv, clock, sessions } = rateLimitedStore(2);
      const refresh = { refreshOnly: true };
      const first = sessions.write('abc', { v: 1 }, 60_000, refresh);
      await tick();
      const second = sessions.write('abc', { v: 1 }, 60_000, refresh);
      await tick();
      clock.scheduled[0]?.fn();
      await expect(first).resolves.toBeUndefined();
      await sessions.destroy('abc');
      const puts = kv.puts.length;
      clock.scheduled[1]?.fn();
      await expect(second).resolves.toBeUndefined();
      expect(kv.puts).toHaveLength(puts);
    });

    it('a destroy cancels the waiting retry, and the row stays gone', async () => {
      const { kv, clock, sessions } = rateLimitedStore(1);

      const write = sessions.write('abc', { userId: 1 }, 60_000);
      await tick();
      // The write never landed, so the destroy reports no live row — and must
      // still cancel the retry waiting to land it.
      expect(await sessions.destroy('abc')).toBe(false);

      clock.fireFirst();
      await expect(write).rejects.toBeInstanceOf(BackendUnavailableError);
      expect(kv.entries.size).toBe(0);
      expect(kv.puts).toHaveLength(0);
    });

    it('a write after a cancelled retry starts a fresh wait of its own', async () => {
      const { clock, sessions } = rateLimitedStore(2);

      const first = sessions.write('abc', { v: 1 }, 60_000);
      await tick();
      expect(await sessions.destroy('abc')).toBe(false);
      clock.fireFirst();
      await expect(first).rejects.toBeInstanceOf(BackendUnavailableError);

      const second = sessions.write('abc', { v: 2 }, 60_000);
      await tick();
      clock.fireFirst();
      await expect(second).resolves.toBeUndefined();
      expect(await sessions.read('abc')).toEqual({ v: 2 });
    });

    it('a newer write that lands at once cancels the older retry', async () => {
      const { clock, sessions } = rateLimitedStore(1);

      const older = sessions.write('abc', { v: 1 }, 60_000);
      await tick();
      await sessions.write('abc', { v: 2 }, 60_000);
      clock.fireFirst();
      await expect(older).rejects.toBeInstanceOf(BackendUnavailableError);
      expect(await sessions.read('abc')).toEqual({ v: 2 });
    });

    it('a retry cancelled by a destroy stays cancelled when a later write waits', async () => {
      const { kv, clock, sessions } = rateLimitedStore(2);

      const older = sessions.write('abc', { v: 1 }, 60_000);
      await tick();
      await sessions.destroy('abc');
      const newer = sessions.write('abc', { v: 2 }, 60_000);
      await tick();
      clock.fireFirst();
      await expect(older).rejects.toBeInstanceOf(BackendUnavailableError);
      expect(kv.entries.size).toBe(0);
      clock.fireFirst();
      await newer;
      expect(await sessions.read('abc')).toEqual({ v: 2 });
    });
  });

  describe('key length limit', () => {
    it('refuses a write whose composed key passes 512 bytes, before any KV call', async () => {
      const { kv, sessions } = store();
      const id = 'i'.repeat(513);

      const caught = await sessions.write(id, { userId: 1 }, 60_000).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(caught).toBeInstanceOf(CloudflareUnsupportedError);
      expect((caught as Error).message).toContain('512');
      expect((caught as Error).message).not.toContain(id);
      expect(kv.puts).toEqual([]);
    });

    it.each([
      ['read', (sessions: KvSessionStore, id: string) => sessions.read(id)],
      ['destroy', (sessions: KvSessionStore, id: string) => sessions.destroy(id)],
    ])('refuses a %s of an id whose composed key passes the limit', async (_method, run) => {
      const { kv, sessions } = store({ prefix: 'session:' });
      const id = 'i'.repeat(512); // prefix alone pushes the key past 512 bytes.

      const caught = await run(sessions, id).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(caught).toBeInstanceOf(CloudflareUnsupportedError);
      expect(kv.deletes).toEqual([]);
    });
  });
});

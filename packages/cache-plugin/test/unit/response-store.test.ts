/** Stored responses in a store that is registered without `CachePlugin`. */
import type { ICacheStore, IRequestContext, TimerHandle } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { describe, expect, it, vi } from 'vitest';

import { CacheStoreNotRegisteredError } from '../../src/errors.ts';
import { ResponseStore } from '../../src/services/response-store.ts';

const TOKEN = 'cache.own';

function setUp() {
  const entries = new Map<string, unknown>();
  const store: ICacheStore = {
    get: <T>(key: string) => Promise.resolve((entries.get(key) ?? null) as T | null),
    set: (key, value) => Promise.resolve(void entries.set(key, value)),
    delete: (key) => Promise.resolve(entries.delete(key)),
    has: (key) => Promise.resolve(entries.has(key)),
    clear: () => Promise.resolve(entries.clear()),
  };
  const timers: { callback: () => void; ms: number }[] = [];
  const clearTimeout = vi.fn();
  const services = new Map<string, unknown>([
    [TOKEN, store],
    [
      CAPABILITIES.RUNTIME,
      {
        now: () => 0,
        uuid: () => crypto.randomUUID(),
        subtle: crypto.subtle,
        setTimeout: (callback: () => void, ms: number): TimerHandle =>
          timers.push({ callback, ms }) as unknown as TimerHandle,
        clearTimeout,
      },
    ],
  ]);
  const ctx = {
    services: { has: (token: string) => services.has(token), get: (t: string) => services.get(t) },
  } as unknown as IRequestContext;
  return { responses: new ResponseStore(ctx, TOKEN), ctx, entries, timers, clearTimeout };
}

describe('stored responses in a store of the application', () => {
  it('name the token when nothing is registered there', () => {
    const { ctx } = setUp();
    expect(() => new ResponseStore(ctx, 'cache.gone')).toThrow(CacheStoreNotRegisteredError);
    expect(() => new ResponseStore(ctx, 'cache.gone')).toThrow('"cache.gone"');
  });

  it('wait at most five seconds for an equal request, and cancel the timer', async () => {
    const { responses, timers, clearTimeout } = setUp();
    const slow = Promise.withResolvers<string>();
    const first = responses.share('page', () => slow.promise);
    const second = responses.share('page', () => Promise.resolve('second'));
    await vi.waitFor(() => expect(timers.map(({ ms }) => ms)).toEqual([5000]));
    timers[0]!.callback();
    await expect(second).resolves.toMatchObject({ joined: false, value: 'second' });
    expect(clearTimeout).toHaveBeenCalledExactlyOnceWith(1);
    slow.resolve('first');
    await expect(first).resolves.toMatchObject({ joined: false, value: 'first' });
  });

  it('are not looked for when a header they vary on is too long', async () => {
    const { responses, entries } = setUp();
    const payload = {
      status: 200,
      headers: [],
      body: 'x',
      vary: 'accept',
    } as unknown as Parameters<ResponseStore['place']>[0]['payload'];
    const place = (headers: Headers) =>
      responses.place({
        key: 'page',
        known: undefined,
        payload,
        localeInKey: false,
        freshSeconds: 60,
        headers,
        tickets: [],
        transaction: undefined,
      });
    const placed = await place(new Headers({ accept: 'text/html' }));
    expect(placed?.variants?.names).toEqual(['accept']);
    expect(entries.size).toBe(2);

    const long = new Headers({ accept: 'a'.repeat(100_000) });
    const found = await responses.lookUp('page', long);
    expect(found).toMatchObject({ response: undefined, at: undefined });
    expect(found.variants?.names).toEqual(['accept']);
    await expect(place(long)).resolves.toBeUndefined();
    expect(entries.size).toBe(2);
  });
});

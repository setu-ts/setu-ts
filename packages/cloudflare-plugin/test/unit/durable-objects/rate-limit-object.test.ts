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
 * `RateLimitObjectCore` — the fixed-window algorithm the memory store runs,
 * one record per object, atomic because a Durable Object executes one request
 * at a time, with the alarm removing the window at its reset time.
 */

import { describe, expect, it } from 'vitest';
import type { IRateLimitObjectState } from '../../../src/durable-objects/rate-limit-object.ts';
import { RateLimitObjectCore } from '../../../src/durable-objects/rate-limit-object.ts';

/** A storage fake. */
class FakeStorage {
  readonly map = new Map<string, unknown>();
  readonly alarms: number[] = [];
  readonly deletes: string[] = [];

  get<T>(key: string): Promise<T | undefined> {
    return Promise.resolve(this.map.get(key) as T | undefined);
  }

  put<T>(key: string, value: T): Promise<void> {
    this.map.set(key, value);
    return Promise.resolve();
  }

  delete(key: string): Promise<boolean> {
    this.deletes.push(key);
    return Promise.resolve(this.map.delete(key));
  }

  setAlarm(ms: number): Promise<void> {
    this.alarms.push(ms);
    return Promise.resolve();
  }
}

/** Builds a core over a fresh storage, with a clock a test sets by hand. */
function build(at = 1_000): {
  storage: FakeStorage;
  clock: { at: number };
  core: RateLimitObjectCore;
  post: (path: string, body: unknown, raw?: string) => Promise<Response>;
} {
  const storage = new FakeStorage();
  const clock = { at };
  const core = new RateLimitObjectCore({ storage } as IRateLimitObjectState, {
    now: () => clock.at,
  });
  const post = (path: string, body: unknown, raw?: string): Promise<Response> =>
    core.fetch(
      new Request(`https://rate-limit.internal${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        ...(raw === undefined ? { body: JSON.stringify(body) } : { body: raw }),
      }),
    );
  return { storage, clock, core, post };
}

describe('RateLimitObjectCore', () => {
  it('the first increment opens the window', async () => {
    const { storage, clock, post } = build(5_000);

    expect(await (await post('/increment', { windowMs: 1_000 })).json()).toEqual({
      count: 1,
      resetTime: 6_000,
    });
    const record = storage.map.get('rate-limit:record') as {
      c: number;
      s: number;
      m: number;
    };
    expect(record).toEqual({ c: 1, s: 5_000, m: 1_000 });
    expect(storage.alarms).toEqual([6_000]);
    expect(clock.at).toBe(5_000);
  });

  it('counts within the window without moving resetTime', async () => {
    const { clock, post } = build();
    await post('/increment', { windowMs: 1_000 });
    clock.at += 400;
    await post('/increment', { windowMs: 1_000 });
    // resetTime is the open window's, not this call's.
    expect(await (await post('/increment', { windowMs: 1_000 })).json()).toEqual({
      count: 3,
      resetTime: 2_000,
    });
  });

  it('arms the alarm once per window, and again when the width changes', async () => {
    const { clock, storage, post } = build();
    await post('/increment', { windowMs: 1_000 });
    await post('/increment', { windowMs: 1_000 });
    expect(storage.alarms).toEqual([2_000]);
    await post('/increment', { windowMs: 5_000 });
    expect(storage.alarms).toEqual([2_000, 6_000]);
    // The width of the call decides whether the open window is over.
    clock.at += 2_000;
    expect(await (await post('/increment', { windowMs: 1_000 })).json()).toEqual({
      count: 1,
      resetTime: 4_000,
    });
  });

  it('a call at or after resetTime opens a new window', async () => {
    const { clock, post } = build();
    await post('/increment', { windowMs: 1_000 });
    clock.at += 1_000; // At the boundary the window is over.
    expect(await (await post('/increment', { windowMs: 1_000 })).json()).toEqual({
      count: 1,
      resetTime: 3_000,
    });
  });

  it('reset clears the window, so the next increment opens a fresh one', async () => {
    const { post } = build();
    await post('/increment', { windowMs: 1_000 });
    await post('/increment', { windowMs: 1_000 });
    expect((await post('/reset', {})).status).toBe(200);
    expect(await (await post('/increment', { windowMs: 1_000 })).json()).toEqual({
      count: 1,
      resetTime: 2_000,
    });
  });

  it('the alarm deletes an expired window', async () => {
    const { storage, clock, core, post } = build();
    await post('/increment', { windowMs: 1_000 });
    clock.at += 1_000;
    await core.alarm();
    expect(storage.map.size).toBe(0);
    expect(storage.deletes).toEqual(['rate-limit:record']);
  });

  it('the alarm re-arms a live window at its reset time', async () => {
    const { storage, clock, core, post } = build();
    await post('/increment', { windowMs: 1_000 });
    clock.at += 500;
    await core.alarm();
    expect(storage.map.size).toBe(1);
    expect(storage.alarms.at(-1)).toBe(2_000);
  });

  it('the alarm is a no-op with no record', async () => {
    const { storage, core } = build();
    await core.alarm();
    expect(storage.map.size).toBe(0);
    expect(storage.deletes).toEqual([]);
    expect(storage.alarms).toEqual([]);
  });

  it('answers a body the route cannot read with 400, before any storage access', async () => {
    const cases: readonly { readonly name: string; readonly path: string; readonly raw: string }[] =
      [
        { name: 'text', path: '/increment', raw: 'not json' },
        { name: 'an array', path: '/increment', raw: '[]' },
        { name: 'no window', path: '/increment', raw: '{}' },
        { name: 'a zero window', path: '/increment', raw: '{"windowMs":0}' },
        { name: 'a fractional window', path: '/increment', raw: '{"windowMs":1.5}' },
        { name: 'text on reset', path: '/reset', raw: 'not json' },
        { name: 'an array on reset', path: '/reset', raw: '[]' },
      ];
    for (const { name, path, raw } of cases) {
      const { storage, post } = build();
      const response = await post(path, undefined, raw);
      expect(response.status, name).toBe(400);
      // Refused before any storage access.
      expect(storage.map.size, name).toBe(0);
      expect(storage.alarms, name).toEqual([]);
    }
  });

  it('answers an unknown path with 404', async () => {
    const { post } = build();
    expect((await post('/nope', {})).status).toBe(404);
  });

  it('defaults the clock to the wall clock', async () => {
    const storage = new FakeStorage();
    const core = new RateLimitObjectCore({ storage } as IRateLimitObjectState);
    const before = Date.now();
    await core.fetch(
      new Request('https://rate-limit.internal/increment', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ windowMs: 60_000 }),
      }),
    );
    const after = Date.now();
    const record = storage.map.get('rate-limit:record') as { s: number };
    expect(record.s).toBeGreaterThanOrEqual(before);
    expect(record.s).toBeLessThanOrEqual(after);
  });
});

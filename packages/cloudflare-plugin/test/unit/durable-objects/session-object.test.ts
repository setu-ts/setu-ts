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
 * `SessionObjectCore` — routes validate their body first, the one record
 * carries the payload and its expiry, and the alarm is the sweeper.
 */

import { describe, expect, it } from 'vitest';
import type { ISessionObjectState } from '../../../src/durable-objects/session-object.ts';
import { SessionObjectCore } from '../../../src/durable-objects/session-object.ts';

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
  core: SessionObjectCore;
  post: (path: string, body: unknown, raw?: string) => Promise<Response>;
} {
  const storage = new FakeStorage();
  const clock = { at };
  const core = new SessionObjectCore({ storage } as ISessionObjectState, {
    now: () => clock.at,
  });
  const post = (path: string, body: unknown, raw?: string): Promise<Response> =>
    core.fetch(
      new Request(`https://session.internal${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        ...(raw === undefined ? { body: JSON.stringify(body) } : { body: raw }),
      }),
    );
  return { storage, clock, core, post };
}

describe('SessionObjectCore', () => {
  it('writes a session and reads it back', async () => {
    const { storage, clock, post } = build(5_000);

    expect(await (await post('/write', { value: { userId: 1 }, ttlMs: 1_000 })).text()).toBe(
      '{"written":true}',
    );
    expect(await (await post('/read', {})).json()).toEqual({ value: { userId: 1 } });

    // One record, carrying the payload and its expiry, alarm armed at it.
    expect([...storage.map.keys()]).toEqual(['session:record']);
    const record = storage.map.get('session:record') as { v: unknown; e: number };
    expect(record.v).toEqual({ userId: 1 });
    expect(record.e).toBe(clock.at + 1_000);
    expect(storage.alarms).toEqual([clock.at + 1_000]);
  });

  it('reads an absent session as null', async () => {
    const { post } = build();
    expect(await (await post('/read', {})).json()).toEqual({ value: null });
  });

  it('a write replaces the record', async () => {
    const { post } = build();
    await post('/write', { value: { userId: 1 }, ttlMs: 1_000 });
    await post('/write', { value: { userId: 2 }, ttlMs: 2_000 });
    expect(await (await post('/read', {})).json()).toEqual({ value: { userId: 2 } });
  });

  it('reads an expired session as null, leaving the sweep to the alarm', async () => {
    const { clock, post } = build();
    await post('/write', { value: { userId: 1 }, ttlMs: 1_000 });
    clock.at += 1_000; // At the expiry, the record reads as absent.
    expect(await (await post('/read', {})).json()).toEqual({ value: null });
  });

  it('destroy says whether a live session was there', async () => {
    const { post } = build();
    expect(await (await post('/destroy', {})).json()).toEqual({ existed: false });
    await post('/write', { value: { userId: 1 }, ttlMs: 1_000 });
    expect(await (await post('/destroy', {})).json()).toEqual({ existed: true });
    expect(await (await post('/destroy', {})).json()).toEqual({ existed: false });
    expect(await (await post('/read', {})).json()).toEqual({ value: null });
  });

  it('the alarm deletes an expired record', async () => {
    const { storage, clock, core, post } = build();
    await post('/write', { value: { userId: 1 }, ttlMs: 1_000 });
    clock.at += 1_001;
    await core.alarm();
    expect(storage.map.size).toBe(0);
    expect(storage.deletes).toEqual(['session:record']);
  });

  it('the alarm re-arms a live record at its expiry', async () => {
    const { storage, clock, core, post } = build();
    await post('/write', { value: { userId: 1 }, ttlMs: 1_000 });
    clock.at += 500;
    await core.alarm();
    expect(storage.map.size).toBe(1);
    expect(storage.alarms.at(-1)).toBe(clock.at + 500);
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
        { name: 'text', path: '/write', raw: 'not json' },
        { name: 'an array', path: '/write', raw: '[]' },
        { name: 'no value', path: '/write', raw: '{"ttlMs":1000}' },
        { name: 'an array value', path: '/write', raw: '{"value":[1],"ttlMs":1000}' },
        { name: 'a null value', path: '/write', raw: '{"value":null,"ttlMs":1000}' },
        { name: 'a zero ttl', path: '/write', raw: '{"value":{},"ttlMs":0}' },
        { name: 'a fractional ttl', path: '/write', raw: '{"value":{},"ttlMs":1.5}' },
        { name: 'no ttl', path: '/write', raw: '{"value":{}}' },
        { name: 'text on read', path: '/read', raw: 'not json' },
        { name: 'an array on read', path: '/read', raw: '[]' },
        { name: 'text on destroy', path: '/destroy', raw: 'not json' },
        { name: 'an array on destroy', path: '/destroy', raw: '[]' },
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
    const core = new SessionObjectCore({ storage } as ISessionObjectState);
    const before = Date.now();
    await core.fetch(
      new Request('https://session.internal/write', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value: {}, ttlMs: 1_000 }),
      }),
    );
    const after = Date.now();
    const record = storage.map.get('session:record') as { e: number };
    expect(record.e - 1_000).toBeGreaterThanOrEqual(before);
    expect(record.e - 1_000).toBeLessThanOrEqual(after);
  });
});

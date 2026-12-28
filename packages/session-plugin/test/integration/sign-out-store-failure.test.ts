/**
 * A sign-out or a regeneration whose store fails part-way still answers with the error, and once
 * the store works again no session it could reach is left signed in.
 */
import { describe, expect, it } from 'vitest';
import type { ISessionStore, SessionData } from '@setu-ts/common';

import { deriveKeyRing } from '../../src/codec/crypto.ts';
import type { SessionPluginOptions } from '../../src/options.ts';
import { resolveSessionConfig } from '../../src/options.ts';
import { SessionService } from '../../src/services/session-service.ts';
import { makeClock, makeContext } from '../fixtures/context.ts';

type Step = 'read' | 'write' | 'destroy';

/** A store whose matching calls reject while `fails` says so; it keeps the lifetime of each row. */
class FaultyStore implements ISessionStore {
  readonly rows = new Map<string, { data: SessionData; ttlMs: number }>();
  fails: (step: Step, key: string) => boolean = () => false;
  readonly calls: string[] = [];

  #check(step: Step, key: string): Promise<void> {
    this.calls.push(`${step} ${key}`);
    return this.fails(step, key)
      ? Promise.reject(new Error(`${step} failed: ${key.split(':')[0]}`))
      : Promise.resolve();
  }

  async read(key: string): Promise<SessionData | null> {
    await this.#check('read', key);
    return this.rows.get(key)?.data ?? null;
  }

  async write(key: string, data: SessionData, ttlMs: number): Promise<void> {
    await this.#check('write', key);
    this.rows.set(key, { data, ttlMs });
  }

  async destroy(key: string): Promise<boolean> {
    await this.#check('destroy', key);
    return this.rows.delete(key);
  }
}

const MAX_AGE_MS = 60_000;

async function setUp(options: Partial<SessionPluginOptions> = {}) {
  const store = new FaultyStore();
  const clock = makeClock();
  const service = new SessionService(
    resolveSessionConfig({ mode: 'encrypt', store, maxAge: MAX_AGE_MS / 1000, ...options }),
    await deriveKeyRing(crypto.subtle, ['s'.repeat(32)], 'encrypt'),
    {
      subtle: crypto.subtle,
      randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
      now: clock.now,
      uuid: clock.uuid,
    },
    store,
  );
  const open = async (cookie?: string) => {
    const c = makeContext(cookie === undefined ? {} : { headers: { cookie } });
    const session = await service.load(c.ctx);
    return {
      session,
      commit: () => service.commit(c.ctx, session),
      cookies: () => c.response.setCookies(),
      cookie: () => c.response.setCookies()[0]!.split(';')[0]!,
    };
  };
  const signIn = await open();
  signIn.session.set('userId', 'u1');
  await signIn.commit();
  const user = async (cookie: string) => (await open(cookie)).session.get('userId');
  return { store, clock, service, open, user, cookie: signIn.cookie(), id: signIn.session.id };
}

type Fixture = Awaited<ReturnType<typeof setUp>>;

/** Moves the session to a new id and returns the new cookie and id. */
async function renew({ open }: Fixture, cookie: string) {
  const request = await open(cookie);
  request.session.regenerate();
  expect(await request.commit()).toBe('written');
  return { cookie: request.cookie(), id: request.session.id };
}

const isRow = (key: string) => !key.includes(':');

type Request = Awaited<ReturnType<Fixture['open']>>;

const SIGN_OUTS: readonly [string, (request: Request) => void][] = [
  ['destroy()', ({ session }) => session.destroy()],
  ['clear()', ({ session }) => session.clear()],
  [
    'clear() and regenerate()',
    ({ session }) => {
      session.clear();
      session.regenerate();
    },
  ],
  [
    'delete() and regenerate()',
    ({ session }) => {
      session.delete('userId');
      session.regenerate();
    },
  ],
];

const FAULTS: readonly [string, (step: Step, key: string) => boolean][] = [
  ['deletes', (step) => step === 'destroy'],
  ['the marker write', (step, key) => step === 'write' && key.startsWith('revoked:')],
  [
    'the marker write and deletes',
    (step, key) => step === 'destroy' || (step === 'write' && key.startsWith('revoked:')),
  ],
];

const OUTS = SIGN_OUTS.flatMap(([name, act]) =>
  FAULTS.map(([failing, fails]) => [name, failing, act, fails] as const),
);

describe.each(OUTS)('a sign-out by %s while the store fails %s', (_name, _failing, act, fails) => {
  it('rejects, keeps the browser cookie, and leaves no session behind it', async () => {
    const f = await setUp();
    const out = await f.open(f.cookie);
    act(out);
    f.store.fails = fails;
    await expect(out.commit()).rejects.toThrow('failed');
    f.store.fails = () => false;
    expect(out.cookies()).toEqual([]);
    expect(await f.user(f.cookie)).toBeUndefined();
  });

  it('also ends the session another request renewed meanwhile', async () => {
    const f = await setUp();
    const out = await f.open(f.cookie);
    const renewed = await renew(f, f.cookie);
    expect(await f.user(renewed.cookie)).toBe('u1');
    act(out);
    f.store.fails = fails;
    // By clear() alone the commit finds no row and is refused; it still revokes.
    await expect(out.commit()).rejects.toThrow('failed');
    f.store.fails = () => false;
    expect(await f.user(renewed.cookie)).toBeUndefined();
    expect(await f.user(f.cookie)).toBeUndefined();
  });
});

describe('a store that fails during a sign-out', () => {
  it('throws the first fault, not a later one', async () => {
    const f = await setUp();
    const out = await f.open(f.cookie);
    out.session.destroy();
    f.store.fails = () => true;
    await expect(out.commit()).rejects.toThrow('write failed: revoked');
  });

  it('is retried by a second sign-out when every call failed', async () => {
    const f = await setUp();
    const renewed = await renew(f, f.cookie);
    const out = await f.open(renewed.cookie);
    out.session.destroy();
    f.store.fails = () => true;
    await expect(out.commit()).rejects.toThrow('failed');
    f.store.fails = () => false;
    expect(await f.user(renewed.cookie)).toBe('u1');
    const again = await f.open(renewed.cookie);
    again.session.destroy();
    expect(await again.commit()).toBe('written');
    expect(await f.user(renewed.cookie)).toBeUndefined();
  });

  it('is retried under the replaced cookie when the link could not be read', async () => {
    const f = await setUp();
    const out = await f.open(f.cookie);
    const renewed = await renew(f, f.cookie);
    out.session.destroy();
    f.store.fails = (step, key) => step === 'read' && key.startsWith('successor:');
    await expect(out.commit()).rejects.toThrow('read failed: successor');
    f.store.fails = () => false;
    expect(await f.user(renewed.cookie)).toBe('u1');
    const again = await f.open(f.cookie);
    again.session.destroy();
    await again.commit();
    expect(await f.user(renewed.cookie)).toBeUndefined();
  });

  it('visits each of two overlapping regenerations once and ends both', async () => {
    const f = await setUp();
    const requests = [await f.open(f.cookie), await f.open(f.cookie)];
    for (const { session } of requests) session.regenerate();
    expect(await Promise.all(requests.map((r) => r.commit()))).toEqual(['written', 'written']);
    const cookies = requests.map((r) => r.cookie());
    expect(await Promise.all(cookies.map(f.user))).toEqual(['u1', 'u1']);
    const out = await f.open(cookies[0]);
    out.session.destroy();
    f.store.calls.length = 0;
    f.store.fails = (step) => step === 'destroy';
    await expect(out.commit()).rejects.toThrow('destroy failed');
    f.store.fails = () => false;
    const deletes = f.store.calls.filter((call) => call.startsWith('destroy '));
    expect(new Set(deletes).size).toBe(deletes.length);
    expect(await Promise.all(cookies.map(f.user))).toEqual([undefined, undefined]);
  });
});

describe('a row that a failed delete overwrote', () => {
  async function overwritten(options: Partial<SessionPluginOptions> = {}) {
    const f = await setUp(options);
    const inFlight = await f.open(f.cookie);
    const out = await f.open(f.cookie);
    out.session.destroy();
    // Without its marker, so only the row can refuse what follows.
    f.store.fails = FAULTS.at(-1)![1];
    await expect(out.commit()).rejects.toThrow('failed');
    f.store.fails = () => false;
    return { ...f, inFlight };
  }

  it('holds no session data and lives as long as a marker', async () => {
    const f = await overwritten();
    expect(f.store.rows.get(f.id)).toEqual({
      data: { __setu_marker: 'revoked' },
      ttlMs: MAX_AGE_MS + 1_000,
    });
  });

  it('restores as a new, empty session from a request and from headers', async () => {
    const f = await overwritten();
    const { session } = await f.open(f.cookie);
    expect(session.isNew).toBe(true);
    expect(session.toJSON()).toEqual({});
    expect(await f.service.fromHeaders(new Headers({ cookie: f.cookie }))).toBeNull();
  });

  it.each(['changes', 'snapshot'] as const)('refuses a %s commit in flight', async (mode) => {
    const f = await overwritten({ storeCommit: mode });
    f.inFlight.session.set('cart', 1);
    expect(await f.inFlight.commit()).toBe('refused');
    expect(await f.user(f.cookie)).toBeUndefined();
  });

  it('refuses a regeneration in flight', async () => {
    const f = await overwritten();
    f.inFlight.session.regenerate();
    expect(await f.inFlight.commit()).toBe('refused');
    expect(f.inFlight.cookies()).toEqual([]);
  });

  it('refuses one in flight also when another had renewed the session', async () => {
    const f = await setUp();
    const inFlight = await f.open(f.cookie);
    const out = await f.open(f.cookie);
    await renew(f, f.cookie);
    out.session.destroy();
    f.store.fails = FAULTS.at(-1)![1];
    await expect(out.commit()).rejects.toThrow('failed');
    f.store.fails = () => false;
    inFlight.session.regenerate();
    expect(await inFlight.commit()).toBe('refused');
    expect(inFlight.cookies()).toEqual([]);
  });
});

describe('a sign-out that left its marker only in the row', () => {
  const onlyRow = FAULTS.at(-1)![1];

  it('refuses a late regeneration of the id that session was renewed from', async () => {
    const f = await setUp();
    const late = await f.open(f.cookie);
    const renewed = await renew(f, f.cookie);
    const out = await f.open(renewed.cookie);
    out.session.destroy();
    f.store.fails = onlyRow;
    await expect(out.commit()).rejects.toThrow('failed');
    f.store.fails = () => false;
    late.session.regenerate();
    expect(await late.commit()).toBe('refused');
    expect(late.cookies()).toEqual([]);
  });

  it('refuses a regeneration it overtook before the marker check', async () => {
    const f = await setUp();
    const request = await f.open(f.cookie);
    request.session.regenerate();
    const write = f.store.write.bind(f.store);
    f.store.write = async (key, data, ttlMs) => {
      await write(key, data, ttlMs);
      // The new row is written: the old one is overwritten before the regeneration reads it again.
      if (key === request.session.id) {
        await write(f.id, { __setu_marker: 'revoked' }, ttlMs);
      }
    };
    expect(await request.commit()).toBe('refused');
    expect(request.cookies()).toEqual([]);
    expect(f.store.rows.has(request.session.id)).toBe(false);
  });

  it('is not mistaken for a session with a value of its own under that name', async () => {
    const f = await setUp();
    const request = await f.open(f.cookie);
    request.session.set('__setu_marker', 'revoked');
    expect(await request.commit()).toBe('written');
    expect(await f.user(f.cookie)).toBe('u1');
  });
});

describe('a regeneration that outlasts the session lifetime and cannot delete its row', () => {
  it('does not end the session another regeneration had moved to', async () => {
    const f = await setUp({ rolling: true });
    const slow = await f.open(f.cookie);
    f.clock.advance(1_000);
    const renewed = await renew(f, f.cookie);
    slow.session.regenerate();
    const write = f.store.write.bind(f.store);
    f.store.write = async (key, data, ttlMs) => {
      await write(key, data, ttlMs);
      if (key === slow.session.id && data['userId'] === 'u1') f.clock.advance(MAX_AGE_MS - 500);
    };
    f.store.fails = (step, key) => step === 'destroy' && key === slow.session.id;
    await expect(slow.commit()).rejects.toThrow('destroy failed');
    f.store.fails = () => false;
    const again = await renew(f, renewed.cookie);
    expect(await f.user(again.cookie)).toBe('u1');
    expect(f.store.rows.get(slow.session.id)?.data).toEqual({ __setu_marker: 'superseded' });
  });
});

describe('a commit whose first store read fails', () => {
  const row: FaultyStore['fails'] = (step, key) => step === 'read' && isRow(key);
  const marker: FaultyStore['fails'] = (step, key) => step === 'read' && key.startsWith('revoked:');

  it.each([
    ['clear()', 'changes', 'row', row],
    ['clear()', 'snapshot', 'row', row],
    ['clear() and regenerate()', 'changes', 'row', row],
    ['clear() and regenerate()', 'changes', 'marker', marker],
    ['delete() and regenerate()', 'changes', 'row', row],
    ['delete() and regenerate()', 'changes', 'marker', marker],
  ] as const)(
    'ends the session of a sign-out by %s (%s commits, %s read)',
    async (how, storeCommit, _read, fails) => {
      const f = await setUp({ storeCommit });
      const out = await f.open(f.cookie);
      SIGN_OUTS.find(([name]) => name === how)![1](out);
      f.store.fails = fails;
      await expect(out.commit()).rejects.toThrow('read failed');
      f.store.fails = () => false;
      expect(out.cookies()).toEqual([]);
      expect(await f.user(f.cookie)).toBeUndefined();
    },
  );

  it('ends the renewed session too when only the first read of its link fails', async () => {
    const f = await setUp();
    const out = await f.open(f.cookie);
    const renewed = await renew(f, f.cookie);
    out.session.clear();
    out.session.regenerate();
    let failed = false;
    f.store.fails = (step, key) => {
      if (failed || step !== 'read' || !key.startsWith('successor:')) return false;
      return (failed = true);
    };
    await expect(out.commit()).rejects.toThrow('read failed');
    expect(await f.user(renewed.cookie)).toBeUndefined();
  });

  it('leaves the session alone when the failed commit was no sign-out', async () => {
    const f = await setUp();
    const request = await f.open(f.cookie);
    request.session.set('cart', 1);
    f.store.fails = (step) => step === 'read';
    await expect(request.commit()).rejects.toThrow('read failed');
    f.store.fails = () => false;
    expect(await f.user(f.cookie)).toBe('u1');
  });
});

describe('a sign-out after another one that could not reach the renewed session', () => {
  const linkRead: FaultyStore['fails'] = (step, key) =>
    step === 'read' && key.startsWith('successor:');
  const allButRow: FaultyStore['fails'] = (step, key) => step === 'destroy' || !isRow(key);

  it.each(
    SIGN_OUTS.flatMap(([name, act]) => [
      [name, 'marker', act, linkRead] as const,
      [name, 'overwritten row', act, allButRow] as const,
    ]),
  )('ends the renewed session (%s, first left its %s)', async (_name, _left, act, fails) => {
    const f = await setUp();
    const first = await f.open(f.cookie);
    const second = await f.open(f.cookie);
    const renewed = await renew(f, f.cookie);
    first.session.destroy();
    f.store.fails = fails;
    await expect(first.commit()).rejects.toThrow('failed');
    f.store.fails = () => false;
    expect(await f.user(renewed.cookie)).toBe('u1');
    act(second);
    await second.commit();
    expect(await f.user(renewed.cookie)).toBeUndefined();
  });

  it('is not one when the second request only renews', async () => {
    const f = await setUp();
    const first = await f.open(f.cookie);
    const second = await f.open(f.cookie);
    const renewed = await renew(f, f.cookie);
    first.session.destroy();
    f.store.fails = allButRow;
    await expect(first.commit()).rejects.toThrow('failed');
    f.store.fails = () => false;
    second.session.regenerate();
    expect(await second.commit()).toBe('refused');
    expect(await f.user(renewed.cookie)).toBe('u1');
  });
});

describe('a regeneration while the store fails deletes', () => {
  it('rejects, and ends the old id without following its link', async () => {
    const f = await setUp();
    const late = await f.open(f.cookie);
    const renewed = await renew(f, f.cookie);
    late.session.regenerate();
    f.store.fails = (step) => step === 'destroy';
    await expect(late.commit()).rejects.toThrow('destroy failed');
    f.store.fails = () => false;
    expect(late.cookies()).toEqual([]);
    expect(await f.user(f.cookie)).toBeUndefined();
    expect(await f.user(renewed.cookie)).toBe('u1');
  });

  it('leaves no session under the old id when nothing renewed it', async () => {
    const f = await setUp();
    const request = await f.open(f.cookie);
    request.session.regenerate();
    f.store.fails = (step) => step === 'destroy';
    await expect(request.commit()).rejects.toThrow('destroy failed');
    f.store.fails = () => false;
    expect(f.store.rows.get(f.id)?.data).toEqual({ __setu_marker: 'superseded' });
    expect(await f.user(f.cookie)).toBeUndefined();
  });

  it('refuses a second one that finds the overwritten row and no link', async () => {
    const f = await setUp();
    const late = await f.open(f.cookie);
    const request = await f.open(f.cookie);
    request.session.regenerate();
    f.store.fails = (step, key) =>
      step === 'destroy' || (step === 'write' && key.startsWith('successor:'));
    await expect(request.commit()).rejects.toThrow('write failed: successor');
    f.store.fails = () => false;
    late.session.regenerate();
    expect(await late.commit()).toBe('refused');
    expect(late.cookies()).toEqual([]);
  });
});

describe('a commit whose own row must go while the store fails deletes', () => {
  /** Signs out while the commit is between its row read and its row write. */
  async function writtenAfterSignOut() {
    const f = await setUp({ storeCommit: 'changes' });
    const late = await f.open(f.cookie);
    late.session.set('cart', 1);
    let ended = false;
    const write = f.store.write.bind(f.store);
    f.store.write = async (key, data, ttlMs) => {
      if (key === f.id && !ended) {
        ended = true;
        const out = await f.open(f.cookie);
        out.session.destroy();
        await out.commit();
        f.store.fails = failing;
      }
      await write(key, data, ttlMs);
    };
    let failing: FaultyStore['fails'] = () => false;
    return { f, late, failWith: (fails: FaultyStore['fails']) => (failing = fails) };
  }

  it('does not put the signed-out session back', async () => {
    const { f, late, failWith } = await writtenAfterSignOut();
    failWith((step) => step === 'destroy');
    await expect(late.commit()).rejects.toThrow('destroy failed');
    f.store.fails = () => false;
    expect(await f.user(f.cookie)).toBeUndefined();
  });

  it('nor when its marker check fails too', async () => {
    const { f, late, failWith } = await writtenAfterSignOut();
    failWith((step, key) => step === 'destroy' || (step === 'read' && !isRow(key)));
    await expect(late.commit()).rejects.toThrow('read failed');
    f.store.fails = () => false;
    expect(await f.user(f.cookie)).toBeUndefined();
  });
});

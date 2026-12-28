/**
 * Sessions that overlapping regenerations linked: how many stay linked, which ones the limit ends,
 * and how many store calls a renewal and a sign-out make along the links.
 */
import { describe, expect, it } from 'vitest';
import type { ISessionStore, SessionData } from '@setu-ts/common';

import { deriveKeyRing } from '../../src/codec/crypto.ts';
import { resolveSessionConfig } from '../../src/options.ts';
import { SessionService } from '../../src/services/session-service.ts';
import { makeClock, makeContext } from '../fixtures/context.ts';

/** A store that counts its calls and awaits `before` ahead of each one. */
class CountingStore implements ISessionStore {
  readonly rows = new Map<string, SessionData>();
  calls = 0;
  before: (step: string, key: string) => void | Promise<void> = () => {};

  async #at(step: string, key: string): Promise<void> {
    this.calls++;
    await this.before(step, key);
  }

  async read(key: string): Promise<SessionData | null> {
    await this.#at('read', key);
    return this.rows.get(key) ?? null;
  }

  async write(key: string, data: SessionData): Promise<void> {
    await this.#at('write', key);
    this.rows.set(key, data);
  }

  async destroy(key: string): Promise<boolean> {
    await this.#at('destroy', key);
    return this.rows.delete(key);
  }
}

async function setUp() {
  const store = new CountingStore();
  const clock = makeClock();
  const service = new SessionService(
    resolveSessionConfig({ mode: 'encrypt', store }),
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
  const user = async (cookie: string) => (await open(cookie)).session.get('userId');
  const live = async (cookies: readonly string[]) => {
    const users = await Promise.all(cookies.map(user));
    return cookies.filter((_, index) => users[index] === 'u1');
  };
  /** Renews one cookie in `requests` overlapping requests; the new cookies. */
  const renew = async (cookie: string, requests = 1) => {
    const opened = await Promise.all(Array.from({ length: requests }, () => open(cookie)));
    for (const { session } of opened) session.regenerate();
    const outcomes = await Promise.all(opened.map(({ commit }) => commit()));
    expect(outcomes).toEqual(opened.map(() => 'written'));
    return opened.map((request) => request.cookie());
  };
  const signOut = async (cookie: string) => {
    const request = await open(cookie);
    request.session.destroy();
    return request.commit();
  };
  const cost = async (run: () => Promise<unknown>) => {
    const before = store.calls;
    await run();
    return store.calls - before;
  };
  /** Renews in overlapping pairs, going on from the first of each; every cookie, newest pair last. */
  const pairs = async (cookie: string, count: number) => {
    const cookies: string[] = [];
    for (let i = 0; i < count; i++) cookies.push(...(await renew(cookies.at(-2) ?? cookie, 2)));
    return cookies;
  };
  const signIn = await open();
  signIn.session.set('userId', 'u1');
  await signIn.commit();
  return { store, open, live, renew, signOut, cost, pairs, cookie: signIn.cookie() };
}

describe('store calls along the links', () => {
  it('a repeated sign-out makes few, however often the session was renewed', async () => {
    const { live, renew, signOut, cost, cookie } = await setUp();
    let current = cookie;
    for (let i = 0; i < 100; i++) [current] = (await renew(current)) as [string];

    await signOut(cookie);
    expect(await live([current])).toEqual([]);
    expect(await cost(() => signOut(cookie))).toBeLessThan(20);
  });

  it('a renewal makes no more as renewals follow an overlapping pair', async () => {
    const { live, renew, signOut, cost, cookie } = await setUp();
    const [first, other] = (await renew(cookie, 2)) as [string, string];
    let current = first;
    for (let i = 0; i < 100; i++) {
      const calls = await cost(async () => {
        [current] = (await renew(current)) as [string];
      });
      expect(calls).toBeLessThan(100);
    }
    expect(await live([current, other])).toEqual([current, other]);

    await signOut(other);
    expect(await live([current, other])).toEqual([]);
  });

  it('a sign-out succeeds when only the shortening of the links fails', async () => {
    const { store, live, renew, signOut, cookie } = await setUp();
    let current = cookie;
    for (let i = 0; i < 20; i++) [current] = (await renew(current)) as [string];
    let failed = 0;
    store.before = (step, key) => {
      if (step === 'write' && key.startsWith('successor:')) {
        failed++;
        throw new Error('the store refused the link');
      }
    };

    expect(await signOut(cookie)).toBe('written');
    expect(failed).toBe(1);
    expect(await live([current])).toEqual([]);
  });
});

describe('the limit on linked sessions', () => {
  it('keeps 16 linked, always the newest pair, and a sign-out ends them all', async () => {
    const { live, renew, signOut, cost, cookie } = await setUp();
    const cookies: string[] = [];
    let current = cookie;
    for (let i = 1; i <= 40; i++) {
      let pair: string[] = [];
      const calls = await cost(async () => {
        pair = await renew(current, 2);
      });
      expect(calls).toBeLessThan(700);
      cookies.push(...pair);
      current = pair[0]!;
      const left = await live(cookies);
      expect(left).toEqual(expect.arrayContaining(pair));
      // Each pair adds one live session: the other one replaces its source.
      expect(left).toHaveLength(Math.min(i + 1, 16));
    }

    await signOut(current);
    expect(await live(cookies)).toEqual([]);
  });

  it('keeps the session an overlapping one is being renewed to', async () => {
    const { store, open, live, renew, pairs, cookie } = await setUp();
    const current = (await pairs(cookie, 20)).at(-2)!;
    const slow = await open(current);
    const newest = await open((await renew(current))[0]);
    const replaced = newest.session.id;
    slow.session.regenerate();
    newest.session.regenerate();
    // The renewal to `newest` stores its row, then waits until the slow one has answered.
    const stored = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    let renewal: ReturnType<typeof newest.commit> | undefined;
    let links = 0;
    store.before = async (step, key) => {
      if (step === 'read' && key === `successor:${replaced}` && store.rows.has(newest.session.id)) {
        stored.resolve();
        if (renewal !== undefined) await answered.promise;
      }
      // Its second link is written once the slow one knows which sessions it overlapped with.
      if (step === 'write' && key === `successor:${slow.session.id}` && ++links === 2) {
        renewal = newest.commit();
        await stored.promise;
      }
    };
    const outcome = slow.commit();
    // The slow one reads the same link; only the first read, by the renewal, waits.
    await stored.promise;
    store.before = () => {};
    expect(await outcome).toBe('written');
    answered.resolve();
    expect(await renewal).toBe('written');

    const cookies = [newest.cookie(), slow.cookie()];
    expect(await live(cookies)).toEqual(cookies);
  });

  it.each([
    ['that overlapped with another', true],
    ['that knows of no other', false],
  ])('refuses a renewal %s and was ended before it answered', async (_name, overlaps) => {
    const { store, open, renew, cookie } = await setUp();
    const slow = await open(cookie);
    if (overlaps) await renew(cookie);
    slow.session.regenerate();
    const id = slow.session.id;
    let ended = false;
    store.before = (step, key) => {
      if (step !== 'read' || key !== `revoked:${id}` || ended) return;
      // What another renewal writes when it ends this one over the limit.
      ended = true;
      store.rows.set(`superseded:${id}`, { __setu_marker: 'superseded' });
      store.rows.delete(id);
    };

    expect(await slow.commit()).toBe('refused');
    expect(ended).toBe(true);
    expect(slow.cookies()).toEqual([]);
  });
});

describe('shortening the links', () => {
  /** One of an overlapping pair renewed until the next renewal of either shortens the links. */
  const longRing = async (f: Awaited<ReturnType<typeof setUp>>) => {
    const [first, other] = (await f.renew(f.cookie, 2)) as [string, string];
    let current = first;
    for (let i = 0; i < 7; i++) [current] = (await f.renew(current)) as [string];
    return { current, other };
  };

  it('leaves out no session that is renewed meanwhile', async () => {
    const f = await setUp();
    const { store, open, live, renew, signOut } = f;
    const { current, other } = await longRing(f);
    const moving = (await open(current)).session.id;
    const shortening = await open(other);
    shortening.session.regenerate();
    let renewed: string | undefined;
    store.before = async (step, key) => {
      // The walk along the links read this session's link already; its row is read next.
      if (step !== 'read' || key !== moving || renewed !== undefined) return;
      renewed = '';
      [renewed] = await renew(current);
    };
    expect(await shortening.commit()).toBe('written');
    store.before = () => {};

    expect(await live([renewed!, shortening.cookie()])).toHaveLength(2);
    await signOut(shortening.cookie());
    expect(await live([renewed!])).toEqual([]);
  });

  it('does not fail the renewal when the store refuses one of its steps', async () => {
    const f = await setUp();
    const { store, open, live, signOut } = f;
    const { current, other } = await longRing(f);
    const renewal = await open(current);
    renewal.session.regenerate();
    const own = [renewal.session.loadedId, renewal.session.id].map((id) => `superseded:${id}`);
    let failed = 0;
    store.before = (step, key) => {
      // Only the shortening reads the markers of earlier ids.
      if (step !== 'read' || !key.startsWith('superseded:') || own.includes(key)) return;
      failed++;
      throw new Error('the store refused the read');
    };
    expect(await renewal.commit()).toBe('written');
    store.before = () => {};
    expect(failed).toBeGreaterThan(0);

    const cookies = [renewal.cookie(), other];
    expect(await live(cookies)).toEqual(cookies);
    await signOut(other);
    expect(await live(cookies)).toEqual([]);
  });
});

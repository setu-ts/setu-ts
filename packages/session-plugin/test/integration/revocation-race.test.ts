/**
 * A `destroy()` or `regenerate()` on the store strategy stays in force whatever request on that
 * session was already in flight (V13-135, V13-136). Each race runs 50 times on the memory store and
 * on the cache store over cache-plugin's memory cache, under both `storeCommit` modes. A commit also
 * refuses when it finds the row gone, so the tests that hold a commit after its row read are what
 * isolates the marker fence.
 */
import { describe, expect, it } from 'vitest';
import type { ISessionStore, SessionData } from '@setu-ts/common';
import { MemoryStore } from '@setu-ts/cache-plugin';

import { deriveKeyRing } from '../../src/codec/crypto.ts';
import type { SessionPluginOptions } from '../../src/options.ts';
import { resolveSessionConfig } from '../../src/options.ts';
import type { Session } from '../../src/services/session.ts';
import { SessionService } from '../../src/services/session-service.ts';
import { CacheSessionStore } from '../../src/stores/cache-session-store.ts';
import { MemorySessionStore } from '../../src/stores/memory-session-store.ts';
import { makeClock, makeContext } from '../fixtures/context.ts';

const SECRET = 's'.repeat(32);
const RUNS = 50;

type StoreFactory = () => Promise<ISessionStore>;

const STORES: ReadonlyArray<readonly [string, StoreFactory]> = [
  [
    'memory store',
    () =>
      Promise.resolve(
        new MemorySessionStore({
          now: () => 1_000,
          setInterval: () => 0 as never,
          clearInterval: () => {},
        }),
      ),
  ],
  [
    'cache store over the memory cache',
    async () => {
      const cache = new MemoryStore('');
      await cache.connect();
      return new CacheSessionStore(cache);
    },
  ],
];

async function createService(
  store: ISessionStore,
  options: Partial<SessionPluginOptions> = {},
): Promise<SessionService> {
  const clock = makeClock();
  const config = resolveSessionConfig({ mode: 'encrypt', store, ...options });
  const ring = await deriveKeyRing(crypto.subtle, [SECRET], 'encrypt');
  return new SessionService(
    config,
    ring,
    {
      subtle: crypto.subtle,
      randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
      now: clock.now,
      uuid: clock.uuid,
    },
    store,
  );
}

function cookieOf(setCookies: readonly string[]): string {
  return setCookies[0]!.split(';')[0]!;
}

async function signedIn(service: SessionService): Promise<string> {
  const c = makeContext();
  const s = await service.load(c.ctx);
  s.set('userId', 'u1');
  await service.commit(c.ctx, s);
  return cookieOf(c.response.setCookies());
}

async function userOf(service: SessionService, cookie: string): Promise<unknown> {
  return (await service.load(makeContext({ headers: { cookie } }).ctx)).get('userId');
}

const CASES = STORES.flatMap(([name, make]) =>
  (['changes', 'snapshot'] as const).map((mode) => [name, mode, make] as const),
);

describe.each(CASES)('revocation races on the %s, %s commits', (_name, storeCommit, makeStore) => {
  it('destroy() is not undone by an in-flight write', async () => {
    let resurrected = 0;
    let replanted = 0;
    for (let i = 0; i < RUNS; i++) {
      const service = await createService(await makeStore(), { storeCommit });
      const cookie = await signedIn(service);
      const inflight = makeContext({ headers: { cookie } });
      const inflightSession = await service.load(inflight.ctx);
      const logout = makeContext({ headers: { cookie } });
      const ls = await service.load(logout.ctx);
      ls.destroy();
      await service.commit(logout.ctx, ls);
      inflightSession.set('cart', i);
      expect(await service.commit(inflight.ctx, inflightSession)).toBe('refused');
      if (inflight.response.setCookies().length > 0) replanted++;
      if ((await userOf(service, cookie)) === 'u1') resurrected++;
    }
    expect(resurrected).toBe(0);
    expect(replanted).toBe(0);
  });

  it('destroy() is not undone by an in-flight rolling read', async () => {
    let resurrected = 0;
    for (let i = 0; i < RUNS; i++) {
      const service = await createService(await makeStore(), { rolling: true, storeCommit });
      const cookie = await signedIn(service);
      const inflight = makeContext({ headers: { cookie } });
      const inflightSession = await service.load(inflight.ctx);
      const logout = makeContext({ headers: { cookie } });
      const ls = await service.load(logout.ctx);
      ls.destroy();
      await service.commit(logout.ctx, ls);
      inflightSession.get('userId');
      await service.commit(inflight.ctx, inflightSession);
      expect(inflight.response.setCookies()).toEqual([]);
      if ((await userOf(service, cookie)) === 'u1') resurrected++;
    }
    expect(resurrected).toBe(0);
  });

  it('regenerate() is not undone by an in-flight write', async () => {
    let resurrected = 0;
    for (let i = 0; i < RUNS; i++) {
      const service = await createService(await makeStore(), { storeCommit });
      const oldCookie = await signedIn(service);
      const inflight = makeContext({ headers: { cookie: oldCookie } });
      const inflightSession = await service.load(inflight.ctx);
      const stepUp = makeContext({ headers: { cookie: oldCookie } });
      const su = await service.load(stepUp.ctx);
      su.regenerate();
      su.set('mfa', true);
      expect(await service.commit(stepUp.ctx, su)).toBe('written');
      inflightSession.set('cart', i);
      expect(await service.commit(inflight.ctx, inflightSession)).toBe('refused');
      expect(inflight.response.setCookies()).toEqual([]);
      if ((await userOf(service, oldCookie)) === 'u1') resurrected++;
      // The step-up's new id is untouched.
      expect(await userOf(service, cookieOf(stepUp.response.setCookies()))).toBe('u1');
    }
    expect(resurrected).toBe(0);
  });

  it('an in-flight regenerate() cannot carry a logged-out session to a new id', async () => {
    let signedInNewId = 0;
    for (let i = 0; i < RUNS; i++) {
      const service = await createService(await makeStore(), { storeCommit });
      const cookie = await signedIn(service);
      const signIn = makeContext({ headers: { cookie } });
      const si = await service.load(signIn.ctx);
      const logout = makeContext({ headers: { cookie } });
      const ls = await service.load(logout.ctx);
      ls.destroy();
      await service.commit(logout.ctx, ls);
      si.regenerate();
      si.set('stepUp', true);
      expect(await service.commit(signIn.ctx, si)).toBe('refused');
      expect(signIn.response.setCookies()).toEqual([]);
      if ((await userOf(service, cookie)) === 'u1') signedInNewId++;
    }
    expect(signedInNewId).toBe(0);
  });

  it('a logout by clear() and regenerate() is not undone by an in-flight regenerate()', async () => {
    let signedInNewId = 0;
    for (let i = 0; i < RUNS; i++) {
      const service = await createService(await makeStore(), { storeCommit });
      const cookie = await signedIn(service);
      const stepUp = makeContext({ headers: { cookie } });
      const su = await service.load(stepUp.ctx);
      const logout = makeContext({ headers: { cookie } });
      const ls = await service.load(logout.ctx);
      ls.clear();
      ls.regenerate();
      await service.commit(logout.ctx, ls);
      su.regenerate();
      su.set('mfa', true);
      expect(await service.commit(stepUp.ctx, su)).toBe('refused');
      expect(stepUp.response.setCookies()).toEqual([]);
      if ((await userOf(service, cookie)) === 'u1') signedInNewId++;
    }
    expect(signedInNewId).toBe(0);
  });
});

/** A store whose next `write` of a given id pauses after it lands, until released. */
class PausingStore implements ISessionStore {
  readonly #inner: ISessionStore;
  #armed = false;
  #landed: () => void = () => {};
  #release: () => void = () => {};
  #gate: Promise<void> = Promise.resolve();

  constructor(inner: ISessionStore) {
    this.#inner = inner;
  }

  /** Arms a pause on the next write of a non-marker id; resolves when that write has landed. */
  pauseNextWrite(): { landed: Promise<void>; release: () => void } {
    this.#armed = true;
    const landed = new Promise<void>((resolve) => {
      this.#landed = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      this.#release = resolve;
    });
    this.#gate = gate;
    return { landed, release: () => this.#release() };
  }

  read(id: string): Promise<SessionData | null> {
    return this.#inner.read(id);
  }

  async write(id: string, data: SessionData, ttlMs: number): Promise<void> {
    await this.#inner.write(id, data, ttlMs);
    if (this.#armed && !id.includes(':')) {
      this.#armed = false;
      this.#landed();
      await this.#gate;
    }
  }

  destroy(id: string): Promise<boolean> {
    return this.#inner.destroy(id);
  }
}

/** A store whose next read or write of a matching id pauses after it lands, until released. */
class GatedStore implements ISessionStore {
  readonly #rows = new Map<string, SessionData>();
  readonly #holds: {
    op: 'read' | 'write';
    matches: (id: string) => boolean;
    landed: () => void;
    gate: Promise<void>;
  }[] = [];

  hold(op: 'read' | 'write', matches: (id: string) => boolean) {
    let land = (): void => {};
    let release = (): void => {};
    const landed = new Promise<void>((resolve) => (land = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    this.#holds.push({ op, matches, landed: land, gate });
    return { landed, release };
  }

  async #pause(op: 'read' | 'write', id: string): Promise<void> {
    const index = this.#holds.findIndex((hold) => hold.op === op && hold.matches(id));
    const [hold] = index === -1 ? [] : this.#holds.splice(index, 1);
    hold?.landed();
    await hold?.gate;
  }

  async read(id: string): Promise<SessionData | null> {
    const row = this.#rows.get(id) ?? null;
    await this.#pause('read', id);
    return row;
  }

  async write(id: string, data: SessionData): Promise<void> {
    this.#rows.set(id, data);
    await this.#pause('write', id);
  }

  destroy(id: string): Promise<boolean> {
    return Promise.resolve(this.#rows.delete(id));
  }
}

/** A store that pauses after the `nth` read of one id, until released. */
class ReadPausingStore implements ISessionStore {
  readonly #inner: ISessionStore;
  #target: { id: string; remaining: number } | undefined;
  #landed: () => void = () => {};
  #gate: Promise<void> = Promise.resolve();
  #release: () => void = () => {};

  constructor(inner: ISessionStore) {
    this.#inner = inner;
  }

  pauseAfterRead(id: string, nth: number): { landed: Promise<void>; release: () => void } {
    this.#target = { id, remaining: nth };
    const landed = new Promise<void>((resolve) => {
      this.#landed = resolve;
    });
    this.#gate = new Promise<void>((resolve) => {
      this.#release = resolve;
    });
    return { landed, release: () => this.#release() };
  }

  async read(id: string): Promise<SessionData | null> {
    const row = await this.#inner.read(id);
    if (this.#target?.id === id && --this.#target.remaining === 0) {
      this.#target = undefined;
      this.#landed();
      await this.#gate;
    }
    return row;
  }

  write(id: string, data: SessionData, ttlMs: number): Promise<void> {
    return this.#inner.write(id, data, ttlMs);
  }

  destroy(id: string): Promise<boolean> {
    return this.#inner.destroy(id);
  }
}

const memoryStore = (): MemorySessionStore =>
  new MemorySessionStore({
    now: () => 1_000,
    setInterval: () => 0 as never,
    clearInterval: () => {},
  });

describe.each(CASES)(
  'a commit held between its row read and its write, %s, %s commits',
  (_name, storeCommit, make) => {
    /** Loads one session in two requests and holds the first one's commit after its row read. */
    async function held(change: (session: Session) => void) {
      const store = new ReadPausingStore(await make());
      const service = await createService(store, { storeCommit });
      const cookie = await signedIn(service);
      const slow = makeContext({ headers: { cookie } });
      const session = await service.load(slow.ctx);
      const other = makeContext({ headers: { cookie } });
      const otherSession = await service.load(other.ctx);
      change(session);
      const pause = store.pauseAfterRead(session.loadedId!, 1);
      const committing = service.commit(slow.ctx, session);
      await pause.landed;
      return { service, cookie, slow, committing, pause, other, otherSession };
    }

    it.each([
      ['write', (session: Session) => session.set('cart', 1)],
      ['regenerate()', (session: Session) => session.regenerate()],
    ])('a sign-out meanwhile refuses the %s', async (_change, change) => {
      const h = await held(change);
      h.otherSession.destroy();
      await h.service.commit(h.other.ctx, h.otherSession);
      h.pause.release();
      expect(await h.committing).toBe('refused');
      expect(h.slow.response.setCookies()).toEqual([]);
      expect(await userOf(h.service, h.cookie)).toBeUndefined();
    });

    it('a regenerate() meanwhile refuses the write', async () => {
      const h = await held((session) => session.set('cart', 1));
      h.otherSession.regenerate();
      expect(await h.service.commit(h.other.ctx, h.otherSession)).toBe('written');
      h.pause.release();
      expect(await h.committing).toBe('refused');
      expect(await userOf(h.service, h.cookie)).toBeUndefined();
      expect(await userOf(h.service, cookieOf(h.other.response.setCookies()))).toBe('u1');
    });
  },
);

describe('the one-round-trip window', () => {
  async function windowRace(restoreRevocationCheck: boolean): Promise<unknown> {
    const reads = new ReadPausingStore(memoryStore());
    const store = new PausingStore(reads);
    const service = await createService(store, { restoreRevocationCheck });
    const cookie = await signedIn(service);
    const inflight = makeContext({ headers: { cookie } });
    const inflightSession = await service.load(inflight.ctx);
    const logout = makeContext({ headers: { cookie } });
    const ls = await service.load(logout.ctx);
    // The racing commit reads the row before the sign-out deletes it, writes it back and pauses
    // between its write and its fence.
    inflightSession.set('cart', 1);
    const read = reads.pauseAfterRead(inflightSession.id, 1);
    const pause = store.pauseNextWrite();
    const committing = service.commit(inflight.ctx, inflightSession);
    await read.landed;
    ls.destroy();
    await service.commit(logout.ctx, ls);
    read.release();
    await pause.landed;
    // A request that starts after destroy() returned, during the pause.
    const during = await userOf(service, cookie);
    pause.release();
    expect(await committing).toBe('refused');
    // After the fence, nothing restores whatever the option.
    expect(await userOf(service, cookie)).toBeUndefined();
    return during;
  }

  it('by default a request started during a racing commit restores the session (the window)', async () => {
    expect(await windowRace(false)).toBe('u1');
  });

  it('with restoreRevocationCheck it restores nothing', async () => {
    expect(await windowRace(true)).toBeUndefined();
  });
});

describe.each(CASES)(
  'a sign-out without its marker, %s, %s commits',
  (_name, storeCommit, make) => {
    /** Signs in, loads the session in a slow request, and signs out in another whose marker is lost. */
    async function signedOutBehind() {
      const store = await make();
      const service = await createService(store, { storeCommit });
      const cookie = await signedIn(service);
      const slow = makeContext({ headers: { cookie } });
      const session = await service.load(slow.ctx);
      const second = makeContext({ headers: { cookie } });
      const secondSession = await service.load(second.ctx);
      const id = session.id;
      const logout = makeContext({ headers: { cookie } });
      const leaving = await service.load(logout.ctx);
      leaving.destroy();
      await service.commit(logout.ctx, leaving);
      expect(await store.destroy(`revoked:${id}`)).toBe(true);
      return { store, service, cookie, slow, session, second, secondSession, id };
    }

    it('is not undone by an in-flight write', async () => {
      const { service, cookie, slow, session } = await signedOutBehind();
      session.set('cart', 1);
      expect(await service.commit(slow.ctx, session)).toBe('refused');
      expect(slow.response.setCookies()).toEqual([]);
      expect(await userOf(service, cookie)).toBeUndefined();
    });

    it('is not undone by an in-flight regenerate()', async () => {
      const { store, service, slow, session } = await signedOutBehind();
      session.regenerate();
      expect(await service.commit(slow.ctx, session)).toBe('refused');
      expect(slow.response.setCookies()).toEqual([]);
      expect(await store.read(session.id)).toBeNull();
    });

    it.each(['commits', 'fails'])(
      'is not undone by a regenerate() after another that %s',
      async (outcome) => {
        const { service, cookie, slow, session, second, secondSession, id, store } =
          await signedOutBehind();
        session.regenerate();
        if (outcome === 'commits') await service.commit(slow.ctx, session);
        else await service.revokeSuperseded(session);
        expect(await store.read(`superseded:${id}`)).not.toBeNull();
        secondSession.regenerate();
        expect(await service.commit(second.ctx, secondSession)).toBe('refused');
        expect(second.response.setCookies()).toEqual([]);
        expect(await userOf(service, cookie)).toBeUndefined();
      },
    );
  },
);

describe.each(CASES)(
  'two requests renewing one session, %s, %s commits',
  (_name, storeCommit, make) => {
    /** Loads one session in two requests, and commits a regeneration in the first. */
    async function overtaken() {
      const service = await createService(await make(), { storeCommit });
      const cookie = await signedIn(service);
      const late = makeContext({ headers: { cookie } });
      const lateSession = await service.load(late.ctx);
      const first = makeContext({ headers: { cookie } });
      const firstSession = await service.load(first.ctx);
      firstSession.regenerate();
      expect(await service.commit(first.ctx, firstSession)).toBe('written');
      const renewed = cookieOf(first.response.setCookies());
      expect(await userOf(service, renewed)).toBe('u1');
      return { service, late, lateSession, renewed };
    }

    it('commits both regenerations', async () => {
      const { service, late, lateSession } = await overtaken();
      lateSession.regenerate();
      expect(await service.commit(late.ctx, lateSession)).toBe('written');
      expect(await userOf(service, cookieOf(late.response.setCookies()))).toBe('u1');
    });

    it('using up the last key leaves the renewed session alone', async () => {
      const { service, late, lateSession, renewed } = await overtaken();
      lateSession.delete('userId');
      expect(await service.commit(late.ctx, lateSession)).toBe('refused');
      expect(await userOf(service, renewed)).toBe('u1');
    });

    it.each(['destroy', 'clear'] as const)(
      'a late regeneration after %s() of the renewed session is refused',
      async (how) => {
        const { service, late, lateSession, renewed } = await overtaken();
        const out = makeContext({ headers: { cookie: renewed } });
        const leaving = await service.load(out.ctx);
        leaving[how]();
        await service.commit(out.ctx, leaving);
        lateSession.regenerate();
        expect(await service.commit(late.ctx, lateSession)).toBe('refused');
        expect(late.response.setCookies()).toEqual([]);
      },
    );

    it('a late regeneration after a sign-out two renewals on is refused', async () => {
      const { service, late, lateSession, renewed } = await overtaken();
      const second = makeContext({ headers: { cookie: renewed } });
      const secondSession = await service.load(second.ctx);
      secondSession.regenerate();
      await service.commit(second.ctx, secondSession);
      const out = makeContext({ headers: { cookie: cookieOf(second.response.setCookies()) } });
      const leaving = await service.load(out.ctx);
      leaving.destroy();
      await service.commit(out.ctx, leaving);
      lateSession.regenerate();
      expect(await service.commit(late.ctx, lateSession)).toBe('refused');
    });

    it('a sign-out by clear() also ends the renewed session', async () => {
      const { service, late, lateSession, renewed } = await overtaken();
      lateSession.clear();
      expect(await service.commit(late.ctx, lateSession)).toBe('refused');
      expect(await userOf(service, renewed)).toBeUndefined();
    });
  },
);

describe('a sign-out of the renewed session while a late regeneration writes', () => {
  /**
   * Renews a session, and holds a second regeneration of it at its row write. The first renewal
   * commits before the second starts, or while it is held.
   */
  async function heldAtWrite(first: 'before' | 'meanwhile') {
    const store = new PausingStore(await STORES[0]![1]());
    const service = await createService(store);
    const cookie = await signedIn(service);
    const late = makeContext({ headers: { cookie } });
    const lateSession = await service.load(late.ctx);
    const renewed = makeContext({ headers: { cookie } });
    const renewedSession = await service.load(renewed.ctx);
    renewedSession.regenerate();
    if (first === 'before') await service.commit(renewed.ctx, renewedSession);
    lateSession.regenerate();
    const { landed, release } = store.pauseNextWrite();
    const committing = service.commit(late.ctx, lateSession);
    await landed;
    if (first === 'meanwhile') await service.commit(renewed.ctx, renewedSession);
    return { store, release, service, late, lateSession, committing, renewed };
  }

  it.each(['before', 'meanwhile'] as const)('is refused (renewed %s)', async (first) => {
    const { store, release, service, late, lateSession, committing, renewed } =
      await heldAtWrite(first);
    const out = makeContext({ headers: { cookie: cookieOf(renewed.response.setCookies()) } });
    const leaving = await service.load(out.ctx);
    leaving.destroy();
    await service.commit(out.ctx, leaving);
    release();
    expect(await committing).toBe('refused');
    expect(late.response.setCookies()).toEqual([]);
    expect(await store.read(lateSession.id)).toBeNull();
  });

  it.each(['before', 'meanwhile'] as const)('else commits (renewed %s)', async (first) => {
    const { release, service, late, committing, renewed } = await heldAtWrite(first);
    release();
    expect(await committing).toBe('written');
    for (const { response } of [late, renewed]) {
      expect(await userOf(service, cookieOf(response.setCookies()))).toBe('u1');
    }
  });
});

describe('two regenerations of one id, the later one replacing the link of the earlier', () => {
  const link = (id: string) => id.startsWith('successor:');
  const marker = (id: string) => id.startsWith('superseded:');

  /** Holds the late one after it read no link; the first gets as far as `reaches`, or commits. */
  async function overlapping(reaches: ((id: string) => boolean) | undefined) {
    const store = new GatedStore();
    const service = await createService(store);
    const cookie = await signedIn(service);
    const [late, first] = await Promise.all(
      [0, 1].map(async () => {
        const { ctx, response } = makeContext({ headers: { cookie } });
        const session = await service.load(ctx);
        session.regenerate();
        return { ctx, response, session };
      }),
    );
    const lateRead = store.hold('read', link);
    const lateCommit = service.commit(late!.ctx, late!.session);
    await lateRead.landed;
    const firstWrite = reaches === undefined ? undefined : store.hold('write', reaches);
    const firstCommit = service.commit(first!.ctx, first!.session);
    await (firstWrite === undefined ? firstCommit : firstWrite.landed);
    const lateRow = store.hold('write', (id) => id === late!.session.id);
    lateRead.release();
    await lateRow.landed;
    firstWrite?.release();
    expect(await firstCommit).toBe('written');
    const cookieIn = (request: typeof late) => cookieOf(request!.response.setCookies());
    return {
      service,
      old: cookie,
      late: () => cookieIn(late),
      first: () => cookieIn(first),
      finishLate: () => (lateRow.release(), lateCommit),
      signOut: async (signedInCookie: string) => {
        const { ctx } = makeContext({ headers: { cookie: signedInCookie } });
        const session = await service.load(ctx);
        session.destroy();
        await service.commit(ctx, session);
      },
    };
  }

  const ORDERS: [string, ((id: string) => boolean) | undefined][] = [
    ['wrote its link', link],
    ['wrote its marker', marker],
    ['committed', undefined],
  ];

  it.each(ORDERS)('a sign-out meanwhile is seen when the first %s', async (_name, reaches) => {
    const race = await overlapping(reaches);
    await race.signOut(race.first());
    expect(await race.finishLate()).toBe('refused');
  });

  it.each(ORDERS)(
    'a sign-out with the old cookie meanwhile ends both when the first %s',
    async (_name, reaches) => {
      const race = await overlapping(reaches);
      await race.signOut(race.old);
      expect(await race.finishLate()).toBe('refused');
      expect(await userOf(race.service, race.first())).toBeUndefined();
    },
  );

  it('finds the other by its link when neither saw the marker of the other', async () => {
    const store = new GatedStore();
    const service = await createService(store);
    const cookie = await signedIn(service);
    const [first, second] = await Promise.all(
      [0, 1].map(async () => {
        const { ctx, response } = makeContext({ headers: { cookie } });
        const session = await service.load(ctx);
        session.regenerate();
        return { ctx, response, session };
      }),
    );
    // The second reads no link; the first then writes its link and reads no marker.
    const secondRead = store.hold('read', link);
    const secondCommit = service.commit(second!.ctx, second!.session);
    await secondRead.landed;
    const firstRead = store.hold('read', marker);
    const firstCommit = service.commit(first!.ctx, first!.session);
    await firstRead.landed;
    secondRead.release();
    expect(await secondCommit).toBe('written');
    firstRead.release();
    expect(await firstCommit).toBe('written');
    const out = makeContext({ headers: { cookie: cookieOf(second!.response.setCookies()) } });
    const session = await service.load(out.ctx);
    expect(session.get('userId')).toBe('u1');
    session.destroy();
    await service.commit(out.ctx, session);
    expect(await userOf(service, cookieOf(first!.response.setCookies()))).toBeUndefined();
  });

  it('a late one that fails leaves the first within reach of the old cookie', async () => {
    const store = new GatedStore();
    const service = await createService(store);
    const cookie = await signedIn(service);
    const open = async () => {
      const { ctx, response } = makeContext({ headers: { cookie } });
      return { ctx, response, session: await service.load(ctx) };
    };
    const [first, late] = [await open(), await open()];
    first.session.regenerate();
    expect(await service.commit(first.ctx, first.session)).toBe('written');
    late.session.regenerate();
    const write = store.write.bind(store);
    store.write = (id, data) =>
      id === late.session.id ? Promise.reject(new Error('store down')) : write(id, data);
    await expect(service.commit(late.ctx, late.session)).rejects.toThrow('store down');
    const out = await open();
    out.session.destroy();
    await service.commit(out.ctx, out.session);
    expect(await userOf(service, cookieOf(first.response.setCookies()))).toBeUndefined();
  });

  it.each(
    ORDERS.flatMap(([name, reaches]) => [
      [name, 'first', reaches] as const,
      [name, 'late', reaches] as const,
    ]),
  )(
    'when the first %s, a sign-out from the %s one afterwards ends both',
    async (_n, from, reaches) => {
      const race = await overlapping(reaches);
      expect(await race.finishLate()).toBe('written');
      await race.signOut(race[from]());
      expect(await userOf(race.service, race.first())).toBeUndefined();
      expect(await userOf(race.service, race.late())).toBeUndefined();
    },
  );

  it.each(['first', 'late', 'moved'] as const)(
    'also reaches the id the first one has moved on to: a sign-out from %s ends all',
    async (from) => {
      const race = await overlapping(undefined);
      const { ctx, response } = makeContext({ headers: { cookie: race.first() } });
      const again = await race.service.load(ctx);
      again.regenerate();
      expect(await race.service.commit(ctx, again)).toBe('written');
      const moved = cookieOf(response.setCookies());
      expect(await race.finishLate()).toBe('written');
      expect(await userOf(race.service, moved)).toBe('u1');
      await race.signOut(from === 'moved' ? moved : race[from]());
      expect(await userOf(race.service, moved)).toBeUndefined();
      expect(await userOf(race.service, race.late())).toBeUndefined();
    },
  );

  it.each(ORDERS)('both stay signed in without one when the first %s', async (_name, reaches) => {
    const race = await overlapping(reaches);
    expect(await race.finishLate()).toBe('written');
    expect(await userOf(race.service, race.first())).toBe('u1');
    expect(await userOf(race.service, race.late())).toBe('u1');
  });
});

describe('a sign-out racing a regeneration past its fence', () => {
  it('also ends the session the regeneration moved to', async () => {
    const store = new ReadPausingStore(memoryStore());
    const service = await createService(store);
    const cookie = await signedIn(service);
    // The sign-out request loaded the old id before the regeneration superseded it.
    const logout = makeContext({ headers: { cookie } });
    const ls = await service.load(logout.ctx);
    const stepUp = makeContext({ headers: { cookie } });
    const su = await service.load(stepUp.ctx);
    su.regenerate();
    // The regeneration reads `revoked:<old>` twice (pre-check, fence): pause after the fence.
    const pause = store.pauseAfterRead(`revoked:${su.loadedId}`, 2);
    const committing = service.commit(stepUp.ctx, su);
    await pause.landed;
    ls.destroy();
    await service.commit(logout.ctx, ls);
    pause.release();
    expect(await committing).toBe('written');
    expect(await userOf(service, cookieOf(stepUp.response.setCookies()))).toBeUndefined();
  });
});

describe('a commit that outlives every marker', () => {
  it('is refused, so a sign-out whose marker has expired still holds', async () => {
    const store = memoryStore();
    const clock = makeClock();
    const config = resolveSessionConfig({
      mode: 'encrypt',
      store,
      storeCommit: 'snapshot',
      rolling: true,
    });
    const ring = await deriveKeyRing(crypto.subtle, [SECRET], 'encrypt');
    const service = new SessionService(
      config,
      ring,
      {
        subtle: crypto.subtle,
        randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
        now: clock.now,
        uuid: clock.uuid,
      },
      store,
    );
    const cookie = await signedIn(service);
    const inflight = makeContext({ headers: { cookie } });
    const inflightSession = await service.load(inflight.ctx);
    const logout = makeContext({ headers: { cookie } });
    const ls = await service.load(logout.ctx);
    ls.destroy();
    await service.commit(logout.ctx, ls);
    // The marker's lifetime passes (its TTL is `maxAgeMs`) while the request is still running.
    await store.destroy(`revoked:${inflightSession.id}`);
    clock.advance(config.maxAgeMs);
    expect(await service.commit(inflight.ctx, inflightSession)).toBe('refused');
    expect(await userOf(service, cookie)).toBeUndefined();
  });
});

describe('a commit that stalls past every marker after its age check', () => {
  async function stalledService() {
    const reads = new ReadPausingStore(memoryStore());
    const store = new PausingStore(reads);
    const clock = makeClock();
    const config = resolveSessionConfig({
      mode: 'encrypt',
      store,
      storeCommit: 'snapshot',
      rolling: true,
    });
    const ring = await deriveKeyRing(crypto.subtle, [SECRET], 'encrypt');
    const service = new SessionService(
      config,
      ring,
      {
        subtle: crypto.subtle,
        randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
        now: clock.now,
        uuid: clock.uuid,
      },
      store,
    );
    return { reads, store, clock, config, service };
  }

  it('is refused at its fence and leaves no row', async () => {
    const { reads, store, clock, config, service } = await stalledService();
    const cookie = await signedIn(service);
    const inflight = makeContext({ headers: { cookie } });
    const inflightSession = await service.load(inflight.ctx);
    const logout = makeContext({ headers: { cookie } });
    const ls = await service.load(logout.ctx);
    // The commit passes its age check and reads the row before the sign-out deletes it, writes, and
    // stalls; meanwhile the marker's lifetime passes.
    inflightSession.set('cart', 1);
    const read = reads.pauseAfterRead(inflightSession.id, 1);
    const pause = store.pauseNextWrite();
    const committing = service.commit(inflight.ctx, inflightSession);
    await read.landed;
    ls.destroy();
    await service.commit(logout.ctx, ls);
    read.release();
    await pause.landed;
    await store.destroy(`revoked:${inflightSession.id}`);
    clock.advance(config.maxAgeMs);
    pause.release();
    expect(await committing).toBe('refused');
    expect(await store.read(inflightSession.id)).toBeNull();
  });

  // No marker can tell a stalled commit whether its session was signed out, so it ends the session
  // under a `revoked` marker: a concurrent commit and a regeneration in another tab are refused.
  it('ends an unrevoked session; a concurrent commit and a regeneration are refused', async () => {
    const { store, clock, config, service } = await stalledService();
    const cookie = await signedIn(service);
    const inflight = makeContext({ headers: { cookie } });
    const inflightSession = await service.load(inflight.ctx);
    inflightSession.set('cart', 1);
    const pause = store.pauseNextWrite();
    const committing = service.commit(inflight.ctx, inflightSession);
    await pause.landed;
    // Two requests that load during the stall, well inside their own windows.
    clock.advance(config.maxAgeMs - 1000);
    const other = makeContext({ headers: { cookie } });
    const otherSession = await service.load(other.ctx);
    const stepUp = makeContext({ headers: { cookie } });
    const stepUpSession = await service.load(stepUp.ctx);
    clock.advance(1000);
    pause.release();
    expect(await committing).toBe('refused');
    expect(await store.read(inflightSession.id)).toBeNull();
    expect(await store.read(`revoked:${inflightSession.id}`)).toEqual({ __setu_marker: 'revoked' });
    otherSession.set('cart', 2);
    expect(await service.commit(other.ctx, otherSession)).toBe('refused');
    // A regeneration cannot carry a row the stalled write may have put back to a new id.
    stepUpSession.regenerate();
    expect(await service.commit(stepUp.ctx, stepUpSession)).toBe('refused');
  });

  it('a stale fence follows no successor link: it signed nobody out', async () => {
    const { store, clock, config, service } = await stalledService();
    const cookie = await signedIn(service);
    const inflight = makeContext({ headers: { cookie } });
    const inflightSession = await service.load(inflight.ctx);
    await store.write(
      `successor:${inflightSession.id}`,
      { __setu_marker: 'successor', next: 'elsewhere' },
      60_000,
    );
    await store.write('elsewhere', { userId: 'u1' }, 60_000);
    inflightSession.set('cart', 1);
    const pause = store.pauseNextWrite();
    const committing = service.commit(inflight.ctx, inflightSession);
    await pause.landed;
    clock.advance(config.maxAgeMs);
    pause.release();
    expect(await committing).toBe('refused');
    expect(await store.read('elsewhere')).toEqual({ userId: 'u1' });
  });

  it('a stalled regeneration deletes only its new row', async () => {
    const { store, clock, config, service } = await stalledService();
    const cookie = await signedIn(service);
    const c = makeContext({ headers: { cookie } });
    const s = await service.load(c.ctx);
    const oldId = s.id;
    s.regenerate();
    const pause = store.pauseNextWrite();
    const committing = service.commit(c.ctx, s);
    await pause.landed;
    clock.advance(config.maxAgeMs);
    pause.release();
    expect(await committing).toBe('refused');
    expect(await store.read(s.id)).toBeNull();
    expect(await store.read(oldId)).toBeNull();
    expect(await store.read(`superseded:${oldId}`)).toEqual({
      __setu_marker: 'superseded',
      next: s.id,
    });
    expect(await store.read(`revoked:${oldId}`)).toBeNull();
  });
});

/**
 * Remember-me: `ISession.setPersistence` and `rememberMaxAge`, on both
 * strategies. Without the option nothing changes: the `maxAge` cookie, marker
 * lifetimes and stale-commit window stay exactly as before.
 */
import { describe, expect, it } from 'vitest';
import type { ISessionStore, SessionData } from '@setu-ts/common';

import { deriveKeyRing } from '../../../src/codec/crypto.ts';
import { CSRF_SESSION_KEY } from '../../../src/csrf/token.ts';
import { resolveSessionConfig } from '../../../src/options.ts';
import type { SessionPluginOptions } from '../../../src/options.ts';
import { parseSnapshot } from '../../../src/services/session.ts';
import { SessionService } from '../../../src/services/session-service.ts';
import { makeClock, makeContext } from '../../fixtures/context.ts';

const SECRET = 's'.repeat(32);
const HOUR = 3600;
const DAY = 86_400;

/** A store that records each write's TTL by key. */
class RecordingStore implements ISessionStore {
  readonly rows = new Map<string, SessionData>();
  readonly ttls = new Map<string, number>();
  read(id: string): Promise<SessionData | null> {
    return Promise.resolve(this.rows.get(id) ?? null);
  }
  write(id: string, data: SessionData, ttlMs: number): Promise<void> {
    this.rows.set(id, data);
    this.ttls.set(id, ttlMs);
    return Promise.resolve();
  }
  destroy(id: string): Promise<boolean> {
    return Promise.resolve(this.rows.delete(id));
  }
}

async function build(
  options: Partial<SessionPluginOptions> = {},
): Promise<{ readonly service: SessionService; readonly clock: ReturnType<typeof makeClock> }> {
  const clock = makeClock();
  const config = resolveSessionConfig({ mode: 'encrypt', maxAge: HOUR, ...options });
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
    options.store === undefined || typeof options.store === 'string' ? undefined : options.store,
  );
  return { service, clock };
}

/** Signs a session in with a chosen persistence; returns its Set-Cookie header. */
async function signIn(service: SessionService, mode?: 'remember' | 'browser'): Promise<string> {
  const c = makeContext();
  const session = await service.load(c.ctx);
  session.set('user', 'u1');
  if (mode !== undefined) session.setPersistence(mode);
  session.regenerate();
  await service.commit(c.ctx, session);
  return c.response.setCookies()[0]!;
}

async function userOf(service: SessionService, header: string): Promise<unknown> {
  const cookie = header.split(';')[0]!;
  return (await service.load(makeContext({ headers: { cookie } }).ctx)).get('user');
}

const STRATEGIES: ReadonlyArray<readonly [string, () => Partial<SessionPluginOptions>]> = [
  ['cookie strategy', () => ({})],
  ['store strategy', () => ({ store: new RecordingStore() })],
];

describe.each(STRATEGIES)('remember-me on the %s', (_name, extra) => {
  it('keeps the maxAge cookie for a session that never chooses', async () => {
    const { service } = await build({ rememberMaxAge: 30 * DAY, ...extra() });
    const header = await signIn(service);
    expect(header).toMatch(/Max-Age=3600/);
  });

  it("sends 'browser' without Max-Age and still ends it after maxAge on the server", async () => {
    const { service, clock } = await build(extra());
    const header = await signIn(service, 'browser');
    expect(header).not.toMatch(/Max-Age/i);
    expect(await userOf(service, header)).toBe('u1');
    clock.advance(HOUR * 1000);
    expect(await userOf(service, header)).toBeUndefined();
  });

  it("gives 'remember' the rememberMaxAge cookie and server lifetime", async () => {
    const { service, clock } = await build({ rememberMaxAge: 30 * DAY, ...extra() });
    const header = await signIn(service, 'remember');
    expect(header).toMatch(new RegExp(`Max-Age=${30 * DAY}`));
    clock.advance((HOUR + 1) * 1000);
    expect(await userOf(service, header)).toBe('u1');
    clock.advance(30 * DAY * 1000);
    expect(await userOf(service, header)).toBeUndefined();
  });

  it('keeps the choice across later commits, and rolling extends by the chosen lifetime', async () => {
    const { service, clock } = await build({
      rememberMaxAge: 2 * DAY,
      rolling: true,
      ...extra(),
    });
    const first = await signIn(service, 'remember');
    clock.advance(DAY * 1000);
    const c = makeContext({ headers: { cookie: first.split(';')[0]! } });
    const session = await service.load(c.ctx);
    expect(session.persistence).toBe('remember');
    session.regenerate();
    await service.commit(c.ctx, session);
    const second = c.response.setCookies()[0]!;
    expect(second).toMatch(new RegExp(`Max-Age=${2 * DAY}`));
    clock.advance((DAY + HOUR) * 1000);
    expect(await userOf(service, second)).toBe('u1');
  });
});

describe('a concurrent request on the store strategy', () => {
  it('cannot commit the old lifetime over a remember choice: setPersistence regenerates', async () => {
    const store = new RecordingStore();
    const { service, clock } = await build({ rememberMaxAge: 30 * DAY, store });
    const first = await signIn(service);
    const cookie = first.split(';')[0]!;
    const a = makeContext({ headers: { cookie } });
    const b = makeContext({ headers: { cookie } });
    const sa = await service.load(a.ctx);
    const sb = await service.load(b.ctx);
    const before = sa.id;
    sa.set(CSRF_SESSION_KEY, 'token-1');
    sa.setPersistence('remember');
    expect(sa.id).toBe(before);
    expect(await service.commit(a.ctx, sa)).toBe('written');
    expect(sa.id).not.toBe(before);
    expect(sa.get(CSRF_SESSION_KEY)).toBe('token-1');
    sb.set('cart', 2);
    expect(await service.commit(b.ctx, sb)).toBe('refused');
    expect(b.response.setCookies()).toEqual([]);
    const remembered = a.response.setCookies()[0]!;
    expect(remembered).toMatch(new RegExp(`Max-Age=${30 * DAY}`));
    clock.advance((HOUR + 1) * 1000);
    expect(await userOf(service, remembered)).toBe('u1');
  });
});

describe('setPersistence on a request that throws', () => {
  it('revokes nothing: the old id stays signed in', async () => {
    const store = new RecordingStore();
    const { service } = await build({ rememberMaxAge: 30 * DAY, store });
    const first = await signIn(service);
    const c = makeContext({ headers: { cookie: first.split(';')[0]! } });
    const session = await service.load(c.ctx);
    session.setPersistence('remember');
    await service.revokeSuperseded(session); // what the middleware does when the handler throws
    expect(await userOf(service, first)).toBe('u1');
  });

  it('rotates the id only once after an explicit regenerate', async () => {
    const { service } = await build({ rememberMaxAge: 30 * DAY, store: new RecordingStore() });
    const first = await signIn(service);
    const c = makeContext({ headers: { cookie: first.split(';')[0]! } });
    const session = await service.load(c.ctx);
    session.setPersistence('browser');
    session.regenerate();
    const regenerated = session.id;
    await service.commit(c.ctx, session);
    expect(session.id).toBe(regenerated);
  });
});

describe.each(STRATEGIES)('clear() on the %s', (_name, extra) => {
  it('forgets a chosen lifetime, so the next sign-in does not inherit it', async () => {
    const { service } = await build({ rememberMaxAge: 30 * DAY, ...extra() });
    const header = await signIn(service, 'remember');
    const c = makeContext({ headers: { cookie: header.split(';')[0]! } });
    const session = await service.load(c.ctx);
    session.clear();
    session.regenerate();
    await service.commit(c.ctx, session);
    const signedOut = c.response.setCookies()[0]!;
    expect(signedOut).toMatch(/Max-Age=3600/);
    const next = makeContext({ headers: { cookie: signedOut.split(';')[0]! } });
    const again = await service.load(next.ctx);
    expect(again.persistence).toBeUndefined();
    again.set('user', 'u2');
    again.regenerate();
    await service.commit(next.ctx, again);
    expect(next.response.setCookies()[0]).toMatch(/Max-Age=3600/);
  });

  it('keeps the expiry of a session that never chose', async () => {
    const { service, clock } = await build(extra());
    const header = await signIn(service);
    clock.advance(600_000);
    const c = makeContext({ headers: { cookie: header.split(';')[0]! } });
    const session = await service.load(c.ctx);
    session.clear();
    await service.commit(c.ctx, session);
    expect(c.response.setCookies()[0]).toMatch(/Max-Age=3000/);
  });
});

describe('setPersistence refusals', () => {
  it("refuses 'remember' without rememberMaxAge, and any other value", async () => {
    const { service } = await build();
    const session = await service.load(makeContext().ctx);
    expect(() => session.setPersistence('remember')).toThrow(/rememberMaxAge/);
    expect(() => session.setPersistence('forever' as never)).toThrow(TypeError);
    expect(session.persistence).toBeUndefined();
    expect(() => session.setPersistence('browser')).not.toThrow();
  });
});

describe('sign-out markers', () => {
  it('live maxAge without rememberMaxAge, and rememberMaxAge with it', async () => {
    for (const [options, expected] of [
      [{}, HOUR * 1000 + 1000],
      [{ rememberMaxAge: 7 * DAY }, 7 * DAY * 1000 + 1000],
    ] as const) {
      const store = new RecordingStore();
      const { service } = await build({ ...options, store });
      const header = await signIn(service);
      const c = makeContext({ headers: { cookie: header.split(';')[0]! } });
      const session = await service.load(c.ctx);
      session.destroy();
      await service.commit(c.ctx, session);
      const marker = [...store.ttls.entries()].find(([key]) => key.startsWith('revoked:'));
      expect(marker?.[1]).toBe(expected);
    }
  });

  it('refuse a request that loaded the session more than maxAge ago only when no longer lifetime exists', async () => {
    for (const [options, refused] of [
      [{}, true],
      [{ rememberMaxAge: 7 * DAY }, false],
    ] as const) {
      const store = new RecordingStore();
      const { service, clock } = await build({ ...options, store, storeCommit: 'snapshot' });
      const header = await signIn(service);
      const c = makeContext({ headers: { cookie: header.split(';')[0]! } });
      const session = await service.load(c.ctx);
      session.set('later', 1);
      clock.advance(HOUR * 1000);
      const outcome = await service.commit(c.ctx, session);
      expect(outcome === 'refused').toBe(refused);
    }
  });
});

describe('options and snapshot parsing', () => {
  it('validates rememberMaxAge and derives the longest lifetime', () => {
    expect(resolveSessionConfig({ maxAge: HOUR }).longestLifetimeMs).toBe(HOUR * 1000);
    expect(resolveSessionConfig({ maxAge: HOUR }).rememberMaxAgeMs).toBeUndefined();
    const config = resolveSessionConfig({ maxAge: HOUR, rememberMaxAge: DAY });
    expect(config.rememberMaxAgeMs).toBe(DAY * 1000);
    expect(config.longestLifetimeMs).toBe(DAY * 1000);
    expect(() => resolveSessionConfig({ maxAge: DAY, rememberMaxAge: HOUR })).toThrow(
      /at least 'maxAge'/,
    );
    expect(() => resolveSessionConfig({ rememberMaxAge: 0 })).toThrow(/positive/);
    expect(() => resolveSessionConfig({ rememberMaxAge: Number.NaN })).toThrow(/positive/);
  });

  it('accepts only the two persistence values in a snapshot', () => {
    const base = { id: 'a', data: {}, exp: 1, seen: 1 };
    expect(parseSnapshot(JSON.stringify({ ...base, life: 'remember' }))?.life).toBe('remember');
    expect(parseSnapshot(JSON.stringify({ ...base, life: 'browser' }))?.life).toBe('browser');
    expect(parseSnapshot(JSON.stringify(base))?.life).toBeUndefined();
    expect(parseSnapshot(JSON.stringify({ ...base, life: 'forever' }))).toBeNull();
  });
});

it('tells the store which writes only extend the lifetime', async () => {
  const given: unknown[] = [];
  class WatchedStore extends RecordingStore {
    override write(id: string, data: SessionData, ttlMs: number, options?: unknown): Promise<void> {
      given.push(options);
      return super.write(id, data, ttlMs);
    }
  }
  const { service, clock } = await build({ store: new WatchedStore(), rolling: true });
  const cookie = (await signIn(service)).split(';')[0]!;
  clock.advance(1_000);
  const read = makeContext({ headers: { cookie } });
  await service.commit(read.ctx, await service.load(read.ctx));
  const change = makeContext({ headers: { cookie } });
  const session = await service.load(change.ctx);
  session.set('cart', 1);
  await service.commit(change.ctx, session);
  expect(given).toEqual([undefined, { refreshOnly: true }, undefined]);
});

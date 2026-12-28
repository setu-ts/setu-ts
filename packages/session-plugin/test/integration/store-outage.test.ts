/**
 * Integration — a session store that cannot be reached answers 503 (or 504 on
 * a timeout) without the driver text reaching a client, leaves requests that
 * need no stored session alone, and answers again once the store recovers.
 *
 * @module
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ISessionStore, SessionData } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { errorHandler } from '@setu-ts/exceptions';
import { RuntimePlugin } from '@setu-ts/runtime';

import { getSession, SessionPlugin } from '../../src/index.ts';

const SECRET = 'test-session-secret-at-least-32-chars';

/** The connection-refused shape a Redis driver throws. */
function connectionRefused(): Error {
  return Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), {
    code: 'ECONNREFUSED',
  });
}

/** An in-memory store whose named method can be switched to fail. */
class SwitchableStore implements ISessionStore {
  readonly rows = new Map<string, SessionData>();
  failure: 'read' | 'write' | 'destroy' | undefined;
  failureMode: 'refused' | 'timeout' = 'refused';

  #fail(method: 'read' | 'write' | 'destroy'): Promise<void> {
    if (this.failure !== method) return Promise.resolve();
    return Promise.reject(
      this.failureMode === 'timeout' ? new Error('Command timed out') : connectionRefused(),
    );
  }

  async read(id: string): Promise<SessionData | null> {
    await this.#fail('read');
    const row = this.rows.get(id);
    return row === undefined ? null : structuredClone(row);
  }

  async write(id: string, data: SessionData): Promise<void> {
    await this.#fail('write');
    this.rows.set(id, structuredClone(data));
  }

  async destroy(id: string): Promise<boolean> {
    await this.#fail('destroy');
    return this.rows.delete(id);
  }
}

const running: IKernelApplication[] = [];

afterEach(async () => {
  for (const app of running.splice(0)) await app.stop();
});

/** Builds an app over a switchable store, with session routes. */
async function build(): Promise<{
  readonly app: IKernelApplication;
  readonly store: SwitchableStore;
}> {
  const store = new SwitchableStore();
  const app = createApplication({
    plugins: [RuntimePlugin(), SessionPlugin({ secret: SECRET, store })],
  });
  app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0 });
  app.router.get('/me', (ctx) =>
    ctx.response.json({ count: getSession(ctx).get<number>('count') ?? null }),
  );
  app.router.get('/plain', (ctx) => ctx.response.text('plain'));
  app.router.post('/touch', (ctx) => {
    const session = getSession(ctx);
    const count = (session.get<number>('count') ?? 0) + 1;
    session.set('count', count);
    return ctx.response.json({ count });
  });
  app.router.post('/destroy', (ctx) => {
    getSession(ctx).destroy();
    return ctx.response.json({ ok: true });
  });
  await app.start();
  running.push(app);
  return { app, store };
}

/** Creates a stored session and returns its cookie header value. */
async function storedSession(app: IKernelApplication): Promise<string> {
  const response = await app.inject({ method: 'POST', url: '/touch' });
  expect(response.statusCode).toBe(200);
  const header = response.headers.getSetCookie()[0];
  if (header === undefined) throw new Error('expected a session cookie');
  return header.split(';')[0] ?? '';
}

/** Asserts a Problem Details answer carries no store error text. */
function expectNoStoreText(body: string | null): void {
  if (body === null) throw new Error('expected a response body');
  expect(body).not.toContain('ECONNREFUSED');
  expect(body).not.toContain('6379');
  expect(body).not.toContain('Command timed out');
}

describe('a session store outage', () => {
  it('answers 503 and 504 on read failures, and leaves cookie-less requests alone', async () => {
    const { app, store } = await build();
    const cookie = await storedSession(app);

    store.failure = 'read';
    const refused = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { cookie },
    });
    expect(refused.statusCode).toBe(503);
    expect(refused.headers.get('content-type')).toBe('application/problem+json');
    expect(refused.json()).toMatchObject({
      status: 503,
      title: 'Service Unavailable',
    });
    expectNoStoreText(refused.body);

    const plain = await app.inject({ method: 'GET', url: '/plain' });
    expect(plain.statusCode).toBe(200);
    expect(plain.body).toBe('plain');

    store.failureMode = 'timeout';
    const timedOut = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { cookie },
    });
    expect(timedOut.statusCode).toBe(504);
    expect(timedOut.json()).toMatchObject({
      status: 504,
      title: 'Gateway Timeout',
    });
    expectNoStoreText(timedOut.body);

    store.failure = undefined;
    const recovered = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { cookie },
    });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toEqual({ count: 1 });
  });

  it('answers 503 on write failures and commits once the store recovers', async () => {
    const { app, store } = await build();
    const cookie = await storedSession(app);

    store.failure = 'write';
    const refused = await app.inject({
      method: 'POST',
      url: '/touch',
      headers: { cookie },
    });
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({
      status: 503,
      title: 'Service Unavailable',
    });
    expectNoStoreText(refused.body);

    store.failure = undefined;
    const recovered = await app.inject({
      method: 'POST',
      url: '/touch',
      headers: { cookie },
    });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toEqual({ count: 2 });
    const readBack = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { cookie },
    });
    expect(readBack.json()).toEqual({ count: 2 });
  });

  it('answers 503 when destroying a stored session fails, and destroys it once recovered', async () => {
    const { app, store } = await build();
    const cookie = await storedSession(app);

    store.failure = 'destroy';
    const refused = await app.inject({
      method: 'POST',
      url: '/destroy',
      headers: { cookie },
    });
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({
      status: 503,
      title: 'Service Unavailable',
    });
    expectNoStoreText(refused.body);

    store.failure = undefined;
    const recovered = await app.inject({
      method: 'POST',
      url: '/destroy',
      headers: { cookie },
    });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toEqual({ ok: true });

    const after = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { cookie },
    });
    expect(after.json()).toEqual({ count: null });
  });
});

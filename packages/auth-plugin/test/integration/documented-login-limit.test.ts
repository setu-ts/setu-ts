/**
 * The sign-in recipe of `docs/auth-limits-events.md`, "Limit sign-in attempts for one account",
 * through a real kernel application: one limiter by address, then one by email.
 *
 * The code between the markers is the recipe's own, so a change here changes the document too.
 *
 * @module
 */
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import type { IRequestContext, IRouterApi } from '@setu-ts/common';
import { errorHandler } from '@setu-ts/exceptions';
import { ipSecurityMiddleware, requestSizeMiddleware } from '@setu-ts/http-security-plugin';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { AuthPlugin, defaultRateLimitKey, rateLimitMiddleware } from '../../src/index.ts';
import type { RateLimitResult, RateLimitStore } from '../../src/index.ts';

// recipe:start
/**
 * The login route, with and without a trailing slash: the router serves both.
 * Pass it to `AuthPlugin({ middleware: { exclude: [LOGIN_ROUTE] } })`.
 */
export const LOGIN_ROUTE = /^\/login\/?$/;

/** The email that was sent, in the form the counter uses, or the caller's address without one. */
async function emailKey(ctx: IRequestContext): Promise<string> {
  const body = await ctx.request.json<{ email?: unknown } | null>();
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  return email === '' ? defaultRateLimitKey(ctx) : `email:${email.slice(0, 254)}`;
}

export function registerLogin(router: IRouterApi, store: RateLimitStore): void {
  const windowMs = 15 * 60_000;
  router.post('/login', {
    middleware: [
      requestSizeMiddleware({ maxBodySize: 4_096 }),
      rateLimitMiddleware({ policyName: 'login-client', windowMs, max: 20, store }),
      rateLimitMiddleware({
        policyName: 'login-email',
        windowMs,
        max: 10,
        store,
        keyGenerator: emailKey,
      }),
    ],
    handler: async (ctx) => {
      const form = await ctx.request.json<{ email?: unknown; password?: unknown } | null>();
      if (typeof form?.email !== 'string' || typeof form.password !== 'string') {
        return ctx.response.status(400).json({ error: 'Send an email and a password' });
      }
      // …check the password and sign the user in
      return ctx.response.json({ email: form.email });
    },
  });
}
// recipe:end

const CLIENT = 'p:12:login-client|w:900000|';
const EMAIL = 'p:11:login-email|w:900000|';

let app: IKernelApplication;
let counts: Map<string, number>;

/** Starts the recipe over a store whose counters the test can read. */
async function start(): Promise<void> {
  counts = new Map();
  const store: RateLimitStore = {
    increment(key: string): Promise<RateLimitResult> {
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return Promise.resolve({ count, resetTime: Number.MAX_SAFE_INTEGER });
    },
    reset(key: string): Promise<void> {
      counts.delete(key);
      return Promise.resolve();
    },
  };
  app = createApplication({
    plugins: [
      RuntimePlugin(),
      AuthPlugin({
        apiKey: { header: 'x-api-key', validate: (key) => Promise.resolve({ id: key }) },
        middleware: { exclude: [LOGIN_ROUTE] },
      }),
    ],
  });
  app.middleware.add(errorHandler(), { priority: 0 });
  app.middleware.add(ipSecurityMiddleware({ trustProxy: true }), { priority: 100 });
  registerLogin(app.router, store);
  await app.start();
}

/** Posts `body` as the login form of the client at `address`. */
function login(address: string, body: string, apiKey?: string, path = '/login'): Promise<Response> {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(new TextEncoder().encode(body).length),
        'x-forwarded-for': address,
        ...(apiKey === undefined ? {} : { 'x-api-key': apiKey }),
      },
      body,
    }),
  );
}

describe('documented sign-in limits', () => {
  afterEach(async () => {
    await app.stop();
  });

  it('is the code the guide shows', async () => {
    await start();
    const own = await readFile(new URL(import.meta.url), 'utf8');
    const recipe = own.split('// recipe:start\n')[1].split('// recipe:end')[0].trim();
    const guide = await readFile(
      new URL('../../../../docs/auth-limits-events.md', import.meta.url),
      'utf8',
    );
    expect(guide).toContain(recipe);
  });

  it('counts one email from many clients together, however it is written', async () => {
    await start();
    for (let client = 1; client <= 10; client++) {
      const email = client % 2 === 0 ? ' Ann@Example.com ' : 'ann@example.com';
      const response = await login(
        `203.0.113.${client}`,
        JSON.stringify({ email, password: 'pw' }),
      );
      expect(response.status).toBe(200);
      // The handler can still read the body the key was taken from.
      expect(await response.json()).toEqual({ email });
    }
    const refused = await login(
      '203.0.113.99',
      JSON.stringify({ email: 'ann@example.com', password: 'pw' }),
    );
    expect(refused.status).toBe(429);
    expect(counts.get(`${EMAIL}email:ann@example.com`)).toBe(11);
    // Another account is not affected.
    expect(
      (await login('203.0.113.99', JSON.stringify({ email: 'bob@example.com', password: 'pw' })))
        .status,
    ).toBe(200);
  });

  it('refuses a client over its own limit before the email is counted', async () => {
    await start();
    for (let attempt = 1; attempt <= 20; attempt++) {
      const body = JSON.stringify({ email: `user${attempt}@example.com`, password: 'pw' });
      expect((await login('203.0.113.1', body)).status).toBe(200);
    }
    const refused = await login(
      '203.0.113.1',
      JSON.stringify({ email: 'ann@example.com', password: 'pw' }),
    );
    expect(refused.status).toBe(429);
    expect(counts.get(`${CLIENT}ip:203.0.113.1`)).toBe(21);
    expect(counts.has(`${EMAIL}email:ann@example.com`)).toBe(false);
  });

  it('counts a client by address, whichever user it is signed in as', async () => {
    await start();
    for (const path of ['/login', '/login/']) {
      for (const user of ['ann', 'bob']) {
        const body = JSON.stringify({ email: `${user}@example.com`, password: 'pw' });
        expect((await login('203.0.113.1', body, user, path)).status).toBe(200);
      }
      // Without an email the second limit falls back to the same address.
      expect((await login('203.0.113.1', '{}', 'ann', path)).status).toBe(400);
    }
    expect(counts.get(`${CLIENT}ip:203.0.113.1`)).toBe(6);
    expect([...counts.keys()].filter((key) => key.includes('user:'))).toEqual([]);
  });

  it.each(['{}', 'null', '{"email":5}', '{"email":"  "}'])(
    'counts the client when the body %s names no email',
    async (body) => {
      await start();
      expect((await login('203.0.113.1', body)).status).toBe(400);
      expect([...counts.keys()]).toEqual([`${CLIENT}ip:203.0.113.1`, `${EMAIL}ip:203.0.113.1`]);
    },
  );

  it('counts at most 254 characters of an email', async () => {
    await start();
    await login('203.0.113.1', JSON.stringify({ email: 'a'.repeat(400) }));
    expect(counts.has(`${EMAIL}email:${'a'.repeat(254)}`)).toBe(true);
  });

  it('refuses a large body before anything is counted, and one that is not JSON as 400', async () => {
    await start();
    const large = await login('203.0.113.1', JSON.stringify({ email: 'a'.repeat(5_000) }));
    expect(large.status).toBe(413);
    expect(counts.size).toBe(0);
    expect((await login('203.0.113.1', '{')).status).toBe(400);
  });
});

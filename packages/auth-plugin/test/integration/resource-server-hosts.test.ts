/**
 * Per-host resource and audience at the real kernel surface (M143l §3.7, revised
 * D7): a tenant host served by `resourceServer.resourceHosts` gets its own
 * metadata document and `resource_metadata` challenge, a host the predicate
 * rejects gets the fixed value, a spoofed `Host` without a trusted proxy hop is
 * the request's own URL host (which the predicate decides), and — the RFC 8707
 * binding — a token whose `aud` is one tenant host's resource is accepted on
 * that host and refused on every other host.
 *
 * The tenant host is resolved by `MultiTenancyPlugin`'s subdomain resolver, so
 * the hosts are real, resolvable hosts rather than arbitrary strings.
 *
 * @module
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';
import { HttpSecurityPlugin } from '@setu-ts/http-security-plugin';
import { AuthPlugin, authMiddleware, requireAuth } from '../../src/index.ts';
import type { TrustedIssuer } from '../../src/index.ts';
import {
  createFakeHttp,
  generateTestKey,
  signToken,
  type TestKey,
} from '../fixtures/issuer-tokens.ts';

const BASE = 'https://base.test/mcp';
const METADATA_PATH = '/.well-known/oauth-protected-resource/mcp';

/** The issuer, whose fixed `audience` is `api` (not any tenant host). */
const ISSUER: TrustedIssuer = {
  name: 'idp',
  issuer: 'https://idp.test',
  audience: 'api',
  keys: { jwksUri: 'https://idp.test/jwks' },
  toPrincipal: (claims) => ({ id: String(claims.sub) }),
};

describe('resource-server per-host resource and audience (M143l §3.7)', () => {
  let app: IKernelApplication;
  /** The issuer's signing key: the JWKS the app fetches and the token signer. */
  let signingKey: TestKey;

  beforeAll(async () => {
    signingKey = await generateTestKey('RS256', 'k1');
    const fake = createFakeHttp({ 'https://idp.test/jwks': { body: { keys: [signingKey.jwk] } } });
    app = createApplication({
      plugins: [
        RuntimePlugin(),
        // The tenant host is a real, resolvable host: the first subdomain label.
        MultiTenancyPlugin({ resolver: 'subdomain', subdomain: { baseDomain: 'test' } }),
        AuthPlugin({
          issuers: [ISSUER],
          http: fake.http,
          resourceServer: {
            resource: BASE,
            // Accept every `*.test` host except `bad.*` (the rejected host).
            resourceHosts: (origin) =>
              origin.host.endsWith('.test') && !origin.host.startsWith('bad.'),
          },
        }),
      ],
    });
    app.router.get('/protected', {
      middleware: [requireAuth()],
      handler: (ctx) => ctx.response.json({ id: ctx.request.user!.id }),
    });
    await app.start();
  });

  afterAll(async () => {
    await app.stop();
  });

  /** Fetches `https://host${path}` and returns the status, headers and body. */
  async function json(host: string, path: string, headers: Record<string, string> = {}) {
    const response = await app.fetch(new Request(`https://${host}${path}`, { headers }));
    const body = response.body === null ? undefined : await response.text();
    return { status: response.status, headers: response.headers, body };
  }

  it('serves the tenant host its own metadata (its own `resource`)', async () => {
    const { status, body } = await json('acme.test', METADATA_PATH);
    expect(status).toBe(200);
    expect(JSON.parse(body as string)).toMatchObject({ resource: 'https://acme.test/mcp' });
  });

  it('leaves the base host unchanged', async () => {
    const { status, body } = await json('base.test', METADATA_PATH);
    expect(status).toBe(200);
    expect(JSON.parse(body as string)).toMatchObject({ resource: BASE });
  });

  it('serves a host the predicate rejects the fixed value', async () => {
    const { body } = await json('bad.test', METADATA_PATH);
    expect(JSON.parse(body as string)).toMatchObject({ resource: BASE });
  });

  it('treats a spoofed Host without a trusted proxy hop as the request URL host', async () => {
    // No http-security, so there is no trusted proxy hop: the origin is the
    // request URL's host (`acme.test`), not the `Host` header (`evil.test`).
    const { body } = await json('acme.test', METADATA_PATH, { host: 'evil.test' });
    expect(JSON.parse(body as string)).toMatchObject({ resource: 'https://acme.test/mcp' });
  });

  it('names the tenant host in the challenge `resource_metadata`', async () => {
    const { status, headers } = await json('acme.test', '/protected');
    expect(status).toBe(401);
    expect(headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="https://acme.test${METADATA_PATH}"`,
    );
  });

  it('names the base host in the challenge `resource_metadata`', async () => {
    const { headers } = await json('base.test', '/protected');
    expect(headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="https://base.test${METADATA_PATH}"`,
    );
  });

  it('accepts a token whose `aud` is the tenant host resource on that host only (RFC 8707)', async () => {
    // Sign with the issuer's `k1` key (the key-set cache already fetched its
    // JWKS in `beforeAll`), naming the tenant host as the `aud`.
    const token = await signToken(
      signingKey,
      {
        iss: 'https://idp.test',
        aud: 'https://acme.test/mcp',
        sub: 'u1',
        exp: 2_000_000_000,
      },
      { kid: 'k1' },
    );

    // Accepted on the tenant host the token names.
    const accepted = await json('acme.test', '/protected', { authorization: `Bearer ${token}` });
    expect(accepted.status).toBe(200);

    // Refused on another tenant host: the token's `aud` is not that host's
    // resource, and it is not the fixed `api` audience.
    const refusedOther = await json('other.test', '/protected', {
      authorization: `Bearer ${token}`,
    });
    expect(refusedOther.status).toBe(401);

    // Refused on the base host: `extraAudience` is absent there.
    const refusedBase = await json('base.test', '/protected', {
      authorization: `Bearer ${token}`,
    });
    expect(refusedBase.status).toBe(401);
  });
});

/**
 * D21: the `resourceHosts` predicate runs before the per-origin cache, so a
 * host the application stops accepting is refused on its very next request —
 * both its metadata document and a token whose `aud` named that host.
 */
describe('resource-server host revocation (D21)', () => {
  let app: IKernelApplication;
  let signingKey: TestKey;
  const accepted = new Set(['https://acme.test']);

  beforeAll(async () => {
    signingKey = await generateTestKey('RS256', 'k1');
    const fake = createFakeHttp({ 'https://idp.test/jwks': { body: { keys: [signingKey.jwk] } } });
    app = createApplication({
      plugins: [
        RuntimePlugin(),
        MultiTenancyPlugin({ resolver: 'subdomain', subdomain: { baseDomain: 'test' } }),
        AuthPlugin({
          issuers: [ISSUER],
          http: fake.http,
          resourceServer: {
            resource: BASE,
            resourceHosts: (origin) => accepted.has(origin.origin),
          },
        }),
      ],
    });
    app.router.get('/protected', {
      middleware: [requireAuth()],
      handler: (ctx) => ctx.response.json({ id: ctx.request.user!.id }),
    });
    await app.start();
  });

  afterAll(async () => {
    await app.stop();
  });

  /** Fetches `https://host${path}` and returns the status and body. */
  async function json(host: string, path: string, headers: Record<string, string> = {}) {
    const response = await app.fetch(new Request(`https://${host}${path}`, { headers }));
    const body = response.body === null ? undefined : await response.text();
    return { status: response.status, body };
  }

  it('refuses a removed host on its next metadata request and token request', async () => {
    const token = await signToken(
      signingKey,
      { iss: 'https://idp.test', aud: 'https://acme.test/mcp', sub: 'u1', exp: 2_000_000_000 },
      { kid: 'k1' },
    );

    // Accepted while the predicate still accepts the host.
    const before = await json('acme.test', '/protected', { authorization: `Bearer ${token}` });
    expect(before.status).toBe(200);
    expect(JSON.parse((await json('acme.test', METADATA_PATH)).body as string)).toMatchObject({
      resource: 'https://acme.test/mcp',
    });

    accepted.delete('https://acme.test');

    // The very next request falls back to the fixed resource: the cached
    // accepted answer is never consulted before the predicate.
    expect(JSON.parse((await json('acme.test', METADATA_PATH)).body as string)).toMatchObject({
      resource: BASE,
    });
    const after = await json('acme.test', '/protected', { authorization: `Bearer ${token}` });
    expect(after.status).toBe(401);
  });
});

/**
 * The audience follows the proxy-aware origin (M143l §3.7, revised / review
 * H2): behind a TLS-terminating proxy the request URL is plain http, but the
 * challenge and metadata name the published https origin, so the accepted
 * `aud` must be that origin's resource. A token for one host is refused on
 * every other host, and the forwarded origin is believed only from a trusted
 * hop.
 */
describe('resource-server audience follows the proxy-aware origin (review H2)', () => {
  let app: IKernelApplication;
  let signingKey: TestKey;

  beforeAll(async () => {
    signingKey = await generateTestKey('RS256', 'k1');
    const fake = createFakeHttp({ 'https://idp.test/jwks': { body: { keys: [signingKey.jwk] } } });
    app = createApplication({
      plugins: [
        RuntimePlugin(),
        // The proxy at 10.0.0.0/8 writes X-Forwarded-Proto/Host itself.
        HttpSecurityPlugin({
          ipSecurity: {
            trustProxy: true,
            trustedProxies: ['10.0.0.0/8'],
            trustForwardedHost: true,
          },
        }),
        AuthPlugin({
          issuers: [ISSUER],
          http: fake.http,
          resourceServer: {
            resource: BASE,
            resourceHosts: (o) => o.host.endsWith('.test') && !o.host.startsWith('bad.'),
          },
        }),
      ],
    });
    app.router.get('/protected', {
      middleware: [requireAuth()],
      handler: (ctx) => ctx.response.json({ id: ctx.request.user!.id }),
    });
    await app.start();
  });

  afterAll(async () => {
    await app.stop();
  });

  /** The forwarded headers a TLS-terminating proxy in front of `host` would write. */
  const forwarded = (host: string): Record<string, string> => ({
    // The proxy appends the real client, so http-security selects it from the
    // forwarded chain and publishes the forwarded origin.
    'X-Forwarded-For': '192.0.2.1',
    'X-Forwarded-Proto': 'https',
    'X-Forwarded-Host': host,
  });

  it('accepts a tenant-host token behind a trusted proxy (aud = published origin)', async () => {
    const token = await signToken(
      signingKey,
      { iss: 'https://idp.test', aud: 'https://acme.test/mcp', sub: 'u1', exp: 2_000_000_000 },
      { kid: 'k1' },
    );
    // The request URL is plain http on the tenant host; the proxy published
    // https. The audience is the published origin's resource.
    const response = await app.inject({
      method: 'GET',
      url: 'http://acme.test/protected',
      ip: '10.1.2.3',
      headers: { ...forwarded('acme.test'), authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
  });

  it('refuses the same forwarded headers from an untrusted hop', async () => {
    const token = await signToken(
      signingKey,
      { iss: 'https://idp.test', aud: 'https://acme.test/mcp', sub: 'u1', exp: 2_000_000_000 },
      { kid: 'k1' },
    );
    // The peer is not in trustedProxies, so the forwarded origin is not
    // believed: the origin is the request URL's (http://acme.test), which the
    // predicate accepts but is not an acceptable https resource, so no extra
    // audience is recorded and the token is refused.
    const response = await app.inject({
      method: 'GET',
      url: 'http://acme.test/protected',
      ip: '198.51.100.9',
      headers: { ...forwarded('acme.test'), authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(401);
  });

  it('refuses a token for acme presented on beta', async () => {
    const token = await signToken(
      signingKey,
      { iss: 'https://idp.test', aud: 'https://acme.test/mcp', sub: 'u1', exp: 2_000_000_000 },
      { kid: 'k1' },
    );
    // Presented on a different tenant host: the accepted extra audience is
    // beta's resource, not acme's, so the token is refused (RFC 8707 binding).
    const response = await app.inject({
      method: 'GET',
      url: 'http://beta.test/protected',
      ip: '10.1.2.3',
      headers: { ...forwarded('beta.test'), authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(401);
  });
});

/**
 * The per-host audience follows the route-level entry points (review-2 G7):
 * `middleware: false` with a route-level `authMiddleware()`, and an excluded
 * path that attaches `authMiddleware()` itself, both reach the issuer strategy
 * without passing through the plugin's global `auth` middleware. The accepted
 * extra audience must be recorded by `authMiddleware()` itself, so a token for
 * the tenant host is accepted on that host and refused on every other host.
 */
describe('resource-server per-host audience without the global middleware (review-2 G7)', () => {
  let app: IKernelApplication;
  let signingKey: TestKey;

  beforeAll(async () => {
    signingKey = await generateTestKey('RS256', 'k1');
    const fake = createFakeHttp({ 'https://idp.test/jwks': { body: { keys: [signingKey.jwk] } } });
    app = createApplication({
      plugins: [
        RuntimePlugin(),
        MultiTenancyPlugin({ resolver: 'subdomain', subdomain: { baseDomain: 'test' } }),
        AuthPlugin({
          issuers: [ISSUER],
          http: fake.http,
          middleware: false,
          resourceServer: {
            resource: BASE,
            resourceHosts: (origin) =>
              origin.host.endsWith('.test') && !origin.host.startsWith('bad.'),
          },
        }),
      ],
    });
    app.router.get('/protected', {
      middleware: [authMiddleware(), requireAuth()],
      handler: (ctx) => ctx.response.json({ id: ctx.request.user!.id }),
    });
    await app.start();
  });

  afterAll(async () => {
    await app.stop();
  });

  /** Fetches `https://host${path}` and returns the status, headers and body. */
  async function json(host: string, path: string, headers: Record<string, string> = {}) {
    const response = await app.fetch(new Request(`https://${host}${path}`, { headers }));
    const body = response.body === null ? undefined : await response.text();
    return { status: response.status, headers: response.headers, body };
  }

  function acmeToken(): Promise<string> {
    return signToken(
      signingKey,
      { iss: 'https://idp.test', aud: 'https://acme.test/mcp', sub: 'u1', exp: 2_000_000_000 },
      { kid: 'k1' },
    );
  }

  it('accepts a tenant-host token on the tenant host with no global middleware', async () => {
    const token = await acmeToken();
    const accepted = await json('acme.test', '/protected', { authorization: `Bearer ${token}` });
    expect(accepted.status).toBe(200);
  });

  it('refuses the same token on beta', async () => {
    const token = await acmeToken();
    const refused = await json('beta.test', '/protected', { authorization: `Bearer ${token}` });
    expect(refused.status).toBe(401);
  });
});

describe('resource-server per-host audience on an excluded path with route-level auth (review-2 G7)', () => {
  let app: IKernelApplication;
  let signingKey: TestKey;

  beforeAll(async () => {
    signingKey = await generateTestKey('RS256', 'k1');
    const fake = createFakeHttp({ 'https://idp.test/jwks': { body: { keys: [signingKey.jwk] } } });
    app = createApplication({
      plugins: [
        RuntimePlugin(),
        MultiTenancyPlugin({ resolver: 'subdomain', subdomain: { baseDomain: 'test' } }),
        AuthPlugin({
          issuers: [ISSUER],
          http: fake.http,
          middleware: { exclude: ['/excluded'] },
          resourceServer: {
            resource: BASE,
            resourceHosts: (origin) =>
              origin.host.endsWith('.test') && !origin.host.startsWith('bad.'),
          },
        }),
      ],
    });
    app.router.get('/excluded', {
      middleware: [authMiddleware(), requireAuth()],
      handler: (ctx) => ctx.response.json({ id: ctx.request.user!.id }),
    });
    await app.start();
  });

  afterAll(async () => {
    await app.stop();
  });

  async function json(host: string, path: string, headers: Record<string, string> = {}) {
    const response = await app.fetch(new Request(`https://${host}${path}`, { headers }));
    const body = response.body === null ? undefined : await response.text();
    return { status: response.status, headers: response.headers, body };
  }

  function acmeToken(): Promise<string> {
    return signToken(
      signingKey,
      { iss: 'https://idp.test', aud: 'https://acme.test/mcp', sub: 'u1', exp: 2_000_000_000 },
      { kid: 'k1' },
    );
  }

  it('accepts a tenant-host token on the tenant host on an excluded path', async () => {
    const token = await acmeToken();
    const accepted = await json('acme.test', '/excluded', { authorization: `Bearer ${token}` });
    expect(accepted.status).toBe(200);
  });

  it('refuses the same token on beta', async () => {
    const token = await acmeToken();
    const refused = await json('beta.test', '/excluded', { authorization: `Bearer ${token}` });
    expect(refused.status).toBe(401);
  });
});

/**
 * The forwarded host differs from the request URL's host (review-2 G7): the
 * published origin is the proxy's `X-Forwarded-Host`, not the internal `Host`,
 * so a token for the forwarded host is accepted. The request URL is plain http
 * on the internal host; the proxy published https.
 */
describe('resource-server per-host audience behind a trusted proxy (review-2 G7)', () => {
  let app: IKernelApplication;
  let signingKey: TestKey;

  beforeAll(async () => {
    signingKey = await generateTestKey('RS256', 'k1');
    const fake = createFakeHttp({ 'https://idp.test/jwks': { body: { keys: [signingKey.jwk] } } });
    app = createApplication({
      plugins: [
        RuntimePlugin(),
        HttpSecurityPlugin({
          ipSecurity: {
            trustProxy: true,
            trustedProxies: ['10.0.0.0/8'],
            trustForwardedHost: true,
          },
        }),
        AuthPlugin({
          issuers: [ISSUER],
          http: fake.http,
          resourceServer: {
            resource: BASE,
            resourceHosts: (o) => o.host.endsWith('.test') && !o.host.startsWith('bad.'),
          },
        }),
      ],
    });
    app.router.get('/protected', {
      middleware: [requireAuth()],
      handler: (ctx) => ctx.response.json({ id: ctx.request.user!.id }),
    });
    await app.start();
  });

  afterAll(async () => {
    await app.stop();
  });

  /** The forwarded headers a TLS-terminating proxy in front of `host` would write. */
  const forwarded = (host: string): Record<string, string> => ({
    'X-Forwarded-For': '192.0.2.1',
    'X-Forwarded-Proto': 'https',
    'X-Forwarded-Host': host,
  });

  it('accepts a token for the forwarded host while the URL host is internal', async () => {
    const token = await signToken(
      signingKey,
      { iss: 'https://idp.test', aud: 'https://acme.test/mcp', sub: 'u1', exp: 2_000_000_000 },
      { kid: 'k1' },
    );
    // The request URL is plain http on the internal host; the proxy published
    // https://acme.test. The audience is the published origin's resource.
    const response = await app.inject({
      method: 'GET',
      url: 'http://upstream.internal/protected',
      ip: '10.1.2.3',
      headers: { ...forwarded('acme.test'), authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
  });

  it('refuses the same token when the forwarded host is beta', async () => {
    const token = await signToken(
      signingKey,
      { iss: 'https://idp.test', aud: 'https://acme.test/mcp', sub: 'u1', exp: 2_000_000_000 },
      { kid: 'k1' },
    );
    const response = await app.inject({
      method: 'GET',
      url: 'http://upstream.internal/protected',
      ip: '10.1.2.3',
      headers: { ...forwarded('beta.test'), authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(401);
  });

  it('refuses the same forwarded headers from an untrusted hop', async () => {
    const token = await signToken(
      signingKey,
      { iss: 'https://idp.test', aud: 'https://acme.test/mcp', sub: 'u1', exp: 2_000_000_000 },
      { kid: 'k1' },
    );
    // The peer is not in trustedProxies, so the forwarded origin is not
    // believed: the origin is the request URL's (http://upstream.internal),
    // which the predicate refuses (it accepts only `*.test` hosts), so no extra
    // audience is recorded and the token is refused.
    const response = await app.inject({
      method: 'GET',
      url: 'http://upstream.internal/protected',
      ip: '198.51.100.9',
      headers: { ...forwarded('acme.test'), authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(401);
  });
});

/**
 * H2 negative: the audience recorder runs only for a request that carries a
 * bearer credential. A headerless request on a non-base host must not call the
 * predicate — the route answers 200, so no 401 challenge runs either.
 */
describe('resource-server audience recorder skips a headerless request (H2)', () => {
  let app: IKernelApplication;
  let predicateCalls = 0;

  beforeAll(async () => {
    app = createApplication({
      plugins: [
        RuntimePlugin(),
        MultiTenancyPlugin({ resolver: 'subdomain', subdomain: { baseDomain: 'test' } }),
        AuthPlugin({
          issuers: [ISSUER],
          middleware: false,
          resourceServer: {
            resource: BASE,
            resourceHosts: () => {
              predicateCalls += 1;
              return true;
            },
          },
        }),
      ],
    });
    app.router.get('/public', {
      middleware: [authMiddleware()],
      handler: (ctx) => ctx.response.json({ ok: true }),
    });
    await app.start();
  });

  afterAll(async () => {
    await app.stop();
  });

  it('does not call the predicate when there is no Authorization header', async () => {
    predicateCalls = 0;
    const response = await app.fetch(new Request('https://acme.test/public'));
    expect(response.status).toBe(200);
    await response.text();
    expect(predicateCalls).toBe(0);
  });
});

/**
 * D23: a predicate whose result is not `true` — here an async lookup that
 * returns a Promise — is treated as `false`, so a tenant-host token is
 * refused instead of every host being accepted.
 */
describe('resource-server predicate returning a Promise (D23)', () => {
  let app: IKernelApplication;
  let signingKey: TestKey;
  const warnings: string[] = [];

  beforeAll(async () => {
    signingKey = await generateTestKey('RS256', 'k1');
    const fake = createFakeHttp({ 'https://idp.test/jwks': { body: { keys: [signingKey.jwk] } } });
    const logger: ILogger = {
      level: 'debug',
      fatal: () => {},
      error: () => {},
      warn: (message: string) => {
        warnings.push(message);
      },
      info: () => {},
      debug: () => {},
      trace: () => {},
      child() {
        return logger;
      },
    };
    app = createApplication({
      plugins: [
        RuntimePlugin(),
        MultiTenancyPlugin({ resolver: 'subdomain', subdomain: { baseDomain: 'test' } }),
        AuthPlugin({
          issuers: [ISSUER],
          http: fake.http,
          resourceServer: {
            resource: BASE,
            resourceHosts: (() => Promise.resolve(true)) as unknown as () => boolean,
          },
        }),
      ],
    });
    app.services.register(CAPABILITIES.LOGGER, logger);
    app.router.get('/protected', {
      middleware: [requireAuth()],
      handler: (ctx) => ctx.response.json({ id: ctx.request.user!.id }),
    });
    await app.start();
  });

  afterAll(async () => {
    await app.stop();
  });

  it('refuses a tenant-host token and warns once over three requests', async () => {
    const token = await signToken(
      signingKey,
      { iss: 'https://idp.test', aud: 'https://acme.test/mcp', sub: 'u1', exp: 2_000_000_000 },
      { kid: 'k1' },
    );
    for (let i = 0; i < 3; i += 1) {
      const response = await app.fetch(
        new Request('https://acme.test/protected', {
          headers: { authorization: `Bearer ${token}` },
        }),
      );
      expect(response.status).toBe(401);
      await response.text();
    }
    expect(warnings.filter((m) => m.includes('must return a boolean'))).toHaveLength(1);
  });
});

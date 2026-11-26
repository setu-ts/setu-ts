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
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';
import { AuthPlugin, requireAuth } from '../../src/index.ts';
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

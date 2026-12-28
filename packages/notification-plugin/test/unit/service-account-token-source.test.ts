/**
 * Tests for `ServiceAccountTokenSource` — RS256 assertion signing, the OAuth2
 * exchange, and token caching.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest';
import { BackendOutcomeUnknownError, BackendUnavailableError } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import type { INotificationHttp } from '../../src/index.ts';
import { FcmProvider } from '../../src/providers/fcm-provider.ts';
import { ServiceAccountTokenSource } from '../../src/providers/token-source.ts';
import { createFakeFcmHttp } from '../fixtures/fake-fcm-http.ts';

/** Generates a real RSA keypair and returns its PKCS#8 PEM plus the public key. */
async function generateKeyPair(
  modulusLength = 2048,
): Promise<{ pem: string; publicKey: CryptoKey }> {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const base64 = btoa(String.fromCharCode(...pkcs8));
  const pem = `-----BEGIN PRIVATE KEY-----\n${base64
    .match(/.{1,64}/g)!
    .join('\n')}\n-----END PRIVATE KEY-----`;
  return { pem, publicKey: pair.publicKey };
}

/** A runtime whose clock the test drives, with real Web Crypto. */
function createClockRuntime(
  startMs = 1_700_000_000_000,
  platform: ReturnType<IRuntimeServices['platform']> = 'node',
): {
  runtime: IRuntimeServices;
  advance(ms: number): void;
} {
  let nowMs = startMs;
  return {
    runtime: {
      platform: () => platform,
      now: (): number => nowMs,
      hrtime: () => 0,
      setTimeout: () => 1,
      clearTimeout: () => {},
      subtle: crypto.subtle,
    } as unknown as IRuntimeServices,
    advance(ms: number): void {
      nowMs += ms;
    },
  };
}

/** Decodes a base64url segment to bytes. */
function fromBase64url(segment: string): Uint8Array {
  const padded = segment
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(segment.length / 4) * 4, '=');
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

describe('ServiceAccountTokenSource', () => {
  it('exchanges a signed assertion for an access token', async () => {
    const { pem } = await generateKeyPair();
    const { runtime } = createClockRuntime();
    const http = createFakeFcmHttp();
    const source = new ServiceAccountTokenSource({
      clientEmail: 'fcm@project.iam.gserviceaccount.com',
      privateKey: pem,
      runtime,
      http,
      deadline: { timeoutMs: 0 },
    });

    expect(await source.getAccessToken()).toBe('test-token');

    const [call] = http.callsMatching('oauth2.googleapis.com');
    expect(call.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    const params = new URLSearchParams(call.body);
    expect(params.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    expect(params.get('assertion')).toBeTruthy();
  });

  it('signs a verifiable RS256 assertion with the documented claims', async () => {
    // The one test that exercises real signing rather than a fake token source:
    // a fake would let a malformed or unsigned assertion pass unnoticed.
    const { pem, publicKey } = await generateKeyPair();
    const { runtime } = createClockRuntime(1_700_000_000_000);
    const http = createFakeFcmHttp();
    const source = new ServiceAccountTokenSource({
      clientEmail: 'fcm@project.iam.gserviceaccount.com',
      privateKey: pem,
      runtime,
      http,
      deadline: { timeoutMs: 0 },
    });

    await source.getAccessToken();

    const assertion = new URLSearchParams(http.callsMatching('oauth2.googleapis.com')[0].body).get(
      'assertion',
    )!;
    const [headerB64, claimsB64, signatureB64] = assertion.split('.');

    const header = JSON.parse(new TextDecoder().decode(fromBase64url(headerB64)));
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });

    const claims = JSON.parse(new TextDecoder().decode(fromBase64url(claimsB64)));
    expect(claims.iss).toBe('fcm@project.iam.gserviceaccount.com');
    expect(claims.scope).toBe('https://www.googleapis.com/auth/firebase.messaging');
    expect(claims.aud).toBe('https://oauth2.googleapis.com/token');
    expect(claims.iat).toBe(1_700_000_000);
    expect(claims.exp).toBe(1_700_000_000 + 3600);

    const verified = await crypto.subtle.verify(
      { name: 'RSASSA-PKCS1-v1_5' },
      publicKey,
      fromBase64url(signatureB64) as unknown as BufferSource,
      new TextEncoder().encode(`${headerB64}.${claimsB64}`),
    );
    expect(verified).toBe(true);
  });

  it('caches the token across calls instead of re-signing per send', async () => {
    const { pem } = await generateKeyPair();
    const { runtime } = createClockRuntime();
    const http = createFakeFcmHttp();
    const source = new ServiceAccountTokenSource({
      clientEmail: 'a@b.iam.gserviceaccount.com',
      privateKey: pem,
      runtime,
      http,
      deadline: { timeoutMs: 0 },
    });

    await source.getAccessToken();
    await source.getAccessToken();
    await source.getAccessToken();

    expect(http.callsMatching('oauth2.googleapis.com').length).toBe(1);
  });

  it.each(['cloudflare-workers', 'node'] as const)(
    'handles an unfinished exchange on %s',
    async (platform) => {
      const { pem } = await generateKeyPair();
      const { runtime } = createClockRuntime(undefined, platform);
      const response = {
        ok: true,
        status: 200,
        text: '{"access_token":"token","expires_in":3600}',
      };
      const exchange = Promise.withResolvers<typeof response>();
      const reached = Promise.withResolvers<void>();
      const post = vi
        .fn()
        .mockImplementationOnce(() => {
          reached.resolve();
          return exchange.promise;
        })
        .mockResolvedValue(response);
      const source = new ServiceAccountTokenSource({
        clientEmail: 'fcm@example.test',
        privateKey: pem,
        runtime,
        http: { post },
        deadline: { timeoutMs: 0 },
      });
      const first = source.getAccessToken();
      await reached.promise;
      const later = source.getAccessToken();
      if (platform === 'node') {
        exchange.resolve(response);
        expect(await first).toBe('token');
      } else {
        await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
      }
      expect(await later).toBe('token');
      expect(await source.getAccessToken()).toBe('token');
      expect(post).toHaveBeenCalledTimes(platform === 'node' ? 1 : 2);
    },
  );

  it('collapses concurrent callers onto a single exchange', async () => {
    // A burst of notifications on a cold cache must not cost one RSA signature
    // and one token exchange each.
    const { pem } = await generateKeyPair();
    const { runtime } = createClockRuntime();
    const http = createFakeFcmHttp();
    const source = new ServiceAccountTokenSource({
      clientEmail: 'a@b.iam.gserviceaccount.com',
      privateKey: pem,
      runtime,
      http,
      deadline: { timeoutMs: 0 },
    });

    const tokens = await Promise.all([
      source.getAccessToken(),
      source.getAccessToken(),
      source.getAccessToken(),
      source.getAccessToken(),
    ]);

    expect(tokens).toEqual(['test-token', 'test-token', 'test-token', 'test-token']);
    expect(http.callsMatching('oauth2.googleapis.com').length).toBe(1);
  });

  it('retries after a failed refresh rather than caching the rejection', async () => {
    const { pem } = await generateKeyPair();
    const { runtime } = createClockRuntime();
    const http = createFakeFcmHttp({ token: { ok: false, status: 503, text: 'unavailable' } });
    const source = new ServiceAccountTokenSource({
      clientEmail: 'a@b.iam.gserviceaccount.com',
      privateKey: pem,
      runtime,
      http,
      deadline: { timeoutMs: 0 },
    });

    await expect(source.getAccessToken()).rejects.toThrow('503');
    // The in-flight memo must clear on rejection, or every later call would
    // fail with the same stale error forever.
    await expect(source.getAccessToken()).rejects.toThrow('503');
    expect(http.callsMatching('oauth2.googleapis.com').length).toBe(2);
  });

  it('still caches a token whose lifetime is shorter than the refresh margin', async () => {
    // 30s lifetime against a 60s margin would otherwise expire on arrival,
    // making every send re-exchange.
    const { pem } = await generateKeyPair();
    const { runtime, advance } = createClockRuntime();
    const http = createFakeFcmHttp({
      token: { text: JSON.stringify({ access_token: 'short', expires_in: 30 }) },
    });
    const source = new ServiceAccountTokenSource({
      clientEmail: 'a@b.iam.gserviceaccount.com',
      privateKey: pem,
      runtime,
      http,
      deadline: { timeoutMs: 0 },
    });

    await source.getAccessToken();
    advance(1_000);
    await source.getAccessToken();
    expect(http.callsMatching('oauth2.googleapis.com').length).toBe(1);

    // Margin is capped at half the lifetime, so it refreshes past 15s.
    advance(15_000);
    await source.getAccessToken();
    expect(http.callsMatching('oauth2.googleapis.com').length).toBe(2);
  });

  it('refreshes early, before the nominal expiry, to absorb clock skew', async () => {
    const { pem } = await generateKeyPair();
    const { runtime, advance } = createClockRuntime();
    const http = createFakeFcmHttp();
    const source = new ServiceAccountTokenSource({
      clientEmail: 'a@b.iam.gserviceaccount.com',
      privateKey: pem,
      runtime,
      http,
      deadline: { timeoutMs: 0 },
    });

    await source.getAccessToken();
    // 3600s token, 60s margin -> still cached at 3539s, refreshed at 3541s.
    advance(3_539_000);
    await source.getAccessToken();
    expect(http.callsMatching('oauth2.googleapis.com').length).toBe(1);

    advance(2_000);
    await source.getAccessToken();
    expect(http.callsMatching('oauth2.googleapis.com').length).toBe(2);
  });

  it('throws when the exchange returns a non-OK response', async () => {
    const { pem } = await generateKeyPair();
    const { runtime } = createClockRuntime();
    const http = createFakeFcmHttp({
      token: { ok: false, status: 401, text: 'invalid_grant' },
    });
    const source = new ServiceAccountTokenSource({
      clientEmail: 'a@b.iam.gserviceaccount.com',
      privateKey: pem,
      runtime,
      http,
      deadline: { timeoutMs: 0 },
    });

    await expect(source.getAccessToken()).rejects.toThrow(
      'FCM token exchange failed (401): invalid_grant',
    );
  });

  it('throws when the exchange body is not JSON', async () => {
    const { pem } = await generateKeyPair();
    const { runtime } = createClockRuntime();
    const http = createFakeFcmHttp({ token: { text: '<html>gateway</html>' } });
    const source = new ServiceAccountTokenSource({
      clientEmail: 'a@b.iam.gserviceaccount.com',
      privateKey: pem,
      runtime,
      http,
      deadline: { timeoutMs: 0 },
    });

    await expect(source.getAccessToken()).rejects.toThrow('non-JSON body');
  });

  it('throws when the exchange body carries no access_token', async () => {
    const { pem } = await generateKeyPair();
    const { runtime } = createClockRuntime();
    const http = createFakeFcmHttp({ token: { text: JSON.stringify({ expires_in: 3600 }) } });
    const source = new ServiceAccountTokenSource({
      clientEmail: 'a@b.iam.gserviceaccount.com',
      privateKey: pem,
      runtime,
      http,
      deadline: { timeoutMs: 0 },
    });

    await expect(source.getAccessToken()).rejects.toThrow('no access_token');
  });

  it('rejects a malformed private key at first use', async () => {
    const { runtime } = createClockRuntime();
    const source = new ServiceAccountTokenSource({
      clientEmail: 'a@b.iam.gserviceaccount.com',
      privateKey: 'not a pem',
      runtime,
      http: createFakeFcmHttp(),
      deadline: { timeoutMs: 0 },
    });

    await expect(source.getAccessToken()).rejects.toThrow('PEM must start with');
  });

  it('checks the key without sending anything', async () => {
    const http = createFakeFcmHttp();
    const check = (privateKey: string) =>
      new ServiceAccountTokenSource({
        clientEmail: 'a@b.iam.gserviceaccount.com',
        privateKey,
        runtime: createClockRuntime().runtime,
        http,
        deadline: { timeoutMs: 0 },
      }).checkKey();
    await expect(check((await generateKeyPair()).pem)).resolves.toBeUndefined();
    await expect(check((await generateKeyPair(1024)).pem)).rejects.toThrow(
      'has 1024 bits; at least 2048 are needed',
    );
    await expect(
      check('-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----'),
    ).rejects.toThrow('not a readable PKCS#8 RSA key');
    await expect(
      new FcmProvider({
        projectId: 'p',
        tokenSource: { getAccessToken: () => Promise.reject(new Error('not asked')) },
      }).checkKey(),
    ).resolves.toBeUndefined();
  });

  it('ends an exchange that never answers, for every sender, and starts a new one', async () => {
    const { pem } = await generateKeyPair();
    const { runtime } = createClockRuntime();
    const answering = createFakeFcmHttp();
    let silent = true;
    const posted: string[] = [];
    const http: INotificationHttp = {
      post: (url, body, headers) => {
        posted.push(url);
        return silent ? new Promise(() => {}) : answering.post(url, body, headers);
      },
    };
    const source = new ServiceAccountTokenSource({
      clientEmail: 'fcm@project.iam.gserviceaccount.com',
      privateKey: pem,
      runtime,
      http,
      deadline: { timeoutMs: 200 },
    });

    const waiting = await Promise.allSettled([source.getAccessToken(), source.getAccessToken()]);
    for (const { status, reason } of waiting as PromiseRejectedResult[]) {
      expect(status).toBe('rejected');
      expect(reason).toBeInstanceOf(BackendOutcomeUnknownError);
    }
    expect(posted).toHaveLength(1);

    silent = false;
    expect(await source.getAccessToken()).toBe('test-token');
  });

  it('makes a send unavailable, not unknown, when its exchange loses the connection', async () => {
    const { pem } = await generateKeyPair();
    const { runtime } = createClockRuntime();
    const post = vi.fn(() =>
      Promise.reject(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })),
    );
    const provider = new FcmProvider({
      projectId: 'p',
      clientEmail: 'fcm@project.iam.gserviceaccount.com',
      privateKey: pem,
      runtime,
      http: { post },
    });
    await expect(provider.send({ to: 'device', body: 'hi' })).rejects.toBeInstanceOf(
      BackendUnavailableError,
    );
    expect(post).toHaveBeenCalledTimes(1);
  });
});

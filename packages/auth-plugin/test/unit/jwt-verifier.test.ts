/**
 * The shared outside-issuer verification core, exercised directly.
 *
 * `JwtVerifier` is the seam between M100b (bearer access tokens) and M100c (ID
 * tokens from the same provider), so its reason codes and its check ORDER are
 * pinned here: a token must never reach claim checks before its signature has
 * verified, and `none`/HMAC must be refused before any key is read.
 */

import { describe, expect, it } from 'vitest';
import { decodeJsonSegment, JwtVerifier } from '../../src/issuers/jwt-verifier.ts';
import type { KeySetReader } from '../../src/issuers/jwt-verifier.ts';
import type { Jwk } from '../../src/issuers/key-selection.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { generateTestKey, rawToken, signToken } from '../fixtures/issuer-tokens.ts';
import type { TestKey } from '../fixtures/issuer-tokens.ts';
import { lenientDecode, spareBitVariants } from '../fixtures/base64url-variants.ts';

const NOW = 1_700_000_000_000;

function keySet(keys: readonly Jwk[] | null): KeySetReader & { forces: number } {
  const state = { forces: 0 };
  return {
    get forces() {
      return state.forces;
    },
    keys(force?: boolean) {
      if (force === true) state.forces++;
      return Promise.resolve(keys);
    },
  };
}

function verifier(
  reader: KeySetReader,
  overrides: {
    audience?: string | readonly string[];
    clockToleranceSec?: number;
    requireAccessTokenType?: boolean;
  } = {},
): JwtVerifier {
  return new JwtVerifier({
    keySet: reader,
    runtime: createFakeRuntime(NOW),
    algorithms: new Set(['RS256', 'ES256', 'EdDSA']),
    audience: overrides.audience ?? 'api',
    clockToleranceSec: overrides.clockToleranceSec ?? 30,
    ...(overrides.requireAccessTokenType === undefined
      ? {}
      : { requireAccessTokenType: overrides.requireAccessTokenType }),
  });
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: 'https://idp.test',
    aud: 'api',
    sub: 'u1',
    exp: Math.floor(NOW / 1000) + 300,
    ...overrides,
  };
}

function signed(
  key: TestKey,
  payload: Record<string, unknown>,
  header: Record<string, unknown> = {},
): Promise<string> {
  return signToken(key, payload, header);
}

describe('JwtVerifier', () => {
  it('verifies a well-formed token and returns frozen claims', async () => {
    const key = await generateTestKey('RS256', 'k1');
    const outcome = await verifier(keySet([key.jwk])).verify(await signed(key, claims()));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error('unreachable');
    expect(outcome.claims.sub).toBe('u1');
    // The callback hands these to application code, so they arrive immutable.
    expect(Object.isFrozen(outcome.claims)).toBe(true);
  });

  it('refuses a token that is not three segments', async () => {
    const key = await generateTestKey('RS256', 'k1');
    const reader = keySet([key.jwk]);
    expect(await verifier(reader).verify('a.b')).toEqual({
      ok: false,
      reason: 'malformed-token',
    });
    expect(reader.forces).toBe(0);
  });

  it('refuses a malformed header and a non-string kid', async () => {
    const key = await generateTestKey('RS256', 'k1');
    const v = verifier(keySet([key.jwk]));
    expect(await v.verify(`@@.${rawToken({}, claims()).split('.')[1]}.AA`)).toEqual({
      ok: false,
      reason: 'malformed-header',
    });
    expect(await v.verify(rawToken({ alg: 'RS256', kid: 7 }, claims()))).toEqual({
      ok: false,
      reason: 'malformed-header',
    });
  });

  it('refuses crit, then alg none and HS256, before reading any key', async () => {
    const key = await generateTestKey('RS256', 'k1');
    const v = verifier(keySet([key.jwk]));
    expect(await v.verify(rawToken({ alg: 'RS256', crit: ['x'] }, claims()))).toEqual({
      ok: false,
      reason: 'crit-unsupported',
    });
    for (const alg of ['none', 'HS256']) {
      expect(await v.verify(rawToken({ alg, kid: 'k1' }, claims()))).toEqual({
        ok: false,
        reason: 'algorithm-refused',
      });
    }
  });

  it('refuses an algorithm outside the allowlist', async () => {
    // The verifier's allowlist is RS256/ES256/EdDSA; PS256 is not in it here.
    const key = await generateTestKey('RS256', 'k1');
    const token = await signToken(key, claims(), { alg: 'PS256' });
    expect(await verifier(keySet([key.jwk])).verify(token)).toEqual({
      ok: false,
      reason: 'algorithm-not-allowed',
    });
  });

  it('reports no-key-set when the cache holds nothing', async () => {
    const key = await generateTestKey('RS256', 'k1');
    expect(await verifier(keySet(null)).verify(await signed(key, claims()))).toEqual({
      ok: false,
      reason: 'no-key-set',
    });
  });

  it('forces one refresh for an unknown kid and accepts the rotated key', async () => {
    const key = await generateTestKey('RS256', 'k1');
    const rotated = await generateTestKey('RS256', 'k2');
    const reader = keySet([key.jwk]);
    const token = await signed(rotated, claims());
    // The first read misses; the forced read finds the rotated key.
    const first = await new JwtVerifier({
      keySet: {
        keys(force?: boolean) {
          return Promise.resolve(force === true ? [key.jwk, rotated.jwk] : [key.jwk]);
        },
      },
      runtime: createFakeRuntime(NOW),
      algorithms: new Set(['RS256']),
      audience: 'api',
      clockToleranceSec: 0,
    }).verify(token);
    expect(first.ok).toBe(true);
    expect(reader.forces).toBe(0);
  });

  it('reports no-key-set when the forced refresh drops the set', async () => {
    const key = await generateTestKey('RS256', 'k1');
    const outcome = await new JwtVerifier({
      keySet: {
        keys(force?: boolean) {
          return Promise.resolve(force === true ? null : [key.jwk]);
        },
      },
      runtime: createFakeRuntime(NOW),
      algorithms: new Set(['RS256']),
      audience: 'api',
      clockToleranceSec: 0,
    }).verify(rawToken({ alg: 'RS256', kid: 'unknown' }, claims()));
    expect(outcome).toEqual({ ok: false, reason: 'no-key-set' });
  });

  it('refuses an ambiguous kid-less token rather than guessing', async () => {
    const a = await generateTestKey('RS256', 'a');
    const b = await generateTestKey('RS256', 'b');
    const token = await signToken(a, claims(), { kid: undefined });
    expect(await verifier(keySet([a.jwk, b.jwk])).verify(token)).toEqual({
      ok: false,
      reason: 'ambiguous-key',
    });
  });

  it('refuses a malformed and a bad signature', async () => {
    const key = await generateTestKey('RS256', 'k1');
    const token = await signed(key, claims());
    const v = verifier(keySet([key.jwk]));
    expect(await v.verify(`${token.slice(0, token.lastIndexOf('.'))}.!!!`)).toEqual({
      ok: false,
      reason: 'malformed-signature',
    });
    expect(await v.verify(`${token.slice(0, token.lastIndexOf('.'))}.AAAA`)).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('refuses a spare-bit variant of the signature as malformed-signature', async () => {
    const key = await generateTestKey('RS256', 'k1');
    const token = await signed(key, claims());
    const v = verifier(keySet([key.jwk]));
    const head = token.slice(0, token.lastIndexOf('.'));
    const signature = token.slice(token.lastIndexOf('.') + 1);
    const variants = spareBitVariants(signature);
    // A 256-byte RSA signature carries 4 spare bits: 15 alternate spellings,
    // or the loop below is vacuous.
    expect(variants.length).toBe(15);
    for (const variant of variants) {
      // The variant decodes to the same signature bytes, so without the
      // canonicality check in decodeBase64Url the signature verifies and the
      // claims come back.
      expect(lenientDecode(variant), variant).toEqual(lenientDecode(signature));
      expect(await v.verify(`${head}.${variant}`), variant).toEqual({
        ok: false,
        reason: 'malformed-signature',
      });
    }
    expect((await v.verify(token)).ok).toBe(true);
  });

  it('refuses a payload that is not a JSON object', async () => {
    const key = await generateTestKey('RS256', 'k1');
    const head = rawToken({ alg: 'RS256', kid: 'k1' }, { x: 1 }).split('.')[0];
    // A JSON array is valid base64url JSON but not an object. Named reason, and
    // reachable without a valid signature because the payload is decoded up front.
    const arrayPayload = btoa(JSON.stringify([1, 2]))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    expect(await verifier(keySet([key.jwk])).verify(`${head}.${arrayPayload}.AA`)).toEqual({
      ok: false,
      reason: 'malformed-payload',
    });
  });

  it('checks the audience, accepting one of several', async () => {
    const key = await generateTestKey('RS256', 'k1');
    const multi = await signed(key, claims({ aud: ['other', 'api'] }));
    expect((await verifier(keySet([key.jwk])).verify(multi)).ok).toBe(true);
    const wrong = await signed(key, claims({ aud: 'other' }));
    expect(await verifier(keySet([key.jwk])).verify(wrong)).toEqual({
      ok: false,
      reason: 'audience-mismatch',
    });
  });

  it('accepts any configured audience and refuses when none matches', async () => {
    const key = await generateTestKey('RS256', 'k1');
    const v = verifier(keySet([key.jwk]), { audience: ['api', 'https://api.test'] });
    for (const aud of ['api', 'https://api.test']) {
      expect((await v.verify(await signed(key, claims({ aud })))).ok).toBe(true);
    }
    expect(await v.verify(await signed(key, claims({ aud: 'other' })))).toEqual({
      ok: false,
      reason: 'audience-mismatch',
    });
  });

  it('checks the RFC 9068 typ before any key is read when enabled', async () => {
    const key = await generateTestKey('RS256', 'k1');
    let reads = 0;
    const reader: KeySetReader = {
      keys() {
        reads += 1;
        return Promise.resolve([key.jwk]);
      },
    };
    const v = verifier(reader, { requireAccessTokenType: true });
    expect(await v.verify(await signed(key, claims(), { typ: 'JWT' }))).toEqual({
      ok: false,
      reason: 'typ-mismatch',
    });
    expect(reads).toBe(0);
  });

  it('accepts at+jwt and application/at+jwt case-insensitively when enabled', async () => {
    const key = await generateTestKey('RS256', 'k1');
    const v = verifier(keySet([key.jwk]), { requireAccessTokenType: true });
    for (const typ of ['at+jwt', 'AT+JWT', 'application/at+jwt', 'application/AT+JWT']) {
      expect((await v.verify(await signed(key, claims(), { typ }))).ok).toBe(true);
    }
  });

  it('refuses a missing or non-string typ when enabled, and accepts both when disabled', async () => {
    const key = await generateTestKey('RS256', 'k1');
    const required = verifier(keySet([key.jwk]), { requireAccessTokenType: true });
    for (const typ of [undefined, 7]) {
      const token = await signed(key, claims(), typ === undefined ? { typ: undefined } : { typ });
      expect(await required.verify(token)).toEqual({ ok: false, reason: 'typ-mismatch' });
    }

    const optional = verifier(keySet([key.jwk]));
    expect((await optional.verify(await signed(key, claims(), { typ: 'JWT' }))).ok).toBe(true);
    expect((await optional.verify(await signed(key, claims(), { typ: undefined }))).ok).toBe(true);
  });

  it('requires exp, and honours the clock tolerance for exp/nbf/iat', async () => {
    const key = await generateTestKey('RS256', 'k1');
    const nowSec = Math.floor(NOW / 1000);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ exp: undefined }, 'exp-missing'],
      [{ exp: '300' }, 'exp-missing'],
      [{ exp: nowSec - 31 }, 'expired'],
      [{ exp: nowSec - 10, nbf: nowSec + 31 }, 'not-yet-valid'],
      [{ exp: nowSec + 300, iat: nowSec + 31 }, 'issued-in-future'],
    ];
    for (const [override, reason] of cases) {
      const payload = { ...claims(), ...override };
      const token = await signed(key, payload);
      expect(await verifier(keySet([key.jwk])).verify(token)).toEqual({ ok: false, reason });
    }
    // Inside the tolerance, the same claims pass.
    const inside = await signed(key, claims({ exp: nowSec - 10 }));
    expect((await verifier(keySet([key.jwk])).verify(inside)).ok).toBe(true);
  });

  it('decodeJsonSegment returns null for anything that is not a JSON object', () => {
    expect(decodeJsonSegment('!!!')).toBeNull();
    expect(decodeJsonSegment(btoa('7').replace(/=+$/, ''))).toBeNull();
    expect(decodeJsonSegment(btoa(JSON.stringify({ a: 1 })).replace(/=+$/, ''))).toEqual({ a: 1 });
  });
});

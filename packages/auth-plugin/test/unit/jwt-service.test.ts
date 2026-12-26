/**
 * Tests for JwtService.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { JwtService } from '../../src/services/jwt-service.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { lenientDecode, spareBitVariants } from '../fixtures/base64url-variants.ts';

describe('JwtService', () => {
  describe('HS256', () => {
    let runtime: ReturnType<typeof createFakeRuntime>;
    let jwt: JwtService;
    const secret = 'test-secret-key-for-hs256-signing';

    beforeAll(() => {
      runtime = createFakeRuntime(1000000);
      jwt = new JwtService(runtime, {
        secret,
        algorithm: 'HS256',
      });
    });

    it('signs and verifies a token round-trip', async () => {
      const token = await jwt.sign({ sub: 'user123', roles: ['admin'] });
      expect(token).toBeTruthy();
      expect(token.split('.').length).toBe(3);

      const payload = await jwt.verify<{ sub: string; roles: string[]; iat: number }>(token);
      expect(payload.sub).toBe('user123');
      expect(payload.roles).toEqual(['admin']);
      expect(payload.iat).toBeDefined();
    });

    it('adds iat claim', async () => {
      const token = await jwt.sign({ sub: 'user123' });
      const payload = await jwt.verify<{ sub: string; iat: number }>(token);
      expect(payload.iat).toBe(1000); // 1000000ms / 1000
    });

    it('adds exp claim from expiresIn', async () => {
      const token = await jwt.sign({ sub: 'user123' }, { expiresIn: '1h' });
      const payload = await jwt.verify<{ iat: number; exp: number }>(token);
      expect(payload.exp).toBe(payload.iat + 3600);
    });

    it('adds aud claim from options', async () => {
      const token = await jwt.sign({ sub: 'user123' }, { audience: 'myapp' });
      const payload = await jwt.verify<{ aud: string }>(token);
      expect(payload.aud).toBe('myapp');
    });

    it('adds iss claim from options', async () => {
      const token = await jwt.sign({ sub: 'user123' }, { issuer: 'myissuer' });
      const payload = await jwt.verify<{ iss: string }>(token);
      expect(payload.iss).toBe('myissuer');
    });

    it('rejects a tampered payload', async () => {
      const token = await jwt.sign({ sub: 'user123' });
      const [header, payload, signature] = token.split('.');
      // Tamper the payload
      const tamperedPayload = payload.slice(0, -2) + 'XX';
      const tamperedToken = `${header}.${tamperedPayload}.${signature}`;
      await expect(jwt.verify(tamperedToken)).rejects.toThrow();
    });

    it('refuses a spare-bit variant of the signature, and keeps the canonical token', async () => {
      const token = await jwt.sign({ sub: 'user123' });
      const [header, payload, signature] = token.split('.');
      const variants = spareBitVariants(signature);
      // A 32-byte HMAC carries 2 spare bits, so variants must exist or the
      // loop below is vacuous.
      expect(variants.length).toBeGreaterThan(0);
      for (const variant of variants) {
        // The variant decodes to the same signature bytes, so without the
        // canonicality check in decodeBase64Url it verifies exactly like the
        // canonical token.
        expect(lenientDecode(variant), variant).toEqual(lenientDecode(signature));
        await expect(jwt.verify(`${header}.${payload}.${variant}`), variant).rejects.toThrow(
          TypeError,
        );
      }
      const verified = await jwt.verify<{ sub: string }>(token);
      expect(verified.sub).toBe('user123');
    });

    it('rejects an expired token', async () => {
      const token = await jwt.sign({ sub: 'user123' }, { expiresIn: '1s' });
      // Advance clock past expiry
      runtime.setNow(1000000 + 10000);
      await expect(jwt.verify(token)).rejects.toThrow('Token expired');
    });

    it('rejects a token with nbf in the future', async () => {
      const token = await jwt.sign({ sub: 'user123', nbf: Math.floor(1000000 / 1000) + 3600 });
      await expect(jwt.verify(token)).rejects.toThrow('Token not yet valid');
    });

    it('rejects a token with wrong audience', async () => {
      const localRuntime = createFakeRuntime(1000000);
      const localJwt = new JwtService(localRuntime, {
        secret,
        algorithm: 'HS256',
        expectedAudience: 'expected-aud',
      });
      const token = await localJwt.sign({ sub: 'user123' }, { audience: 'wrong-aud' });
      await expect(localJwt.verify(token)).rejects.toThrow('Invalid token audience');
    });

    it('rejects a token with wrong issuer', async () => {
      const localRuntime = createFakeRuntime(1000000);
      const localJwt = new JwtService(localRuntime, {
        secret,
        algorithm: 'HS256',
        expectedIssuer: 'expected-iss',
      });
      const token = await localJwt.sign({ sub: 'user123' }, { issuer: 'wrong-iss' });
      await expect(localJwt.verify(token)).rejects.toThrow('Invalid token issuer');
    });

    it('verifies audience when expected matches', async () => {
      const localRuntime = createFakeRuntime(1000000);
      const localJwt = new JwtService(localRuntime, {
        secret,
        algorithm: 'HS256',
        expectedAudience: 'myapp',
      });
      const token = await localJwt.sign({ sub: 'user123' }, { audience: 'myapp' });
      const payload = await localJwt.verify<{ aud: string }>(token);
      expect(payload.aud).toBe('myapp');
    });

    it('uses configured audience when sign omits it', async () => {
      const localRuntime = createFakeRuntime(1000000);
      const localJwt = new JwtService(localRuntime, {
        secret,
        algorithm: 'HS256',
        expectedAudience: 'configured-aud',
      });
      const token = await localJwt.sign({ sub: 'user123' });
      const payload = await localJwt.verify<{ aud: string }>(token);
      expect(payload.aud).toBe('configured-aud');
    });
  });

  describe('decode', () => {
    let jwt: JwtService;

    beforeAll(() => {
      const runtime = createFakeRuntime(1000000);
      jwt = new JwtService(runtime, {
        secret: 'test-secret-at-least-32-characters',
        algorithm: 'HS256',
      });
    });

    it('decodes a valid token without verifying', async () => {
      const token = await jwt.sign({ sub: 'user123', custom: 'value' });
      const payload = jwt.decode<{ sub: string; custom: string }>(token);
      expect(payload).not.toBeNull();
      expect(payload!.sub).toBe('user123');
      expect(payload!.custom).toBe('value');
    });

    it('returns null for a malformed token (wrong number of parts)', () => {
      expect(jwt.decode('not.a.valid.jwt.token')).toBeNull();
    });

    it('returns null for a token with invalid base64', () => {
      expect(jwt.decode('header.!!!.signature')).toBeNull();
    });

    it('returns null for an empty string', () => {
      expect(jwt.decode('')).toBeNull();
    });

    it('returns payload ignoring tampering (does not verify)', async () => {
      const token = await jwt.sign({ sub: 'user123' });
      // decode does not verify, so it returns the payload regardless
      const payload = jwt.decode<{ sub: string }>(token);
      expect(payload).not.toBeNull();
      expect(payload!.sub).toBe('user123');
    });
  });

  describe('malformed tokens', () => {
    let jwt: JwtService;

    beforeAll(() => {
      const runtime = createFakeRuntime(1000000);
      jwt = new JwtService(runtime, {
        secret: 'test-secret-at-least-32-characters',
        algorithm: 'HS256',
      });
    });

    it('rejects a token with wrong number of parts on verify', async () => {
      await expect(jwt.verify('only-two-parts')).rejects.toThrow('Invalid token format');
    });

    it('rejects a token with invalid signature', async () => {
      const token = await jwt.sign({ sub: 'user123' });
      const [header, payload] = token.split('.');
      const wrongSignature = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
      await expect(jwt.verify(`${header}.${payload}.${wrongSignature}`)).rejects.toThrow(
        'Invalid token signature',
      );
    });
  });

  describe('construction validation', () => {
    it('throws when HS256 is selected without a secret', () => {
      const runtime = createFakeRuntime();
      expect(
        () =>
          new JwtService(runtime, {
            algorithm: 'HS256',
          }),
      ).toThrow('JWT_SECRET');
    });

    it('throws when RS256 is selected without keys', () => {
      const runtime = createFakeRuntime();
      expect(
        () =>
          new JwtService(runtime, {
            algorithm: 'RS256',
          }),
      ).toThrow('RS256 requires both private and public keys');
    });
  });

  describe('RS256', () => {
    let runtime: ReturnType<typeof createFakeRuntime>;
    let jwt: JwtService;
    let publicKeyPem: string;
    let privateKeyPem: string;

    beforeAll(async () => {
      runtime = createFakeRuntime(1000000);

      const keyPair = await crypto.subtle.generateKey(
        {
          name: 'RSASSA-PKCS1-v1_5',
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: 'SHA-256',
        },
        true,
        ['sign', 'verify'],
      );

      const [spki, pkcs8] = await Promise.all([
        crypto.subtle.exportKey('spki', keyPair.publicKey),
        crypto.subtle.exportKey('pkcs8', keyPair.privateKey),
      ]);

      publicKeyPem = formatPem(new Uint8Array(spki), 'PUBLIC KEY');
      privateKeyPem = formatPem(new Uint8Array(pkcs8), 'PRIVATE KEY');

      jwt = new JwtService(runtime, {
        privateKey: privateKeyPem,
        publicKey: publicKeyPem,
        algorithm: 'RS256',
      });
    });

    it('signs with private key and verifies with public key', async () => {
      const token = await jwt.sign({ sub: 'rs256user' });
      expect(token.split('.').length).toBe(3);

      const payload = await jwt.verify<{ sub: string }>(token);
      expect(payload.sub).toBe('rs256user');
    });

    it('rejects a tampered RS256 token', async () => {
      const token = await jwt.sign({ sub: 'user123' });
      const [header, payload, signature] = token.split('.');
      const tamperedPayload = payload.slice(0, -2) + 'XX';
      const tamperedToken = `${header}.${tamperedPayload}.${signature}`;
      await expect(jwt.verify(tamperedToken)).rejects.toThrow();
    });

    it('refuses a spare-bit variant of the 256-byte signature, and keeps the canonical token', async () => {
      const token = await jwt.sign({ sub: 'rs256user' });
      const [header, payload, signature] = token.split('.');
      const variants = spareBitVariants(signature);
      // A 256-byte RSA signature carries 4 spare bits: 15 alternate
      // spellings, or the loop below is vacuous.
      expect(variants.length).toBe(15);
      for (const variant of variants) {
        // The variant decodes to the same signature bytes, so without the
        // canonicality check in decodeBase64Url it verifies exactly like the
        // canonical token.
        expect(lenientDecode(variant), variant).toEqual(lenientDecode(signature));
        await expect(jwt.verify(`${header}.${payload}.${variant}`), variant).rejects.toThrow(
          TypeError,
        );
      }
      const verified = await jwt.verify<{ sub: string }>(token);
      expect(verified.sub).toBe('rs256user');
    });

    it('adds exp claim from expiresIn', async () => {
      const token = await jwt.sign({ sub: 'user123' }, { expiresIn: '1h' });
      const payload = await jwt.verify<{ iat: number; exp: number }>(token);
      expect(payload.exp).toBe(payload.iat + 3600);
    });
  });

  // Retro review (Part 6).
  describe('audience and header validation', () => {
    const audSecret = 'test-secret-key-for-audience-checks';

    it('accepts a token whose `aud` is an ARRAY containing the expected value', async () => {
      const rt = createFakeRuntime(1000000);
      const issuer = new JwtService(rt, { secret: audSecret, algorithm: 'HS256' });
      const verifier = new JwtService(rt, {
        secret: audSecret,
        algorithm: 'HS256',
        expectedAudience: 'api',
      });

      // RFC 7519 §4.1.3 allows `aud` to be a string OR an array of strings —
      // Auth0/Cognito/Entra all issue arrays, and a strict `!==` rejected them.
      const token = await issuer.sign({ sub: 'u1', aud: ['api', 'web'] });
      const payload = await verifier.verify<{ sub: string }>(token);
      expect(payload.sub).toBe('u1');
    });

    it('rejects an array `aud` that does not contain the expected value', async () => {
      const rt = createFakeRuntime(1000000);
      const issuer = new JwtService(rt, { secret: audSecret, algorithm: 'HS256' });
      const verifier = new JwtService(rt, {
        secret: audSecret,
        algorithm: 'HS256',
        expectedAudience: 'api',
      });

      const token = await issuer.sign({ sub: 'u1', aud: ['web', 'mobile'] });
      await expect(verifier.verify(token)).rejects.toThrow('Invalid token audience');
    });

    it('rejects a token whose header algorithm is not the configured one', async () => {
      const rt = createFakeRuntime(1000000);
      const jwtSvc = new JwtService(rt, { secret: audSecret, algorithm: 'HS256' });
      const token = await jwtSvc.sign({ sub: 'u1' });

      // Re-label the header as RS256, keeping the valid HS256 signature.
      const [, payloadB64, signatureB64] = token.split('.');
      const forgedHeader = btoa(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      await expect(jwtSvc.verify(`${forgedHeader}.${payloadB64}.${signatureB64}`)).rejects.toThrow(
        'Unexpected token algorithm',
      );
    });

    it('rejects a token whose header is not valid JSON', async () => {
      const rt = createFakeRuntime(1000000);
      const jwtSvc = new JwtService(rt, { secret: audSecret, algorithm: 'HS256' });
      const token = await jwtSvc.sign({ sub: 'u1' });
      const [, payloadB64, signatureB64] = token.split('.');
      await expect(jwtSvc.verify(`bm90LWpzb24.${payloadB64}.${signatureB64}`)).rejects.toThrow(
        'Invalid token header',
      );
    });
  });
});

/**
 * Format DER bytes as a PEM string.
 */
function formatPem(der: Uint8Array, label: string): string {
  const binary = String.fromCharCode(...der);
  const base64 = btoa(binary);
  const lines: string[] = [`-----BEGIN ${label}-----`];
  for (let i = 0; i < base64.length; i += 64) {
    lines.push(base64.slice(i, i + 64));
  }
  lines.push(`-----END ${label}-----`);
  return lines.join('\n');
}

describe('token lifetimes and claims', () => {
  const NOW_S = 1_700_000_000;
  const secret = 'token-claims-test-secret-at-least-32-bytes';
  const runtime = createFakeRuntime(NOW_S * 1000);
  const jwt = new JwtService(runtime, { algorithm: 'HS256', secret });

  /** A correctly signed token with any header members and any payload text. */
  async function signed(payload: string, header: object = {}): Promise<string> {
    const encode = (text: string) => Buffer.from(text).toString('base64url');
    const head = encode(JSON.stringify({ alg: 'HS256', typ: 'JWT', ...header }));
    const input = `${head}.${encode(payload)}`;
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input));
    return `${input}.${Buffer.from(mac).toString('base64url')}`;
  }

  it('ends a token after 15 minutes when nothing says otherwise', async () => {
    for (const options of [undefined, {}, { audience: 'api' }]) {
      const token = await jwt.sign({ sub: 'u' }, options);
      expect(jwt.decode<{ exp: number }>(token)?.exp).toBe(NOW_S + 900);
    }
  });

  it("keeps the payload's own end, and signs an endless token only for 'never'", async () => {
    const own = await jwt.sign({ sub: 'u', exp: NOW_S + 5 });
    expect(jwt.decode<{ exp: number }>(own)?.exp).toBe(NOW_S + 5);
    const endless = await jwt.sign({ sub: 'u' }, { expiresIn: 'never' });
    expect(jwt.decode(endless)).toEqual({ sub: 'u', iat: NOW_S });
    expect(await jwt.verify(endless)).toMatchObject({ sub: 'u' });
    await expect(jwt.sign({ exp: NOW_S + 5 }, { expiresIn: '1h' })).rejects.toThrow('not both');
  });

  it.each([undefined, null, '', '  ', '0', '-5', '0.5s', 'soon', 60, Number.NaN, {}])(
    'sign refuses %j as expiresIn',
    async (expiresIn) => {
      const signing = jwt.sign({ sub: 'u' }, { expiresIn: expiresIn as string });
      await expect(signing).rejects.toThrow(TypeError);
      await expect(jwt.sign({}, { expiresIn: expiresIn as string })).rejects.toThrow('expiresIn');
    },
  );

  it.each([undefined, null, '', ' ', 7, ['api']])(
    'sign refuses %j as audience or issuer',
    async (value) => {
      for (const member of ['audience', 'issuer']) {
        const signing = jwt.sign({ sub: 'u' }, { [member]: value });
        await expect(signing).rejects.toThrow(`jwt.sign: ${member}`);
      }
    },
  );

  it.each(['exp', 'nbf', 'iat'])('sign refuses a %s that is not a time', async (claim) => {
    for (const value of ['9999999999', null, Number.NaN, Infinity, new Date(), true]) {
      await expect(jwt.sign({ [claim]: value })).rejects.toThrow(`payload's ${claim}`);
    }
    expect(await jwt.sign({ [claim]: undefined })).toBeTypeOf('string');
  });

  it.each(['sub', 'iss', 'jti', 'aud'])('sign refuses a %s that names nobody', async (claim) => {
    for (const value of ['', null, 42, true, {}, Number.NaN]) {
      await expect(jwt.sign({ [claim]: value })).rejects.toThrow(`payload's ${claim}`);
    }
    await expect(jwt.sign({ sub: 42 })).rejects.toThrow('String(user.id)');
    // The rule for a user's id: a blank one is odd, but it is a name.
    for (const value of [undefined, ' ']) {
      expect(await jwt.sign({ [claim]: value })).toBeTypeOf('string');
    }
  });

  it('sign takes a list of audiences and refuses an unusable one', async () => {
    for (const aud of [[], ['a', ''], ['a', 7], [undefined], new Array(1)]) {
      await expect(jwt.sign({ aud })).rejects.toThrow("payload's aud");
    }
    for (const claim of ['sub', 'iss', 'jti']) {
      await expect(jwt.sign({ [claim]: ['a'] })).rejects.toThrow(`payload's ${claim}`);
    }
    expect(await jwt.sign({ aud: ['a', 'b'] })).toBeTypeOf('string');
  });

  it.each(['exp', 'nbf', 'iat'])('verify refuses a %s that is not a time', async (claim) => {
    for (const value of ['"9999999999"', 'null', '1e999', 'true', '[]', '{}']) {
      const token = await signed(`{"sub":"u","${claim}":${value}}`);
      await expect(jwt.verify(token)).rejects.toThrow(`Invalid token ${claim}`);
    }
    const good = claim === 'exp' ? NOW_S + 60 : NOW_S;
    expect(await jwt.verify(await signed(`{"sub":"u","${claim}":${good}}`))).toMatchObject({
      sub: 'u',
    });
  });

  it.each(['null', '[]', '"text"', '7'])('verify refuses the payload %s', async (payload) => {
    await expect(jwt.verify(await signed(payload))).rejects.toThrow('Invalid token payload');
  });

  it('verify refuses a critical header, whatever it lists', async () => {
    for (const crit of [['b64'], [], null]) {
      const token = await signed('{"sub":"u"}', { crit });
      await expect(jwt.verify(token)).rejects.toThrow('critical');
    }
  });

  it.each(['null', '7', '[]'])('verify refuses the header %s', async (header) => {
    const [, payload, mac] = (await signed('{"sub":"u"}')).split('.');
    const token = `${Buffer.from(header).toString('base64url')}.${payload}.${mac}`;
    await expect(jwt.verify(token)).rejects.toThrow('Invalid token header');
  });

  it('checks an audience and an issuer whenever they are configured', async () => {
    const strict = new JwtService(runtime, {
      algorithm: 'HS256',
      secret,
      expectedAudience: '',
      expectedIssuer: 'me',
    });
    const other = await signed(JSON.stringify({ sub: 'u', aud: 'someone-else', iss: 'me' }));
    await expect(strict.verify(other)).rejects.toThrow('Invalid token audience');
  });
});

import { describe, expect, it, vi } from 'vitest';
import { SignedValuesService, lifetimeMs } from '../../src/signing/signed-values.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { lenientDecode, spareBitVariants } from '../fixtures/base64url-variants.ts';

const SECRET = 'signed-values-secret-at-least-32-bytes-long';
const OTHER = 'another-signing-secret-at-least-32-bytes-long';
const START = 1_800_000_000_000;

function service(secrets: readonly string[] = [SECRET]): {
  readonly signer: SignedValuesService;
  readonly runtime: ReturnType<typeof createFakeRuntime>;
} {
  const runtime = createFakeRuntime(START);
  return { signer: new SignedValuesService(runtime, secrets), runtime };
}

/** A signer whose Web Crypto calls are counted by method name. */
function countingService(): {
  readonly signer: SignedValuesService;
  readonly calls: Map<string, number>;
} {
  const base = createFakeRuntime(START);
  const calls = new Map<string, number>();
  const subtle = new Proxy(base.subtle, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => {
        calls.set(String(name), (calls.get(String(name)) ?? 0) + 1);
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { signer: new SignedValuesService({ ...base, subtle }, [SECRET]), calls };
}

/** Flips one character of a base64url part without leaving the alphabet. */
function flip(part: string, index = 0): string {
  const c = part[index] === 'A' ? 'B' : 'A';
  return `${part.slice(0, index)}${c}${part.slice(index + 1)}`;
}

describe('SignedValuesService', () => {
  it('keeps a token alive for at least its lifetime, a sub-second one included', async () => {
    const { signer, runtime } = service();
    // Signed at START + 100, rounding down would expire the half-second token at once.
    runtime.setNow(START + 100);
    const half = await signer.sign('invite', 1, { expiresIn: 0.5 });
    expect(await signer.verify('invite', half)).toMatchObject({ ok: true });
    runtime.setNow(START + 999);
    const second = await signer.sign('invite', 1, { expiresIn: 1 });
    runtime.setNow(START + 999 + 999);
    expect(await signer.verify('invite', second)).toMatchObject({ ok: true });
    runtime.setNow(START + 3000);
    expect(await signer.verify('invite', second)).toEqual({ ok: false, reason: 'expired' });
  });

  it('round-trips a value and reports its expiry in milliseconds', async () => {
    const { signer } = service();
    const token = await signer.sign('invite', { team: 't1' }, { expiresIn: '1h' });
    expect(token.split('.')).toHaveLength(4);
    expect(token.startsWith('sv1.')).toBe(true);
    const result = await signer.verify<{ team: string }>('invite', token);
    expect(result).toEqual({
      ok: true,
      value: { team: 't1' },
      expiresAt: Math.floor((START + 3_600_000) / 1000) * 1000,
    });
  });

  it('never verifies a value for another purpose', async () => {
    const { signer } = service();
    const token = await signer.sign('invite', 1, { expiresIn: 60 });
    expect(await signer.verify('unsubscribe', token)).toEqual({ ok: false, reason: 'invalid' });
    expect(await signer.verifyReserved('setu.password-reset', token)).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('binds text without carrying it', async () => {
    const { signer } = service();
    const token = await signer.sign('invite', 1, { expiresIn: 60, bind: 'hash-v1' });
    expect(token).not.toContain('hash-v1');
    expect(atob(token.split('.')[2]!.replace(/-/g, '+').replace(/_/g, '/'))).not.toContain(
      'hash-v1',
    );
    expect((await signer.verify('invite', token, { bind: 'hash-v1' })).ok).toBe(true);
    expect(await signer.verify('invite', token, { bind: 'hash-v2' })).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(await signer.verify('invite', token)).toEqual({ ok: false, reason: 'invalid' });
    // An empty binding and no binding are the same binding.
    const unbound = await signer.sign('invite', 1, { expiresIn: 60 });
    expect((await signer.verify('invite', unbound, { bind: '' })).ok).toBe(true);
  });

  it('refuses an altered payload, mac or key id as invalid', async () => {
    const { signer } = service();
    const token = await signer.sign('invite', { team: 't1' }, { expiresIn: 60 });
    const [v, kid, payload, mac] = token.split('.') as [string, string, string, string];
    for (const altered of [
      [v, kid, flip(payload, 3), mac],
      [v, kid, payload, flip(mac, 2)],
      [v, flip(kid), payload, mac],
    ]) {
      expect(await signer.verify('invite', altered.join('.'))).toEqual({
        ok: false,
        reason: 'invalid',
      });
    }
  });

  it('refuses every spare-bit variant of the token MAC, and keeps the canonical token', async () => {
    const { signer } = service();
    const token = await signer.sign('invite', { team: 't1' }, { expiresIn: 60 });
    const [v, kid, payload, mac] = token.split('.') as [string, string, string, string];
    const variants = spareBitVariants(mac);
    // A 32-byte MAC carries 2 spare bits, so variants must exist or the loop
    // below is vacuous.
    expect(variants.length).toBeGreaterThan(0);
    for (const variant of variants) {
      // The variant decodes to the same MAC bytes, so without the
      // canonicality check in decodeBase64Url it verifies exactly like the
      // canonical token — an app keying on the token string sees two tokens.
      expect(lenientDecode(variant), variant).toEqual(lenientDecode(mac));
      expect(await signer.verify('invite', [v, kid, payload, variant].join('.')), variant).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
    expect((await signer.verify('invite', token)).ok).toBe(true);
  });

  it('reports expiry from the injected clock, and only for a genuine token', async () => {
    const { signer, runtime } = service();
    const token = await signer.sign('invite', 1, { expiresIn: '10m' });
    runtime.setNow(START + 9 * 60_000);
    expect((await signer.verify('invite', token)).ok).toBe(true);
    runtime.setNow(START + 10 * 60_000);
    expect(await signer.verify('invite', token)).toEqual({ ok: false, reason: 'expired' });
    const [v, kid, payload, mac] = token.split('.') as [string, string, string, string];
    expect(await signer.verify('invite', [v, kid, payload, flip(mac, 5)].join('.'))).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('answers malformed for anything not shaped like a token, before any crypto', async () => {
    const { signer } = service();
    const good = await signer.sign('invite', 1, { expiresIn: 60 });
    const [, kid, payload, mac] = good.split('.') as [string, string, string, string];
    const shapes: unknown[] = [
      '',
      'a.b.c',
      `sv2.${kid}.${payload}.${mac}`,
      `sv1.${kid}.${payload}.${mac}.x`,
      `sv1.short.${payload}.${mac}`,
      `sv1.${kid}.${payload}.${mac.slice(0, 10)}`,
      `sv1.${kid}.pay load.${mac}`,
      `sv1.${kid}.${payload}.${'A'.repeat(9000)}`,
      42,
      undefined,
    ];
    // A fresh signer: a malformed token is refused before any key work.
    const counted = countingService();
    for (const shape of shapes) {
      expect(await counted.signer.verify('invite', shape as string)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
    expect(counted.calls.size).toBe(0);
  });

  it('is not a JWT: three-part JWT parsing refuses it', async () => {
    const { signer } = service();
    const token = await signer.sign('invite', { sub: 'alice' }, { expiresIn: 60 });
    expect(token.split('.').length).not.toBe(3);
  });

  it('signs with the first secret and verifies with every secret in the list', async () => {
    const old = service([OTHER]);
    const token = await old.signer.sign('invite', 'x', { expiresIn: 60 });
    const rotated = new SignedValuesService(old.runtime, [SECRET, OTHER]);
    expect((await rotated.verify('invite', token)).ok).toBe(true);
    const fresh = await rotated.sign('invite', 'y', { expiresIn: 60 });
    expect((await old.signer.verify('invite', fresh)).ok).toBe(false);
    const retired = new SignedValuesService(old.runtime, [SECRET]);
    expect(await retired.verify('invite', token)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses malformed and reserved purposes', async () => {
    const { signer } = service();
    for (const purpose of ['', 'Invite', '-x', 'a b', 'x'.repeat(65), 42]) {
      await expect(signer.sign(purpose as string, 1, { expiresIn: 60 })).rejects.toThrow(
        RangeError,
      );
      await expect(signer.verify(purpose as string, 'x')).rejects.toThrow(RangeError);
    }
    await expect(signer.sign('setu.password-reset', 1, { expiresIn: 60 })).rejects.toThrow(
      /reserved/,
    );
    await expect(signer.verify('setu.signed-url', 'x')).rejects.toThrow(/reserved/);
    await expect(signer.signReserved('setu.password-reset', 1, { expiresIn: 60 })).resolves.toMatch(
      /^sv1\./,
    );
  });

  it('refuses invalid lifetimes, oversized values and ill-formed bindings', async () => {
    const { signer } = service();
    for (const expiresIn of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '401d', 'soon', '', {}]) {
      await expect(signer.sign('invite', 1, { expiresIn: expiresIn as string })).rejects.toThrow(
        RangeError,
      );
    }
    await expect(signer.sign('invite', 'x'.repeat(5000), { expiresIn: 60 })).rejects.toThrow(
      /4096 bytes/,
    );
    await expect(signer.sign('invite', 1, { expiresIn: 60, bind: '\uD800' })).rejects.toThrow(
      /well-formed/,
    );
    await expect(signer.verify('invite', 'x', { bind: '\uDC00a' })).rejects.toThrow(/well-formed/);
    await expect(signer.verify('invite', 'x', { bind: 7 as unknown as string })).rejects.toThrow(
      /well-formed/,
    );
    expect(lifetimeMs('400d')).toBe(400 * 86_400_000);
  });

  it('peeks a value without verifying it, for a record lookup only', async () => {
    const { signer } = service();
    const token = await signer.sign('invite', { sub: 'alice' }, { expiresIn: 60 });
    expect(signer.peek(token)).toEqual({ sub: 'alice' });
    expect(signer.peek('garbage')).toBeUndefined();
  });

  it('answers malformed for a verified payload that is not its own JSON shape', async () => {
    // A key reused outside the service could sign anything; simulate one payload shape per branch.
    const { signer } = service();
    const subtle = globalThis.crypto.subtle;
    const token = await signer.sign('invite', 1, { expiresIn: 60 });
    const [v, kid] = token.split('.') as [string, string];
    const forge = async (json: string): Promise<string> => {
      const payload = btoa(json).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const ikm = await subtle.importKey('raw', new TextEncoder().encode(SECRET), 'HKDF', false, [
        'deriveKey',
      ]);
      const key = await subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: new TextEncoder().encode('setu-ts-signed-values-v1'),
          info: new TextEncoder().encode('purpose:invite'),
        },
        ikm,
        { name: 'HMAC', hash: 'SHA-256', length: 256 },
        false,
        ['sign'],
      );
      const signed = `${v}.${kid}.${payload}`;
      const input = new Uint8Array([...new TextEncoder().encode(signed), 0]);
      const mac = new Uint8Array(await subtle.sign('HMAC', key, input));
      const macPart = btoa(String.fromCharCode(...mac))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      return `${signed}.${macPart}`;
    };
    for (const json of ['[1]', 'null', '{"v":1,"e":"soon"}', '{"v":1,"e":1.5}', '{']) {
      expect(await signer.verify('invite', await forge(json))).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
    // The forger matches the real format: a well-formed forged payload verifies.
    expect((await signer.verify('invite', await forge(`{"v":2,"e":${2e9}}`))).ok).toBe(true);
  });

  it('derives the ring again after a failed attempt', async () => {
    const runtime = createFakeRuntime(START);
    const real = runtime.subtle;
    let failures = 1;
    const subtle = new Proxy(real, {
      get(target, prop) {
        if (prop === 'importKey' && failures > 0) {
          failures--;
          return () => Promise.reject(new Error('transient import failure'));
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const signer = new SignedValuesService({ ...runtime, subtle }, [SECRET]);
    await expect(signer.sign('invite', 1, { expiresIn: 60 })).rejects.toThrow('transient');
    const token = await signer.sign('invite', 1, { expiresIn: 60 });
    expect((await signer.verify('invite', token)).ok).toBe(true);
  });

  it('derives a purpose key again after a failed attempt', async () => {
    const runtime = createFakeRuntime(START);
    const real = runtime.subtle;
    let failures = 1;
    const subtle = new Proxy(real, {
      get(target, prop) {
        if (prop === 'deriveKey' && failures > 0) {
          failures--;
          return () => Promise.reject(new Error('transient derive failure'));
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const signer = new SignedValuesService({ ...runtime, subtle }, [SECRET]);
    await expect(signer.sign('invite', 1, { expiresIn: 60 })).rejects.toThrow('transient');
    const token = await signer.sign('invite', 1, { expiresIn: 60 });
    expect((await signer.verify('invite', token)).ok).toBe(true);
  });

  it('keeps a bounded number of derived purpose keys', async () => {
    const { signer, calls } = countingService();
    const first = await signer.sign('p-0', 1, { expiresIn: 60 });
    expect(calls.get('deriveKey')).toBe(1);
    // A cached purpose is not derived again.
    expect((await signer.verify('p-0', first)).ok).toBe(true);
    expect(calls.get('deriveKey')).toBe(1);
    for (let i = 1; i <= 260; i++) await signer.sign(`p-${i}`, 1, { expiresIn: 60 });
    expect(calls.get('deriveKey')).toBe(261);
    // An evicted purpose derives again and still verifies.
    expect((await signer.verify('p-0', first)).ok).toBe(true);
    expect(calls.get('deriveKey')).toBe(262);
  });
});

describe('SignedValuesService URLs', () => {
  it('refuses a raw tab or newline the URL parser would drop, and keeps an encoded one', async () => {
    const { signer } = service();
    await expect(signer.signUrl('/\\signed-url.invalid/x', { expiresIn: '10m' })).rejects.toThrow(
      RangeError,
    );
    for (const raw of [
      '/d?name=a\tb',
      '/d?name=a\nb',
      '/d\r/x',
      '/d?name=a ',
      '/d\x00',
      '/d#top',
    ]) {
      await expect(signer.signUrl(raw, { expiresIn: '10m' })).rejects.toThrow(RangeError);
    }
    const url = await signer.signUrl('/d?name=a%09b', { expiresIn: '10m' });
    expect(url).toContain('name=a%09b');
    expect(await signer.verifyUrl(url)).toMatchObject({ ok: true });
    expect(await signer.verifyUrl(url.replace('a%09b', 'a\tb'))).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('treats a percent-encoded signature name as the signature parameter', async () => {
    const { signer } = service();
    await expect(signer.signUrl('/files/7?%73ignature=x', { expiresIn: '10m' })).rejects.toThrow(
      "without a 'signature' parameter",
    );
    const url = await signer.signUrl('/files/7', { expiresIn: '10m' });
    // A second, encoded copy makes two values for one name: malformed.
    expect(await signer.verifyUrl(`${url}&%73ignature=x`)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(await signer.verifyUrl(url.replace('signature=', '%73ignature='))).toMatchObject({
      ok: true,
    });
  });

  it('signs a relative target and verifies it, query order and values covered', async () => {
    const { signer } = service();
    const url = await signer.signUrl('/files/7?download=1&b=2', { expiresIn: '10m' });
    expect(url).toMatch(/^\/files\/7\?download=1&b=2&signature=sv1\./);
    expect((await signer.verifyUrl(url)).ok).toBe(true);
    expect((await signer.verifyUrl(`http://any.host${url}`)).ok).toBe(true);
    const altered = [
      url.replace('/files/7', '/files/8'),
      url.replace('download=1', 'download=0'),
      url.replace('download=1&b=2', 'b=2&download=1'),
      url.replace('?download', '?x=1&download'),
      `${url}&extra=1`,
    ];
    for (const changed of altered) {
      expect(await signer.verifyUrl(changed)).toEqual({ ok: false, reason: 'invalid' });
    }
  });

  it('signs a target without a query and normalizes the path the same way on both sides', async () => {
    const { signer } = service();
    const url = await signer.signUrl('/a/../b', { expiresIn: 60 });
    expect(url.startsWith('/b?signature=')).toBe(true);
    expect((await signer.verifyUrl(url.replace('/b?', '/a/../b?'))).ok).toBe(true);
  });

  it('binds an origin when given one', async () => {
    const { signer } = service();
    const url = await signer.signUrl('/x', { expiresIn: 60, origin: 'https://app.example' });
    expect(url.startsWith('https://app.example/x?signature=')).toBe(true);
    expect((await signer.verifyUrl(url, { origin: 'https://app.example' })).ok).toBe(true);
    expect((await signer.verifyUrl(url, { origin: 'https://evil.example' })).ok).toBe(false);
    expect((await signer.verifyUrl(url)).ok).toBe(false);
  });

  it('reports a missing, duplicated or unparseable signature as malformed', async () => {
    const { signer } = service();
    const url = await signer.signUrl('/x', { expiresIn: 60 });
    expect(await signer.verifyUrl('/x')).toEqual({ ok: false, reason: 'malformed' });
    expect(await signer.verifyUrl(`${url}&signature=again`)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(await signer.verifyUrl('http://[bad')).toEqual({ ok: false, reason: 'malformed' });
    expect(await signer.verifyUrl(7 as unknown as string)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(await signer.verifyUrl('/x?signature')).toEqual({ ok: false, reason: 'malformed' });
  });

  it('reports an expired URL as expired', async () => {
    const { signer, runtime } = service();
    const url = await signer.signUrl('/x', { expiresIn: 60 });
    runtime.setNow(START + 61_000);
    expect(await signer.verifyUrl(url)).toEqual({ ok: false, reason: 'expired' });
  });

  it('refuses targets and origins it cannot sign', async () => {
    const { signer } = service();
    for (const target of ['x', '//evil.example/x', 'https://a.example/x', '/x?signature=1', 9]) {
      await expect(signer.signUrl(target as string, { expiresIn: 60 })).rejects.toThrow(RangeError);
    }
    for (const origin of [
      'https://a.example/',
      'a.example',
      'https://a.example/path',
      'data:x',
      1,
    ]) {
      await expect(
        signer.signUrl('/x', { expiresIn: 60, origin: origin as string }),
      ).rejects.toThrow(/origin/);
    }
    await expect(signer.verifyUrl('/x', { origin: 'nope' })).rejects.toThrow(/origin/);
  });

  it('refuses a swapped host for an origin-bound URL, and a relative-looking target that names a host', async () => {
    const { signer } = service();
    const url = await signer.signUrl('/files/7?a=1', {
      expiresIn: 60,
      origin: 'https://app.example',
    });
    const swapped = url.replace('https://app.example', 'https://evil.example');
    expect(await signer.verifyUrl(swapped, { origin: 'https://app.example' })).toEqual({
      ok: false,
      reason: 'invalid',
    });
    const relative = url.replace('https://app.example', '');
    expect((await signer.verifyUrl(relative, { origin: 'https://app.example' })).ok).toBe(true);
    await expect(signer.signUrl('/\\evil.example/files/7', { expiresIn: 60 })).rejects.toThrow(
      RangeError,
    );
    const plain = await signer.signUrl('/files/7', { expiresIn: 60 });
    const smuggled = plain.replace('/files/7', '/\\evil.example/files/7');
    expect(await signer.verifyUrl(smuggled)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('binds a tenant: a link for one tenant never verifies for another, or for none', async () => {
    const { signer } = service();
    const forA = await signer.signUrl('/files/7', { expiresIn: 60, tenant: 'a' });
    expect((await signer.verifyUrl(forA, { tenant: 'a' })).ok).toBe(true);
    expect(await signer.verifyUrl(forA, { tenant: 'b' })).toEqual({ ok: false, reason: 'invalid' });
    expect(await signer.verifyUrl(forA)).toEqual({ ok: false, reason: 'invalid' });
    const plain = await signer.signUrl('/files/7', { expiresIn: 60 });
    expect(await signer.verifyUrl(plain, { tenant: 'a' })).toEqual({
      ok: false,
      reason: 'invalid',
    });
    // No tenant text can move into the origin or the path.
    const shifted = await signer.signUrl('/x', { expiresIn: 60, tenant: 'a"' });
    expect((await signer.verifyUrl(shifted, { tenant: 'a' })).ok).toBe(false);
    for (const tenant of ['', '\uD800', 7]) {
      await expect(
        signer.signUrl('/x', { expiresIn: 60, tenant: tenant as string }),
      ).rejects.toThrow(RangeError);
    }
  });

  it('refuses a relative target whose path normalises to another host, and answers invalid for a malformed tenant', async () => {
    const { signer } = service();
    for (const target of [
      '/a/..//evil.example/x',
      '/%2e%2e//evil.example/x',
      '/files/../..//evil.example/x',
    ]) {
      await expect(signer.signUrl(target, { expiresIn: 60 })).rejects.toThrow(RangeError);
      // A genuine signature for the normalised `//evil.example/x`: without the check it verifies.
      const forged = await signer.signReserved('setu.signed-url', null, {
        expiresIn: 60,
        bind: JSON.stringify([null, '', '//evil.example/x']),
      });
      expect(await signer.verifyUrl(`${target}?signature=${forged}`)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
    const url = await signer.signUrl('/x', { expiresIn: 60, tenant: 'a' });
    for (const tenant of ['\uD800', '']) {
      expect(await signer.verifyUrl(url, { tenant })).toEqual({ ok: false, reason: 'invalid' });
    }
  });

  it('binds the method: GET by default, HEAD read as GET, and no other method verifies', async () => {
    const { signer } = service();
    const download = await signer.signUrl('/files/7', { expiresIn: 60 });
    expect((await signer.verifyUrl(download)).ok).toBe(true);
    expect((await signer.verifyUrl(download, { method: 'get' })).ok).toBe(true);
    expect((await signer.verifyUrl(download, { method: 'HEAD' })).ok).toBe(true);
    for (const method of ['DELETE', 'POST', 'PUT']) {
      expect(await signer.verifyUrl(download, { method })).toEqual({
        ok: false,
        reason: 'invalid',
      });
    }
    const remove = await signer.signUrl('/files/7', { expiresIn: 60, method: 'delete' });
    expect((await signer.verifyUrl(remove, { method: 'DELETE' })).ok).toBe(true);
    expect(await signer.verifyUrl(remove)).toEqual({ ok: false, reason: 'invalid' });
    // A HEAD link would also accept GET, so signing for HEAD is refused; verifying a HEAD request
    // against a GET link (above) is not.
    await expect(signer.signUrl('/x', { expiresIn: 60, method: 'HEAD' })).rejects.toThrow(
      /sign a GET link for HEAD/,
    );
    for (const method of ['', 'GET POST', 'G3T', 7, 'po\u017Ft']) {
      await expect(
        signer.signUrl('/x', { expiresIn: 60, method: method as string }),
      ).rejects.toThrow(/method must be an HTTP method/);
      expect(await signer.verifyUrl(download, { method: method as string })).toEqual({
        ok: false,
        reason: 'invalid',
      });
    }
  });
});

describe('a refused value names its kind, and a refused promise is read', () => {
  /** Runs `attempt` with a promise that fails 5 ms later, and reports what happened. */
  async function refused(attempt: (late: never) => unknown): Promise<{
    thrown: unknown;
    unhandled: ReturnType<typeof vi.fn>;
  }> {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const late = new Promise((_resolve, reject) => {
      setTimeout(() => reject(new Error('late')), 5);
    }) as never;
    try {
      let thrown: unknown;
      try {
        await attempt(late);
      } catch (error) {
        thrown = error;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
      return { thrown, unhandled };
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  }

  it('refuses a purpose that is no text, naming its kind', async () => {
    const { signer } = service();
    const { thrown, unhandled } = await refused((late) =>
      signer.sign(late as string, 1, { expiresIn: 60 }),
    );
    expect(thrown).toBeInstanceOf(RangeError);
    expect((thrown as Error).message).toContain('at most 64 characters; received a promise');
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('refuses a bind that is no well-formed text, naming its kind', async () => {
    const { signer } = service();
    const { thrown, unhandled } = await refused((late) =>
      signer.sign('invite', 1, { expiresIn: 60, bind: late }),
    );
    expect(thrown).toBeInstanceOf(RangeError);
    expect((thrown as Error).message).toContain(
      'bind must be well-formed text; received a promise',
    );
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('refuses an expiresIn that is no duration, naming its kind', async () => {
    const { signer } = service();
    const { thrown, unhandled } = await refused((late) =>
      signer.sign('invite', 1, { expiresIn: late as never }),
    );
    expect(thrown).toBeInstanceOf(RangeError);
    expect((thrown as Error).message).toContain('or a number of seconds; received a promise');
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('names the kind of an out-of-range expiresIn string', () => {
    expect(() => lifetimeMs('401d')).toThrow(
      'signed values: expiresIn must be positive and at most 400 days; received a string',
    );
  });

  it('refuses a signUrl target that is no path, naming its kind', async () => {
    const { signer } = service();
    const { thrown, unhandled } = await refused((late) =>
      signer.signUrl(late as string, { expiresIn: 60 }),
    );
    expect(thrown).toBeInstanceOf(RangeError);
    expect((thrown as Error).message).toContain(
      'signUrl takes an origin-relative path such as /files/7; received a promise',
    );
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('refuses a method that is no HTTP method token, naming its kind', async () => {
    const { signer } = service();
    const { thrown, unhandled } = await refused((late) =>
      signer.signUrl('/x', { expiresIn: 60, method: late }),
    );
    expect(thrown).toBeInstanceOf(RangeError);
    expect((thrown as Error).message).toContain(
      'must be an HTTP method such as GET or DELETE; received a promise',
    );
    expect(unhandled).not.toHaveBeenCalled();
  });
});

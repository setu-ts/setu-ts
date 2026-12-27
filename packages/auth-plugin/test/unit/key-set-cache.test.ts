import { describe, expect, it } from 'vitest';
import { IssuerKeySet, MAX_KEYS, MAX_RESPONSE_BYTES } from '../../src/issuers/key-set-cache.ts';
import { compileIssuers, discoveryUrlFor } from '../../src/issuers/trusted-issuer.ts';
import type { IAuthHttp, TrustedIssuer } from '../../src/interfaces/index.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { createFakeHttp } from '../fixtures/issuer-tokens.ts';

const JWKS = 'https://idp.test/jwks';
const KEY = { kty: 'RSA', kid: 'k1', n: `${'_'.repeat(341)}w`, e: 'AQAB' };

/**
 * Wraps a `get` into a full `IAuthHttp` whose `post` fails loudly. A key-set or
 * discovery refresh only ever GETs, so a change that starts posting through this
 * seam cannot hide behind a fixture that silently accepted it.
 */
function getOnly(get: Required<IAuthHttp>['get']): IAuthHttp {
  return { get, post: () => Promise.reject(new Error('post is not expected by this fixture')) };
}

function issuer(overrides: Partial<TrustedIssuer> = {}): ReturnType<typeof compileIssuers>[number] {
  return compileIssuers([
    {
      name: 'idp',
      issuer: 'https://idp.test',
      audience: 'api',
      keys: { jwksUri: JWKS },
      keySet: { ttlMs: 1000, minRefreshIntervalMs: 100, maxStaleMs: 5000 },
      toPrincipal: () => null,
      ...overrides,
    },
  ])[0];
}

function setup(body: unknown = { keys: [KEY] }, overrides: Partial<TrustedIssuer> = {}) {
  const runtime = createFakeRuntime();
  let response: { status?: number; body: unknown } = { body };
  const fake = createFakeHttp({ [JWKS]: () => response });
  const failures: string[] = [];
  const recoveries: string[] = [];
  const weak: number[] = [];
  const keySet = new IssuerKeySet(issuer(overrides), runtime, fake.http, {
    weakKeys: (_name, count) => {
      weak.push(count);
    },
    failed: (_n, reason) => {
      failures.push(reason);
    },
    recovered: (name) => {
      recoveries.push(name);
    },
  });
  return {
    runtime,
    keySet,
    calls: fake.calls,
    failures,
    recoveries,
    weak,
    respond: (next: { status?: number; body: unknown }) => {
      response = next;
    },
  };
}

/** A key set backed by discovery, so `lastDiscoveryFailure()` can be driven. */
function discoverySetup(document: () => { status?: number; body: unknown }) {
  const runtime = createFakeRuntime();
  const fake = createFakeHttp({
    [discoveryUrlFor('https://idp.test')]: document,
    [JWKS]: { body: { keys: [KEY] } },
  });
  const failures: string[] = [];
  const recoveries: string[] = [];
  const keySet = new IssuerKeySet(issuer({ keys: { discovery: true } }), runtime, fake.http, {
    weakKeys: () => {},
    failed: (_n, reason) => {
      failures.push(reason);
    },
    recovered: (name) => {
      recoveries.push(name);
    },
  });
  return { runtime, keySet, calls: fake.calls, failures, recoveries };
}

describe('IssuerKeySet', () => {
  it('reports unfetched before the first fetch, then current', async () => {
    const t = setup();
    expect(t.keySet.state()).toBe('unfetched');
    expect(await t.keySet.keys()).toEqual([KEY]);
    expect(t.keySet.state()).toBe('current');
  });

  it('calls recovered after a successful key-set fetch', async () => {
    const t = setup();
    await t.keySet.keys();
    expect(t.recoveries).toEqual(['idp']);
  });

  it('does not report recovery when discovery succeeds but the JWKS read fails', async () => {
    const runtime = createFakeRuntime();
    const fake = createFakeHttp({
      [discoveryUrlFor('https://idp.test')]: {
        body: { issuer: 'https://idp.test', jwks_uri: JWKS },
      },
      [JWKS]: { status: 503, body: 'down' },
    });
    const failures: string[] = [];
    const recoveries: string[] = [];
    const keySet = new IssuerKeySet(issuer({ keys: { discovery: true } }), runtime, fake.http, {
      weakKeys: () => {},
      failed: (_n, reason) => {
        failures.push(reason);
      },
      recovered: (name) => {
        recoveries.push(name);
      },
    });
    expect(await keySet.keys()).toBeNull();
    expect(failures).toEqual(['http-status']);
    expect(recoveries).toEqual([]);
  });

  it('reports a fixed failure code, never response data', async () => {
    const t = setup();
    t.respond({ status: 503, body: 'secret-bearing response body' });
    expect(await t.keySet.keys()).toBeNull();
    expect(t.failures).toEqual(['http-status']);
  });

  it('sets lastDiscoveryFailure on an issuer mismatch and keeps it through a cooldown call', async () => {
    const t = discoverySetup(() => ({
      body: { issuer: 'https://evil.test', jwks_uri: JWKS },
    }));
    expect(await t.keySet.discovery()).toBeNull();
    expect(t.keySet.lastDiscoveryFailure()).toBe('discovery-issuer-mismatch');
    // Within the wait: the refusal asked nobody, so it is not reported and must
    // not replace the mismatch.
    expect(await t.keySet.discovery()).toBeNull();
    expect(t.failures).toEqual(['discovery-issuer-mismatch']);
    expect(t.keySet.lastDiscoveryFailure()).toBe('discovery-issuer-mismatch');
  });

  it('clears lastDiscoveryFailure and reports recovery after a later successful fetch', async () => {
    let document: { status?: number; body: unknown } = {
      body: { issuer: 'https://evil.test', jwks_uri: JWKS },
    };
    const t = discoverySetup(() => document);
    expect(await t.keySet.discovery()).toBeNull();
    expect(t.keySet.lastDiscoveryFailure()).toBe('discovery-issuer-mismatch');

    document = { body: { issuer: 'https://idp.test', jwks_uri: JWKS } };
    t.runtime.setHrtime(100);
    expect(await t.keySet.discovery()).not.toBeNull();
    expect(t.keySet.lastDiscoveryFailure()).toBeNull();
    expect(t.recoveries).toEqual(['idp']);
  });

  it('serves from cache within the TTL and refetches past it', async () => {
    const t = setup();
    await t.keySet.keys();
    t.runtime.setHrtime(999);
    await t.keySet.keys();
    expect(t.calls.length).toBe(1);
    t.runtime.setHrtime(1000);
    await t.keySet.keys();
    expect(t.calls.length).toBe(2);
  });

  it('refetches at most once per cooldown for a forced (unknown kid) refresh', async () => {
    const t = setup();
    await t.keySet.keys();
    for (let i = 0; i < 20; i++) {
      await t.keySet.keys(true);
    }
    expect(t.calls.length).toBe(1);
    t.runtime.setHrtime(100);
    await t.keySet.keys(true);
    expect(t.calls.length).toBe(2);
  });

  it('coalesces concurrent refreshes into one fetch', async () => {
    const t = setup();
    await Promise.all([t.keySet.keys(), t.keySet.keys(), t.keySet.keys(true)]);
    expect(t.calls.length).toBe(1);
  });

  it('keeps the last good set on failure, then drops it past maxStaleMs', async () => {
    const t = setup();
    await t.keySet.keys();
    t.respond({ status: 503, body: 'down' });
    t.runtime.setHrtime(2000);
    expect(await t.keySet.keys()).toEqual([KEY]);
    expect(t.keySet.state()).toBe('stale');
    expect(t.failures).toEqual(['http-status']);
    t.runtime.setHrtime(5001);
    expect(t.keySet.state()).toBe('expired');
    expect(await t.keySet.keys()).toBeNull();
    expect(t.keySet.state()).toBe('expired');
  });

  it('refuses malformed, non-object, oversized-key-count and unparseable responses', async () => {
    const cases: Array<[{ status?: number; body: unknown }, string]> = [
      [{ body: { nokeys: true } }, 'key-set-malformed'],
      [{ body: [1] }, 'invalid-json'],
      [{ body: 'not json' }, 'invalid-json'],
      [
        { body: { keys: Array.from({ length: MAX_KEYS + 1 }, () => KEY) } },
        'key-set-too-many-keys',
      ],
    ];
    for (const [response, reason] of cases) {
      const t = setup();
      t.respond(response);
      expect(await t.keySet.keys()).toBeNull();
      expect(t.failures).toEqual([reason]);
    }
  });

  it('waits from the failure on, not from the start of an attempt that hung', async () => {
    const runtime = createFakeRuntime();
    const slow = () => {
      runtime.setHrtime(runtime.hrtime() + 5000);
      return { status: 503, body: 'down' };
    };
    const { http, calls } = createFakeHttp({
      [JWKS]: slow,
      [discoveryUrlFor('https://idp.test')]: slow,
    });
    const quiet = { weakKeys: () => {}, failed: () => {}, recovered: () => {} };
    const keySet = new IssuerKeySet(issuer(), runtime, http, quiet);
    const discovered = new IssuerKeySet(
      issuer({ keys: { discovery: true } }),
      runtime,
      http,
      quiet,
    );
    for (const read of [() => keySet.keys(), () => discovered.discovery()]) {
      const before = calls.length;
      expect(await read()).toBeNull();
      expect(await read()).toBeNull();
      expect(calls).toHaveLength(before + 1);
      runtime.setHrtime(runtime.hrtime() + 1000);
      expect(await read()).toBeNull();
      expect(calls).toHaveLength(before + 2);
    }
  });

  it('retries a failed first contact after 1, 2, 4 … seconds, up to the interval', async () => {
    const t = setup(undefined, { keySet: { minRefreshIntervalMs: 60_000 } });
    t.respond({ status: 503, body: 'down' });
    let now = 0;
    expect(await t.keySet.keys()).toBeNull();
    let calls = 1;
    for (const wait of [1, 2, 4, 8, 16, 32, 60, 60]) {
      // Many requests inside the wait cost the provider nothing.
      t.runtime.setHrtime(now + wait * 1000 - 1);
      for (let i = 0; i < 5; i++) await t.keySet.keys(i % 2 === 0);
      expect(t.calls).toHaveLength(calls);
      now += wait * 1000;
      t.runtime.setHrtime(now);
      expect(await t.keySet.keys()).toBeNull();
      expect(t.calls).toHaveLength(++calls);
    }
    // Once it answers, the ordinary interval applies again.
    t.respond({ body: { keys: [KEY] } });
    now += 60_000;
    t.runtime.setHrtime(now);
    expect(await t.keySet.keys()).toEqual([KEY]);
    t.runtime.setHrtime(now + 59_999);
    await t.keySet.keys(true);
    expect(t.calls).toHaveLength(calls + 1);
  });

  it('waits the same way for discovery, and reads the keys as soon as it answers', async () => {
    let document: { status?: number; body: unknown } = { status: 503, body: 'down' };
    const runtime = createFakeRuntime();
    const fake = createFakeHttp({
      [discoveryUrlFor('https://idp.test')]: () => document,
      [JWKS]: { body: { keys: [KEY] } },
    });
    const failures: string[] = [];
    const keySet = new IssuerKeySet(
      issuer({ keys: { discovery: true }, keySet: {} }),
      runtime,
      fake.http,
      {
        weakKeys: () => {},
        failed: (_n, reason) => {
          failures.push(reason);
        },
        recovered: () => {},
      },
    );
    // A login asks for the document first, so the key read below asks nobody.
    expect(await keySet.discovery()).toBeNull();
    expect(await keySet.keys()).toBeNull();
    expect(fake.calls).toHaveLength(1);
    expect(failures).toEqual(['http-status']);
    document = { body: { issuer: 'https://idp.test', jwks_uri: JWKS } };
    runtime.setHrtime(999);
    expect(await keySet.keys()).toBeNull();
    // That refusal was not an attempt, so it does not push the next one back.
    runtime.setHrtime(1000);
    expect(await keySet.keys()).toEqual([KEY]);
  });

  it('drops non-object entries from a key set', async () => {
    const t = setup({ keys: [KEY, null, 'x', [1]] });
    expect(await t.keySet.keys()).toEqual([KEY]);
  });

  it('reports a transport failure with a fixed code and passes the byte limit', async () => {
    const runtime = createFakeRuntime();
    const seen: number[] = [];
    const failures: string[] = [];
    const keySet = new IssuerKeySet(
      issuer(),
      runtime,
      getOnly((_url, { maxBytes }) => {
        seen.push(maxBytes);
        return Promise.reject(new Error('secret-bearing transport message'));
      }),
      {
        failed: (_n, reason) => {
          failures.push(reason);
        },
        recovered: () => {},
        weakKeys: () => {},
      },
    );
    expect(await keySet.keys()).toBeNull();
    expect(failures).toEqual(['key-set-fetch-failed']);
    expect(seen).toEqual([MAX_RESPONSE_BYTES]);
  });

  it('aborts a fetch that exceeds fetchTimeoutMs', async () => {
    const runtime = createFakeRuntime();
    const failures: string[] = [];
    const keySet = new IssuerKeySet(
      issuer({ keySet: { fetchTimeoutMs: 5 } }),
      runtime,
      getOnly(
        (_url, { signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      ),
      {
        failed: (_n, reason) => {
          failures.push(reason);
        },
        recovered: () => {},
        weakKeys: () => {},
      },
    );
    expect(await keySet.keys()).toBeNull();
    expect(failures).toEqual(['fetch-aborted']);
  });

  it('settles on its timer even when the seam ignores the abort signal (audit N2)', async () => {
    const runtime = createFakeRuntime();
    const failures: string[] = [];
    const keySet = new IssuerKeySet(
      issuer({ keySet: { fetchTimeoutMs: 5 } }),
      runtime,
      getOnly(() => new Promise(() => {})),
      {
        failed: (_n, reason) => {
          failures.push(reason);
        },
        recovered: () => {},
        weakKeys: () => {},
      },
    );
    expect(await keySet.keys()).toBeNull();
    expect(failures).toEqual(['fetch-aborted']);
  });

  it('close() settles an in-flight fetch whose seam ignores the signal', async () => {
    const runtime = createFakeRuntime();
    const keySet = new IssuerKeySet(
      issuer(),
      runtime,
      getOnly(() => new Promise(() => {})),
      { failed: () => {}, recovered: () => {}, weakKeys: () => {} },
    );
    const pending = keySet.keys();
    keySet.close();
    expect(await pending).toBeNull();
  });

  it('a close() after a completed fetch raises no unhandled rejection', async () => {
    const t = setup();
    expect(await t.keySet.keys()).toEqual([KEY]);
    // The listener is detached in finally; aborting now must reject nothing.
    t.keySet.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(t.keySet.state()).toBe('current');
  });

  it('refuses a redirect response rather than following it', async () => {
    const t = setup();
    t.respond({ status: 302, body: '' });
    expect(await t.keySet.keys()).toBeNull();
    expect(t.failures).toEqual(['http-status']);
  });

  it('close() aborts an in-flight fetch and stops later refreshes', async () => {
    const runtime = createFakeRuntime();
    let aborted = false;
    let calls = 0;
    const keySet = new IssuerKeySet(
      issuer(),
      runtime,
      getOnly((_url, { signal }) => {
        calls++;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        });
      }),
      { failed: () => {}, recovered: () => {}, weakKeys: () => {} },
    );
    const pending = keySet.keys();
    keySet.close();
    expect(await pending).toBeNull();
    expect(aborted).toBe(true);
    runtime.setHrtime(10_000);
    expect(await keySet.keys()).toBeNull();
    expect(calls).toBe(1);
  });

  it('close() keeps a cached set usable for draining requests', async () => {
    const t = setup();
    await t.keySet.keys();
    t.keySet.close();
    t.runtime.setHrtime(2000);
    expect(await t.keySet.keys()).toEqual([KEY]);
    expect(t.calls.length).toBe(1);
  });

  it('serves a fresh set without waiting on a refresh another caller forced', async () => {
    const runtime = createFakeRuntime();
    let release!: () => void;
    let calls = 0;
    const keySet = new IssuerKeySet(
      issuer(),
      runtime,
      getOnly(() => {
        calls++;
        if (calls === 1) {
          return Promise.resolve({ status: 200, body: JSON.stringify({ keys: [KEY] }) });
        }
        // The forced refresh parks until released, like a blocked endpoint.
        return new Promise((resolve) => {
          release = () => resolve({ status: 200, body: JSON.stringify({ keys: [KEY] }) });
        });
      }),
      { failed: () => {}, recovered: () => {}, weakKeys: () => {} },
    );
    await keySet.keys();
    runtime.setHrtime(100);
    const forced = keySet.keys(true);
    let served = false;
    const normal = keySet.keys().then((keys) => {
      served = true;
      return keys;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(served).toBe(true);
    expect(await normal).toEqual([KEY]);
    release();
    expect(await forced).toEqual([KEY]);
  });

  it('makes a stale caller wait on the in-flight refresh', async () => {
    const t = setup();
    await t.keySet.keys();
    t.runtime.setHrtime(1000);
    const [a, b] = await Promise.all([t.keySet.keys(), t.keySet.keys()]);
    expect(a).toEqual([KEY]);
    expect(b).toEqual([KEY]);
    expect(t.calls.length).toBe(2);
  });
});

it('M139a refuses a discovered jwks_uri on a localhost subdomain before fetching it', async () => {
  const t = discoverySetup(() => ({
    body: { issuer: 'https://idp.test', jwks_uri: 'http://acme.localhost/keys' },
  }));
  expect(await t.keySet.keys()).toBeNull();
  expect(t.calls).toEqual(['https://idp.test/.well-known/openid-configuration']);
  expect(t.failures).toContain('discovery-jwks-uri-invalid');
});

describe('small RSA keys', () => {
  it('leaves out RSA keys under 2048 bits or without a readable modulus, and says how many', async () => {
    const small = { ...KEY, kid: 'small', n: `${'_'.repeat(170)}w` };
    const padded = { ...KEY, kid: 'padded', n: `${'A'.repeat(4)}${KEY.n.slice(8)}` };
    const curve = { kty: 'EC', kid: 'curve', crv: 'P-256', x: 'x', y: 'y' };
    const unreadable = [
      { ...KEY, n: '!' },
      { ...KEY, n: 7 },
      { ...KEY, n: '' },
    ];
    const t = setup({ keys: [small, KEY, padded, curve, ...unreadable, 'text'] });
    expect(await t.keySet.keys()).toEqual([KEY, curve]);
    expect(t.weak).toEqual([5]);
  });

  it('says nothing when every key is large enough', async () => {
    const t = setup();
    await t.keySet.keys();
    expect(t.weak).toEqual([]);
  });
});

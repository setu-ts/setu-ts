import { describe, expect, it, vi } from 'vitest';
import { IssuerKeySet, MAX_KEYS, MAX_RESPONSE_BYTES } from '../../src/issuers/key-set-cache.ts';
import { createStateChangeReporter } from '../../src/issuers/failure-reporter.ts';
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

const DISCOVERY = discoveryUrlFor('https://idp.test');
const DOCUMENT = { issuer: 'https://idp.test', jwks_uri: JWKS };
const KEY_RESPONSE = { status: 200, body: JSON.stringify({ keys: [KEY] }) };
const DOCUMENT_RESPONSE = { status: 200, body: JSON.stringify(DOCUMENT) };
const FAILED_RESPONSE = { status: 503, body: '' };

function controlledIssuer(
  path: 'jwksUri' | 'discovery',
  platform: 'cloudflare-workers' | 'node',
  minRefreshIntervalMs = 60_000,
) {
  const runtime = { ...createFakeRuntime(), platform: () => platform, setTimeout: () => 1 };
  const endpoint = path === 'discovery' ? DISCOVERY : JWKS;
  const requests: Array<ReturnType<typeof Promise.withResolvers<typeof KEY_RESPONSE>>> = [];
  const failures: string[] = [];
  const keySet = new IssuerKeySet(
    issuer({
      keys: path === 'discovery' ? { discovery: true } : { jwksUri: JWKS },
      keySet: { ttlMs: 2000, minRefreshIntervalMs, maxStaleMs: 120_000 },
    }),
    runtime,
    getOnly((url) => {
      if (url !== endpoint) return Promise.resolve(KEY_RESPONSE);
      const pending = Promise.withResolvers<typeof KEY_RESPONSE>();
      requests.push(pending);
      return pending.promise;
    }),
    {
      weakKeys: () => {},
      failed: (_issuer, reason) => failures.push(reason),
      recovered: () => {},
    },
  );
  const finish = (index: number) =>
    requests[index].resolve(path === 'discovery' ? DOCUMENT_RESPONSE : KEY_RESPONSE);
  return { runtime, keySet, requests, failures, finish };
}

describe.each(['jwksUri', 'discovery'] as const)('issuer reads through %s', (path) => {
  const entries = path === 'discovery' ? (['keys', 'discovery'] as const) : (['keys'] as const);
  describe.each(entries)('%s', (entry) => {
    const expected = entry === 'keys' ? [KEY] : DOCUMENT;
    const read = (cache: IssuerKeySet) => cache[entry]();

    it.each(['cloudflare-workers', 'node'] as const)(
      'handles an unfinished cold read on %s',
      async (platform) => {
        const t = controlledIssuer(path, platform);
        const first = read(t.keySet);
        expect(t.requests).toHaveLength(1);
        const later = read(t.keySet);
        expect(t.requests).toHaveLength(platform === 'node' ? 1 : 2);
        if (platform === 'node') {
          t.finish(0);
          expect(await first).toEqual(expected);
        } else {
          t.finish(1);
        }
        expect(await later).toEqual(expected);
      },
    );

    it('serves a stale result during another request’s unfinished refresh', async () => {
      const t = controlledIssuer(path, 'cloudflare-workers');
      const warm = read(t.keySet);
      t.finish(0);
      expect(await warm).toEqual(expected);
      t.runtime.setHrtime(60_000);
      void read(t.keySet);
      expect(t.requests).toHaveLength(2);
      const result = await Promise.race([
        read(t.keySet),
        new Promise((resolve) => setImmediate(() => resolve('still waiting'))),
      ]);
      expect(result).toEqual(expected);
      expect(t.requests).toHaveLength(2);

      t.runtime.setHrtime(120_001);
      const afterExpiry = read(t.keySet);
      expect(t.requests).toHaveLength(3);
      t.finish(2);
      expect(await afterExpiry).toEqual(expected);
    });

    it('counts overlapping failures once and retries after one second', async () => {
      const t = controlledIssuer(path, 'cloudflare-workers');
      const reads = Array.from({ length: 10 }, () => read(t.keySet));
      expect(t.requests).toHaveLength(10);
      t.runtime.setHrtime(25);
      t.requests[0].resolve(FAILED_RESPONSE);
      expect(await reads[0]).toBeNull();
      t.runtime.setHrtime(300);
      for (const request of t.requests.slice(1)) request.resolve(FAILED_RESPONSE);
      expect(await Promise.all(reads)).toEqual(Array.from({ length: 10 }, () => null));
      expect(t.failures).toEqual(['http-status']);
      t.runtime.setHrtime(1024);
      expect(await read(t.keySet)).toBeNull();
      expect(t.requests).toHaveLength(10);
      t.runtime.setHrtime(1025);
      const retry = read(t.keySet);
      expect(t.requests).toHaveLength(11);
      t.finish(10);
      expect(await retry).toEqual(expected);
    });
  });

  it.each(['cloudflare-workers', 'node'] as const)(
    'hands a refresh to waitUntil only where it can be lost (%s)',
    async (platform) => {
      const t = controlledIssuer(path, platform);
      const kept: Promise<unknown>[] = [];
      Object.assign(t.runtime, { waitUntil: (work: Promise<unknown>) => void kept.push(work) });
      const read = () => (path === 'discovery' ? t.keySet.discovery() : t.keySet.keys());
      void read();
      expect(kept).toHaveLength(platform === 'node' ? 0 : 1);
      t.finish(0);
      await Promise.all(kept);
      expect(await read()).not.toBeNull();
      expect(t.requests).toHaveLength(1);
    },
  );

  it('hands waitUntil a promise that does not reject, and reads when it throws', async () => {
    const t = controlledIssuer(path, 'cloudflare-workers');
    const kept: Promise<unknown>[] = [];
    Object.assign(t.runtime, {
      waitUntil: (work: Promise<unknown>) => {
        kept.push(work);
        throw new Error('no request to extend');
      },
    });
    const read = path === 'discovery' ? t.keySet.discovery() : t.keySet.keys();
    t.requests[0].resolve(FAILED_RESPONSE);
    expect(await read).toBeNull();
    await expect(kept[0]).resolves.toBeUndefined();
  });

  it('reports nothing when a read fails beside one that answered', async () => {
    const t = controlledIssuer(path, 'cloudflare-workers');
    const read = () => (path === 'discovery' ? t.keySet.discovery() : t.keySet.keys());
    const answered = read();
    const failed = read();
    t.finish(0);
    const held = await answered;
    expect(held).not.toBeNull();
    t.requests[1].resolve(FAILED_RESPONSE);
    expect(await failed).toEqual(held);
    expect(t.failures).toEqual([]);
    expect(t.keySet.lastDiscoveryFailure()).toBeNull();
  });

  it('keeps the newer answer when an older read finishes last', async () => {
    const t = controlledIssuer(path, 'cloudflare-workers');
    const read = () => (path === 'discovery' ? t.keySet.discovery() : t.keySet.keys());
    const older = read();
    t.runtime.setHrtime(200);
    const newer = read();
    t.finish(1);
    const held = await newer;
    expect(held).toEqual(path === 'discovery' ? DOCUMENT : [KEY]);
    const stale = path === 'discovery' ? { ...DOCUMENT, jwks_uri: `${JWKS}/older` } : { keys: [] };
    t.runtime.setHrtime(400);
    t.requests[0].resolve({ status: 200, body: JSON.stringify(stale) });
    expect(await older).toEqual(held);
    expect(await read()).toEqual(held);
    expect(t.requests).toHaveLength(2);
  });

  it.each([
    ['cloudflare-workers', 2000],
    ['node', 2500],
  ] as const)('ages a slow answer on %s until %i ms', async (platform, until) => {
    const t = controlledIssuer(path, platform, 100);
    const read = () => (path === 'discovery' ? t.keySet.discovery() : t.keySet.keys());
    const first = read();
    t.runtime.setHrtime(500);
    t.finish(0);
    await first;
    t.runtime.setHrtime(until - 1);
    await read();
    expect(t.requests).toHaveLength(1);
    t.runtime.setHrtime(until);
    void read();
    expect(t.requests).toHaveLength(2);
  });

  it('keeps the successful refresh interval measured from the start on Node', async () => {
    const t = controlledIssuer(path, 'node');
    const warm = t.keySet.keys();
    t.runtime.setHrtime(200);
    t.finish(0);
    expect(await warm).toEqual([KEY]);
    t.runtime.setHrtime(60_000);
    const retry = t.keySet.keys(true);
    expect(t.requests).toHaveLength(2);
    t.finish(1);
    expect(await retry).toEqual([KEY]);
  });

  it('limits forced refreshes while usable keys are held', async () => {
    const t = controlledIssuer(path, 'cloudflare-workers');
    const warm = t.keySet.keys();
    t.runtime.setHrtime(200);
    t.finish(0);
    expect(await warm).toEqual([KEY]);
    t.runtime.setHrtime(60_199);
    expect(
      await Promise.race([
        t.keySet.keys(true),
        new Promise((resolve) => setImmediate(() => resolve('still waiting'))),
      ]),
    ).toEqual([KEY]);
    expect(t.requests).toHaveLength(1);
    t.runtime.setHrtime(60_200);
    void t.keySet.keys(true);
    expect(t.requests).toHaveLength(2);
    for (let i = 0; i < 10; i++) {
      expect(
        await Promise.race([
          t.keySet.keys(true),
          new Promise((resolve) => setImmediate(() => resolve('still waiting'))),
        ]),
      ).toEqual([KEY]);
    }
    expect(t.requests).toHaveLength(2);
    t.runtime.setHrtime(120_200);
    const retry = t.keySet.keys(true);
    expect(t.requests).toHaveLength(3);
    t.finish(2);
    expect(await retry).toEqual([KEY]);
  });
});

it('keeps the key-set cooldown unchanged when request-bound discovery refuses a read', async () => {
  const t = controlledIssuer('discovery', 'cloudflare-workers');
  const signIn = t.keySet.discovery();
  t.requests[0].resolve(FAILED_RESPONSE);
  expect(await signIn).toBeNull();

  t.runtime.setHrtime(999);
  expect(await t.keySet.keys()).toBeNull();
  expect(t.requests).toHaveLength(1);
  expect(t.keySet.lastDiscoveryFailure()).toBe('http-status');

  t.runtime.setHrtime(1000);
  const retry = t.keySet.keys();
  expect(t.requests).toHaveLength(2);
  t.finish(1);
  expect(await retry).toEqual([KEY]);
  expect(t.failures).toEqual(['http-status']);
});

it('records one request-bound discovery failure across key and sign-in reads', async () => {
  const t = controlledIssuer('discovery', 'cloudflare-workers');
  const keys = t.keySet.keys();
  const signIn = t.keySet.discovery();
  expect(t.requests).toHaveLength(2);

  t.requests[0].resolve(FAILED_RESPONSE);
  expect(await keys).toBeNull();
  t.requests[1].resolve(FAILED_RESPONSE);
  expect(await signIn).toBeNull();
  expect(t.keySet.lastDiscoveryFailure()).toBe('http-status');
  expect(t.failures).toEqual(['http-status']);
});

it('orders request-bound key sets by when their own read started, not the discovery read', async () => {
  const runtime = {
    ...createFakeRuntime(),
    platform: () => 'cloudflare-workers' as const,
    setTimeout: () => 1,
  };
  const discoveries: Array<ReturnType<typeof Promise.withResolvers<typeof KEY_RESPONSE>>> = [];
  const keyReads: Array<ReturnType<typeof Promise.withResolvers<typeof KEY_RESPONSE>>> = [];
  const keySet = new IssuerKeySet(
    issuer({ keys: { discovery: true } }),
    runtime,
    getOnly((url) => {
      const pending = Promise.withResolvers<typeof KEY_RESPONSE>();
      (url === DISCOVERY ? discoveries : keyReads).push(pending);
      return pending.promise;
    }),
    { weakKeys: () => {}, failed: () => {}, recovered: () => {} },
  );
  const first = keySet.keys();
  runtime.setHrtime(100);
  const second = keySet.keys();

  runtime.setHrtime(200);
  discoveries[1].resolve(DOCUMENT_RESPONSE);
  await vi.waitFor(() => expect(keyReads).toHaveLength(1));
  runtime.setHrtime(400);
  discoveries[0].resolve(DOCUMENT_RESPONSE);
  await vi.waitFor(() => expect(keyReads).toHaveLength(2));

  keyReads[0].resolve({ status: 200, body: JSON.stringify({ keys: [] }) });
  expect(await second).toEqual([]);
  keyReads[1].resolve(KEY_RESPONSE);
  expect(await first).toEqual([KEY]);
  expect(await keySet.keys()).toEqual([KEY]);
});

/** The key set served after the held document outlived a failed discovery read. */
const NEXT_KEY = { kty: 'RSA', kid: 'k2', n: `${'_'.repeat(341)}w`, e: 'AQAB' };
const NEXT_KEY_RESPONSE = { status: 200, body: JSON.stringify({ keys: [NEXT_KEY] }) };

/**
 * A discovery-backed cache whose discovery reads are held until resolved and
 * whose key-set reads answer at once, on either platform, with one combined
 * failure/recovery log in order.
 */
function heldDiscovery(platform: 'cloudflare-workers' | 'node', configuredJwksUri = false) {
  const runtime = {
    ...createFakeRuntime(),
    platform: () => platform,
    setTimeout: () => 1,
  };
  const discoveries: Array<ReturnType<typeof Promise.withResolvers<typeof KEY_RESPONSE>>> = [];
  let keyResponse: { status: number; body: string } = KEY_RESPONSE;
  let keyReads = 0;
  const log: string[] = [];
  const keySet = new IssuerKeySet(
    issuer({
      keys: configuredJwksUri ? { jwksUri: JWKS } : { discovery: true },
      keySet: { ttlMs: 2000, minRefreshIntervalMs: 60_000, maxStaleMs: 120_000 },
    }),
    runtime,
    getOnly((url) => {
      // The key-set endpoint answers at once; a discovery read is held. With a
      // configured `jwksUri` the issuer has no discovery URL, so its read is
      // held too.
      if (url === JWKS) {
        keyReads++;
        return Promise.resolve(keyResponse);
      }
      const pending = Promise.withResolvers<typeof KEY_RESPONSE>();
      discoveries.push(pending);
      return pending.promise;
    }),
    {
      weakKeys: () => {},
      failed: (_issuer, reason) => log.push(`failed:${reason}`),
      recovered: () => log.push('recovered'),
    },
  );
  return {
    runtime,
    keySet,
    discoveries,
    log,
    keyReads: () => keyReads,
    resolveDiscovery: (index: number, response: { status: number; body: string }) =>
      discoveries[index].resolve(response),
    serveKeys: (response: { status: number; body: string }) => {
      keyResponse = response;
    },
  };
}

/** Warms the cache: one discovery read, then one key-set read, both answered. */
async function warmHeld(
  t: ReturnType<typeof heldDiscovery>,
): Promise<readonly Record<string, unknown>[]> {
  const keys = t.keySet.keys();
  t.resolveDiscovery(0, DOCUMENT_RESPONSE);
  expect(await keys).toEqual([KEY]);
  expect(t.log).toEqual(['recovered']);
  return [KEY];
}

describe('a held discovery document beside a failing discovery read', () => {
  it.each(['cloudflare-workers', 'node'] as const)(
    'refreshes the key set from the held document when the discovery read fails (%s)',
    async (platform) => {
      const t = heldDiscovery(platform);
      await warmHeld(t);
      t.serveKeys(NEXT_KEY_RESPONSE);
      t.runtime.setHrtime(60_000);
      const refreshed = t.keySet.keys();
      t.resolveDiscovery(1, FAILED_RESPONSE);
      expect(await refreshed).toEqual([NEXT_KEY]);
      expect(t.discoveries).toHaveLength(2);
    },
  );

  it.each(['cloudflare-workers', 'node'] as const)(
    'refuses and reads no key set when the held document is past maxStaleMs (%s)',
    async (platform) => {
      const t = heldDiscovery(platform);
      await warmHeld(t);
      t.runtime.setHrtime(120_001);
      const refused = t.keySet.keys();
      t.resolveDiscovery(1, FAILED_RESPONSE);
      expect(await refused).toBeNull();
      expect(t.discoveries).toHaveLength(2);
      expect(t.log).toEqual(['recovered', 'failed:http-status']);
    },
  );

  it.each(['cloudflare-workers', 'node'] as const)(
    'logs one failed read, no recovery, until discovery works again (%s)',
    async (platform) => {
      const t = heldDiscovery(platform);
      await warmHeld(t);
      t.serveKeys(NEXT_KEY_RESPONSE);
      t.runtime.setHrtime(60_000);
      const refreshed = t.keySet.keys();
      t.resolveDiscovery(1, FAILED_RESPONSE);
      expect(await refreshed).toEqual([NEXT_KEY]);
      expect(t.log).toEqual(['recovered', 'failed:http-status']);
      // A call inside the discovery wait reports nothing: the failure stands.
      expect(await t.keySet.discovery()).toEqual(DOCUMENT);
      expect(t.log).toEqual(['recovered', 'failed:http-status']);
      // Discovery works again: the recovery is the next entry.
      t.runtime.setHrtime(120_000);
      const healed = t.keySet.discovery();
      t.resolveDiscovery(2, DOCUMENT_RESPONSE);
      expect(await healed).toEqual(DOCUMENT);
      expect(t.log).toEqual(['recovered', 'failed:http-status', 'recovered']);
    },
  );

  it.each(['cloudflare-workers', 'node'] as const)(
    'reports one unchanging reason while both reads keep failing (%s)',
    async (platform) => {
      const t = heldDiscovery(platform);
      await warmHeld(t);
      // Different reasons for the two reads, as a real outage can give.
      t.serveKeys({ status: 200, body: '[]' });
      for (const [index, at] of [60_000, 120_000].entries()) {
        t.runtime.setHrtime(at);
        const refreshed = t.keySet.keys();
        t.resolveDiscovery(index + 1, FAILED_RESPONSE);
        expect(await refreshed).toEqual([KEY]);
      }
      // One reason, repeated: the state-change reporter warns for the first only.
      expect(t.log).toEqual(['recovered', 'failed:http-status', 'failed:http-status']);
    },
  );

  it.each(['cloudflare-workers', 'node'] as const)(
    'warns once per outage beside sign-ins, then names the key set problem (%s)',
    async (platform) => {
      const t = heldDiscovery(platform);
      await warmHeld(t);
      t.serveKeys({ status: 200, body: '[]' });
      for (const [index, at] of [60_000, 120_000].entries()) {
        t.runtime.setHrtime(at);
        const signIn = t.keySet.discovery();
        t.resolveDiscovery(index + 1, FAILED_RESPONSE);
        await signIn;
        await t.keySet.keys();
      }
      expect(t.keyReads()).toBe(3);
      t.runtime.setHrtime(180_000);
      const healed = t.keySet.discovery();
      t.resolveDiscovery(3, DOCUMENT_RESPONSE);
      expect(await healed).toEqual(DOCUMENT);
      await t.keySet.keys();
      const warnings: string[] = [];
      const reporter = createStateChangeReporter({
        warn: (message) => warnings.push(message),
        debug: () => {},
      });
      for (const entry of t.log) {
        if (entry === 'recovered') reporter.recovered('idp');
        else reporter.failed('idp', entry, entry);
      }
      expect(warnings).toEqual(['failed:http-status', 'failed:invalid-json']);
    },
  );

  it('starts no key-set read after close() ended the discovery read', async () => {
    const t = heldDiscovery('node');
    await warmHeld(t);
    t.runtime.setHrtime(60_000);
    const parked = t.keySet.keys();
    const reads = t.keyReads();
    t.keySet.close();
    expect(await parked).toEqual([KEY]);
    expect(t.keyReads()).toBe(reads);
  });

  it.each(['cloudflare-workers', 'node'] as const)(
    'starts no key-set read when close() meets an answered discovery read (%s)',
    async (platform) => {
      const t = heldDiscovery(platform);
      const parked = t.keySet.keys();
      t.resolveDiscovery(0, DOCUMENT_RESPONSE);
      t.keySet.close();
      expect(await parked).toBeNull();
      expect(t.keyReads()).toBe(0);
    },
  );

  it('never reports recovered when two overlapping discovery reads fail (Workers)', async () => {
    const t = heldDiscovery('cloudflare-workers');
    const first = t.keySet.discovery();
    const second = t.keySet.discovery();
    t.resolveDiscovery(0, FAILED_RESPONSE);
    t.resolveDiscovery(1, FAILED_RESPONSE);
    expect(await first).toBeNull();
    expect(await second).toBeNull();
    expect(t.log).toEqual(['failed:http-status']);
  });

  it('logs last what the state is when one overlapping read fails and one answers (Workers)', async () => {
    const t = heldDiscovery('cloudflare-workers');
    const failed = t.keySet.discovery();
    const answered = t.keySet.discovery();
    t.resolveDiscovery(0, FAILED_RESPONSE);
    expect(await failed).toBeNull();
    t.resolveDiscovery(1, DOCUMENT_RESPONSE);
    expect(await answered).toEqual(DOCUMENT);
    expect(t.log).toEqual(['failed:http-status', 'recovered']);
  });

  it('still reports recovered for key reads when discovery fails beside a configured jwksUri', async () => {
    const t = heldDiscovery('node', true);
    expect(await t.keySet.keys()).toEqual([KEY]);
    t.runtime.setHrtime(60_000);
    const failed = t.keySet.discovery();
    t.resolveDiscovery(0, FAILED_RESPONSE);
    expect(await failed).toBeNull();
    expect(t.log).toEqual(['recovered', 'failed:http-status']);
    // The key set does not depend on discovery: its recovery stands.
    expect(await t.keySet.keys()).toEqual([KEY]);
    expect(t.log).toEqual(['recovered', 'failed:http-status', 'recovered']);
  });

  it.each(['cloudflare-workers', 'node'] as const)(
    'still refuses first contact when no document is held (%s)',
    async (platform) => {
      const t = heldDiscovery(platform);
      const first = t.keySet.keys();
      t.resolveDiscovery(0, FAILED_RESPONSE);
      expect(await first).toBeNull();
      expect(t.discoveries).toHaveLength(1);
      expect(t.log).toEqual(['failed:http-status']);
    },
  );
});

describe('keys while discovery fails and the key-set address still answers', () => {
  const MAX_STALE = 120_000;

  /** One sign-in and one token check every `step` ms, with discovery failing while `down` says so. */
  async function steadyUse(
    platform: 'cloudflare-workers' | 'node',
    until: number,
    step: number,
    down: (at: number) => boolean,
  ) {
    const runtime = { ...createFakeRuntime(), platform: () => platform, setTimeout: () => 1 };
    let at = 0;
    const keySet = new IssuerKeySet(
      issuer({
        keys: { discovery: true },
        keySet: { ttlMs: 2000, minRefreshIntervalMs: 60_000, maxStaleMs: MAX_STALE },
      }),
      runtime,
      getOnly((url) =>
        Promise.resolve(
          url === JWKS ? KEY_RESPONSE : down(at) ? FAILED_RESPONSE : DOCUMENT_RESPONSE,
        ),
      ),
      { weakKeys: () => {}, failed: () => {}, recovered: () => {} },
    );
    const refusedAt: number[] = [];
    let lastServed = -1;
    for (; at <= until; at += step) {
      runtime.setHrtime(at);
      await keySet.discovery();
      if ((await keySet.keys()) === null) refusedAt.push(at);
      else lastServed = at;
    }
    return { refusedAt, lastServed };
  }

  it.each(['cloudflare-workers', 'node'] as const)(
    'stops using the keys within twice maxStaleMs of the last good discovery read (%s)',
    async (platform) => {
      const { refusedAt, lastServed } = await steadyUse(
        platform,
        5 * MAX_STALE,
        500,
        (at) => at > 0,
      );
      // The document may still supply its address until maxStaleMs, and the keys
      // read with it last maxStaleMs more.
      expect(lastServed).toBeGreaterThan(MAX_STALE);
      expect(lastServed).toBeLessThanOrEqual(2 * MAX_STALE);
      expect(refusedAt.at(-1)).toBe(5 * MAX_STALE);
    },
  );

  it.each(['cloudflare-workers', 'node'] as const)(
    'refuses nobody during an outage shorter than maxStaleMs (%s)',
    async (platform) => {
      const { refusedAt } = await steadyUse(
        platform,
        5 * MAX_STALE,
        500,
        (at) => at > 0 && at < MAX_STALE / 2,
      );
      expect(refusedAt).toEqual([]);
    },
  );

  it.each(['cloudflare-workers', 'node'] as const)(
    'reads an expired document again without the full interval when nothing failed (%s)',
    async (platform) => {
      const runtime = { ...createFakeRuntime(), platform: () => platform, setTimeout: () => 1 };
      const keySet = new IssuerKeySet(
        issuer({
          keys: { discovery: true },
          keySet: { ttlMs: 10_000, minRefreshIntervalMs: 30_000, maxStaleMs: 30_000 },
        }),
        runtime,
        getOnly((url) => Promise.resolve(url === JWKS ? KEY_RESPONSE : DOCUMENT_RESPONSE)),
        { weakKeys: () => {}, failed: () => {}, recovered: () => {} },
      );
      expect(await keySet.keys()).toEqual([KEY]);
      runtime.setHrtime(60_000);
      expect(await keySet.discovery()).toEqual(DOCUMENT);
      for (const at of [95_000, 110_000, 120_000]) {
        runtime.setHrtime(at);
        expect(await keySet.discovery()).toEqual(DOCUMENT);
        expect(await keySet.keys()).toEqual([KEY]);
      }
    },
  );

  it.each(['cloudflare-workers', 'node'] as const)(
    'reads at most once a second when the document expires before its answer arrives (%s)',
    async (platform) => {
      const runtime = { ...createFakeRuntime(), platform: () => platform, setTimeout: () => 1 };
      let at = 0;
      let reads = 0;
      const keySet = new IssuerKeySet(
        {
          ...issuer({ keys: { discovery: true } }),
          // The options refuse this pair; the cache itself still limits the reads.
          timings: {
            ttlMs: 300,
            minRefreshIntervalMs: 60_000,
            fetchTimeoutMs: 5_000,
            maxStaleMs: 300,
          },
        },
        runtime,
        getOnly(() => {
          reads++;
          // The answer takes longer than `maxStaleMs`.
          at += 400;
          runtime.setHrtime(at);
          return Promise.resolve(DOCUMENT_RESPONSE);
        }),
        { weakKeys: () => {}, failed: () => {}, recovered: () => {} },
      );
      while (at < 60_000) {
        await keySet.discovery();
        at += 50;
        runtime.setHrtime(at);
      }
      expect(reads).toBeGreaterThan(10);
      expect(reads).toBeLessThanOrEqual(60);
    },
  );
});

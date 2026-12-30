import { describe, expect, it } from 'vitest';

import { HashiCorpVaultProvider } from '../../src/providers/vault.ts';
import { SecretProviderUnavailableError } from '../../src/errors.ts';
import type { IVaultHttp } from '../../src/interfaces/index.ts';

const TOKEN = 'test-token-1';
const base = { address: 'https://vault.example.com', token: TOKEN };

/** A recorded HTTP call. */
interface Call {
  url: string;
  init?: RequestInit;
}

function recordingHttp(
  handler: (url: string, init: RequestInit | undefined, callIndex: number) => Response,
  calls: Call[],
): IVaultHttp {
  return (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, ...(init ? { init } : {}) });
    return Promise.resolve(handler(url, init, calls.length - 1));
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function redirectResponse(status: number, location?: string): Response {
  return new Response(null, {
    status,
    ...(location === undefined ? {} : { headers: { Location: location } }),
  });
}

/** An opaque redirect response: status 0, no readable body or headers. */
function opaqueResponse(): Response {
  return { status: 0, ok: false, body: null, headers: new Headers() } as unknown as Response;
}

function headersOf(call: Call): Record<string, string> {
  return (call.init?.headers ?? {}) as Record<string, string>;
}

function captureThrow(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
}

/** Every message text in an error and its cause chain, at any depth. */
function causeTexts(value: unknown, seen: Set<object> = new Set()): string[] {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object' || seen.has(value)) return [];
  seen.add(value);
  const texts: string[] = [];
  const message = (value as { readonly message?: unknown }).message;
  if (typeof message === 'string') texts.push(message);
  const cause = (value as { readonly cause?: unknown }).cause;
  if (cause !== undefined) texts.push(...causeTexts(cause, seen));
  return texts;
}

function expectRedirectError(error: unknown, forbidden?: string): void {
  expect(error).toBeInstanceOf(SecretProviderUnavailableError);
  const cause = (error as Error).cause;
  expect(cause).toBeInstanceOf(Error);
  expect((cause as Error).message).toContain('redirect to another address');
  expect((cause as Error).message).toContain('address');
  expect((cause as Error).message).toContain('cluster address');
  expect((cause as Error).message).toContain('active node');
  if (forbidden !== undefined) {
    expect((error as Error).message).not.toContain(forbidden);
    expect((cause as Error).message).not.toContain(forbidden);
  }
}

/** A timer surface nothing fires until the test calls `fire()`. */
class ManualTimers {
  readonly armed: Array<{ fn: () => void; ms: number }> = [];
  readonly setTimer = (fn: () => void, ms: number): number => {
    this.armed.push({ fn, ms });
    return this.armed.length;
  };
  readonly clearTimer = (): void => {};
  fire(): void {
    const timer = this.armed.at(-1);
    if (timer === undefined) throw new Error('no timer armed');
    timer.fn();
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('Vault token text', () => {
  const refused: ReadonlyArray<string> = [
    'tok en',
    'tok\nen',
    'tok\t',
    ' tok',
    'tok ',
    'tok\u0001',
    'tok\u007f',
    'tök',
    'tok\u00a0',
  ];
  for (const token of refused) {
    it(`refuses a token with a non-visible character ${JSON.stringify(token)} at construction`, () => {
      const error = captureThrow(
        () => new HashiCorpVaultProvider({ address: base.address, token }),
      );
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toContain('token');
      expect((error as Error).message).toContain('visible ASCII characters without spaces');
      expect((error as Error).message).not.toContain(token);
    });
  }

  it('refuses a non-string token at construction without echoing it', () => {
    const error = captureThrow(
      () =>
        new HashiCorpVaultProvider({
          address: base.address,
          token: 123 as unknown as string,
        }),
    );
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toContain('token');
    expect((error as Error).message).toContain('visible ASCII characters without spaces');
    expect((error as Error).message).not.toContain('123');
  });

  for (const token of ['A', '!', '~', TOKEN, 'a!b~c']) {
    it(`accepts the visible ASCII token ${JSON.stringify(token)}`, async () => {
      const provider = new HashiCorpVaultProvider({ address: base.address, token });
      await expect(provider.connect()).resolves.toBeUndefined();
    });
  }

  it('keeps the empty token as a connect() refusal', async () => {
    const provider = new HashiCorpVaultProvider({ address: base.address, token: '' });
    await expect(provider.connect()).rejects.toThrow('requires options.token');
  });

  it('keeps a missing token as a connect() refusal', async () => {
    const provider = new HashiCorpVaultProvider({ address: base.address });
    await expect(provider.connect()).rejects.toThrow('requires options.token');
  });
});

describe('Vault transport failure text', () => {
  it('replaces a failure whose cause chain contains the token with a generic cause', async () => {
    const inner = new Error(`inner ${TOKEN}`);
    const failure = new Error(`fetch failed for ${TOKEN}`, { cause: inner });
    const provider = new HashiCorpVaultProvider({
      ...base,
      http: () => Promise.reject(failure),
    });
    await provider.connect();
    const error = await captureRejection(provider.get('database/password'));
    expect(error).toBeInstanceOf(SecretProviderUnavailableError);
    expect((error as Error).message).toBe(
      'HashiCorpVaultProvider is unreachable: Vault request failed',
    );
    expect((error as Error).cause).toBeInstanceOf(Error);
    expect(((error as Error).cause as Error).message).toBe('Vault request failed');
    for (const text of causeTexts(error)) {
      expect(text).not.toContain(TOKEN);
    }
  });

  it('replaces a string failure containing the token with a generic cause', async () => {
    const provider = new HashiCorpVaultProvider({
      ...base,
      http: (() => Promise.reject(`transport said ${TOKEN}`)) as unknown as IVaultHttp,
    });
    await provider.connect();
    const error = await captureRejection(provider.set('a', 'b'));
    expect(error).toBeInstanceOf(SecretProviderUnavailableError);
    expect((error as Error).cause).toBeInstanceOf(Error);
    expect(((error as Error).cause as Error).message).toBe('Vault request failed');
    expect((error as Error).message).not.toContain(TOKEN);
  });

  for (const [label, failure] of [
    ['an aggregate error', new AggregateError([new Error(`one ${TOKEN}`)], 'all failed')],
    ['another property', Object.assign(new Error('failed'), { header: { value: TOKEN } })],
    [
      'an error that cannot be read',
      Object.defineProperty(new Error('failed'), 'cause', {
        get: (): never => {
          throw new Error('unreadable');
        },
      }),
    ],
  ] as const) {
    it(`replaces ${label} with a generic cause`, async () => {
      const provider = new HashiCorpVaultProvider({
        ...base,
        http: () => Promise.reject(failure),
      });
      await provider.connect();
      const error = await captureRejection(provider.get('a'));
      expect(((error as Error).cause as Error).message).toBe('Vault request failed');
    });
  }

  it('keeps the original cause when a failure does not contain the token', async () => {
    const failure = new TypeError('fetch failed');
    const provider = new HashiCorpVaultProvider({
      ...base,
      http: () => Promise.reject(failure),
    });
    await provider.connect();
    const error = await captureRejection(provider.set('a', 'b'));
    expect(error).toBeInstanceOf(SecretProviderUnavailableError);
    expect((error as Error).cause).toBe(failure);
  });
});

describe('Vault request redirects', () => {
  it('sends every request, health probe included, with redirect manual', async () => {
    const calls: Call[] = [];
    const http = recordingHttp(
      (url, init) =>
        init?.method === 'POST' || url.endsWith('/v1/sys/health')
          ? jsonResponse({}, 200)
          : jsonResponse({ data: { data: { value: 'v' }, metadata: { version: 1 } } }),
      calls,
    );
    const provider = new HashiCorpVaultProvider({ ...base, http });
    await provider.connect();
    await provider.get('a');
    await provider.set('a', 'v');
    await expect(provider.isHealthy()).resolves.toBe(true);
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(call.init?.redirect).toBe('manual');
    }
  });

  for (const status of [301, 302, 303, 307, 308]) {
    it(`follows a same-origin ${status} once on a read, keeping method and headers`, async () => {
      const calls: Call[] = [];
      const provider = new HashiCorpVaultProvider({
        ...base,
        http: recordingHttp(
          (_url, _init, index) =>
            index === 0
              ? redirectResponse(status, '/v1/secret/data/other')
              : jsonResponse({ data: { data: { value: 'followed' } } }),
          calls,
        ),
      });
      await provider.connect();
      expect(await provider.get('a')).toBe('followed');
      expect(calls).toHaveLength(2);
      expect(calls[1].url).toBe('https://vault.example.com/v1/secret/data/other');
      for (const call of calls) {
        expect(call.init?.method).toBe('GET');
        expect(headersOf(call)['X-Vault-Token']).toBe(TOKEN);
        expect(call.init?.redirect).toBe('manual');
      }
    });
  }

  it('follows a same-origin 303 on a write with the same method, headers and body', async () => {
    const calls: Call[] = [];
    let posts = 0;
    const provider = new HashiCorpVaultProvider({
      ...base,
      http: recordingHttp((_url, init) => {
        if (init?.method !== 'POST') {
          return jsonResponse({ data: { data: { value: 'old' }, metadata: { version: 1 } } });
        }
        posts += 1;
        return posts === 1
          ? redirectResponse(303, 'https://vault.example.com/v1/secret/data/a')
          : jsonResponse({}, 200);
      }, calls),
    });
    await provider.connect();
    await provider.set('a', 'v');
    expect(calls).toHaveLength(3);
    expect(calls[2].init?.method).toBe('POST');
    expect(calls[2].init?.body).toBe(calls[1].init?.body);
    expect(headersOf(calls[2])).toEqual(headersOf(calls[1]));
  });

  it('follows a relative same-origin redirect against the request URL', async () => {
    const calls: Call[] = [];
    const provider = new HashiCorpVaultProvider({
      ...base,
      http: recordingHttp(
        (_url, _init, index) =>
          index === 0
            ? redirectResponse(302, 'other')
            : jsonResponse({ data: { data: { value: 'relative' } } }),
        calls,
      ),
    });
    await provider.connect();
    expect(await provider.get('a')).toBe('relative');
    expect(calls[1].url).toBe('https://vault.example.com/v1/secret/data/other');
  });

  it('keeps a followed redirect inside the same request bound', async () => {
    const timers = new ManualTimers();
    let calls = 0;
    const provider = new HashiCorpVaultProvider({
      ...base,
      timing: timers,
      http: () => {
        calls += 1;
        return calls === 1
          ? Promise.resolve(redirectResponse(302, '/v1/secret/data/other'))
          : new Promise<Response>(() => {});
      },
    });
    await provider.connect();
    const pending = provider.get('a');
    await flush();
    expect(timers.armed).toHaveLength(1);
    expect(timers.armed[0]?.ms).toBe(5000);
    timers.fire();
    const error = await captureRejection(pending);
    expect(error).toBeInstanceOf(SecretProviderUnavailableError);
  });

  it('refuses a second redirect as an outage', async () => {
    const calls: Call[] = [];
    const provider = new HashiCorpVaultProvider({
      ...base,
      http: recordingHttp(() => redirectResponse(302, '/v1/secret/data/other'), calls),
    });
    await provider.connect();
    const error = await captureRejection(provider.get('a'));
    expectRedirectError(error);
    expect(calls).toHaveLength(2);
  });

  const crossOrigin: ReadonlyArray<readonly [string, number, string | undefined]> = [
    ['another scheme', 302, 'http://vault.example.com/v1/secret/data/x'],
    ['another host', 302, 'https://other.example/v1/secret/data/x'],
    ['another port', 302, 'https://vault.example.com:8443/v1/secret/data/x'],
    ['no Location', 302, undefined],
    ['invalid Location', 302, 'http://[::1'],
  ];
  for (const [label, status, location] of crossOrigin) {
    it(`refuses a redirect to ${label} without following it`, async () => {
      const calls: Call[] = [];
      const provider = new HashiCorpVaultProvider({
        ...base,
        http: recordingHttp(() => redirectResponse(status, location), calls),
      });
      await provider.connect();
      const error = await captureRejection(provider.get('x'));
      expectRedirectError(error, location);
      expect(calls).toHaveLength(1);
    });
  }

  it('refuses an opaque redirect response with status 0', async () => {
    const calls: Call[] = [];
    const provider = new HashiCorpVaultProvider({
      ...base,
      http: recordingHttp(() => opaqueResponse(), calls),
    });
    await provider.connect();
    const error = await captureRejection(provider.get('x'));
    expectRedirectError(error);
    expect(calls).toHaveLength(1);
  });

  it('never sends the token to another origin', async () => {
    const calls: Call[] = [];
    const provider = new HashiCorpVaultProvider({
      ...base,
      http: recordingHttp(
        () => redirectResponse(302, 'https://other.example/v1/secret/data/x'),
        calls,
      ),
    });
    await provider.connect();
    await expect(provider.get('x')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://vault.example.com/v1/secret/data/x');
    expect(calls.every((call) => !call.url.startsWith('https://other.example'))).toBe(true);
  });

  const healthRedirects: ReadonlyArray<readonly [string, number, string | undefined]> = [
    ['no Location', 301, undefined],
    ['another host', 302, 'https://other.example/v1/sys/health'],
    ['same origin', 307, '/v1/sys/health'],
    ['another scheme', 308, 'http://vault.example.com/v1/sys/health'],
  ];
  for (const [label, status, location] of healthRedirects) {
    it(`counts a health redirect to ${label} as an answer without following it`, async () => {
      const calls: Call[] = [];
      const provider = new HashiCorpVaultProvider({
        ...base,
        http: recordingHttp(() => redirectResponse(status, location), calls),
      });
      await provider.connect();
      await expect(provider.isHealthy()).resolves.toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0].init?.redirect).toBe('manual');
    });
  }

  it('counts an opaque health response with status 0 as an answer', async () => {
    const calls: Call[] = [];
    const provider = new HashiCorpVaultProvider({
      ...base,
      http: recordingHttp(() => opaqueResponse(), calls),
    });
    await provider.connect();
    await expect(provider.isHealthy()).resolves.toBe(true);
    expect(calls).toHaveLength(1);
  });
});

describe('Vault behaviour that stays as it is', () => {
  it('refuses unsafe secret paths before any request is sent', async () => {
    const calls: Call[] = [];
    const provider = new HashiCorpVaultProvider({
      ...base,
      http: recordingHttp(() => jsonResponse({}), calls),
    });
    await provider.connect();
    await expect(provider.get('a/../b')).rejects.toThrow('path segment');
    await expect(provider.set('../sys', 'v')).rejects.toThrow('path segment');
    expect(calls).toHaveLength(0);
  });

  it('refuses a read body over 1 MiB as a plain error', async () => {
    const provider = new HashiCorpVaultProvider({
      ...base,
      http: () => Promise.resolve(new Response('x'.repeat(1_048_577), { status: 200 })),
    });
    await provider.connect();
    const error = await captureRejection(provider.get('big'));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SecretProviderUnavailableError);
    expect((error as Error).message).toBe('Vault read for big exceeded 1048576 bytes');
  });

  it('keeps 404 as absent, 5xx as an outage and 4xx as a plain error on reads', async () => {
    const absent = new HashiCorpVaultProvider({
      ...base,
      http: () => Promise.resolve(new Response(null, { status: 404 })),
    });
    await absent.connect();
    expect(await absent.get('x')).toBeNull();

    const outage = new HashiCorpVaultProvider({
      ...base,
      http: () => Promise.resolve(new Response(null, { status: 500 })),
    });
    await outage.connect();
    await expect(outage.get('x')).rejects.toBeInstanceOf(SecretProviderUnavailableError);

    const plain = new HashiCorpVaultProvider({
      ...base,
      http: () => Promise.resolve(new Response(null, { status: 403 })),
    });
    await plain.connect();
    const error = await captureRejection(plain.get('x'));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SecretProviderUnavailableError);
  });

  for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    it(`refuses requestTimeoutMs ${value} at construction`, () => {
      expect(() => new HashiCorpVaultProvider({ ...base, requestTimeoutMs: value })).toThrow(
        RangeError,
      );
    });
  }

  it('arms no timer when requestTimeoutMs is 0', async () => {
    const timers = new ManualTimers();
    const provider = new HashiCorpVaultProvider({
      ...base,
      requestTimeoutMs: 0,
      timing: timers,
      http: () => Promise.resolve(new Response(null, { status: 404 })),
    });
    await provider.connect();
    expect(await provider.get('x')).toBeNull();
    expect(timers.armed).toHaveLength(0);
  });

  it('sends no token in the health probe', async () => {
    const calls: Call[] = [];
    const provider = new HashiCorpVaultProvider({
      ...base,
      http: recordingHttp(() => jsonResponse({ initialized: true }), calls),
    });
    await provider.connect();
    await expect(provider.isHealthy()).resolves.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://vault.example.com/v1/sys/health');
    expect(headersOf(calls[0])['X-Vault-Token']).toBeUndefined();
  });
});

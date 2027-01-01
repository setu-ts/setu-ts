import { describe, expect, it } from 'vitest';

import { CAPABILITIES } from '@setu-ts/common';
import type { ISecretManager } from '@setu-ts/common';
import { HashiCorpVaultProvider } from '../../src/providers/vault.ts';
import { SecretsPlugin } from '../../src/plugin/secrets-plugin.ts';
import { SecretProviderUnavailableError } from '../../src/errors.ts';
import type { IVaultHttp } from '../../src/interfaces/index.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

/** A promise the test settles by hand. */
class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (error: unknown) => void;

  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }
}

interface Call {
  url: string;
  init?: RequestInit;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function valueResponse(value: string): Response {
  return jsonResponse({ data: { data: { value } } });
}

function headersOf(call: Call): Record<string, string> {
  return (call.init?.headers ?? {}) as Record<string, string>;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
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

/** Answers a token function from a fixed list, counting calls. */
function sequenceToken(answers: readonly unknown[]): {
  readonly calls: () => number;
  readonly fn: () => Promise<string>;
} {
  let count = 0;
  return {
    calls: () => count,
    fn: (): Promise<string> => {
      const answer = answers[count];
      count += 1;
      return Promise.resolve(answer as string);
    },
  };
}

/** An http whose responses the test settles by hand, in call order. */
function deferredHttp(): {
  readonly calls: Call[];
  readonly pending: Array<Deferred<Response>>;
  readonly http: IVaultHttp;
} {
  const calls: Call[] = [];
  const pending: Array<Deferred<Response>> = [];
  const http: IVaultHttp = (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, ...(init ? { init } : {}) });
    const deferred = new Deferred<Response>();
    pending.push(deferred);
    return deferred.promise;
  };
  return { calls, pending, http };
}

describe('Vault token as a function: connect', () => {
  it('is not called at construction and is called once by connect', async () => {
    const token = sequenceToken(['test-token-1']);
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: token.fn,
      http: () => Promise.resolve(valueResponse('v')),
    });
    expect(token.calls()).toBe(0);
    await provider.connect();
    expect(token.calls()).toBe(1);
    expect(provider.isReady()).toBe(true);
  });

  it('accepts a function that answers synchronously', async () => {
    let calls = 0;
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: () => {
        calls += 1;
        return 'test-token-1';
      },
      http: () => Promise.resolve(valueResponse('v')),
    });
    await provider.connect();
    expect(calls).toBe(1);
    expect(await provider.get('a')).toBe('v');
  });

  it('rejects connect when the function throws, naming only its class', async () => {
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: (): string => {
        throw new RangeError('sensitive-detail');
      },
      http: () => Promise.resolve(valueResponse('v')),
    });
    const error = await captureRejection(provider.connect());
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('token function failed');
    expect((error as Error).message).toContain('RangeError');
    expect((error as Error).message).not.toContain('sensitive-detail');
    expect(provider.isReady()).toBe(false);
  });

  it('rejects connect when the function rejects, naming only its class', async () => {
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: () => Promise.reject(new TypeError('sensitive-detail')),
      http: () => Promise.resolve(valueResponse('v')),
    });
    const error = await captureRejection(provider.connect());
    expect((error as Error).message).toContain('token function failed');
    expect((error as Error).message).toContain('TypeError');
    expect((error as Error).message).not.toContain('sensitive-detail');
  });

  it.each([
    ['empty', ''],
    ['with a space', 'tok en'],
    ['with a newline', 'tok\n'],
    ['non-string', 123],
    ['null', null],
  ] as const)('rejects connect on a %s answer without quoting it', async (_label, answer) => {
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: () => Promise.resolve(answer as string),
      http: () => Promise.resolve(valueResponse('v')),
    });
    const error = await captureRejection(provider.connect());
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('token function failed');
    if (typeof answer === 'string' && answer !== '') {
      expect((error as Error).message).not.toContain(answer);
    }
    if (typeof answer === 'number') {
      expect((error as Error).message).not.toContain('123');
    }
  });
});

describe('Vault token as a function: bound', () => {
  it('bounds the connect call by requestTimeoutMs', async () => {
    const timers = new ManualTimers();
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: () => new Promise<string>(() => {}),
      requestTimeoutMs: 250,
      timing: timers,
      http: () => Promise.resolve(valueResponse('v')),
    });
    const pending = provider.connect();
    await flush();
    expect(timers.armed).toHaveLength(1);
    expect(timers.armed[0]?.ms).toBe(250);
    timers.fire();
    const error = await captureRejection(pending);
    expect((error as Error).message).toContain('token function failed');
    expect((error as Error).message).toContain('250');
  });

  it('arms no timer when requestTimeoutMs is 0', async () => {
    const timers = new ManualTimers();
    const token = new Deferred<string>();
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: () => token.promise,
      requestTimeoutMs: 0,
      timing: timers,
      http: () => Promise.resolve(valueResponse('v')),
    });
    const pending = provider.connect();
    await flush();
    expect(timers.armed).toHaveLength(0);
    token.resolve('test-token-1');
    await pending;
    expect(provider.isReady()).toBe(true);
  });

  it('bounds a refresh call by requestTimeoutMs and rejects the read as a plain error', async () => {
    const timers = new ManualTimers();
    let calls = 0;
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: () => {
        calls += 1;
        return calls === 1 ? Promise.resolve('test-token-1') : new Promise<string>(() => {});
      },
      requestTimeoutMs: 250,
      timing: timers,
      http: () => Promise.resolve(new Response(null, { status: 403 })),
    });
    await provider.connect();
    const pending = provider.get('a');
    await flush();
    expect(timers.armed.at(-1)?.ms).toBe(250);
    timers.fire();
    const error = await captureRejection(pending);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SecretProviderUnavailableError);
    expect((error as Error).message).toContain('token function failed');
  });
});

describe('Vault token as a function: reads and writes', () => {
  it('uses the last token for reads and writes without asking again', async () => {
    const calls: Call[] = [];
    const token = sequenceToken(['test-token-1']);
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: token.fn,
      http: (url, init) => {
        calls.push({ url, ...(init ? { init } : {}) });
        return Promise.resolve(
          init?.method === 'POST'
            ? jsonResponse({}, 200)
            : jsonResponse({ data: { data: { value: 'v' }, metadata: { version: 1 } } }),
        );
      },
    });
    await provider.connect();
    expect(await provider.get('a')).toBe('v');
    await provider.set('a', 'next');
    expect(token.calls()).toBe(1);
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(headersOf(call)['X-Vault-Token']).toBe('test-token-1');
    }
    expect(calls[2]?.init?.method).toBe('POST');
  });

  it('asks once after a 403 and retries the read once with the new token', async () => {
    const calls: Call[] = [];
    const token = sequenceToken(['test-token-1', 'test-token-2']);
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: token.fn,
      http: (url, init) => {
        calls.push({ url, ...(init ? { init } : {}) });
        const sent = headersOf(calls[calls.length - 1] ?? { url: '' })['X-Vault-Token'];
        return Promise.resolve(
          sent === 'test-token-1' ? new Response(null, { status: 403 }) : valueResponse('fresh'),
        );
      },
    });
    await provider.connect();
    expect(await provider.get('a')).toBe('fresh');
    expect(token.calls()).toBe(2);
    expect(calls).toHaveLength(2);
    expect(headersOf(calls[1] ?? { url: '' })['X-Vault-Token']).toBe('test-token-2');
  });

  it('asks once after a 403 and retries the write once with the new token', async () => {
    const calls: Call[] = [];
    const token = sequenceToken(['test-token-1', 'test-token-2']);
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: token.fn,
      http: (url, init) => {
        calls.push({ url, ...(init ? { init } : {}) });
        if (init?.method !== 'POST') {
          return Promise.resolve(
            jsonResponse({ data: { data: { value: 'old' }, metadata: { version: 1 } } }),
          );
        }
        const sent = headersOf(calls[calls.length - 1] ?? { url: '' })['X-Vault-Token'];
        return Promise.resolve(
          sent === 'test-token-1' ? new Response(null, { status: 403 }) : jsonResponse({}, 200),
        );
      },
    });
    await provider.connect();
    await provider.set('a', 'v');
    expect(token.calls()).toBe(2);
    expect(calls).toHaveLength(3);
    expect(calls[2]?.init?.method).toBe('POST');
    expect(calls[2]?.init?.body).toBe(calls[1]?.init?.body);
    expect(headersOf(calls[2] ?? { url: '' })['X-Vault-Token']).toBe('test-token-2');
  });

  it('returns the normal error when the retry is a second 403', async () => {
    const token = sequenceToken(['test-token-1', 'test-token-2']);
    let calls = 0;
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: token.fn,
      http: () => {
        calls += 1;
        return Promise.resolve(new Response(null, { status: 403 }));
      },
    });
    await provider.connect();
    const error = await captureRejection(provider.get('a'));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SecretProviderUnavailableError);
    expect((error as Error).message).toContain('HTTP 403');
    expect(token.calls()).toBe(2);
    expect(calls).toBe(2);
  });

  it('never retries a string token', async () => {
    let calls = 0;
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: 'test-token-1',
      http: () => {
        calls += 1;
        return Promise.resolve(new Response(null, { status: 403 }));
      },
    });
    await provider.connect();
    await expect(provider.get('a')).rejects.toThrow('HTTP 403');
    expect(calls).toBe(1);
  });

  it('does not ask again for 404 or 5xx', async () => {
    const absent = sequenceToken(['test-token-1']);
    const missing = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: absent.fn,
      http: () => Promise.resolve(new Response(null, { status: 404 })),
    });
    await missing.connect();
    expect(await missing.get('a')).toBeNull();
    expect(absent.calls()).toBe(1);

    const outage = sequenceToken(['test-token-1']);
    const failing = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: outage.fn,
      http: () => Promise.resolve(new Response(null, { status: 500 })),
    });
    await failing.connect();
    await expect(failing.get('a')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
    expect(outage.calls()).toBe(1);
  });
});

describe('Vault token as a function: concurrent 403s', () => {
  it('shares one running call when both 403s arrive before it answers', async () => {
    const { calls, pending, http } = deferredHttp();
    const tokenDeferreds: Array<Deferred<string>> = [];
    let tokenCalls = 0;
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: () => {
        tokenCalls += 1;
        if (tokenCalls === 1) return Promise.resolve('test-token-1');
        const deferred = new Deferred<string>();
        tokenDeferreds.push(deferred);
        return deferred.promise;
      },
      http,
    });
    await provider.connect();
    const first = provider.get('a');
    const second = provider.get('b');
    await flush();
    expect(calls).toHaveLength(2);
    pending[0]?.resolve(new Response(null, { status: 403 }));
    pending[1]?.resolve(new Response(null, { status: 403 }));
    await flush();
    expect(tokenCalls).toBe(2);
    tokenDeferreds[0]?.resolve('test-token-2');
    await flush();
    expect(calls).toHaveLength(4);
    pending[2]?.resolve(valueResponse('one'));
    pending[3]?.resolve(valueResponse('two'));
    await expect(first).resolves.toBe('one');
    await expect(second).resolves.toBe('two');
    expect(tokenCalls).toBe(2);
    expect(headersOf(calls[2] ?? { url: '' })['X-Vault-Token']).toBe('test-token-2');
    expect(headersOf(calls[3] ?? { url: '' })['X-Vault-Token']).toBe('test-token-2');
  });

  it('does not share when requestBound is true', async () => {
    const { calls, pending, http } = deferredHttp();
    const tokenDeferreds: Array<Deferred<string>> = [];
    let tokenCalls = 0;
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: () => {
        tokenCalls += 1;
        if (tokenCalls === 1) return Promise.resolve('test-token-1');
        const deferred = new Deferred<string>();
        tokenDeferreds.push(deferred);
        return deferred.promise;
      },
      requestBound: true,
      http,
    });
    await provider.connect();
    const first = provider.get('a');
    const second = provider.get('b');
    await flush();
    pending[0]?.resolve(new Response(null, { status: 403 }));
    pending[1]?.resolve(new Response(null, { status: 403 }));
    await flush();
    expect(tokenCalls).toBe(3);
    tokenDeferreds[0]?.resolve('test-token-2');
    tokenDeferreds[1]?.resolve('test-token-2');
    await flush();
    expect(calls).toHaveLength(4);
    pending[2]?.resolve(valueResponse('one'));
    pending[3]?.resolve(valueResponse('two'));
    await expect(first).resolves.toBe('one');
    await expect(second).resolves.toBe('two');
    expect(tokenCalls).toBe(3);
  });

  it('retries with the current token when a second 403 arrives after the function answered', async () => {
    const { calls, pending, http } = deferredHttp();
    const refresh = new Deferred<string>();
    let tokenCalls = 0;
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: () => {
        tokenCalls += 1;
        return tokenCalls === 1 ? Promise.resolve('test-token-1') : refresh.promise;
      },
      http,
    });
    await provider.connect();
    const first = provider.get('a');
    await flush();
    pending[0]?.resolve(new Response(null, { status: 403 }));
    await flush();
    expect(tokenCalls).toBe(2);
    const second = provider.get('b');
    await flush();
    expect(calls).toHaveLength(2);
    expect(headersOf(calls[1] ?? { url: '' })['X-Vault-Token']).toBe('test-token-1');
    refresh.resolve('test-token-2');
    await flush();
    expect(calls).toHaveLength(3);
    pending[2]?.resolve(valueResponse('one'));
    await expect(first).resolves.toBe('one');
    pending[1]?.resolve(new Response(null, { status: 403 }));
    await flush();
    expect(tokenCalls).toBe(2);
    expect(calls).toHaveLength(4);
    expect(headersOf(calls[3] ?? { url: '' })['X-Vault-Token']).toBe('test-token-2');
    pending[3]?.resolve(valueResponse('two'));
    await expect(second).resolves.toBe('two');
  });

  it('starts no wait when the refused retry carried an older token', async () => {
    const { calls, pending, http } = deferredHttp();
    const token = sequenceToken(['test-token-1', 'test-token-2', 'test-token-3', 'test-token-4']);
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: token.fn,
      http,
    });
    const answer = async (index: number, response: Response): Promise<void> => {
      pending[index]?.resolve(response);
      await flush();
    };
    const forbidden = (): Response => new Response(null, { status: 403 });
    await provider.connect();
    const slow = captureRejection(provider.get('a'));
    await flush();
    await answer(0, forbidden()); // retried as call 1, with token 2
    const second = provider.get('b');
    await flush();
    await answer(2, forbidden()); // token 2 is refused: retried as call 3, with token 3
    await answer(3, valueResponse('two'));
    await expect(second).resolves.toBe('two');
    await answer(1, forbidden());
    await slow;

    const third = provider.get('c');
    await flush();
    await answer(4, forbidden());
    expect(token.calls()).toBe(4);
    await answer(5, valueResponse('three'));
    await expect(third).resolves.toBe('three');
    expect(headersOf(calls[5] ?? { url: '' })['X-Vault-Token']).toBe('test-token-4');
  });

  it('rejects both waiting reads as plain errors when the shared call rejects', async () => {
    const { pending, http } = deferredHttp();
    const refresh = new Deferred<string>();
    let tokenCalls = 0;
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: () => {
        tokenCalls += 1;
        return tokenCalls === 1 ? Promise.resolve('test-token-1') : refresh.promise;
      },
      http,
    });
    await provider.connect();
    const first = provider.get('a');
    const second = provider.get('b');
    await flush();
    pending[0]?.resolve(new Response(null, { status: 403 }));
    pending[1]?.resolve(new Response(null, { status: 403 }));
    await flush();
    expect(tokenCalls).toBe(2);
    refresh.reject(new RangeError('sensitive-detail'));
    const firstError = await captureRejection(first);
    const secondError = await captureRejection(second);
    for (const error of [firstError, secondError]) {
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(SecretProviderUnavailableError);
      expect((error as Error).message).toContain('token function failed');
      expect((error as Error).message).toContain('RangeError');
      expect((error as Error).message).not.toContain('sensitive-detail');
    }
  });
});

describe('Vault token as a function: refused fresh token', () => {
  it('waits 10 seconds before asking again after a fresh token is refused', async () => {
    let now = 1000;
    const token = sequenceToken(['test-token-1', 'test-token-2', 'test-token-3']);
    let calls = 0;
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: token.fn,
      clock: () => now,
      http: (_url, init) => {
        calls += 1;
        const sent = (init?.headers as Record<string, string>)['X-Vault-Token'];
        return Promise.resolve(
          sent === 'test-token-3' ? valueResponse('fresh') : new Response(null, { status: 403 }),
        );
      },
    });
    await provider.connect();
    await expect(provider.get('a')).rejects.toThrow('HTTP 403');
    expect(token.calls()).toBe(2);
    expect(calls).toBe(2);

    now = 1000 + 9999;
    await expect(provider.get('a')).rejects.toThrow('HTTP 403');
    expect(token.calls()).toBe(2);
    expect(calls).toBe(3);

    now = 1000 + 10000;
    expect(await provider.get('a')).toBe('fresh');
    expect(token.calls()).toBe(3);
  });

  it('still retries a read of an older token with the current one during the wait', async () => {
    const { calls, pending, http } = deferredHttp();
    const token = sequenceToken(['test-token-1', 'test-token-2']);
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: token.fn,
      clock: () => 0,
      http,
    });
    await provider.connect();
    const denied = provider.get('denied');
    const older = provider.get('allowed');
    await flush();
    pending[0]?.resolve(new Response(null, { status: 403 }));
    await flush();
    pending[2]?.resolve(new Response(null, { status: 403 }));
    await expect(denied).rejects.toThrow('HTTP 403');
    pending[1]?.resolve(new Response(null, { status: 403 }));
    await flush();
    expect(headersOf(calls[3] ?? { url: '' })['X-Vault-Token']).toBe('test-token-2');
    pending[3]?.resolve(valueResponse('v'));
    await expect(older).resolves.toBe('v');
    expect(token.calls()).toBe(2);
  });

  it('rejects the read as a plain error when a refresh returns a bad answer', async () => {
    const token = sequenceToken(['test-token-1', '']);
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: token.fn,
      http: () => Promise.resolve(new Response(null, { status: 403 })),
    });
    await provider.connect();
    const error = await captureRejection(provider.get('a'));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SecretProviderUnavailableError);
    expect((error as Error).message).toContain('token function failed');
    expect(token.calls()).toBe(2);
  });
});

describe('Vault token as a function: disconnect', () => {
  it('stores nothing when disconnect happens while a refresh runs', async () => {
    const { calls, pending, http } = deferredHttp();
    const refresh = new Deferred<string>();
    let tokenCalls = 0;
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: () => {
        tokenCalls += 1;
        return tokenCalls === 1 ? Promise.resolve('test-token-1') : refresh.promise;
      },
      http,
    });
    await provider.connect();
    const read = provider.get('a');
    await flush();
    pending[0]?.resolve(new Response(null, { status: 403 }));
    await flush();
    expect(tokenCalls).toBe(2);
    await provider.disconnect();
    refresh.resolve('test-token-2');
    const error = await captureRejection(read);
    expect((error as Error).message).toContain('HTTP 403');
    expect(provider.isReady()).toBe(false);
    const next = provider.get('a');
    await flush();
    expect(calls).toHaveLength(2);
    expect(headersOf(calls[1] ?? { url: '' })['X-Vault-Token']).toBe('test-token-1');
    pending[1]?.resolve(valueResponse('still-old'));
    await expect(next).resolves.toBe('still-old');
  });

  it('asks for no new token when the refusal arrives after disconnect', async () => {
    const { calls, pending, http } = deferredHttp();
    let tokenCalls = 0;
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: () => Promise.resolve(`test-token-${++tokenCalls}`),
      http,
    });
    await provider.connect();
    const read = provider.get('a');
    await flush();
    await provider.disconnect();
    pending[0]?.resolve(new Response(null, { status: 403 }));
    const error = await captureRejection(read);
    expect((error as Error).message).toContain('HTTP 403');
    expect(tokenCalls).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it('retries with the token of a reconnect when an earlier refusal arrives after it', async () => {
    const { calls, pending, http } = deferredHttp();
    let tokenCalls = 0;
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: () => Promise.resolve(`test-token-${++tokenCalls}`),
      http,
    });
    await provider.connect();
    const read = provider.get('a');
    await flush();
    await provider.disconnect();
    await provider.connect();
    pending[0]?.resolve(new Response(null, { status: 403 }));
    await flush();
    pending[1]?.resolve(valueResponse('value'));
    await expect(read).resolves.toBe('value');
    expect(headersOf(calls[1] ?? { url: '' })['X-Vault-Token']).toBe('test-token-2');
    expect(tokenCalls).toBe(2);
  });

  it('starts no wait after a reconnect when an earlier retry is refused', async () => {
    const { pending, http } = deferredHttp();
    let tokenCalls = 0;
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: () => Promise.resolve(`test-token-${++tokenCalls}`),
      http,
      clock: () => 0,
    });
    const refuse = async (index: number): Promise<void> => {
      pending[index]?.resolve(new Response(null, { status: 403 }));
      await flush();
    };
    await provider.connect();
    const earlier = captureRejection(provider.get('a'));
    await flush();
    await refuse(0);
    await provider.disconnect();
    await provider.connect();
    await refuse(1);
    await earlier;
    expect(tokenCalls).toBe(3);

    const read = provider.get('a');
    await flush();
    await refuse(2);
    expect(tokenCalls).toBe(4);
    pending[3]?.resolve(valueResponse('value'));
    await expect(read).resolves.toBe('value');
  });

  it('does not become ready when disconnect happens while connect runs', async () => {
    const token = new Deferred<string>();
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: () => token.promise,
      http: () => Promise.resolve(valueResponse('v')),
    });
    const connecting = provider.connect();
    await flush();
    await provider.disconnect();
    token.resolve('test-token-1');
    await connecting;
    expect(provider.isReady()).toBe(false);
  });
});

describe('Vault token as a function: behaviour that stays as it is', () => {
  it('refuses unsafe paths before any request, with a function token', async () => {
    const token = sequenceToken(['test-token-1']);
    let calls = 0;
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: token.fn,
      http: () => {
        calls += 1;
        return Promise.resolve(valueResponse('v'));
      },
    });
    await provider.connect();
    await expect(provider.get('a/../b')).rejects.toThrow('path segment');
    await expect(provider.set('../sys', 'v')).rejects.toThrow('path segment');
    expect(calls).toBe(0);
    expect(token.calls()).toBe(1);
  });

  it('refuses a read body over 1 MiB as a plain error, with a function token', async () => {
    const token = sequenceToken(['test-token-1']);
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: token.fn,
      http: () => Promise.resolve(new Response('x'.repeat(1_048_577), { status: 200 })),
    });
    await provider.connect();
    const error = await captureRejection(provider.get('big'));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SecretProviderUnavailableError);
    expect((error as Error).message).toBe('Vault read for big exceeded 1048576 bytes');
    expect(token.calls()).toBe(1);
  });

  it('refuses an out-of-range requestTimeoutMs at construction with a function token', () => {
    for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        () =>
          new HashiCorpVaultProvider({
            address: 'https://vault.example.com',
            token: () => 'test-token-1',
            requestTimeoutMs: value,
          }),
      ).toThrow(RangeError);
    }
  });

  it('sends no token and asks nothing in the health probe', async () => {
    const calls: Call[] = [];
    const token = sequenceToken(['test-token-1']);
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: token.fn,
      http: (url, init) => {
        calls.push({ url, ...(init ? { init } : {}) });
        return Promise.resolve(jsonResponse({ initialized: true }));
      },
    });
    await provider.connect();
    await expect(provider.isHealthy()).resolves.toBe(true);
    expect(calls).toHaveLength(1);
    expect(headersOf(calls[0] ?? { url: '' })['X-Vault-Token']).toBeUndefined();
    expect(token.calls()).toBe(1);
  });
});

describe('Vault token as a function: through SecretsPlugin', () => {
  it('calls the function once at registration and serves reads with it', async () => {
    const context = createFakeContext({});
    let tokenCalls = 0;
    const plugin = SecretsPlugin({
      provider: 'vault',
      options: {
        address: 'https://vault.example.com',
        token: () => {
          tokenCalls += 1;
          return Promise.resolve('test-token-1');
        },
        cacheTtlSeconds: 0,
        http: (_url, init) => {
          expect((init?.headers as Record<string, string>)['X-Vault-Token']).toBe('test-token-1');
          return Promise.resolve(valueResponse('v'));
        },
      },
    });
    expect(tokenCalls).toBe(0);
    await plugin.register(context.ctx);
    expect(tokenCalls).toBe(1);
    const service = context.ctx.services.get<ISecretManager>(CAPABILITIES.SECRETS);
    await expect(service.get('a')).resolves.toBe('v');
    expect(tokenCalls).toBe(1);
  });
});

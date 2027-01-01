import { describe, expect, it } from 'vitest';

import { HashiCorpVaultProvider } from '../../src/providers/vault.ts';
import { SecretsService } from '../../src/services/secrets-service.ts';
import { SecretProviderUnavailableError } from '../../src/errors.ts';
import type { IVaultHttp } from '../../src/interfaces/index.ts';

/** A recorded HTTP call. */
interface Call {
  url: string;
  init?: RequestInit;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/** A KV v2 read answer carrying `fields` at `version`. */
function versionedResponse(fields: Record<string, unknown>, version: number): Response {
  return jsonResponse({ data: { data: fields, metadata: { version } } });
}

/** An http that records calls and answers through `handler`, in call order. */
function recordingHttp(
  handler: (url: string, init: RequestInit | undefined, callIndex: number) => Response,
  calls: Call[],
): IVaultHttp {
  return (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, ...(init ? { init } : {}) });
    return Promise.resolve(handler(url, init, calls.length - 1));
  };
}

function providerWith(http: IVaultHttp, token: string | (() => string | Promise<string>) = 'tok') {
  return new HashiCorpVaultProvider({ address: 'https://vault.example.com', token, http });
}

function postBody(call: Call): Record<string, unknown> {
  return JSON.parse(call.init?.body as string) as Record<string, unknown>;
}

function posts(calls: readonly Call[]): Call[] {
  return calls.filter((call) => call.init?.method === 'POST');
}

function gets(calls: readonly Call[]): Call[] {
  return calls.filter((call) => call.init?.method === 'GET');
}

describe('Vault set keeps the other fields', () => {
  it('reads the secret, replaces only the written field, and posts the read version as cas', async () => {
    const calls: Call[] = [];
    const provider = providerWith(
      recordingHttp(
        (_url, init) =>
          init?.method === 'POST'
            ? jsonResponse({}, 200)
            : versionedResponse(
                {
                  value: 'old',
                  password: 'pw',
                  count: 3,
                  nested: { list: [1, 2] },
                  flag: true,
                  nothing: null,
                },
                7,
              ),
        calls,
      ),
    );
    await provider.connect();
    await provider.set('db/main', 'new');

    expect(calls).toHaveLength(2);
    expect(gets(calls)[0]?.url).toBe('https://vault.example.com/v1/secret/data/db/main');
    expect(postBody(posts(calls)[0] ?? { url: '' })).toEqual({
      options: { cas: 7 },
      data: {
        value: 'new',
        password: 'pw',
        count: 3,
        nested: { list: [1, 2] },
        flag: true,
        nothing: null,
      },
    });
  });

  it('creates with cas 0 and only this field when the 404 body has no version', async () => {
    const calls: Call[] = [];
    const provider = providerWith(
      recordingHttp(
        (_url, init) =>
          init?.method === 'POST'
            ? jsonResponse({}, 200)
            : jsonResponse({ errors: ['not found'] }, 404),
        calls,
      ),
    );
    await provider.connect();
    await provider.set('db/main', 'new');
    expect(postBody(posts(calls)[0] ?? { url: '' })).toEqual({
      options: { cas: 0 },
      data: { value: 'new' },
    });
  });

  it('treats a non-JSON 404 body as absent, with cas 0 and only this field', async () => {
    const calls: Call[] = [];
    const provider = providerWith(
      recordingHttp(
        (_url, init) =>
          init?.method === 'POST'
            ? jsonResponse({}, 200)
            : new Response('not json', { status: 404 }),
        calls,
      ),
    );
    await provider.connect();
    await provider.set('db/main', 'new');
    expect(postBody(posts(calls)[0] ?? { url: '' })).toEqual({
      options: { cas: 0 },
      data: { value: 'new' },
    });
  });

  it('uses the version in a 404 body for a deleted latest version, with only this field', async () => {
    const calls: Call[] = [];
    const provider = providerWith(
      recordingHttp(
        (_url, init) =>
          init?.method === 'POST'
            ? jsonResponse({}, 200)
            : jsonResponse({ data: { metadata: { version: 5 } } }, 404),
        calls,
      ),
    );
    await provider.connect();
    await provider.set('db/main', 'new');
    expect(postBody(posts(calls)[0] ?? { url: '' })).toEqual({
      options: { cas: 5 },
      data: { value: 'new' },
    });
  });

  it('re-reads and retries a check-and-set 400, succeeding on the third write', async () => {
    const calls: Call[] = [];
    let reads = 0;
    const provider = providerWith(
      recordingHttp((_url, init) => {
        if (init?.method === 'POST') {
          return posts(calls).length < 3
            ? new Response('check-and-set failed', { status: 400 })
            : jsonResponse({}, 200);
        }
        reads += 1;
        return versionedResponse(
          reads === 3 ? { value: 'third', other: 'keep' } : { value: `read-${reads}` },
          reads,
        );
      }, calls),
    );
    await provider.connect();
    await provider.set('db/main', 'new');

    expect(gets(calls)).toHaveLength(3);
    expect(posts(calls)).toHaveLength(3);
    expect(posts(calls).map((call) => postBody(call).options)).toEqual([
      { cas: 1 },
      { cas: 2 },
      { cas: 3 },
    ]);
    expect(postBody(posts(calls)[2] ?? { url: '' }).data).toEqual({ value: 'new', other: 'keep' });
  });

  it('fails with a plain changed-while-being-written error after the third check-and-set 400', async () => {
    const calls: Call[] = [];
    let reads = 0;
    const provider = providerWith(
      recordingHttp((_url, init) => {
        if (init?.method === 'POST') return new Response('check-and-set failed', { status: 400 });
        reads += 1;
        return versionedResponse({ value: 'current' }, reads);
      }, calls),
    );
    await provider.connect();
    const error = await provider.set('db/main', 'new').catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SecretProviderUnavailableError);
    expect((error as Error).message).toContain('db/main');
    expect((error as Error).message).toContain('field value');
    expect((error as Error).message).toContain('changed while it was being written');
    expect(gets(calls)).toHaveLength(3);
    expect(posts(calls)).toHaveLength(3);
  });

  it('does not retry a 400 that is not a check-and-set refusal', async () => {
    const calls: Call[] = [];
    const provider = providerWith(
      recordingHttp(
        (_url, init) =>
          init?.method === 'POST'
            ? new Response('bad request', { status: 400 })
            : versionedResponse({ value: 'old' }, 2),
        calls,
      ),
    );
    await provider.connect();
    await expect(provider.set('db/main', 'new')).rejects.toThrow(
      'Vault write failed for db/main: HTTP 400',
    );
    expect(gets(calls)).toHaveLength(1);
    expect(posts(calls)).toHaveLength(1);
  });

  it('reports a 403 on the read inside set as needing read as well as update/create, writing nothing', async () => {
    const calls: Call[] = [];
    const provider = providerWith(recordingHttp(() => new Response(null, { status: 403 }), calls));
    await provider.connect();
    const error = await provider.set('db/main', 'new').catch((error: unknown) => error);
    expect((error as Error).message).toContain('field value');
    expect((error as Error).message).toContain('needs read as well as update/create');
    expect(posts(calls)).toHaveLength(0);
  });

  it('reports a 403 on the read inside set after the token retry, writing nothing', async () => {
    const calls: Call[] = [];
    let tokenCalls = 0;
    const provider = providerWith(
      recordingHttp(() => new Response(null, { status: 403 }), calls),
      () => {
        tokenCalls += 1;
        return Promise.resolve(`test-token-${tokenCalls}`);
      },
    );
    await provider.connect();
    const error = await provider.set('db/main', 'new').catch((error: unknown) => error);
    expect((error as Error).message).toContain('needs read as well as update/create');
    expect(tokenCalls).toBe(2);
    expect(posts(calls)).toHaveLength(0);
  });

  it('keeps a transport failure on the read as an outage and sends no write', async () => {
    const calls: Call[] = [];
    const provider = providerWith(((url: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url, ...(init ? { init } : {}) });
      return Promise.reject(new Error('fetch failed'));
    }) as IVaultHttp);
    await provider.connect();
    await expect(provider.set('db/main', 'new')).rejects.toBeInstanceOf(
      SecretProviderUnavailableError,
    );
    expect(posts(calls)).toHaveLength(0);
  });

  it('keeps a 5xx on the read as an outage and sends no write', async () => {
    const calls: Call[] = [];
    const provider = providerWith(recordingHttp(() => new Response(null, { status: 503 }), calls));
    await provider.connect();
    await expect(provider.set('db/main', 'new')).rejects.toBeInstanceOf(
      SecretProviderUnavailableError,
    );
    expect(posts(calls)).toHaveLength(0);
  });

  it('keeps a 5xx on the write as an outage and sends no further request', async () => {
    const calls: Call[] = [];
    const provider = providerWith(
      recordingHttp(
        (_url, init) =>
          init?.method === 'POST'
            ? new Response(null, { status: 502 })
            : versionedResponse({ value: 'old' }, 1),
        calls,
      ),
    );
    await provider.connect();
    await expect(provider.set('db/main', 'new')).rejects.toBeInstanceOf(
      SecretProviderUnavailableError,
    );
    expect(calls).toHaveLength(2);
  });

  it('keeps a __proto__ field as a field when writing another field', async () => {
    const calls: Call[] = [];
    const provider = providerWith(
      recordingHttp(
        (_url, init) =>
          init?.method === 'POST'
            ? jsonResponse({}, 200)
            : new Response(
                '{"data":{"data":{"__proto__":"keep","value":"old"},"metadata":{"version":2}}}',
                { status: 200 },
              ),
        calls,
      ),
    );
    await provider.connect();
    await provider.set('db/main', 'new');
    const data = postBody(posts(calls)[0] ?? { url: '' }).data as Record<string, unknown>;
    expect(Object.hasOwn(data, '__proto__')).toBe(true);
    expect(data['__proto__']).toBe('keep');
    expect(data['value']).toBe('new');
  });

  it('writes a __proto__ field as an own field, keeping the others', async () => {
    const calls: Call[] = [];
    const provider = providerWith(
      recordingHttp(
        (_url, init) =>
          init?.method === 'POST'
            ? jsonResponse({}, 200)
            : versionedResponse({ value: 'old', other: 'keep' }, 3),
        calls,
      ),
    );
    await provider.connect();
    await provider.set('db/main#__proto__', 'written');
    const data = postBody(posts(calls)[0] ?? { url: '' }).data as Record<string, unknown>;
    expect(Object.hasOwn(data, '__proto__')).toBe(true);
    expect(data['__proto__']).toBe('written');
    expect(data).toMatchObject({ value: 'old', other: 'keep' });
  });

  it("names the missing value field and the '#field' form when the item has no value field, listing nothing else", async () => {
    const provider = providerWith(
      recordingHttp(() => versionedResponse({ other: 'hidden-value' }, 1), []),
    );
    await provider.connect();
    const error = await provider.get('db/main').catch((error: unknown) => error);
    expect((error as Error).message).toBe(
      "Vault read for db/main: item has no field value; name the one to read with '#<field>'",
    );
    expect((error as Error).message).not.toContain('other');
    expect((error as Error).message).not.toContain('hidden-value');
  });

  it('says the value field must be text when it is not text', async () => {
    const provider = providerWith(recordingHttp(() => versionedResponse({ value: 42 }, 1), []));
    await provider.connect();
    await expect(provider.get('db/main')).rejects.toThrow(
      'Vault read for db/main: field value must be text',
    );
  });
});

describe('Vault set refuses a read it cannot write back', () => {
  it('writes ordinary numbers of other fields back as they were', async () => {
    const calls: Call[] = [];
    const data = '{"value":"old","a":0.1,"b":1.50,"c":1e3,"d":-7,"e":0,"f":0.000001,"g":100}';
    const provider = providerWith(
      recordingHttp(
        () => new Response(`{"data":{"data":${data},"metadata":{"version":1}}}`, { status: 200 }),
        calls,
      ),
    );
    await provider.connect();
    await provider.set('db/main', 'new');
    expect(posts(calls)).toHaveLength(1);
    expect(JSON.parse(String(posts(calls)[0].init?.body)).data).toEqual({
      ...JSON.parse(data),
      value: 'new',
    });
  });

  it.each([
    ['a number too large to keep exactly', '{"value":"kept-text","id":12345678901234567890}', 1],
    ['a decimal with too many digits', '{"value":"t","rate":0.12345678901234567890}', 1],
    [
      'a large number inside another field',
      '{"value":"kept-text","ids":[{"id":-9007199254740993}]}',
      1,
    ],
    ['fields that are not an object', '["kept-text"]', 1],
    ['no version', '{"value":"kept-text"}', undefined],
    ['a version that is not a whole number', '{"value":"kept-text"}', 1.5],
  ])('refuses %s and writes nothing', async (_label, data, version) => {
    const calls: Call[] = [];
    const provider = providerWith(
      recordingHttp(
        () =>
          new Response(`{"data":{"data":${data},"metadata":${JSON.stringify({ version })}}}`, {
            status: 200,
          }),
        calls,
      ),
    );
    await provider.connect();
    const error = await provider.set('db/main', 'new').catch((error: unknown) => error);
    expect(error).not.toBeInstanceOf(SecretProviderUnavailableError);
    expect((error as Error).message).toContain('Vault secret db/main was not written');
    expect((error as Error).message).not.toContain('kept-text');
    expect(posts(calls)).toHaveLength(0);
  });

  it('writes on a version whose fields are null', async () => {
    const calls: Call[] = [];
    const provider = providerWith(
      recordingHttp(
        (_url, init) =>
          init?.method === 'POST'
            ? jsonResponse({})
            : jsonResponse({ data: { data: null, metadata: { version: 2 } } }),
        calls,
      ),
    );
    await provider.connect();
    await provider.set('db/main', 'new');
    expect(postBody(posts(calls)[0] ?? { url: '' })).toEqual({
      options: { cas: 2 },
      data: { value: 'new' },
    });
  });

  it('refuses a 404 body over 1 MiB and writes nothing', async () => {
    const calls: Call[] = [];
    const provider = providerWith(
      recordingHttp(() => new Response('x'.repeat(1_048_577), { status: 404 }), calls),
    );
    await provider.connect();
    await expect(provider.set('db/main', 'new')).rejects.toThrow('exceeded 1048576 bytes');
    expect(posts(calls)).toHaveLength(0);
  });
});

describe('Vault one field of a secret', () => {
  it('escapes a field name in its messages', async () => {
    const provider = providerWith(
      recordingHttp(() => jsonResponse({ data: { data: { 'a\nforged': 1 } } }), []),
    );
    await provider.connect();
    const error = await provider.get('db/main#a\nforged').catch((error: unknown) => error);
    expect((error as Error).message).toContain('must be text');
    expect((error as Error).message).not.toContain('\n');
  });

  it('reads the named field of the secret named before the hash', async () => {
    const calls: Call[] = [];
    const provider = providerWith(
      recordingHttp(() => versionedResponse({ user: 'alice', password: 'pw' }, 1), calls),
    );
    await provider.connect();
    expect(await provider.get('db/main#password')).toBe('pw');
    expect(calls[0]?.url).toBe('https://vault.example.com/v1/secret/data/db/main');
  });

  it('writes the named field and keeps the others', async () => {
    const calls: Call[] = [];
    const provider = providerWith(
      recordingHttp(
        (_url, init) =>
          init?.method === 'POST'
            ? jsonResponse({}, 200)
            : versionedResponse({ user: 'alice', password: 'old' }, 4),
        calls,
      ),
    );
    await provider.connect();
    await provider.set('db/main#password', 'new-pw');
    expect(postBody(posts(calls)[0] ?? { url: '' })).toEqual({
      options: { cas: 4 },
      data: { user: 'alice', password: 'new-pw' },
    });
  });

  it('splits at the last hash', async () => {
    const calls: Call[] = [];
    const provider = providerWith(
      recordingHttp(() => versionedResponse({ password: 'pw' }, 1), calls),
    );
    await provider.connect();
    expect(await provider.get('a#b#password')).toBe('pw');
    expect(calls[0]?.url).toBe('https://vault.example.com/v1/secret/data/a%23b');
  });

  it('refuses an empty field before any request', async () => {
    const calls: Call[] = [];
    const provider = providerWith(recordingHttp(() => jsonResponse({}), calls));
    await provider.connect();
    await expect(provider.get('db/main#')).rejects.toThrow('empty');
    await expect(provider.set('db/main#', 'v')).rejects.toThrow('empty');
    expect(calls).toHaveLength(0);
  });

  it('refuses an empty path before any request', async () => {
    const calls: Call[] = [];
    const provider = providerWith(recordingHttp(() => jsonResponse({}), calls));
    await provider.connect();
    await expect(provider.get('#password')).rejects.toThrow();
    await expect(provider.set('#password', 'v')).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('runs the path before the hash through the path checks', async () => {
    const calls: Call[] = [];
    const provider = providerWith(recordingHttp(() => jsonResponse({}), calls));
    await provider.connect();
    await expect(provider.get('a/../b#password')).rejects.toThrow('path segment');
    await expect(provider.set('a//b#password', 'v')).rejects.toThrow('path segment');
    expect(calls).toHaveLength(0);
  });

  it('reads a named field that does not exist in an existing secret as absent', async () => {
    const provider = providerWith(recordingHttp(() => versionedResponse({ value: 'x' }, 1), []));
    await provider.connect();
    expect(await provider.get('db/main#password')).toBeNull();
  });

  it('reads a constructor field as absent', async () => {
    const provider = providerWith(recordingHttp(() => versionedResponse({ value: 'x' }, 1), []));
    await provider.connect();
    expect(await provider.get('db/main#constructor')).toBeNull();
  });

  it('keeps the missing default field as an error', async () => {
    const provider = providerWith(
      recordingHttp(() => versionedResponse({ password: 'pw' }, 1), []),
    );
    await provider.connect();
    await expect(provider.get('db/main')).rejects.toThrow(
      "Vault read for db/main: item has no field value; name the one to read with '#<field>'",
    );
  });

  it('names the asked-for field in a check-and-set error', async () => {
    const provider = providerWith(
      recordingHttp(
        (_url, init) =>
          init?.method === 'POST'
            ? new Response('check-and-set failed', { status: 400 })
            : versionedResponse({ password: 'current' }, 1),
        [],
      ),
    );
    await provider.connect();
    const error = await provider.set('db/main#password', 'new').catch((error: unknown) => error);
    expect((error as Error).message).toContain('field password');
    expect((error as Error).message).toContain('changed while it was being written');
  });

  it('names the asked-for field in a read 403 error inside set', async () => {
    const provider = providerWith(recordingHttp(() => new Response(null, { status: 403 }), []));
    await provider.connect();
    const error = await provider.set('db/main#password', 'new').catch((error: unknown) => error);
    expect((error as Error).message).toContain('field password');
    expect((error as Error).message).toContain('needs read as well as update/create');
  });

  it('names the asked-for field when it is not text', async () => {
    const provider = providerWith(recordingHttp(() => versionedResponse({ password: 42 }, 1), []));
    await provider.connect();
    const error = await provider.get('db/main#password').catch((error: unknown) => error);
    expect((error as Error).message).toContain('field password');
    expect((error as Error).message).toContain('must be text');
    expect((error as Error).message).not.toContain('42');
  });

  it('caches and rotates db/main#user and db/main#password separately through SecretsService', async () => {
    interface Entry {
      fields: Record<string, string>;
      version: number;
    }
    const store = new Map<string, Entry>([
      ['db/main', { fields: { user: 'alice', password: 'pw1' }, version: 1 }],
    ]);
    let reads = 0;
    let writes = 0;
    const http: IVaultHttp = (url, init) => {
      const path = decodeURIComponent(url.split('/v1/secret/data/')[1] ?? '');
      if (init?.method === 'POST') {
        writes += 1;
        const body = JSON.parse(init.body as string) as {
          options: { cas: number };
          data: Record<string, string>;
        };
        const current = store.get(path);
        if ((current?.version ?? 0) !== body.options.cas) {
          return Promise.resolve(new Response('check-and-set failed', { status: 400 }));
        }
        store.set(path, { fields: body.data, version: (current?.version ?? 0) + 1 });
        return Promise.resolve(jsonResponse({}, 200));
      }
      reads += 1;
      const current = store.get(path);
      if (current === undefined) return Promise.resolve(jsonResponse({ errors: ['no'] }, 404));
      return Promise.resolve(versionedResponse(current.fields, current.version));
    };
    const provider = new HashiCorpVaultProvider({
      address: 'https://vault.example.com',
      token: 'tok',
      http,
    });
    await provider.connect();
    const service = new SecretsService(provider, { cacheTtlSeconds: 300, clock: () => 0 });

    expect(await service.get('db/main#user')).toBe('alice');
    expect(reads).toBe(1);
    expect(await service.get('db/main#user')).toBe('alice');
    expect(reads).toBe(1);

    expect(await service.get('db/main#password')).toBe('pw1');
    expect(reads).toBe(2);

    await service.rotate('db/main#password', 'pw2');
    expect(writes).toBe(1);
    expect(await service.get('db/main#password')).toBe('pw2');
    expect(reads).toBe(3);
    expect(await service.get('db/main#user')).toBe('alice');
    expect(reads).toBe(3);
  });
});

describe('Vault behaviour that stays as it is', () => {
  it('refuses unsafe paths before any request, with or without a field', async () => {
    const calls: Call[] = [];
    const provider = providerWith(recordingHttp(() => jsonResponse({}), calls));
    await provider.connect();
    await expect(provider.get('a/../b')).rejects.toThrow('path segment');
    await expect(provider.set('a/../b#password', 'v')).rejects.toThrow('path segment');
    expect(calls).toHaveLength(0);
  });

  it('refuses a read body over 1 MiB as a plain error', async () => {
    const provider = providerWith(
      recordingHttp(() => new Response('x'.repeat(1_048_577), { status: 200 }), []),
    );
    await provider.connect();
    const error = await provider.get('big').catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SecretProviderUnavailableError);
    expect((error as Error).message).toBe('Vault read for big exceeded 1048576 bytes');
  });

  it('keeps 404 as absent and 5xx as an outage on get', async () => {
    const absent = providerWith(recordingHttp(() => new Response(null, { status: 404 }), []));
    await absent.connect();
    expect(await absent.get('x')).toBeNull();

    const outage = providerWith(recordingHttp(() => new Response(null, { status: 500 }), []));
    await outage.connect();
    await expect(outage.get('x')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
  });

  it('refuses an out-of-range requestTimeoutMs at construction', () => {
    for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        () =>
          new HashiCorpVaultProvider({
            address: 'https://vault.example.com',
            token: 'tok',
            requestTimeoutMs: value,
          }),
      ).toThrow(RangeError);
    }
  });

  it('sends no token in the health probe', async () => {
    const calls: Call[] = [];
    const provider = providerWith(recordingHttp(() => jsonResponse({ initialized: true }), calls));
    await provider.connect();
    await expect(provider.isHealthy()).resolves.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://vault.example.com/v1/sys/health');
    const headers = (calls[0]?.init?.headers ?? {}) as Record<string, string>;
    expect(headers['X-Vault-Token']).toBeUndefined();
  });
});

import { describe, expect, it } from 'vitest';
import type { IFileSystem } from '@setu-ts/common';
import {
  CredentialsFileError,
  generateCredentialsKey,
  openCredentials,
  ReadOnlySecretProviderError,
  sealCredentials,
  SecretsPlugin,
} from '../../src/index.ts';
import {
  CredentialsFileProvider,
  validateCredentialsFileOptions,
} from '../../src/providers/credentials-file.ts';
import { createProvider } from '../../src/plugin/secrets-plugin.ts';

const subtle = globalThis.crypto.subtle;
const randomBytes = (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n));
const runtime = { randomBytes };
const CANARY = 'canary-value-7f3a';

function fakeFs(files: Record<string, string>): IFileSystem {
  return {
    readFile: (path: string) =>
      path in files
        ? Promise.resolve(new TextEncoder().encode(files[path]))
        : Promise.reject(Object.assign(new Error(`ENOENT ${path}`), { name: 'NotFound' })),
  } as unknown as IFileSystem;
}

async function reasonOf(promise: Promise<unknown>): Promise<CredentialsFileError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CredentialsFileError);
    return error as CredentialsFileError;
  }
  throw new Error('expected a CredentialsFileError');
}

describe('credentials envelope', () => {
  it('round-trips string values under a generated key, with a fresh IV each time', async () => {
    const key = generateCredentialsKey(runtime);
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const record = { DATABASE_URL: 'postgres://u:p@db/app', API_TOKEN: CANARY };
    const first = await sealCredentials(subtle, key, record, randomBytes);
    const second = await sealCredentials(subtle, key, record, randomBytes);
    expect(first).not.toBe(second);
    expect(first).not.toContain(CANARY);
    expect(JSON.parse(first)).toMatchObject({ v: 1, alg: 'A256GCM' });
    const opened = await openCredentials(subtle, key, first);
    expect({ ...opened }).toEqual(record);
    expect(Object.getPrototypeOf(opened)).toBeNull();
    expect(Object.isFrozen(opened)).toBe(true);
  });

  it('keeps each call its own IV when the source reuses one buffer', async () => {
    const key = generateCredentialsKey(runtime);
    const scratch = new Uint8Array(12);
    const reused = (n: number): Uint8Array => {
      crypto.getRandomValues(scratch.subarray(0, n));
      return scratch.subarray(0, n);
    };
    const [a, b] = await Promise.all([
      sealCredentials(subtle, key, { A: 'a' }, reused),
      sealCredentials(subtle, key, { B: 'b' }, reused),
    ]);
    expect({ ...(await openCredentials(subtle, key, a)) }).toEqual({ A: 'a' });
    expect({ ...(await openCredentials(subtle, key, b)) }).toEqual({ B: 'b' });
  });

  it('seals the one snapshot it validated, whatever the record does meanwhile', async () => {
    const key = generateCredentialsKey(runtime);
    let reads = 0;
    const record = {
      get PORT(): string {
        reads++;
        // A second read would see a number, which openCredentials refuses.
        return (reads === 1 ? '5432' : 5432) as string;
      },
    };
    const text = await sealCredentials(subtle, key, record, randomBytes);
    expect(reads).toBe(1);
    expect(await openCredentials(subtle, key, text)).toEqual({ PORT: '5432' });
  });

  it('refuses a wrong key, an altered file, another format and a bad key, never echoing a value', async () => {
    const key = generateCredentialsKey(runtime);
    const text = await sealCredentials(subtle, key, { A: CANARY }, randomBytes);
    const other = generateCredentialsKey(runtime);
    const envelope = JSON.parse(text) as Record<string, string>;
    // Flip a character inside the ciphertext's first byte: always a change, always valid base64url.
    const ct = envelope['ct']!;
    const flipped = { ...envelope, ct: `${ct[0] === 'A' ? 'B' : 'A'}${ct.slice(1)}` };
    const cases: [() => Promise<unknown>, string][] = [
      [() => openCredentials(subtle, other, text), 'decrypt'],
      [() => openCredentials(subtle, key, JSON.stringify(flipped)), 'decrypt'],
      [() => openCredentials(subtle, key, JSON.stringify({ ...envelope, v: 2 })), 'format'],
      [
        () => openCredentials(subtle, key, JSON.stringify({ ...envelope, alg: 'A128GCM' })),
        'format',
      ],
      [() => openCredentials(subtle, key, JSON.stringify({ ...envelope, iv: 'AAAA' })), 'format'],
      [() => openCredentials(subtle, key, JSON.stringify({ ...envelope, ct: '***' })), 'format'],
      [() => openCredentials(subtle, key, 'not json'), 'format'],
      [() => openCredentials(subtle, key, '[1]'), 'format'],
      [() => openCredentials(subtle, 'short', text), 'key'],
      [() => openCredentials(subtle, `${key}A`, text), 'key'],
    ];
    for (const [run, reason] of cases) {
      const error = await reasonOf(run());
      expect(error.reason).toBe(reason);
      expect(error.message).not.toContain(CANARY);
      expect(error.message).not.toContain(key);
    }
  });

  it('refuses non-string values on both sides, naming the entry only', async () => {
    const key = generateCredentialsKey(runtime);
    const sealed = await reasonOf(
      sealCredentials(subtle, key, { PORT: 5432 as unknown as string }, randomBytes),
    );
    expect(sealed.reason).toBe('value');
    expect(sealed.message).toContain("'PORT'");
    expect((await reasonOf(sealCredentials(subtle, key, [] as never, randomBytes))).reason).toBe(
      'value',
    );
    // A file whose plaintext is not an object of strings: sealed by hand.
    const forge = async (plaintext: string): Promise<string> => {
      const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
        c.charCodeAt(0),
      );
      const k = await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(
        await subtle.encrypt(
          {
            name: 'AES-GCM',
            iv,
            additionalData: new TextEncoder().encode('setu-ts-credentials-v1'),
          },
          k,
          new TextEncoder().encode(plaintext),
        ),
      );
      const b64 = (bytes: Uint8Array): string =>
        btoa(String.fromCharCode(...bytes))
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/, '');
      return JSON.stringify({ v: 1, alg: 'A256GCM', iv: b64(iv), ct: b64(ct) });
    };
    for (const plaintext of ['[1]', 'null', '{oops', `{"A":"${CANARY}","B":1}`]) {
      const error = await reasonOf(openCredentials(subtle, key, await forge(plaintext)));
      expect(error.reason).toBe('value');
      expect(error.message).not.toContain(CANARY);
    }
    expect({ ...(await openCredentials(subtle, key, await forge('{"A":"x"}'))) }).toEqual({
      A: 'x',
    });
  });
});

describe('CredentialsFileProvider', () => {
  it('reads a file once at connect and serves its values read-only', async () => {
    const key = generateCredentialsKey(runtime);
    const text = await sealCredentials(subtle, key, { A: 'one', toString: 'two' }, randomBytes);
    const provider = new CredentialsFileProvider(
      { path: '/app/credentials.json' },
      { env: { SETU_CREDENTIALS_KEY: key }, fs: fakeFs({ '/app/credentials.json': text }), subtle },
    );
    expect(provider.isReady()).toBe(false);
    await expect(provider.get('A')).rejects.toThrow('requires an open file');
    await provider.connect();
    expect(provider.isReady()).toBe(true);
    expect(await provider.isHealthy()).toBe(true);
    expect(await provider.get('A')).toBe('one');
    expect(await provider.get('toString')).toBe('two');
    expect(await provider.get('constructor')).toBeNull();
    expect(await provider.get('missing')).toBeNull();
    await expect(provider.set()).rejects.toThrow(ReadOnlySecretProviderError);
    await expect(provider.set()).rejects.toThrow(
      'CredentialsFileProvider is read-only; its secrets cannot be rotated at runtime',
    );
    await provider.disconnect();
    expect(provider.isReady()).toBe(false);
  });

  it('keeps nothing from a connect that settles after disconnect', async () => {
    const key = generateCredentialsKey(runtime);
    const text = await sealCredentials(subtle, key, { A: 'one' }, randomBytes);
    const fs = fakeFs({ '/app/credentials.json': text });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const readFile = fs.readFile.bind(fs);
    const provider = new CredentialsFileProvider(
      { path: '/app/credentials.json' },
      {
        env: { SETU_CREDENTIALS_KEY: key },
        fs: { ...fs, readFile: async (path) => (await gate, readFile(path)) },
        subtle,
      },
    );
    const connecting = provider.connect();
    await provider.disconnect();
    release();
    await connecting;
    expect(provider.isReady()).toBe(false);
    await expect(provider.get('A')).rejects.toThrow('requires an open file');
  });

  it('names a file whose name holds a replacement pattern literally', async () => {
    const key = generateCredentialsKey(runtime);
    const provider = new CredentialsFileProvider(
      { path: "/app/$&$'.json" },
      { env: { SETU_CREDENTIALS_KEY: key }, fs: fakeFs({ "/app/$&$'.json": '{"v":1}' }), subtle },
    );
    await expect(provider.connect()).rejects.toThrow(`credentials file '/app/$&$'.json':`);
  });

  it('opens contents without a file system, under a custom key name', async () => {
    const key = generateCredentialsKey(runtime);
    const contents = await sealCredentials(subtle, key, { A: 'one' }, randomBytes);
    const provider = new CredentialsFileProvider(
      { contents, keyName: 'APP_KEY' },
      { env: { APP_KEY: key }, fs: undefined, subtle },
    );
    await provider.connect();
    expect(await provider.get('A')).toBe('one');
  });

  it('names the file and the cause when it cannot start', async () => {
    const key = generateCredentialsKey(runtime);
    const text = await sealCredentials(subtle, key, { A: CANARY }, randomBytes);
    const cases: [CredentialsFileProvider, string, RegExp][] = [
      [
        new CredentialsFileProvider({ path: '/c.json' }, { env: {}, fs: fakeFs({}), subtle }),
        'key',
        /credentials file '\/c.json': SETU_CREDENTIALS_KEY is not set/,
      ],
      [
        new CredentialsFileProvider(
          { path: '/c.json' },
          { env: { SETU_CREDENTIALS_KEY: key }, fs: undefined, subtle },
        ),
        'file',
        /no file system; pass the file's contents/,
      ],
      [
        new CredentialsFileProvider(
          { path: '/missing.json' },
          { env: { SETU_CREDENTIALS_KEY: key }, fs: fakeFs({}), subtle },
        ),
        'file',
        /'\/missing.json': it cannot be read \(NotFound\)/,
      ],
      [
        new CredentialsFileProvider(
          { path: '/c.json' },
          {
            env: { SETU_CREDENTIALS_KEY: generateCredentialsKey(runtime) },
            fs: fakeFs({ '/c.json': text }),
            subtle,
          },
        ),
        'decrypt',
        /credentials file '\/c.json': the key does not open this file/,
      ],
      [
        new CredentialsFileProvider(
          { contents: text },
          { env: { SETU_CREDENTIALS_KEY: '' }, fs: undefined, subtle },
        ),
        'key',
        /credentials file contents: SETU_CREDENTIALS_KEY is not set/,
      ],
    ];
    for (const [provider, reason, message] of cases) {
      const error = await reasonOf(provider.connect());
      expect(error.reason).toBe(reason);
      expect(error.message).toMatch(message);
      expect(error.message).not.toContain(CANARY);
    }
  });

  it('propagates an unexpected failure unchanged', async () => {
    const broken = {
      importKey: () => Promise.reject(new Error('crypto unavailable')),
    } as unknown as SubtleCrypto;
    const provider = new CredentialsFileProvider(
      { contents: '{}' },
      {
        env: { SETU_CREDENTIALS_KEY: generateCredentialsKey(runtime) },
        fs: undefined,
        subtle: broken,
      },
    );
    await expect(provider.connect()).rejects.toThrow('crypto unavailable');
  });
});

describe('credentialsFile option', () => {
  it('takes exactly one of path and contents, and a non-empty key name', () => {
    for (const bad of [
      undefined,
      null,
      {},
      { path: '' },
      { path: '/a', contents: 'x' },
      { path: '/a', contents: '' },
      { path: '', contents: 'x' },
      { contents: 'x', keyName: '' },
      { path: 7 },
    ]) {
      expect(() => validateCredentialsFileOptions(bad as never)).toThrow(TypeError);
      expect(() =>
        SecretsPlugin({ provider: 'credentials-file', options: { credentialsFile: bad as never } }),
      ).toThrow(TypeError);
    }
    expect(() =>
      SecretsPlugin({ provider: 'credentials-file', options: { credentialsFile: { path: '/a' } } }),
    ).not.toThrow();
  });

  it('is built by createProvider only with the runtime file system and Web Crypto', () => {
    const options = { credentialsFile: { path: '/a' } };
    expect(() => createProvider('credentials-file', options, {})).toThrow(
      /file system and Web Crypto/,
    );
    expect(
      createProvider('credentials-file', options, {}, undefined, undefined, {
        fs: undefined,
        subtle,
      }),
    ).toBeInstanceOf(CredentialsFileProvider);
  });

  it('seals and opens a file larger than one encoding chunk', async () => {
    const key = generateCredentialsKey(runtime);
    const record = { BIG: 'x'.repeat(300_000) };
    const text = await sealCredentials(subtle, key, record, randomBytes);
    expect({ ...(await openCredentials(subtle, key, text)) }).toEqual(record);
  });
});

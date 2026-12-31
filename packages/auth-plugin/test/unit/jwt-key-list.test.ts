import { describe, expect, it } from 'vitest';
import { CAPABILITIES, SecretNotFoundError } from '@setu-ts/common';
import type { IServiceRegistry } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { AuthPlugin, AuthPluginConfigurationError } from '../../src/index.ts';
import { resolveJwtSecret } from '../../src/secret/jwt-secret.ts';
import { splitList } from '../../src/secret/managed-secret.ts';
import { JwtService } from '../../src/services/jwt-service.ts';
import { resolveSigningSecrets } from '../../src/signing/signing-secret.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { hs256Token } from '../fixtures/hs256-token.ts';

const NEW = 'new-jwt-key-at-least-32-bytes-long';
const OLD = 'old-jwt-key-at-least-32-bytes-long';
const THIRD = 'third-jwt-key-at-least-32-bytes-long';
const SIGNING = 'signing-key-at-least-32-bytes-long';

function registry(entries: {
  secrets?: { get: (name: string) => Promise<string> };
  config?: Record<string, unknown>;
}): IServiceRegistry {
  const map = new Map<string, unknown>();
  if (entries.secrets !== undefined) map.set(CAPABILITIES.SECRETS, entries.secrets);
  if (entries.config !== undefined) {
    map.set(CAPABILITIES.CONFIG, {
      get: <T>(key: string): T => entries.config![key] as T,
      getOrThrow: <T>(key: string): T => entries.config![key] as T,
      has: () => true,
    });
  }
  return {
    has: (token: string) => map.has(token),
    get: (token: string) => map.get(token),
  } as unknown as IServiceRegistry;
}

/** The resolved keys as a promise: without a secrets manager they come back directly. */
async function resolveKeys(...args: Parameters<typeof resolveJwtSecret>) {
  return await resolveJwtSecret(...args);
}

describe('jwt.secretName', () => {
  it('looks up JWT_SECRET by default', async () => {
    await expect(resolveKeys({}, registry({}), { JWT_SECRET: NEW })).resolves.toEqual([NEW]);
  });

  it('looks up a custom name in the secrets manager, then configuration, then the environment', async () => {
    const seen: string[] = [];
    const managed = registry({
      secrets: {
        get: (name) => {
          seen.push(name);
          return Promise.resolve(NEW);
        },
      },
    });
    await expect(resolveKeys({ secretName: 'MY_JWT_KEY' }, managed, {})).resolves.toEqual([NEW]);
    expect(seen).toEqual(['MY_JWT_KEY']);
    await expect(
      resolveKeys({ secretName: 'MY_JWT_KEY' }, registry({ config: { MY_JWT_KEY: NEW } }), {}),
    ).resolves.toEqual([NEW]);
    await expect(
      resolveKeys({ secretName: 'MY_JWT_KEY' }, registry({}), { MY_JWT_KEY: NEW }),
    ).resolves.toEqual([NEW]);
  });

  it('refuses null as the name, also when the default secret exists', () => {
    expect(() =>
      resolveJwtSecret({ secretName: null as never }, registry({}), { JWT_SECRET: NEW }),
    ).toThrow(/jwt\.secretName must be a non-empty string/);
  });

  it('refuses a key list with a missing entry', () => {
    const only = new Array<string>(1);
    expect(() => resolveJwtSecret({ secret: only }, registry({}), {})).toThrow(
      /jwt\.secret must be text or a Uint8Array/,
    );
    const second = [NEW];
    second[2] = NEW;
    expect(() => resolveJwtSecret({ secret: second }, registry({}), {})).toThrow(
      /jwt\.secret entry 1 must be text or a Uint8Array/,
    );
  });

  it('refuses an empty or non-text secretName', () => {
    expect(() => resolveJwtSecret({ secretName: '' }, registry({}), {})).toThrow(
      AuthPluginConfigurationError,
    );
    expect(() => resolveJwtSecret({ secretName: '' }, registry({}), {})).toThrow(/jwt\.secretName/);
    expect(() => resolveJwtSecret({ secretName: 42 as never }, registry({}), {})).toThrow(
      AuthPluginConfigurationError,
    );
  });

  it('names the configured name, not JWT_SECRET, in missing and short-key messages', () => {
    expect(() => resolveJwtSecret({ secretName: 'MY_JWT_KEY' }, registry({}), {})).toThrow(
      /MY_JWT_KEY.*32 bytes/,
    );
    expect(() => resolveJwtSecret({ secretName: 'MY_JWT_KEY' }, registry({}), {})).not.toThrow(
      /JWT_SECRET/,
    );
    let message = '';
    try {
      resolveJwtSecret({ secretName: 'MY_JWT_KEY' }, registry({}), { MY_JWT_KEY: 'short' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('MY_JWT_KEY must supply');
    expect(message).not.toContain('JWT_SECRET');
    expect(message).not.toContain('short');
  });

  it('warns under the configured name when the manager has no such secret', async () => {
    const warnings: string[] = [];
    const logger = { warn: (message: string) => void warnings.push(message) };
    const services = registry({
      secrets: { get: (name) => Promise.reject(new SecretNotFoundError(name)) },
      config: { MY_JWT_KEY: NEW },
    });
    await expect(resolveKeys({ secretName: 'MY_JWT_KEY' }, services, {}, logger)).resolves.toEqual([
      NEW,
    ]);
    expect(warnings).toEqual([
      "auth-plugin: the secrets manager has no secret 'MY_JWT_KEY'. Using configuration.",
    ]);
  });
});

describe('a single jwt.secret is one key', () => {
  it('never splits one text value on commas', async () => {
    const commaKey = 'comma,key,inside,one-long-jwt-secret-value';
    await expect(resolveKeys({ secret: commaKey }, registry({}), {})).resolves.toEqual([commaKey]);
    const runtime = createFakeRuntime(1000000);
    const jwt = new JwtService(runtime, { algorithm: 'HS256', secret: commaKey });
    const token = await jwt.sign({ sub: 'u1' });
    await expect(jwt.verify(token)).resolves.toMatchObject({ sub: 'u1' });
  });

  it('treats one Uint8Array as one key', async () => {
    const bytes = new Uint8Array(40).fill(3);
    // HS256 with an explicit secret always resolves a list, never undefined.
    const resolved = (await resolveJwtSecret({ secret: bytes }, registry({}), {}))!;
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toEqual(new Uint8Array(40).fill(3));
  });
});

describe('a jwt.secret list', () => {
  it('signs with the first key and verifies with any key', async () => {
    const runtime = createFakeRuntime(1000000);
    const rotation = new JwtService(runtime, { algorithm: 'HS256', secret: [NEW, OLD] });
    const oldOnly = new JwtService(runtime, { algorithm: 'HS256', secret: OLD });
    const newOnly = new JwtService(runtime, { algorithm: 'HS256', secret: NEW });
    const signedByFirst = await rotation.sign({ sub: 'u1' });
    await expect(newOnly.verify(signedByFirst)).resolves.toMatchObject({ sub: 'u1' });
    await expect(oldOnly.verify(signedByFirst)).rejects.toThrow('Invalid token signature');
    const signedByOld = await oldOnly.sign({ sub: 'u1' });
    await expect(rotation.verify(signedByOld)).resolves.toMatchObject({ sub: 'u1' });
  });

  it('refuses an empty list at registration', async () => {
    expect(() => resolveJwtSecret({ secret: [] }, registry({}), {})).toThrow(
      AuthPluginConfigurationError,
    );
    expect(() => resolveJwtSecret({ secret: [] }, registry({}), {})).toThrow(
      /jwt\.secret must supply at least 32 bytes/,
    );
    const app = createApplication({
      plugins: [RuntimePlugin(), AuthPlugin({ jwt: { secret: [] } })],
    });
    try {
      await expect(app.start()).rejects.toThrow(/jwt\.secret must supply at least 32 bytes/);
    } finally {
      await app.stop();
    }
  });

  it.each([
    ['a short entry', [NEW, 'short-secret-value']],
    ['an empty entry', [NEW, '']],
    ['a non-text entry', [NEW, 42]],
  ])('refuses %s by its index, without any key text', (_label, secret) => {
    let message = '';
    try {
      resolveJwtSecret({ secret: secret as never }, registry({}), {});
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('jwt.secret entry 1');
    expect(message).not.toContain('short-secret-value');
    expect(message).not.toContain(NEW);
  });

  it('copies the list and its byte arrays when read', async () => {
    const bytes = new Uint8Array(40).fill(9);
    const source: (string | Uint8Array)[] = [bytes];
    // HS256 with an explicit secret always resolves a list, never undefined.
    const resolved = (await resolveJwtSecret({ secret: source }, registry({}), {}))!;
    bytes[0] = 0;
    source.push(NEW);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toEqual(new Uint8Array(40).fill(9));

    const runtime = createFakeRuntime(1000000);
    const serviceBytes = new Uint8Array(40).fill(5);
    const service = new JwtService(runtime, { algorithm: 'HS256', secret: [serviceBytes] });
    serviceBytes[0] = 0;
    const token = await service.sign({ sub: 'u1' });
    const fresh = new JwtService(runtime, {
      algorithm: 'HS256',
      secret: new Uint8Array(40).fill(5),
    });
    await expect(fresh.verify(token)).resolves.toMatchObject({ sub: 'u1' });
  });
});

describe('values found under the name are split on commas', () => {
  it('splits managed, configuration and environment values', async () => {
    const managed = registry({
      secrets: { get: () => Promise.resolve(`${NEW}, ${OLD}`) },
    });
    await expect(resolveKeys({}, managed, {})).resolves.toEqual([NEW, OLD]);
    await expect(
      resolveKeys({}, registry({ config: { JWT_SECRET: `${NEW},${OLD}` } }), {}),
    ).resolves.toEqual([NEW, OLD]);
    await expect(resolveKeys({}, registry({}), { JWT_SECRET: `${NEW}, ${OLD}` })).resolves.toEqual([
      NEW,
      OLD,
    ]);
  });

  it('refuses a value of only commas', async () => {
    expect(() => resolveJwtSecret({}, registry({}), { JWT_SECRET: ' , , ' })).toThrow(
      /JWT_SECRET must supply at least 32 bytes/,
    );
    await expect(
      resolveKeys({}, registry({ secrets: { get: () => Promise.resolve(',,') } }), {}),
    ).rejects.toThrow(/JWT_SECRET must supply at least 32 bytes/);
  });

  it('applies entry rules with the configured name, not jwt.secret', async () => {
    let message = '';
    try {
      await resolveJwtSecret(
        { secretName: 'MY_JWT_KEY' },
        registry({ secrets: { get: () => Promise.resolve(`${NEW},too-short-key`) } }),
        {},
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('MY_JWT_KEY entry 1');
    expect(message).not.toContain('too-short-key');
  });

  it('shares splitList with the signing secret', async () => {
    expect(splitList(' a, ,b ')).toEqual(['a', 'b']);
    expect(splitList(',,')).toEqual([]);
    const services = registry({
      secrets: { get: () => Promise.resolve(`${SIGNING}, ${THIRD}`) },
    });
    await expect(resolveSigningSecrets({}, services, {}, undefined)).resolves.toEqual([
      SIGNING,
      THIRD,
    ]);
  });
});

describe('signed values must differ from every JWT key', () => {
  it('refuses a signing secret equal to any JWT key, accepts one equal to none', () => {
    expect(() => resolveSigningSecrets({ secret: OLD }, registry({}), {}, [NEW, OLD])).toThrow(
      /equals the JWT secret/,
    );
    expect(() => resolveSigningSecrets({ secret: NEW }, registry({}), {}, [NEW, OLD])).toThrow(
      /equals the JWT secret/,
    );
    expect(() =>
      resolveSigningSecrets({ secret: OLD }, registry({}), {}, [
        NEW,
        new TextEncoder().encode(OLD),
      ]),
    ).toThrow(/equals the JWT secret/);
    expect(resolveSigningSecrets({ secret: SIGNING }, registry({}), {}, [NEW, OLD])).toEqual([
      SIGNING,
    ]);
  });
});

describe('verification with a key list', () => {
  it('imports each key once and keeps the imported keys', async () => {
    const runtime = createFakeRuntime(1000000);
    let hmacImports = 0;
    const counting = {
      ...runtime,
      subtle: new Proxy(runtime.subtle, {
        get(target, property) {
          if (property === 'importKey') {
            return (...args: unknown[]) => {
              const algorithm = args[2] as { name?: string } | undefined;
              if (algorithm?.name === 'HMAC') hmacImports += 1;
              return target.importKey(...(args as Parameters<SubtleCrypto['importKey']>));
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    };
    const rotation = new JwtService(counting, { algorithm: 'HS256', secret: [NEW, OLD] });
    const oldOnly = new JwtService(runtime, { algorithm: 'HS256', secret: OLD });
    await rotation.sign({ sub: 'u1' });
    await rotation.sign({ sub: 'u2' });
    await rotation.verify(await oldOnly.sign({ sub: 'u3' }));
    await rotation.verify(await rotation.sign({ sub: 'u4' }));
    expect(hmacImports).toBe(2);
  });

  it('tries all keys before an unqualified Invalid token signature', async () => {
    const runtime = createFakeRuntime(1000000);
    const rotation = new JwtService(runtime, { algorithm: 'HS256', secret: [NEW, OLD] });
    const stranger = new JwtService(runtime, { algorithm: 'HS256', secret: THIRD });
    const error = await rotation
      .verify(await stranger.sign({ sub: 'u1' }))
      .catch((caught: unknown) => caught);
    expect((error as Error).message).toBe('Invalid token signature');
  });

  it('refuses an expired token signed with an old key as expired', async () => {
    const runtime = createFakeRuntime(1000000);
    const oldOnly = new JwtService(runtime, { algorithm: 'HS256', secret: OLD });
    const rotation = new JwtService(runtime, { algorithm: 'HS256', secret: [NEW, OLD] });
    const token = await oldOnly.sign({ sub: 'u1' }, { expiresIn: '1s' });
    runtime.setNow(1000000 + 10000);
    await expect(rotation.verify(token)).rejects.toThrow('Token expired');
  });

  it('runs audience and critical-header checks once, after the signature', async () => {
    const runtime = createFakeRuntime(1000000);
    const rotation = new JwtService(runtime, {
      algorithm: 'HS256',
      secret: [NEW, OLD],
      expectedAudience: 'api',
    });
    const oldOnly = new JwtService(runtime, { algorithm: 'HS256', secret: OLD });
    const wrongAudience = await oldOnly.sign({ sub: 'u1' }, { audience: 'other' });
    await expect(rotation.verify(wrongAudience)).rejects.toThrow('Invalid token audience');
    const critical = await hs256Token(OLD, '{"sub":"u1"}', { crit: ['x'] });
    await expect(rotation.verify(critical)).rejects.toThrow('critical');
  });
});

describe('secretName and lists with RS256', () => {
  it('does not look up secretName for RS256', async () => {
    const services = registry({
      secrets: {
        get: () => {
          throw new Error('must not read');
        },
      },
    });
    await expect(
      resolveKeys(
        {
          algorithm: 'RS256',
          secretName: 'CUSTOM_NAME',
          privateKey: 'private',
          publicKey: 'public',
        },
        services,
        {},
      ),
    ).resolves.toBeUndefined();
  });

  it('ignores a jwt.secret list with an explicit RS256 algorithm', async () => {
    await expect(
      resolveKeys(
        {
          algorithm: 'RS256',
          secret: ['short'],
          privateKey: 'private',
          publicKey: 'public',
        },
        registry({}),
        {},
      ),
    ).resolves.toBeUndefined();
    await expect(
      resolveKeys(
        { algorithm: 'RS256', secret: 'unused', privateKey: 'private', publicKey: 'public' },
        registry({}),
        {},
      ),
    ).resolves.toBeUndefined();
  });
});

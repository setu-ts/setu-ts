import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, SecretNotFoundError } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { AuthPlugin, AuthPluginConfigurationError, requireAuth } from '../../src/index.ts';
import { jwtAlgorithm, resolveJwtSecret, validateJwtSecrets } from '../../src/secret/jwt-secret.ts';
import { JwtService } from '../../src/services/jwt-service.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { UNUSABLE_ANSWERS } from '../fixtures/secret-answers.ts';

const LONG = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);

describe('JWT_SECRET resolution', () => {
  it('uses the option before the manager, config and environment', async () => {
    const services = createApplication().services;
    services.register(CAPABILITIES.SECRETS, {
      get: () => {
        throw new Error('must not read');
      },
      has: () => Promise.resolve(true),
      rotate: async () => {},
    });
    expect(await resolveJwtSecret({ secret: LONG }, services, { JWT_SECRET: OTHER })).toEqual([
      LONG,
    ]);
  });

  it.each(['secret', 'config', 'env'] as const)(
    'uses %s at its precedence step',
    async (source) => {
      const services = createApplication().services;
      if (source === 'secret')
        services.register(CAPABILITIES.SECRETS, {
          get: () => Promise.resolve(LONG),
          has: () => Promise.resolve(true),
          rotate: async () => {},
        });
      if (source !== 'env')
        services.register(CAPABILITIES.CONFIG, {
          get: <T>() => (source === 'config' ? LONG : OTHER) as T,
          getOrThrow: <T>() => LONG as T,
          has: () => true,
        });
      expect(
        await resolveJwtSecret({}, services, { JWT_SECRET: source === 'env' ? LONG : OTHER }),
      ).toEqual([LONG]);
    },
  );

  const withManager = (get: () => Promise<string>, config?: string) => {
    const services = createApplication().services;
    services.register(CAPABILITIES.SECRETS, {
      get,
      has: () => Promise.resolve(false),
      rotate: async () => {},
    });
    if (config !== undefined)
      services.register(CAPABILITIES.CONFIG, {
        get: <T>() => config as T,
        getOrThrow: <T>() => config as T,
        has: () => true,
      });
    return services;
  };
  const missing = () => Promise.reject(new SecretNotFoundError('JWT_SECRET'));

  it.each([
    ['configuration', LONG, {}],
    ['the environment', undefined, { JWT_SECRET: LONG }],
  ] as const)('uses %s with one warning for a missing secret', async (source, config, env) => {
    const warnings: string[] = [];
    const logger = { warn: (message: string) => void warnings.push(message) };
    expect(await resolveJwtSecret({}, withManager(missing, config), env, logger)).toEqual([LONG]);
    expect(warnings).toEqual([
      `auth-plugin: the secrets manager has no secret 'JWT_SECRET'. Using ${source}.`,
    ]);
  });

  it('needs no logger, and ignores one that throws', async () => {
    const services = withManager(missing, LONG);
    expect(await resolveJwtSecret({}, services, {})).toEqual([LONG]);
    const logger = {
      warn: () => {
        throw new Error('closed');
      },
    };
    expect(await resolveJwtSecret({}, services, {}, logger)).toEqual([LONG]);
  });

  it.each(UNUSABLE_ANSWERS)('stops for a manager that answers with %s', async (_name, get) => {
    const warnings: string[] = [];
    const logger = { warn: (message: string) => void warnings.push(message) };
    const error = await Promise.resolve(
      resolveJwtSecret({}, withManager(get, LONG), { JWT_SECRET: LONG }, logger),
    ).catch((refused: unknown) => refused);
    expect(error).toMatchObject({
      message: expect.stringContaining("no usable value for 'JWT_SECRET'"),
    });
    expect(error).not.toHaveProperty('cause');
    expect(warnings).toEqual([]);
  });

  it.each(['', 42, undefined])('falls through absent/non-string config %s', async (value) => {
    const services = createApplication().services;
    services.register(CAPABILITIES.CONFIG, {
      get: <T>() => value as T,
      getOrThrow: <T>() => value as T,
      has: () => value !== undefined,
    });
    expect(await resolveJwtSecret({}, services, { JWT_SECRET: LONG })).toEqual([LONG]);
  });

  it('never looks up a secret for RS256 keys or an explicit RS256 algorithm', async () => {
    const services = createApplication().services;
    expect(
      await resolveJwtSecret({ privateKey: 'private', publicKey: 'public' }, services, {}),
    ).toBeUndefined();
    expect(
      await resolveJwtSecret(
        { algorithm: 'RS256', privateKey: 'private', publicKey: 'public', secret: 'unused' },
        services,
        {},
      ),
    ).toBeUndefined();
  });

  it.each([
    [{ secret: LONG, privateKey: 'private', publicKey: 'public' }, 'HS256'],
    [{ privateKey: 'private', publicKey: 'public' }, 'RS256'],
    [{ privateKey: 'private' }, 'RS256'],
    [{ publicKey: 'public' }, 'RS256'],
    [{}, 'HS256'],
    [{ algorithm: 'RS256' as const, secret: LONG }, 'RS256'],
  ])(
    'infers the algorithm with an explicit secret winning over key material (%o)',
    (options, expected) => {
      expect(jwtAlgorithm(options)).toBe(expected);
    },
  );

  it('refuses a lone RS256 key rather than falling back to JWT_SECRET', () => {
    expect(() =>
      resolveJwtSecret({ privateKey: 'private' }, createApplication().services, {
        JWT_SECRET: LONG,
      }),
    ).toThrow(/RS256 requires both/);
  });

  it.each([{}, { privateKey: 'private' }, { publicKey: 'public' }])(
    'refuses incomplete explicit RS256 keys without falling back to JWT_SECRET',
    (keys) => {
      expect(() =>
        resolveJwtSecret({ algorithm: 'RS256', ...keys }, createApplication().services, {
          JWT_SECRET: LONG,
        }),
      ).toThrow(AuthPluginConfigurationError);
    },
  );

  it.each([undefined, '', 'x'.repeat(31), new Uint8Array(31)])(
    'refuses missing and short keys',
    (secret) => {
      expect(() => validateJwtSecrets(secret, 'JWT_SECRET')).toThrow(AuthPluginConfigurationError);
      expect(() => validateJwtSecrets(secret, 'JWT_SECRET')).toThrow(
        /JWT_SECRET.*32 bytes.*RFC 7518/,
      );
      expect(
        () =>
          new JwtService(createFakeRuntime(), {
            algorithm: 'HS256',
            ...(secret === undefined ? {} : { secret }),
          }),
      ).toThrow(AuthPluginConfigurationError);
    },
  );

  it.each([LONG, new Uint8Array(32), 'é'.repeat(16)])(
    'accepts exactly 32 UTF-8 or raw bytes',
    (secret) => {
      expect(validateJwtSecrets(secret, 'JWT_SECRET')).toEqual([secret]);
      expect(
        () => new JwtService(createFakeRuntime(), { algorithm: 'HS256', secret }),
      ).not.toThrow();
    },
  );

  it.each(['config', 'secrets'] as const)(
    'orders after %s, then signs through the resolved key',
    async (source) => {
      const auth = AuthPlugin({ jwt: {} });
      expect(auth.optionalDependencies).toEqual(
        expect.arrayContaining([CAPABILITIES.CONFIG, CAPABILITIES.SECRETS]),
      );
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          auth,
          {
            name: 'test-config',
            version: '1',
            provides: [source === 'config' ? CAPABILITIES.CONFIG : CAPABILITIES.SECRETS],
            register(ctx) {
              if (source === 'config') {
                ctx.services.register(CAPABILITIES.CONFIG, {
                  get: <T>() => LONG as T,
                  getOrThrow: <T>() => LONG as T,
                  has: () => true,
                });
              } else {
                ctx.services.register(CAPABILITIES.SECRETS, {
                  get: () => Promise.resolve(LONG),
                  has: () => Promise.resolve(true),
                  rotate: async () => {},
                });
              }
            },
          },
        ],
      });
      try {
        await app.start();
        const jwt = app.services.get(CAPABILITIES.JWT);
        const token = await jwt.sign({ sub: 'alice' });
        expect(await jwt.verify(token)).toMatchObject({ sub: 'alice' });
      } finally {
        await app.stop();
      }
    },
  );

  it('AuthPlugin refuses a short option at registration', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), AuthPlugin({ jwt: { secret: 'x'.repeat(31) } })],
    });
    try {
      await expect(app.start()).rejects.toThrow(/jwt\.secret must supply/);
    } finally {
      await app.stop();
    }
  });
});

describe('the type of jwt.secret', () => {
  const bytes = new Uint8Array(64).fill(7);
  const secretApp = (secret: unknown) =>
    createApplication({
      plugins: [RuntimePlugin(), AuthPlugin({ jwt: { secret: secret as string } })],
    });

  it.each([
    ['an ArrayBuffer', bytes.buffer, 'an object'],
    ['a DataView', new DataView(bytes.buffer), 'an object'],
    ['another typed array', new Uint32Array(bytes.buffer), 'an object'],
    ['an object with only a byteLength', { byteLength: 64 }, 'an object'],
    ['a number', 64, 'a number'],
    ['null', null, 'null'],
  ])('refuses %s at start and names the option', async (_label, secret, kind) => {
    const message = `auth-plugin: jwt.secret must be text or a Uint8Array, got ${kind}.`;
    expect(() => validateJwtSecrets(secret as never, 'jwt.secret')).toThrow(
      new AuthPluginConfigurationError(message),
    );
    const app = secretApp(secret);
    try {
      await expect(app.start()).rejects.toThrow(message);
    } finally {
      await app.stop();
    }
  });

  it.each([
    ['text', 'k'.repeat(64)],
    ['a Uint8Array', bytes],
    ['a Buffer', Buffer.from(bytes)],
    ['a Uint8Array from another realm', runInNewContext('new Uint8Array(64).fill(7)')],
  ])('accepts %s, and only tokens signed with it', async (_label, secret) => {
    const app = secretApp(secret);
    app.router.get('/me', {
      middleware: [requireAuth()],
      handler: (ctx) => ctx.response.json({ id: 'in' }),
    });
    await app.start();
    try {
      const get = async (token: string): Promise<number> =>
        (
          await app.inject({
            method: 'GET',
            url: '/me',
            headers: { authorization: `Bearer ${token}` },
          })
        ).statusCode;
      const own = app.services.get(CAPABILITIES.JWT);
      const other = new JwtService(app.services.get(CAPABILITIES.RUNTIME), {
        algorithm: 'HS256',
        secret: new Uint8Array(64),
      });
      expect(await get(await own.sign({ sub: 'u1' }))).toBe(200);
      expect(await get(await other.sign({ sub: 'u1' }))).toBe(401);
    } finally {
      await app.stop();
    }
  });
});

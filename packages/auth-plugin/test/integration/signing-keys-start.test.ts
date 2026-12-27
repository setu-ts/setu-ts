/**
 * Keys and certificates are read while the application starts, so a wrong one
 * is not found by the first user who signs in.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IJwtService, ILogger, IPlugin } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SessionPlugin } from '@setu-ts/session-plugin';
import { AuthPlugin, requireAuth } from '../../src/index.ts';
import type { AuthPluginOptions } from '../../src/index.ts';
import { certificateFor, rsaPair, toPem } from '../fixtures/certificate.ts';
import { createFakeHttp, generateTestKey, signToken } from '../fixtures/issuer-tokens.ts';

interface Pems {
  readonly privateKey: string;
  readonly publicKey: string;
  readonly certificate: string;
}

async function pems(pair: CryptoKeyPair): Promise<Pems> {
  return {
    privateKey: toPem('PRIVATE KEY', await crypto.subtle.exportKey('pkcs8', pair.privateKey)),
    publicKey: toPem('PUBLIC KEY', await crypto.subtle.exportKey('spki', pair.publicKey)),
    certificate: await certificateFor(pair.publicKey),
  };
}

let good: Pems;
let other: Pems;
let small: Pems;
let curveCertificate: string;
beforeAll(async () => {
  const curve = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  [good, other, small, curveCertificate] = await Promise.all([
    rsaPair().then(pems),
    rsaPair().then(pems),
    rsaPair(1024).then(pems),
    certificateFor(curve.publicKey),
  ]);
});

function build(options: AuthPluginOptions, ...plugins: readonly IPlugin[]) {
  return createApplication({
    plugins: [
      RuntimePlugin(),
      SessionPlugin({ secret: 's'.repeat(48) }),
      ...plugins,
      AuthPlugin(options),
    ],
  });
}

/** What `start()` rejects with, as text. */
async function startFailure(options: AuthPluginOptions): Promise<string> {
  const app = build(options);
  return await app.start().then(
    async () => {
      await app.stop();
      return 'started';
    },
    (error: unknown) =>
      [error, (error as { cause?: unknown }).cause]
        .map((item) => (item instanceof Error ? item.message : ''))
        .join(' '),
  );
}

describe('RS256 keys', () => {
  const rs256 = (privateKey: string, publicKey: string): AuthPluginOptions => ({
    jwt: { algorithm: 'RS256', privateKey, publicKey },
  });

  it('starts with a matching pair, also when each is kept on one line', async () => {
    const oneLine = (pem: string) => pem.replaceAll('\n', '\\n');
    for (const options of [
      rs256(good.privateKey, good.publicKey),
      rs256(oneLine(good.privateKey), oneLine(good.publicKey)),
    ]) {
      const app = build(options);
      await app.start();
      const jwt = app.services.get<IJwtService>(CAPABILITIES.JWT);
      expect(await jwt.verify(await jwt.sign({ sub: 'u' }))).toMatchObject({ sub: 'u' });
      await app.stop();
    }
  });

  it('refuses keys that do not belong together', async () => {
    expect(await startFailure(rs256(good.privateKey, other.publicKey))).toContain(
      'jwt.publicKey does not belong to jwt.privateKey',
    );
  });

  it('refuses swapped, unreadable and small keys, naming the option and no key text', async () => {
    const body = good.privateKey.split('\n')[5]!;
    const cut = good.privateKey.replace(body, '');
    const cases: ReadonlyArray<[AuthPluginOptions, string]> = [
      [rs256(good.publicKey, good.privateKey), 'jwt.privateKey is not a readable RSA key'],
      [rs256(cut, good.publicKey), 'jwt.privateKey is not a readable RSA key'],
      [rs256(good.privateKey, curveCertificate), 'jwt.publicKey is not a readable RSA key'],
      [rs256('text', good.publicKey), 'jwt.privateKey is not a readable RSA key'],
      [rs256(small.privateKey, good.publicKey), 'jwt.privateKey has 1024 bits'],
      [rs256(good.privateKey, small.publicKey), 'jwt.publicKey has 1024 bits'],
    ];
    for (const [options, reason] of cases) {
      const failure = await startFailure(options);
      expect(failure).toContain(reason);
      expect(failure).not.toContain(good.privateKey.split('\n')[2]!);
    }
  });
});

describe('SAML certificates', () => {
  const saml = (...certs: string[]): AuthPluginOptions => ({
    signIn: {
      providers: [
        {
          kind: 'saml',
          name: 'corp',
          entityId: 'https://sp.test',
          idp: { entityId: 'https://idp.test', ssoUrl: 'https://idp.test/sso', certs },
          acsUrl: 'https://sp.test/auth/corp/acs',
          toPrincipal: ({ nameID }) => ({ id: nameID }),
        },
      ],
    },
  });

  it('starts with PEM, one-line PEM and plain base64', async () => {
    const plain = good.certificate.replace(/-----[A-Z ]+-----|\n/g, '');
    const oneLine = good.certificate.replaceAll('\n', '\\n');
    expect(await startFailure(saml(good.certificate, oneLine, plain))).toBe('started');
  });

  it.each([
    ['indented', (pem: string) => pem.replace(/^/gm, '    ')],
    ['with old line breaks', (pem: string) => pem.replaceAll('\n', '\r')],
    ['with blank lines', (pem: string) => pem.replaceAll('\n', '\n\n')],
    [
      'as indented base64 from metadata',
      (pem: string) => pem.replace(/-----[A-Z ]+-----/g, '').replaceAll('\n', '\n      '),
    ],
  ])('starts with a certificate %s', async (_name, write) => {
    expect(await startFailure(saml(write(good.certificate)))).toBe('started');
  });

  it('names the entry that cannot be used', async () => {
    const cases: ReadonlyArray<[string, string]> = [
      ['text', 'is not a readable X.509 certificate'],
      [good.publicKey, 'is not a readable X.509 certificate'],
      [good.certificate.replace('MII', 'MIA'), 'is not a readable X.509 certificate'],
      [good.certificate + other.certificate, 'holds more than one PEM block'],
      [curveCertificate, 'must hold an RSA key'],
      [small.certificate, 'holds an RSA key of 1024 bits'],
    ];
    for (const [cert, reason] of cases) {
      const failure = await startFailure(saml(good.certificate, cert));
      expect(failure).toContain(`signIn['corp'] idp.certs[1] ${reason}`);
    }
  });
});

describe("an issuer's keys", () => {
  it('refuses tokens signed with a small key and warns once, whatever the number of requests', async () => {
    const strong = await generateTestKey('RS256', 'strong');
    const weakPair = await rsaPair(1024);
    const weak = {
      alg: 'RS256' as const,
      privateKey: weakPair.privateKey,
      jwk: {
        ...(await crypto.subtle.exportKey('jwk', weakPair.publicKey)),
        kid: 'weak',
        use: 'sig',
      },
    };
    const jwks = 'https://idp.test/jwks';
    const { http } = createFakeHttp({ [jwks]: { body: { keys: [weak.jwk, strong.jwk] } } });
    const warn = vi.fn();
    const silent = () => {};
    const logger = { info: silent, warn, error: silent, debug: silent } as unknown as ILogger;
    const app = build(
      {
        http,
        issuers: [
          {
            name: 'idp',
            issuer: 'https://idp.test',
            audience: 'api',
            keys: { jwksUri: jwks },
            keySet: { ttlMs: 1, minRefreshIntervalMs: 1 },
            toPrincipal: ({ sub }) => ({ id: String(sub) }),
          },
        ],
      },
      {
        name: 'test-logger',
        version: '1.0.0',
        provides: [CAPABILITIES.LOGGER],
        register: (ctx) => ctx.services.register(CAPABILITIES.LOGGER, logger),
      },
    );
    app.router.get('/me', {
      middleware: [requireAuth()],
      handler: (ctx) => ctx.response.json({ id: ctx.request.user?.id }),
    });
    await app.start();
    try {
      const claims = {
        iss: 'https://idp.test',
        aud: 'api',
        sub: 'u',
        exp: Math.floor(Date.now() / 1000) + 60,
      };
      const statusOf = async (key: typeof strong) => {
        const authorization = `Bearer ${await signToken(key, claims)}`;
        return (await app.inject({ method: 'GET', url: '/me', headers: { authorization } }))
          .statusCode;
      };
      expect(await statusOf(strong)).toBe(200);
      expect(await statusOf(weak)).toBe(401);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(await statusOf(strong)).toBe(200);
      const lines = warn.mock.calls.map(([message]) => String(message));
      expect(lines.filter((line) => line.includes('under 2048 bits'))).toEqual([
        expect.stringContaining("issuer 'idp' publishes 1 RSA key(s)"),
      ]);
    } finally {
      await app.stop();
    }
  });
});

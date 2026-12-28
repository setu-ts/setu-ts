/**
 * The multi-tenancy options through real kernel applications: requests show
 * each legal option in effect, the tenant claim rules, and a wrong value
 * stopping the application before it starts.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IJwtService, ILogger, IPlugin, IPluginContext } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { getTenantCachePrefix, MultiTenancyPlugin } from '../../src/index.ts';

/** A plugin providing a logger that records its `warn` and `debug` lines. */
function loggerPlugin(lines: string[]): IPlugin {
  const record =
    (level: string): ((message: string) => void) =>
    (message) =>
      void lines.push(`${level}: ${message}`);
  const logger = {
    level: 'info',
    debug: record('debug'),
    info: (): void => undefined,
    warn: record('warn'),
    error: record('error'),
    fatal: record('fatal'),
    trace: (): void => undefined,
    child: (): ILogger => logger,
  } as unknown as ILogger;
  return {
    name: 'option-values-test-logger',
    version: '0.0.0',
    provides: [CAPABILITIES.LOGGER],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.LOGGER, logger);
    },
  };
}

/** A route answering the tenant the middleware resolved and the cache prefix. */
function tenantRoutes(app: ReturnType<typeof createApplication>): void {
  app.router.get('/orders', (ctx) =>
    ctx.response.json({
      tenant: ctx.request.tenant?.id ?? null,
      prefix: getTenantCachePrefix(ctx) ?? null,
    }),
  );
}

describe('multi-tenancy options in a kernel application', () => {
  it('answers requests with every legal option of the header resolver in effect', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MultiTenancyPlugin({
          resolver: 'header',
          header: { name: 'x-org' },
          required: true,
          rejectionStatus: 422,
          cache: { prefix: true, separator: '/' },
          tenants: ['acme', 'globex'],
          unknownTenantStatus: 403,
          exclude: ['/open'],
          middlewarePriority: 45,
        }),
      ],
    });
    tenantRoutes(app);
    app.router.get('/open', (ctx) => ctx.response.json({ tenant: ctx.request.tenant?.id ?? null }));
    await app.start();
    try {
      const acme = await app.inject({
        method: 'GET',
        url: 'http://localhost/orders',
        headers: { 'x-org': 'acme' },
      });
      expect(acme.statusCode).toBe(200);
      expect(JSON.parse(acme.body ?? '{}')).toEqual({ tenant: 'acme', prefix: '4/acme/' });

      const missing = await app.inject({ method: 'GET', url: 'http://localhost/orders' });
      expect(missing.statusCode).toBe(422);
      const unknown = await app.inject({
        method: 'GET',
        url: 'http://localhost/orders',
        headers: { 'x-org': 'initech' },
      });
      expect(unknown.statusCode).toBe(403);
      const open = await app.inject({
        method: 'GET',
        url: 'http://localhost/open',
        headers: { 'x-org': 'initech' },
      });
      expect(open.statusCode).toBe(200);
      expect(JSON.parse(open.body ?? '{}')).toEqual({ tenant: null });
    } finally {
      await app.stop();
    }
  });

  it('matches the base domain without regard to case, and the apex carries no tenant', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MultiTenancyPlugin({
          resolver: 'subdomain',
          subdomain: { baseDomain: 'Example.COM' },
          database: 'schema-per-tenant',
        }),
      ],
    });
    tenantRoutes(app);
    await app.start();
    try {
      const acme = await app.inject({ method: 'GET', url: 'https://acme.example.com/orders' });
      expect(JSON.parse(acme.body ?? '{}')).toEqual({ tenant: 'acme', prefix: null });
      const apex = await app.inject({ method: 'GET', url: 'https://example.com/orders' });
      expect(JSON.parse(apex.body ?? '{}')).toEqual({ tenant: null, prefix: null });
      const outside = await app.inject({ method: 'GET', url: 'https://acme.other.test/orders' });
      expect(JSON.parse(outside.body ?? '{}')).toEqual({ tenant: null, prefix: null });
    } finally {
      await app.stop();
    }
  });

  it('awaits a decode that resolves and takes a whole-number claim as the tenant id', async () => {
    const lines: string[] = [];
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        loggerPlugin(lines),
        MultiTenancyPlugin({
          resolver: 'jwt',
          jwt: {
            claim: 'org',
            headerName: 'x-auth',
            decode: (token): Promise<Record<string, unknown>> =>
              Promise.resolve({ org: token.length }),
          },
        }),
      ],
    });
    tenantRoutes(app);
    await app.start();
    try {
      const res = await app.inject({
        method: 'GET',
        url: 'http://localhost/orders',
        headers: { 'x-auth': 'Bearer abc' },
      });
      expect(JSON.parse(res.body ?? '{}')).toEqual({ tenant: '3', prefix: null });
      // The register-time caveat about the unverified claim is the only warn.
      expect(lines.filter((line) => line.startsWith('warn:'))).toHaveLength(1);
    } finally {
      await app.stop();
    }
  });

  it('reads the claim name of a jwt options object that inherits it, with the token service decoding', async () => {
    class JwtOptions {
      get claim(): string {
        return 'org';
      }
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        {
          name: 'token-service',
          version: '1.0.0',
          provides: [CAPABILITIES.JWT],
          register(ctx): void {
            const decode = (): Record<string, unknown> => ({ org: 'acme', tenant_id: 'other' });
            ctx.services.register(CAPABILITIES.JWT, { decode } as unknown as IJwtService);
          },
        },
        MultiTenancyPlugin({ resolver: 'jwt', jwt: new JwtOptions() }),
      ],
    });
    tenantRoutes(app);
    await app.start();
    try {
      const res = await app.inject({
        method: 'GET',
        url: 'http://localhost/orders',
        headers: { authorization: 'Bearer abc' },
      });
      expect(JSON.parse(res.body ?? '{}')).toEqual({ tenant: 'acme', prefix: null });
    } finally {
      await app.stop();
    }
  });

  it('resolves no tenant for a malformed claim and warns once per kind, never naming the value', async () => {
    const lines: string[] = [];
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        loggerPlugin(lines),
        MultiTenancyPlugin({
          resolver: 'jwt',
          required: true,
          rejectionStatus: 401,
          jwt: { decode: (): Record<string, unknown> => ({ tenant_id: -7 }) },
        }),
      ],
    });
    tenantRoutes(app);
    await app.start();
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const res = await app.inject({
          method: 'GET',
          url: 'http://localhost/orders',
          headers: { authorization: 'Bearer abc' },
        });
        expect(res.statusCode).toBe(401);
      }
      const claimWarnings = lines.filter((line) => line.includes("in the 'tenant_id' claim"));
      expect(claimWarnings.filter((line) => line.startsWith('warn:'))).toHaveLength(1);
      expect(claimWarnings[0]).toContain('received a number');
      for (const line of lines) expect(line).not.toContain('-7');
    } finally {
      await app.stop();
    }
  });

  it('stops the application before it starts on a wrong option', () => {
    const wrong = [
      { subdomain: { baseDomain: '.example.com' } },
      { header: { name: '' } },
      { path: { segment: -1 } },
      { jwt: { decode: 'nope' } },
      { database: 'table-per-tenant' },
      { database: { kind: 'column' } },
      { dataStore: null },
      { cache: { separator: '1:' } },
      { required: 'true' },
      { rejectionStatus: 500 },
      { middlewarePriority: Number.NaN },
    ];
    for (const block of wrong) {
      expect(() =>
        createApplication({
          plugins: [RuntimePlugin(), MultiTenancyPlugin({ resolver: 'header', ...block } as never)],
        }),
      ).toThrow(/multi-tenancy-plugin: '[^']+' must be/);
    }
    // The control: the same options with legal values start the application.
    expect(() =>
      createApplication({
        plugins: [
          RuntimePlugin(),
          MultiTenancyPlugin({
            resolver: 'header',
            subdomain: { baseDomain: 'example.com' },
            header: { name: 'x-org' },
            path: { segment: 0 },
            database: 'database-per-tenant',
            cache: { separator: '::' },
            required: true,
            rejectionStatus: 422,
          }),
        ],
      }),
    ).not.toThrow();
  });
});

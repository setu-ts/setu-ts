import { createCachedProbe, resolveProbeTiming, scopeFromParam, some } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { createCloudflareRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';
import {
  AuthPlugin,
  requireAuth,
  requireScopedPermission,
} from '../../../../../auth-plugin/src/index.ts';
import type { TrustedIssuer } from '../../../../../auth-plugin/src/index.ts';
import { IssuerKeySet } from '../../../../../auth-plugin/src/issuers/key-set-cache.ts';
import { compileIssuers } from '../../../../../auth-plugin/src/issuers/trusted-issuer.ts';
import { createDefaultAuthHttp } from '../../../../../auth-plugin/src/issuers/auth-http.ts';
import { ServiceAccountTokenSource } from '../../../../../notification-plugin/src/providers/token-source.ts';
import { MultiTenancyPlugin } from '../../../../../multi-tenancy-plugin/src/index.ts';
import { resolveNotificationDeadline } from '../../../../../notification-plugin/src/http/bounded-http.ts';

type Handler = (request: Request) => Promise<Response>;

const handlers = new Map<string, Handler>();

function result(ok: boolean): Response {
  return new Response(ok ? 'ok' : 'unavailable', { status: ok ? 200 : 503 });
}

async function signingKey(runtime: IRuntimeServices): Promise<string> {
  const pair = await runtime.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
  const der = new Uint8Array(await runtime.subtle.exportKey('pkcs8', pair.privateKey));
  return `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`;
}

async function build(kind: string, provider: string): Promise<Handler> {
  const issuer: TrustedIssuer = {
    name: 'provider',
    issuer: provider,
    audience: 'api',
    keys: kind === 'discovery' ? { discovery: true } : { jwksUri: `${provider}/jwks` },
    toPrincipal: (claims) => (typeof claims.sub === 'string' ? { id: claims.sub } : null),
  };
  const runtime = createCloudflareRuntimeServices();
  if (kind === 'discovery') {
    const cache = new IssuerKeySet(compileIssuers([issuer])[0], runtime, createDefaultAuthHttp(), {
      failed() {},
      recovered() {},
      weakKeys() {},
    });
    return async () => result((await cache.discovery()) !== null);
  }
  if (kind === 'probe') {
    const probe = createCachedProbe({
      ...resolveProbeTiming(runtime),
      probe: async () => {
        const response = await fetch(`${provider}/health`);
        await response.text();
        return response.ok;
      },
    });
    return async () => result(await probe());
  }
  if (kind === 'token') {
    const tokens = new ServiceAccountTokenSource({
      clientEmail: 'fcm@example.test',
      privateKey: await signingKey(runtime),
      runtime,
      deadline: resolveNotificationDeadline(4000, resolveProbeTiming(runtime)),
      http: {
        async post(_url, body, headers, options) {
          const response = await fetch(`${provider}/token`, {
            method: 'POST',
            body,
            headers,
            ...(options === undefined ? {} : { signal: options.signal }),
          });
          return { ok: response.ok, status: response.status, text: await response.text() };
        },
      },
    });
    return async () => result((await tokens.getAccessToken()) === 'test-token');
  }

  if (kind === 'tenant') {
    const app = createApplication({
      plugins: [
        RuntimePlugin({ platform: 'cloudflare-workers' }),
        MultiTenancyPlugin({
          resolver: 'header',
          required: true,
          tenants: {
            async lookup(id) {
              await (await fetch(`${provider}/tenants`)).text();
              return some({ id });
            },
          },
        }),
      ],
    });
    app.router.get('/tenant', (ctx) => ctx.response.text('ok'));
    await app.start();
    return (request) =>
      app.fetch(new Request(new URL('/tenant', request.url), { headers: { 'x-tenant-id': 'a' } }));
  }

  const auth =
    kind === 'keys'
      ? AuthPlugin({ issuers: [issuer] })
      : AuthPlugin({
          strategies: [
            {
              name: 'test',
              credential: 'header',
              authenticate: () => Promise.resolve({ id: 'u1' }),
            },
          ],
          rbac: { roles: { viewer: { permissions: ['invoices:read'] } } },
          scopedRbac: {
            sources: [
              {
                kind: 'custom',
                source: {
                  name: 'grants',
                  async grantsFor() {
                    const response = await fetch(`${provider}/grants`);
                    await response.text();
                    return [{ role: 'viewer', scope: { type: 'org', id: 'a' } }];
                  },
                },
              },
            ],
          },
        });
  const app = createApplication({
    plugins: [RuntimePlugin({ platform: 'cloudflare-workers' }), auth],
  });
  if (kind === 'keys') {
    app.router.get('/keys', {
      middleware: [requireAuth()],
      handler: (ctx) => ctx.response.text('ok'),
    });
  } else {
    app.router.get('/orgs/:org', {
      middleware: [
        requireScopedPermission('invoices:read', { scope: scopeFromParam('org', 'org') }),
      ],
      handler: (ctx) => ctx.response.text('ok'),
    });
  }
  await app.start();

  return (request) => {
    const path = kind === 'keys' ? '/keys' : '/orgs/a';
    return app.fetch(new Request(new URL(path, request.url), { headers: request.headers }));
  };
}

export default {
  async fetch(request: Request, env: { readonly PROVIDER: string }): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/ready') return result(true);
    const [kind] = url.pathname.slice(1).split('/');
    let handler = handlers.get(url.pathname);
    if (handler === undefined) {
      handler = await build(kind, `${env.PROVIDER}${url.pathname}`);
      handlers.set(url.pathname, handler);
    }
    const running = handler(request);
    if (!url.searchParams.has('answer')) return running;

    // Answers once the provider holds the handler's own call.
    const answered = fetch(`${env.PROVIDER}${url.pathname}/reached`).then(
      () => new Response('answered', { status: 202 }),
    );
    return Promise.race([running, answered]);
  },
};

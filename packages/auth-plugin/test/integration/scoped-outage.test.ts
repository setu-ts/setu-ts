/**
 * A grant source that cannot answer is an outage (M143l §3.8, D8): through a
 * REAL kernel application, a scoped-rbac route whose grant source times out,
 * fails or exceeds the limit answers `503` with the `Service Unavailable`
 * problem body — never `403`, which would tell the client's retry logic the
 * user lacks the grant. A `requirePolicy('scoped-rbac', …)` route does the
 * same. A healthy grant source answers `200`/`403` as before, and a denial
 * that is application code (`resolver-*`, `custom-roles-*`,
 * `evaluation-failed`) keeps answering `403`.
 *
 * Driven with `app.fetch`, through the real response mapper.
 *
 * @module
 */
import { afterEach, describe, expect, it } from 'vitest';
import { scopeFromTenant } from '@setu-ts/common';
import type { MiddlewareFunction, ScopedGrant } from '@setu-ts/common';
import type { IKernelApplication } from '@setu-ts/kernel';
import { requirePolicy, requireScopedPermission, requireScopedRole } from '../../src/index.ts';
import type { AuthPluginOptions } from '../../src/index.ts';
import { startScopedApp, status } from '../fixtures/scoped-app.ts';

let app: IKernelApplication | undefined;

afterEach(async () => {
  await app?.stop();
  app = undefined;
});

/** Requests `path` and answers the status and the parsed JSON body. */
async function call(
  target: IKernelApplication,
  path: string,
  headers: Record<string, string> = {},
  method = 'GET',
): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
  const response = await target.fetch(new Request(`http://localhost${path}`, { method, headers }));
  // `json()` consumes the body, so there is nothing left to cancel.
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, body };
}

const TENANT: Record<string, string> = { 'x-tenant-id': 'acme' };

/**
 * The object `requirePolicy` takes: only its NAME and the ability's anonymous
 * flag matter — the guard evaluates BY NAME through the registered
 * `scoped-rbac` policy, so the check below is never called.
 */
const scopedRbacPolicy = {
  name: 'scoped-rbac',
  abilities: {
    'perm:invoices:read': (_principal: unknown, _target: unknown): boolean => false,
  },
};

/** The source an outage row runs on. */
function outageSource(kind: 'timeout' | 'failed' | 'limit'): {
  readonly kind: 'custom';
  readonly source: {
    readonly name: string;
    readonly grantsFor: () => Promise<readonly ScopedGrant[]>;
  };
} {
  if (kind === 'timeout') {
    return {
      kind: 'custom',
      source: { name: 'hang', grantsFor: () => new Promise<never>(() => {}) },
    };
  }
  if (kind === 'failed') {
    return {
      kind: 'custom',
      source: {
        name: 'db',
        grantsFor: () => Promise.reject(new Error('SELECT * FROM grants WHERE …')),
      },
    };
  }
  return {
    kind: 'custom',
    source: {
      name: 'many',
      grantsFor: () =>
        Promise.resolve([
          { role: 'viewer', scope: { type: 'tenant', id: 'acme' } },
          { role: 'viewer', scope: { type: 'tenant', id: 'acme' } },
        ]),
    },
  };
}

/**
 * Starts an app with a scoped guard route and a `requirePolicy` route. The
 * catalogue is fixed — `viewer` and `approver` — so the `approver` guard
 * route always passes the startup scan; the test supplies the `scopedRbac`
 * source under test.
 */
function startApp(
  scopedRbac: NonNullable<AuthPluginOptions['scopedRbac']>,
): Promise<IKernelApplication> {
  return startScopedApp({
    tenancy: true,
    auth: {
      rbac: {
        roles: {
          viewer: { permissions: ['invoices:read'] },
          approver: { permissions: ['invoices:approve'], inherits: ['viewer'] },
        },
      },
      scopedRbac,
    },
    routes: [
      { method: 'get', path: '/invoices', guard: requireScopedPermission('invoices:read') },
      { method: 'post', path: '/invoices/approve', guard: requireScopedRole('approver') },
      {
        method: 'get',
        path: '/policy',
        guard: requirePolicy(scopedRbacPolicy, 'perm:invoices:read', (ctx) => ({
          scope: scopeFromTenant()(ctx) ?? null,
          context: ctx,
        })),
      },
    ],
  });
}

describe('grant outage — the scoped guard answers 503 (M143l §3.8)', () => {
  it('a source that fails answers 503 with the Service Unavailable body', async () => {
    app = await startApp({ sources: [outageSource('failed')] });
    const denied = await call(app, '/invoices', { 'x-user': 'ann', ...TENANT });
    expect(denied.status).toBe(503);
    expect(denied.body).toMatchObject({
      error: 'Service Unavailable',
      detail: 'Authorization grants could not be resolved.',
    });
  });

  it('a source that times out answers 503 with the Service Unavailable body', async () => {
    app = await startApp({ sources: [outageSource('timeout')] });
    const denied = await call(app, '/invoices', { 'x-user': 'ann', ...TENANT });
    expect(denied.status).toBe(503);
    expect(denied.body).toMatchObject({
      error: 'Service Unavailable',
      detail: 'Authorization grants could not be resolved.',
    });
  });

  it('a source over the grant limit answers 503 with the Service Unavailable body', async () => {
    app = await startApp({ sources: [outageSource('limit')], maxGrantsPerPrincipal: 1 });
    const denied = await call(app, '/invoices', { 'x-user': 'ann', ...TENANT });
    expect(denied.status).toBe(503);
    expect(denied.body).toMatchObject({
      error: 'Service Unavailable',
      detail: 'Authorization grants could not be resolved.',
    });
  });

  it('the outage applies to a role guard too', async () => {
    app = await startApp({ sources: [outageSource('failed')] });
    const denied = await call(app, '/invoices/approve', { 'x-user': 'ann', ...TENANT }, 'POST');
    expect(denied.status).toBe(503);
    expect(denied.body).toMatchObject({
      error: 'Service Unavailable',
      detail: 'Authorization grants could not be resolved.',
    });
  });

  it('a denial that is application code keeps answering 403', async () => {
    app = await startApp({
      sources: [
        {
          kind: 'static',
          grants: [{ subject: 'ann', role: 'viewer', scope: { type: 'tenant', id: 'acme' } }],
        },
      ],
      inheritsFrom: () => Promise.reject(new Error('resolver down')),
    });
    const denied = await call(app, '/invoices', { 'x-user': 'ann', ...TENANT });
    expect(denied.status).toBe(403);
  });
});

describe('grant outage — a requirePolicy(scoped-rbac, …) route answers 503 (M143l §3.8)', () => {
  it('a failing grant source answers 503 with the Service Unavailable body', async () => {
    app = await startApp({ sources: [outageSource('failed')] });
    const denied = await call(app, '/policy', { 'x-user': 'ann', ...TENANT });
    expect(denied.status).toBe(503);
    expect(denied.body).toMatchObject({
      error: 'Service Unavailable',
      detail: 'Authorization grants could not be resolved.',
    });
  });

  it('a timing-out grant source answers 503 with the Service Unavailable body', async () => {
    app = await startApp({ sources: [outageSource('timeout')] });
    const denied = await call(app, '/policy', { 'x-user': 'ann', ...TENANT });
    expect(denied.status).toBe(503);
    expect(denied.body).toMatchObject({
      error: 'Service Unavailable',
      detail: 'Authorization grants could not be resolved.',
    });
  });
});

describe('grant outage — a healthy source answers as before (M143l §3.8)', () => {
  const healthy: NonNullable<AuthPluginOptions['scopedRbac']> = {
    sources: [
      {
        kind: 'static',
        grants: [
          { subject: 'ann', role: 'approver', scope: { type: 'tenant', id: 'acme' } },
          { subject: 'pat', role: 'viewer', scope: null },
        ],
      },
    ],
  };

  it('allows a held grant (200)', async () => {
    app = await startApp(healthy);
    expect(await status(app, '/invoices', { 'x-user': 'ann', ...TENANT })).toBe(200);
    expect(await status(app, '/policy', { 'x-user': 'ann', ...TENANT })).toBe(200);
  });

  it('refuses a missing grant with 403, and an anonymous request with 401', async () => {
    app = await startApp(healthy);
    expect(await status(app, '/invoices/approve', { 'x-user': 'pat', ...TENANT }, 'POST')).toBe(
      403,
    );
    expect(await status(app, '/invoices', TENANT)).toBe(401);
  });

  it('a stale grant-outage mark from a prior evaluation does not turn an unrelated denial into 503', async () => {
    // A prior evaluation — application middleware that called a scoped `can()`
    // directly during a grant-store timeout — left the mark on the request. A
    // later guard that denies for an UNRELATED reason (a healthy source, no
    // grant held) must answer `403`, not `503`: the mark is scoped to the
    // evaluation that sets it, and the guard clears any stale one before its
    // own evaluation.
    const guard = requireScopedPermission('invoices:read');
    const composite: MiddlewareFunction = async (ctx, next) => {
      ctx.state.set('auth-plugin:grant-outage', true);
      await guard(ctx, next);
    };
    app = await startScopedApp({
      tenancy: true,
      auth: {
        rbac: {
          roles: {
            viewer: { permissions: ['invoices:read'] },
            approver: { permissions: ['invoices:approve'], inherits: ['viewer'] },
          },
        },
        scopedRbac: healthy,
      },
      routes: [{ method: 'get', path: '/invoices', guard: composite }],
    });
    // `nobody` holds no grant in the scope: an unrelated `403`, not a `503`.
    const denied = await call(app, '/invoices', { 'x-user': 'nobody', ...TENANT });
    expect(denied.status).toBe(403);
  });
});

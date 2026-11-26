/**
 * The complete deny list (M110b plan §3.14), and what may reach a log.
 *
 * Every row plants canaries — in the scope id, the principal id and a
 * source's error message — and asserts the check denies, logs exactly one
 * record with the row's reason, and that no canary appears anywhere in any
 * record. The check never throws.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  HandlerResult,
  ILogger,
  IRequestContext,
  IResponse,
  IServiceRegistry,
  ScopeRef,
} from '@setu-ts/common';
import type { ScopedRbacOptions } from '../../../src/interfaces/index.ts';
import { PolicyService } from '../../../src/policies/policy-service.ts';
import { createScopedRbac } from '../../../src/scoped/scoped-policy.ts';
import { requireScopedRole } from '../../../src/scoped/scoped-guards.ts';
import { compileScopedRbac } from '../../../src/scoped/options.ts';
import {
  CATALOGUE,
  flush,
  manualTiming,
  principal,
  recordingLogger,
  requestContext,
  scopedHarness,
} from '../../fixtures/scoped.ts';
import type { ScopedHarness } from '../../fixtures/scoped.ts';

const SCOPE_CANARY = 'CANARY-SCOPE-7f3a';
const USER_CANARY = 'CANARY-USER-9b1c';
const MESSAGE_CANARY = 'CANARY-MESSAGE-4d2e';
const SCOPE: ScopeRef = { type: 'tenant', id: SCOPE_CANARY };

const failingSource = {
  kind: 'custom',
  source: {
    name: 'db',
    grantsFor: () =>
      Promise.reject(
        new Error(
          `SELECT * FROM grants WHERE subject = '${USER_CANARY}' AND scope = '${SCOPE_CANARY}' ${MESSAGE_CANARY}`,
        ),
      ),
  },
} as const;

const okSource = {
  kind: 'static',
  grants: [{ subject: USER_CANARY, role: 'viewer', scope: SCOPE }],
} as const;

interface Row {
  readonly name: string;
  readonly options: ScopedRbacOptions;
  readonly target: unknown;
  readonly reason: string;
}

const rows: readonly Row[] = [
  {
    name: 'an unresolved scope',
    options: { sources: [okSource] },
    target: { context: requestContext() },
    reason: 'scope-unresolved',
  },
  {
    name: 'an invalid scope',
    options: { sources: [okSource] },
    target: { scope: { type: 'Tenant', id: SCOPE_CANARY } },
    reason: 'scope-invalid',
  },
  {
    name: 'a non-object target',
    options: { sources: [okSource] },
    target: SCOPE_CANARY,
    reason: 'scope-invalid',
  },
  {
    name: 'a tenant mismatch',
    options: { sources: [okSource] },
    target: { scope: SCOPE, context: requestContext({ tenant: 'another' }) },
    reason: 'tenant-mismatch',
  },
  {
    name: 'a failing source',
    options: { sources: [failingSource] },
    target: { scope: SCOPE },
    reason: 'source-failed',
  },
  {
    name: 'a grant limit',
    options: { sources: [okSource, okSource], maxGrantsPerPrincipal: 1 },
    target: { scope: SCOPE },
    reason: 'grant-limit',
  },
  {
    name: 'a failing resolver',
    options: {
      sources: [okSource],
      inheritsFrom: () => Promise.reject(new Error(MESSAGE_CANARY + SCOPE_CANARY)),
    },
    target: { scope: SCOPE },
    reason: 'resolver-failed',
  },
  {
    name: 'a cyclic resolver',
    options: { sources: [okSource], inheritsFrom: (scope) => [scope] },
    target: { scope: SCOPE },
    reason: 'scope-cycle',
  },
  {
    name: 'a failing custom-role source',
    options: {
      sources: [
        {
          kind: 'static',
          grants: [{ subject: USER_CANARY, role: 'custom', scope: SCOPE }],
        },
      ],
      customRoles: { name: 'roles', rolesFor: () => Promise.reject(new Error(MESSAGE_CANARY)) },
    },
    target: { scope: SCOPE },
    reason: 'custom-roles-failed',
  },
];

function assertNoCanary(records: readonly unknown[]): void {
  const text = JSON.stringify(records);
  expect(text).not.toContain(SCOPE_CANARY);
  expect(text).not.toContain(USER_CANARY);
  expect(text).not.toContain(MESSAGE_CANARY);
}

describe('scoped evaluator — fail closed', () => {
  for (const row of rows) {
    it(`denies ${row.name}, logs one record with reason ${row.reason}, and no canary`, async () => {
      const scoped = scopedHarness(row.options);
      const allowed = await scoped.evaluator.allows(principal(USER_CANARY), row.target, {
        kind: 'permission',
        name: 'invoices:read',
      });
      expect(allowed).toBe(false);
      const denials = scoped.logger.records.filter(
        (r) => r.message === 'Scoped authorization denied',
      );
      expect(denials.length).toBe(1);
      expect(denials[0].fields).toMatchObject({ policy: 'scoped-rbac', reason: row.reason });
      assertNoCanary(scoped.logger.records);
    });
  }

  it('logs client-caused denials at warn and outages at error', async () => {
    const client = scopedHarness({ sources: [okSource] });
    await client.evaluator.allows(
      principal(),
      { context: requestContext() },
      {
        kind: 'role',
        name: 'viewer',
      },
    );
    expect(client.logger.records[0].level).toBe('warn');
    const outage = scopedHarness({ sources: [failingSource] });
    await outage.evaluator.allows(principal(), { scope: SCOPE }, { kind: 'role', name: 'viewer' });
    expect(outage.logger.records[0].level).toBe('error');
  });

  it('allows the same principal and scope once nothing fails — the rows deny for their reason', async () => {
    const scoped = scopedHarness({ sources: [okSource] });
    expect(
      await scoped.evaluator.allows(
        principal(USER_CANARY),
        { scope: SCOPE },
        {
          kind: 'permission',
          name: 'invoices:read',
        },
      ),
    ).toBe(true);
    expect(scoped.logger.records).toEqual([]);
  });

  it('never throws: an unexpected internal error denies as evaluation-failed', async () => {
    const scoped = scopedHarness({ sources: [okSource] });
    const hostile = {
      get scope(): never {
        throw new RangeError(SCOPE_CANARY);
      },
    };
    expect(
      await scoped.evaluator.allows(principal(), hostile, { kind: 'role', name: 'viewer' }),
    ).toBe(false);
    expect(scoped.logger.records[0].fields).toMatchObject({
      reason: 'evaluation-failed',
      errorName: 'RangeError',
    });
    assertNoCanary(scoped.logger.records);
  });

  it('labels a thrown non-identifier name without copying it', async () => {
    const scoped = scopedHarness({
      sources: [
        {
          kind: 'custom',
          source: {
            name: 'db',
            grantsFor: () => {
              const error = new Error('x');
              error.name = `Bad Name ${SCOPE_CANARY}`;
              return Promise.reject(error);
            },
          },
        },
      ],
    });
    await scoped.evaluator.allows(principal(), { scope: SCOPE }, { kind: 'role', name: 'viewer' });
    expect(scoped.logger.records[0].fields).toMatchObject({ errorName: '[object]' });
    assertNoCanary(scoped.logger.records);
  });

  it('labels a row-shaped rejection whose name is an identifier, so no id reaches a log', async () => {
    const scoped = scopedHarness({
      sources: [
        {
          kind: 'custom',
          source: { name: 'db', grantsFor: () => Promise.reject({ name: 'canaryPrincipalZ3k' }) },
        },
      ],
    });
    await scoped.evaluator.allows(principal(), { scope: SCOPE }, { kind: 'role', name: 'viewer' });
    expect(scoped.logger.records[0].fields).toMatchObject({ errorName: '[object]' });
    expect(JSON.stringify(scoped.logger.records)).not.toContain('canaryPrincipalZ3k');
  });

  it('keeps an error class name, library and platform ones included', async () => {
    for (const name of [
      'Error',
      'TypeError',
      'AbortError',
      'PrismaClientKnownRequestError',
      'MongoServerException',
    ]) {
      const scoped = scopedHarness({
        sources: [
          {
            kind: 'custom',
            source: {
              name: 'db',
              grantsFor: () => {
                const error = new Error('x');
                error.name = name;
                return Promise.reject(error);
              },
            },
          },
        ],
      });
      await scoped.evaluator.allows(
        principal(),
        { scope: SCOPE },
        {
          kind: 'role',
          name: 'viewer',
        },
      );
      expect(scoped.logger.records[0].fields).toMatchObject({ errorName: name });
    }
  });

  it('keeps the deny when the logger itself throws', async () => {
    const config = compileScopedRbac({ sources: [failingSource] }, CATALOGUE, true);
    const throwing = recordingLogger();
    const broken: ILogger = {
      ...throwing,
      error: () => {
        throw new Error('transport down');
      },
    };
    const scoped = createScopedRbac(config, manualTiming(), () => broken);
    scoped.resolver.bind({} as never);
    expect(
      await scoped.evaluator.allows(
        principal(),
        { scope: SCOPE },
        {
          kind: 'role',
          name: 'viewer',
        },
      ),
    ).toBe(false);
  });

  it('reports the dropped-entry count without the entries', async () => {
    const scoped = scopedHarness({
      sources: [
        {
          kind: 'custom',
          source: {
            name: 'db',
            grantsFor: () => Promise.resolve([{ role: SCOPE_CANARY }] as never),
          },
        },
      ],
    });
    await scoped.evaluator.allows(principal(), { scope: SCOPE }, { kind: 'role', name: 'viewer' });
    expect(scoped.logger.records[0]).toMatchObject({
      level: 'warn',
      message: 'Scoped authorization ignored invalid entries',
      fields: { policy: 'scoped-rbac', kind: 'grants', count: 1 },
    });
    assertNoCanary(scoped.logger.records);
  });
});

/**
 * The grant-outage side channel (M143l §3.8, D8): a grant source that cannot
 * answer is an outage, and the scoped guards answer it `503`, never `403`.
 * `can()` still returns its documented boolean `false` in every case, and the
 * reason is still reported at `error` level with the unchanged fields.
 */
const GRANT_OUTAGE_KEY = 'auth-plugin:grant-outage';

const hangingSource = {
  kind: 'custom',
  source: { name: 'hang', grantsFor: () => new Promise<never>(() => {}) },
} as const;

const customRoleSource = {
  name: 'roles',
  rolesFor: () => Promise.reject(new Error(MESSAGE_CANARY)),
} as const;

interface OutageRow {
  readonly name: string;
  readonly options: ScopedRbacOptions;
  readonly target: unknown;
  readonly reason: string;
}

/** The three outage rows: the source cannot answer at all. */
const OUTAGE_ROWS: readonly OutageRow[] = [
  {
    name: 'a source that fails',
    options: { sources: [failingSource] },
    target: { scope: SCOPE, context: requestContext({ tenant: SCOPE_CANARY }) },
    reason: 'source-failed',
  },
  {
    name: 'a source that times out',
    options: { sources: [hangingSource] },
    target: { scope: SCOPE, context: requestContext({ tenant: SCOPE_CANARY }) },
    reason: 'source-timeout',
  },
  {
    name: 'a source over the grant limit',
    options: { sources: [okSource, okSource], maxGrantsPerPrincipal: 1 },
    target: { scope: SCOPE, context: requestContext({ tenant: SCOPE_CANARY }) },
    reason: 'grant-limit',
  },
];

/** The non-outage rows: application code, not a backend — they keep `403`. */
const NOT_OUTAGE_ROWS: readonly OutageRow[] = [
  {
    name: 'a failing resolver',
    options: {
      sources: [okSource],
      inheritsFrom: () => Promise.reject(new Error(MESSAGE_CANARY + SCOPE_CANARY)),
    },
    target: { scope: SCOPE, context: requestContext({ tenant: SCOPE_CANARY }) },
    reason: 'resolver-failed',
  },
  {
    name: 'a failing custom-role source',
    options: {
      sources: [
        {
          kind: 'static',
          grants: [{ subject: USER_CANARY, role: 'custom', scope: SCOPE }],
        },
      ],
      customRoles: customRoleSource,
    },
    target: { scope: SCOPE, context: requestContext({ tenant: SCOPE_CANARY }) },
    reason: 'custom-roles-failed',
  },
  {
    name: 'an evaluation that throws',
    options: { sources: [okSource] },
    target: {
      get scope(): never {
        throw new RangeError(SCOPE_CANARY);
      },
      context: requestContext({ tenant: 'acme' }),
    },
    reason: 'evaluation-failed',
  },
];

/**
 * A guard harness over the REAL policy service and scoped policy, with a
 * recording response — the same shape `scoped-guards.test.ts` uses.
 */
interface GuardHarness {
  readonly ctx: IRequestContext;
  readonly recorded: { status: number };
}

function guardHarness(
  scoped: ScopedHarness,
  options: { tenant?: string } = { tenant: SCOPE_CANARY },
): GuardHarness {
  const service = new PolicyService(() => undefined);
  service.define(scoped.policy);
  const recorded = { status: 0 };
  const response = {
    status(code: number) {
      recorded.status = code;
      return response;
    },
    json() {
      return {} as HandlerResult;
    },
  } as unknown as IResponse;
  const services = {
    has: (token: string) => token === CAPABILITIES.AUTHORIZATION_POLICIES,
    get: () => service,
  } as unknown as IServiceRegistry;
  const ctx = {
    request: {
      user: principal(USER_CANARY),
      ...(options.tenant === undefined ? {} : { tenant: { id: options.tenant } }),
    },
    response,
    services,
    state: new Map<string, unknown>(),
    params: {},
  } as unknown as IRequestContext;
  return { ctx, recorded };
}

async function runGuard(
  guard: ReturnType<typeof requireScopedRole>,
  harness: GuardHarness,
): Promise<boolean> {
  let nextRan = false;
  await guard(harness.ctx, () => {
    nextRan = true;
    return Promise.resolve();
  });
  return nextRan;
}

describe('scoped evaluator — grant outage (M143l §3.8)', () => {
  for (const row of OUTAGE_ROWS) {
    it(`an outage (${row.name}) sets the grant-outage key on the evaluated context`, async () => {
      const scoped = scopedHarness(row.options);
      if (row.reason === 'source-timeout') {
        const pending = scoped.evaluator.allows(principal(USER_CANARY), row.target, {
          kind: 'permission',
          name: 'invoices:read',
        });
        await flush();
        scoped.timing.advance(3_000);
        expect(await pending).toBe(false);
      } else {
        expect(
          await scoped.evaluator.allows(principal(USER_CANARY), row.target, {
            kind: 'permission',
            name: 'invoices:read',
          }),
        ).toBe(false);
      }
      const context = (row.target as { readonly context?: IRequestContext }).context;
      expect(context).toBeDefined();
      expect(context?.state.get(GRANT_OUTAGE_KEY)).toBe(true);
      // The reason is still reported at error level, with the unchanged fields.
      const denials = scoped.logger.records.filter(
        (record) => record.message === 'Scoped authorization denied',
      );
      expect(denials.length).toBe(1);
      expect(denials[0].level).toBe('error');
      expect(denials[0].fields).toMatchObject({ policy: 'scoped-rbac', reason: row.reason });
      assertNoCanary(scoped.logger.records);
    });

    it(`an outage (${row.name}) denies through can() with false and the guard answers 503`, async () => {
      const scoped = scopedHarness(row.options);
      const service = new PolicyService(() => undefined);
      service.define(scoped.policy);
      const harness = guardHarness(scoped);
      const pending = service.can(principal(USER_CANARY), 'scoped-rbac', 'perm:invoices:read', {
        scope: SCOPE,
        context: harness.ctx,
      });
      if (row.reason === 'source-timeout') {
        // The manual clock only moves when told to — fire the deadline.
        await flush();
        scoped.timing.advance(3_000);
      }
      expect(await pending).toBe(false);
      expect(harness.ctx.state.get(GRANT_OUTAGE_KEY)).toBe(true);
      expect(await runGuard(requireScopedRole('viewer'), harness)).toBe(false);
      expect(harness.recorded.status).toBe(503);
    });
  }

  for (const row of NOT_OUTAGE_ROWS) {
    it(`a non-outage denial (${row.name}) sets no key, can() denies, and reports at error`, async () => {
      const scoped = scopedHarness(row.options);
      const service = new PolicyService(() => undefined);
      service.define(scoped.policy);
      const can = await service.can(
        principal(USER_CANARY),
        'scoped-rbac',
        'perm:invoices:read',
        row.target,
      );
      expect(can).toBe(false);
      const context = (row.target as { readonly context?: IRequestContext }).context;
      expect(context?.state.get(GRANT_OUTAGE_KEY)).toBeUndefined();
      // The reason is still reported, at the unchanged level and fields.
      const denials = scoped.logger.records.filter(
        (record) => record.message === 'Scoped authorization denied',
      );
      expect(denials.length).toBe(1);
      expect(denials[0].level).toBe('error');
      expect(denials[0].fields).toMatchObject({ policy: 'scoped-rbac', reason: row.reason });
      assertNoCanary(scoped.logger.records);
    });
  }

  // The two rows whose denial the guard's OWN check reproduces (its scope
  // resolves, then the resolver or the custom-role source fails). The
  // `evaluation-failed` row's throw lives in the target, which only `can()`
  // receives — its guard check would succeed, so it is covered by the `can()`
  // test above: the key is never set, so the guard keeps its `403`.
  const GUARD_403_ROWS: readonly OutageRow[] = NOT_OUTAGE_ROWS.filter((row) =>
    ['resolver-failed', 'custom-roles-failed'].includes(row.reason),
  );
  for (const row of GUARD_403_ROWS) {
    it(`a non-outage denial (${row.name}) through the guard answers 403`, async () => {
      const scoped = scopedHarness(row.options);
      const service = new PolicyService(() => undefined);
      service.define(scoped.policy);
      const harness = guardHarness(scoped);
      expect(await runGuard(requireScopedRole('viewer'), harness)).toBe(false);
      expect(harness.ctx.state.get(GRANT_OUTAGE_KEY)).toBeUndefined();
      expect(harness.recorded.status).toBe(403);
    });
  }

  it('an allowed check sets no key', async () => {
    const scoped = scopedHarness({ sources: [okSource] });
    const context = requestContext({ tenant: SCOPE_CANARY });
    expect(
      await scoped.evaluator.allows(
        principal(USER_CANARY),
        { scope: SCOPE, context },
        { kind: 'permission', name: 'invoices:read' },
      ),
    ).toBe(true);
    expect(context.state.get(GRANT_OUTAGE_KEY)).toBeUndefined();
    expect(scoped.logger.records).toEqual([]);
  });

  it('a client-caused denial (warn level) sets no key', async () => {
    const scoped = scopedHarness({ sources: [okSource] });
    const context = requestContext();
    expect(
      await scoped.evaluator.allows(principal(), { context }, { kind: 'role', name: 'viewer' }),
    ).toBe(false);
    expect(context.state.get(GRANT_OUTAGE_KEY)).toBeUndefined();
    expect(scoped.logger.records[0].level).toBe('warn');
  });
});

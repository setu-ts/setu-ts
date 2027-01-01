import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { AccountFlowCallOptions, IAccountFlows, ILogger, IPlugin } from '@setu-ts/common';
import { AccountFlowConfigurationError } from '../../src/index.ts';
import type { AccountDirectory, AccountRecord, AccountScope } from '../../src/index.ts';
import { buildAccountApp, linkOf, tokenOf } from '../fixtures/account-app.ts';
import type { AccountApp } from '../fixtures/account-app.ts';

let built: AccountApp | undefined;

afterEach(async () => {
  await built?.app.stop();
  built = undefined;
});

interface TenantUser {
  tenant: string;
  id: string;
  email: string;
  emailVerified: boolean;
  passwordHash: string | null;
  version: number;
}

/** How a directory treats the scope it is handed. */
type ScopeUse = 'exact' | 'ignored' | 'case-insensitive';

/** Per-tenant accounts in which two tenants hold the same id and the same address. */
class TenantDirectory implements AccountDirectory {
  readonly users: TenantUser[] = ['acme', 'globex'].map((tenant) => ({
    tenant,
    id: 'u1',
    email: 'sam@example.com',
    emailVerified: false,
    passwordHash: `hash-of-${tenant}`,
    version: 1,
  }));
  readonly scopes: AccountScope[] = [];
  use: ScopeUse = 'exact';
  /** Leaves `tenant` off the records it returns. */
  omitTenant = false;

  #matches(user: TenantUser, scope: AccountScope): boolean {
    this.scopes.push(scope);
    if (this.use === 'ignored') return true;
    if (this.use === 'case-insensitive')
      return user.tenant.toLowerCase() === scope.tenantId?.toLowerCase();
    return user.tenant === scope.tenantId;
  }
  #record(user: TenantUser | undefined): AccountRecord | null {
    if (user === undefined) return null;
    const { id, email, emailVerified, passwordHash, tenant } = user;
    return {
      id,
      email,
      emailVerified,
      passwordHash,
      claims: { tenant },
      ...(this.omitTenant ? {} : { tenantId: tenant }),
    };
  }
  findByEmail(email: string, scope: AccountScope): Promise<AccountRecord | null> {
    return Promise.resolve(
      this.#record(this.users.find((u) => u.email === email && this.#matches(u, scope))),
    );
  }
  findById(id: string, scope: AccountScope): Promise<AccountRecord | null> {
    return Promise.resolve(
      this.#record(this.users.find((u) => u.id === id && this.#matches(u, scope))),
    );
  }
  setPasswordHash(
    id: string,
    hash: string,
    condition: { readonly expectedHash: string | null; readonly expectedEmail: string },
    scope: AccountScope,
  ): Promise<boolean> {
    const user = this.users.find(
      (u) =>
        u.id === id &&
        this.#matches(u, scope) &&
        u.passwordHash === condition.expectedHash &&
        u.email === condition.expectedEmail,
    );
    if (user === undefined) return Promise.resolve(false);
    user.passwordHash = hash;
    user.version++;
    return Promise.resolve(true);
  }
  markEmailVerified(id: string, email: string, scope: AccountScope): Promise<boolean> {
    const user = this.users.find(
      (u) => u.id === id && u.email === email && this.#matches(u, scope),
    );
    if (user === undefined) return Promise.resolve(false);
    user.emailVerified = true;
    return Promise.resolve(true);
  }
  of(tenant: string): TenantUser {
    return this.users.find((u) => u.tenant === tenant)!;
  }
}

const multiTenancy: IPlugin = {
  name: 'fake-multi-tenancy',
  version: '1.0.0',
  provides: [CAPABILITIES.MULTI_TENANCY],
  register(ctx) {
    ctx.services.register(CAPABILITIES.MULTI_TENANCY, {} as never);
  },
};

interface Harness {
  readonly flows: IAccountFlows;
  readonly directory: TenantDirectory;
  readonly app: AccountApp;
  readonly lines: string[];
}

async function build(
  options: {
    readonly tenancy?: boolean;
    readonly link?: (t: string, s: AccountScope) => string;
  } = {},
): Promise<Harness> {
  const directory = new TenantDirectory();
  const lines: string[] = [];
  const log = (message: string, meta?: unknown): void => {
    lines.push(`${message} ${JSON.stringify(meta ?? null)}`);
  };
  const logger = {
    fatal: log,
    error: log,
    warn: log,
    info: () => {},
    debug: () => {},
    trace: () => {},
    child() {
      return this;
    },
  } as unknown as ILogger;
  built = await buildAccountApp({
    logger,
    plugins: options.tenancy === false ? [] : [multiTenancy],
    accounts: {
      directory,
      passwordReset: { link: options.link ?? ((t) => `https://app.test/reset?token=${t}`) },
    },
    auth: {
      signIn: {
        providers: [],
        // Finds the user by tenant and id: the id alone names two people.
        sessionStamp: (principal) => {
          const user = directory.users.find(
            (u) => u.id === principal.id && u.tenant === principal.claims?.['tenant'],
          );
          return user === undefined ? null : String(user.version);
        },
      },
    },
  });
  return {
    flows: built.app.services.get(CAPABILITIES.ACCOUNT_FLOWS),
    directory,
    app: built,
    lines,
  };
}

async function resetTokenFor(h: Harness, tenant: string): Promise<string> {
  const before = h.app.mailer.sent.length;
  await h.flows.requestPasswordReset('sam@example.com', { tenantId: tenant });
  await vi.waitFor(() => expect(h.app.mailer.sent).toHaveLength(before + 1));
  return tokenOf(linkOf(h.app.mailer.sent[before]!));
}

describe('account flows with accounts per tenant', () => {
  it("resets only the named tenant's account when two tenants share an id and an address", async () => {
    const h = await build();
    const token = await resetTokenFor(h, 'globex');
    expect(await h.flows.resetPassword(token, 'n3w password', { tenantId: 'globex' })).toEqual({
      status: 'reset',
      userId: 'u1',
    });
    expect(h.directory.of('acme').passwordHash).toBe('hash-of-acme');
    expect(h.directory.of('globex').passwordHash).not.toBe('hash-of-globex');
    // Every directory call was told the tenant.
    expect(h.directory.scopes.every((scope) => scope.tenantId === 'globex')).toBe(true);
  });

  it.each<[string, AccountFlowCallOptions]>([
    ['another tenant', { tenantId: 'acme' }],
    ['no tenant', { tenantId: null }],
    ['the tenant in another case', { tenantId: 'GLOBEX' }],
    ['an empty tenant', { tenantId: '' }],
    ['a tenant that is not a string', { tenantId: 7 as unknown as string }],
    ['a tenant that is not well-formed text', { tenantId: 'globex\uD800' }],
  ])('refuses a token of one tenant for %s', async (_name, options) => {
    const h = await build();
    // Identical state in both tenants, so only the binding can tell the tokens apart.
    h.directory.of('acme').passwordHash = 'same';
    h.directory.of('globex').passwordHash = 'same';
    const reset = await resetTokenFor(h, 'globex');
    expect(await h.flows.resetPassword(reset, 'n3w password', options)).toEqual({
      status: 'invalid',
    });
    expect(await h.flows.sendEmailVerification('u1', { tenantId: 'globex' })).toBe('sent');
    const verify = tokenOf(linkOf(h.app.mailer.sent[1]!));
    expect(await h.flows.verifyEmail(verify, options)).toEqual({ status: 'invalid' });
    expect(h.directory.users.map((u) => [u.passwordHash, u.emailVerified])).toEqual([
      ['same', false],
      ['same', false],
    ]);
    // The tokens themselves were good.
    expect(await h.flows.verifyEmail(verify, { tenantId: 'globex' })).toEqual({
      status: 'verified',
      userId: 'u1',
    });
  });

  it.each<[string, AccountFlowCallOptions | undefined]>([
    ['no options', undefined],
    ['no tenant', {}],
    ['an undefined tenant', { tenantId: undefined } as unknown as AccountFlowCallOptions],
  ])('refuses %s while multi-tenancy is registered, before any lookup', async (_name, options) => {
    const h = await build();
    const calls = [
      () => h.flows.requestPasswordReset('sam@example.com', options),
      () => h.flows.requestPasswordReset('nobody@example.com', options),
      () => h.flows.resetPassword('token', 'n3w password', options),
      () => h.flows.sendEmailVerification('u1', options),
      () => h.flows.verifyEmail('token', options),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toThrow(AccountFlowConfigurationError);
      await expect(call()).rejects.toThrow(/must state its tenant/);
    }
    expect(h.directory.scopes).toEqual([]);
  });

  it('refuses a malformed tenant by name when issuing', async () => {
    const h = await build();
    for (const tenant of ['', 'x\uD800', 7 as unknown as string]) {
      await expect(
        h.flows.requestPasswordReset('sam@example.com', { tenantId: tenant }),
      ).rejects.toThrow(RangeError);
      await expect(h.flows.sendEmailVerification('u1', { tenantId: tenant })).rejects.toThrow(
        RangeError,
      );
    }
    expect(h.directory.scopes).toEqual([]);
  });

  it.each<[ScopeUse, string]>([
    ['ignored', 'globex'],
    ['case-insensitive', 'ACME'],
  ])('does not act on a foreign record from a directory whose scope is %s', async (use, tenant) => {
    const h = await build();
    h.directory.use = use;
    // The lookup answers acme's record; the call named another tenant.
    expect(await h.flows.sendEmailVerification('u1', { tenantId: tenant })).toBe('unknown-account');
    await h.flows.requestPasswordReset('sam@example.com', { tenantId: tenant });
    await h.app.app.services.get(CAPABILITIES.ACCOUNT_FLOWS).requestPasswordReset('x@y.z', {
      tenantId: tenant,
    });
    // Stopping waits for the detached deliveries, so a mail still on its way counts.
    await h.app.app.stop();
    expect(h.directory.scopes.length).toBeGreaterThan(1);
    expect(h.app.mailer.sent).toEqual([]);
    expect(h.lines).toEqual([]);
  });

  it('reports records without a tenant, and never tells a redeemer that the id exists', async () => {
    const h = await build();
    const token = await resetTokenFor(h, 'acme');
    h.directory.omitTenant = true;
    await expect(h.flows.sendEmailVerification('u1', { tenantId: 'acme' })).rejects.toThrow(
      /return `tenantId` on every record/,
    );
    expect(await h.flows.resetPassword(token, 'n3w password', { tenantId: 'acme' })).toEqual({
      status: 'invalid',
    });
    expect(await h.flows.verifyEmail(token, { tenantId: 'acme' })).toEqual({ status: 'invalid' });
    await h.flows.requestPasswordReset('sam@example.com', { tenantId: 'acme' });
    await vi.waitFor(() => expect(h.lines).toHaveLength(3));
    expect(new Set(h.lines).size).toBe(1);
    expect(h.lines[0]).toContain('"stage":"configuration"');
    expect(h.lines[0]).not.toContain('passwordReset.link');
    expect(h.lines[0]).not.toContain('sam@');
    expect(h.app.mailer.sent).toHaveLength(1);
  });

  it('refuses a tenant account for a call that states none, with or without multi-tenancy', async () => {
    for (const tenancy of [true, false]) {
      const h = await build({ tenancy });
      h.directory.use = 'ignored';
      await expect(h.flows.sendEmailVerification('u1', { tenantId: null })).rejects.toThrow(
        AccountFlowConfigurationError,
      );
      await built?.app.stop();
      built = undefined;
    }
  });

  it('answers invalid when the account is gone after the password was written', async () => {
    const h = await build();
    const token = await resetTokenFor(h, 'acme');
    const write = h.directory.setPasswordHash.bind(h.directory);
    h.directory.setPasswordHash = async (...args) => {
      const written = await write(...args);
      h.directory.users.splice(0, 1);
      return written;
    };
    expect(await h.flows.resetPassword(token, 'n3w password', { tenantId: 'acme' })).toEqual({
      status: 'invalid',
    });
  });

  it('hands the tenant to the link callback', async () => {
    const h = await build({
      link: (token, scope) => `https://app.test/${scope.tenantId}/reset?token=${token}`,
    });
    await resetTokenFor(h, 'globex');
    expect(linkOf(h.app.mailer.sent[0]!)).toContain('https://app.test/globex/reset');
  });
});

it('refuses the obsolete call option before looking up an account', async () => {
  const h = await build({ tenancy: false });
  const options = { tenant: null } as unknown as AccountFlowCallOptions;
  const inherited = Object.create({ tenant: 'acme' }) as AccountFlowCallOptions;
  for (const call of [
    () => h.flows.requestPasswordReset('sam@example.com', options),
    () => h.flows.sendEmailVerification('u1', options),
    () => h.flows.resetPassword('token', 'new password', options),
    () => h.flows.verifyEmail('token', options),
    () => h.flows.verifyEmail('token', inherited),
  ]) {
    await expect(call()).rejects.toThrow(/tenant.*tenantId/);
  }
  expect(h.directory.scopes).toEqual([]);
  expect(h.app.mailer.sent).toEqual([]);
});

it('hands the directory an immutable scope with only tenantId', async () => {
  const h = await build({ tenancy: false });
  h.directory.use = 'ignored';
  h.directory.omitTenant = true;
  expect(await h.flows.sendEmailVerification('u1', { tenantId: null })).toBe('sent');
  expect(h.directory.scopes[0]).toStrictEqual({ tenantId: null });
  expect(Reflect.set(h.directory.scopes[0]!, 'tenant', null)).toBe(false);
});

it("leaves a `tenant` field of the application's own on a record alone", async () => {
  const h = await build({ tenancy: false });
  h.directory.use = 'ignored';
  h.directory.omitTenant = true;
  const findById = h.directory.findById.bind(h.directory);
  h.directory.findById = async (id, scope) => {
    const record = await findById(id, scope);
    return record === null ? null : { ...record, tenant: { id: 'acme', name: 'Acme' } };
  };

  expect(await h.flows.sendEmailVerification('u1', { tenantId: null })).toBe('sent');
  // It never stands in for `tenantId`: a call that names a tenant still needs that.
  await expect(h.flows.sendEmailVerification('u1', { tenantId: 'acme' })).rejects.toThrow(
    /return `tenantId` on every record/,
  );
  expect(h.app.mailer.sent).toHaveLength(1);
});

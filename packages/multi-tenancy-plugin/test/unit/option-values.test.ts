/**
 * Option values of the multi-tenancy plugin. Every option of every options
 * interface is refused, through the plugin and through the exported class or
 * middleware in front of it, for each value the shared fixture refuses for its
 * kind, and its control values construct through every entry point.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { none, some } from '@setu-ts/common';
import type { ITenant, Option } from '@setu-ts/common';
import type { ILogger, IPluginContext, ITenantRegistry } from '@setu-ts/common';
import {
  ColumnPerTenant,
  DatabasePerTenant,
  HeaderResolver,
  JwtResolver,
  MemoryTenantDataStore,
  MultiTenancyPlugin,
  PathResolver,
  SchemaPerTenant,
  SubdomainResolver,
  tenantMiddleware,
} from '../../src/index.ts';
import { MultiTenancyService } from '../../src/services/multi-tenancy-service.ts';
import type {
  HeaderResolverOptions,
  JwtResolverOptions,
  MemoryTenantDataStoreOptions,
  MultiTenancyPluginOptions,
  PathResolverOptions,
  SubdomainResolverOptions,
  TenantCacheOptions,
  TenantRegistryCacheOptions,
} from '../../src/index.ts';
import { createFakeRequest } from '../fixtures/fake-request.ts';
import { ODD_VALUE_MARKER, refusedValues } from '../../../common/test/fixtures/odd-values.ts';

type Kind = 'boolean' | 'oneOf' | 'text' | 'number' | 'func' | 'pathPatterns';

/** What is checked for one option. */
interface Case {
  readonly kind: Kind;
  /** Labels of odd values this option accepts besides the ones its kind accepts. */
  readonly accept?: readonly string[];
  /** Values that construct through every entry point. */
  readonly controls: readonly unknown[];
  /** Further values that every entry point refuses. */
  readonly refused?: readonly unknown[];
  /** The refusal names the received value. */
  readonly echoes?: boolean;
}

/** An option that no check of this package covers, and why. */
interface Skipped {
  readonly skip: string;
}

type Entry = Case | Skipped;

/** Builds every entry point of one options interface with `option` set to `value`. */
type EntryPoints = (option: string, value: unknown) => Array<() => unknown>;

/** The message of a refusal, or `undefined` when nothing was thrown. */
function refusal(build: () => unknown): string | undefined {
  try {
    build();
    return undefined;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return error.message;
  }
}

/** The fixture's rejecting promise must not surface as an unhandled rejection. */
function settle(value: unknown): void {
  if (value instanceof Promise) void value.catch(() => undefined);
}

/** Declares the cases of every option of one options interface. */
function declareOptions(
  subject: string,
  cases: Readonly<Record<string, Entry>>,
  entryPoints: EntryPoints,
): void {
  describe(subject, () => {
    for (const [option, entry] of Object.entries(cases)) {
      describe(option, () => {
        if ('skip' in entry) {
          it.skip(`is not checked: ${entry.skip}`, () => undefined);
          return;
        }
        const refuses = (value: unknown): void => {
          settle(value);
          const messages = entryPoints(option, value).map(refusal);
          // The same wrong value meets the same refusal through every entry point.
          for (const message of messages.slice(1)) expect(message).toBe(messages[0]);
          expect(messages[0]).toContain(option);
          if (entry.echoes !== true) expect(messages[0]).not.toContain(ODD_VALUE_MARKER);
        };
        for (const { label, make } of refusedValues(entry.kind, entry.accept ?? [])) {
          it(`refuses ${label} through every entry point`, () => refuses(make()));
        }
        for (const value of entry.refused ?? []) {
          it(`refuses ${JSON.stringify(value)} through every entry point`, () => refuses(value));
        }
        it('accepts its control values through every entry point', () => {
          for (const value of entry.controls) {
            for (const build of entryPoints(option, value)) expect(build).not.toThrow();
          }
        });
      });
    }
  });
}

/** A logger that records what it is given at each level. */
function recordingLogger(): ILogger & {
  readonly warns: string[];
  readonly debugs: string[];
} {
  const warns: string[] = [];
  const debugs: string[] = [];
  const logger = {
    level: 'warn' as const,
    warn: (message: string): void => {
      warns.push(message);
    },
    debug: (message: string): void => {
      debugs.push(message);
    },
    info: (): void => undefined,
    error: (): void => undefined,
    fatal: (): void => undefined,
    trace: (): void => undefined,
    child: (): ILogger => logger,
  };
  return { ...logger, warns, debugs };
}

/** A plugin context good enough to reach the checks that run in `register()`. */
function registerContext(): IPluginContext {
  const services = new Map<string, unknown>();
  const logger = recordingLogger();
  return {
    services: {
      has: (token: string): boolean => services.has(token),
      get: <T>(token: string): T => services.get(token) as T,
      register: (token: string, service: unknown): void => {
        services.set(token, service);
      },
    },
    middleware: { add: (): void => undefined },
    health: { register: (): void => undefined },
    lifecycle: { onInit: (): void => undefined, onClose: (): void => undefined },
    runtime: { uuid: (): string => 'u', hrtime: (): number => 0, platform: (): string => 'node' },
    logger,
  } as unknown as IPluginContext;
}

/** The plugin, built and registered with `option` set to `value`. */
function pluginAtRegister(base: MultiTenancyPluginOptions): EntryPoints {
  return (option, value): Array<() => unknown> => [
    (): void => register({ ...base, [option]: value } as never),
  ];
}

/** Builds the plugin and runs `register()`; a returned promise is only settled. */
function register(options: MultiTenancyPluginOptions): void {
  const result = MultiTenancyPlugin(options).register(registerContext());
  if (result instanceof Promise) void result.catch(() => undefined);
}

/** The plugin, registered with its nested `block` holding `option` set to `value`. */
function registerNested(block: string, base: MultiTenancyPluginOptions): EntryPoints {
  return (option, value): Array<() => unknown> => [
    (): void => register({ ...base, [block]: { [option]: value } } as never),
  ];
}

/** The plugin, built with its nested `block` holding `option` set to `value`. */
function pluginNested(
  block: string,
  seed: Readonly<Record<string, unknown>> = {},
  extra: MultiTenancyPluginOptions = { resolver: 'header' },
): (option: string, value: unknown) => () => unknown {
  return (option, value): (() => unknown) =>
    (): unknown =>
      MultiTenancyPlugin({ ...extra, [block]: { ...seed, [option]: value } } as never);
}

/** A nested options object: the exported class in front of it, then the plugin. */
function nested(
  block: string,
  build: (options: never) => unknown,
  seed: Readonly<Record<string, unknown>> = {},
  extra: MultiTenancyPluginOptions = { resolver: 'header' },
): EntryPoints {
  const viaPlugin = pluginNested(block, seed, extra);
  return (option, value): Array<() => unknown> => [
    (): unknown => build({ ...seed, [option]: value } as never),
    viaPlugin(option, value),
  ];
}

const registry = {
  lookup: (id: string): Promise<unknown> => Promise.resolve(id === 'acme' ? some({ id }) : none()),
};

const OPTIONS_OBJECT =
  'an options object whose members are checked one by one; a value that is no object at all needs checks.object';

describe('MultiTenancyPluginOptions', () => {
  declareOptions(
    'MultiTenancyPluginOptions',
    {
      resolver: {
        kind: 'oneOf',
        controls: [
          'subdomain',
          'header',
          new HeaderResolver(),
          [new HeaderResolver(), new PathResolver()],
        ],
        echoes: true,
      },
      subdomain: { skip: OPTIONS_OBJECT },
      header: { skip: OPTIONS_OBJECT },
      path: { skip: OPTIONS_OBJECT },
      jwt: { skip: OPTIONS_OBJECT },
      database: {
        kind: 'oneOf',
        accept: ['undefined'],
        controls: [
          'column-per-tenant',
          'schema-per-tenant',
          'database-per-tenant',
          new ColumnPerTenant(),
          { kind: 'schema', resolveSchema: (id: string): string => `s_${id}` },
        ],
        refused: [
          { kind: 'column' },
          { kind: 'schema' },
          { kind: 'other', resolveSchema: (): string => 'x' },
          { resolveSchema: (): string => 'x' },
        ],
      },
      dataStore: {
        kind: 'func',
        accept: [
          'undefined',
          'empty record',
          'class instance',
          'marked record',
          'marked invalid key',
        ],
        controls: [
          new MemoryTenantDataStore(),
          (): MemoryTenantDataStore => new MemoryTenantDataStore(),
        ],
      },
      cache: { skip: OPTIONS_OBJECT },
      required: { kind: 'boolean', accept: ['undefined'], controls: [true, false] },
      rejectionStatus: {
        kind: 'number',
        accept: ['undefined'],
        controls: [400, 422, 499],
        refused: [399, 500, 404.5],
      },
      middlewarePriority: {
        kind: 'number',
        accept: ['undefined'],
        controls: [40, 310, 1.5],
      },
      exclude: {
        kind: 'pathPatterns',
        accept: ['undefined'],
        controls: [['/public', /^\/internal/]],
      },
      tenants: {
        kind: 'oneOf',
        accept: ['undefined', 'function', 'marked list'],
        controls: [['acme'], registry, (): object => registry],
        echoes: true,
      },
      unknownTenantStatus: {
        kind: 'number',
        accept: ['undefined'],
        controls: [400, 403, 404, 499],
        refused: [399, 500, 404.5],
      },
      tenantCache: {
        skip: `${OPTIONS_OBJECT}; a list or a class instance is read as an empty object`,
      },
    } satisfies Record<keyof Required<MultiTenancyPluginOptions>, Entry>,
    // The options read in `register()` need a resolvable chain and a registry
    // beside them; the rest is refused when the plugin is constructed.
    pluginAtRegister({ resolver: 'header', tenants: ['acme'] }),
  );

  const uncached: ITenantRegistry = {
    lookup: (): Promise<Option<ITenant>> => Promise.resolve(none()),
  };
  declareOptions(
    'TenantRegistryCacheOptions',
    {
      ttlMs: { kind: 'number', accept: ['undefined'], controls: [0, 30_000] },
      maxEntries: { kind: 'number', accept: ['undefined'], controls: [1, 1_000], refused: [0] },
      maxBytes: { kind: 'number', accept: ['undefined'], controls: [1, 1_048_576], refused: [0] },
    } satisfies Record<keyof Required<TenantRegistryCacheOptions>, Entry>,
    registerNested('tenantCache', { resolver: 'header', tenants: uncached }),
  );
});

describe('resolver options', () => {
  declareOptions(
    'SubdomainResolverOptions',
    {
      baseDomain: {
        kind: 'text',
        accept: ['undefined'],
        controls: ['example.com', 'Example.COM'],
        refused: ['.example.com'],
      },
    } satisfies Record<keyof Required<SubdomainResolverOptions>, Entry>,
    nested(
      'subdomain',
      (options): SubdomainResolver => new SubdomainResolver(options),
      {},
      { resolver: 'subdomain' },
    ),
  );

  declareOptions(
    'HeaderResolverOptions',
    {
      name: {
        kind: 'text',
        accept: ['undefined'],
        controls: ['x-org', 'X-Tenant-Id', 'x_tenant'],
        refused: ['X-Tenant\nId', 'X Tenant', 'a:b', 'X-Tenant-É'],
      },
    } satisfies Record<keyof Required<HeaderResolverOptions>, Entry>,
    nested(
      'header',
      (options): HeaderResolver => new HeaderResolver(options),
      {},
      { resolver: 'header' },
    ),
  );

  declareOptions(
    'PathResolverOptions',
    {
      segment: { kind: 'number', accept: ['undefined'], controls: [0, 2], refused: [-1, 1.5] },
    } satisfies Record<keyof Required<PathResolverOptions>, Entry>,
    nested('path', (options): PathResolver => new PathResolver(options), {}, { resolver: 'path' }),
  );

  declareOptions(
    'JwtResolverOptions',
    {
      claim: { kind: 'text', accept: ['undefined'], controls: ['org'] },
      headerName: {
        kind: 'text',
        accept: ['undefined'],
        controls: ['x-auth', 'X-Tenant-Id', 'x_tenant'],
        refused: ['X-Tenant\nId', 'X Tenant', 'a:b', 'X-Tenant-É'],
      },
      decode: { kind: 'func', accept: ['undefined'], controls: [(): null => null] },
    } satisfies Record<keyof Required<JwtResolverOptions>, Entry>,
    nested(
      'jwt',
      (options): JwtResolver => new JwtResolver(options as never),
      { decode: (): null => null },
      { resolver: 'jwt' },
    ),
  );

  it('names the header-name grammar without echoing the value through every entry point', () => {
    const bad = 'X-Tenant\nId';
    const expected = (name: string): string =>
      "multi-tenancy-plugin: '" +
      name +
      "' must be an HTTP header name, its characters limited to letters, digits and " +
      "!#$%&'*+-.^_`|~; received a string holding another character.";

    expect(refusal((): unknown => new HeaderResolver({ name: bad }))).toBe(expected('header.name'));
    expect(
      refusal((): unknown => MultiTenancyPlugin({ resolver: 'header', header: { name: bad } })),
    ).toBe(expected('header.name'));

    expect(refusal((): unknown => new JwtResolver({ headerName: bad, decode: () => null }))).toBe(
      expected('jwt.headerName'),
    );
    expect(
      refusal((): unknown =>
        MultiTenancyPlugin({ resolver: 'jwt', jwt: { headerName: bad, decode: () => null } }),
      ),
    ).toBe(expected('jwt.headerName'));
  });
});

describe('TenantCacheOptions', () => {
  const service = { prefixCacheKey: (): string => '' };
  declareOptions(
    'TenantCacheOptions',
    {
      prefix: { kind: 'boolean', accept: ['undefined'], controls: [true, false] },
      separator: {
        kind: 'text',
        accept: ['undefined'],
        controls: ['/', '::', '|'],
        refused: ['1:', '9'],
      },
    } satisfies Record<keyof Required<TenantCacheOptions>, Entry>,
    (option, value): Array<() => unknown> => [
      (): unknown =>
        tenantMiddleware({
          service: service as never,
          resolvers: [new HeaderResolver()],
          options: { cache: { [option]: value } as never },
        }),
      pluginNested('cache', {}, { resolver: 'header', cache: { prefix: true } })(option, value),
    ],
  );
});

describe('MemoryTenantDataStoreOptions', () => {
  declareOptions(
    'MemoryTenantDataStoreOptions',
    {
      generateId: {
        kind: 'func',
        accept: ['undefined'],
        controls: [(): string => 'id-1', (): Promise<string> => Promise.resolve('id-2')],
      },
    } satisfies Record<keyof Required<MemoryTenantDataStoreOptions>, Entry>,
    (option, value): Array<() => unknown> => [
      (): MemoryTenantDataStore => new MemoryTenantDataStore({ [option]: value } as never),
    ],
  );
});

describe('isolation strategy', () => {
  const UNKNOWN = [
    'column',
    'other-per-tenant',
    { kind: 'other', resolveSchema: (): string => 'x' },
    { kind: 'column' },
    { resolveSchema: (): string => 'x' },
  ];

  it.each(UNKNOWN)('refuses %j at plugin construction and in the exported store', (database) => {
    expect(
      refusal((): unknown => MultiTenancyPlugin({ resolver: 'header', database } as never)),
    ).toContain("'database");
    expect(
      refusal((): void => new MemoryTenantDataStore().useIsolation(database as never)),
    ).toContain("'strategy");
  });

  it.each(['column-per-tenant', 'schema-per-tenant', 'database-per-tenant'])(
    'accepts the name %s for the plugin',
    (database) => {
      expect((): unknown =>
        MultiTenancyPlugin({ resolver: 'header', database } as never),
      ).not.toThrow();
    },
  );

  it.each([
    new ColumnPerTenant('org_id'),
    new SchemaPerTenant(),
    new DatabasePerTenant('db_'),
    { kind: 'database', resolveDatabase: (id: string): string => `d_${id}` },
  ])('accepts the instance %j in both places', (database) => {
    expect((): unknown =>
      MultiTenancyPlugin({ resolver: 'header', database } as never),
    ).not.toThrow();
    expect((): void => new MemoryTenantDataStore().useIsolation(database as never)).not.toThrow();
  });
});

describe('options objects', () => {
  /** Each place that takes an options object, given the value in its place. */
  const readers: Readonly<Record<string, (value: never) => unknown>> = {
    subdomain: (value) => new SubdomainResolver(value),
    header: (value) => new HeaderResolver(value),
    path: (value) => new PathResolver(value),
    MemoryTenantDataStore: (value) => new MemoryTenantDataStore(value),
    'plugin subdomain': (value) => MultiTenancyPlugin({ resolver: 'header', subdomain: value }),
    'plugin header': (value) => MultiTenancyPlugin({ resolver: 'header', header: value }),
    'plugin path': (value) => MultiTenancyPlugin({ resolver: 'header', path: value }),
    'plugin jwt': (value) => MultiTenancyPlugin({ resolver: 'header', jwt: value }),
    'plugin cache': (value) => MultiTenancyPlugin({ resolver: 'header', cache: value }),
  };
  describe.each(Object.entries(readers))('%s', (_name, read) => {
    it.each(refusedValues('object', ['undefined']))('refuses $label', ({ make }) => {
      const value = make();
      if (value instanceof Promise) void value.catch(() => undefined);
      expect(() => read(value as never)).toThrow(/must be an options object/);
    });
    it('accepts an empty object and an absent one', () => {
      expect(() => read({} as never)).not.toThrow();
      expect(() => read(undefined as never)).not.toThrow();
    });
  });

  it('MultiTenancyPlugin itself requires one', () => {
    expect(() => MultiTenancyPlugin(null as never)).toThrow(/must be an options object/);
  });
});

describe('tenant option behaviour', () => {
  it('warns about a malformed claim only, not about a token without one', async () => {
    const logger = recordingLogger();
    const resolver = new JwtResolver({ decode: () => ({ sub: 'u1' }) }, logger);
    const request = createFakeRequest({ headers: { authorization: 'Bearer t' } });
    expect((await resolver.resolve(request)).present).toBe(false);
    expect(logger.warns).toEqual([]);
  });

  it('accepts an empty database prefix, as the schema strategy does', () => {
    expect(new DatabasePerTenant('').resolveDatabase('acme')).toBe('acme');
  });

  it('stores the base domain in lower case and refuses a leading dot', async () => {
    const resolver = new SubdomainResolver({ baseDomain: 'Example.COM' });
    const result = await resolver.resolve(
      createFakeRequest({ url: 'https://acme.example.com/orders' }),
    );
    expect(result.present && result.value.id).toBe('acme');
    expect(() => new SubdomainResolver({ baseDomain: '.example.com' })).toThrow(
      "'subdomain.baseDomain' must be a domain without a leading dot",
    );
  });

  it('refuses dataStore: null when the plugin is constructed; absent gives the memory store', async () => {
    expect(
      refusal((): unknown => MultiTenancyPlugin({ resolver: 'header', dataStore: null } as never)),
    ).toContain(
      "'dataStore' must be an ITenantDataStore instance or a factory function; received null",
    );
    const registered: Array<() => Promise<{ data: Record<string, unknown> }>> = [];
    const context = registerContext();
    MultiTenancyPlugin({ resolver: 'header' }).register({
      ...context,
      health: {
        register: (
          _name: string,
          check: () => Promise<{ data: Record<string, unknown> }>,
        ): void => {
          registered.push(check);
        },
      },
    } as unknown as IPluginContext);
    expect((await registered[0]!()).data.store).toBe('memory');
  });

  it('refuses a rejectionStatus outside 400 to 499 and keeps one inside it', () => {
    expect(
      refusal((): unknown => MultiTenancyPlugin({ resolver: 'header', rejectionStatus: 500 })),
    ).toContain("'rejectionStatus' must be a whole number at least 400 at most 499");
    expect((): unknown =>
      MultiTenancyPlugin({ resolver: 'header', rejectionStatus: 422 }),
    ).not.toThrow();
  });

  it('awaits a decode that resolves, calling it on the options object it belongs to', async () => {
    const jwt = {
      tenant: 'acme',
      decode(): Promise<Record<string, unknown>> {
        // `this` is the options object, not the resolver.
        return Promise.resolve(this.tenant === 'acme' ? { org: this.tenant } : {});
      },
    };
    const resolver = new JwtResolver({ ...jwt, claim: 'org', decode: jwt.decode });
    const result = await resolver.resolve(
      createFakeRequest({ headers: { authorization: 'Bearer t' } }),
    );
    expect(result.present && result.value.id).toBe('acme');
  });

  it.each<[string, unknown, string | undefined]>([
    ['a whole number of at least 0', 42, '42'],
    ['zero', 0, '0'],
    ['a non-empty string', 'acme', 'acme'],
    ['negative zero', -0, undefined],
    ['a negative number', -1, undefined],
    ['a fraction', 1.5, undefined],
    ['NaN', Number.NaN, undefined],
    ['an empty string', '', undefined],
    ['a boolean', true, undefined],
    ['a list', ['acme'], undefined],
  ])('a tenant claim that is %s resolves %s', async (_label, claim, expected) => {
    const resolver = new JwtResolver({
      decode: (): Record<string, unknown> => ({ tenant_id: claim }),
    });
    const result = await resolver.resolve(
      createFakeRequest({ headers: { authorization: 'Bearer t' } }),
    );
    expect(result.present ? result.value.id : undefined).toBe(expected);
  });

  it('resolves no tenant for a malformed claim with one warn per kind of value, never the value', async () => {
    const logger = recordingLogger();
    const resolver = new JwtResolver(
      { decode: (): Record<string, unknown> => ({ tenant_id: 1.5 }) },
      logger,
    );
    const request = createFakeRequest({ headers: { authorization: 'Bearer t' } });
    for (let round = 0; round < 3; round++) {
      const result = await resolver.resolve(request);
      expect(result.present).toBe(false);
    }
    // One number kind: one warn, the rest debug.
    expect(logger.warns).toHaveLength(1);
    expect(logger.warns[0]).toContain("in the 'tenant_id' claim");
    expect(logger.warns[0]).not.toContain('1.5');
    expect(logger.debugs).toHaveLength(2);

    // A second resolver warns once for its own kind.
    const second = new JwtResolver(
      { decode: (): Record<string, unknown> => ({ tenant_id: true }) },
      logger,
    );
    await second.resolve(request);
    await second.resolve(request);
    expect(logger.warns).toHaveLength(2);
    expect(logger.warns[1]).toContain('received a boolean');
    for (const line of [...logger.warns, ...logger.debugs]) {
      expect(line).not.toContain(ODD_VALUE_MARKER);
    }
  });

  it('getRepositoryFor requires a non-blank tenant id with a constant message', async () => {
    const service = new MultiTenancyService({ store: new MemoryTenantDataStore() });
    await expect(service.getRepositoryFor('acme', 'User').findAll()).resolves.toEqual([]);
    for (const id of ['', ' ', '\t', 7, null, undefined, [ODD_VALUE_MARKER]]) {
      const message = refusal((): unknown => service.getRepositoryFor(id as string, 'User'));
      expect(message).toContain("'tenantId' must be a non-blank string; received");
      expect(message).not.toContain(ODD_VALUE_MARKER);
    }
  });

  it('calls generateId on its options object, awaits a promise, and refuses a blank answer before storing', async () => {
    const options = {
      next: 7,
      generateId(): string {
        return `id-${this.next}`;
      },
    };
    const store = new MemoryTenantDataStore(options);
    const created = await store.create('acme', 'User', { name: 'Ada' });
    expect(created).toEqual({ id: 'id-7', name: 'Ada' });

    const resolving = new MemoryTenantDataStore({
      generateId: (): Promise<string> => Promise.resolve('late'),
    });
    await expect(resolving.create('acme', 'User', { name: 'Bo' })).resolves.toMatchObject({
      id: 'late',
    });

    // A synchronous generator that answers blank throws before anything is stored.
    const blank = new MemoryTenantDataStore({ generateId: (): string => ' ' });
    expect(() => blank.create('acme', 'User', { name: 'Cy' })).toThrow(
      "multi-tenancy-plugin: 'generateId' callback must return a non-blank string.",
    );
    expect(await blank.findAll('acme', 'User')).toEqual([]);
    // A promise that answers blank rejects the same way.
    const lateBlank = new MemoryTenantDataStore({
      generateId: (): Promise<string> => Promise.resolve(' '),
    });
    await expect(lateBlank.create('acme', 'User', { name: 'Di' })).rejects.toThrow(
      "multi-tenancy-plugin: 'generateId' callback must return a non-blank string.",
    );
    expect(await lateBlank.findAll('acme', 'User')).toEqual([]);
  });
});

/**
 * Multi-tenancy plugin factory.
 *
 * @module
 */
import {
  CAPABILITIES,
  describeValueKind,
  type HealthCheckResult,
  type IPlugin,
  type IPluginContext,
  type ITenantRegistry,
  type ITenantResolver,
  type ILogger,
  PLUGIN_PRIORITY,
  resolveRegistryEntry,
} from '@setu-ts/common';
import type { ITenantDataStore, ITenantIsolationStrategy } from '../interfaces/index.ts';
import type {
  HeaderResolverOptions,
  JwtDecode,
  JwtResolverOptions,
  MultiTenancyPluginOptions,
  PathResolverOptions,
  SubdomainResolverOptions,
} from '../interfaces/index.ts';
import { SubdomainResolver } from '../resolvers/subdomain-resolver.ts';
import { HeaderResolver } from '../resolvers/header-resolver.ts';
import { PathResolver } from '../resolvers/path-resolver.ts';
import { JwtResolver } from '../resolvers/jwt-resolver.ts';
import { ColumnPerTenant } from '../strategies/column-strategy.ts';
import { SchemaPerTenant } from '../strategies/schema-strategy.ts';
import { DatabasePerTenant } from '../strategies/database-strategy.ts';
import { MemoryTenantDataStore } from '../stores/memory-tenant-store.ts';
import { MultiTenancyService } from '../services/multi-tenancy-service.ts';
import { tenantMiddleware } from '../middleware/tenant-middleware.ts';
import {
  CachingTenantRegistry,
  type CachingTenantRegistryLimits,
} from '../registry/caching-tenant-registry.ts';
import { assertUsableRegistry, parseRegistryOptions } from '../registry/registry-options.ts';
import { TenantCheck } from '../registry/tenant-check.ts';
import { TenantSchemaNameRefusedError } from '../errors.ts';
import { VERSION } from '../version.ts';
import {
  checkIsolationStrategy,
  checks,
  readCacheOptions,
  readDataStore,
  readHeaderOptions,
  readJwtOptions,
  readPathOptions,
  readStatus,
  readSubdomainOptions,
} from '../option-values.ts';

// ---------------------------------------------------------------------------
// Resolver / strategy builders
// ---------------------------------------------------------------------------

/** Build a resolver chain from the `resolver` option. */
function buildResolverChain(
  config: MultiTenancyPluginOptions['resolver'],
  subdomainOpts: SubdomainResolverOptions | undefined,
  headerOpts: HeaderResolverOptions | undefined,
  pathOpts: PathResolverOptions | undefined,
  jwtOpts: JwtResolverOptions | undefined,
  jwtDecode: JwtDecode | undefined,
  logger: ILogger | undefined,
): ITenantResolver[] {
  if (Array.isArray(config)) {
    for (const [index, resolver] of config.entries()) {
      if (!isResolver(resolver))
        throw new TypeError(
          `Tenant resolver at index ${index} must be a resolver instance; names do not chain: pass resolver instances, for example new HeaderResolver().`,
        );
    }
    return config;
  }
  // Single resolver object (arrays handled above).
  if (typeof config === 'object' && config != null) {
    if (!isResolver(config))
      throw new TypeError(
        'Tenant resolver must be an object with a resolve function; pass a resolver instance, for example new HeaderResolver().',
      );
    return [config];
  }

  // Members are read by name: a spread would drop those of a class instance.
  const claim = jwtOpts?.claim;
  const headerName = jwtOpts?.headerName;
  const optsWithDecode =
    jwtOpts?.decode !== undefined
      ? jwtOpts
      : {
          ...(claim !== undefined && { claim }),
          ...(headerName !== undefined && { headerName }),
          decode: jwtDecode,
        };

  switch (config) {
    case 'subdomain':
      return [new SubdomainResolver(subdomainOpts)];
    case 'header':
      return [new HeaderResolver(headerOpts)];
    case 'path':
      return [new PathResolver(pathOpts)];
    case 'jwt': {
      if (optsWithDecode == null || optsWithDecode.decode == null) {
        throw new Error(
          'JwtResolver requires either jwt.decode in options or CAPABILITIES.JWT registered.',
        );
      }
      // The caller's own options object is kept when it carries `decode`, so
      // the function is called on it.
      return [
        new JwtResolver(
          optsWithDecode as JwtResolverOptions & {
            decode: JwtDecode;
          },
          logger,
        ),
      ];
    }
    default:
      throw new TypeError(
        `Unknown tenant resolver name '${String(config)}'; pass subdomain, header, path or jwt, or a resolver instance.`,
      );
  }
}

/** A configured resolver must have the one method the chain invokes. */
function isResolver(value: unknown): value is ITenantResolver {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { resolve?: unknown }).resolve === 'function'
  );
}

/** Build the isolation strategy from the `database` option. */
function buildStrategy(database: MultiTenancyPluginOptions['database']): ITenantIsolationStrategy {
  if (typeof database === 'string') {
    const kind = checks.required.oneOf('database', database, [
      'column-per-tenant',
      'schema-per-tenant',
      'database-per-tenant',
    ]);
    switch (kind) {
      case 'column-per-tenant':
        return new ColumnPerTenant();
      case 'schema-per-tenant':
        return new SchemaPerTenant();
      case 'database-per-tenant':
        return new DatabasePerTenant();
      default: {
        const unreachable: never = kind;
        throw new Error(`Unknown isolation strategy: ${String(unreachable)}`);
      }
    }
  }
  if (typeof database !== 'object' || database === null) {
    throw new TypeError(
      "multi-tenancy-plugin: 'database' must be one of 'column-per-tenant', " +
        `'schema-per-tenant', 'database-per-tenant' or an isolation strategy instance; ` +
        `received ${describeValueKind(database)}.`,
    );
  }
  // An instance is used as it is, once its kind and method are known.
  checkIsolationStrategy('database', database);
  return database;
}

/** The `ITenantDataStore` methods every store must provide (`useIsolation`/`close` are optional). */
const REQUIRED_STORE_METHODS = [
  'findAll',
  'findById',
  'find',
  'create',
  'update',
  'delete',
] as const;

/**
 * Validate an injected data store's shape at registration time.
 *
 * A store is an injection seam, so a wrong shape otherwise registers cleanly
 * and only fails per request (`this.store.create is not a function`) — long
 * after the misconfiguration was introduced.
 *
 * @throws {Error} When a required `ITenantDataStore` method is missing
 */
function assertUsableStore(store: ITenantDataStore): void {
  const missing = REQUIRED_STORE_METHODS.filter((method) => typeof store[method] !== 'function');
  if (missing.length > 0) {
    throw new Error(
      `MultiTenancyPlugin: the injected dataStore is missing required ITenantDataStore ` +
        `method(s): ${missing.join(', ')}.`,
    );
  }
}

/** Determine the health-indicator resolver type name. */
function getResolverType(resolverConfig: MultiTenancyPluginOptions['resolver']): string {
  if (Array.isArray(resolverConfig)) return 'chain';
  if (typeof resolverConfig === 'object') {
    return resolverConfig.constructor.name.toLowerCase().replace('resolver', '');
  }
  return resolverConfig;
}

/**
 * Multi-tenancy plugin factory.
 *
 * Registers `IMultiTenancyService` under `CAPABILITIES.MULTI_TENANCY`,
 * auto-adds the tenant middleware at priority 40, and registers a
 * health indicator + lifecycle close.
 *
 * @param options - Plugin configuration
 * @returns A configured IPlugin instance
 * @throws {TypeError} When a resolver, cache, store or strategy option is not
 *   of its documented form
 * @throws {RangeError} When `path.segment`, `rejectionStatus` or
 *   `middlewarePriority` is not a number in its range
 */
export function MultiTenancyPlugin(options: MultiTenancyPluginOptions): IPlugin {
  // Every option is read once here, so a wrong value throws when the plugin is
  // constructed. `resolver`, `tenants`, `tenantCache` and `unknownTenantStatus`
  // are checked in `register()`, where the resolver chain is built and the
  // registry is parsed.
  checks.required.object('options', options);
  const { resolver } = options;
  // The resolver options are checked here and read again by the resolver that
  // is built in `register()`, through the same readers.
  readSubdomainOptions(options.subdomain);
  readHeaderOptions(options.header);
  readPathOptions(options.path);
  const jwt = options.jwt;
  // The object is kept as it was given, so its `decode` is called on it.
  readJwtOptions(jwt);
  const strategy = buildStrategy(
    options.database === undefined ? 'column-per-tenant' : options.database,
  );
  const providedStore = readDataStore(options.dataStore);
  const cache = readCacheOptions(options.cache);
  const required = checks.boolean('required', options.required) ?? false;
  const rejectionStatus = readStatus('rejectionStatus', options.rejectionStatus);
  const middlewarePriority = checks.number('middlewarePriority', options.middlewarePriority) ?? 40;

  return {
    name: 'multi-tenancy-plugin',
    version: VERSION,
    provides: [CAPABILITIES.MULTI_TENANCY],
    optionalDependencies: [CAPABILITIES.LOGGER, CAPABILITIES.JWT],
    priority: PLUGIN_PRIORITY.NORMAL,

    register(ctx: IPluginContext) {
      // Resolve JWT decode function if needed.
      let jwtDecode: JwtDecode | undefined;
      const isJwtMode =
        resolver === 'jwt' ||
        (Array.isArray(resolver) && resolver.some((r) => r instanceof JwtResolver));

      if (isJwtMode && jwt?.decode == null) {
        if (ctx.services.has(CAPABILITIES.JWT)) {
          const jwtService = ctx.services.get(CAPABILITIES.JWT) as {
            decode: (token: string) => unknown | null;
          };
          if (jwtService && typeof jwtService.decode === 'function') {
            jwtDecode = (token: string) =>
              jwtService.decode(token) as Record<string, unknown> | null;
          }
        } else if (!jwt?.decode) {
          // Only fail fast when jwt resolver is configured but no decode available.
          const needsJwtDecode = resolver === 'jwt';
          if (needsJwtDecode) {
            throw new Error(
              'JwtResolver requires either jwt.decode in options or CAPABILITIES.JWT registered.',
            );
          }
        }
      }

      // Build resolver chain.
      const resolvers = buildResolverChain(
        resolver,
        options.subdomain,
        options.header,
        options.path,
        jwt,
        jwtDecode,
        ctx.logger,
      );

      // An empty chain resolves no tenant for any request, forever — reject it
      // at startup rather than 400-ing (or silently degrading) every request.
      if (resolvers.length === 0) {
        throw new Error(
          'MultiTenancyPlugin: the `resolver` option produced an empty resolver chain; ' +
            'configure at least one resolver.',
        );
      }

      // Parse the registry options (M127) once; every refusal names its option.
      const parsedRegistry = parseRegistryOptions(options);
      const registryConfig = parsedRegistry.registry;
      // A static list whose ids cannot name schemas would fail one request at a
      // time under the built-in schema strategy; refuse it at start instead.
      if (registryConfig.kind === 'static' && strategy instanceof SchemaPerTenant) {
        for (const [index, id] of registryConfig.registry.ids().entries()) {
          try {
            strategy.resolveSchema(id);
          } catch (error) {
            if (error instanceof TenantSchemaNameRefusedError) {
              throw new Error(
                `MultiTenancyPlugin: the \`tenants\` option entry ${index} has an id that cannot ` +
                  'name a schema under the schema strategy; a schema name is a lowercase letter ' +
                  'or underscore first, then lowercase letters, digits and underscores, at most ' +
                  '63 characters.',
                { cause: error },
              );
            }
            throw error;
          }
        }
      }
      // Instance and factory registries may do I/O, so they are cached unless
      // `tenantCache` turned it off; a static list is never wrapped.
      const withCache = (
        registry: ITenantRegistry,
        cache: CachingTenantRegistryLimits | undefined,
      ): ITenantRegistry =>
        cache === undefined
          ? registry
          : new CachingTenantRegistry(
              registry,
              cache,
              () => ctx.runtime.hrtime(),
              ctx.runtime.platform() === 'cloudflare-workers',
            );
      const tenantCheck = new TenantCheck({
        configured: registryConfig.kind !== 'none',
        ...(registryConfig.kind === 'static' && { registry: registryConfig.registry }),
        ...(registryConfig.kind === 'custom' && {
          registry: withCache(registryConfig.registry, registryConfig.cache),
        }),
        ...(ctx.logger != null && { logger: ctx.logger }),
      });
      // The health indicator's `registry` field: `'factory'` until bound.
      let registryKind: 'none' | 'static' | 'factory' | 'custom' = registryConfig.kind;
      if (registryConfig.kind === 'factory') {
        const { factory, cache } = registryConfig;
        ctx.lifecycle.onInit(() => {
          const registry: unknown = resolveRegistryEntry(
            factory,
            ctx.services,
            'MultiTenancyPlugin.tenants',
          );
          assertUsableRegistry(registry, 'the factory result');
          tenantCheck.bind(withCache(registry, cache));
          registryKind = 'custom';
        });
      }

      // X18-4: the unverified-claim caveat is stated where the choice takes
      // effect, not only in the resolver's JSDoc — a warning cannot be
      // missed, a paragraph three files away can. Fires for ANY spelling that
      // puts a JwtResolver in the resolved chain (`resolver: 'jwt'`, an array
      // containing one, or a bare instance).
      if (resolvers.some((resolver) => resolver instanceof JwtResolver)) {
        ctx.logger?.warn(
          'Tenant identity is resolved from an UNVERIFIED JWT claim: a client can mint a ' +
            'token naming any tenant; acceptable only alongside authentication middleware ' +
            'which separately verifies the token',
          {
            hint:
              'Pair resolver: "jwt" with AuthPlugin (or equivalent) so the token is ' +
              'verified before its tenant claim is trusted.',
          },
        );
      }

      // X18-5: a non-`column` strategy NAMES isolation that only a store whose
      // backend implements it can deliver. The shipped MemoryTenantDataStore
      // uses the strategy's label as a partition-map key — it creates no
      // schemas and no databases. The shipped DatabaseTenantDataStore bridge
      // is told the strategy and implements `'column'`, throwing for
      // `'schema'`/`'database'` (M101c, V8-8). Selecting a non-`column`
      // strategy with no store of any kind therefore warns instead of leaving
      // the isolation silently logical-only. A `RegistryFactory` (M101c, V8-8)
      // IS a store of a kind — it is resolved in `onInit` and handed the
      // strategy — so it must not fire the warning. `providedStore === undefined`
      // is exactly "no instance AND no factory".
      if (strategy.kind !== 'column' && providedStore === undefined) {
        // Name the OPTION spelling the developer writes in
        // MultiTenancyPluginOptions ('schema-per-tenant'/'database-per-tenant'),
        // not the resolved strategy kind ('schema'/'database'), so the warning
        // maps back to the `database` option they set.
        const optionSpelling =
          strategy.kind === 'schema' ? 'schema-per-tenant' : 'database-per-tenant';
        ctx.logger?.warn(
          `Isolation strategy '${optionSpelling}' is selected but no dataStore is injected; the shipped memory store only partitions by the strategy's label and no schema or database is created`,
          {
            strategy: strategy.kind,
            hint:
              'Inject a dataStore whose backend implements the strategy, or keep ' +
              "the default 'column-per-tenant'.",
          },
        );
      }

      // Build data store. A `RegistryFactory` (M101c, V8-8) is resolved in
      // `onInit` — the first phase at which the registry holds every
      // capability (M70d) — so a store that must read a capability, such as
      // `createDatabaseTenantDataStore()` resolving `CAPABILITIES.DATABASE`,
      // works even when `DatabasePlugin` is registered after this plugin:
      // every `register()` phase completes before any `onInit`, so no
      // ordering edge is needed.
      const storeFactory = typeof providedStore === 'function' ? providedStore : undefined;
      const immediateStore =
        typeof providedStore === 'function'
          ? undefined
          : (providedStore ??
            new MemoryTenantDataStore({
              generateId: () => ctx.runtime.uuid(),
            }));

      // The SAME two calls both store paths make: validate the shape, then
      // hand off isolation metadata.
      const bindStore = (store: ITenantDataStore): void => {
        assertUsableStore(store);
        if (store.useIsolation) {
          store.useIsolation(strategy);
        }
      };

      if (immediateStore !== undefined) {
        bindStore(immediateStore);
      }

      // Build multi-tenancy service. With a factory the store slot is bound
      // in `onInit`; a repository call before then throws
      // `TenantDataStoreNotReadyError` (unreachable on the HTTP path).
      const service = new MultiTenancyService({
        ...(immediateStore !== undefined && { store: immediateStore }),
        ...(cache.separator !== undefined && { separator: cache.separator }),
        check: tenantCheck,
      });

      // The resolved store, once known: the immediate store, or the factory's
      // result after `onInit`. The health indicator and `onClose` read through
      // this so both arms see the same value.
      let resolvedStore: ITenantDataStore | undefined = immediateStore;

      if (storeFactory !== undefined) {
        ctx.lifecycle.onInit(() => {
          const store = resolveRegistryEntry(
            storeFactory,
            ctx.services,
            'MultiTenancyPlugin.dataStore',
          );
          bindStore(store);
          service.bindStore(store);
          // The factory is now bound: the health indicator flips from
          // `'factory'` to `'custom'`, and `onClose` closes the real store.
          resolvedStore = store;
        });
      }

      // Register the service.
      ctx.services.register(CAPABILITIES.MULTI_TENANCY, service);

      // Auto-add middleware.
      const logger = ctx.logger;
      ctx.middleware.add(
        tenantMiddleware({
          service,
          resolvers,
          // Only the fields the middleware reads (not `tenants`, `dataStore`, …).
          options: {
            cache,
            required,
            ...(rejectionStatus !== undefined && { rejectionStatus }),
            ...(options.exclude !== undefined && { exclude: options.exclude }),
            unknownTenantStatus: parsedRegistry.unknownTenantStatus,
          },
          ...(logger != null && { logger }),
          // Always the shared check, registry or not, so the HTTP path and
          // `lookupTenant` agree: without a registry it admits every
          // non-empty string id and refuses a malformed one a custom
          // resolver returned.
          check: tenantCheck,
        }),
        { priority: middlewarePriority, name: 'tenant' },
      );

      // Register health indicator. The `store` field reports `'factory'`
      // until the factory is bound in `onInit`, then `'custom'`; the memory
      // arm reports `'memory'` (M101c, V8-8).
      ctx.health.register('multi-tenancy', (): Promise<HealthCheckResult> =>
        Promise.resolve({
          status: 'up',
          data: {
            resolver: getResolverType(resolver),
            strategy: strategy.kind,
            store:
              resolvedStore === undefined
                ? 'factory'
                : resolvedStore === immediateStore && providedStore === undefined
                  ? 'memory'
                  : 'custom',
            registry: registryKind,
          },
        }),
      );

      // Register lifecycle close. Closes whatever store ended up bound.
      ctx.lifecycle.onClose(async () => {
        await resolvedStore?.close?.();
      });
    },
  };
}

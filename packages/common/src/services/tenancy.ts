/**
 * Multi-tenancy contracts, consumed by the MultiTenancyPlugin.
 *
 * @module
 */
import type { IRequest, IRequestContext } from '../http.ts';
import type { Option } from '../option.ts';
import type { WritePrecondition } from './write-precondition.ts';

/** Structural transaction scope supplied by the database unit of work. @since 0.13.0 */
export interface ITenantUnitOfWork {
  /** Returns a transaction-scoped repository for the entity. @since 0.13.0 */
  getRepository(entity: string): unknown;
}

/**
 * A resolved tenant.
 *
 * @since 0.1.0
 */
export interface ITenant {
  /** Stable tenant identifier. */
  readonly id: string;
  /** Display name. */
  readonly name?: string;
  /** Tenant-specific configuration. */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * Tenant-scoped repository — delegates CRUD to the data store the
 * multi-tenancy plugin was configured with (`ITenantDataStore`, declared in
 * that plugin), while threading the resolved tenant id.
 *
 * @since 0.1.0
 */
export interface ITenantRepository<Entity, Id = string> {
  /** Retrieve all records. */
  findAll(): Promise<readonly Entity[]>;
  /** Find a single record by its identifier. */
  findById(id: Id): Promise<Entity | null>;
  /** Find records matching a filter. */
  find(filter: Readonly<Record<string, unknown>>): Promise<readonly Entity[]>;
  /**
   * Create a new record. The data may be a plain record or a `Partial<Entity>`
   * — the CLI generates write inputs as interfaces, and an interface carries no
   * index signature, so a bare record type would refuse it (TS2345).
   */
  create(data: Readonly<Record<string, unknown>> | Partial<Entity>): Promise<Entity>;
  /** Update an existing record by its identifier; the data accepts the same forms as {@linkcode create}. */
  update(id: Id, data: Readonly<Record<string, unknown>> | Partial<Entity>): Promise<Entity | null>;
  /** Delete a record by its identifier. Returns `true` if a record was deleted. */
  delete(id: Id): Promise<boolean>;
  /**
   * Update a record only while it matches `where` as well as the tenant;
   * `null` when it did not match. Present only when the configured store
   * supports conditional writes — absence means it does not.
   *
   * @param id - The record's identifier
   * @param where - An equality precondition; must not name the tenant column
   * @param data - The fields to write
   * @returns The updated record, or `null`
   * @since 0.12.0
   */
  readonly updateWhere?: (
    id: Id,
    where: WritePrecondition,
    data: Readonly<Record<string, unknown>>,
  ) => Promise<Entity | null>;
  /**
   * Delete a record only while it matches `where` as well as the tenant.
   * Present only when the configured store supports conditional writes.
   *
   * @param id - The record's identifier
   * @param where - An equality precondition; must not name the tenant column
   * @returns Whether a record was deleted
   * @since 0.12.0
   */
  readonly deleteWhere?: (id: Id, where: WritePrecondition) => Promise<boolean>;
}

/**
 * Multi-tenancy service — exposes tenant context, repository creation,
 * and cache-key helpers.
 *
 * @since 0.1.0
 */
export interface IMultiTenancyService {
  /** Return the tenant resolved for this request context, or `undefined`. */
  getCurrentTenant(ctx: IRequestContext): ITenant | undefined;
  /**
   * Create a tenant-scoped repository for the given entity type.
   * Throws {@linkcode TenantNotResolvedError} if no tenant is resolved.
   *
   * @param ctx - The current request context
   * @param entity - Entity name for scoping
   * @param unitOfWork - Optional transaction scope (since 0.13.0); requires store support
   * @returns A tenant-scoped repository
   * @throws {Error} When `unitOfWork` is given and the data store has no
   *   {@linkcode ITenantDataStore.withUnitOfWork} (multi-tenancy-plugin's
   *   `TenantUnitOfWorkUnsupportedError`, status hint 500)
   */
  getRepository<Entity, Id = string>(
    ctx: IRequestContext,
    entity: string,
    unitOfWork?: ITenantUnitOfWork,
  ): ITenantRepository<Entity, Id>;
  /**
   * Create a tenant-scoped repository for the given entity type, scoped to
   * the tenant id GIVEN — no `IRequestContext` required. This is the entry
   * point for non-HTTP work (an ingress behaviour, a queue processor, a
   * scheduled job), where no request exists to resolve a tenant from; the
   * caller reads the tenant id from the work item's own payload. Modelled on
   * {@linkcode prefixCacheKey} — this interface's other ctx-free, id-taking
   * member.
   *
   * The id is TRUSTED INPUT: nothing resolves it, so a caller passing a
   * user-controlled value bypasses the resolved tenant. On the HTTP path use
   * {@linkcode getRepository}, which reads the middleware-resolved
   * `ctx.request.tenant`.
   *
   * @param tenantId - The tenant id to scope the repository to (trusted input)
   * @param entity - Entity name for scoping
   * @param unitOfWork - Optional transaction scope (since 0.13.0); requires store support
   * @returns A tenant-scoped repository
   * @throws {Error} When `unitOfWork` is given and the data store has no
   *   {@linkcode ITenantDataStore.withUnitOfWork} (multi-tenancy-plugin's
   *   `TenantUnitOfWorkUnsupportedError`, status hint 500)
   * @since 0.4.0
   */
  getRepositoryFor<Entity, Id = string>(
    tenantId: string,
    entity: string,
    unitOfWork?: ITenantUnitOfWork,
  ): ITenantRepository<Entity, Id>;
  /**
   * With no `tenants` registry configured, answers `some({ id })` for any
   * non-empty string id — exactly what the HTTP path admits — and `none()` for
   * a non-string or empty one, so it is NOT validation unless the
   * plugin was given a registry. With a registry, checks `id` through the SAME
   * check the tenant middleware runs: `some(tenant)` carries the registry's
   * canonical tenant, `none()` means the tenant does not exist or is not
   * active, and an over-long id is `none()` without consulting the registry.
   *
   * The entry point for non-HTTP work (a queue job, a scheduled task, a
   * message handler) that reads a tenant id from its payload: call this
   * before the trusted {@linkcode getRepositoryFor}.
   *
   * @param id - The tenant id to check (untrusted input)
   * @returns The registry's tenant, or `none()` when unknown
   * @throws {Error} When the registry could not be consulted (the plugin's
   * `TenantRegistryUnavailableError`, branded with a 503 status hint) — retry
   * rather than proceed
   * @since 0.12.0
   */
  lookupTenant(id: string): Promise<Option<ITenant>>;
  /**
   * Build a cache key scoped to one tenant:
   * `<tenantId length><separator><tenantId><separator><key>`, with the
   * separator the plugin was configured with (`cache.separator`, default
   * `':'`), so `('acme', 'users:list')` gives `'4:acme:users:list'`. The length
   * fixes where the id ends whatever it contains (for a separator that is
   * non-empty and does not start with a digit), so a tenant whose id holds
   * the separator cannot produce another tenant's key (since 0.14.0; before,
   * `('a:b', 'c')` and `('a', 'b:c')` collided). The separator is deliberately
   * NOT a per-call argument: this method is the single home for separator
   * resolution, so the middleware's `ctx.state` prefix (`prefixCacheKey(id,
   * '')`) and a caller's key can never disagree.
   *
   * @param tenantId - The resolved tenant id
   * @param key - The base cache key
   * @returns The prefixed cache key
   */
  prefixCacheKey(tenantId: string, key: string): string;
}

/**
 * Resolves the tenant for an incoming request (by subdomain, header, path,
 * or JWT claim, depending on the implementation).
 *
 * @example
 * ```typescript
 * const resolver: ITenantResolver = {
 *   async resolve(request) {
 *     const header = request.headers.get('x-tenant-id');
 *     return header ? some({ id: header }) : none();
 *   },
 * };
 * ```
 * @since 0.1.0
 */
export interface ITenantResolver {
  /**
   * The request headers this resolver's answer depends on.
   *
   * The multi-tenancy plugin's middleware names them in the response's `Vary`
   * header for every request on which it consulted the resolver, whether or
   * not a tenant was found, so a shared cache keeps the answers to two values
   * of a header apart. Leave it off a resolver that reads no request header
   * (one that reads the URL). A resolver that reads `Authorization` can leave it
   * off too: a shared cache stores such an answer only when the response says
   * `public`, `s-maxage` or `must-revalidate`, and then the URL or host has to
   * name the tenant.
   *
   * @since 0.15.0
   */
  readonly varyHeaders?: readonly string[];
  /**
   * Resolves the request's tenant.
   *
   * @param request - The incoming request
   * @returns `Some` with the tenant, or `None` when unresolvable
   */
  resolve(request: IRequest): Promise<Option<ITenant>>;
}

/**
 * Answers which tenants exist. Consulted by the multi-tenancy plugin's tenant
 * middleware for every resolved id (its `tenants` option) and by
 * `IMultiTenancyService.lookupTenant`.
 *
 * - `none()` means "does not exist or is not active" — the request is refused
 *   with the plugin's `unknownTenantStatus` (default 404).
 * - `some(tenant)` admits the request; the returned tenant is what the
 *   request carries, and its `id` is the canonical id.
 * - A THROW means "could not check" (the request answers 503) — never throw
 *   for "not found". Bound your own I/O: the plugin applies no timeout.
 *
 * Implemented by `database-plugin`'s `createDatabaseTenantRegistry` and by
 * the plugin's internal static registry (a `tenants` array).
 *
 * @example
 * ```typescript
 * const registry: ITenantRegistry = {
 *   async lookup(id) {
 *     return id === 'acme' ? some({ id: 'acme', name: 'Acme' }) : none();
 *   },
 * };
 * ```
 * @since 0.12.0
 */
export interface ITenantRegistry {
  /**
   * Looks a tenant up by the id a request or payload named.
   *
   * @param id - The requested tenant id (untrusted input)
   * @returns `Some` with the canonical tenant, or `None` when unknown/inactive
   */
  lookup(id: string): Promise<Option<ITenant>>;
}

/**
 * Tenant-scoped data-store port.
 *
 * Implemented by the multi-tenancy plugin's shipped `MemoryTenantDataStore`
 * (zero-dependency default), by `database-plugin`'s `DatabaseTenantDataStore`
 * (the bridge over `IDatabaseService`, M101c V8-8), and by application-
 * provided backends that consume real databases.
 *
 * Promoted from `@setu-ts/multi-tenancy-plugin` to `common` so a package that
 * implements a store (`database-plugin`) can name the port without importing
 * the plugin that declares its consumer (AI_GUIDELINES §2.2); the plugin
 * re-exports the type so existing imports keep compiling.
 *
 * @since 0.9.0
 */
export interface ITenantDataStore {
  /**
   * Binds operations to the caller's transaction while retaining tenant isolation.
   * The returned view must apply every tenant guard the store itself applies
   * (stamping, stripping and the foreign-row refusal) through the unit of
   * work's repositories. Optional: a store with no transaction to join omits it.
   * @param unitOfWork - The transaction's repository source
   * @returns A view whose operations join the transaction
   * @since 0.13.0
   */
  withUnitOfWork?(unitOfWork: ITenantUnitOfWork): ITenantDataStore;
  /**
   * Receives the resolved isolation strategy once, during `register()`.
   * Optional so a store may ignore isolation metadata entirely.
   */
  useIsolation?(strategy: ITenantIsolationStrategy): void;

  /** Retrieve all records of an entity for a tenant. */
  findAll<E>(tenantId: string, entity: string): Promise<readonly E[]>;
  /** Find a single record by its identifier. */
  findById<E, Id>(tenantId: string, entity: string, id: Id): Promise<E | null>;
  /** Find records matching a filter. */
  find<E>(
    tenantId: string,
    entity: string,
    filter: Readonly<Record<string, unknown>>,
  ): Promise<readonly E[]>;
  /** Create a new record; returns the stored entity including its id. */
  create<E>(tenantId: string, entity: string, data: Readonly<Record<string, unknown>>): Promise<E>;
  /** Update an existing record; returns `null` when the id is unknown. */
  update<E, Id>(
    tenantId: string,
    entity: string,
    id: Id,
    data: Readonly<Record<string, unknown>>,
  ): Promise<E | null>;
  /** Delete a record. Returns `true` if a record was deleted. */
  delete<Id>(tenantId: string, entity: string, id: Id): Promise<boolean>;
  /**
   * Update a record only while it belongs to the tenant AND matches `where`,
   * as one atomic precondition; `null` when it did not match. Optional: a
   * store without conditional writes omits it.
   *
   * @param tenantId - The resolved tenant
   * @param entity - The entity name
   * @param id - The record's identifier
   * @param where - An equality precondition; must not name the tenant column
   * @param data - The fields to write; a tenant column in it is ignored
   * @returns The updated record, or `null`
   * @since 0.12.0
   */
  updateWhere?<E, Id>(
    tenantId: string,
    entity: string,
    id: Id,
    where: WritePrecondition,
    data: Readonly<Record<string, unknown>>,
  ): Promise<E | null>;
  /**
   * Delete a record only while it belongs to the tenant AND matches `where`.
   * Optional, as {@linkcode ITenantDataStore.updateWhere}.
   *
   * @param tenantId - The resolved tenant
   * @param entity - The entity name
   * @param id - The record's identifier
   * @param where - An equality precondition; must not name the tenant column
   * @returns Whether a record was deleted
   * @since 0.12.0
   */
  deleteWhere?<Id>(
    tenantId: string,
    entity: string,
    id: Id,
    where: WritePrecondition,
  ): Promise<boolean>;
  /** Gracefully close any connections. */
  close?(): Promise<void>;
}

/**
 * Pluggable database-isolation strategy.
 *
 * The plugin hands the resolved strategy to the data store via
 * {@linkcode ITenantDataStore.useIsolation} so the store can derive its
 * partition scope. Narrow on `kind` to reach an arm's method; a standalone
 * kind alias is deliberately not exported, since
 * `ITenantIsolationStrategy['kind']` already names it without a second
 * symbol to keep in sync.
 *
 * Promoted from `@setu-ts/multi-tenancy-plugin` to `common` alongside
 * {@linkcode ITenantDataStore} (M101c V8-8); the plugin re-exports the type
 * so existing imports keep compiling.
 *
 * @since 0.9.0
 */
export type ITenantIsolationStrategy =
  | { readonly kind: 'column'; getTenantColumn(): string }
  | { readonly kind: 'schema'; resolveSchema(tenantId: string): string }
  | { readonly kind: 'database'; resolveDatabase(tenantId: string): string };

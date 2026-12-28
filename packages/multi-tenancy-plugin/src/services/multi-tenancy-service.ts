/**
 * Multi-tenancy service implementation.
 *
 * @module
 */
import type { IRequestContext, ITenant, ITenantRepository, Option } from '@setu-ts/common';
import { describeValueKind } from '@setu-ts/common';
import type { IMultiTenancyService, ITenantDataStore, ITenantUnitOfWork } from '@setu-ts/common';
import {
  TenantDataStoreNotReadyError,
  TenantNotResolvedError,
  TenantUnitOfWorkUnsupportedError,
} from '../errors.ts';
import { TenantCheck } from '../registry/tenant-check.ts';
import { TenantRepository } from '../repositories/tenant-repository.ts';
import { readSeparator } from '../option-values.ts';

/**
 * Default cache-key separator.
 */
const DEFAULT_SEPARATOR = ':';

/**
 * Implements `IMultiTenancyService`: current-tenant lookup, repository
 * factory, and cache-key prefixing.
 *
 * The store is late-bound (M101c, V8-8): when the plugin's `dataStore` option
 * is a `RegistryFactory`, the service is constructed with no store and the
 * resolved one is handed to {@linkcode bindStore} from the plugin's `onInit`
 * hook. A repository request before that point throws
 * {@linkcode TenantDataStoreNotReadyError} — unreachable on the HTTP path
 * (every `register()` phase completes before any `onInit`, and the tenant
 * middleware runs per request), reachable only from a `register()`-time call,
 * which is a misuse worth naming.
 */
export class MultiTenancyService implements IMultiTenancyService {
  private store: ITenantDataStore | null;
  private readonly separator: string;
  private readonly tenantCheck: TenantCheck;

  /**
   * @param options.store - The data store, unless a factory binds it later
   * @param options.separator - The cache-key separator: clean text that does
   *   not start with a digit (default `':'`)
   * @param options.check - The tenant check shared with the middleware;
   * omitted admits every id (no `tenants` registry)
   * @throws {TypeError} When the separator is not clean text or starts with a digit
   */
  constructor(options: { store?: ITenantDataStore; separator?: string; check?: TenantCheck }) {
    this.store = options.store ?? null;
    this.separator = readSeparator(options.separator) ?? DEFAULT_SEPARATOR;
    this.tenantCheck = options.check ?? new TenantCheck({ configured: false });
  }

  /**
   * With no `tenants` registry, answers `some({ id })` for a non-empty string
   * id — what the HTTP path admits — so it is not validation without one. A
   * non-string or empty id is `none()` either way. With a registry, runs the
   * SAME check as the tenant middleware.
   *
   * @throws {TenantRegistryUnavailableError} When the registry could not answer
   */
  lookupTenant(id: string): Promise<Option<ITenant>> {
    return this.tenantCheck.check(id);
  }

  /**
   * Hands the resolved store to the service, from the plugin's `onInit` hook
   * when the `dataStore` option was a factory (M101c, V8-8).
   */
  bindStore(store: ITenantDataStore): void {
    this.store = store;
  }

  /** The bound store; throws when it is not bound yet. */
  private requireStore(unitOfWork?: ITenantUnitOfWork): ITenantDataStore {
    if (this.store === null) {
      throw new TenantDataStoreNotReadyError();
    }
    if (unitOfWork === undefined) return this.store;
    if (this.store.withUnitOfWork === undefined)
      throw new TenantUnitOfWorkUnsupportedError(this.store.constructor.name);
    return this.store.withUnitOfWork(unitOfWork);
  }

  /** Return the tenant resolved for this request context, or `undefined`. */
  getCurrentTenant(ctx: IRequestContext): ITenant | undefined {
    return ctx.request.tenant;
  }

  /**
   * Create a tenant-scoped repository for the given entity type.
   * Throws `TenantNotResolvedError` if no tenant is resolved.
   * @param unitOfWork - Optional transaction scope; requires store support (since 0.13.0)
   */
  getRepository<Entity, Id = string>(
    ctx: IRequestContext,
    entity: string,
    unitOfWork?: ITenantUnitOfWork,
  ): ITenantRepository<Entity, Id> {
    const tenant = ctx.request.tenant;
    if (!tenant) {
      throw new TenantNotResolvedError(
        'Tenant not resolved: set ctx.request.tenant via middleware, or call getRepository only after resolution.',
      );
    }
    return new TenantRepository<Entity, Id>(this.requireStore(unitOfWork), tenant.id, entity);
  }

  /**
   * Create a tenant-scoped repository scoped to the tenant id GIVEN — the
   * ctx-free entry point for non-HTTP work (an ingress behaviour, a queue
   * processor, a scheduled job). The id is trusted input; on the HTTP path
   * use `getRepository`, which reads the middleware-resolved tenant.
   *
   * @param tenantId - The tenant id: a non-blank string
   * @param entity - Entity name for scoping
   * @param unitOfWork - Optional transaction scope (since 0.13.0); requires store support
   * @returns A tenant-scoped repository
   * @throws {TypeError} When the tenant id is not a non-blank string
   */
  getRepositoryFor<Entity, Id = string>(
    tenantId: string,
    entity: string,
    unitOfWork?: ITenantUnitOfWork,
  ): ITenantRepository<Entity, Id> {
    // Refused before the store is reached or anything is stored.
    if (typeof tenantId !== 'string' || tenantId.trim() === '') {
      throw new TypeError(
        `multi-tenancy-plugin: 'tenantId' must be a non-blank string; received ` +
          `${typeof tenantId === 'string' ? 'a blank string' : describeValueKind(tenantId)}.`,
      );
    }
    return new TenantRepository<Entity, Id>(this.requireStore(unitOfWork), tenantId, entity);
  }

  /**
   * Build a cache key scoped to one tenant:
   * `<id length><separator><id><separator><key>` (`4:acme:users:list` with the
   * default separator). The length makes the id's end unambiguous whatever the
   * id holds, for any separator that is non-empty and does not start with a
   * digit (the application's choice), so tenant `a:b` and tenant `a` never
   * produce the same key, and `prefixCacheKey(id, '') + key` (the middleware's stamp) stays
   * as safe as the full call.
   */
  prefixCacheKey(tenantId: string, key: string): string {
    return `${tenantId.length}${this.separator}${tenantId}${this.separator}${key}`;
  }
}

/**
 * Tenant resolution middleware.
 *
 * @module
 */
import type {
  ILogger,
  IMultiTenancyService,
  IRequestContext,
  ISession,
  ITenant,
  ITenantResolver,
  MiddlewareFunction,
  NextFunction,
  PathPattern,
} from '@setu-ts/common';
import {
  appendVary,
  createPathMatcher,
  describeError,
  guardLogger,
  replaceTenant,
  REQUEST_ORIGIN_STATE_KEY,
  requestOriginOf,
  respondWithError,
  SESSION_STATE_KEY,
  SESSION_TENANT_BINDING_STATE_KEY,
  TENANT_HEADERS_STATE_KEY,
  tenantBindingMismatch,
} from '@setu-ts/common';
import {
  REGISTRY_UNAVAILABLE_DETAIL,
  REGISTRY_UNAVAILABLE_TITLE,
  RESOLVER_UNAVAILABLE_TITLE,
} from '../errors.ts';
import { checks, readCacheOptions, readStatus } from '../option-values.ts';
import { setPublicHost } from '../resolvers/public-host.ts';

/**
 * The tenant check the middleware consults for every resolved id — the
 * plugin's internal `TenantCheck`, structurally. Omitted: every resolved id
 * is admitted (the behaviour without a `tenants` registry).
 */
interface TenantCheckLike {
  check(id: string): Promise<{ readonly present: boolean; readonly value?: ITenant }>;
}

/**
 * State key for the cache prefix — consumers should use `getTenantCachePrefix`
 * instead of reading this directly.
 */
export const TENANT_CACHE_PREFIX_STATE_KEY = 'multi-tenancy-plugin:cache-prefix';

/**
 * Exported accessor that reads the cache-prefix stamped into `ctx.state` by
 * the middleware. Consumers never hardcode the state key string.
 *
 * @param ctx - Must expose a `state: Map<string, unknown>` (satisfied by `IRequestContext`).
 * @returns The prefixed cache key, or `undefined` when not configured.
 */
export function getTenantCachePrefix(ctx: { state: Map<string, unknown> }): string | undefined {
  const raw = ctx.state.get(TENANT_CACHE_PREFIX_STATE_KEY);
  return typeof raw === 'string' ? raw : undefined;
}

/** Partial options accepted by `tenantMiddleware` — not all fields are required. */
interface MiddlewareOptionsPartial {
  cache?: { prefix?: boolean; separator?: string };
  required?: boolean;
  rejectionStatus?: number;
  exclude?: readonly PathPattern[];
  /** Status of the `Unknown Tenant` refusal when `check` refuses (default 404). */
  unknownTenantStatus?: number;
}

/**
 * The operational probes exempted by default: the paths the framework's own
 * plugins serve (health, metrics, OpenAPI) plus the interactive docs. They are
 * read from those plugins' own defaults, not copied from a register — a probe
 * carries no tenant header, so a `required` deployment would otherwise never
 * become ready. Compiled once at module load; the per-request check is a
 * membership test, never a re-parse.
 */
const DEFAULT_EXCLUDED_PATHS: readonly PathPattern[] = [
  '/live',
  '/ready',
  '/health',
  '/metrics',
  '/openapi.json',
  '/docs',
];

/** Options accepted by `tenantMiddleware`. */
interface TenantMiddlewareOptions {
  service: IMultiTenancyService;
  resolvers: readonly ITenantResolver[];
  options?: MiddlewareOptionsPartial;
  logger?: ILogger;
  /** The registry check (M127); omitted admits every resolved id. */
  check?: TenantCheckLike;
}

/**
 * The `Vary` names for every length of a resolver chain.
 *
 * Entry `n` lists the headers the first `n` resolvers declare through
 * {@linkcode ITenantResolver.varyHeaders}, each once (names compare
 * case-insensitively and the first spelling is kept), and is absent when none
 * of them declares a header. Entry `0` is always absent.
 *
 * @param declarations - What each resolver of the chain declares, in order
 * @returns One entry per chain length, from zero to the whole chain
 */
function varyNamesByChainLength(
  declarations: readonly ITenantResolver['varyHeaders'][],
): (readonly string[] | undefined)[] {
  const byLength: (readonly string[] | undefined)[] = [];
  const seen = new Set<string>();
  let names: readonly string[] | undefined;
  byLength.push(names);
  for (const declared of declarations) {
    if (declared !== undefined) {
      for (const header of declared) {
        const key = header.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        names = names === undefined ? [header] : [...names, header];
      }
    }
    byLength.push(names);
  }
  return byLength;
}

/**
 * Factory that creates a middleware function resolving the tenant and attaching
 * it to `ctx.request.tenant`.
 *
 * On successful resolution: calls `next()`.
 * When `required: true` and no tenant resolves: short-circuits with a 400
 * (or `rejectionStatus`) without calling `next()`, written through the error
 * responder seam (`respondWithError` in `@setu-ts/common`) so it answers in the
 * application's configured format when `errorHandler` is registered, and in the
 * no-handler fallback shape `{ error, detail? }` otherwise.
 * When `required: false` and no tenant resolves: proceeds with
 * `ctx.request.tenant === undefined`.
 *
 * A resolver that throws or rejects is logged with its cause once per outage,
 * at `warn` (further failures of the same outage, at `debug`), when a logger
 * is present; the rendering masks URL userinfo, so no credential reaches the
 * line. It stops the chain before any later resolver is consulted, and
 * answers `503` (`Tenant Resolver Unavailable`) for both `required` values.
 * The log goes through the guarded logger, so a logger fault does not
 * replace the answer, and the body never carries the thrown text.
 *
 * Every resolver the chain consulted read its headers to answer, found or
 * not, so before the middleware answers or calls `next()` it names in `Vary`
 * each consulted resolver's {@linkcode ITenantResolver.varyHeaders}, keeping
 * what was already named there. When the resolver that answered declares one header, and that header
 * held the tenant id and nothing else, its name is recorded under `TENANT_HEADERS_STATE_KEY` for a
 * response cache that keys on the tenant. A resolver after the one that answered was not
 * consulted and adds nothing, an excluded path adds nothing, and a resolver
 * without the member adds nothing. The names are resolved from the chain once
 * here, not per request.
 *
 * With a `check` (the plugin's `tenants` registry, M127) the FIRST resolved id
 * is checked before the request carries it — the chain is not re-entered on a
 * miss. A miss answers `unknownTenantStatus` (`Unknown Tenant`), a registry
 * fault answers `503` (`Tenant Registry Unavailable`); neither calls `next()`
 * and neither body names the id. On a hit the REGISTRY's tenant replaces the
 * resolved one, and the session binding compare and the cache prefix use its
 * canonical id.
 *
 * @throws {TypeError} When `required` or `cache.prefix` is not a boolean, or
 *   `cache.separator` is not clean text or starts with a digit
 * @throws {RangeError} When `rejectionStatus` or `unknownTenantStatus` is not a
 *   whole number from 400 to 499
 */
export function tenantMiddleware({
  service,
  resolvers,
  options,
  logger,
  check,
}: TenantMiddlewareOptions): MiddlewareFunction {
  // Only an absent options object is empty: `null` reaches the member checks.
  const given: MiddlewareOptionsPartial = options === undefined ? {} : options;
  const required = checks.boolean('required', given.required) ?? false;
  const rejectionStatus = readStatus('rejectionStatus', given.rejectionStatus) ?? 400;
  const unknownTenantStatus = readStatus('unknownTenantStatus', given.unknownTenantStatus) ?? 404;
  const cacheConfig = readCacheOptions(given.cache);

  // The exemption list is resolved and PARTITIONED once at registration:
  // omitted → the six operational defaults; `[]` → nothing exempt; otherwise
  // the caller's list. `createPathMatcher` replaces the per-request `typeof`
  // loop this middleware used to run, and owns the `lastIndex` reset a
  // `g`/`y`-flagged pattern needs (see `@setu-ts/common`).
  const isExcluded = createPathMatcher(
    given.exclude === undefined ? DEFAULT_EXCLUDED_PATHS : given.exclude,
    'exclude',
  );
  const declarations = resolvers.map((resolver) => resolver.varyHeaders);
  const varyByConsulted = varyNamesByChainLength(declarations);

  // One `warn` per resolver and outage, like the sibling JwtResolver's dedupe:
  // the first failure of a resolver warns with the cause, further failures of
  // the same outage log at debug, and an answer from that resolver re-arms the
  // next outage. Kept per middleware instance, never module state.
  const failedOutageLogged = new Set<number>();

  return async (ctx: IRequestContext, next: NextFunction) => {
    // Excluded paths skip the middleware body entirely — no resolver runs, no
    // tenant is stamped, and a `required` deployment does not reject them. A
    // probe carries no tenant header, so running the resolver chain for it can
    // only waste a lookup and, with the JWT resolver, emit a spurious warning.
    if (isExcluded(ctx.request.path)) {
      await next();
      return;
    }

    // Publish the trusted public host for the subdomain resolver when the
    // request-origin step recorded one.
    if (ctx.state.has(REQUEST_ORIGIN_STATE_KEY)) {
      setPublicHost(ctx.request, requestOriginOf(ctx).host);
    }

    // Resolve tenant by chaining resolvers; first `Some` wins.
    let resolved: ITenant | undefined;
    let consulted = 0;
    let resolverFailed = false;

    for (let i = 0; i < resolvers.length; i++) {
      consulted = i + 1;
      const resolver = resolvers[i];
      try {
        const result = await resolver.resolve(ctx.request);
        // An answer, found or not, ends that resolver's outage.
        failedOutageLogged.delete(i);
        if (result.present) {
          resolved = result.value;
          break;
        }
      } catch (err) {
        // A throwing resolver stops the chain: later resolvers must not turn a
        // fault into a tenant, and the middleware answers 503 instead. The
        // cause is rendered once per outage; `describeError` masks URL
        // userinfo and never carries the request's headers, so no tenant id or
        // credential reaches the line.
        resolverFailed = true;
        if (logger) {
          const guarded = guardLogger(logger);
          const metadata = { error: describeError(err) };
          if (failedOutageLogged.has(i)) {
            guarded.debug(`Tenant resolver at index ${i} failed`, metadata);
          } else {
            failedOutageLogged.add(i);
            guarded.warn(`Tenant resolver at index ${i} failed`, metadata);
          }
        }
        break;
      }
    }

    // Every answer below depends on the headers the consulted resolvers read,
    // whichever way it goes.
    const vary = varyByConsulted[consulted];
    if (vary !== undefined) {
      for (const header of vary) appendVary(ctx.response, header);
      // Of several headers, only the resolver knows which one it took the tenant from.
      const [source, ...others] = declarations[consulted - 1] ?? [];
      if (
        resolved !== undefined &&
        source !== undefined &&
        others.length === 0 &&
        ctx.request.headers.get(source) === resolved.id
      ) {
        ctx.state.set(TENANT_HEADERS_STATE_KEY, [source.toLowerCase()]);
      }
    }

    if (resolverFailed) {
      respondWithError(ctx, {
        status: 503,
        title: RESOLVER_UNAVAILABLE_TITLE,
        detail: REGISTRY_UNAVAILABLE_DETAIL,
      });
      return;
    }

    if (resolved && check !== undefined) {
      // The registry step (M127). The check logs registry faults itself, once
      // per transition and without registry message text, so a fault seen here or through
      // `lookupTenant` counts the same.
      let checked: { readonly present: boolean; readonly value?: ITenant };
      try {
        checked = await check.check(resolved.id);
      } catch {
        respondWithError(ctx, {
          status: 503,
          title: REGISTRY_UNAVAILABLE_TITLE,
          detail: REGISTRY_UNAVAILABLE_DETAIL,
        });
        return;
      }
      if (!checked.present || checked.value === undefined) {
        respondWithError(ctx, {
          status: unknownTenantStatus,
          title: 'Unknown Tenant',
          detail: 'The request names a tenant that does not exist',
        });
        return;
      }
      resolved = checked.value;
    }

    if (resolved) {
      replaceTenant(ctx.request, resolved);

      // Tenant-binding compare on the tenant side (M101c, V8-7): the session
      // middleware compares at load time, which covers a tenant resolved
      // BEFORE it; this site covers a tenant resolved AFTER it (a custom
      // resolver at a higher priority, application code). It reads the
      // session the session middleware parked in `ctx.state` — present only
      // when the session loaded first — and runs the SAME shared compare
      // (`tenantBindingMismatch` in `common`). `ISessionService.from` is not a
      // probe here: it throws when the session has not loaded, and a
      // throw-and-catch per request at priority 40 is not a probe. A
      // mismatch short-circuits with the identical `403 Tenant Mismatch` the
      // session middleware answers, without calling `next()`, so the handler
      // never runs under the mismatched session. It compares only when the
      // session middleware published that binding is ON, so
      // `SessionPlugin({ tenantBinding: false })` disables this site too.
      const parked = ctx.state.get(SESSION_STATE_KEY);
      if (
        ctx.state.get(SESSION_TENANT_BINDING_STATE_KEY) === true &&
        typeof parked === 'object' &&
        parked !== null &&
        tenantBindingMismatch(parked as ISession, resolved.id)
      ) {
        respondWithError(ctx, {
          status: 403,
          title: 'Tenant Mismatch',
          detail: 'This session was created for a different tenant',
        });
        return;
      }

      // Stamp cache prefix into ctx.state when configured.
      if (cacheConfig?.prefix) {
        const prefix = service.prefixCacheKey(resolved.id, '');
        ctx.state.set(TENANT_CACHE_PREFIX_STATE_KEY, prefix);
      }

      await next();
      return;
    }

    // No tenant resolved.
    if (required) {
      respondWithError(ctx, {
        status: rejectionStatus,
        title: 'Tenant Required',
        detail: 'No tenant could be resolved for this request',
      });
      return;
    }

    // Not required — proceed with tenant = undefined.
    await next();
  };
}

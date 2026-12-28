/**
 * Response caching over Cloudflare's own edge cache (`caches.default`).
 *
 * This is a **different layer** from `cache-plugin`'s `cacheMiddleware`, and
 * the two compose: this one serves from the colo the request landed in, with no
 * round trip to any store, while `cacheMiddleware` reads an `ICacheStore`
 * (KV, Redis, memory) that every colo shares. They are therefore reported under
 * different headers — `X-Cache-Api` here, `X-Cache` there — so an operator can
 * tell which layer answered.
 *
 * @module
 */

import type { ILogger, IRequestContext, IResponse, MiddlewareFunction } from '@setu-ts/common';
import {
  accessWasDecided,
  AUTHENTICATION_FAILURE_STATE_KEY,
  CAPABILITIES,
  COOKIE_DEPENDENT_RESPONSE_STATE_KEY,
  optionChecks,
  parseCacheControl,
  PER_VISITOR_RESPONSE_STATE_KEY,
  TENANT_HEADERS_STATE_KEY,
  guardLogger,
} from '@setu-ts/common';
import type {
  RequestCredential,
  ResponseJudgement,
  ResponseScope,
  StoredHeader,
} from '@setu-ts/common/response-cache';
import {
  assessStorable,
  headerDifference,
  judgeResponse,
  mergeStoredHeaders,
  requestCredential,
  responseCacheRules,
  servableTo,
} from '@setu-ts/common/response-cache';
import type { ICloudflareBindings } from '../bindings/binding-registry.ts';
import { isHostlessRegistry } from '../background/wait-until.ts';
import type { ICacheApi } from './cache-api.ts';
import { givenCacheApi, resolveCacheApi } from './cache-api.ts';
import { assessCacheability } from './cacheability.ts';
import { cacheApiKey, holdsScope } from './cache-api-key.ts';

/** The header this middleware reports under. Never `X-Cache` — see the module doc. */
const STATUS_HEADER = 'X-Cache-Api';

/** The longest lifetime, in seconds; the caches of `cache-plugin` have the same limit. */
const MAX_TTL_SECONDS = 8_640_000_000_000;

/**
 * The header of a stored copy that holds its {@linkcode EntryNotes}. It never reaches a client.
 */
const NOTES_HEADER = 'x-setu-cache-entry';

/** The headers the platform adds to a match, passed on as they are. */
const PLATFORM_HEADERS: readonly string[] = ['age', 'cf-cache-status'];

/** What a stored copy records beside the headers it replays. */
interface EntryNotes extends ResponseJudgement {
  /** The names of the headers that replace the current request's. */
  readonly set: readonly string[];
  /** The names of the headers whose value is added to the current request's. */
  readonly add: readonly string[];
}

/**
 * Options for {@linkcode cacheApiMiddleware}.
 *
 * @since 0.2.0
 */
export interface CacheApiMiddlewareOptions {
  /**
   * The cache handle. Omitted resolves `caches.default` from the global scope;
   * when that is also absent — every runtime other than Cloudflare Workers —
   * the middleware passes through instead of throwing.
   */
  readonly cache?: ICacheApi;
  /**
   * Builds the cache key from the request. Omitted, the key is the complete request URL plus the
   * tenant (`ctx.request.tenant`), the locale (`ctx.request.locale`) and a format version as query
   * parameters; see `cacheApiKey`. A custom key replaces all of this and must hold the tenant and
   * the locale itself. Build it with `cacheApiKey`, with parts of your own in its `url`: only a key
   * that ends as `cacheApiKey` wrote it is known to hold them, and stores responses whose `Vary`
   * names the tenant's header or `Accept-Language`.
   * `undefined` skips the cache for the request; a blank answer or one that is no text fails it. May
   * be async.
   *
   * Register this middleware after the one that sets the tenant and the locale (priorities 40 and
   * 45 by default): a response whose tenant or locale changed after the lookup is not stored. A HIT
   * is served without anything behind this middleware, so on a protected route list it after the
   * guards.
   */
  readonly key?: (ctx: IRequestContext) => string | undefined | Promise<string | undefined>;
  /**
   * Returning `true` skips the cache entirely for this request. May be async. An answer that is no
   * boolean skips it too, and is logged once.
   */
  readonly bypass?: (ctx: IRequestContext) => boolean | Promise<boolean>;
  /**
   * Statuses worth caching. Defaults to `[200]`. Does **not** override the
   * platform's unconditional refusal of 206.
   */
  readonly cacheableStatuses?: readonly number[];
  /**
   * Adds `Cache-Control: max-age=<n>` to the **stored copy** when the response
   * carries no `Cache-Control` and no `Expires` of its own. The edge honors the stored
   * response's own lifetime, so without one an entry has no freshness lifetime
   * and is of little use. The client's response is left untouched. Not
   * `public`: the stored copy must not read as shareable with a request that
   * carries credentials unless the origin itself said `public`. A finite number of at most
   * 8640000000000; fractions are rounded down, and zero or less writes `max-age=0`.
   */
  readonly ttlSeconds?: number;
  /**
   * The cookies that make a request **credentialed**. Omitted, any cookie does; with `[]` none
   * does. A credentialed request is served, and its response is stored, only when the response
   * says `public` and its `Vary` names no credential. A request with cookies that do not count is
   * never served a response that varies on one. The same rule, and the same option, as
   * `cache-plugin`'s `cacheMiddleware`.
   * @since 0.14.0
   */
  readonly credentialCookies?: readonly string[];
  /**
   * Further request headers that make a request credentialed. `Authorization`, `X-API-Key`, a
   * signed-in principal and a decision by a guard always do.
   * @since 0.15.0
   */
  readonly credentialHeaders?: readonly string[];
}

/** The resolved tenant and locale, as a key names them. */
function keyScope({ tenant, locale }: ResponseScope): { tenant?: string; locale?: string } {
  return {
    ...(tenant === undefined ? {} : { tenant }),
    ...(locale === undefined ? {} : { locale }),
  };
}

/** The default key: the request URL plus its resolved tenant and locale. */
function defaultKey(ctx: IRequestContext, scope: ResponseScope): string | undefined {
  return cacheApiKey({ url: ctx.request.url, ...keyScope(scope) });
}

/**
 * Caches responses in the Cloudflare edge cache.
 *
 * On a hit the cached response is replayed and the handler chain is **not**
 * invoked. On a miss the handler runs and its response is stored in the
 * background through `ICloudflareBindings.waitUntil`, so the write never delays
 * the client.
 *
 * Skipped without error, each reported as `X-Cache-Api: BYPASS` or `MISS`:
 *
 * - the request is not a `GET` — the key is a URL string the Cache API resolves
 *   as a GET, so a `POST` could otherwise be answered from a cached `GET`;
 * - a database transaction was open when the request arrived: a stored response is still replayed,
 *   but none is stored, with one warning. Register this middleware before the one that opens the
 *   transaction. A transaction is not seen when every database instance has a name;
 * - `bypass` returned `true`;
 * - `key` answered `undefined`, as the default one does when no key can keep the request apart
 *   from another: see `cacheApiKey`;
 * - no cache handle is available (not running on Cloudflare Workers);
 * - the response is a live stream — teeing it would double the memory the
 *   stream exists to avoid and change its flush timing (the M42 guard
 *   `cache-plugin` also applies);
 * - `assessCacheability` found a refusal: `put` would have thrown, or the response says that it
 *   must not be reused, or its `Vary` names a request header that neither the key nor the rule for
 *   credentials covers;
 * - the response belongs to one visitor, or the tenant or the locale changed after the lookup;
 * - the caller's authentication could not be checked on this request.
 *
 * Two platform properties are worth knowing before relying on this:
 * `caches.default` is **per-datacenter**, so it is a latency optimisation and
 * not a shared store; and it is scoped to the zone, so a key must be unique
 * across every route that caches.
 *
 * One testing note: a HIT is replayed with `IResponse.stream`, so a cached
 * response of any size reaches the client without being buffered — which means
 * `app.inject()` cannot read its body. Drive a cached route with `app.fetch`
 * and a web `Request`, which is what a Worker invokes anyway.
 *
 * @example
 * ```typescript
 * app.router.get('/catalog', {
 *   handler: listCatalog,
 *   middleware: [cacheApiMiddleware({ ttlSeconds: 300 })],
 * });
 * ```
 * @param options - Cache handle, key, bypass, cacheable statuses, and TTL
 * @returns The middleware function
 * @since 0.2.0
 */
export function cacheApiMiddleware(options?: CacheApiMiddlewareOptions): MiddlewareFunction {
  const rules = responseCacheRules('cloudflare-plugin', options);
  const { cacheableStatuses, credentialCookies, credentialHeaders, customKey } = rules;
  const configuredTtl = optionChecks('cloudflare-plugin').number(
    'ttlSeconds',
    options?.ttlSeconds,
    { max: MAX_TTL_SECONDS },
  );
  // `max-age` is a whole number that is not negative (RFC 9111 §1.2.2).
  const ttlSeconds =
    configuredTtl === undefined ? undefined : Math.max(0, Math.floor(configuredTtl));
  // Each line once per middleware instance (so once per isolate on Workers), and only
  // when a logger heard it.
  const warned = new Set<string>();
  const credentialOf = (ctx: IRequestContext): RequestCredential =>
    requestCredential({
      headers: ctx.request.headers,
      credentialCookies,
      credentialHeaders,
      principal: ctx.request.user !== undefined,
      accessDecided: accessWasDecided(ctx),
    });

  // Resolved once: the global does not change over a Worker's lifetime, and a
  // per-request probe would be work on the hot path (AI_GUIDELINES §14).
  const cache = givenCacheApi(options?.cache) ?? resolveCacheApi();

  return async (ctx: IRequestContext, next: () => Promise<void>): Promise<void> => {
    // The method is checked BEFORE the read, not only before the write. The
    // cache key is a URL string, which the Cache API resolves as a GET request,
    // so a POST to a path with a cached GET response would otherwise be served
    // that response and its handler would never run — a mutation silently
    // discarded behind a 200. Reachable whenever this sits on the global
    // pipeline rather than a single GET route.
    if (cache === undefined || ctx.request.method !== 'GET') {
      await next();
      ctx.response.header(STATUS_HEADER, 'BYPASS');
      return;
    }

    // Before the first wait: the transaction may end while a callback runs.
    const begunInTransaction = inTransaction(ctx);

    if (await rules.bypass(ctx, (message) => writeLine(ctx, (logger) => logger.warn(message)))) {
      await next();
      ctx.response.header(STATUS_HEADER, 'BYPASS');
      return;
    }

    // Read before `key` runs: a tenant or a locale set while it answers may be missing from the key.
    const scope = scopeOf(ctx);
    const key = customKey ? await rules.key(ctx) : defaultKey(ctx, scope);
    if (key === undefined) {
      await next();
      ctx.response.header(STATUS_HEADER, 'BYPASS');
      return;
    }

    const before = new Headers(ctx.response.snapshot().headers);
    // Nobody knows what a key the application wrote itself holds.
    const scopeInKey = !customKey || holdsScope(key, ctx.request.url, keyScope(scope));

    const hit = await readEntry(ctx, cache, key);
    if (hit !== undefined) {
      const notes = readNotes(hit.headers);
      if (notes !== undefined && servableTo(notes, credentialOf(ctx), credentialHeaders)) {
        replay(ctx.response, hit, notes);
        // Short-circuit: next() is NOT called, so the handler cannot overwrite
        // the replayed response.
        return;
      }
      // Not this request's to see; the entry stays for the requests it suits.
      void hit.body?.cancel().catch(() => {});
    }

    await next();

    const snapshot = ctx.response.snapshot();
    if (snapshot.streaming) {
      ctx.response.header(STATUS_HEADER, 'MISS');
      return;
    }

    const { status, headers, body } = snapshot;
    // Judged as varying on `Cookie` when a component said so.
    const judgement = judgeResponse(
      headers,
      ctx.state.get(COOKIE_DEPENDENT_RESPONSE_STATE_KEY) === true,
    );
    const platform = assessCacheability({
      method: ctx.request.method,
      status,
      headers,
      cacheableStatuses,
      localeInKey: scopeInKey && scope.locale !== undefined,
      allowedVary: [...credentialHeaders, ...(scopeInKey ? tenantHeaders(ctx, scope.tenant) : [])],
    });
    // Asked again after the handler: a guard behind this middleware may have signed the caller in.
    const shared = assessStorable({
      streaming: false,
      status,
      cacheableStatuses,
      headers,
      judgement,
      perVisitor: ctx.state.get(PER_VISITOR_RESPONSE_STATE_KEY) === true,
      authenticationFailed: ctx.state.has(AUTHENTICATION_FAILURE_STATE_KEY),
      // How long an entry stays fresh is the platform's own rule.
      freshSeconds: undefined,
      credential: credentialOf(ctx),
      credentialHeaders,
      before: scope,
      after: scopeOf(ctx),
    });

    if (platform.length === 0 && shared.length === 0) {
      if (begunInTransaction) {
        warnOnce(
          ctx,
          warned,
          'cloudflare-cache-api: nothing is stored for this route, because it runs inside a ' +
            'database transaction. Register cacheApiMiddleware before the middleware that opens it',
        );
      } else {
        const after = new Headers(headers);
        if (judgement.vary !== null) after.set('vary', judgement.vary);
        const stored = headerDifference(before, after);
        const expires = after.get('expires');
        const copy = buildStoredResponse(status, stored, judgement, body, { ttlSeconds, expires });
        await store(ctx, cache, key, copy);
      }
    } else {
      const late = shared.find((reason) => reason === 'tenant' || reason === 'locale');
      if (late !== undefined) {
        warnOnce(
          ctx,
          warned,
          `cloudflare-cache-api: nothing is stored for this route, because its ${late} was set ` +
            `after the cache lookup. Register cacheApiMiddleware after the ${late} middleware`,
        );
      } else if (platform.includes('vary')) {
        warnOnce(
          ctx,
          warned,
          'cloudflare-cache-api: a response whose Vary names a request header is not stored in ' +
            'the edge cache, which matches by URL only. Use cacheMiddleware for it, or leave ' +
            'Vary out when the response does not depend on that header. With a key of your own, ' +
            'the tenant header and Accept-Language need one built with cacheApiKey',
        );
      } else if (platform.includes('private') && namesSetCookieInPrivate(judgement.cacheControl)) {
        warnOnce(
          ctx,
          warned,
          'cloudflare-cache-api: Cache-Control: private=Set-Cookie is not stored in the edge ' +
            'cache; any private directive refuses it, as cacheMiddleware does. Drop Set-Cookie ' +
            'from cacheable responses instead',
        );
      }
    }

    ctx.response.header(STATUS_HEADER, 'MISS');
  };
}

/** Whether a database transaction is open; none is seen when every database instance has a name. */
function inTransaction(ctx: IRequestContext): boolean {
  return (
    ctx.services.has(CAPABILITIES.TRANSACTION_SCOPE) &&
    ctx.services.get(CAPABILITIES.TRANSACTION_SCOPE).isOpen()
  );
}

/** The tenant and locale by now. */
function scopeOf(ctx: IRequestContext): ResponseScope {
  return { tenant: ctx.request.tenant?.id, locale: ctx.request.locale };
}

/** The header that held the tenant and nothing else, for a key that holds the tenant too. */
function tenantHeaders(ctx: IRequestContext, tenant: string | undefined): readonly string[] {
  if (tenant === undefined) return [];
  return (ctx.state.get(TENANT_HEADERS_STATE_KEY) as readonly string[] | undefined) ?? [];
}

/** Reads an entry. A cache that fails must not fail the request, so that counts as a miss. */
async function readEntry(
  ctx: IRequestContext,
  cache: ICacheApi,
  key: string,
): Promise<Response | undefined> {
  try {
    return await cache.match(key);
  } catch (error) {
    reportFailure(ctx, 'edge cache read failed, the handler answers', error);
    return undefined;
  }
}

/** Logs a line once per middleware, when a logger is registered. */
function warnOnce(ctx: IRequestContext, warned: Set<string>, message: string): void {
  if (warned.has(message) || !ctx.services.has(CAPABILITIES.LOGGER)) return;
  warned.add(message);
  writeLine(ctx, (logger) => logger.warn(message, { path: ctx.request.path }));
}

/** Writes one line. A logger that throws must not fail the request. */
function writeLine(ctx: IRequestContext, write: (logger: ILogger) => void): void {
  try {
    if (ctx.services.has(CAPABILITIES.LOGGER)) {
      write(guardLogger(ctx.services.get<ILogger>(CAPABILITIES.LOGGER)));
    }
  } catch {
    // Nothing is left to report it to.
  }
}

/** Copies a cached response onto the framework response and ends it. */
function replay(response: IResponse, cached: Response, notes: EntryNotes): void {
  const stored: StoredHeader[] = [];
  for (const [names, mode] of [
    [notes.set, 'set'],
    [notes.add, 'add'],
    [PLATFORM_HEADERS, 'set'],
  ] as const) {
    for (const name of names) {
      const value = cached.headers.get(name);
      if (value !== null) stored.push([name, value, mode]);
    }
  }
  const headers = mergeStoredHeaders(response.snapshot().headers, stored);

  response.status(cached.status);
  for (const [name, value] of headers) response.header(name, value);
  response.header(STATUS_HEADER, 'HIT');

  // Streamed rather than buffered: the body is already a `ReadableStream` and
  // M42's `IResponse.stream` passes it through to the platform untouched, so a
  // large cached response never lands in memory.
  if (cached.body === null) {
    response.send();
    return;
  }
  response.stream(cached.body);
}

/**
 * Reads the notes of a stored copy.
 *
 * @returns The notes, or `undefined` for an entry this middleware did not write
 */
function readNotes(headers: Headers): EntryNotes | undefined {
  try {
    const notes = JSON.parse(decodeURIComponent(headers.get(NOTES_HEADER) ?? '')) as EntryNotes;
    const readable =
      [notes.set, notes.add].every((names) => Array.isArray(names)) &&
      [notes.vary, notes.cacheControl].every((v) => v === null || typeof v === 'string');
    return readable ? notes : undefined;
  } catch {
    return undefined;
  }
}

/** Builds the native `Response` handed to the cache. */
function buildStoredResponse(
  status: number,
  stored: readonly StoredHeader[],
  judgement: ResponseJudgement,
  body: Uint8Array | string | null,
  lifetimes: { readonly ttlSeconds: number | undefined; readonly expires: string | null },
): Response {
  const { ttlSeconds, expires } = lifetimes;
  const headers = new Headers();
  for (const [name, value] of stored) headers.set(name, value);

  // The platform reads the entry's lifetime from these two, so the copy has the complete ones even
  // where a middleware before the cache had set them. An `Expires` is a lifetime already.
  if (expires !== null) headers.set('expires', expires);
  const configured = ttlSeconds === undefined || expires !== null ? null : `max-age=${ttlSeconds}`;
  const lifetime = judgement.cacheControl ?? configured;
  if (lifetime !== null) headers.set('cache-control', lifetime);

  // A complete `Cache-Control` or `Expires` replaces the one the next request has already.
  const modeOf = ([name, , mode]: StoredHeader): StoredHeader[2] =>
    name === 'cache-control' || name === 'expires' ? 'set' : mode;
  const named = (mode: StoredHeader[2]): string[] =>
    stored.filter((header) => modeOf(header) === mode).map(([name]) => name);
  const notes: EntryNotes = { ...judgement, set: named('set'), add: named('add') };
  headers.set(NOTES_HEADER, encodeURIComponent(JSON.stringify(notes)));

  // `new Response(null)` is required for a status that forbids a body; passing
  // an empty string would throw for 204/304. Bytes are copied into a fresh
  // ArrayBuffer-backed view: `snapshot().body` may be backed by a
  // SharedArrayBuffer, which `BodyInit` does not accept, and the stored copy
  // outlives the request that produced it either way.
  const init: BodyInit | null =
    body === null ? null : typeof body === 'string' ? body : new Uint8Array(body);

  return new Response(init, { status, headers });
}

/**
 * Writes to the cache off the response path when the plugin is registered.
 *
 * **A failed write never fails the request.** The response has already been
 * produced by the time this runs, and a cache is an accelerator: letting
 * `put`'s rejection propagate would turn a perfectly good 200 into the kernel's
 * 500. `Cache.put` rejects for real and reachable reasons — an oversized
 * response, or a quota error — so this is a live path, not a defensive one.
 *
 * Every branch reports through {@linkcode reportWriteFailure} before the write
 * is awaited or handed on, so a cache rejection never reaches the generic
 * `waitUntil` reporter, which logs its message (M113d §10, F1). A host gets a
 * promise that already settles quietly. A `put` that throws synchronously is
 * reported the same way and nothing is handed on.
 *
 * `ctx.services.has` rather than a `try`/`catch` around `get`: the registry
 * throws on an unregistered token (common/src/registry.ts:96), and catching
 * would also swallow a genuine failure from the resolved service.
 */
async function store(
  ctx: IRequestContext,
  cache: ICacheApi,
  key: string,
  response: Response,
): Promise<void> {
  let written: Promise<void>;
  try {
    written = cache.put(key, response).catch((error: unknown) => {
      reportWriteFailure(ctx, error);
    });
  } catch (error) {
    // A custom cache may throw from `put` instead of rejecting; that is the
    // same failed write, reported once and never surfaced to the request.
    reportWriteFailure(ctx, error);
    return;
  }

  if (ctx.services.has(CAPABILITIES.CLOUDFLARE)) {
    const bindings = ctx.services.get<ICloudflareBindings>(CAPABILITIES.CLOUDFLARE);
    // A hostless registry's sink delegates to nothing (M113d §3.6): handing
    // the write to it abandons the write when the isolate is released, so it
    // is awaited exactly as the no-plugin branch below does. A replacement
    // provider's bindings are not in the hostless set and are trusted.
    if (!isHostlessRegistry(bindings)) {
      bindings.waitUntil(written);
      return;
    }
  }

  // No sink to extend the invocation past the response: awaiting is the only
  // way the write is not simply abandoned when the isolate is released.
  await written;
}

/**
 * Reports a cache-write failure through the logger, when one is registered.
 *
 * The record names the request PATH, never the cache key (M113d §10, D1). The
 * default key is the full URL with its query string plus the tenant id and
 * locale, and a custom `key` function may build any string; a query string can
 * carry a credential and a tenant id identifies a customer, so neither belongs
 * in a log an operator reads to learn which route failed.
 *
 * The error is logged by CLASS, not message (M113d §10, F1): a custom
 * {@linkcode ICacheApi} may quote the key it was given in its rejection, which
 * would carry the same query string and tenant id back into the record.
 */
function reportWriteFailure(ctx: IRequestContext, error: unknown): void {
  reportFailure(ctx, 'edge cache write failed, response served uncached', error);
}

/** Logs a failed cache call: the path and the error's class, see {@linkcode reportWriteFailure}. */
function reportFailure(ctx: IRequestContext, what: string, error: unknown): void {
  writeLine(ctx, (logger) =>
    logger.error(`cloudflare-cache-api: ${what}`, {
      path: ctx.request.path,
      error: error instanceof Error ? error.name : typeof error,
    }),
  );
}

/**
 * Whether `Cache-Control` names `Set-Cookie` in `private`'s field list, as a token
 * (`private=Set-Cookie`) or in a quoted list (`private="X-A, Set-Cookie"`). `false` for an
 * unreadable value.
 */
export function namesSetCookieInPrivate(cacheControl: string | null): boolean {
  const directives = cacheControl === null ? undefined : parseCacheControl(cacheControl);
  return (directives ?? []).some(
    ({ name, value = '' }) =>
      name === 'private' &&
      value.split(',').some((field) => field.trim().toLowerCase() === 'set-cookie'),
  );
}

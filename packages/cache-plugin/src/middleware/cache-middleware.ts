/**
 * Transparent response caching.
 *
 * On a HIT the stored response answers the request and the handler does not run. On a MISS the
 * handler runs and its response is stored when it may be shared. Which responses may be stored, and
 * which callers they may be served to, is decided by the rules in `@setu-ts/common/response-cache`,
 * twice: at the lookup, and again after the handler, when a guard behind the cache may have signed
 * the caller in.
 *
 * Only `GET` and `HEAD` requests are cached. Any other method runs the route untouched — no lookup,
 * no store, no sharing, no `X-Cache` header — because the key cannot hold a request body.
 *
 * @module
 */
import type { IRequestContext, MiddlewareFunction } from '@setu-ts/common';
import {
  accessWasDecided,
  AUTHENTICATION_FAILURE_STATE_KEY,
  CAPABILITIES,
  COOKIE_DEPENDENT_RESPONSE_STATE_KEY,
  ifNoneMatchMatches,
  PER_VISITOR_RESPONSE_STATE_KEY,
  routeMiddlewareOf,
} from '@setu-ts/common';
import type { RouteInfo } from '@setu-ts/common';
import type {
  RequestCredential,
  ResponseScope,
  ResponseStoreRefusal,
} from '@setu-ts/common/response-cache';
import {
  ageSeconds,
  assessStorable,
  freshnessSeconds,
  headerDifference,
  initialAgeSeconds,
  judgeResponse,
  mergeStoredHeaders,
  requestCredential,
  responseCacheRules,
  servableTo,
  varyNames,
} from '@setu-ts/common/response-cache';
import type { CachedResponsePayload, CacheMiddlewareOptions } from '../interfaces/index.ts';
import type { FollowedTransaction } from '../services/cache-service.ts';
import type { WriteTicket } from '../services/load-registry.ts';
import { warnSafely } from '../services/write-attempts.ts';
import type { Placed, Variants } from '../services/response-store.ts';
import { followTransaction, loggerOf, ResponseStore } from '../services/response-store.ts';
import { requestCacheKey } from '../utils/cache-key.ts';
import type { StoredResponse } from '../utils/cache-payload.ts';
import { encodeBody } from '../utils/cache-payload.ts';
import { checks } from '../utils/option-checks.ts';
import { classifyTtl } from '../utils/ttl.ts';

/** The request methods this middleware reads from and writes to the cache. */
const CACHEABLE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

/** The headers of a stored response that a 304 carries (RFC 9110 §15.4.5). */
const NOT_MODIFIED_HEADERS: ReadonlySet<string> = new Set([
  'cache-control',
  'content-location',
  'etag',
  'expires',
  'vary',
]);

/** The cache each middleware uses, for the check at start. */
const storeTokens = new WeakMap<MiddlewareFunction, string>();

/** What one middleware was configured with. */
interface Settings {
  readonly ttlSeconds: number | undefined;
  readonly cacheableStatuses: readonly number[];
  readonly credentialCookies: readonly string[] | undefined;
  readonly credentialHeaders: readonly string[];
  /** Whether the order warning was logged. */
  orderWarned: boolean;
}

/** One request on its way through the cache. */
interface Exchange {
  readonly ctx: IRequestContext;
  readonly next: () => Promise<void>;
  readonly settings: Settings;
  readonly responses: ResponseStore;
  /** The transaction the request came in; it may end before the lookup or the handler does. */
  readonly transaction: FollowedTransaction | undefined;
  readonly key: string;
  /** The response headers set before the cache. */
  readonly before: Headers;
  /** The tenant and locale in the key. */
  readonly scope: ResponseScope;
}

/** A response other requests may be answered with. */
interface Shareable {
  readonly response: StoredResponse;
  readonly placed: Placed;
}

/**
 * Creates the response-caching middleware.
 *
 * Register it after the middleware that sets the tenant and the locale, and after the guards of a
 * protected route: a HIT is answered without anything behind it.
 * When a cache read cannot reach its store, the handler answers with `X-Cache: MISS` and the
 * response is not stored. Set `whenUnavailable: 'refuse'` on the cache plugin to propagate the
 * read error.
 *
 * @param options - Optional middleware configuration
 * @returns The middleware function
 * @throws {RangeError} When `ttlSeconds` is not finite or too large, or a status is no whole number
 *   from 100 to 599
 * @throws {TypeError} When another option has the wrong type
 * @since 0.1.0
 */
export function cacheMiddleware(options?: CacheMiddlewareOptions): MiddlewareFunction {
  // Refused here, before any request runs a handler whose response could then
  // not be stored (V13-294): a `NaN` from an unset environment variable fails
  // at start-up, not as a 500 after the work is done.
  const rules = responseCacheRules('cache-plugin', options);
  classifyTtl(options?.ttlSeconds);
  const token = checks.text('store', options?.store) ?? CAPABILITIES.CACHE;
  const settings: Settings = {
    ttlSeconds: options?.ttlSeconds,
    cacheableStatuses: rules.cacheableStatuses,
    credentialCookies: rules.credentialCookies,
    credentialHeaders: rules.credentialHeaders,
    orderWarned: false,
  };

  const middleware: MiddlewareFunction = async (ctx, next) => {
    if (!CACHEABLE_METHODS.has(ctx.request.method.toUpperCase())) {
      await next();
      return;
    }
    // Before the first wait: the transaction may end while a callback runs.
    const transaction = followTransaction(ctx, token);
    if (
      await rules.bypass(ctx, (message) =>
        warnSafely(loggerOf(ctx), message, { path: ctx.request.path }),
      )
    ) {
      await next();
      return;
    }
    const { key, scope } = await requestCacheKey(ctx, rules);
    const exchange: Exchange = {
      ctx,
      next,
      settings,
      responses: new ResponseStore(ctx, token),
      transaction,
      key,
      before: new Headers(ctx.response.snapshot().headers),
      scope,
    };
    const answer = await answerFromCache(exchange);
    if (answer === undefined) ctx.response.header('X-Cache', 'MISS');
    else replay(exchange, answer.response, answer.status);
  };
  storeTokens.set(middleware, token);
  return middleware;
}

/**
 * Checks that every cache named by a route's `cacheMiddleware` is registered. A middleware on the
 * global pipeline cannot be seen here; it reports a missing cache at its first request.
 *
 * @param routes - The application's routes
 * @param isRegistered - Whether a token is registered
 * @returns Every missing token, once
 * @internal
 */
export function missingStoreTokens(
  routes: readonly RouteInfo[],
  isRegistered: (token: string) => boolean,
): readonly string[] {
  const tokens = routes
    .flatMap((route) => routeMiddlewareOf(route.definition))
    .map((middleware) => storeTokens.get(middleware))
    .filter((token) => token !== undefined);
  return [...new Set(tokens)].filter((token) => !isRegistered(token));
}

/** Finds an answer for a request, or runs its handler and gives `undefined`. */
async function answerFromCache(
  exchange: Exchange,
): Promise<{ response: StoredResponse; status: 'HIT' | 'COALESCED' | 'MISS' } | undefined> {
  const { ctx, settings, responses, key, transaction } = exchange;
  const { headers } = ctx.request;
  const credential = credentialOf(ctx, settings);
  const found = await responses.lookUp(key, headers);
  if (
    found.response !== undefined &&
    servableTo(found.response.payload, credential, settings.credentialHeaders)
  ) {
    return { response: found.response, status: 'HIT' };
  }

  let { variants, at } = found;
  if (found.unavailable === true && transaction !== undefined && transaction.committed !== true) {
    at = undefined;
  }
  let ownRun: Promise<Shareable | undefined> | undefined;
  // Only requests that carry nothing personal share a run, and only with an equal one.
  while (credential === 'none' && at !== undefined) {
    const known = variants;
    const outcome = await responses.share(key, at, (ticket) => {
      ownRun = runHandler(exchange, known, found.unavailable, ticket);
      return ownRun;
    });
    // The handler's own request came back to the same route.
    if (outcome.ok === 'recursive') break;
    if (!outcome.joined) {
      if (!outcome.ok) throw outcome.error;
      return undefined;
    }
    // Another request's failure, or a response that is not for everyone, is never passed on.
    if (!outcome.ok || outcome.value === undefined) break;
    // A handler that has started answers its own request.
    if (ownRun !== undefined) break;
    const { response, placed } = outcome.value;
    if (found.unavailable === true) {
      if (placed.variants !== undefined || varyNames(response.payload.vary).length !== 0) break;
      return { response, status: 'MISS' };
    }
    if (placed.variants === undefined) return { response, status: 'COALESCED' };
    const mine = await responses.variantAt(key, placed.variants, headers);
    if (mine === placed.at) return { response, status: 'COALESCED' };
    // The response depends on a header this request sends differently.
    variants = placed.variants;
    at = mine;
  }
  if (ownRun === undefined) await runHandler(exchange, variants, found.unavailable);
  else await ownRun;
  return undefined;
}

/**
 * Runs the handler, and stores its response when the rules allow it.
 *
 * @param exchange - The request
 * @param known - The names in force at the lookup
 * @param unavailable - Whether a lookup read failed because the store was unavailable
 * @param shared - The ticket of a run other requests wait for
 * @returns The response, when others may be answered with it
 */
async function runHandler(
  exchange: Exchange,
  known: Variants | undefined,
  unavailable: boolean | undefined,
  shared?: WriteTicket,
): Promise<Shareable | undefined> {
  const { ctx, next, settings, responses, transaction, key, before, scope } = exchange;
  const run = async (ticket: WriteTicket): Promise<Shareable | undefined> => {
    await next();
    const snapshot = ctx.response.snapshot();
    // Judged as varying on `Cookie` when a component said so; the live response is not changed.
    const judgement = judgeResponse(
      snapshot.headers,
      ctx.state.get(COOKIE_DEPENDENT_RESPONSE_STATE_KEY) === true,
    );
    const now = responses.now();
    const ttlSeconds = responses.ttlSeconds(settings.ttlSeconds);
    const freshSeconds = freshnessSeconds(snapshot.headers, ttlSeconds, now) ?? ttlSeconds;
    const refusals = assessStorable({
      streaming: snapshot.streaming,
      status: snapshot.status,
      cacheableStatuses: settings.cacheableStatuses,
      headers: snapshot.headers,
      judgement,
      perVisitor: ctx.state.get(PER_VISITOR_RESPONSE_STATE_KEY) === true,
      authenticationFailed: ctx.state.has(AUTHENTICATION_FAILURE_STATE_KEY),
      freshSeconds,
      credential: credentialOf(ctx, settings),
      credentialHeaders: settings.credentialHeaders,
      before: scope,
      after: scopeOf(ctx),
    });
    warnAboutOrder(exchange, refusals);
    if (refusals.length > 0 || snapshot.streaming) return undefined;

    const after = new Headers(snapshot.headers);
    if (judgement.vary !== null) after.set('vary', judgement.vary);
    const payload: CachedResponsePayload = {
      status: snapshot.status,
      headers: headerDifference(before, after),
      ...encodeBody(snapshot.body),
      ...judgement,
      storedAt: now,
      expiresAt: now + freshSeconds * 1000,
      age: initialAgeSeconds(snapshot.headers, now),
    };
    const placed = await responses.place({
      key,
      known,
      payload,
      localeInKey: scope.locale !== undefined,
      freshSeconds,
      headers: ctx.request.headers,
      ticket,
      transaction,
      ...(unavailable === true ? { unavailable } : {}),
    });
    return placed && { response: { payload, body: snapshot.body }, placed };
  };
  return shared === undefined ? await responses.withTicket(key, run) : await run(shared);
}

/** Answers a request with a stored response. */
function replay(
  { ctx, responses }: Exchange,
  { payload, body }: StoredResponse,
  status: 'HIT' | 'COALESCED' | 'MISS',
): void {
  const { response, request } = ctx;
  const headers = mergeStoredHeaders(response.snapshot().headers, payload.headers);
  const etag = headers.find(([name]) => name === 'etag')?.[1];
  const wanted = request.headers.get('if-none-match');
  const unchanged =
    status !== 'MISS' &&
    payload.status < 300 &&
    etag !== undefined &&
    wanted !== null &&
    ifNoneMatchMatches(wanted, etag);

  response.status(unchanged ? 304 : payload.status);
  if (unchanged || body === null) response.send();
  else if (typeof body === 'string') response.text(body);
  else response.send(body);
  // After the body: `text()` and `send()` set a content type of their own when none is set.
  for (const [name, value] of headers) {
    if (!unchanged || NOT_MODIFIED_HEADERS.has(name)) response.header(name, value);
  }
  if (status !== 'MISS')
    response.header('Age', String(ageSeconds(payload.storedAt, responses.now(), payload.age)));
  response.header('X-Cache', status);
}

/** What a request carries by now. */
function credentialOf(ctx: IRequestContext, settings: Settings): RequestCredential {
  return requestCredential({
    headers: ctx.request.headers,
    credentialCookies: settings.credentialCookies,
    credentialHeaders: settings.credentialHeaders,
    principal: ctx.request.user !== undefined,
    accessDecided: accessWasDecided(ctx),
  });
}

/** The tenant and locale by now. */
function scopeOf(ctx: IRequestContext): ResponseScope {
  return { tenant: ctx.request.tenant?.id, locale: ctx.request.locale };
}

/** Says once that the cache runs before the tenant or the locale is known. */
function warnAboutOrder(
  { ctx, settings }: Exchange,
  refusals: readonly ResponseStoreRefusal[],
): void {
  const late = refusals.find((reason) => reason === 'tenant' || reason === 'locale');
  if (late === undefined || settings.orderWarned) return;
  settings.orderWarned = true;
  warnSafely(
    loggerOf(ctx),
    `cacheMiddleware stores nothing for this route: its ${late} was set after the cache lookup. ` +
      `Register cacheMiddleware after the ${late} middleware (globally with a higher priority number).`,
    { path: ctx.request.path },
  );
}

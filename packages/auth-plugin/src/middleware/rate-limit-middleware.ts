/**
 * Rate limiting middleware factory.
 *
 * Fixed-window counter with 429 short-circuit, Retry-After and the
 * `RateLimit`/`RateLimit-Policy` fields of
 * draft-ietf-httpapi-ratelimit-headers-11, and a pluggable store (memory or
 * Redis).
 *
 * @module
 */

import type {
  HandlerResult,
  IRequestContext,
  IRuntimeServices,
  MiddlewareFunction,
  PathPattern,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  CLIENT_IP_STATE_KEY,
  usablePrincipal,
  createPathMatcher,
  describeValueKind,
  optionChecks,
  respondWithError,
  withRateLimitMetadata,
} from '@setu-ts/common';
import type { RateLimitStore } from '../stores/rate-limit-store.ts';
import { MemoryRateLimitStore } from '../stores/rate-limit-store.ts';
import { quotaProblemInit } from '../quota/refusal.ts';
import { assertIpv6Prefix, clientNetwork, DEFAULT_IPV6_PREFIX } from '../utils/client-network.ts';
import { requireMethods, textOption } from '../utils/options.ts';
import { callStore } from '../utils/store-fault.ts';

/**
 * Options for rate limiting middleware.
 */
export interface RateLimitOptions {
  /** Time window in milliseconds; a positive integer. */
  readonly windowMs: number;
  /** Max requests per window per key; an integer from 0 to 999999999999999. */
  readonly max: number;
  /**
   * Custom store implementation. If omitted, a MemoryRateLimitStore is built lazily.
   * `null`, or a store without `increment`, throws a `TypeError` when the
   * middleware is built (since 0.15.0).
   *
   * Several limiters may share one store: each counter key is
   * `p:<length>:<policyName>|w:<windowMs>|<keyGenerator(ctx)>`, so limiters
   * count separately unless they have the same `policyName` AND `windowMs`, in
   * which case they share one budget on purpose.
   */
  readonly store?: RateLimitStore;
  /**
   * Key generator function. Defaults to {@linkcode defaultRateLimitKey}, which
   * prefers the authenticated principal, then the client IP published by
   * `ipSecurityMiddleware`, then `IRequest.ip`, and only then `'anonymous'`.
   *
   * Supply your own when none of those identify a caller in your deployment —
   * an `'anonymous'` key makes the limiter a single GLOBAL counter (see the note
   * on {@linkcode defaultRateLimitKey}).
   *
   * It may answer the key or a promise of it (a promise since 0.15.0). An answer
   * that is not a non-empty string rejects the request with a `TypeError` before
   * the store is asked. An option that is not a function is refused with a
   * `TypeError` when the middleware is built; only `undefined` means the default.
   */
  readonly keyGenerator?: (ctx: IRequestContext) => string | Promise<string>;
  /**
   * The length of the IPv6 network the default key counts, from 32 to 128;
   * default 64, the network one subscriber usually holds. An IPv4 caller is
   * counted per address.
   *
   * Read only by {@linkcode defaultRateLimitKey}. With a `keyGenerator` of your
   * own it is refused: pass it to `defaultRateLimitKey(ctx, ipv6Prefix)` inside
   * the generator instead.
   *
   * @since 0.15.0
   */
  readonly ipv6Prefix?: number;
  /**
   * Message returned in the 429 body (default `'Rate limit exceeded'`). Any
   * text is legal, the empty one included; a value that is not text is refused
   * with a `TypeError` when the middleware is built.
   */
  readonly message?: string;
  /**
   * Emit the `RateLimit` and `RateLimit-Policy` header fields of
   * draft-ietf-httpapi-ratelimit-headers-11 (default: true). A value that is
   * not a boolean is refused with a `TypeError` when the middleware is built;
   * only `undefined` means the default.
   */
  readonly standardHeaders?: boolean;
  /**
   * The quota policy name emitted in `RateLimit-Policy`, `RateLimit` and the
   * 429 body's `violated-policies` extension (default: `'default'`).
   *
   * Give two stacked limiters different names: both append one member to each
   * list field, so a shared name makes the two budgets indistinguishable to a
   * client.
   *
   * Any other value than non-empty printable ASCII text, `null` included,
   * throws a `TypeError` when the middleware is built.
   *
   * @since 0.12.0
   */
  readonly policyName?: string;
  /**
   * Paths exempted from the limiter, matched against `IRequest.path`. A string
   * is an EXACT match; a `RegExp` is tested against the path.
   *
   * Omitted, this is {@linkcode DEFAULT_RATE_LIMIT_EXCLUDED_PATHS} — the six
   * operational paths the framework's own plugins serve. That default exists
   * because the limiter is documented as a global middleware and the CLI
   * scaffolds Kubernetes probes pointing at `/live` and `/ready`: without it,
   * an exhausted bucket answers the liveness probe `429` and the kubelet
   * restarts a container whose only fault is that it is under load.
   *
   * Pass `[]` to exempt nothing, which is the pre-0.5.0 behaviour.
   *
   * Any other value than a list of paths that start with `/` or regular
   * expressions, `null` included, throws a `TypeError` when the middleware is
   * built.
   *
   * @since 0.5.0
   */
  readonly exclude?: readonly PathPattern[];
}

/**
 * The operational paths {@linkcode RateLimitOptions.exclude} exempts by
 * default: the framework's health, metrics and OpenAPI routes plus the
 * interactive docs. The same six `tenantMiddleware` exempts, deliberately —
 * one list to remember rather than two.
 *
 * @since 0.5.0
 */
export const DEFAULT_RATE_LIMIT_EXCLUDED_PATHS: readonly PathPattern[] = [
  '/live',
  '/ready',
  '/health',
  '/metrics',
  '/openapi.json',
  '/docs',
];

/**
 * The largest integer an RFC 9651 `sf-integer` can carry (RFC 9651 §3.3.1:
 * at most 15 decimal digits).
 */
const MAX_SF_INTEGER = 999_999_999_999_999;

/**
 * Serializes a string as an RFC 9651 Structured Fields `sf-string`.
 *
 * Wraps the value in double quotes and escapes each `\` as `\\` and each `"`
 * as `\"` (RFC 9651 §4.1.6). Exported from this module — but not from
 * `src/index.ts` — so the escaping can be unit-tested directly.
 *
 * @param value - The raw policy name
 * @returns The quoted, escaped `sf-string`
 * @since 0.12.0
 */
export function serializeSfString(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/**
 * Rate limiting middleware factory.
 *
 * On each request, increments the counter for the resolved key. If count > max,
 * short-circuits with a 429 response (`Retry-After`, `RateLimit` and
 * `RateLimit-Policy` fields set, next() NOT called). Otherwise sets the header
 * fields and proceeds to next().
 *
 * Both header fields are Structured Field Lists (RFC 9651), so each limiter
 * APPENDS one member: stacking two limiters on one route yields one member per
 * policy rather than one field overwriting the other.
 *
 * Registered globally — the usage below, and the one `docs/auth-limits-events.md` shows — the
 * limiter sees the operational probes too, so
 * {@linkcode RateLimitOptions.exclude} exempts them by default. Widen or
 * narrow that list rather than dropping it: an exhausted bucket that refuses
 * `/live` gets the container restarted.
 *
 * The returned function carries a rate-limit brand (`rateLimitMetadataOf`), so
 * on a route's own `middleware` array `@setu-ts/openapi-plugin` documents its
 * `429` and headers. An app-wide limiter is invisible to the generator; such
 * an application declares the `429` on its routes. A wrapper around this
 * limiter must re-brand itself with `withRateLimitMetadata`.
 *
 * @example
 * ```typescript
 * app.middleware.add(rateLimitMiddleware({
 *   windowMs: 60000,
 *   max: 100,
 *   // The six operational paths are exempt by default; add your own.
 *   exclude: [...DEFAULT_RATE_LIMIT_EXCLUDED_PATHS, /^\/internal\//],
 * }));
 * ```
 * @param options - The window, the budget and how requests are counted
 * @returns The middleware
 * @throws {RangeError} When `max`, `windowMs` or `ipv6Prefix` is out of range
 * @throws {TypeError} When `store`, `policyName`, `keyGenerator`, `message`,
 *   `standardHeaders` or `exclude` is not usable, or `ipv6Prefix` is set beside
 *   a `keyGenerator`
 */
export function rateLimitMiddleware(options: RateLimitOptions): MiddlewareFunction {
  const { windowMs, max } = options;
  if (!Number.isSafeInteger(max) || max < 0 || max > MAX_SF_INTEGER) {
    throw new RangeError(
      `rateLimitMiddleware: max must be an integer from 0 to 999999999999999; received ${describeValueKind(max)}`,
    );
  }
  // Redis `PEXPIRE` refuses a fractional value after `INCR` has already created
  // the key, leaving a counter that never expires.
  if (!Number.isSafeInteger(windowMs) || windowMs <= 0) {
    throw new RangeError(
      `rateLimitMiddleware: windowMs must be a positive integer number of milliseconds; received ${describeValueKind(windowMs)}`,
    );
  }
  const policyNameOption = options.policyName;
  if (
    policyNameOption !== undefined &&
    (typeof policyNameOption !== 'string' || !/^[\x20-\x7E]+$/.test(policyNameOption))
  ) {
    throw new TypeError(
      'rateLimitMiddleware: policyName must be non-empty printable ASCII; received ' +
        describeValueKind(policyNameOption),
    );
  }
  const policyName = policyNameOption ?? 'default';
  // Checked here, once, so a wrong value refuses when the middleware is built,
  // not at the first request. For the options below only `undefined` means "left out".
  const checks = optionChecks('rateLimitMiddleware');
  const keyGeneratorOption = checks.func('keyGenerator', options.keyGenerator);
  const message =
    textOption(options.message, 'message', 'rateLimitMiddleware') ?? 'Rate limit exceeded';
  const standardHeaders = checks.boolean('standardHeaders', options.standardHeaders) ?? true;
  const exclude = checks.pathPatterns('exclude', options.exclude);
  // Checked here, once, so a wrong length refuses when the middleware is built, not at the
  // first request.
  const ipv6Prefix =
    options.ipv6Prefix === undefined
      ? DEFAULT_IPV6_PREFIX
      : assertIpv6Prefix(options.ipv6Prefix, 'rateLimitMiddleware');
  if (keyGeneratorOption !== undefined && options.ipv6Prefix !== undefined) {
    throw new TypeError(
      'rateLimitMiddleware: ipv6Prefix is not read beside keyGenerator; pass it to ' +
        'defaultRateLimitKey(ctx, ipv6Prefix) inside the generator instead',
    );
  }
  const keyGenerator: (ctx: IRequestContext) => string | Promise<string> =
    keyGeneratorOption ?? ((ctx) => defaultRateLimitKey(ctx, ipv6Prefix));
  // Every counter key carries the policy name and the window, so limiters that
  // share a store count separately unless they share both — a deliberate shared
  // budget. The name is length-prefixed so no name can end inside another's
  // namespace (V13-298).
  const keyNamespace = `p:${policyName.length}:${policyName}|w:${windowMs}|`;
  // Precomputed once at registration, never per request.
  //
  // `w` needs no sf-integer check of its own: `windowMs` is a safe integer, so
  // `ceil(9007199254740991 / 1000)` has 13 digits, well inside the 15-digit
  // maximum.
  const windowSeconds = Math.ceil(windowMs / 1000);
  const policyItem = serializeSfString(policyName);
  const policyHeader = `${policyItem};q=${max};w=${windowSeconds}`;
  // Partitioned once at registration, never per request.
  const isExcluded = createPathMatcher(exclude ?? DEFAULT_RATE_LIMIT_EXCLUDED_PATHS);

  const givenStore = options.store;
  let store: RateLimitStore | undefined =
    givenStore === undefined
      ? undefined
      : requireMethods('rateLimitMiddleware', 'store', givenStore, ['increment']);
  // The memory store is built at the first request, once, because it needs its runtime.

  // Branded so a documentation generator can list the 429 and the headers
  // this limiter actually sends (M137b §3.4).
  const limiter = async (
    ctx: IRequestContext,
    next: () => Promise<void>,
  ): Promise<void | HandlerResult> => {
    // An exempt path skips the limiter entirely: no counter is incremented, so
    // a probe cannot consume the budget a real caller needs, and no
    // `RateLimit`/`RateLimit-Policy` fields are written for a request the limit
    // does not govern.
    if (isExcluded(ctx.request.path)) {
      await next();
      return;
    }

    // The key is resolved, and refused, before the store is touched: a generator
    // that answers nothing usable must not count against any bucket.
    const generated = await callStore('auth-plugin: rate-limit keyGenerator', () =>
      keyGenerator(ctx),
    );
    if (typeof generated !== 'string' || generated === '') {
      // The value stays out of the message: a key can carry text a client chose.
      throw new TypeError('rateLimitMiddleware: keyGenerator must answer a non-empty string');
    }

    const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
    if (store === undefined) {
      store = new MemoryRateLimitStore(runtime);
    }
    const counterStore = store;

    const key = keyNamespace + generated;
    const result = await callStore('auth-plugin: rate-limit store', () =>
      counterStore.increment(key, windowMs),
    );
    const now = runtime.now();
    // The limiter is an abuse control, so a store it cannot read refuses rather
    // than serves — it fails closed, like an authorization check. A `count` that
    // is not a non-negative whole number, or a `resetTime` that is not finite,
    // is treated as an exhausted bucket for a full window, and the ordinary 429
    // path below answers it. A finite fractional `resetTime` is readable: it
    // only rounds `t` up.
    const readable =
      Number.isSafeInteger(result.count) && result.count >= 0 && Number.isFinite(result.resetTime);
    const count = readable ? result.count : max + 1;
    // Delta-seconds until the window resets — used for Retry-After AND the
    // draft-11 `t` parameter. Clamped to zero: a store can report a reset that
    // has already passed (clock skew, a Redis key expiring mid-call), and
    // delta-seconds is non-negative in both RFC 9110 and the draft. Clamped
    // above at the sf-integer maximum because both fields are RFC 9651
    // integers.
    const resetAfter = readable
      ? Math.min(MAX_SF_INTEGER, Math.max(0, Math.ceil((result.resetTime - now) / 1000)))
      : Math.min(MAX_SF_INTEGER, windowSeconds);

    if (standardHeaders) {
      const remaining = Math.max(0, max - count);
      ctx.response
        .appendHeader('RateLimit-Policy', policyHeader)
        .appendHeader('RateLimit', `${policyItem};r=${remaining};t=${resetAfter}`);
    }

    if (count > max) {
      // Short-circuit: 429 with headers, no next().
      //
      // The body goes through the error responder seam rather than a raw
      // `.json()`. M70f routed every first-party short-circuit through it and
      // missed this one — presumably because the limiter is middleware rather
      // than a guard — which left the single status a client is most likely to
      // handle as the one status that ignored the application's configured
      // error format. `Retry-After` is written first so it survives whichever
      // formatter answers.
      ctx.response.header('Retry-After', String(resetAfter));
      respondWithError(ctx, quotaProblemInit(policyName, message));
      return;
    }

    await next();
  };
  return withRateLimitMetadata(limiter, { standardHeaders });
}

/**
 * Default rate-limit key, in order of preference:
 *
 * 1. `ctx.request.user?.id` — the authenticated principal, when auth middleware ran first.
 * 2. `ctx.state.get(CLIENT_IP_STATE_KEY)` — the client IP `ipSecurityMiddleware` publishes.
 *    With proxy trust off it publishes the socket peer. **See the warning below:
 *    `trustProxy` alone can make this key attacker-controlled.**
 * 3. `ctx.request.ip` — the socket peer on Node, Deno and Bun (M113n), normalized
 *    from IPv4-mapped IPv6. Workers and plain fetch calls have no peer.
 * 4. `'anonymous'`.
 * A forwarded entry that is not an address resolves no client, so the key falls back to the socket peer, or `'anonymous'` without one.
 *
 * An IP-keyed caller is counted by its network (`clientNetwork`): an
 * IPv6 address by the first `ipv6Prefix` bits of it (a `/64` by default, the
 * allocation one subscriber holds), an IPv4 address — mapped, NAT64 or translated
 * alike — by the address itself.
 *
 * **The `'anonymous'` fallback makes the limiter one GLOBAL counter** — `max`
 * requests per window across ALL callers, which both starves legitimate traffic
 * and fails to limit any individual client. Socket-serving adapters now count
 * per peer even without IP security. Behind a proxy, register IP security to
 * resolve clients rather than proxies; on Workers supply a trusted header or
 * your own `keyGenerator`. Put the limiter after authentication to count users.
 *
 * **`trustProxy: true` alone is not enough, and this is the sharper hazard of
 * the two.** It resolves the LEFTMOST entry of the proxy header, which is safe
 * only behind a proxy that OVERWRITES that header. The standard nginx idiom
 * (`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for`) APPENDS, so a
 * request arriving with a forged `X-Forwarded-For: 7.7.7.7` reaches the
 * application as `7.7.7.7, 198.51.100.9` and this function keys the limiter on
 * the value the caller chose — rotating it defeats the budget entirely, which is
 * worse than the global counter above because it looks configured. Behind an
 * appending proxy, set `ipSecurityMiddleware({ trustProxy: true, trustedProxies })`
 * (or `proxyHops`) so the client is resolved from the right.
 *
 * @param ctx - The request context
 * @param ipv6Prefix - The length of the IPv6 network an IP-keyed caller is counted by, from
 *   32 to 128 (default 64). @since 0.15.0
 * @returns The key to count against
 * @throws {RangeError} Unless `ipv6Prefix` is an integer from 32 to 128
 * @since 0.1.0
 */
export function defaultRateLimitKey(
  ctx: IRequestContext,
  ipv6Prefix: number = DEFAULT_IPV6_PREFIX,
): string {
  assertIpv6Prefix(ipv6Prefix, 'defaultRateLimitKey');
  const userId = usablePrincipal(ctx.request.user)?.id;
  if (userId !== undefined) {
    return `user:${userId}`;
  }
  const stateIp = ctx.state.get(CLIENT_IP_STATE_KEY);
  if (typeof stateIp === 'string' && stateIp !== '') {
    return `ip:${clientNetwork(stateIp, ipv6Prefix)}`;
  }
  const requestIp = ctx.request.ip;
  if (requestIp !== undefined && requestIp !== '') {
    return `ip:${clientNetwork(requestIp, ipv6Prefix)}`;
  }
  return 'anonymous';
}

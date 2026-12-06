/**
 * Router — programmatic route registration with method-based matching,
 * parameter extraction, group facades, and static-over-param preference.
 *
 * Route matching is delegated to Hono as of Milestone 22; the kernel
 * maintains a `RouteEntry` map so it can return `{ definition, params }`
 * in the same shape the pipeline terminal expects, and apply its own
 * deterministic tie-break (§3.6) when Hono returns multiple candidates.
 *
 * @module
 */
import { RouteRegistrationError } from '@setu-ts/common';
import type {
  HttpMethod,
  IRouterApi,
  RouteDefinition,
  RouteHandler,
  RouteInfo,
} from '@setu-ts/common';

import { parsePattern, staticSegmentCount, wildcardSegmentCount } from './route-matcher.ts';

export interface RouteEntry {
  pattern: string;
  method: HttpMethod;
  definition: RouteDefinition;
  index: number;
  /**
   * Static-segment count — hoisted to registration time (AI_GUIDELINES §14) and
   * read by the tie-break in {@linkcode Router.match}.
   *
   * The parsed `Segment[]` it is derived from is deliberately NOT retained: it
   * was stored on every entry and read by nothing once Hono took over matching
   * in M22.
   */
  statics: number;
  /**
   * Wildcard-segment count — hoisted at registration beside {@linkcode
   * RouteEntry.statics} and read ASCENDING by the tie-break in {@linkcode
   * Router.match}.
   *
   * Before M70g a `*` was counted as a static segment, so `/*` tied with
   * `/openapi.json` and outranked `/a/:id`. Counting it separately is what makes
   * an application catch-all sort last instead of eating every single-segment
   * route registered after it.
   */
  wildcards: number;
  /**
   * The developer's parameter names, in pattern order. Hono sees the pattern
   * with each parameter renamed to the kernel's own `p0`, `p1`, …, and
   * {@linkcode decodeParams} maps the captured values back to these names, so
   * no developer-chosen name is ever a key on Hono's parameter object.
   */
  paramNames: readonly string[];
  /** Plugin that registered this route, if it was registered by a plugin. */
  owner?: string;
}

/**
 * A route registration reported to the diagnostics collector at its owning
 * mutation boundary, carrying only bounded registration primitives.
 *
 * @since 0.8.0
 */
export interface RouteRegistrationEvent {
  readonly kind: 'register';
  /** The entry's insertion index — the identity dispatch uses to name the route. */
  readonly entryIndex: number;
  /**
   * The method as registered — typed as the raw string deliberately, because
   * projecting onto the supported verb vocabulary is the COLLECTOR's decision
   * (unsupported input is omitted there, never widened).
   */
  readonly method: string;
  /** The COMPLETE registered pattern, including any group prefix. */
  readonly pattern: string;
  /** The plugin that registered the route, when one was registering. */
  readonly owner: string | undefined;
  /** How many middleware stages the route's definition declares. */
  readonly middlewareCount: number;
}

// Hono imports — use TrieRouter (not the default SmartRouter) because the
// kernel's tie-break (§3.6) needs Hono to return EVERY overlapping candidate
// for a path so it can re-rank them by static-segment count + registration
// order. TrieRouter yields all candidates and never raises RegExpRouter's
// UnsupportedPathError on overlapping param patterns, like the LinearRouter
// M22 chose; unlike it, TrieRouter compiles routes into a tree at registration
// instead of re-parsing every pattern on every request (13-20% of request CPU
// on Bun, 2026-10-28). Extracted params are strings either way.
import { Hono } from 'hono';
import { TrieRouter } from 'hono/router/trie-router';
import type { Context as HonoContext, Next as HonoNext } from 'hono';

/**
 * Programmatic router implementing {@linkcode IRouterApi}. Supports all 7
 * HTTP verbs, route groups with prefix composition, and static-over-param
 * matching preference.
 *
 * @since 0.3.0
 */
/**
 * Key under which a route's {@linkcode RouteEntry} is carried on the stub
 * handler Hono holds, so a match resolves the entry with a property read
 * rather than a string key and a `Map` lookup on every request (M87).
 */
const ROUTE_ENTRY = Symbol('setu.router.entry');

/** Shared empty params. Frozen, so a caller cannot mutate it into a shared surprise. */
const EMPTY_PARAMS: Record<string, string> = Object.freeze({});

/**
 * Decodes Hono's raw (still percent-encoded) param values.
 *
 * Hono's low-level `router.match()` returns raw values — decoding normally
 * happens in Hono's Context layer, which the kernel bypasses — so this
 * preserves pre-M22 parity with the from-scratch matcher, which decoded per
 * segment.
 *
 * Two allocations are avoided relative to the straightforward form (M87): a
 * route with no params returns the shared frozen object rather than a fresh
 * `{}`, and `decodeURIComponent` is skipped for a value containing no `%`,
 * where it is an identity function (it does not decode `+`).
 *
 * @param raw - Hono's raw param record
 * @returns The decoded params, or `null` when a value carries a malformed escape
 */
function decodeParams(
  raw: Record<string, string>,
  names: readonly string[],
): Record<string, string> | null {
  let params: Record<string, string> | undefined;
  // Only the kernel's own keys are read, by index, so the shape of Hono's
  // object — null-prototype or a plain `{}`, which TrieRouter uses after a
  // `*` segment — cannot matter: an inherited `constructor` or `toString`
  // there answered every request with a 500 (security re-audit N6).
  for (let index = 0; index < names.length; index++) {
    const value = raw[internalParameterKey(index)];
    // An optional parameter the request omitted has no value.
    if (value === undefined) continue;
    const name = names[index]!;
    // Two parameters sharing a name keep the first value, as before.
    if (params !== undefined && Object.hasOwn(params, name)) continue;
    let decoded: string;
    if (value.includes('%')) {
      try {
        decoded = decodeURIComponent(value);
      } catch {
        return null;
      }
    } else {
      decoded = value;
    }
    (params ??= {})[name] = decoded;
  }
  return params ?? EMPTY_PARAMS;
}

/** The kernel's own parameter keys, built once per index rather than per request. */
const INTERNAL_PARAMETER_KEYS: string[] = [];

/**
 * The key a route's `index`-th parameter has on Hono's parameter object.
 *
 * @param index - The parameter's position in its pattern
 * @returns `p` followed by the index
 */
function internalParameterKey(index: number): string {
  return (INTERNAL_PARAMETER_KEYS[index] ??= `p${index}`);
}

/**
 * Renames every `:name` parameter in a pattern to the kernel's own key, keeping
 * a final `?`, and returns the developer's names in pattern order.
 *
 * @param pattern - The pattern with a leading slash, already inside the grammar
 * @returns The renamed pattern and the original names
 */
function internalParameters(pattern: string): {
  readonly pattern: string;
  readonly names: readonly string[];
} {
  const names: string[] = [];
  const renamed = pattern
    .split('/')
    .map((segment) => {
      if (segment.charCodeAt(0) !== 58) return segment;
      const optional = segment.endsWith('?');
      const key = internalParameterKey(names.length);
      names.push(segment.slice(1, optional ? -1 : undefined));
      return optional ? `:${key}?` : `:${key}`;
    })
    .join('/');
  return { pattern: renamed, names };
}

/**
 * A `:name{…}` parameter — Hono's regular-expression constraint syntax. Refused
 * at registration: it is not part of the kernel's route grammar, the kernel's
 * static-over-parameter ranking does not model it, and under TrieRouter a
 * constraint that can match `/` (`/files/:path{.+}/download`) costs time
 * quadratic in the path's segment count — an 8 KB path blocked the event loop
 * for ~313 ms (security audit F2).
 */
const REGEX_PARAMETER = /(?:^|\/):[^/]*\{/;

/**
 * A route parameter name: LinearRouter's `:\w+` before 0.11.0, so `:1st` is a
 * name as it was. `__proto__` is excluded: the kernel builds `ctx.params` as a
 * plain object, where that name would hit the inherited setter rather than
 * become a parameter.
 */
const PARAMETER_NAME = /^\w+$/;

/**
 * Names the first part of a pattern outside the route grammar — static
 * segments, `:name` parameters, a final optional `:name?`, `*` segments and a
 * final `prefix*` — or returns `undefined` for a pattern inside it. These
 * shapes were never documented, and each routes differently under TrieRouter
 * than it did under LinearRouter (security re-audit N4), so they are refused
 * at registration rather than left to route somewhere unexpected.
 *
 * @param path - The pattern with a leading slash
 * @returns Why the pattern is refused, or `undefined`
 */
function unsupportedPatternReason(path: string): string | undefined {
  if (path === '/') return undefined;
  const segments = path.slice(1).split('/');
  const last = segments.length - 1;
  for (let index = 0; index <= last; index++) {
    const segment = segments[index]!;
    // A trailing slash leaves one final empty segment, which is fine.
    if (segment === '') {
      if (index === last) continue;
      return 'an empty segment (`//`)';
    }
    if (segment.charCodeAt(0) === 58) {
      const optional = segment.endsWith('?');
      const name = segment.slice(1, optional ? -1 : undefined);
      if (!PARAMETER_NAME.test(name) || name === '__proto__') {
        return `the parameter name '${name}' (use letters, digits and '_'; not '__proto__')`;
      }
      if (optional && index !== last) {
        return 'an optional parameter that is not the final segment';
      }
      continue;
    }
    if (segment.includes('?')) return `'?' outside a final optional parameter`;
    if (segment.includes('*') && segment !== '*') {
      const finalPrefix = index === last && segment.indexOf('*') === segment.length - 1;
      if (!finalPrefix)
        return `the wildcard segment '${segment}' ('*' must be a whole segment or end the final one)`;
    }
  }
  return undefined;
}

/**
 * Joins a group prefix and a path with exactly one `/` between them. The path
 * `/` (or an empty path) is the prefix itself, as it always was.
 *
 * @param prefix - The group prefix
 * @param path - The path registered inside the group
 * @returns The joined pattern
 */
function joinGroupPath(prefix: string, path: string): string {
  if (path === '/' || path === '') return prefix;
  const head = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  return path.charCodeAt(0) === 47 ? head + path : `${head}/${path}`;
}

/**
 * The pattern as Hono registers it: Hono prefixes a pattern written without a
 * leading slash (`admin` → `/admin`), so the kernel's duplicate check keys on
 * that spelling too — `admin` and `/admin` are one route (security re-audit N2).
 *
 * @param path - The pattern as the caller wrote it
 * @returns The pattern with a leading slash
 */
function withLeadingSlash(path: string): string {
  return path.charCodeAt(0) === 47 ? path : `/${path}`;
}

/**
 * The pattern handed to TrieRouter. LinearRouter, which the kernel matched with
 * before 0.11.0, ignored a trailing slash written after a parameter pattern —
 * `/users/:id/` answered `/users/42` exactly as `/users/:id` did — so such a
 * pattern is registered without it, and the request-side rule in
 * {@linkcode Router.match} supplies the slash-terminated spelling. A static
 * pattern keeps its slash: `/reports/` never answered `/reports` (re-audit N3).
 *
 * @param path - The pattern with a leading slash
 * @returns The pattern TrieRouter should match
 */
function honoPattern(path: string): string {
  return path.length > 1 &&
    path.charCodeAt(path.length - 1) === 47 &&
    path.includes(':') &&
    !path.includes('*')
    ? path.slice(0, -1)
    : path;
}

/**
 * Returns the request path without one trailing slash, or `undefined` when it
 * has none to drop (the root `/` keeps its slash).
 *
 * The kernel calls `router.match()` directly, bypassing Hono's `strict: false`
 * handling, so it applies the rule LinearRouter gave it before 0.11.0: a
 * request may carry ONE extra trailing slash — `/users/` reaches a route
 * registered as `/users` — while a static route registered WITH a trailing
 * slash answers only that spelling (`/reports` does not reach `/reports/`).
 * TrieRouter matches exactly, so {@linkcode Router.match} also matches this
 * trimmed path and ranks both candidate sets together.
 *
 * @param path - The request path
 * @returns The path minus one trailing slash, or `undefined`
 */
function withoutTrailingSlash(path: string): string | undefined {
  return path.length > 1 && path.charCodeAt(path.length - 1) === 47 ? path.slice(0, -1) : undefined;
}

/**
 * One raw Hono match: `[[handler, routeInfo], params]`, where `routeInfo` is
 * `{ basePath, path, method }` and the handler carries the kernel's entry.
 */
type HonoCandidate = [
  handlerRouteTuple: [unknown, Record<string, unknown>],
  params: Record<string, string>,
];

export class Router implements IRouterApi {
  readonly #routes: RouteEntry[] = [];
  #index = 0;
  readonly #hono = new Hono({ strict: false, router: new TrieRouter() });
  /** Maps `${method} ${path}` → the kernel's RouteEntry. */
  readonly #entryMap = new Map<string, RouteEntry>();
  readonly #owner: () => string | undefined;
  #diagnosticsSink: ((event: RouteRegistrationEvent) => void) | undefined;

  constructor(owner: () => string | undefined = () => undefined) {
    this.#owner = owner;
  }

  /**
   * Installs the diagnostics sink that receives route registration events at
   * the owning mutation boundary. Pass `undefined` to detach (teardown).
   *
   * @param sink - The collector-facing sink, or `undefined`
   * @since 0.8.0
   */
  setDiagnosticsSink(sink: ((event: RouteRegistrationEvent) => void) | undefined): void {
    this.#diagnosticsSink = sink;
  }

  #registerMethod(method: HttpMethod, path: string, route: RouteHandler | RouteDefinition): void {
    const key = `${method} ${withLeadingSlash(path)}`;
    if (REGEX_PARAMETER.test(path)) {
      throw new RouteRegistrationError(
        'regex-parameter',
        method,
        path,
        `Route '${key}' uses a regular-expression parameter (':name{…}'), which the router does ` +
          `not support. Use ':name' or '*' and validate the value in the handler or with ` +
          `@setu-ts/validation-plugin.`,
      );
    }
    const unsupported = unsupportedPatternReason(withLeadingSlash(path));
    if (unsupported !== undefined) {
      throw new RouteRegistrationError(
        'unsupported-pattern',
        method,
        path,
        `Route '${key}' uses ${unsupported}, which the router does not support. Route patterns ` +
          `are static segments, ':name' parameters, a final optional ':name?', '*' segments and ` +
          `a final 'prefix*'.`,
      );
    }
    const existing = this.#entryMap.get(key);
    if (existing !== undefined) {
      // Name the FIRST claimant. The message used to give the pattern and the
      // second claimant, which is the half the stack trace already carries; the
      // half a developer needs is who got there first — `StaticPlugin` at the
      // root collides with the SSR catch-all, and the old message named neither
      // plugin. `owner` has carried this since M68.
      throw new RouteRegistrationError(
        'duplicate',
        method,
        path,
        `Route '${key}' is already registered by ${describeRouteOwner(existing)}.`,
      );
    }
    const definition: RouteDefinition = typeof route === 'function' ? { handler: route } : route;
    const owner = this.#owner();
    // Ranked on the slash-normalized spelling, as Hono registers it: parsed raw,
    // `:id` lost its colon and counted as a static segment (PR #518 review).
    const segments = parsePattern(withLeadingSlash(path));
    const internal = internalParameters(withLeadingSlash(path));
    // Hoist per-request work to registration time (AI_GUIDELINES §14): parse
    // the pattern once here and keep only the static count the tie-break reads.
    const entry: RouteEntry = {
      pattern: path,
      method,
      definition,
      index: this.#index++,
      statics: staticSegmentCount(segments),
      wildcards: wildcardSegmentCount(segments),
      paramNames: internal.names,
      ...(owner === undefined ? {} : { owner }),
    };
    this.#routes.push(entry);
    this.#entryMap.set(key, entry);
    // Reported at the owning mutation boundary, after the entry exists — a
    // duplicate-key refusal above never reaches this line.
    this.#diagnosticsSink?.({
      kind: 'register',
      entryIndex: entry.index,
      method,
      pattern: path,
      owner,
      middlewareCount: definition.middleware?.length ?? 0,
    });

    // Register on Hono with a stub handler. The stub does NOT execute the
    // framework handler — it exists only so Hono's matcher records the
    // route and extracts params. The real handler runs through the custom
    // pipeline + executeChain (§3.2 of M22 plan).
    // Use `app.on()` for all methods (covers HEAD, OPTIONS which Hono
    // doesn't expose as direct methods).
    const stubHandler = (_c: HonoContext, _next: HonoNext) => {
      // Stub — never called during matching.
      return new Response();
    };
    // Carry the entry on the stub itself. Hono hands the handler back in the
    // match tuple, so `match()` reads the entry with one property access
    // instead of building a `${method} ${path}` key and consulting
    // `#entryMap` on every request (M87). `#entryMap` remains the duplicate
    // registration guard; this is a second, per-request-free route to the
    // same object, not a second source of truth.
    (stubHandler as unknown as { [ROUTE_ENTRY]: RouteEntry })[ROUTE_ENTRY] = entry;
    // Hono's `on()` method is not typed in the public API; cast through unknown
    // to avoid a direct `as any` while keeping the call site minimal.
    type HonoOnHandler = (c: HonoContext, next: HonoNext) => Response | Promise<Response> | void;
    interface HonoOn {
      on(method: string, path: string, handler: HonoOnHandler): Response | Promise<Response>;
    }
    (this.#hono as unknown as HonoOn).on(
      method.toUpperCase(),
      honoPattern(internal.pattern),
      stubHandler as HonoOnHandler,
    );
  }

  get(path: string, route: RouteHandler | RouteDefinition): void {
    this.#registerMethod('GET', path, route);
  }

  post(path: string, route: RouteHandler | RouteDefinition): void {
    this.#registerMethod('POST', path, route);
  }

  put(path: string, route: RouteHandler | RouteDefinition): void {
    this.#registerMethod('PUT', path, route);
  }

  patch(path: string, route: RouteHandler | RouteDefinition): void {
    this.#registerMethod('PATCH', path, route);
  }

  delete(path: string, route: RouteHandler | RouteDefinition): void {
    this.#registerMethod('DELETE', path, route);
  }

  head(path: string, route: RouteHandler | RouteDefinition): void {
    this.#registerMethod('HEAD', path, route);
  }

  options(path: string, route: RouteHandler | RouteDefinition): void {
    this.#registerMethod('OPTIONS', path, route);
  }

  /** Creates a route group scoped to a path prefix. */
  group(prefix: string, configure: (router: IRouterApi) => void, ...unsupported: unknown[]): void {
    if (unsupported.length > 0) {
      throw new TypeError(
        'group() takes only a prefix and a configure callback; set `middleware` on each route in the group to share a guard.',
      );
    }
    configure(new GroupRouter(this, prefix));
  }

  /**
   * Finds the best matching route for the given method and path.
   *
   * Delegates to Hono's router for matching, then applies the kernel's own
   * deterministic tie-break (§3.6 of M22 plan) when Hono returns multiple
   * candidates of equal specificity.
   *
   * When multiple routes match, the ranking is:
   *
   * 1. more literal (static) segments;
   * 2. then FEWER `*` wildcard segments;
   * 3. then earliest registration order.
   *
   * The wildcard key is what makes an application catch-all lose to a route that
   * names its path, in either registration order. Before M70g a `*` counted as a
   * static segment, so `GET /*` tied with `GET /openapi.json` and won merely by
   * registering first — which is how a full-stack application silently lost its
   * OpenAPI endpoints.
   *
   * The rule compares COUNTS rather than comparing segment by segment, and that
   * has one documented consequence: `/a/*` (one static, one wildcard) loses to
   * `/:x/b` (one static, no wildcard) on a request for `/a/b`, where a
   * per-position rule would prefer the literal `a`. That case is pinned by a test
   * so a future change to per-segment ranking is a deliberate one.
   *
   * @param method - HTTP method
   * @param path - Request path
   * @returns The matched route entry and extracted params, or `null`
   * @since 0.1.0
   */
  match(
    method: HttpMethod,
    path: string,
  ): {
    definition: RouteDefinition;
    params: Record<string, string>;
    /** The selected entry — dispatch names the actual route node from its index. */
    entry: RouteEntry;
  } | null {
    // Delegate to Hono's router for matching.
    // honoMatch shape: [[[handler, routeInfo], params], ...]
    // honoMatch[0] is the flat array of candidates.
    // Each candidate: [[handler, routeInfo], params] where routeInfo = {basePath, path, method}.
    let candidatesRaw = this.#candidates(method, path);
    // Every `GET` route answers `HEAD` too (RFC 9110 §9.1): its candidates join
    // the `HEAD` set and are ranked together, so a specific `GET /assets/*`
    // beats a catch-all `HEAD /*`; at equal rank an explicit `HEAD` route wins
    // (the sort below). Only a `HEAD` request pays for the second lookup.
    if (method === 'HEAD') {
      const gets = this.#candidates('GET', path);
      if (gets.length > 0) {
        candidatesRaw = candidatesRaw.length === 0 ? gets : [...candidatesRaw, ...gets];
      }
    }

    // Hono always returns honoMatch[0] as an array; early-return when empty
    // covers the case where no routes are registered or nothing matches.
    if (candidatesRaw.length === 0) {
      return null;
    }

    // Fast path: exactly one candidate, which is every request in an
    // application without overlapping patterns (M87). The candidates array,
    // the per-candidate object literal and the sort below cannot change the
    // outcome when there is nothing to tie-break against, so none of them is
    // built. This mirrors Hono's own single-match bypass.
    if (candidatesRaw.length === 1) {
      const [handlerRouteTuple, rawParams] = candidatesRaw[0]!;
      const entry = (handlerRouteTuple[0] as unknown as { [ROUTE_ENTRY]: RouteEntry })[ROUTE_ENTRY];
      const params = decodeParams(rawParams, entry.paramNames);
      // A malformed escape means this route does not match, mirroring the
      // multi-candidate path's `continue` when every candidate is dropped.
      return params === null ? null : { definition: entry.definition, params, entry };
    }

    // Build candidates array: map each Hono candidate to the kernel RouteEntry.
    const candidates: Array<{
      params: Record<string, string>;
      entry: RouteEntry;
    }> = [];

    const seen = new Set<RouteEntry>();
    for (const [handlerRouteTuple, rawParams] of candidatesRaw) {
      // The entry rides on the stub, as on the single-candidate path: one
      // source for both, and no reconstructed `${method} ${path}` key that
      // could disagree with the key the route was registered under.
      const entry = (handlerRouteTuple[0] as unknown as { [ROUTE_ENTRY]: RouteEntry })[ROUTE_ENTRY];
      // Same decoder as the single-candidate path above (M87 review). Keeping
      // a second inline copy here let the two disagree on identity as well as
      // duplicating the rule: this one built a fresh `{}` for a param-less
      // route while the fast path returns the shared frozen object, so
      // whether `params` was mutable depended on how many routes happened to
      // match. A malformed escape means this candidate does not match,
      // mirroring the old matcher's `null` return.
      // One route can arrive twice — through the path and through the path
      // without its trailing slash; the first arrival stands for it. A set,
      // so the check stays linear in how many routes match one path.
      if (seen.has(entry)) {
        continue;
      }
      seen.add(entry);
      const params = decodeParams(rawParams as Record<string, string>, entry.paramNames);
      if (params === null) {
        continue;
      }
      candidates.push({ params, entry });
    }

    // Every candidate may have been dropped for a malformed param escape.
    if (candidates.length === 0) {
      return null;
    }

    // If only one candidate, return it directly.
    if (candidates.length === 1) {
      const { entry, params } = candidates[0];
      return { definition: entry.definition, params, entry };
    }

    // Tie-break: more static segments, then fewer wildcards, then earliest
    // registration order (§3.6 of the M22 plan, extended by M70g).
    candidates.sort((a, b) => {
      if (a.entry.statics !== b.entry.statics) {
        return b.entry.statics - a.entry.statics;
      }
      if (a.entry.wildcards !== b.entry.wildcards) {
        return a.entry.wildcards - b.entry.wildcards;
      }
      // Only a `HEAD` request mixes methods (its `GET` fallback): an explicit
      // `HEAD` route wins over the `GET` it shadows.
      if (a.entry.method !== b.entry.method) {
        return a.entry.method === 'HEAD' ? -1 : 1;
      }
      return a.entry.index - b.entry.index;
    });

    const best = candidates[0];
    return { definition: best.entry.definition, params: best.params, entry: best.entry };
  }

  /**
   * Asks Hono for one method's candidates, joined by those that match the path
   * without one trailing slash.
   *
   * A request may carry one extra trailing slash, as under LinearRouter: the
   * routes matching the path without it join the SAME candidate set and are
   * ranked together. Retrying only when nothing matched let a wildcard that
   * happens to match `/admin/` win over the specific `/admin` (re-audit N1).
   *
   * @param method - HTTP method
   * @param path - Request path
   * @returns Hono's raw candidates
   */
  #candidates(method: HttpMethod, path: string): HonoCandidate[] {
    let candidatesRaw = this.#hono.router.match(method, path)[0] as unknown as HonoCandidate[];
    const trimmed = withoutTrailingSlash(path);
    if (trimmed !== undefined) {
      const lenient = this.#hono.router.match(method, trimmed)[0] as unknown as HonoCandidate[];
      if (lenient.length > 0) {
        candidatesRaw = candidatesRaw.length === 0 ? lenient : [...candidatesRaw, ...lenient];
      }
    }
    return candidatesRaw;
  }

  /**
   * Returns all registered route entries, including the registration
   * bookkeeping (`index`, `statics`, `wildcards`) that drives the tie-break.
   *
   * @returns The route entries in registration order
   * @internal Test/diagnostics seam — `Router` is not exported from the package
   * barrel, and plugins read routes through the contract's `listRoutes()`.
   */
  getAll(): readonly RouteEntry[] {
    return this.#routes;
  }

  listRoutes(): readonly RouteInfo[] {
    return this.#routes.map((entry) => ({
      method: entry.method,
      path: entry.pattern,
      ...(entry.owner === undefined ? {} : { owner: entry.owner }),
      definition: entry.definition,
    }));
  }
}

/**
 * Names the party that registered a route, for the duplicate-route refusal.
 *
 * Module-private with one caller by design: the two arms exist so the message
 * never says "registered by undefined", and a second call site would be a second
 * place for that wording to drift.
 *
 * @param entry - The entry already holding the `METHOD path` key
 * @returns `plugin 'name'` for a plugin-registered route, `the application` otherwise
 */
function describeRouteOwner(entry: RouteEntry): string {
  return entry.owner === undefined ? 'the application' : `plugin '${entry.owner}'`;
}

/**
 * Route group facade — prefixes every path registered inside the group
 * callback. Nested groups compose prefixes transitively.
 *
 * @since 0.1.0
 */
class GroupRouter implements IRouterApi {
  readonly #parent: Router;
  readonly #prefix: string;

  constructor(parent: Router, prefix: string) {
    this.#parent = parent;
    this.#prefix = prefix;
  }

  #resolvePath(path: string): string {
    return joinGroupPath(this.#prefix, path);
  }

  get(path: string, route: RouteHandler | RouteDefinition): void {
    this.#parent.get(this.#resolvePath(path), route);
  }

  post(path: string, route: RouteHandler | RouteDefinition): void {
    this.#parent.post(this.#resolvePath(path), route);
  }

  put(path: string, route: RouteHandler | RouteDefinition): void {
    this.#parent.put(this.#resolvePath(path), route);
  }

  patch(path: string, route: RouteHandler | RouteDefinition): void {
    this.#parent.patch(this.#resolvePath(path), route);
  }

  delete(path: string, route: RouteHandler | RouteDefinition): void {
    this.#parent.delete(this.#resolvePath(path), route);
  }

  head(path: string, route: RouteHandler | RouteDefinition): void {
    this.#parent.head(this.#resolvePath(path), route);
  }

  options(path: string, route: RouteHandler | RouteDefinition): void {
    this.#parent.options(this.#resolvePath(path), route);
  }

  /** Creates a nested route group with a combined prefix. */
  group(prefix: string, configure: (router: IRouterApi) => void, ...unsupported: unknown[]): void {
    if (unsupported.length > 0) {
      throw new TypeError(
        'group() takes only a prefix and a configure callback; set `middleware` on each route in the group to share a guard.',
      );
    }
    this.#parent.group(joinGroupPath(this.#prefix, prefix), configure);
  }

  listRoutes(): readonly RouteInfo[] {
    return this.#parent.listRoutes();
  }
}

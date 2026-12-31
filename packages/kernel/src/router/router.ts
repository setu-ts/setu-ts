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
import { RouteRegistrationError, optionChecks } from '@setu-ts/common';
import type {
  KnownRouteName,
  UrlArguments,
  HttpMethod,
  IRouterApi,
  MiddlewareFunction,
  OptionChecks,
  RouteDefinition,
  RouteHandler,
  RouteInfo,
  RouteMiddlewareGroups,
  RouteVersionSelector,
} from '@setu-ts/common';

import {
  encodePatternText,
  parsePattern,
  staticSegmentCount,
  wildcardSegmentCount,
  withLeadingSlash,
} from './route-matcher.ts';
import { buildRouteUrl } from './route-urls.ts';
import { isVersionId, joinVersionPath, versionSelectorOf } from './versioning.ts';
import type { ResolvedVersioning } from './versioning.ts';
import type { ResponseShaper } from '../context/response.ts';

/** A route whose handler reads some pattern's parameters; the pattern is checked at the call. */
type AnyRoute = RouteHandler<never> | RouteDefinition<never>;

export interface RouteEntry {
  pattern: string;
  method: HttpMethod;
  definition: RouteDefinition;
  /** The route's own stages, copied when the route was checked; dispatch runs these. */
  middleware: readonly MiddlewareFunction[];
  /** The checked group lists with `select` on its declaring object, when the route has groups. */
  middlewareGroups?: RouteMiddlewareGroups;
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
  /**
   * The exact pattern registered on Hono, after parameter renaming and the
   * trailing-slash rule in {@linkcode honoPattern}. The unreachable-route
   * check at start compares it too.
   *
   * @internal Written at registration; never shown by `listRoutes()`.
   */
  matchPattern: string;
  /** Plugin that registered this route, if it was registered by a plugin. */
  owner?: string;
  /**
   * Precomputed response shaper, installed by the application at start when
   * the route declares a response schema. Absent when it declares none.
   *
   * @since 0.14.0
   * @internal Written by the startup compiler, read by dispatch only.
   */
  shapeResponse?: ResponseShaper;
  /**
   * The route's body-size limit, checked and copied at registration. Absent
   * when the route declares none. Read by the kernel to bound the request body.
   *
   * @since 0.15.0
   */
  maxBodyBytes?: number;
}

/**
 * The result of {@linkcode Router.match}.
 *
 * The version-mismatch arm exists only under a header or media-type strategy:
 * the path matched one or more versioned routes and none fits the request's
 * version, which the application answers as a `400`.
 *
 * @since 0.14.0
 */
export type RouteMatchResult =
  | {
      readonly definition: RouteDefinition;
      readonly params: Record<string, string>;
      /** The selected entry — dispatch names the actual route node from its index. */
      readonly entry: RouteEntry;
      /**
       * Whether the matched path had at least one versioned candidate — true
       * even when a neutral route won, so the caller varies on the version
       * header whichever sibling answers.
       */
      readonly versioned: boolean;
      readonly versionMismatch?: undefined;
      readonly versions?: undefined;
    }
  | {
      readonly versionMismatch: true;
      /** The path's supported versions, sorted, for the `400` body. */
      readonly versions: readonly string[];
      readonly definition?: undefined;
      readonly params?: undefined;
      readonly entry?: undefined;
      readonly versioned?: undefined;
    };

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

const checks = optionChecks('kernel');

type RouteChecks = OptionChecks<undefined> & { readonly required: OptionChecks<never> };

/**
 * The checks for one route registration: a wrong value refuses the route
 * with a `RouteRegistrationError`, as every other refused route is.
 *
 * @param method - The route's HTTP method
 * @param path - The path supplied by the caller
 * @returns Checks labelled `kernel` whose refusals are `RouteRegistrationError`
 */
function routeChecks(method: HttpMethod, path: string): RouteChecks {
  return optionChecks('kernel', {
    error: (message) => new RouteRegistrationError('unsupported-pattern', method, path, message),
  });
}

/**
 * Checks a route definition's members as the router reads them: `handler` is
 * required, a present `middleware` is a required list of functions, declared
 * groups map names to lists of functions with a `select` function, `name`
 * and `version` are text, and a present `maxBodyBytes` is a safe integer of at
 * least 1. The handler and `select` stay on the caller's object and are called
 * on it; the lists are returned as frozen copies.
 *
 * @param checks - The registration's checks
 * @param definition - The definition the caller registered
 * @returns The checked stage lists dispatch runs, and the body limit if declared
 */
function checkRouteDefinition(
  checks: RouteChecks,
  definition: RouteDefinition,
): Pick<RouteEntry, 'middleware' | 'middlewareGroups' | 'maxBodyBytes'> {
  checks.required.object('route', definition);
  checks.required.func('handler', definition.handler);
  // A present member is checked as required, so `middleware: undefined` is refused.
  const middleware =
    'middleware' in definition
      ? checks.required.functionList('middleware', definition.middleware)
      : [];
  const declaring = checks.object('middlewareGroups', definition.middlewareGroups);
  let middlewareGroups: RouteMiddlewareGroups | undefined;
  if (declaring !== undefined) {
    const declared = checks.required.record('middlewareGroups.groups', declaring.groups);
    const groups: Record<string, readonly MiddlewareFunction[]> = {};
    for (const key of Object.keys(declared)) {
      // Defined, not assigned: a group may have any name, `__proto__` included.
      Object.defineProperty(groups, key, {
        enumerable: true,
        value: checks.required.functionList(`middlewareGroups.groups.${key}`, declared[key]),
      });
    }
    const select = checks.required.func('middlewareGroups.select', declaring.select);
    middlewareGroups = Object.freeze({
      groups: Object.freeze(groups),
      select: select.bind(declaring),
    });
  }
  checks.text('name', definition.name);
  checks.text('version', definition.version);
  // A present member is checked as required, so `maxBodyBytes: undefined` is
  // refused. The upper bound is MAX_SAFE_INTEGER, so the whole-number rule is
  // exactly "a safe integer from 1"; a larger value could not be counted to.
  const maxBodyBytes =
    'maxBodyBytes' in definition
      ? checks.required.number('maxBodyBytes', definition.maxBodyBytes, {
          min: 1,
          max: Number.MAX_SAFE_INTEGER,
          integer: true,
        })
      : undefined;
  return {
    middleware,
    ...(middlewareGroups === undefined ? {} : { middlewareGroups }),
    ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
  };
}

/**
 * Decodes Hono's raw (still percent-encoded) param values.
 *
 * Hono's low-level `router.match()` returns raw values — decoding normally
 * happens in `HonoRequest.param()`, which the kernel bypasses — so this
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
 * segments, `:name` parameters, a final optional `:name?` away from a
 * preceding `*` segment, `*` segments and a final `prefix*` — or returns
 * `undefined` for a pattern inside it. Refused at registration rather than
 * left to route somewhere unexpected.
 *
 * @param path - The pattern with a leading slash
 * @returns Why the pattern is refused, or `undefined`
 */
function unsupportedPatternReason(path: string): string | undefined {
  if (path === '/') return undefined;
  if (path.includes('#')) return "a '#' fragment delimiter (write a literal hash as '%23')";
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
      if (optional && segments[index - 1] === '*') {
        return `an optional parameter directly after '*' (use '${path.slice(0, -segment.length - 1)}')`;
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
 * `{ basePath, path, method, handler }`. The handler carries the kernel's entry.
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
  /** Maps a route's declared name → its entry, for `urlFor`. */
  readonly #routesByName = new Map<string, RouteEntry>();
  readonly #owner: () => string | undefined;
  readonly #versioning: ResolvedVersioning;

  /** Where the request carries its version, for {@linkcode listRoutes}; absent under `'uri'`. */
  readonly #versionSelector: RouteVersionSelector | undefined;
  #diagnosticsSink: ((event: RouteRegistrationEvent) => void) | undefined;
  /**
   * The startup compile step for routes registered AFTER start. `undefined`
   * until the application has compiled everything registered so far.
   */
  #responseSchemaInstaller: ((entry: RouteEntry) => void) | undefined;
  /**
   * Whether ANY registered route declares a body-size limit. Decided once at
   * registration, never scanned per request: an application with no such route
   * does no extra matching or assignment on the request path.
   */
  #boundsAnyBody = false;

  constructor(
    owner: () => string | undefined = () => undefined,
    versioning: ResolvedVersioning = { strategy: 'uri', defaultVersion: undefined },
  ) {
    this.#owner = owner;
    this.#versioning = versioning;
    this.#versionSelector = versionSelectorOf(versioning);
  }

  /**
   * The duplicate-registration key for a route.
   *
   * `'uri'` keeps the historical `${method} ${path}` spelling byte-for-byte.
   * A header or media-type strategy appends the version, so versions of one
   * method and path coexist while two registrations of the same version still
   * refuse.
   *
   * @param method - The route's HTTP method
   * @param path - The pattern with a leading slash
   * @param version - The route's declared version
   * @returns The key used by `#entryMap`
   */
  #entryKey(method: HttpMethod, path: string, version: string | undefined): string {
    return this.#versioning.strategy === 'uri'
      ? `${method} ${path}`
      : `${method} ${path} ${version ?? ''}`;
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

  /**
   * Installs the compile step applied to routes registered AFTER start.
   *
   * Registration after `start()` has always been allowed; the application sets
   * this once startup compilation has run, so a late route is compiled at its
   * registration — and refused there when it declares an enforceable schema
   * and no provider exists. Pass `undefined` to detach.
   *
   * @param installer - The per-entry compile step, or `undefined`
   * @since 0.14.0
   * @internal Set by the application only.
   */
  setResponseSchemaInstaller(installer: ((entry: RouteEntry) => void) | undefined): void {
    this.#responseSchemaInstaller = installer;
  }

  #registerMethod(method: HttpMethod, path: string, route: AnyRoute, group?: string): void {
    const checks = routeChecks(method, path);
    // Outside a group the path is the whole pattern, so it cannot be empty;
    // inside a group an empty path is the group's own prefix and stays legal.
    if (group === undefined || path !== '') checks.required.text('path', path);
    const groupPrefix = group ?? '';
    // The router fills `params` from this same pattern, which is what the handler was typed against.
    const definition = (
      typeof route === 'function' ? { handler: route } : route
    ) as RouteDefinition;
    const stages = checkRouteDefinition(checks, definition);
    const version = definition.version;
    // `'uri'` turns the version into a path prefix here, so the route keeps
    // today's `/v1/...` spelling and the historical key; the id is not
    // token-checked. A header or media-type strategy keeps the path and
    // keys the version as a dimension instead.
    const prefixesVersion = this.#versioning.strategy === 'uri' && version !== undefined;
    const groupPath = groupPrefix === '' ? '' : withLeadingSlash(groupPrefix);
    const normalizedPath = withLeadingSlash(path);
    // The version goes between the accumulated group prefix and the route's
    // own path (`/api` group + `/users` + `v1` → `/api/v1/users`), so a group
    // name stays the first segment however the app versions.
    const versionedPath = prefixesVersion
      ? joinVersionPath(version, normalizedPath)
      : normalizedPath;
    const registeredPath =
      groupPath === '' ? versionedPath : joinGroupPath(groupPath, versionedPath);
    // The pattern reported to diagnostics, `listRoutes`, `ctx.route` and
    // OpenAPI: the served one once a group or a version has shaped it, else the
    // caller's spelling unchanged. An empty path in a group without a prefix is `/`.
    const reportedPath = groupPath === '' && !prefixesVersion ? path || '/' : registeredPath;
    const key = this.#entryKey(method, registeredPath, version);
    if (REGEX_PARAMETER.test(registeredPath)) {
      throw new RouteRegistrationError(
        'regex-parameter',
        method,
        path,
        `Route '${key}' uses a regular-expression parameter (':name{…}'), which the router does ` +
          `not support. Use ':name' or '*' and validate the value in the handler or with ` +
          `@setu-ts/validation-plugin.`,
      );
    }
    const unsupported = unsupportedPatternReason(registeredPath);
    if (unsupported !== undefined) {
      throw new RouteRegistrationError(
        'unsupported-pattern',
        method,
        path,
        `Route '${key}' is not supported: it uses ${unsupported}. Route patterns ` +
          `support static segments, ':name' parameters, '*' segments, and a final 'prefix*'. ` +
          `A final ':name?' is allowed unless it directly follows '*'.`,
      );
    }
    if (this.#versioning.strategy !== 'uri' && version !== undefined && !isVersionId(version)) {
      throw new RouteRegistrationError(
        'invalid-version',
        method,
        path,
        `Route '${key}' declares version '${version}', which is not a valid version id. ` +
          `Use letters, digits, '.', '_' and '-'.`,
      );
    }
    // The encoded spelling is the one matched, so `/café` and `/caf%C3%A9` are
    // one route. Messages and listings keep the pattern as written.
    const encodedPath = encodePatternText(registeredPath);
    const encodedKey = this.#entryKey(method, encodedPath, version);
    const existing = this.#entryMap.get(encodedKey);
    const owner = this.#owner();
    if (existing !== undefined) {
      // Name the FIRST claimant. The message used to give the pattern and the
      // second claimant, which is the half the stack trace already carries; the
      // half a developer needs is who got there first — `StaticPlugin` at the
      // root collides with the SSR catch-all, and the old message named neither
      // plugin. `owner` has carried this since M68. A plugin that comes second is
      // named too: its own route is in no file the developer wrote.
      throw new RouteRegistrationError(
        'duplicate',
        method,
        path,
        `Route '${key}' is already registered by ${describeRouteOwner(existing)}.` +
          (owner === undefined || owner === existing.owner
            ? ''
            : ` ${describeOwner(owner).replace('plugin', 'Plugin')} cannot register it again.`),
      );
    }
    if (definition.name !== undefined) {
      const named = this.#routesByName.get(definition.name);
      if (named !== undefined) {
        throw new RouteRegistrationError(
          'duplicate-name',
          method,
          path,
          `Route name '${definition.name}' is already registered by ${describeRouteOwner(named)} ` +
            `for '${named.method} ${withLeadingSlash(named.pattern)}'; ` +
            `${describeOwner(owner)} cannot reuse it for '${key}'.`,
        );
      }
    }
    // Ranked on the slash-normalized spelling, as Hono registers it: parsed raw,
    // `:id` lost its colon and counted as a static segment (PR #518 review).
    const segments = parsePattern(encodedPath);
    const internal = internalParameters(encodedPath);
    // Hoist per-request work to registration time (AI_GUIDELINES §14): parse
    // the pattern once here and keep only the static count the tie-break reads.
    const entry: RouteEntry = {
      pattern: reportedPath,
      method,
      definition,
      ...stages,
      index: this.#index++,
      statics: staticSegmentCount(segments),
      wildcards: wildcardSegmentCount(segments),
      paramNames: internal.names,
      matchPattern: honoPattern(internal.pattern),
      ...(owner === undefined ? {} : { owner }),
    };
    // A route registered after start compiles (and may be refused) here, at
    // its registration; the installer is absent until startup has compiled
    // everything registered so far, so no route is compiled twice.
    this.#responseSchemaInstaller?.(entry);
    this.#routes.push(entry);
    if (entry.maxBodyBytes !== undefined) this.#boundsAnyBody = true;
    this.#entryMap.set(encodedKey, entry);
    if (definition.name !== undefined) {
      this.#routesByName.set(definition.name, entry);
    }
    // Reported at the owning mutation boundary, after the entry exists — a
    // duplicate-key refusal above never reaches this line.
    this.#diagnosticsSink?.({
      kind: 'register',
      entryIndex: entry.index,
      method,
      pattern: reportedPath,
      owner,
      middlewareCount: stages.middleware.length,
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
    // Narrow Hono's overloaded `on()` to the call used by this bridge.
    type HonoOnHandler = (c: HonoContext, next: HonoNext) => Response | Promise<Response> | void;
    interface HonoOn {
      on(method: string, path: string, handler: HonoOnHandler): Response | Promise<Response>;
    }
    (this.#hono as unknown as HonoOn).on(
      method.toUpperCase(),
      entry.matchPattern,
      stubHandler as HonoOnHandler,
    );
  }

  get(path: string, route: AnyRoute): void {
    this.#registerMethod('GET', path, route);
  }

  post(path: string, route: AnyRoute): void {
    this.#registerMethod('POST', path, route);
  }

  put(path: string, route: AnyRoute): void {
    this.#registerMethod('PUT', path, route);
  }

  patch(path: string, route: AnyRoute): void {
    this.#registerMethod('PATCH', path, route);
  }

  delete(path: string, route: AnyRoute): void {
    this.#registerMethod('DELETE', path, route);
  }

  head(path: string, route: AnyRoute): void {
    this.#registerMethod('HEAD', path, route);
  }

  options(path: string, route: AnyRoute): void {
    this.#registerMethod('OPTIONS', path, route);
  }

  /** Creates a route group scoped to a path prefix. */
  group(prefix: string, configure: (router: IRouterApi) => void, ...unsupported: unknown[]): void {
    if (unsupported.length > 0) {
      throw new TypeError(
        'group() takes only a prefix and a configure callback; set `middleware` on each route in the group to share a guard.',
      );
    }
    // An empty prefix groups routes without moving them.
    if (prefix !== '') prefix = checks.required.text('prefix', prefix);
    checks.required.func('configure', configure);
    configure(new GroupRouter(this, prefix));
  }

  /**
   * Reports whether the `'uri'` strategy is configured, so a register-time
   * label can name the served path (`/v1/users` under `'uri'`, `/users`
   * otherwise).
   *
   * @returns `true` when the router was built with the `'uri'` strategy
   * @since 0.14.0
   */
  prefixesVersionsInPaths(): boolean {
    return this.#versioning.strategy === 'uri';
  }

  /**
   * Reports whether any registered route declares a body-size limit, so the
   * kernel knows whether to match early and bound the request body. Decided at
   * registration; this reads a boolean, never scans the routes.
   *
   * @returns `true` when at least one route sets `maxBodyBytes`
   * @since 0.15.0
   */
  hasBodyLimits(): boolean {
    return this.#boundsAnyBody;
  }

  /**
   * Registers a route with a group prefix already accumulated.
   *
   * The prefix stays separate from the route path so the `'uri'` strategy can
   * insert the version after it (`/api/v1/users`). Called by
   * {@linkcode GroupRouter} only.
   *
   * @param prefix - The accumulated group prefix
   * @param method - HTTP method
   * @param path - Route path inside the group
   * @param route - Handler or full route definition
   * @since 0.14.0
   * @internal
   */
  registerGrouped(prefix: string, method: HttpMethod, path: string, route: AnyRoute): void {
    this.#registerMethod(method, path, route, prefix);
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
   * @param version - The request's resolved API version, under a header or media-type strategy
   * @returns The matched route entry and extracted params (with `versioned` naming whether the
   *   matched path had any versioned candidate, so the caller can set `Vary`), a version-mismatch
   *   result, or `null`
   * @since 0.1.0
   */
  match(method: HttpMethod, path: string, version?: string): RouteMatchResult | null {
    // Hono matches the encoded spelling stored at registration, so escapes are
    // compared in upper case (`%c3%a9` reaches `/caf%C3%A9`). `^` is the one
    // character a runtime may leave as sent: Deno's URL parser does. Other
    // paths take no regex work, and the caller's path is untouched.
    const matchPath =
      path.includes('%') || path.includes('^')
        ? path.replace(/%[0-9A-F]{2}|\^/gi, (text) => (text === '^' ? '%5E' : text.toUpperCase()))
        : path;
    // Delegate to Hono's router for matching.
    // TrieRouter returns the array of candidates at index 0.
    let candidatesRaw = this.#candidates(method, matchPath);
    // Every `GET` route answers `HEAD` too (RFC 9110 §9.1): its candidates join
    // the `HEAD` set and are ranked together, so a specific `GET /assets/*`
    // beats a catch-all `HEAD /*`; at equal rank an explicit `HEAD` route wins
    // (the sort below). Only a `HEAD` request pays for the second lookup.
    if (method === 'HEAD') {
      const gets = this.#candidates('GET', matchPath);
      if (gets.length > 0) {
        candidatesRaw = candidatesRaw.length === 0 ? gets : [...candidatesRaw, ...gets];
      }
    }

    // Hono always returns honoMatch[0] as an array; early-return when empty
    // covers the case where no routes are registered or nothing matches.
    if (candidatesRaw.length === 0) {
      return null;
    }

    // `'uri'` keeps today's matching byte-for-byte and allocates nothing extra.
    const filtersByVersion = this.#versioning.strategy !== 'uri';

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
      if (params === null) return null;
      const routeVersion = entry.definition.version;
      if (filtersByVersion && routeVersion !== undefined && routeVersion !== version) {
        return { versionMismatch: true, versions: [routeVersion] };
      }
      return {
        definition: entry.definition,
        params,
        entry,
        versioned: filtersByVersion && routeVersion !== undefined,
      };
    }

    // Build candidates array: map each Hono candidate to the kernel RouteEntry.
    const candidates: Array<{
      params: Record<string, string>;
      entry: RouteEntry;
    }> = [];

    const seen = new Set<RouteEntry>();
    // Allocated on the FIRST versioned candidate, not on every match: an
    // application without versioning never pays for it.
    let pathVersions: Set<string> | undefined;
    // Set when a candidate that PASSED the version filter failed to decode its
    // params: the request path itself is malformed, so the answer is 404, not
    // a version mismatch listing the other candidates.
    let sawDecodeFailure = false;
    let sawVersioned = false;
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
      // Decode BEFORE the version filter, as the single-candidate fast path
      // does: a malformed escape means the PATH is malformed, so it answers
      // 404 whatever version was requested, never a version mismatch.
      const params = decodeParams(rawParams as Record<string, string>, entry.paramNames);
      if (params === null) {
        sawDecodeFailure = true;
        continue;
      }
      const routeVersion = entry.definition.version;
      if (filtersByVersion && routeVersion !== undefined) {
        sawVersioned = true;
        (pathVersions ??= new Set<string>()).add(routeVersion);
        if (routeVersion !== version) continue;
      }
      candidates.push({ params, entry });
    }

    // Every candidate may have been dropped. A decode failure means the PATH
    // was malformed, so the answer is 404 — the mismatch set would blame the
    // version for what the path did (item 7), and the single-candidate fast
    // path already answers 404 for the same input.
    if (candidates.length === 0) {
      if (sawDecodeFailure) {
        return null;
      }
      if (filtersByVersion && pathVersions !== undefined && pathVersions.size > 0) {
        return { versionMismatch: true, versions: [...pathVersions].sort() };
      }
      return null;
    }

    // If only one candidate, return it directly.
    if (candidates.length === 1) {
      const { entry, params } = candidates[0];
      return {
        definition: entry.definition,
        params,
        entry,
        versioned: filtersByVersion && sawVersioned,
      };
    }

    // Tie-break: more static segments, then fewer wildcards, then the requested
    // version over a neutral route, then method, then earliest registration
    // order.
    candidates.sort((a, b) => {
      if (a.entry.statics !== b.entry.statics) {
        return b.entry.statics - a.entry.statics;
      }
      if (a.entry.wildcards !== b.entry.wildcards) {
        return a.entry.wildcards - b.entry.wildcards;
      }
      if (filtersByVersion) {
        const aVersioned = a.entry.definition.version !== undefined;
        const bVersioned = b.entry.definition.version !== undefined;
        if (aVersioned !== bVersioned) return aVersioned ? -1 : 1;
      }
      // Only a `HEAD` request mixes methods (its `GET` fallback): an explicit
      // `HEAD` route wins over the `GET` it shadows.
      if (a.entry.method !== b.entry.method) {
        return a.entry.method === 'HEAD' ? -1 : 1;
      }
      return a.entry.index - b.entry.index;
    });

    const best = candidates[0];
    return {
      definition: best.entry.definition,
      params: best.params,
      entry: best.entry,
      versioned: filtersByVersion && sawVersioned,
    };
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

  /**
   * Builds a path that matches the named route for its method and effective version.
   *
   * @param name - The route's registered name
   * @param args - The parameter values, including `'*'` for a wildcard route, then optional
   * query-string entries, encoded and appended
   * @returns The origin-relative encoded path
   * @throws {TypeError} When the name or parameters are invalid, or the generated path does not select the named route
   * @since 0.14.0
   */
  urlFor<const Name extends string>(
    name: KnownRouteName<Name>,
    ...args: UrlArguments<Name>
  ): string {
    const [params, query] = args as UrlArguments<string>;
    const entry = this.#routesByName.get(name);
    if (entry === undefined) {
      throw new TypeError(`urlFor: no route is registered with the name '${name}'.`);
    }
    const url = buildRouteUrl(entry.pattern, params ?? {}, query);
    const queryStart = url.indexOf('?');
    const path = queryStart === -1 ? url : url.slice(0, queryStart);
    const version =
      entry.definition.version ??
      (this.#versioning.strategy === 'uri' ? undefined : this.#versioning.defaultVersion);
    const match = this.match(entry.method, path, version);
    if (match?.entry !== entry) {
      throw new TypeError(`urlFor: generated path '${path}' does not match named route '${name}'.`);
    }
    return url;
  }

  /**
   * Returns the HTTP method a named route is registered with.
   *
   * @param name - The route's registered name
   * @returns The route's HTTP method
   * @throws {TypeError} When no route is registered with the name
   * @since 0.14.0
   */
  methodFor(name: string): HttpMethod {
    const entry = this.#routesByName.get(name);
    if (entry === undefined) {
      throw new TypeError(`methodFor: no route is registered with the name '${name}'.`);
    }
    return entry.method;
  }

  listRoutes(): readonly RouteInfo[] {
    return this.#routes.map((entry) => ({
      method: entry.method,
      path: entry.pattern,
      ...(entry.owner === undefined ? {} : { owner: entry.owner }),
      definition: listedDefinition(entry),
      ...(this.#versionSelector === undefined ? {} : { versionSelector: this.#versionSelector }),
    }));
  }
}

/**
 * The definition a route list shows: the caller's own, with the stage lists
 * dispatch runs in place of the caller's, which may have changed since.
 *
 * @param entry - The registered route
 * @returns The definition for startup scans and documents
 */
function listedDefinition(entry: RouteEntry): RouteDefinition {
  const { definition, middleware, middlewareGroups } = entry;
  const bare = middleware.length === 0 && middlewareGroups === undefined;
  if (bare && !('middleware' in definition) && !('middlewareGroups' in definition)) {
    return definition;
  }
  // The members a class declares on its prototype are not copied by the spread.
  const { handler, schema, name, version, maxBodyBytes } = definition;
  const listed: { -readonly [Member in keyof RouteDefinition]: RouteDefinition[Member] } = {
    ...definition,
    handler,
    ...(schema === undefined ? {} : { schema }),
    ...(name === undefined ? {} : { name }),
    ...(version === undefined ? {} : { version }),
    ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
  };
  // Dispatch runs no stage that the route was not registered with.
  if (middleware.length === 0) delete listed.middleware;
  else listed.middleware = middleware;
  if (middlewareGroups === undefined) delete listed.middlewareGroups;
  else listed.middlewareGroups = middlewareGroups;
  return listed;
}

/**
 * Names the party that registered a route, for the duplicate-route refusal
 * and the unreachable-route warning.
 *
 * The two arms exist so the message never says "registered by undefined".
 * Exported for `unreachable-routes.ts` only; not part of the package barrel.
 *
 * @param entry - The entry already holding the `METHOD path` key
 * @returns `plugin 'name'` for a plugin-registered route, `the application` otherwise
 * @internal
 */
export function describeRouteOwner(entry: RouteEntry): string {
  return describeOwner(entry.owner);
}

/**
 * Names a registering party, never rendering `undefined`.
 *
 * @param owner - The plugin name, or `undefined` for the application
 * @returns `plugin 'name'` or `the application`
 */
function describeOwner(owner: string | undefined): string {
  return owner === undefined ? 'the application' : `plugin '${owner}'`;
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

  get(path: string, route: AnyRoute): void {
    this.#parent.registerGrouped(this.#prefix, 'GET', path, route);
  }

  post(path: string, route: AnyRoute): void {
    this.#parent.registerGrouped(this.#prefix, 'POST', path, route);
  }

  put(path: string, route: AnyRoute): void {
    this.#parent.registerGrouped(this.#prefix, 'PUT', path, route);
  }

  patch(path: string, route: AnyRoute): void {
    this.#parent.registerGrouped(this.#prefix, 'PATCH', path, route);
  }

  delete(path: string, route: AnyRoute): void {
    this.#parent.registerGrouped(this.#prefix, 'DELETE', path, route);
  }

  head(path: string, route: AnyRoute): void {
    this.#parent.registerGrouped(this.#prefix, 'HEAD', path, route);
  }

  options(path: string, route: AnyRoute): void {
    this.#parent.registerGrouped(this.#prefix, 'OPTIONS', path, route);
  }

  /** Creates a nested route group with a combined prefix. */
  group(prefix: string, configure: (router: IRouterApi) => void, ...unsupported: unknown[]): void {
    if (unsupported.length > 0) {
      throw new TypeError(
        'group() takes only a prefix and a configure callback; set `middleware` on each route in the group to share a guard.',
      );
    }
    if (prefix !== '') prefix = checks.required.text('prefix', prefix);
    checks.required.func('configure', configure);
    this.#parent.group(joinGroupPath(this.#prefix, prefix), configure);
  }

  prefixesVersionsInPaths(): boolean {
    return this.#parent.prefixesVersionsInPaths();
  }

  methodFor(name: string): HttpMethod {
    return this.#parent.methodFor(name);
  }

  listRoutes(): readonly RouteInfo[] {
    return this.#parent.listRoutes();
  }

  urlFor<const Name extends string>(
    name: KnownRouteName<Name>,
    ...args: UrlArguments<Name>
  ): string {
    return this.#parent.urlFor(name, ...args);
  }
}

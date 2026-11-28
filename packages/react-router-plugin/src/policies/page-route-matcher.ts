import type { FormBody, IRequestContext, RouteMiddlewareGroups } from '@setu-ts/common';
import { parseFormBody } from '@setu-ts/common';
import type { PageRouteSource } from '../interfaces/index.ts';

const PAGE_MATCH_CACHE_LIMIT = 1_000;
const PAGE_MATCH_CACHE_PATH_BYTES = 512;
const ACTION_VERBS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
type MethodClass = 'view' | 'action';

interface PageRoute {
  readonly id: string;
  readonly parentId?: string;
  readonly index?: boolean;
  readonly path?: string;
  readonly caseSensitive?: boolean;
}

interface PageBuild {
  readonly routes: Readonly<Record<string, PageRoute | undefined>>;
  readonly future?: { readonly unstable_routePatternMatching?: unknown };
  readonly basename?: string;
  readonly routeDiscovery?: { readonly mode?: string; readonly manifestPath?: string };
}

interface MatchRoute {
  readonly id: string;
  readonly index?: true;
  readonly path?: string;
  readonly caseSensitive?: boolean;
  readonly children?: readonly MatchRoute[];
}

interface SelectionPlan {
  readonly ids: ReadonlySet<string>;
  readonly roots: readonly string[];
  readonly tree: readonly MatchRoute[] | undefined;
}

interface PreparedBuild {
  readonly build: PageBuild;
  readonly tree: readonly MatchRoute[];
  readonly manifestPath: string | undefined;
  readonly plans: ReadonlyMap<MethodClass, SelectionPlan>;
  readonly matches: Map<string, readonly string[]>;
}

/** Narrow the build boundary before reading its route manifest. Internal only. */
export function pageBuildOf(build: unknown): PageBuild {
  if (
    typeof build !== 'object' ||
    build === null ||
    !('routes' in build) ||
    typeof build.routes !== 'object' ||
    build.routes === null
  ) {
    throw new Error('page policies require a server build with a routes manifest');
  }
  for (const route of Object.values(build.routes)) {
    if (
      route !== undefined &&
      (typeof route !== 'object' ||
        route === null ||
        !('id' in route) ||
        typeof route.id !== 'string')
    ) {
      throw new Error('page policies require route manifest entries with string ids');
    }
  }
  return build as PageBuild;
}

/** The same grouping and route shape is used for both full and reduced trees. */
function routeTree(
  byParent: ReadonlyMap<string, readonly PageRoute[]>,
  parent = '',
  included?: ReadonlySet<string>,
): readonly MatchRoute[] {
  return (byParent.get(parent) ?? [])
    .filter((route) => included === undefined || included.has(route.id))
    .map((route) => {
      const commonRoute = {
        id: route.id,
        ...(route.path === undefined ? {} : { path: route.path }),
      };
      return route.index
        ? { ...commonRoute, index: true }
        : {
            ...commonRoute,
            ...(route.caseSensitive === undefined ? {} : { caseSensitive: route.caseSensitive }),
            children: routeTree(byParent, route.id, included),
          };
    });
}

function selectionPlan(
  ids: ReadonlySet<string>,
  byId: ReadonlyMap<string, PageRoute>,
  byParent: ReadonlyMap<string, readonly PageRoute[]>,
): SelectionPlan {
  const roots: string[] = [];
  const matched = new Set<string>();
  const included = new Set<string>();
  const expanded = new Set<string>();
  const descendants = (id: string): void => {
    if (expanded.has(id)) return;
    expanded.add(id);
    included.add(id);
    for (const child of byParent.get(id) ?? []) descendants(child.id);
  };
  for (const id of ids) {
    let route: PageRoute | undefined = byId.get(id)!;
    if (!route.parentId) {
      roots.push(id);
      continue;
    }
    matched.add(id);
    descendants(id);
    while (route.parentId) {
      included.add(route.parentId);
      route = byId.get(route.parentId);
      if (route === undefined) break;
    }
  }
  return {
    ids: matched,
    roots,
    // A reduced tree holding half the routes or more saves little and would be
    // ranked again by the full match: skip the prefilter, so a request ranks
    // at most one whole tree plus a prefilter over fewer than half the routes.
    tree: included.size * 2 >= byId.size ? undefined : routeTree(byParent, '', included),
  };
}

function buildReader(classes: ReadonlyMap<MethodClass, ReadonlySet<string>>) {
  const builds = new WeakMap<object, PreparedBuild>();
  return (value: unknown): PreparedBuild => {
    const cached = typeof value === 'object' && value !== null ? builds.get(value) : undefined;
    const build = cached?.build ?? pageBuildOf(value);
    if (build.future?.unstable_routePatternMatching) {
      throw new Error('page policies do not support future.unstable_routePatternMatching');
    }
    if (cached !== undefined) return cached;
    const byParent = new Map<string, PageRoute[]>();
    const byId = new Map<string, PageRoute>();
    for (const route of Object.values(build.routes)) {
      if (route === undefined) continue;
      byId.set(route.id, route);
      const parent = route.parentId || '';
      const siblings = byParent.get(parent) ?? [];
      siblings.push(route);
      byParent.set(parent, siblings);
    }
    for (const id of classes.get('action')!) {
      if (!byId.has(id))
        throw new Error(`page policy route '${id}' is missing from the server build`);
    }
    const discovery = build.routeDiscovery;
    const manifest = discovery?.manifestPath || '/__manifest';
    const prepared: PreparedBuild = {
      build,
      tree: routeTree(byParent),
      manifestPath:
        discovery?.mode !== 'lazy'
          ? undefined
          : build.basename == null
            ? manifest
            : [build.basename, manifest].join('/').replace(/\/+/g, '/'),
      plans: new Map(
        Array.from(classes, ([key, ids]) => [key, selectionPlan(ids, byId, byParent)]),
      ),
      matches: new Map(),
    };
    builds.set(build, prepared);
    return prepared;
  };
}

function normalizedPath(pathname: string): string {
  return pathname.endsWith('/_.data')
    ? pathname.replace(/_\.data$/, '')
    : pathname.replace(/\.data$/, '');
}

function matchedIds(matches: ReturnType<PageRouteSource['matchRoutes']>): readonly string[] {
  return (
    matches?.map((match) => {
      const id = match.route.id;
      if (typeof id !== 'string') throw new Error('page route match must have a string route id');
      return id;
    }) ?? []
  );
}

/** The one body reading an intent policy makes: a single string intent, a present-but-absent field, or an unreadable shape. */
type IntentReading =
  | { readonly kind: 'value'; readonly value: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable' };

/**
 * Whether a `Content-Type` value names more than one media type: a comma
 * outside a quoted parameter value (D25). Quoted strings and their backslash
 * escapes are skipped, as Fetch's "get, decode, and split" does, so
 * `multipart/form-data; boundary="a,b"` (RFC 2046 allows a comma in a quoted
 * boundary) names one type. Internal only.
 *
 * @param value - The raw header value
 * @returns `true` when a comma separates two values
 */
export function listsSeveralMediaTypes(value: string): boolean {
  if (!value.includes(',')) return false;
  let quoted = false;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (quoted) {
      if (char === '\\') index++;
      else if (char === '"') quoted = false;
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      return true;
    }
  }
  return false;
}

/**
 * Reads the top-level `intent` from the request body. A `multipart/form-data`
 * body goes through the runtime's own `FormData` parser (D18, the parser the
 * React Router action uses); a urlencoded body goes through the memoized
 * `formData()` (falling back to `parseFormBody(await bytes(), ct)` when the
 * accessor is absent); JSON object bodies go through the memoized `json()`.
 * Every read is bounded by the runtime's `maxBodyBytes` through `bytes()`.
 *
 * `value` is a single string intent; `missing` is a parsed form or JSON object
 * with no `intent` field (the forgotten `name="intent"` case); `unreadable` is
 * any other shape (not a form or JSON object, a malformed parse, a non-string or
 * repeated field). Internal only.
 */
async function readIntentValue(request: IRequestContext['request']): Promise<IntentReading> {
  const contentType = request.headers.get('content-type');
  // D25: a header listing several media types is unreadable. The runtime the
  // action reads with takes the LAST type of a list (Fetch "extract a MIME
  // type"), while this reader takes the first, so a body crafted for both
  // arms would read one intent here and another in the action.
  if (contentType !== null && listsSeveralMediaTypes(contentType)) {
    return { kind: 'unreadable' };
  }
  const mediaType =
    contentType === null ? '' : (contentType.split(';')[0]?.trim().toLowerCase() ?? '');
  if (mediaType === 'application/json') {
    let value: unknown;
    try {
      value = await request.json();
    } catch {
      return { kind: 'unreadable' };
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return { kind: 'unreadable' };
    }
    const record = value as Record<string, unknown>;
    if (!Object.hasOwn(record, 'intent')) return { kind: 'missing' };
    const intent = record.intent;
    if (typeof intent !== 'string') return { kind: 'unreadable' };
    return { kind: 'value', value: intent };
  }
  if (mediaType === 'multipart/form-data') {
    // The runtime's own parser, the one the React Router action uses (D18):
    // the kernel's multipart parser and the runtime's disagree on a duplicate
    // `name=` parameter and on `name*=`, and a policy that reads a different
    // `intent` than the action can be skipped while the action runs the
    // guarded intent.
    let form: FormData;
    try {
      // A fresh `ArrayBuffer`-backed view: a bare `Uint8Array<ArrayBufferLike>`
      // does not type as `BodyInit` (the kernel's `inject` uses the same idiom).
      const body = new Uint8Array(await request.bytes());
      form = await new Response(body, {
        headers: { 'content-type': contentType ?? '' },
      }).formData();
    } catch {
      return { kind: 'unreadable' };
    }
    return intentReadingFrom(form.getAll('intent'));
  }
  if (mediaType !== 'application/x-www-form-urlencoded') {
    return { kind: 'unreadable' };
  }
  let form: FormBody;
  if (request.formData !== undefined) {
    try {
      form = await request.formData();
    } catch {
      return { kind: 'unreadable' };
    }
  } else {
    try {
      form = parseFormBody(await request.bytes(), contentType);
    } catch {
      return { kind: 'unreadable' };
    }
  }
  return intentReadingFrom(form.getAll('intent'));
}

/** The one intent reading a form body makes: a single string, an absent field, or an unreadable shape. */
function intentReadingFrom(values: readonly unknown[]): IntentReading {
  if (values.length === 1 && typeof values[0] === 'string') {
    return { kind: 'value', value: values[0] };
  }
  if (values.length === 0) return { kind: 'missing' };
  return { kind: 'unreadable' };
}

/**
 * Compiles policy selection and a bounded LRU separately for each build object.
 * The match cache stays keyed by method class and path only; an intent policy's
 * decision runs per request on the cached result, so one request's intent cannot
 * decide another's. Internal only.
 */
export function createPageRouteSelector(
  source: PageRouteSource,
  applicability: ReadonlyMap<string, 'action' | 'all'>,
  initialBuild: unknown,
  intents?: ReadonlyMap<string, readonly string[]>,
  warnNoIntent?: (routeId: string, policyNames: readonly string[]) => void,
): RouteMiddlewareGroups['select'] {
  const classes = new Map<MethodClass, ReadonlySet<string>>([
    [
      'view',
      new Set(
        Array.from(applicability)
          .filter(([, on]) => on === 'all')
          .map(([id]) => id),
      ),
    ],
    ['action', new Set(applicability.keys())],
  ]);
  const read = buildReader(classes);
  read(initialBuild);
  const encoder = new TextEncoder();
  const intentMap = intents;
  const hasIntents = intentMap !== undefined && intentMap.size > 0;
  // One warning per route id (plan §3.9), not one per request: any anonymous
  // client could otherwise raise a warn per POST without an intent field.
  const warnedNoIntent = new Set<string>();
  const warnOnce =
    warnNoIntent === undefined
      ? undefined
      : (routeId: string, policyNames: readonly string[]): void => {
          if (warnedNoIntent.has(routeId)) return;
          warnedNoIntent.add(routeId);
          warnNoIntent(routeId, policyNames);
        };
  return async (ctx) => {
    const methodClass = ACTION_VERBS.has(ctx.request.method.toUpperCase()) ? 'action' : 'view';
    if (classes.get(methodClass)!.size === 0) return [];
    const prepared = read(await source.build());
    const pathname = new URL(ctx.request.url).pathname;
    if (pathname === prepared.manifestPath) return [];
    const plan = prepared.plans.get(methodClass)!;
    const normalized = normalizedPath(pathname);
    const cacheable =
      normalized.length <= PAGE_MATCH_CACHE_PATH_BYTES &&
      encoder.encode(normalized).byteLength <= PAGE_MATCH_CACHE_PATH_BYTES;
    const key = `${methodClass}:${normalized}`;
    const cached = cacheable ? prepared.matches.get(key) : undefined;
    let matched: readonly string[];
    let cacheMatched = false;
    if (cached !== undefined) {
      prepared.matches.delete(key);
      prepared.matches.set(key, cached);
      matched = cached;
    } else if (plan.ids.size === 0) {
      matched = plan.roots;
    } else {
      matched = plan.roots;
      if (plan.tree !== undefined) {
        const prefilter = matchedIds(
          source.matchRoutes(plan.tree, normalized, prepared.build.basename),
        );
        if (prefilter.length !== 0) {
          matched = [
            ...plan.roots,
            ...matchedIds(
              source.matchRoutes(prepared.tree, normalized, prepared.build.basename),
            ).filter((id) => plan.ids.has(id)),
          ];
          cacheMatched = true;
        }
      } else {
        matched = [
          ...plan.roots,
          ...matchedIds(
            source.matchRoutes(prepared.tree, normalized, prepared.build.basename),
          ).filter((id) => plan.ids.has(id)),
        ];
        cacheMatched = true;
      }
      if (cacheMatched && cacheable) {
        if (prepared.matches.size >= PAGE_MATCH_CACHE_LIMIT) {
          prepared.matches.delete(prepared.matches.keys().next().value!);
        }
        prepared.matches.set(key, matched);
      }
    }
    // Intent filtering runs per request on the matched set, never inside the
    // cache, so one request's intent cannot decide another's. The body is read
    // only when a matched route carries an intent policy; a route with no
    // intent policy never triggers a body read.
    if (!hasIntents || methodClass !== 'action') return matched;
    let needsReading = false;
    for (const id of matched) {
      if (intentMap!.has(id)) {
        needsReading = true;
        break;
      }
    }
    if (!needsReading) return matched;
    const reading = await readIntentValue(ctx.request);
    const selected: string[] = [];
    for (const id of matched) {
      const allowed = intentMap!.get(id);
      if (allowed === undefined) {
        selected.push(id);
        continue;
      }
      if (reading.kind === 'value' && !allowed.includes(reading.value)) continue;
      selected.push(id);
      if (reading.kind === 'missing' && warnOnce !== undefined) {
        warnOnce(id, [id]);
      }
    }
    return selected;
  };
}

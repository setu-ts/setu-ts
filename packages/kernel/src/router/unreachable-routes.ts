/**
 * Startup warning for routes an earlier route always answers.
 *
 * A route is unreachable when an earlier registered route has the same
 * method, the same declared version, and a `matchPattern` equal to this
 * route's, or equal to this route's without its final `/`. Parameter names
 * do not matter: `/r/:slug` after `/r/:id` matches the same paths and the
 * earlier route wins. This only warns; it never refuses a registration.
 *
 * @module
 */
import type { ILogger } from '@setu-ts/common';

import { describeRouteOwner } from './router.ts';
import type { RouteEntry } from './router.ts';
import { withLeadingSlash } from './route-matcher.ts';

/** How many unreachable routes one warn line names before it summarizes the rest. */
const WARN_CAP = 20;

/** One unreachable route, with the entry that answers instead of it. */
interface UnreachableRoute {
  readonly route: string;
  readonly answeredBy: string;
  readonly earlier: RouteEntry;
}

/**
 * Displays a route as `METHOD /path`, as written.
 *
 * @param entry - The route entry
 * @returns The display form
 */
function routeLabel(entry: RouteEntry): string {
  return `${entry.method} ${withLeadingSlash(entry.pattern)}`;
}

/**
 * Warns once, at start, about routes an earlier route always answers.
 *
 * At most two map lookups per route, against the first claimant for its method,
 * version and match pattern. A pattern ending in `/` also looks up the pattern
 * without that slash, so `/a/` finds an earlier `/a`; the reverse finds
 * nothing, and `/a` after `/a/` is not unreachable. Routes registered after
 * start are not checked: this runs once, over the routes registered so far.
 *
 * @param routes - Every registered route entry, in registration order
 * @param logger - The application logger, when one is registered
 */
export function warnUnreachableRoutes(
  routes: readonly RouteEntry[],
  logger: ILogger | undefined,
): void {
  if (logger === undefined) return;
  const seen = new Map<string, RouteEntry>();
  const unreachable: UnreachableRoute[] = [];
  for (const entry of routes) {
    const { matchPattern } = entry;
    const scope = `${entry.method}\0${entry.definition.version ?? ''}\0`;
    // When both spellings are held, the one with the `/` was registered first.
    const earlier =
      seen.get(scope + matchPattern) ??
      (matchPattern.length > 1 && matchPattern.endsWith('/')
        ? seen.get(scope + matchPattern.slice(0, -1))
        : undefined);
    if (earlier !== undefined) {
      unreachable.push({ route: routeLabel(entry), answeredBy: routeLabel(earlier), earlier });
      continue;
    }
    // The first claimant stays: a later route that also matches must be
    // reported against the earliest one, not against an unreachable route.
    seen.set(scope + matchPattern, entry);
  }
  if (unreachable.length === 0) return;
  const listed = unreachable.slice(0, WARN_CAP);
  const overflow = unreachable.length - listed.length;
  logger.warn(
    `Routes that an earlier route always answers: ` +
      `${listed
        .map(
          ({ route, answeredBy, earlier }) =>
            `${route} (${answeredBy}, registered by ${describeRouteOwner(earlier)})`,
        )
        .join(', ')}` +
      (overflow > 0 ? ` (and ${overflow} more)` : '') +
      `.`,
    {
      unreachable: listed.map(({ route, answeredBy }) => ({ route, answeredBy })),
    },
  );
}

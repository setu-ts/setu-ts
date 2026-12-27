import type { ILogger, MiddlewareFunction, RouteMiddlewareGroups } from '@setu-ts/common';
import type { PagePolicy, SsrRuntime } from '../interfaces/index.ts';
import { createPageRouteSelector, pageBuildOf } from './page-route-matcher.ts';

/** Registration-only error; no caller outside this plugin branches on it. */
class PagePolicyConfigurationError extends Error {
  constructor(problems: readonly string[]) {
    super(`react-router pagePolicies: ${problems.join('; ')}`);
    this.name = 'PagePolicyConfigurationError';
  }
}

/**
 * Validates once and compiles the declared groups and per-request selection.
 * An `on: 'all'` policy carrying an `intent` list, or an empty `intent` list,
 * refuses registration. A build the caller already loaded is not loaded again.
 * Internal only.
 */
export async function createPagePolicies(
  policies: Readonly<Record<string, PagePolicy>> | undefined,
  runtime: SsrRuntime,
  logger?: ILogger,
  loadedBuild?: unknown,
): Promise<RouteMiddlewareGroups | undefined> {
  const entries = Object.entries(policies ?? {});
  if (entries.length === 0) return undefined;
  const problems: string[] = [];
  const source = runtime.pageRoutes;
  let initialBuild: unknown;
  let known: readonly string[] = [];
  if (source === undefined) {
    problems.push('loadRequestHandler must supply pageRoutes; see docs/react-router-dev.md');
  } else {
    initialBuild = loadedBuild ?? (await source.build());
    const build = pageBuildOf(initialBuild);
    if (build.future?.unstable_routePatternMatching) {
      problems.push('page policies do not support future.unstable_routePatternMatching');
    }
    known = Object.values(build.routes)
      .filter((route) => route !== undefined)
      .map((route) => route.id);
  }
  const knownIds = new Set(known);
  const groups: Record<string, readonly MiddlewareFunction[]> = Object.create(null);
  const applicability = new Map<string, 'action' | 'all'>();
  const intents = new Map<string, readonly string[]>();
  for (const [id, policy] of entries) {
    if (source !== undefined && !knownIds.has(id)) {
      problems.push(`unknown route id '${id}' (known ids: ${known.slice(0, 10).join(', ')})`);
    }
    if (policy.middleware.length === 0) problems.push(`'${id}' has empty middleware`);
    if (policy.middleware.some((middleware) => typeof middleware !== 'function')) {
      problems.push(`'${id}' has non-function middleware`);
    }
    const on = policy.on;
    if (on !== undefined && on !== 'action' && on !== 'all') {
      problems.push(`'${id}' has invalid on value (expected 'action' or 'all')`);
    }
    if (policy.intent !== undefined) {
      // The intent must be a string or an array of non-empty strings: a
      // non-string element could never match a read intent (a policy skipped
      // for every read string), and a non-string intent would throw in the
      // matcher's `includes` check on every action that carries an intent.
      const rawList = typeof policy.intent === 'string' ? [policy.intent] : policy.intent;
      if (
        !Array.isArray(rawList) ||
        rawList.some((value) => typeof value !== 'string' || value === '')
      ) {
        problems.push(
          `'${id}' has an intent that is not a string or an array of non-empty strings`,
        );
      } else {
        if (on === 'all') {
          problems.push(`'${id}' has an intent list with on 'all'`);
        }
        if (rawList.length === 0) {
          problems.push(`'${id}' has an empty intent list`);
        }
        intents.set(id, rawList);
      }
    }
    // An intent policy with `on` unset runs on actions only; without an intent
    // list, unset `on` stays the existing 'all' default.
    const resolvedOn: 'action' | 'all' =
      on === 'all'
        ? 'all'
        : on === 'action'
          ? 'action'
          : policy.intent !== undefined
            ? 'action'
            : 'all';
    applicability.set(id, resolvedOn);
    groups[id] = policy.middleware;
  }
  if (problems.length > 0) throw new PagePolicyConfigurationError(problems);
  const hasIntents = intents.size > 0;
  return {
    groups,
    select: createPageRouteSelector(
      source!,
      applicability,
      initialBuild,
      hasIntents ? intents : undefined,
      hasIntents
        ? (routeId, policyNames): void => {
            logger?.warn(
              `An action on route '${routeId}' had no intent field; intent policies ${policyNames.join(', ')} ran.`,
            );
          }
        : undefined,
    ),
  };
}

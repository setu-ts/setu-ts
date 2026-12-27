import { optionChecks } from '@setu-ts/common/checks';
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

const checks = optionChecks('react-router-plugin', {
  error: (message) => new PagePolicyConfigurationError([message]),
});

function readPolicy(id: string, value: PagePolicy, problems: string[]): PagePolicy {
  const name = `pagePolicies.${id}`;
  let middleware: readonly MiddlewareFunction[] = [];
  try {
    middleware = checks.required.functionList(`${name}.middleware`, value?.middleware);
    if (middleware.length === 0) problems.push(`'${id}' has empty middleware`);
  } catch (error) {
    if (!(error instanceof PagePolicyConfigurationError)) throw error;
    problems.push(`'${id}' has non-function middleware; provide a list of functions`);
  }
  let on: PagePolicy['on'];
  try {
    on = checks.oneOf(`${name}.on`, value?.on, ['action', 'all']);
  } catch (error) {
    if (!(error instanceof PagePolicyConfigurationError)) throw error;
    problems.push(`'${id}' has invalid on value (expected 'action' or 'all')`);
  }
  let intent: readonly string[] | undefined;
  try {
    const raw = typeof value?.intent === 'string' ? [value?.intent] : value?.intent;
    intent = checks.textList(`${name}.intent`, raw);
  } catch (error) {
    if (!(error instanceof PagePolicyConfigurationError)) throw error;
    problems.push(`'${id}' has an intent that is not a string or an array of non-empty strings`);
  }
  if (intent !== undefined) {
    if (on === 'all') problems.push(`'${id}' has an intent list with on 'all'`);
    if (intent.length === 0) problems.push(`'${id}' has an empty intent list`);
  }
  return Object.freeze({
    middleware,
    ...(on === undefined ? {} : { on }),
    ...(intent === undefined ? {} : { intent }),
  });
}

/** Reads the page policy declarations before opening the server build.
 * @since 0.15.0
 */
export function readPagePolicies(
  policies: Readonly<Record<string, PagePolicy>> | undefined,
): Readonly<Record<string, PagePolicy>> | undefined {
  const record = checks.record('pagePolicies', policies);
  if (record === undefined) return undefined;
  const problems: string[] = [];
  const entries: Array<[string, PagePolicy]> = [];
  for (const [id, policy] of Object.entries(record)) {
    entries.push([id, readPolicy(id, policy, problems)]);
  }
  if (problems.length > 0) throw new PagePolicyConfigurationError(problems);
  return Object.freeze(Object.fromEntries(entries));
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
  const entries = Object.entries(checks.record('pagePolicies', policies) ?? {});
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
  for (const [id, input] of entries) {
    if (source !== undefined && !knownIds.has(id)) {
      problems.push(`unknown route id '${id}' (known ids: ${known.slice(0, 10).join(', ')})`);
    }
    const policy = readPolicy(id, input, problems);
    if (policy.intent !== undefined) {
      intents.set(id, policy.intent as readonly string[]);
    }
    // An intent policy with on unset runs on actions only. Without an intent
    // list, unset on defaults to all.
    applicability.set(id, policy.on ?? (policy.intent === undefined ? 'all' : 'action'));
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

/**
 * The startup refusal of a `requirePolicy` guard naming a policy or ability
 * that is not registered, and the start-up check of every other name a route's
 * security middleware requires.
 *
 * A functional guard is a value the application builds, so no `register()`
 * ever sees it. AuthPlugin runs these from its `onBootstrap` hook instead —
 * after every plugin has registered its routes, and before the server listens
 * — so a misspelled policy fails `start()` rather than the first request.
 *
 * @module
 */
import {
  CAPABILITIES,
  routeMiddlewareOf,
  SCOPED_RBAC_POLICY,
  securityMetadataOf,
} from '@setu-ts/common';
import type {
  IAuthService,
  IAuthorizationPolicyService,
  IAuthorizationService,
  IServiceRegistry,
  RoleDefinition,
  RouteInfo,
  RouteSecurityMetadata,
} from '@setu-ts/common';
import { AuthPluginConfigurationError } from '../errors.ts';
import { policyGuardOf } from './policy-guard.ts';

/**
 * Checks every route's `requirePolicy` guards against the registry.
 *
 * Internal: not exported from the package barrel.
 *
 * A guard is refused when its ability is not registered, or when the
 * registered ability disagrees with the guard's policy object on `anonymous`
 * — the signature of a DIFFERENT policy registered under the same name, which
 * the guard would otherwise evaluate silently. Every problem is reported in
 * one error, so a misconfigured application is fixed in one pass.
 *
 * @param routes - The application's registered routes
 * @param service - The registered policy service
 * @throws {AuthPluginConfigurationError} When any guard names an unregistered
 *   or mismatched policy ability
 */
export function scanPolicyGuards(
  routes: readonly RouteInfo[],
  service: IAuthorizationPolicyService,
): void {
  const problems: string[] = [];
  for (const route of routes) {
    for (const middleware of routeMiddlewareOf(route.definition)) {
      const brand = policyGuardOf(middleware);
      if (brand === undefined) {
        continue;
      }
      for (const ability of brand.abilities) {
        const problem = checkAbility(route, brand.policy, ability, brand.anonymous, service);
        if (problem !== undefined) {
          problems.push(problem);
        }
      }
    }
  }
  if (problems.length > 0) {
    throw new AuthPluginConfigurationError(`auth-plugin: ${problems.join('; ')}.`);
  }
}

/**
 * Checks one ability a guard names, answering the problem to report or
 * `undefined` when the ability is registered as the guard declares it.
 */
function checkAbility(
  route: RouteInfo,
  policy: string,
  ability: string,
  anonymous: boolean,
  service: IAuthorizationPolicyService,
): string | undefined {
  const registered = service.describe(policy, ability);
  if (policy === SCOPED_RBAC_POLICY) {
    // A scoped guard (M110b) names the built-in policy, never one the
    // application registered, so the generic "register it through
    // AuthPlugin({ policies })" advice would send the reader the wrong way.
    return registered === undefined
      ? `route ${route.method} ${route.path} uses a scoped guard naming ${JSON.stringify(
          ability,
        )}, which is not in the scoped RBAC catalogue — configure AuthPlugin({ scopedRbac }) with ` +
          'an rbac role granting it'
      : undefined;
  }
  const where = `route ${route.method} ${route.path} uses requirePolicy(${JSON.stringify(
    policy,
  )}, ${JSON.stringify(ability)})`;
  if (registered === undefined) {
    return (
      `${where}, but no such policy ability is registered — register the policy through ` +
      'AuthPlugin({ policies }) or DecoratorPlugin({ policies })'
    );
  }
  if (registered.anonymous !== anonymous) {
    return (
      `${where}, but the registered ${JSON.stringify(policy)} policy declares that ` +
      'ability differently — a different policy is registered under the same name'
    );
  }
  return undefined;
}

/** What {@linkcode scanSecurityNames} checks a route's security middleware against. */
export interface SecurityNameSources {
  /** The registry the plugin registered its services in. */
  readonly services: Pick<IServiceRegistry, 'get' | 'has'>;
  /** The authentication service the plugin built. */
  readonly authService: IAuthService;
  /** The name of every authentication strategy the plugin configured. */
  readonly strategyNames: readonly string[];
  /** The configured roles, or `null` when `rbac` is not configured. */
  readonly roles: Readonly<Record<string, RoleDefinition>> | null;
  /** The authorization service the plugin built, or `null` when `rbac` is not configured. */
  readonly authorizationService: IAuthorizationService | null;
  /**
   * Receives the warning. AuthPlugin passes a closure that drops a missing or failing logger's
   * error, so reporting can never stop the start; this function does not guard it again.
   */
  readonly warn: (message: string) => void;
}

/** The permissions the configured roles grant, and whether one of them grants every permission. */
interface Grants {
  readonly permissions: ReadonlySet<string>;
  readonly wildcard: boolean;
}

/** Collects the permissions the configured roles name directly. */
function grantedBy(roles: Readonly<Record<string, RoleDefinition>>): Grants {
  const permissions = new Set<string>();
  let wildcard = false;
  for (const definition of Object.values(roles)) {
    for (const permission of definition.permissions ?? []) {
      if (permission === '*') wildcard = true;
      else permissions.add(permission);
    }
  }
  return { permissions, wildcard };
}

/** The problem a route's strategy requirement causes, or `undefined` when its names are configured. */
function unknownStrategy(
  route: RouteInfo,
  brand: RouteSecurityMetadata,
  known: readonly string[],
): string | undefined {
  const unknown = (brand.strategies ?? []).filter((name) => !known.includes(name));
  return unknown.length === 0
    ? undefined
    : `route ${route.method} ${route.path} requires a strategy named ${unknown
        .map((name) => `'${name}'`)
        .join(', ')}, but no configured strategy has that name`;
}

/** The roles and the permissions the configured roles grant, when both are checked. */
interface Catalogue {
  readonly roles: Readonly<Record<string, RoleDefinition>>;
  readonly grants: Grants;
}

/**
 * Checks the names a route's security middleware requires against what the plugin configured.
 *
 * Internal: not exported from the package barrel.
 *
 * A strategy name `requireAuth({ strategies })` accepts that no configured strategy has
 * refuses the start: such a route would answer `401` to every caller. The check runs only
 * while the service registered under `CAPABILITIES.AUTH` is the one the plugin built,
 * because another service authenticates with strategies of its own.
 *
 * A role name that is not a configured role, and a permission name no role grants, are
 * reported in ONE warning line for the whole application, naming each and one route that
 * requires it. They are not refused: a principal can hold a role or a permission directly,
 * which no configuration names. The check runs only when `rbac` is configured and the
 * service under `CAPABILITIES.AUTHORIZATION` is the plugin's own.
 *
 * @param routes - The application's registered routes
 * @param sources - What the plugin configured, and where it registered it
 * @throws {AuthPluginConfigurationError} When a route requires a strategy that is not configured
 */
export function scanSecurityNames(
  routes: readonly RouteInfo[],
  sources: SecurityNameSources,
): void {
  const { services, roles, authorizationService } = sources;
  const checksStrategies =
    services.has(CAPABILITIES.AUTH) && services.get(CAPABILITIES.AUTH) === sources.authService;
  const catalogue: Catalogue | null =
    roles !== null &&
    authorizationService !== null &&
    services.has(CAPABILITIES.AUTHORIZATION) &&
    services.get(CAPABILITIES.AUTHORIZATION) === authorizationService
      ? { roles, grants: grantedBy(roles) }
      : null;
  const unknownStrategies: string[] = [];
  // Each unknown name, with the first route that required it.
  const unknownNames = new Map<string, string>();
  const note = (kind: 'role' | 'permission', name: string, route: RouteInfo): void => {
    const label = `${kind} '${name}'`;
    if (!unknownNames.has(label)) {
      unknownNames.set(label, `route ${route.method} ${route.path}`);
    }
  };
  for (const route of routes) {
    for (const middleware of routeMiddlewareOf(route.definition)) {
      const brand = securityMetadataOf(middleware);
      if (brand === undefined) continue;
      if (checksStrategies) {
        const problem = unknownStrategy(route, brand, sources.strategyNames);
        if (problem !== undefined) unknownStrategies.push(problem);
      }
      if (catalogue === null) continue;
      for (const role of brand.roles ?? []) {
        // Own property only: `in` would also find `constructor` and `toString`.
        if (!Object.hasOwn(catalogue.roles, role)) note('role', role, route);
      }
      // A role granting '*' grants every permission, so none is unknown.
      if (catalogue.grants.wildcard) continue;
      for (const permission of brand.permissions ?? []) {
        if (!catalogue.grants.permissions.has(permission)) note('permission', permission, route);
      }
    }
  }
  if (unknownStrategies.length > 0) {
    throw new AuthPluginConfigurationError(
      `auth-plugin: ${unknownStrategies.join('; ')} — configured strategies: ` +
        `${sources.strategyNames.join(', ')}. Name a configured strategy, or configure the ` +
        'missing one through AuthPlugin',
    );
  }
  if (unknownNames.size === 0) return;
  sources.warn(
    'auth-plugin: routes require names that nothing defines: ' +
      [...unknownNames].map(([name, where]) => `${name} (${where})`).join('; ') +
      '. Define them in AuthPlugin({ rbac }), or remove the guard that names them',
  );
}

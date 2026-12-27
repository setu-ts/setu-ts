/**
 * The `requirePolicy` route guard and the brand AuthPlugin's startup scan
 * reads off it.
 *
 * @module
 */
import {
  CAPABILITIES,
  respondWithError,
  markAccessDecided,
  respondWithAuthorizationFailure,
  usablePrincipal,
  withSecurityMetadata,
} from '@setu-ts/common';
import type {
  IAuthorizationPolicyService,
  IRequestContext,
  MiddlewareFunction,
  PolicyDefinition,
  PolicyTarget,
} from '@setu-ts/common';
import { AuthPluginConfigurationError } from '../errors.ts';
import { clearGrantOutage, GRANT_OUTAGE_STATE_KEY } from '../scoped/scoped-policy.ts';
import { isAnonymousAbility } from './define-policy.ts';

/**
 * Brand key carried by every `requirePolicy` middleware.
 *
 * In the process-global registry (`Symbol.for`) so a scan by one copy of this
 * package recognises a guard built by another copy in the same process — the
 * `SECURITY_METADATA` precedent.
 */
const POLICY_GUARD: unique symbol = Symbol.for('setu.auth.policy-guard');

/**
 * What a policy guard names: read by the startup scan.
 *
 * Internal: not exported from the package barrel.
 */
export interface PolicyGuardBrand {
  /** The policy name the guard evaluates. */
  readonly policy: string;
  /**
   * Every ability name the guard evaluates — one for `requirePolicy`, one or
   * more for a scoped guard (M110b), so the startup scan checks each.
   */
  readonly abilities: readonly string[];
  /** Whether the guard's policy object declared its abilities anonymous. */
  readonly anonymous: boolean;
}

/**
 * Brands a guard for the startup scan: a frozen, non-enumerable,
 * non-configurable property, so a later write cannot retarget a checked
 * guard at an unchecked ability.
 *
 * Internal: not exported from the package barrel.
 *
 * @param guard - The middleware to brand
 * @param brand - What the guard evaluates
 */
export function brandPolicyGuard(guard: MiddlewareFunction, brand: PolicyGuardBrand): void {
  Object.defineProperty(guard, POLICY_GUARD, {
    value: Object.freeze({
      policy: brand.policy,
      abilities: Object.freeze([...brand.abilities]),
      anonymous: brand.anonymous,
    }),
    enumerable: false,
    configurable: false,
    writable: false,
  });
}

/** Labels a value for an error message without converting it (`String` can throw). */
function label(value: unknown): string {
  return JSON.stringify(typeof value === 'string' ? value : `[${typeof value}]`);
}

/**
 * Reads the brand a `requirePolicy` middleware carries.
 *
 * Internal: not exported from the package barrel.
 *
 * @param middleware - Any route middleware
 * @returns The brand, or `undefined` when the middleware is not a policy guard
 */
export function policyGuardOf(middleware: MiddlewareFunction): PolicyGuardBrand | undefined {
  const value = (middleware as MiddlewareFunction & { readonly [POLICY_GUARD]?: unknown })[
    POLICY_GUARD
  ];
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const brand = value as {
    readonly policy?: unknown;
    readonly abilities?: unknown;
    readonly anonymous?: unknown;
  };
  const { policy, abilities, anonymous } = brand;
  if (
    typeof policy !== 'string' ||
    typeof anonymous !== 'boolean' ||
    !Array.isArray(abilities) ||
    abilities.length === 0 ||
    !abilities.every((ability) => typeof ability === 'string')
  ) {
    return undefined;
  }
  return { policy, abilities: [...abilities] as string[], anonymous };
}

/**
 * Guard that requires a policy ability. Returns `501` when no authorization
 * policy service is registered, `401` when the ability denies an anonymous
 * request, `403` when it denies a signed-in principal; otherwise calls
 * `next()`. On every refusal the handler and later middleware do not run.
 *
 * A denial the scoped evaluator marked as a grant outage (M143l §3.8, D8)
 * answers `503` instead: a grant source that cannot answer is an outage, and
 * a `403` would tell the client and its retry logic the user lacks the
 * grant. The guard reads the mark on the request after the denial, as the
 * scoped guards do — but only when the target carries `context` (the request
 * context the evaluator marks); a target that omits `context` answers `403`,
 * because the evaluator has no request state to mark.
 *
 * The policy is evaluated BY NAME through the registered
 * `IAuthorizationPolicyService`, so a replacement provider serves the guard.
 * AuthPlugin refuses to start when a route's guard names a policy or ability
 * that is not registered — or whose registered ability disagrees with this
 * object on `anonymous`, which is how a different policy registered under the
 * same name is caught. Not scanned: a route added after `start()`, and a
 * guard added as global middleware; an unknown name there rejects per request
 * (fail closed).
 *
 * An anonymous request to an ability that needs a principal is refused `401`
 * BEFORE the extractor runs, so an unauthenticated caller can neither cost a
 * record lookup nor learn from the extractor whether a record exists. A target
 * extractor's throw propagates unchanged, so `errorHandler` answers a database
 * outage `503` rather than a misleading `403`; the handler never runs.
 *
 * @param policy - The policy object (from `definePolicy`)
 * @param ability - One of the policy's ability names
 * @param target - A fixed target, or an extractor called per request
 * @returns Middleware function, branded for OpenAPI `deriveSecurity` and for
 *   the startup scan
 * @throws {AuthPluginConfigurationError} When the ability is not one of the
 *   policy object's own abilities
 * @example
 * ```typescript
 * app.router.patch('/posts/:id', {
 *   middleware: [requirePolicy(postPolicy, 'update', (ctx) => posts.find(ctx.params.id))],
 *   handler,
 * });
 * ```
 * @since 0.9.0
 */
export function requirePolicy<A extends string, T>(
  policy: PolicyDefinition<A, T>,
  ability: A,
  target?: PolicyTarget<T>,
): MiddlewareFunction {
  const name = policy.name;
  const abilities = policy.abilities as Readonly<Record<string, unknown>>;
  if (
    typeof name !== 'string' ||
    typeof ability !== 'string' ||
    !Object.hasOwn(abilities, ability)
  ) {
    throw new AuthPluginConfigurationError(
      `auth-plugin: requirePolicy names ability ${label(ability)} that policy ${label(name)} ` +
        'does not declare',
    );
  }
  const anonymous = isAnonymousAbility(abilities[ability] as never);

  const guard = async (ctx: IRequestContext, next: () => Promise<void>): Promise<void> => {
    if (!ctx.services.has(CAPABILITIES.AUTHORIZATION_POLICIES)) {
      respondWithAuthorizationFailure(ctx, 'not-configured');
      return;
    }
    const user = usablePrincipal(ctx.request.user) ?? null;
    const service = ctx.services.get<IAuthorizationPolicyService>(
      CAPABILITIES.AUTHORIZATION_POLICIES,
    );
    // Decide from the REGISTERED policy, never from this guard's own object
    // (audit G1): the startup scan proves the two agree only for guards it
    // sees, and a route added after `start()` or a guard used as global
    // middleware is never scanned. An unregistered ability is evaluated with
    // no target, so `can()` rejects per request before the extractor runs; a
    // replacement provider that answers instead is still refused (fail closed).
    const registered = service.describe(name, ability);
    if (registered === undefined) {
      clearGrantOutage(ctx);
      await service.can(user, name, ability, undefined);
      respondWithAuthorizationFailure(
        ctx,
        user === null ? 'authentication-required' : 'insufficient-privileges',
      );
      return;
    }
    // Refuse an anonymous request to an ability that needs a principal BEFORE
    // the extractor runs (audit F1): otherwise every unauthenticated request
    // pays for the record lookup, and an extractor that throws not-found turns
    // the 401/404 difference into an existence oracle for anonymous callers.
    // The evaluator would deny the same request without calling the check, so
    // this only moves the refusal earlier. Only a literal `true` opts out, so a
    // replacement provider reporting a truthy non-boolean cannot skip it.
    if (user === null && registered.anonymous !== true) {
      respondWithAuthorizationFailure(ctx, 'authentication-required');
      return;
    }
    const resolved =
      typeof target === 'function'
        ? await (target as (ctx: IRequestContext) => T | undefined | Promise<T | undefined>)(ctx)
        : target;
    // Clear any grant-outage mark a prior evaluation left on this request
    // (M143l §3.8, D8): the mark is scoped to the evaluation that sets it, so
    // this guard answers from its own evaluation only — a stale mark from
    // earlier middleware or a prior guard would otherwise turn an unrelated
    // `403` into a `503`.
    clearGrantOutage(ctx);
    const granted = await service.can(user, name, ability, resolved);
    if (!granted) {
      // A `scoped-rbac` check that could not resolve its grants answers `503`
      // instead of `403`: a `403` would tell the client and its retry logic
      // the user lacks the grant.
      if (ctx.state.get(GRANT_OUTAGE_STATE_KEY) === true) {
        respondWithError(ctx, {
          status: 503,
          title: 'Service Unavailable',
          detail: 'Authorization grants could not be resolved.',
        });
        return;
      }
      respondWithAuthorizationFailure(
        ctx,
        user === null ? 'authentication-required' : 'insufficient-privileges',
      );
      return;
    }
    markAccessDecided(ctx);
    await next();
  };

  brandPolicyGuard(guard, { policy: name, abilities: [ability], anonymous });
  return withSecurityMetadata(guard, { authenticated: !anonymous, forbids: true });
}

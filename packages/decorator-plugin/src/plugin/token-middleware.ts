/**
 * Capability-token middleware slots (D14): the bridge between a pipeline
 * decorator's token entry and the service the application registered under it.
 *
 * A token is resolved ONCE PER APPLICATION, at `onInit` — after every plugin
 * has registered — never at class-definition time and never per request. Each
 * token entry in a route's middleware array becomes a slot whose wrapper calls
 * the resolved function; the resolution fills the slot before the application
 * serves, so no request ever sees an unresolved one. A token nobody
 * registered, or one whose value is not a function, refuses the start with a
 * `TypeError` naming the token, the class and the method.
 *
 * Not exported from the package barrel — these are implementation details.
 *
 * @module
 */
import type { CapabilityToken, IPluginContext, MiddlewareFunction } from '@setu-ts/common';

import { providerFor } from './provider-lookup.ts';
import type { MiddlewareEntry } from '../internal.ts';

/**
 * One capability-token middleware entry awaiting its per-application
 * resolution. `resolved` is filled once, at `onInit`, before the application
 * serves.
 */
export interface TokenMiddlewareSlot {
  /** The capability token the entry names. */
  readonly token: CapabilityToken;
  /** The route label every refusal names: `Route METHOD /path (Class.handler)`. */
  readonly label: string;
  /** The function registered under the token, filled at `onInit`. */
  resolved?: MiddlewareFunction;
}

/** Reports whether a value can stand in for a {@linkcode MiddlewareFunction}. */
function isMiddlewareFunction(value: unknown): value is MiddlewareFunction {
  return typeof value === 'function';
}

/** Names a registered value's kind for a refusal message. */
function describeValueKind(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  const kind = typeof value;
  if (kind === 'object') return 'an object';
  if (kind === 'undefined') return 'undefined';
  return `a ${kind}`;
}

/**
 * Converts one normalized pipeline entry into the function a route's
 * middleware array holds. A function entry passes through unchanged; a token
 * entry becomes a wrapper that calls the function resolved for its slot at
 * `onInit`, and files the slot for that resolution.
 *
 * @param entry - The normalized metadata entry: a function or a token string
 * @param slots - This application's slot list, appended when `entry` is a token
 * @param label - The route label a refusal would name
 * @returns The middleware function the route's chain holds
 */
export function createMiddlewareSlot(
  entry: MiddlewareEntry,
  slots: TokenMiddlewareSlot[],
  label: string,
): MiddlewareFunction {
  if (typeof entry !== 'string') {
    return entry;
  }
  const slot: TokenMiddlewareSlot = { token: entry, label };
  slots.push(slot);
  return (ctx, next) => {
    const resolved = slot.resolved;
    if (resolved === undefined) {
      // Unreachable in a served request: `onInit` resolves every slot before
      // the application listens. The refusal keeps a mis-wired build from
      // calling `undefined` as middleware.
      throw new Error(
        `${label} uses capability token '${slot.token}' as middleware, but the token was ` +
          'never resolved at startup.',
      );
    }
    return resolved(ctx, next);
  };
}

/**
 * Resolves one token to the function registered under it, refusing anything
 * else with a `TypeError` naming the token, the class and the method.
 *
 * @param ctx - The plugin context
 * @param token - The capability token the entry names
 * @param label - The route label the refusal names
 * @returns The registered middleware function
 * @throws {TypeError} When no provider is registered, the provider needs a
 * request scope, it cannot be resolved, or its value is not a function
 */
function resolveMiddlewareToken(
  ctx: IPluginContext,
  token: CapabilityToken,
  label: string,
): MiddlewareFunction {
  const found = providerFor(ctx, token);
  if (found.state === 'absent') {
    throw new TypeError(
      `${label} is declared with the capability token '${token}' as middleware, but no ` +
        `provider for '${token}' is registered. A token used as middleware must resolve to ` +
        `a MiddlewareFunction; register one under '${token}' before the application starts.`,
    );
  }
  if (found.state === 'scoped') {
    throw new TypeError(
      `${label} is declared with the capability token '${token}' as middleware, but ` +
        `'${token}' requires a request scope. Pipeline middleware is resolved once per ` +
        'application, so the token needs a singleton or registry provider.',
      { cause: found.cause },
    );
  }
  if (found.state === 'unresolved') {
    throw new TypeError(
      `${label} is declared with the capability token '${token}' as middleware, but the ` +
        `provider for '${token}' could not be resolved.`,
      { cause: found.cause },
    );
  }
  const provider = found.provider;
  if (!isMiddlewareFunction(provider)) {
    throw new TypeError(
      `${label} is declared with the capability token '${token}' as middleware, but the ` +
        `value registered for it is ${describeValueKind(provider)}, not a function. A token ` +
        'used as middleware must resolve to a MiddlewareFunction.',
    );
  }
  return provider;
}

/**
 * Fills every slot with the function registered under its token, resolving
 * each DISTINCT token once per application. Run from `onInit`, after every
 * plugin has registered and before the application serves.
 *
 * @param ctx - The plugin context
 * @param slots - Every token slot this application's routes declared
 * @throws {TypeError} When a token is unregistered, scope-bound,
 * unresolvable, or not a function — naming the token, the class and the method
 */
export function resolveMiddlewareSlots(
  ctx: IPluginContext,
  slots: readonly TokenMiddlewareSlot[],
): void {
  const resolvedByToken = new Map<CapabilityToken, MiddlewareFunction>();
  for (const slot of slots) {
    let resolved = resolvedByToken.get(slot.token);
    if (resolved === undefined) {
      resolved = resolveMiddlewareToken(ctx, slot.token, slot.label);
      resolvedByToken.set(slot.token, resolved);
    }
    slot.resolved = resolved;
  }
}

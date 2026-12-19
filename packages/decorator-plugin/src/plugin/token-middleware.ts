/**
 * Capability-token middleware slots (D14): the bridge between a pipeline
 * decorator's token entry and the service the application registered under it.
 *
 * A token is resolved ONCE PER APPLICATION, at `onInit` — after every plugin
 * has registered — never at class-definition time and never per request. Each
 * token entry in a route's middleware array becomes a slot whose wrapper calls
 * the resolved function; the resolution fills the slot before the application
 * serves, so no request ever sees an unresolved one, and it copies the
 * resolved function's own symbol-keyed brands onto the wrapper so the readers
 * that run at `onBootstrap` see them. A token nobody registered, one whose
 * provider is scope-bound or cannot be resolved, or one whose value is not a
 * middleware function — a class included — refuses the start with a
 * `TypeError` naming the token, the class and the method.
 *
 * Not exported from the package barrel — these are implementation details.
 *
 * @module
 */
import type { CapabilityToken, IPluginContext, MiddlewareFunction } from '@setu-ts/common';

import type { MiddlewareEntry } from '../internal.ts';
import type { ProviderLookup } from './provider-lookup.ts';
import { providerFor } from './provider-lookup.ts';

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
  /**
   * The wrapper the route's middleware array holds, set when
   * {@linkcode createMiddlewareSlot} files the slot. Resolution copies the
   * resolved function's own symbol-keyed brands onto it, so the readers that
   * run at `onBootstrap` see what the registered function carries. Absent on
   * a slot filled by hand (the seam tests do that) — resolution then only
   * records `resolved`.
   */
  wrapper?: MiddlewareFunction;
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
 * Reports whether a registered value is a class constructor, structurally: its
 * own `prototype` is non-writable AND its source text starts with `class`. A
 * plain function's and an async generator's `prototype` is writable; an
 * `async function`'s, an arrow's and a method's are absent; `Object.freeze`
 * makes a plain function's non-writable, and the source-text half is what
 * keeps a frozen function out of the refusal. The check catches an
 * `IMiddleware` class AND a plain one. A bound class (no own `prototype`), a
 * Proxy-wrapped class and built-ins such as `Map` (their source prints as
 * native code) slip through — a constructor that slips through fails per
 * request rather than at the start, because it cannot be called without `new`.
 */
function isClassConstructor(value: MiddlewareFunction): boolean {
  if (Object.getOwnPropertyDescriptor(value, 'prototype')?.writable !== false) return false;
  return Function.prototype.toString.call(value).startsWith('class');
}

/**
 * Copies the resolved function's own symbol-keyed properties — the route
 * brands (`SECURITY_METADATA` and friends) that every reader scans for at
 * `onBootstrap` — onto the slot's wrapper, so a token entry carries what the
 * registered function carries. String-keyed properties are NOT copied: the
 * wrapper's behaviour is the slot's, not the source's. A source that lists a
 * symbol but refuses to describe it (a lying proxy) is skipped rather than
 * defined as `undefined`.
 */
function copyRouteBrands(source: MiddlewareFunction, target: MiddlewareFunction | undefined): void {
  if (target === undefined) return;
  for (const symbol of Object.getOwnPropertySymbols(source)) {
    const descriptor = Object.getOwnPropertyDescriptor(source, symbol);
    if (descriptor !== undefined) {
      Object.defineProperty(target, symbol, descriptor);
    }
  }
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
  const wrapper: MiddlewareFunction = (ctx, next) => {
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
  slot.wrapper = wrapper;
  slots.push(slot);
  return wrapper;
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
 * request scope, it cannot be resolved, its value is not a function, or its
 * value is a class constructor
 */
function resolveMiddlewareToken(
  ctx: IPluginContext,
  token: CapabilityToken,
  label: string,
  found: ProviderLookup = providerFor(ctx, token),
): MiddlewareFunction {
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
  if (isClassConstructor(provider)) {
    throw new TypeError(
      `${label} is declared with the capability token '${token}' as middleware, but the ` +
        `value registered for it is a class. A class cannot stand in for pipeline ` +
        `middleware: register a middleware function under '${token}' before the ` +
        'application starts.',
    );
  }
  return provider;
}

/**
 * Fills every slot with the function registered under its token, resolving
 * each DISTINCT token once per application, and copies the resolved
 * function's own symbol-keyed brands onto each slot's wrapper so the readers
 * that run at `onBootstrap` see them. Run from `onInit`, after every plugin
 * has registered and before the application serves.
 *
 * @param ctx - The plugin context
 * @param slots - Every token slot this application's routes declared
 * @param deferred - When supplied together with a container, a slot whose
 *   container provider is UNRESOLVED — its graph does not compile yet — is
 *   pushed here as a retry closure instead of refusing; the caller runs the
 *   retries after the container closes. Every other refusal is immediate.
 * @throws {TypeError} When a token is unregistered, scope-bound,
 * unresolvable, not a function, or a class — naming the token, the class and
 * the method
 */
export function resolveMiddlewareSlots(
  ctx: IPluginContext,
  slots: readonly TokenMiddlewareSlot[],
  deferred?: Array<() => void>,
): void {
  const resolvedByToken = new Map<CapabilityToken, MiddlewareFunction>();
  for (const slot of slots) {
    let resolved = resolvedByToken.get(slot.token);
    if (resolved === undefined) {
      // One lookup decides: an UNRESOLVED container provider — its graph does
      // not compile yet, because a later onInit hook still wires it — retries
      // after the container closes when a deferral exists, exactly like the
      // decorated-capability checks defer. Every other state resolves or
      // refuses here, and an unresolved token with no container to close
      // refuses now too.
      const found = providerFor(ctx, slot.token);
      if (found.state === 'unresolved' && deferred !== undefined && ctx.container !== undefined) {
        deferred.push(() => resolveMiddlewareSlots(ctx, [slot], undefined));
        continue;
      }
      resolved = resolveMiddlewareToken(ctx, slot.token, slot.label, found);
      resolvedByToken.set(slot.token, resolved);
    }
    slot.resolved = resolved;
    copyRouteBrands(resolved, slot.wrapper);
  }
}

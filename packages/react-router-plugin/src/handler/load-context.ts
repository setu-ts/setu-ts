/**
 * Default loadContext bridge — exposes kernel DI and the authenticated user.
 *
 * @module
 * @since 0.1.0
 */

import { CSP_NONCE_STATE_KEY, cspNonceOf, resolveRequestService } from '@setu-ts/common';
import type { CspNonceSlot } from '@setu-ts/common';
import type { IRequestContext, RouterContextKey, RouterLoadContext } from '../interfaces/index.ts';
import { cspNonceContext, servicesContext, userContext } from './context-keys.ts';
import { serviceResolverContext } from './get-service.ts';
import type {
  CapabilityToken,
  CapabilityServices,
  StandardCapabilityToken,
  KeysServing,
  UnboundCapability,
  UnboundToken,
  ServiceToken,
  RequestServiceToken,
} from '@setu-ts/common';

/**
 * Populates the per-request React Router context with the plugin's defaults.
 *
 * Sets {@linkcode servicesContext} to the kernel service registry,
 * {@linkcode serviceResolverContext} to a resolver closure over this request
 * (the closure, never `ctx`, is what a page can reach), and
 * {@linkcode userContext} to the authenticated principal when one is attached.
 * An anonymous request leaves `userContext` unset, which resolves to the key's
 * `null` default rather than throwing.
 *
 * @param ctx - The kernel request context
 * @param context - The React Router context provider to populate
 * @since 0.2.0
 */
export function applyDefaultLoadContext(ctx: IRequestContext, context: RouterLoadContext): void {
  context.set(servicesContext, ctx.services);
  function resolver<K extends keyof CapabilityServices>(
    token: StandardCapabilityToken<K>,
  ): CapabilityServices[K];
  function resolver<T extends object>(token: StandardCapabilityToken<KeysServing<T>>): T;
  function resolver<T extends object>(token: StandardCapabilityToken<UnboundCapability>): T;
  function resolver<T extends object>(token: ServiceToken<T> | RequestServiceToken<T>): T;
  function resolver<T extends object>(token: UnboundToken): T;
  function resolver(token: CapabilityToken): object {
    return resolveRequestService<object>(ctx, token);
  }
  context.set(serviceResolverContext, resolver);

  if (ctx.request.user != null) {
    context.set(userContext, ctx.request.user);
  }

  // The nonce is stored here without being read: only a `get` of
  // `cspNonceContext` (the server entry rendering a page, or a route that
  // embeds it) goes through `cspNonceOf`, which marks the response
  // `private, no-store`. A resource route or `.data` request that never asks
  // for it keeps its own `Cache-Control`. A first read after React Router
  // has handed back its response (a deferred loader, a lazily read body
  // stream) comes too late to mark it, so it gets `null` instead.
  const slot = ctx.state.get(CSP_NONCE_STATE_KEY) as CspNonceSlot | undefined;
  if (slot !== undefined) {
    context.set(cspNonceContext, slot.value);
    const get = context.get.bind(context);
    context.get = <T>(key: RouterContextKey<T>): T => {
      if (key === (cspNonceContext as RouterContextKey<unknown>)) {
        // A response that already read the nonce is marked; only a first read
        // after the headers are fixed is refused the nonce.
        if (sealed.has(ctx) && !slot.read) return null as T;
        cspNonceOf(ctx);
      }
      return get(key);
    };
  }
}

/** Requests whose response React Router has already handed back. */
const sealed = new WeakSet<IRequestContext>();

/**
 * Ends the window in which `cspNonceContext` gives out the nonce: called once
 * React Router has returned its response, whose headers are then fixed, so a
 * later read could no longer mark it `private, no-store`.
 *
 * @param ctx - The kernel request context
 * @internal Not exported from the package barrel.
 */
export function sealCspNonce(ctx: IRequestContext): void {
  sealed.add(ctx);
}

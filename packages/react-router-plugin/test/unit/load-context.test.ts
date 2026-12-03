/**
 * Tests for the default loadContext bridge.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { CspNonceSlot, IPrincipal, IServiceRegistry } from '@setu-ts/common';
import { CSP_NONCE_STATE_KEY, PER_VISITOR_RESPONSE_STATE_KEY } from '@setu-ts/common';
import type { IRequestContext } from '../../src/interfaces/index.ts';
import { applyDefaultLoadContext, sealCspNonce } from '../../src/handler/load-context.ts';
import { cspNonceContext, servicesContext, userContext } from '../../src/handler/context-keys.ts';
import { FakeRouterContextProvider } from '../fixtures/fake-handler.ts';

describe('load-context', () => {
  const registry = { get: () => undefined } as unknown as IServiceRegistry;

  // Build minimal IRequestContext using a partial mock (we only read
  // ctx.services and ctx.request.user).
  function buildCtx(principal?: IPrincipal): IRequestContext {
    return {
      id: 'req-1',
      request: {
        method: 'GET' as const,
        url: 'http://localhost/',
        path: '/',
        headers: new Headers(),
        user: principal,
        json: () => ({}),
        text: () => '',
        bytes: () => new Uint8Array(),
      },
      response: { header: () => undefined } as never,
      services: registry,
      params: {},
      query: {},
      state: new Map(),
      startTime: 0,
      signal: new AbortController().signal,
    } as never;
  }

  it('sets servicesContext and userContext when a principal is present', () => {
    const fakeUser = { id: '1', name: 'test-user' } as IPrincipal;
    const context = new FakeRouterContextProvider();

    applyDefaultLoadContext(buildCtx(fakeUser), context);

    expect(context.get(servicesContext)).toBe(registry);
    expect(context.get(userContext)).toBe(fakeUser);
  });

  it('leaves userContext at its null default on an anonymous request', () => {
    const context = new FakeRouterContextProvider();

    applyDefaultLoadContext(buildCtx(undefined), context);

    expect(context.get(servicesContext)).toBe(registry);
    // Resolves to the key's defaultValue rather than throwing.
    expect(context.get(userContext)).toBe(null);
  });

  it('context keys carry a null default so get() never throws for them', () => {
    // React Router's get() throws for an unset key with no defaultValue; both
    // exported keys must therefore declare one.
    expect(servicesContext.defaultValue).toBe(null);
    expect(userContext.defaultValue).toBe(null);
  });

  it('sets cspNonceContext from the published nonce and marks the response per-visitor when it is read', () => {
    const ctx = buildCtx(undefined);
    const slot: CspNonceSlot = { value: 'n0nce', read: false };
    ctx.state.set(CSP_NONCE_STATE_KEY, slot);
    const context = new FakeRouterContextProvider();

    applyDefaultLoadContext(ctx, context);
    // Nothing is marked until the nonce is asked for: a resource route that
    // never reads it keeps its own Cache-Control.
    expect(slot.read).toBe(false);
    expect(context.get(servicesContext)).toBe(registry);
    expect(slot.read).toBe(false);
    expect(ctx.state.has(PER_VISITOR_RESPONSE_STATE_KEY)).toBe(false);

    expect(context.get(cspNonceContext)).toBe('n0nce');
    expect(slot.read).toBe(true);
    expect(ctx.state.get(PER_VISITOR_RESPONSE_STATE_KEY)).toBe(true);
  });

  it('gives out null for a nonce read after React Router returned its response', () => {
    const ctx = buildCtx(undefined);
    const slot: CspNonceSlot = { value: 'n0nce', read: false };
    ctx.state.set(CSP_NONCE_STATE_KEY, slot);
    const context = new FakeRouterContextProvider();
    applyDefaultLoadContext(ctx, context);
    sealCspNonce(ctx);
    // A deferred loader or a lazily read body stream: too late to mark, so no nonce.
    expect(context.get(cspNonceContext)).toBeNull();
    expect(slot.read).toBe(false);
    expect(ctx.state.has(PER_VISITOR_RESPONSE_STATE_KEY)).toBe(false);
    expect(context.get(servicesContext)).toBe(registry);
  });

  it('keeps giving out the nonce after the response when it was read before', () => {
    const ctx = buildCtx(undefined);
    const slot: CspNonceSlot = { value: 'n0nce', read: false };
    ctx.state.set(CSP_NONCE_STATE_KEY, slot);
    const context = new FakeRouterContextProvider();
    applyDefaultLoadContext(ctx, context);
    expect(context.get(cspNonceContext)).toBe('n0nce');
    sealCspNonce(ctx);
    // The server entry read it while rendering, so the response is already private.
    expect(context.get(cspNonceContext)).toBe('n0nce');
  });

  it('leaves cspNonceContext at null and marks nothing without a nonce', () => {
    const ctx = buildCtx(undefined);
    const context = new FakeRouterContextProvider();

    applyDefaultLoadContext(ctx, context);

    expect(context.get(cspNonceContext)).toBe(null);
    expect(ctx.state.has(PER_VISITOR_RESPONSE_STATE_KEY)).toBe(false);
    expect(cspNonceContext.defaultValue).toBe(null);
  });
});

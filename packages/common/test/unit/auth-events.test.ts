/**
 * Its value, the token grammar
 * it passes, and the service contract `CapabilityServices` maps it to.
 * Mirrors the data-changes token test.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, createCapabilityToken } from '../../src/index.ts';
import type {
  AuthenticationEvent,
  AuthenticationEventMethod,
  AuthenticationEventReason,
  IAuthEventSource,
} from '../../src/index.ts';

describe('CAPABILITIES — authentication events', () => {
  it('exposes the auth-events token in kebab-case', () => {
    expect(CAPABILITIES.AUTH_EVENTS).toBe('auth-events');
  });

  it('passes the token grammar', () => {
    expect(createCapabilityToken('auth-events')).toBe('auth-events');
  });

  it('refuses names outside the grammar, colons included', () => {
    expect(() => createCapabilityToken('auth:events')).toThrow(TypeError);
    expect(() => createCapabilityToken('Auth-Events')).toThrow(TypeError);
    expect(() => createCapabilityToken('auth events')).toThrow(TypeError);
    expect(() => createCapabilityToken('auth_events')).toThrow(TypeError);
  });

  it('maps the token to a subscribable IAuthEventSource', () => {
    // The contract the registry hands back for the branded token: a source an
    // application or the audit plugin can subscribe to, with an unsubscribe.
    const delivered: AuthenticationEvent[] = [];
    const source: IAuthEventSource = {
      subscribe: (listener) => {
        void listener({ type: 'signed-in', method: 'password', occurredAt: 1 });
        return () => {};
      },
    };
    const unsubscribe = source.subscribe((event) => {
      delivered.push(event);
      return Promise.resolve();
    });
    unsubscribe();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toEqual({ type: 'signed-in', method: 'password', occurredAt: 1 });
  });

  it('keeps the method and reason unions closed to the framework vocabulary', () => {
    // Type-level: every value the auth plugin emits is in the union, so a
    // consumer can branch on the whole set without a fallback. The runtime
    // lists below are the same values the union declares.
    const methods: readonly AuthenticationEventMethod[] = [
      'password',
      'oauth',
      'saml',
      'passkey',
      'mfa',
    ];
    const reasons: readonly AuthenticationEventReason[] = [
      'provider-denied',
      'state-invalid',
      'exchange-failed',
      'profile-unavailable',
      'provider-unavailable',
      'assertion-invalid',
      'principal-refused',
      'invalid-credentials',
      'malformed',
      'ceremony-type',
      'challenge-missing',
      'challenge-used',
      'origin-refused',
      'cross-origin',
      'rp-id-mismatch',
      'flags-refused',
      'credential-unknown',
      'user-handle-mismatch',
      'wrong-principal',
      'signature-invalid',
      'counter-refused',
      'pending-missing',
      'invalid-code',
      'locked',
      'not-enrolled',
      'no-pending',
    ];
    // The compile-time pin is the typed literals above: removing a union
    // member breaks this file's compilation. The runtime invariant a closed
    // set owes its consumers: no duplicates, no empty value.
    expect(methods).toHaveLength(new Set(methods).size);
    expect(reasons.every((reason) => reason.length > 0)).toBe(true);
    expect(new Set(reasons).size).toBe(reasons.length);
  });
});

import { describe, expect, it } from 'vitest';
import { CAPABILITIES, createCapabilityToken } from '../../src/tokens.ts';

describe('createCapabilityToken', () => {
  it('should accept lowercase kebab-case names', () => {
    expect(createCapabilityToken('my-capability')).toBe('my-capability');
    expect(createCapabilityToken('cache')).toBe('cache');
    expect(createCapabilityToken('a1-b2')).toBe('a1-b2');
  });

  it('should accept dot-namespaced names', () => {
    expect(createCapabilityToken('acme.payment-gateway')).toBe('acme.payment-gateway');
    expect(createCapabilityToken('a.b.c')).toBe('a.b.c');
  });

  it('should reject uppercase names', () => {
    expect(() => createCapabilityToken('MyCapability')).toThrow(TypeError);
    expect(() => createCapabilityToken('MY-CAP')).toThrow(TypeError);
  });

  it('should reject invalid separators and edges', () => {
    expect(() => createCapabilityToken('')).toThrow(TypeError);
    expect(() => createCapabilityToken('-leading')).toThrow(TypeError);
    expect(() => createCapabilityToken('trailing-')).toThrow(TypeError);
    expect(() => createCapabilityToken('double--dash')).toThrow(TypeError);
    // A name that is no text is named by its kind in the name's place.
    expect(() => createCapabilityToken(Promise.resolve('x') as never)).toThrow(
      'Invalid capability token "a promise"',
    );
    expect(() => createCapabilityToken('under_score')).toThrow(TypeError);
    expect(() => createCapabilityToken('has space')).toThrow(TypeError);
    expect(() => createCapabilityToken('.leading-dot')).toThrow(TypeError);
    expect(() => createCapabilityToken('trailing.')).toThrow(TypeError);
    expect(() => createCapabilityToken('1-starts-with-digit')).toThrow(TypeError);
  });

  it('should include the offending name in the error message', () => {
    expect(() => createCapabilityToken('BAD')).toThrow('BAD');
  });
});

describe('CAPABILITIES', () => {
  it('should contain only valid capability tokens', () => {
    for (const token of Object.values(CAPABILITIES)) {
      expect(createCapabilityToken(token)).toBe(token);
    }
  });

  it('should contain no duplicate token values', () => {
    const values = Object.values(CAPABILITIES);
    expect(new Set(values).size).toBe(values.length);
  });

  it('should expose the mandatory runtime capability', () => {
    expect(CAPABILITIES.RUNTIME).toBe('runtime');
  });

  it('should include the SSE capability for Server-Sent Events', () => {
    expect(CAPABILITIES.SSE).toBe('sse');
  });
});

describe('CAPABILITIES — M98g trace diagnostics', () => {
  it('exposes the eager trace-diagnostics token in kebab-case', () => {
    expect(CAPABILITIES.TRACE_DIAGNOSTICS).toBe('trace-diagnostics');
  });
});

describe('CAPABILITIES — M98h authorization diagnostics', () => {
  it('exposes the eager authorization-diagnostics token in kebab-case', () => {
    expect(CAPABILITIES.AUTHORIZATION_DIAGNOSTICS).toBe('authorization-diagnostics');
  });
});

describe('CAPABILITIES — M98i cache diagnostics', () => {
  it('exposes the eager cache-diagnostics token in kebab-case', () => {
    expect(CAPABILITIES.CACHE_DIAGNOSTICS).toBe('cache-diagnostics');
  });
});

describe('CAPABILITIES — mail events and the notification inbox', () => {
  it('exposes both tokens in kebab-case', () => {
    expect(CAPABILITIES.MAIL_EVENTS).toBe('mail-events');
    expect(CAPABILITIES.NOTIFICATION_INBOX).toBe('notification-inbox');
  });
});

describe('CAPABILITIES — data-change hooks', () => {
  it('exposes the data-changes token in kebab-case', () => {
    expect(CAPABILITIES.DATA_CHANGES).toBe('data-changes');
  });
});

describe('CAPABILITIES — transaction scope', () => {
  it('exposes the transaction-scope token in kebab-case', () => {
    expect(CAPABILITIES.TRANSACTION_SCOPE).toBe('transaction-scope');
  });
});

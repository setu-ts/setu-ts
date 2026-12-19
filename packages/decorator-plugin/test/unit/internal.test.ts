import { describe, expect, it } from 'vitest';
import type { Constructor, MiddlewareFunction } from '@setu-ts/common';
import { createCapabilityToken } from '@setu-ts/common';

import { className, isHandlerResult, joinPaths, normalizeMiddleware } from '../../src/internal.ts';

describe('internal helpers', () => {
  describe('normalizeMiddleware', () => {
    it('passes through a bare function', () => {
      const fn = () => {};
      expect(normalizeMiddleware(fn)).toBe(fn);
    });

    it('wraps an IMiddleware class', () => {
      let called = false;
      class Guard {
        handle(): void {
          called = true;
        }
      }
      const wrapped = normalizeMiddleware(Guard);
      expect(typeof wrapped).toBe('function');
      // Invoking it constructs a fresh instance and calls handle.
      const fn = wrapped as MiddlewareFunction;
      fn({} as never, () => Promise.resolve());
      expect(called).toBe(true);
    });

    it('throws TypeError for a non-function', () => {
      expect(() => normalizeMiddleware(42 as never)).toThrow(TypeError);
    });

    it('passes a capability token through unchanged', () => {
      // A token is a plain string at run time; the plugin resolves it once per
      // application at onInit, so normalization must not touch it.
      const token = createCapabilityToken('acme.quota');
      expect(normalizeMiddleware(token)).toBe(token);
    });

    it('throws TypeError for a plain object', () => {
      expect(() => normalizeMiddleware({} as never)).toThrow(TypeError);
      expect(() => normalizeMiddleware(null as never)).toThrow(TypeError);
    });
  });

  describe('joinPaths', () => {
    it('joins segments with single slashes', () => {
      expect(joinPaths('v1', '/users', '/:id')).toBe('/v1/users/:id');
    });

    it('drops empty segments', () => {
      expect(joinPaths('', '/users', '')).toBe('/users');
    });

    it('returns / for all-empty input', () => {
      expect(joinPaths('', '')).toBe('/');
    });

    it('trims whitespace and duplicate slashes', () => {
      expect(joinPaths(' /a//b ', 'c/')).toBe('/a/b/c');
    });
  });

  describe('isHandlerResult', () => {
    it('returns true for a branded result', () => {
      expect(isHandlerResult({ __handlerResult: true })).toBe(true);
    });

    it('returns false for a plain object', () => {
      expect(isHandlerResult({ ok: true })).toBe(false);
    });

    it('returns false for null', () => {
      expect(isHandlerResult(null)).toBe(false);
    });
  });

  describe('className', () => {
    it('returns the name of a named class', () => {
      class MyService {}
      expect(className(MyService)).toBe('MyService');
    });

    it('returns "anonymous" when name is undefined', () => {
      // Simulate a constructor with no `name` (e.g. a minified class) by
      // passing a plain object cast as a Constructor.
      const anon = { name: undefined } as unknown as Constructor;
      expect(className(anon)).toBe('anonymous');
    });
  });
});

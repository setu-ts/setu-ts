/**
 * Unit tests for the record a query schema validates: the null-prototype
 * copy built when the schema has list fields, the safe carrying of a
 * `__proto__` key as data, the `queries` reader called with the context as
 * its receiver, and the targets that stay `ctx.query` itself.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { validatedStateKey } from '@setu-ts/common';

import { createValidationMiddleware } from '../../src/middleware/validation-middleware.ts';
import { defaultFormatter } from '../../src/formatters/default-formatter.ts';
import { ValidationService } from '../../src/services/validation-service.ts';
import { createFakeContext } from '../fixtures/fake-runtime.ts';

const SERVICE = new ValidationService(defaultFormatter);

/** A passthrough schema, so an assertion reads the record the schema was given. */
const passthrough = {
  safeParse(data: unknown) {
    return { success: true as const, data };
  },
};

/**
 * The passthrough schema with the `_zod` shape of a one-list-field object, so
 * the middleware builds the copied target and still hands the raw record to
 * `safeParse`.
 */
const shapedPassthrough = {
  ...passthrough,
  _zod: { def: { type: 'object', shape: { tag: z.array(z.string()) } } },
};

describe('the query target with list fields', () => {
  it('copies the query onto a null prototype, carrying a __proto__ key as data', async () => {
    const query: Record<string, string> = Object.create(null);
    Object.defineProperty(query, '__proto__', {
      value: 'polluted',
      enumerable: true,
      writable: true,
      configurable: true,
    });
    query.tag = 'a';
    const { ctx } = createFakeContext({ query });
    const middleware = createValidationMiddleware(
      shapedPassthrough,
      'query',
      SERVICE,
      defaultFormatter,
    );
    await middleware(ctx, () => Promise.resolve());
    const validated = ctx.state.get(validatedStateKey('query')) as Record<string, unknown>;
    expect(validated['tag']).toEqual(['a']);
    expect(Object.hasOwn(validated, '__proto__')).toBe(true);
    expect(validated['__proto__']).toBe('polluted');
    expect(Object.getPrototypeOf(validated)).toBe(null);
  });

  it('keeps ctx.query itself when the schema has no list fields', async () => {
    const { ctx } = createFakeContext({ query: { page: '1' } });
    const middleware = createValidationMiddleware(passthrough, 'query', SERVICE, defaultFormatter);
    await middleware(ctx, () => Promise.resolve());
    expect(ctx.state.get(validatedStateKey('query'))).toBe(ctx.query);
  });

  it('falls back to the single query value without a queries reader', async () => {
    const { ctx } = createFakeContext({ query: { tag: 'a' } });
    const middleware = createValidationMiddleware(
      z.object({ tag: z.array(z.string()) }),
      'query',
      SERVICE,
      defaultFormatter,
    );
    await middleware(ctx, () => Promise.resolve());
    expect(ctx.state.get(validatedStateKey('query'))).toEqual({ tag: ['a'] });
  });

  it('calls a context queries reader with the context as its receiver', async () => {
    const { ctx } = createFakeContext({ query: { tag: 'a' } });
    const receivers: unknown[] = [];
    // A method that only works on the context it belongs to, the way the
    // kernel's `queries` reads the request's own parsed search params: a
    // detached call would answer nothing.
    const withQueries = Object.assign(ctx, {
      queries(this: unknown, name: string): readonly string[] {
        receivers.push(this);
        return name === 'tag' ? ['a', 'b'] : [];
      },
    });
    const middleware = createValidationMiddleware(
      z.object({ tag: z.array(z.string()) }),
      'query',
      SERVICE,
      defaultFormatter,
    );
    await middleware(withQueries, () => Promise.resolve());
    expect(ctx.state.get(validatedStateKey('query'))).toEqual({ tag: ['a', 'b'] });
    expect(receivers).toEqual([withQueries]);
  });
});

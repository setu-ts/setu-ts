/**
 * Tests for mask-errors.ts
 */

import { describe, expect, it } from 'vitest';
import { callbackAnswers } from '@setu-ts/common/checks';
import { GraphQLError } from 'graphql';
import { withHttpStatusHint } from '@setu-ts/common';
import { toInternalError } from '../../src/execution/executor.ts';
import {
  CALLER_ERROR_CODES,
  DEFAULT_CALLER_ERROR_CODE,
  callerErrorOf,
  isExposable,
  statusHintOf,
  maskErrors,
  formatMaskedErrors,
} from '../../src/security/mask-errors.ts';

describe('mask-errors', () => {
  describe('isExposable', () => {
    it('returns true for error without originalError', () => {
      // graphql's own request errors are GraphQLErrors.
      const error = new GraphQLError('Parse error');
      expect(isExposable(error)).toBe(true);
    });

    it('returns true for error with code in extensions', () => {
      const error = new Error('Coded error') as Error & { extensions?: { code: string } };
      error.extensions = { code: 'BAD_USER_INPUT' };
      expect(isExposable(error)).toBe(true);
    });

    it('returns false for error with originalError and no code', () => {
      const error = new Error('Internal error') as Error & {
        originalError?: Error;
        extensions?: { code: string };
      };
      error.originalError = new Error('Cause');
      error.extensions = {} as { code: string };
      expect(isExposable(error)).toBe(false);
    });

    it('reads no hint, and does not throw, from a value whose originalError cannot be read', () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      expect(statusHintOf(proxy)).toBeUndefined();
      const getterThrows = Object.defineProperty({}, 'originalError', {
        get: () => {
          throw new Error('getter');
        },
      });
      expect(statusHintOf(getterThrows)).toBeUndefined();
    });

    it('reads an unreadable extensions.code on a caller error as absent', () => {
      const error = hinted(401, 'Sign in first');
      Object.defineProperty(error, 'extensions', {
        get: () => {
          throw new Error('getter');
        },
      });
      // The snapshot is required and reused: `undefined` means no hint, and the
      // formatter does not read the error again.
      expect(callerErrorOf(error, undefined)).toBeUndefined();
      expect(callerErrorOf(error, statusHintOf(error))).toEqual({
        message: 'Sign in first',
        extensions: { code: 'UNAUTHENTICATED' },
      });
    });

    it.each(['originalError', 'message', 'extensions'])(
      'answers an error whose %s getter throws as the internal error, without throwing',
      (property) => {
        const error = Object.defineProperty({ message: 'internal detail' }, property, {
          get: () => {
            throw new Error('getter');
          },
        });
        const masked = maskErrors({ errors: [error] }, { maskInternalErrors: true });
        expect(masked.errors).toEqual([
          { message: 'Internal server error', extensions: { code: 'INTERNAL_SERVER_ERROR' } },
        ]);
      },
    );

    it("logs a fixed marker when a wrapper's originalError cannot be read", () => {
      const wrapper = {
        message: 'internal',
        get originalError(): unknown {
          throw new Error('getter');
        },
      };
      const logged: unknown[] = [];
      maskErrors(
        { errors: [wrapper] },
        {
          maskInternalErrors: true,
          logger: { error: (_msg: string, err?: unknown) => logged.push(err) },
        },
      );
      expect(logged).toHaveLength(1);
      expect((logged[0] as Error).message).toBe('Unreadable thrown value');
      expect(logged[0]).not.toBe(wrapper);
    });

    it('masks and logs a fixed marker for a revoked Proxy, even with a logger that throws', () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      const logged: unknown[] = [];
      const masked = maskErrors(
        { errors: [proxy] },
        {
          maskInternalErrors: true,
          logger: { error: (_msg: string, err?: unknown) => logged.push(err) },
        },
      );
      expect(masked.errors).toEqual([
        { message: 'Internal server error', extensions: { code: 'INTERNAL_SERVER_ERROR' } },
      ]);
      expect(logged).toHaveLength(1);
      expect((logged[0] as Error).message).toBe('Unreadable thrown value');

      const throwingLogger = {
        error: () => {
          throw new Error('logger down');
        },
      };
      expect(
        maskErrors({ errors: [proxy] }, { maskInternalErrors: true, logger: throwingLogger })
          .errors,
      ).toEqual([
        { message: 'Internal server error', extensions: { code: 'INTERNAL_SERVER_ERROR' } },
      ]);
    });

    it('logs a masked error once when a later read throws, even if the logger throws', () => {
      const error = Object.defineProperty(new Error('internal'), 'path', {
        get: () => {
          throw new Error('getter');
        },
      });
      let calls = 0;
      const masked = maskErrors(
        { errors: [error] },
        {
          maskInternalErrors: true,
          logger: {
            error: () => {
              calls += 1;
              throw new Error('logger down');
            },
          },
        },
      );
      expect(calls).toBe(1);
      expect(masked.errors).toEqual([
        { message: 'Internal server error', extensions: { code: 'INTERNAL_SERVER_ERROR' } },
      ]);
    });

    it('logs a class-instance error as an Error, so the logger redacts it', () => {
      const failure = new (class Failure {
        readonly message = 'cannot reach postgres://u:pw@db/app';
      })();
      const logged: unknown[] = [];
      maskErrors(
        { errors: [failure] },
        {
          maskInternalErrors: true,
          logger: { error: (_m: string, e?: unknown) => logged.push(e) },
        },
      );
      expect(logged[0]).toBeInstanceOf(Error);
      expect((logged[0] as Error).message).toBe('cannot reach postgres://u:pw@db/app');
    });

    it('logs the Error a non-Error wrapper carries, never the wrapper', () => {
      // toInternalError's wrapper re-emits its raw message from toJSON, which
      // would undo a logger's redaction; the logger must get the real Error.
      const cause = new Error('cannot reach postgres://u:pw@db/app');
      const logged: unknown[] = [];
      maskErrors(
        { errors: [toInternalError(cause)] },
        {
          maskInternalErrors: true,
          logger: { error: (_msg: string, err?: unknown) => logged.push(err) },
        },
      );
      expect(logged).toEqual([cause]);
      expect(logged[0]).toBe(cause);
    });

    it('does not expose an engine stack overflow graphql returned as a plain error', () => {
      // graphql catches a stack overflow while coercing deeply nested
      // variables and returns it without an originalError.
      expect(isExposable(new Error('Maximum call stack size exceeded'))).toBe(false);
      expect(isExposable(new Error('Maximum call stack size exceeded.'))).toBe(false);
      expect(isExposable(new GraphQLError('Variable "$v" got invalid value'))).toBe(true);
    });

    it.each([
      ['a GraphQLError', () => new GraphQLError('Cannot query field "x"'), true],
      ['a GraphQLError subclass', () => new (class extends GraphQLError {})('Bad input'), true],
      [
        'an application GraphQLError carrying a path (graphql reports it as is)',
        () => new GraphQLError('shown as is', { path: ['field'] }),
        true,
      ],
      [
        "the plugin's own refusal object",
        () => ({ message: 'Document nesting exceeds 200 levels' }),
        true,
      ],
      [
        'an application Error carrying a path',
        () => Object.assign(new Error('cannot reach postgres://u:pw@db/app'), { path: ['field'] }),
        false,
      ],
      [
        'an engine TypeError',
        () => new TypeError("Cannot perform 'getPrototypeOf' on a proxy"),
        false,
      ],
      [
        'a refusal object with a null prototype',
        () =>
          Object.assign(Object.create(null) as object, {
            message: 'Document nesting exceeds 200 levels',
          }),
        true,
      ],
      [
        'a class instance carrying a message',
        () =>
          new (class Failure {
            readonly message = 'cannot reach postgres://u:pw@db/app';
          })(),
        false,
      ],
      [
        'an object whose prototype is not Object.prototype (another realm, say)',
        () => Object.assign(Object.create({ kind: 'foreign' }) as object, { message: 'secret' }),
        false,
      ],
      [
        'an application Error with an explicit code',
        () => Object.assign(new Error('Coded'), { extensions: { code: 'BAD_USER_INPUT' } }),
        true,
      ],
    ] as const)('exposes %s with no originalError: %s', (_what, make, exposable) => {
      expect(isExposable(make())).toBe(exposable);
    });

    it('returns false for null/undefined', () => {
      expect(isExposable(null)).toBe(false);
      expect(isExposable(undefined)).toBe(false);
    });
  });

  describe('maskErrors', () => {
    it('returns result unchanged if no errors', () => {
      const result = { data: { hello: 'world' } };
      const masked = maskErrors(result, { maskInternalErrors: true });
      expect(masked).toEqual(result);
    });

    it('masks internal errors when enabled', () => {
      const internalError = new Error('Internal') as Error & {
        message: string;
        originalError?: Error;
        extensions?: { code: string };
        path?: Array<string | number>;
      };
      internalError.originalError = new Error('Cause');
      internalError.extensions = {} as { code: string };

      const result = {
        data: null,
        errors: [internalError],
      };

      const masked = maskErrors(result, {
        maskInternalErrors: true,
        logger: { error: () => {} },
      });

      expect(masked.errors?.[0].message).toBe('Internal server error');
      expect(masked.errors?.[0].extensions?.code).toBe('INTERNAL_SERVER_ERROR');
    });

    it('exposes exposable errors', () => {
      const exposableError = new GraphQLError('Parse error');
      // No originalError = exposable

      const result = {
        data: null,
        errors: [exposableError],
      };

      const masked = maskErrors(result, { maskInternalErrors: true });

      expect(masked.errors?.[0].message).toBe('Parse error');
    });

    it('applies formatError after masking', async () => {
      const error = new Error('Internal') as Error & {
        message: string;
        originalError?: Error;
        extensions?: { code: string };
      };
      error.originalError = new Error('Cause');
      error.extensions = {} as { code: string };

      const result = {
        data: null,
        errors: [error],
      };

      const traceId = 'trace-123';
      const masked = await formatMaskedErrors(
        maskErrors(result, { maskInternalErrors: true, logger: { error: () => {} } }),
        (e) => ({ ...e, traceId }),
        callbackAnswers('graphql-plugin', 'formatError'),
      );
      expect(masked.errors?.[0].message).toBe('Internal server error');
      expect((masked.errors?.[0] as { traceId?: string }).traceId).toBe(traceId);
    });

    it('applies formatError to exposed errors', async () => {
      const exposableError = new GraphQLError('Parse error');

      const result = {
        data: null,
        errors: [exposableError],
      };

      const masked = await formatMaskedErrors(
        maskErrors(result, { maskInternalErrors: true }),
        (e) => ({ ...e, customField: 'custom' }),
        callbackAnswers('graphql-plugin', 'formatError'),
      );
      expect(masked.errors?.[0].message).toBe('Parse error');
      expect((masked.errors?.[0] as { customField?: string }).customField).toBe('custom');
    });

    it.each([true, false])(
      'answers a fixed error when formatError fails, maskInternalErrors %s',
      async (maskInternalErrors) => {
        const cause = Object.assign(new Error('card 4111'), { path: ['pay'] });
        const logged: unknown[] = [];
        for (const format of [
          () => Promise.reject(new Error('formatter failed')),
          () => 'not an object',
        ]) {
          const formatted = await formatMaskedErrors(
            maskErrors({ data: null, errors: [cause] }, { maskInternalErrors }),
            format,
            callbackAnswers('graphql-plugin', 'formatError'),
            { error: (_message: string, error?: unknown) => void logged.push(error) } as never,
          );
          expect(formatted.errors).toEqual([
            {
              message: 'Internal server error',
              extensions: { code: 'INTERNAL_SERVER_ERROR' },
              path: ['pay'],
            },
          ]);
        }
        expect(logged).toHaveLength(2);
      },
    );

    it('does not mask when disabled', () => {
      const error = new Error('Internal') as Error & {
        message: string;
        originalError?: Error;
        extensions?: { code: string };
      };
      error.originalError = new Error('Cause');
      error.extensions = {} as { code: string };

      const result = {
        data: null,
        errors: [error],
      };

      const masked = maskErrors(result, { maskInternalErrors: false });

      expect(masked.errors?.[0].message).toBe('Internal');
    });
  });
});

/** A graphql-js located error wrapping what a resolver threw. */
function located(thrown: unknown, extensions?: Record<string, unknown>) {
  const error = new Error(thrown instanceof Error ? thrown.message : 'x') as Error & {
    originalError?: unknown;
    path?: Array<string | number>;
    locations?: Array<{ line: number; column: number }>;
    extensions?: Record<string, unknown>;
  };
  error.originalError = thrown;
  error.path = ['order'];
  error.locations = [{ line: 1, column: 3 }];
  if (extensions !== undefined) error.extensions = extensions;
  return error;
}

function hinted(status: number, detail: string): Error {
  return withHttpStatusHint(new Error('driver says: relation "orders" leaked'), {
    status,
    title: 'Caller Error',
    detail,
  });
}

describe('maskErrors — caller errors', () => {
  // The table is the contract: every listed status, plus one unlisted 4xx.
  const CASES: ReadonlyArray<[number, string]> = [
    ...Object.entries(CALLER_ERROR_CODES).map(([s, c]): [number, string] => [Number(s), c]),
    [410, DEFAULT_CALLER_ERROR_CODE],
  ];

  for (const [status, code] of CASES) {
    it(`shows a ${status} hint as ${code} with the hint's detail only`, () => {
      const logged: unknown[] = [];
      const masked = maskErrors(
        { data: { order: null }, errors: [located(hinted(status, 'No such order'))] },
        { maskInternalErrors: true, logger: { error: (m) => logged.push(m) } },
      );
      expect(masked.errors).toEqual([
        {
          message: 'No such order',
          extensions: { code },
          locations: [{ line: 1, column: 3 }],
          path: ['order'],
        },
      ]);
      expect(JSON.stringify(masked)).not.toContain('driver says');
      expect(logged).toEqual([]);
    });
  }

  it('keeps a 5xx hint masked and logged', () => {
    const logged: unknown[] = [];
    const masked = maskErrors(
      { errors: [located(hinted(503, 'Down for maintenance'))] },
      { maskInternalErrors: true, logger: { error: (m) => logged.push(m) } },
    );
    expect(masked.errors?.[0]).toEqual({
      message: 'Internal server error',
      extensions: { code: 'INTERNAL_SERVER_ERROR' },
      path: ['order'],
    });
    expect(logged).toHaveLength(1);
  });

  // An explicit code is kept, but the message is still the hint's detail: the
  // error's own message is the operator diagnostic the hint keeps off the wire.
  it('keeps an explicit extensions.code but shows only the hint detail', () => {
    const masked = maskErrors(
      { errors: [located(hinted(404, 'No such order'), { code: 'ORDER_GONE', extra: 'x' })] },
      { maskInternalErrors: true },
    );
    expect(masked.errors?.[0]).toEqual({
      message: 'No such order',
      extensions: { code: 'ORDER_GONE' },
      locations: [{ line: 1, column: 3 }],
      path: ['order'],
    });
    expect(JSON.stringify(masked)).not.toContain('driver says');
  });

  // A 5xx hint marks the message as a server diagnostic, so an explicit code
  // does not make it exposable.
  it('masks and logs a 5xx-hinted error even when it carries its own code', () => {
    const logged: unknown[] = [];
    const masked = maskErrors(
      { errors: [located(hinted(503, 'Down'), { code: 'UPSTREAM_DOWN' })] },
      { maskInternalErrors: true, logger: { error: (m) => logged.push(m) } },
    );
    expect(masked.errors?.[0]).toEqual({
      message: 'Internal server error',
      extensions: { code: 'INTERNAL_SERVER_ERROR' },
      path: ['order'],
    });
    expect(JSON.stringify(masked)).not.toContain('driver says');
    expect(logged).toHaveLength(1);
  });

  it('leaves an unhinted coded error exposed as before', () => {
    const plain = new Error('Order is archived');
    const masked = maskErrors(
      { errors: [located(plain, { code: 'ORDER_ARCHIVED' })] },
      { maskInternalErrors: true },
    );
    expect(masked.errors?.[0]).toMatchObject({
      message: 'Order is archived',
      extensions: { code: 'ORDER_ARCHIVED' },
    });
  });

  // graphql-js reuses a thrown GraphQLError that already has a path as the
  // located error, so the brand is on the error itself, with no originalError.
  it('reads a hint branded on the located error itself', () => {
    const error = hinted(404, 'No such order') as Error & {
      path?: Array<string | number>;
      extensions?: Record<string, unknown>;
    };
    error.path = ['order'];
    error.extensions = { code: 'ORDER_GONE' };
    const masked = maskErrors({ errors: [error] }, { maskInternalErrors: true });
    expect(masked.errors?.[0]).toEqual({
      message: 'No such order',
      extensions: { code: 'ORDER_GONE' },
      path: ['order'],
    });
  });

  it('ignores a non-string extensions.code and uses the table', () => {
    const masked = maskErrors(
      { errors: [located(hinted(403, 'Not your order'), { code: 42 })] },
      { maskInternalErrors: true },
    );
    expect(masked.errors?.[0]?.extensions).toEqual({ code: 'FORBIDDEN' });
  });

  it('masks URL userinfo in the served detail', () => {
    const masked = maskErrors(
      { errors: [located(hinted(400, 'Bad callback https://user:secret@hooks.example/x'))] },
      { maskInternalErrors: true },
    );
    expect(masked.errors?.[0]?.message).not.toContain('secret');
    expect(masked.errors?.[0]?.message).toContain('hooks.example/x');
  });

  it('maps a caller error with maskInternalErrors off too', () => {
    const masked = maskErrors(
      { errors: [located(hinted(403, 'Not your order'))] },
      { maskInternalErrors: false },
    );
    expect(masked.errors?.[0]).toMatchObject({
      message: 'Not your order',
      extensions: { code: 'FORBIDDEN' },
    });
  });

  it('hands the mapped error to formatError', async () => {
    const seen: unknown[] = [];
    await formatMaskedErrors(
      maskErrors({ errors: [located(hinted(404, 'No such order'))] }, { maskInternalErrors: true }),
      (e) => {
        seen.push(e);
        return e;
      },
      callbackAnswers('graphql-plugin', 'formatError'),
    );
    expect(seen).toEqual([
      expect.objectContaining({ message: 'No such order', extensions: { code: 'NOT_FOUND' } }),
    ]);
  });

  it('omits locations and path when graphql supplied none', () => {
    const error = new Error('x') as Error & { originalError?: unknown };
    error.originalError = hinted(404, 'No such order');
    const masked = maskErrors({ errors: [error] }, { maskInternalErrors: true });
    expect(masked.errors?.[0]).toEqual({
      message: 'No such order',
      extensions: { code: 'NOT_FOUND' },
    });
  });
});

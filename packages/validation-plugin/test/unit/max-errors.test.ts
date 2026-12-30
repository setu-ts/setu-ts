/**
 * Unit tests for the one-answer issue limit (`maxErrors`) and the information
 * the middleware hands every formatter: the request part, the omitted count,
 * and the cut applied to an over-long field.
 *
 * Covers the option check at `ValidationPlugin()`, the default limit of 100
 * for a directly built service and `createValidationMiddleware`, the complete
 * `validate`/`validateAsync` results, the total summary counts, the
 * `omittedErrors` member, the `location` member of every built-in entry, and
 * the 1,000-character field cut reaching custom formatters too.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ValidationIssue } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { defaultFormatter, nestjsFormatter } from '../../src/formatters/default-formatter.ts';
import { rfc9457Formatter } from '../../src/formatters/rfc9457-formatter.ts';
import type {
  FormatValidationErrors,
  ValidationErrorFormatter,
  ValidationErrorInfo,
} from '../../src/formatters/error-formatter.ts';
import { ValidationPlugin, validateBody } from '../../src/index.ts';
import type { ValidationPluginOptions } from '../../src/plugin/validation-plugin.ts';
import { createValidationMiddleware } from '../../src/middleware/validation-middleware.ts';
import { ValidationService } from '../../src/services/validation-service.ts';
import { createFakeContext } from '../fixtures/fake-runtime.ts';

/** A schema whose `safeParse` fails with `count` numbered issues. */
function failingSchema(count: number): { safeParse(): unknown } {
  return {
    safeParse() {
      return {
        success: false as const,
        error: {
          issues: Array.from({ length: count }, (_, index) => ({
            path: [`field${index}`],
            message: `issue ${index}`,
          })),
        },
      };
    },
  };
}

/** Drives one failing body validation through the middleware and answers the 400 body. */
async function failingBody(
  formatter: ValidationErrorFormatter,
  schema: unknown,
  service: ValidationService,
): Promise<{ body: FormatValidationErrors; formatterCalls: unknown[][] }> {
  const calls: unknown[][] = [];
  const recording: ValidationErrorFormatter = (issues, ctx, info) => {
    calls.push([issues, ctx, info]);
    return formatter(issues, ctx, info);
  };
  const { ctx, responseSnapshot } = createFakeContext({
    request: { body: { value: 1 } },
  });
  const middleware = createValidationMiddleware(schema, 'body', service, recording);
  await middleware(ctx, () => Promise.resolve());
  expect(responseSnapshot().status).toBe(400);
  return {
    body: JSON.parse(responseSnapshot().body ?? '') as FormatValidationErrors,
    formatterCalls: calls,
  };
}

/** An application with the plugin configured and one route whose schema always fails. */
async function pluginApp(options: ValidationPluginOptions): Promise<IKernelApplication> {
  const app = createApplication({ plugins: [RuntimePlugin(), ValidationPlugin(options)] });
  await app.start();
  app.router.post('/things', {
    middleware: [validateBody(failingSchema(10))],
    handler: (ctx) => ctx.response.json({ ok: true }),
  });
  return app;
}

/** Posts a body the schema always refuses and answers the inject response. */
async function postInvalid(
  app: IKernelApplication,
): Promise<ReturnType<IKernelApplication['inject']>> {
  const response = await app.inject({
    method: 'POST',
    url: 'http://test.local/things',
    headers: { 'content-type': 'application/json' },
    body: { value: 1 },
  });
  expect(response.statusCode).toBe(400);
  return response;
}

describe('ValidationPluginOptions.maxErrors', () => {
  it('is a whole number from 1', () => {
    expect(() => ValidationPlugin({ maxErrors: 0 })).toThrow(/'maxErrors'/);
    expect(() => ValidationPlugin({ maxErrors: 0 })).toThrow(RangeError);
    expect(() => ValidationPlugin({ maxErrors: 1.5 })).toThrow(RangeError);
    expect(() => ValidationPlugin({ maxErrors: -1 })).toThrow(RangeError);
    expect(() => ValidationPlugin({ maxErrors: '10' as never })).toThrow(TypeError);
    // Controls: the boundary and a value above it construct.
    expect(() => ValidationPlugin({ maxErrors: 1 })).not.toThrow();
    expect(() => ValidationPlugin({ maxErrors: 5000 })).not.toThrow();
    expect(() => ValidationPlugin()).not.toThrow();
  });

  it('is carried by the service the plugin registers', async () => {
    const app = await pluginApp({ maxErrors: 2 });
    try {
      const response = await postInvalid(app);
      const body = response.json<FormatValidationErrors>();
      expect(body.errors).toHaveLength(2);
    } finally {
      await app.stop();
    }
  });
});

describe('the one-answer issue limit', () => {
  it('lists at most 100 of many issues by default, and counts the total', async () => {
    const service = new ValidationService(defaultFormatter);
    const { body } = await failingBody(defaultFormatter, failingSchema(150), service);
    expect(body.errors).toHaveLength(100);
    // The summary count stays the TOTAL: listed plus omitted.
    expect(body.message).toBe('Validation failed with 150 issue(s).');
    expect(body.omittedErrors).toBe(50);
  });

  it('uses the limit the plugin configured and names the omitted count', async () => {
    const app = await pluginApp({ maxErrors: 3 });
    try {
      const response = await postInvalid(app);
      const body = response.json<FormatValidationErrors>();
      expect(body.errors).toHaveLength(3);
      expect(body.message).toBe('Validation failed with 10 issue(s).');
      expect(body.omittedErrors).toBe(7);
    } finally {
      await app.stop();
    }
  });

  it('leaves no omittedErrors member when the answer lists everything', async () => {
    const service = new ValidationService(defaultFormatter);
    const { body } = await failingBody(defaultFormatter, failingSchema(3), service);
    expect(body.errors).toHaveLength(3);
    expect('omittedErrors' in body).toBe(false);
  });

  it('uses the default 100 for a service built directly', async () => {
    const service = new ValidationService(defaultFormatter);
    const { body } = await failingBody(defaultFormatter, failingSchema(120), service);
    expect(body.errors).toHaveLength(100);
    expect(body.omittedErrors).toBe(20);
  });

  it('uses the default 100 for createValidationMiddleware', async () => {
    const service = new ValidationService(defaultFormatter);
    const schema = failingSchema(120);
    const { ctx, responseSnapshot } = createFakeContext({ request: { body: {} } });
    const middleware = createValidationMiddleware(schema, 'body', service, defaultFormatter);
    await middleware(ctx, () => Promise.resolve());
    const body = JSON.parse(responseSnapshot().body ?? '') as FormatValidationErrors;
    expect(body.errors).toHaveLength(100);
    expect(body.omittedErrors).toBe(20);
  });

  it('keeps the validate and validateAsync results complete', async () => {
    const service = new ValidationService(defaultFormatter, {}, 2);
    const schema = failingSchema(9);
    const sync = service.validate(schema, {});
    expect(!sync.success && sync.error).toHaveLength(9);
    const asyncResult = await service.validateAsync(schema, {});
    expect(!asyncResult.success && asyncResult.error).toHaveLength(9);
  });
});

describe('the information the middleware hands the formatter', () => {
  it('always passes the request part and the omitted count', async () => {
    const service = new ValidationService(defaultFormatter);
    const { formatterCalls } = await failingBody(defaultFormatter, failingSchema(2), service);
    expect(formatterCalls).toHaveLength(1);
    const info = formatterCalls[0]?.[2] as ValidationErrorInfo | undefined;
    expect(info).toEqual({ location: 'body', omitted: 0 });
  });

  it('passes it on an unreadable body too', async () => {
    const spy = vi.fn(defaultFormatter);
    const service = new ValidationService(defaultFormatter);
    const { ctx, responseSnapshot } = createFakeContext({
      request: { bodyError: true, headers: { 'content-type': 'application/json' } },
    });
    const middleware = createValidationMiddleware(
      z.object({ name: z.string() }),
      'body',
      service,
      spy,
    );
    await middleware(ctx, () => Promise.resolve());
    expect(responseSnapshot().status).toBe(400);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[2]).toEqual({ location: 'body', omitted: 0 });
  });

  it('passes the target of every non-body target', async () => {
    const service = new ValidationService(defaultFormatter);
    const schema = {
      safeParse() {
        return {
          success: false as const,
          error: { issues: [{ path: ['x'], message: 'bad' }] },
        };
      },
    };
    for (const target of ['query', 'params', 'headers', 'cookies'] as const) {
      const calls: unknown[][] = [];
      const recording: ValidationErrorFormatter = (issues, ctx, info) => {
        calls.push([issues, ctx, info]);
        return defaultFormatter(issues, ctx, info);
      };
      const { ctx } = createFakeContext({
        query: { x: '1' },
        params: { x: '1' },
        request: { headers: { 'x-tag': '1', cookie: 'x=1' } },
      });
      await createValidationMiddleware(
        schema,
        target,
        service,
        recording,
      )(ctx, () => Promise.resolve());
      const info = calls[0]?.[2] as ValidationErrorInfo | undefined;
      expect(info?.location, target).toBe(target);
    }
  });
});

describe('the location member of the built-in entries', () => {
  const ISSUES: readonly ValidationIssue[] = [{ path: 'email', message: 'bad', code: 'custom' }];

  it('carries the validated target on every entry when the middleware passes it', () => {
    const info: ValidationErrorInfo = { location: 'query', omitted: 0 };
    for (const formatter of [defaultFormatter, nestjsFormatter, rfc9457Formatter]) {
      const body = formatter(ISSUES, undefined, info);
      expect(body.errors).toEqual([
        { field: 'email', message: 'bad', code: 'custom', location: 'query' },
      ]);
    }
  });

  it('formats exactly as before when no info is passed', () => {
    // Control: a direct two-argument call keeps the released shape.
    expect(defaultFormatter(ISSUES)).toEqual({
      message: 'Validation failed with 1 issue(s).',
      errors: [{ field: 'email', message: 'bad', code: 'custom' }],
    });
    expect(nestjsFormatter(ISSUES)).toEqual({
      statusCode: 400,
      message: ['email: bad'],
      error: 'Bad Request',
      errors: [{ field: 'email', message: 'bad', code: 'custom' }],
    });
    expect(rfc9457Formatter(ISSUES)).toEqual({
      type: 'https://setu-ts.dev/errors/validation',
      title: 'Validation Error',
      status: 400,
      detail: 'The request contains 1 validation error(s).',
      errors: [{ field: 'email', message: 'bad', code: 'custom' }],
    });
  });
});

describe('the 1,000-character field cut', () => {
  const longPath = `${'a'.repeat(1001)}b`;

  /** A schema whose `safeParse` fails with one issue carrying the long path. */
  function longFieldSchema(): { safeParse(): unknown } {
    return {
      safeParse() {
        return {
          success: false as const,
          error: { issues: [{ path: [longPath], message: 'bad' }] },
        };
      },
    };
  }

  it('cuts a longer field to 1,000 characters ending with an ellipsis, in every format', async () => {
    const service = new ValidationService(defaultFormatter);
    for (const formatter of [defaultFormatter, nestjsFormatter, rfc9457Formatter]) {
      const { body } = await failingBody(formatter, longFieldSchema(), service);
      const entry = body.errors[0] as { field: string };
      expect(entry.field).toHaveLength(1000);
      expect(entry.field.endsWith('…')).toBe(true);
      expect(entry.field.startsWith('a'.repeat(999))).toBe(true);
    }
  });

  it('cuts the field inside the nestjs message strings too', async () => {
    const service = new ValidationService(defaultFormatter);
    const { body } = await failingBody(nestjsFormatter, longFieldSchema(), service);
    const line = (body.message as string[])[0] as string;
    expect(line).toBe(`${'a'.repeat(999)}…: bad`);
    expect((body.errors[0] as { field: string }).field).toBe(`${'a'.repeat(999)}…`);
  });

  it('leaves a field of exactly 1,000 characters unchanged', async () => {
    const exact = {
      safeParse: () => ({
        success: false as const,
        error: { issues: [{ path: ['a'.repeat(1000)], message: 'bad' }] },
      }),
    };
    const service = new ValidationService(defaultFormatter);
    const { body } = await failingBody(defaultFormatter, exact, service);
    expect((body.errors[0] as { field: string }).field).toBe('a'.repeat(1000));
  });

  it('reaches custom formatters through the middleware', async () => {
    const custom: ValidationErrorFormatter = (issues) => ({
      errors: issues.map((issue) => ({ field: issue.path, message: issue.message })),
    });
    const { body } = await failingBody(
      custom,
      longFieldSchema(),
      new ValidationService(defaultFormatter),
    );
    const entry = body.errors[0] as { field: string };
    expect(entry.field).toHaveLength(1000);
    expect(entry.field.endsWith('…')).toBe(true);
  });

  it('keeps a short field unchanged through the middleware', async () => {
    const service = new ValidationService(defaultFormatter);
    const { body } = await failingBody(defaultFormatter, failingSchema(1), service);
    expect((body.errors[0] as { field: string }).field).toBe('field0');
  });
});

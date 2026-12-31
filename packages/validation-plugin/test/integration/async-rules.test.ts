/**
 * Integration tests for asynchronous rules on routes.
 *
 * A Zod schema with an async refinement makes the middleware answer 400/200
 * (not 500) for valid and invalid input; a refinement that throws propagates
 * out of the pipeline and answers 500; a schema with no async rule still
 * validates as before; a service without `validateAsync` falls back to
 * `validate`.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CAPABILITIES, validatedStateKey } from '@setu-ts/common';
import type {
  IPlugin,
  IPluginContext,
  IRuntimeServices,
  IValidationService,
  Result,
  ValidationIssue,
} from '@setu-ts/common';

import { createApplication, type IKernelApplication } from '@setu-ts/kernel';
import { ValidationPlugin, validateBody, createValidationMiddleware } from '../../src/index.ts';
import { defaultFormatter } from '../../src/formatters/default-formatter.ts';
import { createFakeContext } from '../fixtures/fake-runtime.ts';

// ---------------------------------------------------------------------------
// Test runtime plugin (provides CAPABILITIES.RUNTIME)
// ---------------------------------------------------------------------------

function createTestRuntimePlugin(): IPlugin {
  const runtime: IRuntimeServices = {
    platform: () => 'deno',
    version: () => '2.0.0-test',
    hostname: () => 'test-host',
    uuid: () => 'test-uuid',
    randomBytes: (length: number) => new Uint8Array(length),
    get subtle(): SubtleCrypto {
      throw new Error('not available in test');
    },
    now: () => 0,
    hrtime: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    env: {},
    exit: () => {
      throw new Error('fake exit');
    },
  };

  return {
    name: 'test-runtime',
    version: '0.1.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx: IPluginContext) {
      ctx.services.register(CAPABILITIES.RUNTIME, runtime);
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('async refinement on the body through the real kernel', () => {
  it('400s a rejected async refinement, and passes a valid body', async () => {
    const schema = z.object({
      // eslint-disable-next-line require-await -- an asynchronous rule is the case under test
      email: z.string().refine(async (v) => v !== 'taken@x.io', 'taken'),
    });

    const app = createApplication({
      plugins: [createTestRuntimePlugin(), ValidationPlugin({ errorFormat: 'default' })],
    });
    await app.start();

    const kernelApp = app as IKernelApplication;
    let handlerRan = false;
    kernelApp.router.post('/users', {
      middleware: [validateBody(schema)],
      handler: (ctx) => {
        handlerRan = true;
        return ctx.response.json({ received: ctx.state.get(validatedStateKey('body')) });
      },
    });

    try {
      const rejected = await kernelApp.inject({
        method: 'POST',
        url: 'http://localhost/users',
        body: { email: 'taken@x.io' },
      });

      expect(rejected.statusCode).toBe(400);
      const body = rejected.json<{
        message: string;
        errors: Array<{ field: string; message: string }>;
      }>();
      expect(body.message).toContain('Validation failed');
      expect(body.errors).toEqual([
        { field: 'email', message: 'taken', code: 'custom', location: 'body' },
      ]);
      expect(handlerRan).toBe(false);

      handlerRan = false;
      const accepted = await kernelApp.inject({
        method: 'POST',
        url: 'http://localhost/users',
        body: { email: 'ok@x.io' },
      });

      expect(accepted.statusCode).toBe(200);
      const acceptedBody = accepted.json<{ received: { email: string } }>();
      expect(acceptedBody.received.email).toBe('ok@x.io');
      expect(handlerRan).toBe(true);
    } finally {
      await app.stop();
    }
  });

  it('a refinement that throws propagates and answers 500, handler never runs', async () => {
    const schema = z.object({
      // eslint-disable-next-line require-await -- an asynchronous rule is the case under test
      email: z.string().refine(async () => {
        throw new Error('db down');
      }, 'unreachable'),
    });

    const app = createApplication({
      plugins: [createTestRuntimePlugin(), ValidationPlugin({ errorFormat: 'default' })],
    });
    await app.start();

    const kernelApp = app as IKernelApplication;
    let handlerRan = false;
    kernelApp.router.post('/users', {
      middleware: [validateBody(schema)],
      handler: (ctx) => {
        handlerRan = true;
        return ctx.response.json({ ok: true });
      },
    });

    try {
      const resp = await kernelApp.inject({
        method: 'POST',
        url: 'http://localhost/users',
        body: { email: 'ok@x.io' },
      });

      expect(resp.statusCode).toBe(500);
      expect(handlerRan).toBe(false);
    } finally {
      await app.stop();
    }
  });

  it('a schema with no async rule still validates as before (control)', async () => {
    const schema = z.object({
      name: z.string(),
    });

    const app = createApplication({
      plugins: [createTestRuntimePlugin(), ValidationPlugin({ errorFormat: 'default' })],
    });
    await app.start();

    const kernelApp = app as IKernelApplication;
    let handlerRan = false;
    kernelApp.router.post('/users', {
      middleware: [validateBody(schema)],
      handler: (ctx) => {
        handlerRan = true;
        return ctx.response.json({ received: ctx.state.get(validatedStateKey('body')) });
      },
    });

    try {
      const rejected = await kernelApp.inject({
        method: 'POST',
        url: 'http://localhost/users',
        body: { name: 123 },
      });
      expect(rejected.statusCode).toBe(400);
      expect(handlerRan).toBe(false);

      const accepted = await kernelApp.inject({
        method: 'POST',
        url: 'http://localhost/users',
        body: { name: 'Ada' },
      });
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json<{ received: { name: string } }>().received.name).toBe('Ada');
      expect(handlerRan).toBe(true);
    } finally {
      await app.stop();
    }
  });
});

describe('custom IValidationService without validateAsync', () => {
  /** A sync-only service that records each call it receives. */
  function recordingService(calls: unknown[]): IValidationService {
    return {
      validate<T>(schema: unknown, data: unknown): Result<T, readonly ValidationIssue[]> {
        calls.push(schema);
        return { success: true, value: data as T };
      },
      middleware() {
        // The middleware is built directly in these tests, so the service's own
        // middleware() must never be reached.
        throw new Error('middleware() must not be called by createValidationMiddleware');
      },
    };
  }

  it('is called through validate for a schema without safeParseAsync', async () => {
    const calls: unknown[] = [];
    const bodySchema = {
      safeParse: (data: unknown) => ({ success: true as const, data }),
    };
    const middleware = createValidationMiddleware(
      bodySchema,
      'body',
      recordingService(calls),
      defaultFormatter,
    );

    const { ctx } = createFakeContext({ request: { body: { name: 'Ada' } } });
    let nextRan = false;
    // eslint-disable-next-line require-await -- the callback is the case under test
    await middleware(ctx, async () => {
      nextRan = true;
    });

    expect(calls).toEqual([bodySchema]);
    expect(nextRan).toBe(true);
  });

  it('parses a schema with safeParseAsync asynchronously instead of through validate', async () => {
    const calls: unknown[] = [];
    const bodySchema = z.object({
      // eslint-disable-next-line require-await -- an asynchronous rule is the case under test
      email: z.string().refine(async (value) => value !== 'taken@x.io', 'taken'),
    });
    const middleware = createValidationMiddleware(
      bodySchema,
      'body',
      recordingService(calls),
      defaultFormatter,
    );

    const { ctx, responseSnapshot } = createFakeContext({
      request: { body: { email: 'taken@x.io' } },
    });
    let nextRan = false;
    // eslint-disable-next-line require-await -- the callback is the case under test
    await middleware(ctx, async () => {
      nextRan = true;
    });

    expect(calls).toEqual([]);
    expect(nextRan).toBe(false);
    expect(responseSnapshot().status).toBe(400);
  });

  it('leaves no unhandled rejection when an asynchronous rule throws', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const bodySchema = z.object({
        name: z.string().refine(async () => {
          await Promise.resolve();
          throw new Error('rule backend down');
        }),
      });
      // A third-party sync service that really parses, as one written before
      // validateAsync existed would.
      const parsingService: IValidationService = {
        validate<T>(schema: unknown, data: unknown): Result<T, readonly ValidationIssue[]> {
          const parsed = (
            schema as { safeParse(value: unknown): { success: boolean; data?: unknown } }
          ).safeParse(data);
          return parsed.success
            ? { success: true, value: parsed.data as T }
            : { success: false, error: [] };
        },
        middleware() {
          throw new Error('middleware() must not be called by createValidationMiddleware');
        },
      };
      const middleware = createValidationMiddleware(
        bodySchema,
        'body',
        parsingService,
        defaultFormatter,
      );
      const { ctx } = createFakeContext({ request: { body: { name: 'Ada' } } });

      // eslint-disable-next-line require-await -- the callback is the case under test
      await expect(middleware(ctx, async () => undefined)).rejects.toThrow('rule backend down');
      // Let any orphaned promise settle before checking.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

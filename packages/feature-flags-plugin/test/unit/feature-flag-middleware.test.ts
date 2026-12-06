/**
 * Tests for `createFlagGuard` middleware factory.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createFlagGuard } from '../../src/middleware/feature-flag-middleware.ts';
import { FeatureFlagsPlugin } from '../../src/index.ts';
import type { FlagContext, IFeatureFlags, IRequestContext, NextFunction } from '@setu-ts/common';

describe('createFlagGuard', () => {
  function buildCtx(
    flagOn: boolean,
    user?: { id: string },
    capRegistered = true,
  ): {
    ctx: IRequestContext;
    redirectUrl: string | null;
    statusCode: number | null;
    body: string | null;
    nextCalled: boolean;
    wrapNext(fn: () => void): NextFunction;
  } {
    let nextCalledValue = false;
    let redirectUrl: string | null = null;
    let statusCode: number | null = null;
    let body: string | null = null;

    const flags: IFeatureFlags = {
      isEnabled: (_flag: string, _context?: unknown): boolean => {
        void _flag;
        void _context;
        return flagOn;
      },
    };

    const ctx = {
      // `respondWithError` reads the responder from `ctx.state`; a real
      // `IRequestContext` always carries one, so the fake must too.
      state: new Map<string, unknown>(),
      services: {
        get: <T>(_token: string): T => {
          if (!capRegistered) {
            throw new Error(`Capability not registered: ${_token}`);
          }
          return flags as T;
        },
      },
      request: {
        user: user ? { id: user.id } : undefined,
      },
      response: {
        redirect: (url: string): void => {
          redirectUrl = url;
        },
        status: (code: number): void => {
          statusCode = code;
        },
        text: (t: string): void => {
          body = t;
        },
        json: (b: unknown): void => {
          body = JSON.stringify(b);
        },
      },
    } as unknown as IRequestContext;

    return {
      ctx,
      get redirectUrl() {
        return redirectUrl;
      },
      get statusCode() {
        return statusCode;
      },
      get body() {
        return body;
      },
      get nextCalled() {
        return nextCalledValue;
      },
      wrapNext(fn: () => void): NextFunction {
        return (): Promise<void> => {
          nextCalledValue = true;
          fn();
          return Promise.resolve();
        };
      },
    };
  }

  it('flag on ⇒ next() called, no response set', async () => {
    const capture = buildCtx(true, { id: 'user1' });
    const guard = createFlagGuard('beta');
    await guard(
      capture.ctx,
      capture.wrapNext(() => {
        // next invoked — no response should be set
      }),
    );

    expect(capture.redirectUrl).toBeNull();
    expect(capture.statusCode).toBeNull();
    expect(capture.body).toBeNull();
  });

  it('flag off + fallback ⇒ redirect, next() NOT called', async () => {
    const capture = buildCtx(false, { id: 'user1' });
    const guard = createFlagGuard('beta', { fallback: '/old' });
    await guard(
      capture.ctx,
      capture.wrapNext(() => {}),
    );

    expect(capture.redirectUrl).toBe('/old');
    expect(capture.nextCalled).toBe(false);
  });

  it('flag off + no fallback ⇒ 404, next() NOT called', async () => {
    const capture = buildCtx(false, { id: 'user1' });
    const guard = createFlagGuard('beta');
    await guard(
      capture.ctx,
      capture.wrapNext(() => {}),
    );

    expect(capture.statusCode).toBe(404);
    // M70f (X4-8): the flag-guard rejection converges on the responder's JSON
    // shape rather than a bare text 404.
    expect(capture.body).toBe('{"error":"Not Found"}');
    expect(capture.nextCalled).toBe(false);
  });

  it('custom statusCode honored', async () => {
    const capture = buildCtx(false, { id: 'user1' });
    const guard = createFlagGuard('beta', { statusCode: 403 });
    await guard(
      capture.ctx,
      capture.wrapNext(() => {}),
    );

    expect(capture.statusCode).toBe(403);
    expect(capture.body).toBe('{"error":"Forbidden"}');
    expect(capture.nextCalled).toBe(false);
  });

  it('reads statusCode and fallback once, so a later change to the options cannot bypass the check', async () => {
    const options: { statusCode?: number; fallback?: string } = { statusCode: 403 };
    const guard = createFlagGuard('beta', options);
    options.statusCode = 200;
    options.fallback = '/elsewhere';
    const capture = buildCtx(false, { id: 'user1' });
    await guard(
      capture.ctx,
      capture.wrapNext(() => {}),
    );
    expect(capture.statusCode).toBe(403);
    expect(capture.body).toBe('{"error":"Forbidden"}');
    expect(capture.nextCalled).toBe(false);
  });

  it('context derived from ctx.request.user.id', async () => {
    let receivedContext: FlagContext | undefined;
    const flags: IFeatureFlags = {
      isEnabled: (_flag: string, context?: FlagContext): boolean => {
        receivedContext = context;
        return true;
      },
    };

    const ctx = {
      services: {
        get: <T>(_token: string): T => flags as T,
      },
      request: {
        user: { id: 'auto-user' },
      },
      response: {
        redirect: (): void => {},
        status: (): void => {},
        text: (): void => {},
      },
    } as unknown as IRequestContext;

    const guard = createFlagGuard('beta');
    await guard(ctx, (): Promise<void> => Promise.resolve());

    expect(receivedContext).toEqual({ userId: 'auto-user' });
  });

  it('userId omitted when there is no user', async () => {
    let receivedContext: FlagContext | undefined;
    const flags: IFeatureFlags = {
      isEnabled: (_flag: string, context?: FlagContext): boolean => {
        receivedContext = context;
        return true;
      },
    };

    const ctx = {
      services: {
        get: <T>(_token: string): T => flags as T,
      },
      request: {
        user: undefined,
      },
      response: {
        redirect: (): void => {},
        status: (): void => {},
        text: (): void => {},
      },
    } as unknown as IRequestContext;

    const guard = createFlagGuard('beta');
    await guard(ctx, (): Promise<void> => Promise.resolve());

    expect(receivedContext).toBeUndefined();
  });

  it('options.context overrides user.id', async () => {
    let receivedContext: FlagContext | undefined;
    const flags: IFeatureFlags = {
      isEnabled: (_flag: string, context?: FlagContext): boolean => {
        receivedContext = context;
        return true;
      },
    };

    const ctx = {
      services: {
        get: <T>(_token: string): T => flags as T,
      },
      request: {
        user: { id: 'user-from-request' },
      },
      response: {
        redirect: (): void => {},
        status: (): void => {},
        text: (): void => {},
      },
    } as unknown as IRequestContext;

    const guard = createFlagGuard('beta', { context: { userId: 'override' } });
    await guard(ctx, (): Promise<void> => Promise.resolve());

    expect(receivedContext).toEqual({ userId: 'override' });
  });

  it('tenantId derived from ctx.request.tenant.id alongside userId', async () => {
    let receivedContext: FlagContext | undefined;
    const flags: IFeatureFlags = {
      isEnabled: (_flag: string, context?: FlagContext): boolean => {
        receivedContext = context;
        return true;
      },
    };
    const ctx = {
      services: { get: <T>(_token: string): T => flags as T },
      request: { user: { id: 'user1' }, tenant: { id: 'acme' } },
      response: { redirect: (): void => {}, status: (): void => {}, text: (): void => {} },
    } as unknown as IRequestContext;

    const guard = createFlagGuard('beta');
    await guard(ctx, (): Promise<void> => Promise.resolve());

    expect(receivedContext).toEqual({ userId: 'user1', tenantId: 'acme' });
  });

  it('tenantId derived when there is no user (field omitted otherwise)', async () => {
    let receivedContext: FlagContext | undefined;
    const flags: IFeatureFlags = {
      isEnabled: (_flag: string, context?: FlagContext): boolean => {
        receivedContext = context;
        return true;
      },
    };
    const ctx = {
      services: { get: <T>(_token: string): T => flags as T },
      request: { tenant: { id: 'globex' } },
      response: { redirect: (): void => {}, status: (): void => {}, text: (): void => {} },
    } as unknown as IRequestContext;

    const guard = createFlagGuard('beta');
    await guard(ctx, (): Promise<void> => Promise.resolve());

    // No user → userId omitted (never `undefined`); tenantId present.
    expect(receivedContext).toEqual({ tenantId: 'globex' });
    expect('userId' in (receivedContext ?? {})).toBe(false);
  });

  it('tenantId omitted when no tenant resolves (never undefined)', async () => {
    let receivedContext: FlagContext | undefined;
    const flags: IFeatureFlags = {
      isEnabled: (_flag: string, context?: FlagContext): boolean => {
        receivedContext = context;
        return true;
      },
    };
    const ctx = {
      services: { get: <T>(_token: string): T => flags as T },
      request: { user: { id: 'user1' }, tenant: undefined },
      response: { redirect: (): void => {}, status: (): void => {}, text: (): void => {} },
    } as unknown as IRequestContext;

    const guard = createFlagGuard('beta');
    await guard(ctx, (): Promise<void> => Promise.resolve());

    expect(receivedContext).toEqual({ userId: 'user1' });
    expect('tenantId' in (receivedContext ?? {})).toBe(false);
  });

  it('explicit options.context still wins over the derived tenantId', async () => {
    let receivedContext: FlagContext | undefined;
    const flags: IFeatureFlags = {
      isEnabled: (_flag: string, context?: FlagContext): boolean => {
        receivedContext = context;
        return true;
      },
    };
    const ctx = {
      services: { get: <T>(_token: string): T => flags as T },
      request: { user: { id: 'user1' }, tenant: { id: 'acme' } },
      response: { redirect: (): void => {}, status: (): void => {}, text: (): void => {} },
    } as unknown as IRequestContext;

    const guard = createFlagGuard('beta', { context: { tenantId: 'explicit' } });
    await guard(ctx, (): Promise<void> => Promise.resolve());

    expect(receivedContext).toEqual({ tenantId: 'explicit' });
  });

  it('unregistered capability ⇒ error propagates, next() NOT called', async () => {
    const capture = buildCtx(true, { id: 'user1' }, false);
    const guard = createFlagGuard('beta');
    let errorThrown = false;
    try {
      await guard(
        capture.ctx,
        capture.wrapNext(() => {}),
      );
    } catch {
      errorThrown = true;
    }

    expect(errorThrown).toBe(true);
    expect(capture.nextCalled).toBe(false);
  });
});

describe('createFlagGuard (kernel app)', () => {
  async function bootGuard(statusCode?: number): Promise<{
    app: ReturnType<typeof createApplication>;
    inject: () => Promise<{ statusCode: number; body: string | null }>;
  }> {
    const runtimePlugin = RuntimePlugin();
    const flagPlugin = FeatureFlagsPlugin({
      provider: 'config',
      options: {
        flags: {
          guarded: { enabled: false },
        },
      },
    });

    const app = createApplication({
      plugins: [runtimePlugin, flagPlugin],
    });

    await app.start();

    let handlerRunCount = 0;
    app.router.get('/guarded', {
      middleware: [
        createFlagGuard('guarded', statusCode === undefined ? undefined : { statusCode }),
      ],
      handler: (ctx: IRequestContext) => {
        handlerRunCount++;
        return ctx.response.text('safe');
      },
    });

    return {
      app,
      inject: async () => {
        const res = await app.inject({ method: 'GET', url: 'http://localhost/guarded' });
        expect(handlerRunCount).toBe(0);
        return { statusCode: res.statusCode, body: res.body };
      },
    };
  }

  it('refuses 403 with the Forbidden title', async () => {
    const { app, inject } = await bootGuard(403);
    try {
      const res = await inject();
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.body ?? '')).toEqual({ error: 'Forbidden' });
    } finally {
      await app.stop();
    }
  });

  it('refuses the default 404 with the Not Found title', async () => {
    const { app, inject } = await bootGuard();
    try {
      const res = await inject();
      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res.body ?? '')).toEqual({ error: 'Not Found' });
    } finally {
      await app.stop();
    }
  });

  it('refuses a status without a title mapping with the Error title', async () => {
    const { app, inject } = await bootGuard(418);
    try {
      const res = await inject();
      expect(res.statusCode).toBe(418);
      expect(JSON.parse(res.body ?? '')).toEqual({ error: 'Error' });
    } finally {
      await app.stop();
    }
  });

  it('lets the first request through when only the async answer is true', async () => {
    let asyncCalls = 0;
    const provider = {
      type: 'custom' as const,
      isEnabled: (_flag: string, _context?: unknown): boolean => false,
      isEnabledAsync: (_flag: string, _context?: unknown): Promise<boolean> => {
        asyncCalls++;
        return Promise.resolve(true);
      },
      start: (): Promise<void> => Promise.resolve(),
      stop: (): Promise<void> => Promise.resolve(),
    };

    const runtimePlugin = RuntimePlugin();
    const flagPlugin = FeatureFlagsPlugin({
      provider: 'custom',
      options: { instance: provider },
    });

    const app = createApplication({
      plugins: [runtimePlugin, flagPlugin],
    });

    await app.start();

    let handlerRunCount = 0;
    app.router.get('/first', {
      middleware: [createFlagGuard('first')],
      handler: (ctx: IRequestContext) => {
        handlerRunCount++;
        return ctx.response.text('safe');
      },
    });

    try {
      const res = await app.inject({ method: 'GET', url: 'http://localhost/first' });
      expect(res.statusCode).toBe(200);
      expect(handlerRunCount).toBe(1);
      expect(asyncCalls).toBe(1);
    } finally {
      await app.stop();
    }
  });
});

describe('createFlagGuard statusCode refusal', () => {
  const message = 'feature-flags: createFlagGuard statusCode must be an integer from 400 to 599';

  it.each([399, 600, 403.5, NaN])('refuses statusCode %s at createFlagGuard', (statusCode) => {
    expect(() => createFlagGuard('f', { statusCode })).toThrow(new RangeError(message));
    expect(() => createFlagGuard('f', { statusCode, fallback: '/old' })).toThrow(
      new RangeError(message),
    );
  });

  it.each([400, 418, 599])('accepts statusCode %s', (statusCode) => {
    expect(() => createFlagGuard('f', { statusCode })).not.toThrow();
  });
});

describe('createFlagGuard sync fallback path', () => {
  it('still calls next() when the resolved service only exposes isEnabled', async () => {
    let nextCalled = false;
    const flags: IFeatureFlags = {
      isEnabled: (): boolean => true,
    };

    const ctx = {
      state: new Map<string, unknown>(),
      services: {
        get: <T>(_token: string): T => flags as T,
      },
      request: { user: { id: 'user1' } },
      response: {
        redirect: (): void => {},
        status: (): void => {},
        text: (): void => {},
        json: (): void => {},
      },
    } as unknown as IRequestContext;

    const guard = createFlagGuard('beta');
    await guard(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });

    expect(nextCalled).toBe(true);
  });

  it('answers from isEnabled when the resolved service only exposes isEnabled', async () => {
    let body: string | null = null;
    const flags: IFeatureFlags = {
      isEnabled: (): boolean => false,
    };

    const ctx = {
      state: new Map<string, unknown>(),
      services: {
        get: <T>(_token: string): T => flags as T,
      },
      request: { user: { id: 'user1' } },
      response: {
        redirect: (): void => {},
        status: (): void => {},
        text: (): void => {},
        json: (b: unknown): void => {
          body = JSON.stringify(b);
        },
      },
    } as unknown as IRequestContext;

    const guard = createFlagGuard('beta', { statusCode: 410 });
    await guard(ctx, (): Promise<void> => Promise.resolve());

    expect(body).toBe('{"error":"Gone"}');
  });
});

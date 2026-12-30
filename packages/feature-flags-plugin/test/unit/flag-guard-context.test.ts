/**
 * Tests for the `context` option of `createFlagGuard`: a function form,
 * its errors, and refusal of other types at creation.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { FlagContext, IFeatureFlags, IRequestContext } from '@setu-ts/common';
import { createFlagGuard } from '../../src/middleware/feature-flag-middleware.ts';

interface Capture {
  readonly ctx: IRequestContext;
  readonly received: Array<FlagContext | undefined>;
  readonly evaluations: () => number;
  readonly nextCalled: () => boolean;
  readonly redirectUrl: () => string | null;
  readonly statusCode: () => number | null;
  readonly body: () => string | null;
  readonly next: () => Promise<void>;
}

function buildCtx(flagOn: boolean, userId?: string): Capture {
  const received: Array<FlagContext | undefined> = [];
  let nextCalledValue = false;
  let redirectUrl: string | null = null;
  let statusCode: number | null = null;
  let body: string | null = null;

  const flags: IFeatureFlags = {
    isEnabled: (_flag: string, context?: FlagContext): boolean => {
      received.push(context);
      return flagOn;
    },
  };

  const ctx = {
    state: new Map<string, unknown>(),
    services: {
      get: <T>(_token: string): T => flags as T,
    },
    request: {
      user: userId === undefined ? undefined : { id: userId },
    },
    response: {
      redirect: (url: string): void => {
        redirectUrl = url;
      },
      status: (code: number): void => {
        statusCode = code;
      },
      text: (text: string): void => {
        body = text;
      },
      json: (value: unknown): void => {
        body = JSON.stringify(value);
      },
    },
  } as unknown as IRequestContext;

  return {
    ctx,
    received,
    evaluations: () => received.length,
    nextCalled: () => nextCalledValue,
    redirectUrl: () => redirectUrl,
    statusCode: () => statusCode,
    body: () => body,
    next: (): Promise<void> => {
      nextCalledValue = true;
      return Promise.resolve();
    },
  };
}

describe('createFlagGuard function context', () => {
  it('calls a function context once per request with the request context and uses its answer', async () => {
    const capture = buildCtx(true, 'request-user');
    const seen: IRequestContext[] = [];
    const guard = createFlagGuard('beta', {
      context: (ctx) => {
        seen.push(ctx);
        return { userId: 'from-function' };
      },
    });

    await guard(capture.ctx, capture.next);
    expect(seen).toEqual([capture.ctx]);
    expect(capture.received).toEqual([{ userId: 'from-function' }]);
    expect(capture.nextCalled()).toBe(true);

    await guard(capture.ctx, capture.next);
    expect(seen).toHaveLength(2);
    expect(capture.received).toHaveLength(2);
  });

  it('awaits a promise-returning function context', async () => {
    const capture = buildCtx(true);
    const guard = createFlagGuard('beta', {
      context: () => Promise.resolve({ tenantId: 'acme' }),
    });

    await guard(capture.ctx, capture.next);
    expect(capture.received).toEqual([{ tenantId: 'acme' }]);
    expect(capture.nextCalled()).toBe(true);
  });

  it('treats an undefined answer as no context, not the derived one', async () => {
    const capture = buildCtx(true, 'request-user');
    const guard = createFlagGuard('beta', { context: () => undefined });

    await guard(capture.ctx, capture.next);
    expect(capture.received).toEqual([undefined]);
    expect(capture.nextCalled()).toBe(true);
  });

  it('still uses a static object context', async () => {
    const capture = buildCtx(true, 'request-user');
    const guard = createFlagGuard('beta', { context: { userId: 'static' } });

    await guard(capture.ctx, capture.next);
    expect(capture.received).toEqual([{ userId: 'static' }]);
  });

  it('propagates a throwing function context and does not run the handler', async () => {
    const capture = buildCtx(true);
    const failure = new Error('context boom');
    const guard = createFlagGuard('beta', {
      context: () => {
        throw failure;
      },
    });

    await expect(guard(capture.ctx, capture.next)).rejects.toBe(failure);
    expect(capture.evaluations()).toBe(0);
    expect(capture.nextCalled()).toBe(false);
  });

  it('propagates a rejecting function context and does not run the handler', async () => {
    const capture = buildCtx(true);
    const failure = new Error('context rejected');
    const guard = createFlagGuard('beta', {
      context: () => Promise.reject(failure),
    });

    await expect(guard(capture.ctx, capture.next)).rejects.toBe(failure);
    expect(capture.evaluations()).toBe(0);
    expect(capture.nextCalled()).toBe(false);
  });

  it.each(['ctx', 42, true, null])('refuses context %s at creation', (context) => {
    expect(() => createFlagGuard('beta', { context: context as never })).toThrow(
      new TypeError('feature-flags: createFlagGuard context must be an object or a function'),
    );
  });

  it('accepts an object or a function context at creation', () => {
    expect(() => createFlagGuard('beta', { context: { userId: 'u' } })).not.toThrow();
    expect(() => createFlagGuard('beta', { context: () => undefined })).not.toThrow();
    expect(() =>
      createFlagGuard('beta', { context: () => Promise.resolve(undefined) }),
    ).not.toThrow();
  });
});

describe('createFlagGuard status rules stay', () => {
  it.each([399, 600, 403.5, Number.NaN])('refuses statusCode %s at creation', (statusCode) => {
    expect(() => createFlagGuard('beta', { statusCode })).toThrow(RangeError);
    expect(() => createFlagGuard('beta', { statusCode, fallback: '/old' })).toThrow(RangeError);
  });

  it('refuses with the default 404 when the flag is off and does not run the handler', async () => {
    const capture = buildCtx(false);
    const guard = createFlagGuard('beta');

    await guard(capture.ctx, capture.next);
    expect(capture.statusCode()).toBe(404);
    expect(capture.body()).toBe('{"error":"Not Found"}');
    expect(capture.nextCalled()).toBe(false);
  });

  it('redirects to the fallback when the flag is off and does not run the handler', async () => {
    const capture = buildCtx(false);
    const guard = createFlagGuard('beta', { fallback: '/old' });

    await guard(capture.ctx, capture.next);
    expect(capture.redirectUrl()).toBe('/old');
    expect(capture.nextCalled()).toBe(false);
  });
});

/**
 * The idempotency problem types and the `Retry-After` of the in-progress 409,
 * field by field under `rfc9457` and under the default format.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IIdempotencyStore, IdempotencyClaimResult, IPluginContext } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { errorHandler } from '@setu-ts/exceptions';
import { IdempotencyPlugin, idempotent } from '../../src/index.ts';
import {
  IDEMPOTENCY_KEY_IN_USE_PROBLEM,
  IDEMPOTENCY_KEY_REUSED_PROBLEM,
} from '../../src/constants.ts';

/** A store that answers one fixed claim outcome for every key. */
function outcomeStore(outcome: IdempotencyClaimResult): IIdempotencyStore {
  return {
    name: 'preset',
    connect: () => Promise.resolve(),
    claim: () => Promise.resolve(outcome),
    complete: () => Promise.resolve('settled'),
    release: () => Promise.resolve('settled'),
  };
}

/** Builds an application whose idempotency store answers one outcome. */
async function buildOutcomeApp(
  outcome: IdempotencyClaimResult,
  errors: Parameters<typeof errorHandler>[0],
): Promise<ReturnType<typeof createApplication>> {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      IdempotencyPlugin({ store: { type: 'custom', store: outcomeStore(outcome) } }),
      {
        name: 'test-problem-routes',
        version: '1.0.0',
        register(ctx: IPluginContext): void {
          ctx.middleware.add(errorHandler(errors));
          ctx.middleware.add(idempotent({ principal: 'optional' }));
          ctx.router.post('/orders', (c) => c.response.json({ run: true }));
        },
      },
    ],
  });
  await app.start();
  return app;
}

const post = (app: ReturnType<typeof createApplication>): Promise<Response> =>
  app.fetch(
    new Request('http://localhost/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'k-1', 'content-type': 'application/json' },
      body: '{"amount":1}',
    }),
  );

describe('the in-progress 409', () => {
  it('carries its problem type field by field and sets Retry-After under rfc9457', async () => {
    const app = await buildOutcomeApp(
      { outcome: 'in-progress' },
      { format: 'rfc9457', logErrors: false },
    );
    try {
      const response = await post(app);
      expect(response.status).toBe(409);
      expect(response.headers.get('retry-after')).toBe('1');
      expect(response.headers.get('content-type')).toBe('application/problem+json');
      expect(await response.json()).toEqual({
        type: IDEMPOTENCY_KEY_IN_USE_PROBLEM.type,
        title: IDEMPOTENCY_KEY_IN_USE_PROBLEM.title,
        status: 409,
        detail: 'A request with this idempotency key is still being processed',
        instance: '/orders',
      });
    } finally {
      await app.stop();
    }
  });

  it('keeps the status, title and detail under the default format', async () => {
    const app = await buildOutcomeApp({ outcome: 'in-progress' }, { logErrors: false });
    try {
      const response = await post(app);
      expect(response.status).toBe(409);
      expect(response.headers.get('retry-after')).toBe('1');
      expect(await response.json()).toEqual({
        statusCode: 409,
        message: 'Conflict',
        details: { detail: 'A request with this idempotency key is still being processed' },
      });
    } finally {
      await app.stop();
    }
  });
  it('sets no Retry-After on the answers the middleware writes beside it', async () => {
    const app = await buildOutcomeApp(
      { outcome: 'in-progress' },
      { format: 'rfc9457', logErrors: false },
    );
    try {
      const missingKey = await app.fetch(
        new Request('http://localhost/orders', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"amount":1}',
        }),
      );
      expect(missingKey.status).toBe(400);
      expect(missingKey.headers.get('retry-after')).toBeNull();
      const inProgress = await post(app);
      expect(inProgress.status).toBe(409);
      expect(inProgress.headers.get('retry-after')).toBe('1');
    } finally {
      await app.stop();
    }
  });
});

describe('the fingerprint-mismatch 422', () => {
  it('carries its problem type field by field and sets no Retry-After under rfc9457', async () => {
    const app = await buildOutcomeApp(
      { outcome: 'fingerprint-mismatch' },
      { format: 'rfc9457', logErrors: false },
    );
    try {
      const response = await post(app);
      expect(response.status).toBe(422);
      expect(response.headers.get('retry-after')).toBeNull();
      expect(await response.json()).toEqual({
        type: IDEMPOTENCY_KEY_REUSED_PROBLEM.type,
        title: IDEMPOTENCY_KEY_REUSED_PROBLEM.title,
        status: 422,
        detail: 'The idempotency key was already used with a different request',
        instance: '/orders',
      });
    } finally {
      await app.stop();
    }
  });

  it('keeps the status, title and detail under the default format', async () => {
    const app = await buildOutcomeApp({ outcome: 'fingerprint-mismatch' }, { logErrors: false });
    try {
      const response = await post(app);
      expect(response.status).toBe(422);
      expect(response.headers.get('retry-after')).toBeNull();
      expect(await response.json()).toEqual({
        statusCode: 422,
        message: 'Unprocessable Entity',
        details: {
          detail: 'The idempotency key was already used with a different request',
        },
      });
    } finally {
      await app.stop();
    }
  });
});

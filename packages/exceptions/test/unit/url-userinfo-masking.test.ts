/** Regression tests for URL userinfo masking at both error-serving boundaries. */
import { describe, expect, it } from 'vitest';
import { respondWithError } from '@setu-ts/common';

import { HttpError } from '../../src/errors/http-error.ts';
import { selectFormatter } from '../../src/formatters/error-formatter.ts';
import { errorHandler } from '../../src/middleware/error-handler.ts';
import { createErrorResponder } from '../../src/middleware/error-responder-impl.ts';
import { createFakeContext, createFakeResponse } from '../fixtures/fake-runtime.ts';

const CONNECTION_URL = 'postgres://app:s3cretPW@db.internal:5432/app';
const MASKED_URL = 'postgres://***@db.internal:5432/app';

function responseText(body: Uint8Array | string | null): string {
  expect(body).not.toBeNull();
  return typeof body === 'string' ? body : new TextDecoder().decode(body ?? undefined);
}

function expectMasked(text: string): void {
  expect(text).not.toContain('s3cretPW');
  expect(text).toContain('db.internal');
  expect(text).toContain(MASKED_URL);
}

describe('served error bodies', () => {
  for (const format of ['default', 'rfc9457'] as const) {
    for (const status of [400, 502] as const) {
      for (const includeStackTrace of [false, true]) {
        it(`masks thrown HttpError ${status} under ${format}, stack=${includeStackTrace}`, async () => {
          const { ctx, responseSnapshot } = createFakeContext();
          const cause = new Error(`Driver failed at ${CONNECTION_URL}`);
          const error = new HttpError(
            status,
            cause.message,
            {
              connection: CONNECTION_URL,
              errors: [{ field: 'connection', message: CONNECTION_URL }],
            },
            status === 502 ? cause : undefined,
          );
          const middleware = errorHandler({ format, includeStackTrace, logErrors: false });

          await middleware(ctx, () => {
            throw error;
          });

          const snapshot = responseSnapshot();
          const text = responseText(snapshot.body);
          expectMasked(text);
          expect(snapshot.status).toBe(status);
          const body = JSON.parse(text) as Record<string, unknown>;
          if (format === 'default') {
            expect(body.statusCode).toBe(status);
            expect(body.message).toBe(`Driver failed at ${MASKED_URL}`);
            expect(body.details).toEqual({
              connection: MASKED_URL,
              errors: [{ field: 'connection', message: MASKED_URL }],
            });
          } else {
            expect(body.type).toBe(
              status === 400 ? 'https://setu-ts.dev/errors/validation' : 'about:blank',
            );
            expect(body.title).toBe(status === 400 ? 'Validation Error' : 'Bad Gateway');
            expect(body.status).toBe(status);
            expect(body.detail).toBe(`Driver failed at ${MASKED_URL}`);
            expect(body.instance).toBe('/');
            expect(body.errors).toEqual([{ field: 'connection', message: MASKED_URL }]);
            expect(body).not.toHaveProperty('message');
          }
          if (includeStackTrace) {
            expect(typeof body.stack).toBe('string');
            expect(body.stack).not.toContain('s3cretPW');
            expect(body.stack).toContain(MASKED_URL);
          } else {
            expect(body).not.toHaveProperty('stack');
          }
          expect(error.message).toBe(cause.message);
          expect(error.details?.connection).toBe(CONNECTION_URL);
        });
      }
    }

    it(`masks responder detail under ${format} through respondWithError`, async () => {
      const { ctx, responseSnapshot } = createFakeContext();
      const middleware = errorHandler({ format, logErrors: false });

      await middleware(ctx, () => {
        respondWithError(ctx, { status: 502, title: 'Bad Gateway', detail: CONNECTION_URL });
        return Promise.resolve();
      });

      expect(responseSnapshot().status).toBe(502);
      expectMasked(responseText(responseSnapshot().body));
    });

    it(`masks responder detail under ${format} through createErrorResponder`, () => {
      const { ctx, responseSnapshot } = createFakeContext();
      const contentType =
        format === 'rfc9457' ? 'application/problem+json' : 'application/json; charset=utf-8';
      const responder = createErrorResponder(selectFormatter(format), contentType);

      responder.respond(ctx, { status: 400, title: 'Bad Request', detail: CONNECTION_URL });

      expect(responseSnapshot().status).toBe(400);
      expectMasked(responseText(responseSnapshot().body));
    });
  }

  it('masks frozen custom formatter output that returns the message verbatim', async () => {
    const { ctx, responseSnapshot } = createFakeContext();
    const shared = Object.freeze({ connection: CONNECTION_URL });
    const middleware = errorHandler({
      format: (error) => Object.freeze({ message: error.message, nested: shared }),
      logErrors: false,
    });

    await middleware(ctx, () => {
      throw new HttpError(502, CONNECTION_URL);
    });

    expect(responseSnapshot().status).toBe(502);
    expectMasked(responseText(responseSnapshot().body));
    expect(shared.connection).toBe(CONNECTION_URL);
  });

  // Review of the served-body fix: a walk over plain objects missed values that
  // JSON.stringify serializes through toJSON or as an instance's own fields.
  class Connection {
    constructor(readonly dsn: string) {}
  }
  for (const [label, value] of [
    ['a URL', new URL(CONNECTION_URL)],
    ['a class instance', new Connection(CONNECTION_URL)],
    ['an object with toJSON', { toJSON: () => CONNECTION_URL }],
    ['a String object', new String(CONNECTION_URL)],
    ['a toJSON returning a String object', { toJSON: () => new String(CONNECTION_URL) }],
    ['an object key', { [CONNECTION_URL]: 1 }],
  ] as const) {
    it(`masks ${label} in details`, async () => {
      const { ctx, responseSnapshot } = createFakeContext();
      await errorHandler({ logErrors: false })(ctx, () => {
        throw new HttpError(409, 'conflict', { connection: value });
      });
      expectMasked(responseText(responseSnapshot().body));
    });
  }

  it('masks the instance composed by a responder without a full request context', () => {
    const { response, snapshot } = createFakeResponse();
    const responder = createErrorResponder(selectFormatter('rfc9457'), 'application/problem+json');

    responder.respond(
      { response, state: new Map(), request: { path: `/${CONNECTION_URL}` } },
      { status: 400, title: 'Bad Request', detail: CONNECTION_URL },
    );

    const text = responseText(snapshot().body);
    expectMasked(text);
    expect((JSON.parse(text) as Record<string, unknown>).instance).toBe(`/${MASKED_URL}`);
  });

  it('leaves a respond hook result application-owned', async () => {
    const { ctx, responseSnapshot } = createFakeContext();
    const middleware = errorHandler({
      respond: (error, context) => context.response.status(error.statusCode).text(error.message),
      logErrors: false,
    });

    await middleware(ctx, () => {
      throw new HttpError(502, CONNECTION_URL);
    });

    expect(responseSnapshot().status).toBe(502);
    expect(responseText(responseSnapshot().body)).toBe(CONNECTION_URL);
  });
});

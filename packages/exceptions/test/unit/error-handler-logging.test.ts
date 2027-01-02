import { createRuntimeServices } from '@setu-ts/runtime';
import { describe, expect, it } from 'vitest';
import {
  CAPABILITIES,
  ERROR_RESPONDER_STATE_KEY,
  ResponseSchemaError,
  withHttpStatusHint,
} from '@setu-ts/common';
import type { IErrorResponder } from '@setu-ts/common';
import { errorHandler, HttpError, notFound } from '../../src/index.ts';
import { createFakeContext, FakeLogger } from '../fixtures/fake-runtime.ts';

/**
 * A second library's error class. The odd statuses an `HttpError` refuses —
 * a typo like `4004`, a fraction — live here, where the status is a value the
 * READER interprets: without a conforming hint the error is served as a
 * masked `500`, exactly as an unserveable status always was.
 */
class OddStatusError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number) {
    super('bad status');
    this.name = 'OddStatusError';
    this.statusCode = statusCode;
  }
}

describe('errorHandler logging and pure status prediction', () => {
  for (const [error, status] of [
    [notFound('missing'), 404],
    [new Error('fault'), 500],
    ['fault', 500],
    [
      withHttpStatusHint(new Error('hint'), { status: 409, title: 'Conflict', detail: 'Conflict' }),
      409,
    ],
    ...[4004, NaN, 199, 600, 204, 205, 304, 404.5].map(
      (code) => [new OddStatusError(code), 500] as const,
    ),
  ] as const) {
    it(`predicts and serves ${status} for ${String(error)}`, async () => {
      const logger = new FakeLogger();
      const { ctx, responseSnapshot } = createFakeContext({
        services: new Map([[CAPABILITIES.LOGGER, logger]]),
      });
      await errorHandler()(ctx, () => {
        const responder = ctx.state.get(ERROR_RESPONDER_STATE_KEY) as IErrorResponder;
        expect(responder.statusFor?.(error)).toBe(status);
        expect(logger.calls).toEqual([]);
        throw error;
      });
      expect(responseSnapshot().status).toBe(status);
      const diagnostic = logger.calls.filter(
        (call) =>
          call.message !==
          'An error response carried an unserveable status; answering 500 instead.',
      );
      expect(diagnostic).toHaveLength(1);
      expect(diagnostic[0]?.level).toBe(status < 500 ? 'warn' : 'error');
      // Frames for a fault of the server only: a client repeats its mistakes.
      expect(typeof diagnostic[0]?.meta?.stack).toBe(
        status >= 500 && error instanceof Error ? 'string' : 'undefined',
      );
      expect(logger.calls.length).toBe(
        error instanceof HttpError && error.statusCode !== status ? 2 : 1,
      );
    });
  }

  // M130 audit: the message reached the log with a connection password in it,
  // while the same record's cause was masked by the logger's redaction.
  for (const [label, thrown, status] of [
    ['a 5xx driver error', new Error('connect failed: postgres://u:canary-pw@db/x'), 500],
    ['a 4xx HttpError', new HttpError(409, 'conflict at https://u:canary-pw@api.test/v1'), 409],
  ] as const) {
    it(`masks URL userinfo in the logged message for ${label}`, async () => {
      const logger = new FakeLogger();
      const { ctx } = createFakeContext({ services: new Map([[CAPABILITIES.LOGGER, logger]]) });
      await errorHandler()(ctx, () => {
        throw thrown;
      });
      expect(logger.calls).toHaveLength(1);
      expect(logger.calls[0]?.level).toBe(status < 500 ? 'warn' : 'error');
      expect(logger.calls[0]?.message).not.toContain('canary-pw');
      expect(logger.calls[0]?.message).toMatch(/:\/\/\*\*\*@(db|api\.test)/);
      expect(JSON.stringify(logger.calls[0]?.meta)).not.toContain('canary-pw');
    });
  }

  it('masks URL userinfo inside an aggregate cause', async () => {
    const logger = new FakeLogger();
    const { ctx } = createFakeContext({ services: new Map([[CAPABILITIES.LOGGER, logger]]) });
    const cause = new AggregateError(
      [new Error('replica down: postgres://u:canary-pw@replica/x')],
      'all replicas failed',
    );
    await errorHandler()(ctx, () => {
      throw new HttpError(503, 'unavailable', undefined, cause);
    });
    const meta = JSON.stringify(logger.calls[0]?.meta);
    expect(meta).toContain('postgres://***@replica/x');
    expect(meta).not.toContain('canary-pw');
  });

  it('masks URL userinfo in the runtime sink message', async () => {
    const records: Readonly<Record<string, unknown>>[] = [];
    const { ctx } = createFakeContext();
    ctx.services.register(CAPABILITIES.RUNTIME, {
      ...createRuntimeServices(),
      reportError: (record: Readonly<Record<string, unknown>>) => records.push(record),
    });
    await errorHandler()(ctx, () => {
      throw new Error('connect failed: postgres://u:canary-pw@db/x');
    });
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records[0])).not.toContain('canary-pw');
    expect(records[0]?.['error']).toBe('Error: connect failed: postgres://***@db/x');
  });

  // A failed response shape is a routing fact. The
  // log adds the route, the status and the ISSUE PATHS — never a field value
  // or a validator message.
  it('logs route, status and issue paths for a thrown ResponseSchemaError', async () => {
    const logger = new FakeLogger();
    const { ctx } = createFakeContext({ services: new Map([[CAPABILITIES.LOGGER, logger]]) });
    await errorHandler()(ctx, () => {
      throw new ResponseSchemaError('GET /me', 200, [
        { path: 'passwordHash', message: 'Required' },
      ]);
    });
    expect(logger.calls).toHaveLength(1);
    expect(logger.calls[0]?.meta).toMatchObject({
      route: 'GET /me',
      responseStatus: 200,
      issues: ['passwordHash'],
    });
    expect(JSON.stringify(logger.calls[0]?.meta)).not.toContain('Required');
  });

  it('reads the failure from the cause of the normalized error', async () => {
    const logger = new FakeLogger();
    const { ctx } = createFakeContext({ services: new Map([[CAPABILITIES.LOGGER, logger]]) });
    await errorHandler()(ctx, () => {
      // A plain Error is normalized into a masked 500 whose cause is the raw
      // throw — the ResponseSchemaError arrives here, not as `error` itself.
      throw new ResponseSchemaError('POST /users', 201, [{ path: 'profile.name', message: 'x' }]);
    });
    expect(logger.calls[0]?.meta).toMatchObject({
      route: 'POST /users',
      responseStatus: 201,
      issues: ['profile.name'],
    });
  });

  it('carries the same facts into the runtime sink', async () => {
    const records: Readonly<Record<string, unknown>>[] = [];
    const { ctx } = createFakeContext();
    ctx.services.register(CAPABILITIES.RUNTIME, {
      ...createRuntimeServices(),
      reportError: (record: Readonly<Record<string, unknown>>) => records.push(record),
    });
    await errorHandler()(ctx, () => {
      throw new ResponseSchemaError('GET /me', 200, [{ path: 'passwordHash', message: 'x' }]);
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      route: 'GET /me',
      responseStatus: 200,
      issues: ['passwordHash'],
    });
    expect(JSON.stringify(records[0])).not.toContain('passwordHash:');
  });

  it('adds nothing to the log for other errors', async () => {
    const logger = new FakeLogger();
    const { ctx } = createFakeContext({ services: new Map([[CAPABILITIES.LOGGER, logger]]) });
    await errorHandler()(ctx, () => {
      throw new Error('plain failure');
    });
    expect(logger.calls).toHaveLength(1);
    expect(logger.calls[0]?.meta).not.toHaveProperty('route');
    expect(logger.calls[0]?.meta).not.toHaveProperty('issues');
  });

  for (const withLogger of [false, true]) {
    for (const status of [404, 500]) {
      it(`sink is exclusive to no-logger 5xx (${withLogger}, ${status})`, async () => {
        const records: Readonly<Record<string, unknown>>[] = [];
        const { ctx } = createFakeContext();
        ctx.services.register(CAPABILITIES.RUNTIME, {
          ...createRuntimeServices(),
          reportError: (record: Readonly<Record<string, unknown>>) => records.push(record),
        });
        if (withLogger) ctx.services.register(CAPABILITIES.LOGGER, new FakeLogger());
        await errorHandler()(ctx, () => {
          throw new HttpError(status, 'diagnostic');
        });
        expect(records).toHaveLength(!withLogger && status === 500 ? 1 : 0);
        if (records.length)
          expect(records[0]).toMatchObject({
            level: 'error',
            error: expect.stringContaining('diagnostic'),
            status: 500,
            requestId: ctx.id,
            method: 'GET',
            path: '/',
          });
      });
    }
  }

  describe('the cause of a client error is logged without its stacks', () => {
    /** A cause chain three levels deep, with an aggregate in the middle, each carrying a stack. */
    function deepCause(): Error {
      const root = Object.assign(new Error('root refused'), { code: 'ECONNREFUSED' });
      const members = new AggregateError([new Error('member one')], 'members', { cause: root });
      return new Error('driver said no', { cause: members });
    }

    it('drops every stack below 500, at every depth and inside the aggregate, keeping the rest', async () => {
      const logger = new FakeLogger();
      const { ctx, responseSnapshot } = createFakeContext({
        services: new Map([[CAPABILITIES.LOGGER, logger]]),
      });
      await errorHandler()(ctx, () => {
        throw new HttpError(406, 'not acceptable', undefined, deepCause());
      });
      expect(responseSnapshot().status).toBe(406);
      expect(logger.calls).toHaveLength(1);
      expect(logger.calls[0]?.level).toBe('warn');
      const meta = logger.calls[0]?.meta as { status: number; cause: Record<string, unknown> };
      expect(meta.status).toBe(406);
      // Before, this one line carried three stacks — about 2 KiB per 406.
      expect(JSON.stringify(meta.cause)).not.toContain('stack');
      expect(meta.cause).toMatchObject({
        name: 'Error',
        message: 'driver said no',
        cause: {
          name: 'AggregateError',
          message: 'members',
          errors: [{ name: 'Error', message: 'member one' }],
          cause: { name: 'Error', message: 'root refused', classifiers: { code: 'ECONNREFUSED' } },
        },
      });
    });

    it('keeps the count of aggregate members the serializer left out', async () => {
      const logger = new FakeLogger();
      const { ctx } = createFakeContext({ services: new Map([[CAPABILITIES.LOGGER, logger]]) });
      const members = Array.from({ length: 10 }, (_, i) => new Error(`member ${i}`));
      await errorHandler()(ctx, () => {
        throw new HttpError(406, 'refused', undefined, new AggregateError(members, 'all refused'));
      });
      const cause = (logger.calls[0]?.meta as { cause: Record<string, unknown> }).cause;
      expect(cause['errors']).toHaveLength(8);
      expect(cause['omittedErrorCount']).toBe(2);
      expect(JSON.stringify(cause)).not.toContain('stack');
    });

    it('keeps every stack at 500 or more', async () => {
      const logger = new FakeLogger();
      const { ctx } = createFakeContext({ services: new Map([[CAPABILITIES.LOGGER, logger]]) });
      await errorHandler()(ctx, () => {
        throw new HttpError(503, 'unavailable', undefined, deepCause());
      });
      expect(logger.calls).toHaveLength(1);
      expect(logger.calls[0]?.level).toBe('error');
      const cause = (logger.calls[0]?.meta as { cause: Record<string, unknown> }).cause;
      expect(typeof cause['stack']).toBe('string');
      expect(typeof (cause['cause'] as Record<string, unknown>)['stack']).toBe('string');
      const member = (
        (cause['cause'] as Record<string, unknown>)['errors'] as Record<string, unknown>[]
      )[0];
      expect(typeof member['stack']).toBe('string');
    });

    it('logs a client error that has no cause with its request alone', async () => {
      const logger = new FakeLogger();
      const { ctx } = createFakeContext({ services: new Map([[CAPABILITIES.LOGGER, logger]]) });
      await errorHandler()(ctx, () => {
        throw notFound('missing');
      });
      expect(logger.calls).toHaveLength(1);
      expect(logger.calls[0]?.meta).toEqual({
        requestId: ctx.id,
        method: 'GET',
        path: '/',
        status: 404,
        error: expect.stringContaining('missing'),
        classifiers: { statusCode: 404 },
      });
    });
  });
});

it('M131b 3.4 serves and logs RequestBodyReadError safely at warn', async () => {
  const { RequestBodyReadError } = await import('@setu-ts/runtime');
  const logger = new FakeLogger();
  const { ctx, responseSnapshot } = createFakeContext({
    services: new Map([[CAPABILITIES.LOGGER, logger]]),
  });
  await errorHandler()(ctx, () => {
    throw new RequestBodyReadError(new Error('CANARY request data'));
  });
  expect(responseSnapshot().status).toBe(400);
  expect(String(responseSnapshot().body)).not.toContain('CANARY');
  expect(logger.calls).toHaveLength(1);
  expect(logger.calls[0]?.level).toBe('warn');
  expect(JSON.stringify(logger.calls)).not.toContain('CANARY');
});

describe('a client that left before the answer', () => {
  it('logs info with 499 for its own abort, and the answer is unchanged', async () => {
    const logger = new FakeLogger();
    const client = new AbortController();
    client.abort(new Error('gone'));
    const { ctx, responseSnapshot } = createFakeContext({
      services: new Map([[CAPABILITIES.LOGGER, logger]]),
      request: { signal: client.signal },
    });
    await errorHandler()(ctx, () => {
      throw client.signal.reason;
    });
    expect(responseSnapshot().status).toBe(500);
    expect(logger.calls).toHaveLength(1);
    expect(logger.calls[0]?.level).toBe('info');
    expect(logger.calls[0]?.meta?.status).toBe(499);
  });

  it('logs an error line with 500 for a disk error after the client left (control)', async () => {
    const logger = new FakeLogger();
    const client = new AbortController();
    client.abort(new Error('gone'));
    const { ctx } = createFakeContext({
      services: new Map([[CAPABILITIES.LOGGER, logger]]),
      request: { signal: client.signal },
    });
    await errorHandler()(ctx, () => {
      throw new Error('disk full');
    });
    expect(logger.calls).toHaveLength(1);
    expect(logger.calls[0]?.level).toBe('error');
    expect(logger.calls[0]?.meta?.status).toBe(500);
  });

  it('writes nothing for its abort without a logger', async () => {
    const records: Readonly<Record<string, unknown>>[] = [];
    const client = new AbortController();
    client.abort(new Error('gone'));
    const { ctx } = createFakeContext({
      request: { signal: client.signal },
    });
    ctx.services.register(CAPABILITIES.RUNTIME, {
      ...createRuntimeServices(),
      reportError: (record: Readonly<Record<string, unknown>>) => records.push(record),
    });
    await errorHandler()(ctx, () => {
      throw client.signal.reason;
    });
    expect(records).toEqual([]);
  });
});

/**
 * The fields of an error line: the request, its trace, the error, and no
 * credential or client-side stack.
 */
import { describe, expect, it } from 'vitest';
import {
  requestErrorFields,
  requestTraceFields,
  ResponseSchemaError,
  TELEMETRY_SPAN_KEY,
} from '../../src/index.ts';
import type { IRequestContext } from '../../src/index.ts';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN = '00f067aa0ba902b7';

function context(span?: unknown): IRequestContext {
  return {
    id: 'req-1',
    request: { method: 'GET', path: '/orders/1' },
    state: new Map(span === undefined ? [] : [[TELEMETRY_SPAN_KEY, span]]),
  } as unknown as IRequestContext;
}

const spanOf = (traceId: string, spanId: string): unknown => ({
  spanContext: () => ({ traceId, spanId, traceFlags: 1 }),
});

describe('requestErrorFields', () => {
  it('names the request, its trace and the error, with the stack of a server fault', () => {
    const error = new Error('no answer', {
      cause: Object.assign(new Error('refused postgres://app:hunter2@db/x'), {
        code: 'ECONNREFUSED',
      }),
    });
    const fields = requestErrorFields(context(spanOf(TRACE, SPAN)), error, 503);
    expect(fields).toMatchObject({
      requestId: 'req-1',
      method: 'GET',
      path: '/orders/1',
      status: 503,
      trace_id: TRACE,
      span_id: SPAN,
      stack: expect.stringContaining('no answer'),
      cause: { classifiers: { code: 'ECONNREFUSED' } },
    });
    expect(fields.error).toContain('no answer');
    expect(fields).not.toHaveProperty('message');
    expect(fields).not.toHaveProperty('name');
    expect(JSON.stringify(fields)).not.toContain('hunter2');
  });

  it('masks the credentials of an address inside the path', () => {
    const ctx = context();
    const path = '/proxy/https://app:hunter2@example.com/x';
    const fields = requestErrorFields(
      { ...ctx, request: { ...ctx.request, path } } as IRequestContext,
      new Error('no answer'),
      502,
    );
    expect(fields.path).toContain('example.com/x');
    expect(fields.path).not.toContain('hunter2');
  });

  it("leaves the stacks out for a client's mistake, at every depth", () => {
    const error = new Error('bad input', { cause: new Error('inner') });
    const fields = requestErrorFields(context(), error, 400);
    expect(JSON.stringify(fields)).not.toContain('"stack"');
    expect(fields.cause).toMatchObject({ message: 'inner' });
  });

  it('keeps the rest of a cause for a client mistake: its code, its members and their count', () => {
    const members = Array.from({ length: 10 }, (_, i) =>
      Object.assign(new Error(`member ${i}`), { code: 'ECONNREFUSED' }),
    );
    const error = new Error('bad input', { cause: new AggregateError(members, 'all refused') });
    const fields = requestErrorFields(context(), error, 400);
    expect(JSON.stringify(fields)).not.toContain('"stack"');
    expect(fields.cause).toMatchObject({ message: 'all refused', omittedErrorCount: 2 });
    const { errors } = fields.cause as { errors: unknown[] };
    expect(errors).toHaveLength(8);
    expect(errors[0]).toEqual({
      name: 'Error',
      message: 'member 0',
      classifiers: { code: 'ECONNREFUSED' },
    });
  });

  it('adds where an answer did not match its schema, and no value of it', () => {
    const error = new ResponseSchemaError('GET /orders', 200, [
      { path: ['total'], message: 'expected number, got "secret-value"' },
    ] as never);
    const fields = requestErrorFields(context(), error, 500);
    expect(fields).toMatchObject({
      route: 'GET /orders',
      responseStatus: 200,
      issues: [['total']],
    });
  });

  it('describes a thrown value that is not an error', () => {
    expect(requestErrorFields(context(), 'plain text', 500).error).toContain('plain text');
  });
});

describe('requestTraceFields', () => {
  const broken = {
    spanContext: () => {
      throw new Error('closed');
    },
  };
  const none: readonly (readonly [string, unknown])[] = [
    ['no telemetry', undefined],
    ['a span that records nothing', spanOf('0'.repeat(32), '0'.repeat(16))],
    ['a span that fails', broken],
  ];
  for (const [name, span] of none) {
    it(`has no fields for ${name}`, () => {
      expect(requestTraceFields(context(span))).toEqual({});
    });
  }
});

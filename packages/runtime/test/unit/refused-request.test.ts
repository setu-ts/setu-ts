import { RequestError } from '@hono/node-server';
import { describe, expect, it } from 'vitest';
import {
  createRefusalHandler,
  createServeErrorHandler,
} from '../../src/adapters/shared/refused-request.ts';

type LogRecord = Readonly<Record<string, unknown>>;

describe('createRefusalHandler', () => {
  it('answers a fixed problem document with its own headers', async () => {
    const response = createRefusalHandler(undefined)(new RequestError('Backslash in request path'));

    expect(response.status).toBe(400);
    expect(Object.fromEntries(response.headers)).toEqual({
      'content-type': 'application/problem+json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    expect(await response.json()).toEqual({
      type: 'about:blank',
      title: 'Bad Request',
      status: 400,
      detail: 'The request target or host is not valid.',
    });
  });

  it("logs the library's own reason, and no text it copied from another error", () => {
    const records: LogRecord[] = [];
    const handle = createRefusalHandler((record) => records.push(record));
    const cause = new Error('private-canary');

    handle(new RequestError('Encoded dot segment in request path'));
    handle(new RequestError('Invalid absolute URL', { cause }));
    handle(new RequestError(cause.message, { cause }));

    expect(records).toEqual(
      ['Encoded dot segment in request path', 'Invalid absolute URL', 'Invalid request'].map(
        (reason) => ({
          level: 'warn',
          msg: 'Request refused before routing',
          statusCode: 400,
          reason,
        }),
      ),
    );
  });

  it('still answers when the reporter throws', () => {
    const handle = createRefusalHandler(() => {
      throw new Error('sink down');
    });
    expect(handle(new RequestError('Invalid URL')).status).toBe(400);
  });
});

describe('createServeErrorHandler', () => {
  class TimeoutError extends Error {}

  it('hands a refusal to the refusal handler', () => {
    const refusal = new RequestError('Invalid URL');
    const seen: Error[] = [];
    const answer = new Response(null, { status: 400 });
    const handle = createServeErrorHandler(RequestError, (error) => {
      seen.push(error);
      return answer;
    });

    expect(handle(refusal)).toBe(answer);
    expect(seen).toEqual([refusal]);
  });

  for (const [name, error, status] of [
    ['a TimeoutError by name', Object.assign(new Error('late'), { name: 'TimeoutError' }), 504],
    ['a TimeoutError by class', new TimeoutError('late'), 504],
    ['another error', new Error('private-canary'), 500],
    [
      'an application error that shares the refusal name',
      Object.assign(new Error('private-canary'), { name: 'RequestError' }),
      500,
    ],
    ['a thrown value that is no error', 'private-canary', 500],
  ] as const) {
    it(`keeps the library's empty ${status} for ${name}`, async () => {
      const refused: Error[] = [];
      const response = createServeErrorHandler(RequestError, (refusal) => {
        refused.push(refusal);
        return new Response(null, { status: 400 });
      })(error);

      expect(response.status).toBe(status);
      expect(await response.text()).toBe('');
      expect(refused).toEqual([]);
    });
  }
});

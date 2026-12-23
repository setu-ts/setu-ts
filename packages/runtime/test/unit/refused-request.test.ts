import { describe, expect, it } from 'vitest';
import { createServeErrorHandler } from '../../src/adapters/node/refused-request.ts';

type Record_ = Readonly<Record<string, unknown>>;

function requestError(message: string, options?: ErrorOptions): Error {
  return Object.assign(new Error(message, options), { name: 'RequestError' });
}

describe('createServeErrorHandler', () => {
  it('answers a refused request with a fixed problem document and its own headers', async () => {
    const response = createServeErrorHandler(undefined)(requestError('Backslash in request path'));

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

  it("logs the library's own reason, and no text it took from another error", () => {
    const records: Record_[] = [];
    const handle = createServeErrorHandler((record) => records.push(record));

    handle(requestError('Encoded dot segment in request path'));
    handle(requestError('"private-canary" is invalid', { cause: new Error('private-canary') }));

    expect(records).toEqual([
      {
        level: 'warn',
        msg: 'Request refused before routing',
        statusCode: 400,
        reason: 'Encoded dot segment in request path',
      },
      {
        level: 'warn',
        msg: 'Request refused before routing',
        statusCode: 400,
        reason: 'Invalid request',
      },
    ]);
  });

  it('still answers when the reporter throws', () => {
    const handle = createServeErrorHandler(() => {
      throw new Error('sink down');
    });
    expect(handle(requestError('Invalid URL')).status).toBe(400);
  });

  class TimeoutError extends Error {}
  for (const [name, error, status] of [
    ['a TimeoutError by name', Object.assign(new Error('late'), { name: 'TimeoutError' }), 504],
    ['a TimeoutError by class', new TimeoutError('late'), 504],
    ['another error', new Error('private-canary'), 500],
    ['a thrown value that is no error', 'private-canary', 500],
  ] as const) {
    it(`keeps the library's empty ${status} for ${name}, unreported`, async () => {
      const records: Record_[] = [];
      const response = createServeErrorHandler((record) => records.push(record))(error);

      expect(response.status).toBe(status);
      expect(await response.text()).toBe('');
      expect(records).toEqual([]);
    });
  }
});

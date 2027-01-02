import { describe, expect, it } from 'vitest';
import { withHttpStatusHint } from '@setu-ts/common';
import { errorLabel, errorLabelWithStatus } from '../../src/log/error-label.ts';
import { UnitOfWorkUnavailableError } from '../../src/loop/unit-of-work-unavailable.ts';

describe('errorLabel', () => {
  it('names an error by its string name and anything else by its type', () => {
    class QuotaExceededError extends Error {
      override name = 'QuotaExceededError';
    }
    expect(errorLabel(new QuotaExceededError('secret'))).toBe('QuotaExceededError');
    expect(errorLabel('secret string')).toBe('string');
    expect(errorLabel(undefined)).toBe('undefined');
    expect(errorLabel(Object.assign(new Error('x'), { name: { leaked: 'secret' } }))).toBe(
      'object',
    );
  });

  it('reads name once, so a stateful getter cannot pass a check and log a different value', () => {
    let reads = 0;
    const error = new Error('x');
    Object.defineProperty(error, 'name', {
      get: () => (++reads === 1 ? 'Error' : { leaked: 'secret' }),
    });
    expect(errorLabel(error)).toBe('Error');
    expect(reads).toBe(1);
  });

  it('labels an error whose name getter throws without throwing', () => {
    const error = new Error('x');
    Object.defineProperty(error, 'name', {
      get: () => {
        throw new Error('boom');
      },
    });
    expect(errorLabel(error)).toBe('object');
  });
});

describe('errorLabelWithStatus', () => {
  it('adds reason only for a UnitOfWorkUnavailableError', () => {
    const error = new UnitOfWorkUnavailableError('act', 'demo');
    expect(errorLabelWithStatus(error)).toEqual({
      error: 'UnitOfWorkUnavailableError',
      reason: `agent-runs-plugin: tool 'act' has no transaction. Add 'act' to 'transactionalTools' of definition 'demo' to use 'call.unitOfWork'.`,
    });
    expect(errorLabelWithStatus(new Error('secret'))).toEqual({ error: 'Error' });
    expect(errorLabelWithStatus('secret')).toEqual({ error: 'string' });
  });

  it('logs the whole-number status a provider error carries on statusCode', () => {
    class APICallError extends Error {
      override name = 'AI_APICallError';
      constructor(
        message: string,
        readonly statusCode: number,
      ) {
        super(message);
      }
    }
    expect(errorLabelWithStatus(new APICallError('x', 401))).toEqual({
      error: 'AI_APICallError',
      status: 401,
    });
    expect(errorLabelWithStatus(new APICallError('x', 503))).toEqual({
      error: 'AI_APICallError',
      status: 503,
    });
  });

  it('logs the status of the last failed attempt of a retry error', () => {
    class APICallError extends Error {
      override name = 'AI_APICallError';
      constructor(readonly statusCode: number) {
        super('x');
      }
    }
    class RetryError extends Error {
      override name = 'AI_RetryError';
      constructor(readonly lastError: Error) {
        super('x');
      }
    }
    expect(errorLabelWithStatus(new RetryError(new APICallError(404)))).toEqual({
      error: 'AI_RetryError',
      status: 404,
    });
    // A non-object `lastError` carries no status.
    expect(errorLabelWithStatus(Object.assign(new Error('x'), { lastError: 'secret' }))).toEqual({
      error: 'Error',
    });
  });

  it('keeps only a whole-number status from 400 to 599 read from statusCode', () => {
    expect(errorLabelWithStatus(Object.assign(new Error('x'), { statusCode: 302 }))).toEqual({
      error: 'Error',
    });
    expect(errorLabelWithStatus(Object.assign(new Error('x'), { statusCode: 404.5 }))).toEqual({
      error: 'Error',
    });
    expect(errorLabelWithStatus(Object.assign(new Error('x'), { statusCode: 600 }))).toEqual({
      error: 'Error',
    });
    expect(errorLabelWithStatus(Object.assign(new Error('x'), { statusCode: '401' }))).toEqual({
      error: 'Error',
    });
  });

  it('keeps the status hint above statusCode and logs nothing else of the error', () => {
    const error = Object.assign(new Error('x'), { statusCode: 500 });
    expect(
      errorLabelWithStatus(
        withHttpStatusHint(error, { status: 429, title: 'Too Many Requests', detail: 'x' }),
      ),
    ).toEqual({ error: 'Error', status: 429 });
  });

  it('labels an error whose statusCode getter throws without throwing', () => {
    const error = new Error('x');
    Object.defineProperty(error, 'statusCode', {
      get: () => {
        throw new Error('boom');
      },
    });
    expect(errorLabelWithStatus(error)).toEqual({ error: 'Error' });
  });

  it('labels a hostile Proxy without throwing', () => {
    const trap = new Proxy(
      {},
      {
        getPrototypeOf: () => {
          throw new Error('boom');
        },
      },
    );
    expect(errorLabelWithStatus(trap)).toEqual({ error: 'object' });
  });
});

describe('errorLabel with a hostile Proxy', () => {
  it('labels a revoked Proxy and a throwing getPrototypeOf trap without throwing', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(errorLabel(proxy)).toBe('object');
    const trap = new Proxy(
      {},
      {
        getPrototypeOf: () => {
          throw new Error('boom');
        },
      },
    );
    expect(errorLabel(trap)).toBe('object');
  });
});

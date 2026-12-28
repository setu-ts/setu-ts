/**
 * Unit — the TOTP store fault classifier.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import {
  BackendOutcomeUnknownError,
  BackendUnavailableError,
  httpStatusHintOf,
  retryHintOf,
  withRetryHint,
  withHttpStatusHint,
} from '@setu-ts/common';

import { storeFault, callStore } from '../../src/utils/store-fault.ts';

const SOURCE = 'test-plugin: store';

/** The connection-refused shape a Redis driver throws. */
function connectionRefused(): Error {
  return Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), { code: 'ECONNREFUSED' });
}

/** An `HttpError`-shaped error carrying `statusCode` and an optional cause. */
function shapedHttpError(statusCode: unknown, cause?: unknown): Error {
  return Object.assign(new Error('HttpError'), {
    name: 'HttpError',
    statusCode,
    ...(cause === undefined ? {} : { cause }),
  });
}

describe('storeFault', () => {
  it('keeps the driver retry refusal when wrapping a store fault', () => {
    const original = withRetryHint(connectionRefused(), { retryable: false });
    expect(retryHintOf(storeFault(original, SOURCE))).toEqual({ retryable: false });
  });

  it('turns a connection refusal into a 503 keeping the original as cause', () => {
    const original = connectionRefused();
    const fault = storeFault(original, SOURCE);
    expect(fault).toBeInstanceOf(BackendUnavailableError);
    expect(httpStatusHintOf(fault)?.status).toBe(503);
    expect((fault as Error).cause).toBe(original);
  });

  it('turns a timeout into a 504 keeping the original as cause', () => {
    const original = new Error('Command timed out');
    const fault = storeFault(original, SOURCE);
    expect(fault).toBeInstanceOf(BackendOutcomeUnknownError);
    expect(httpStatusHintOf(fault)?.status).toBe(504);
    expect((fault as Error).cause).toBe(original);
  });

  it('keeps an error that carries its own status hint', () => {
    const original = withHttpStatusHint(
      Object.assign(new Error('outer'), { cause: connectionRefused() }),
      { status: 400, title: 'Bad Request', detail: 'bad input' },
    );
    expect(storeFault(original, SOURCE)).toBe(original);
  });

  it('keeps a renamed subclass of HttpError with its own status', () => {
    class HttpError extends Error {
      override name = 'HttpError';
      readonly statusCode = 502;
    }
    class PaymentDown extends HttpError {
      override name = 'PaymentDown';
    }
    const original = Object.assign(new PaymentDown('billing is down'), {
      cause: connectionRefused(),
    });
    expect(storeFault(original, SOURCE)).toBe(original);
  });

  it.each<[string, PropertyDescriptor]>([
    ['is null', { value: null }],
    [
      'throws when read',
      {
        get() {
          throw new Error('unreadable');
        },
      },
    ],
  ])('classifies an error whose prototype constructor %s', (_name, constructor) => {
    const original = connectionRefused();
    Object.setPrototypeOf(original, Object.create(Error.prototype, { constructor }));
    expect(storeFault(original, SOURCE)).toBeInstanceOf(BackendUnavailableError);
  });

  it('wraps an error that only carries a statusCode field', () => {
    const original = Object.assign(connectionRefused(), { statusCode: 502 });
    expect(storeFault(original, SOURCE)).toBeInstanceOf(BackendUnavailableError);
  });

  it.each([[400], [502], [599]])('keeps an HttpError-shaped error with status %i', (statusCode) => {
    const original = shapedHttpError(statusCode, connectionRefused());
    expect(storeFault(original, SOURCE)).toBe(original);
  });

  it.each([
    ['200', 200],
    ['399', 399],
    ['600', 600],
    ['fractional', 502.5],
    ['text', '502'],
    ['missing', undefined],
  ])('does not treat an HttpError with status %s as shaped', (_name, statusCode) => {
    const original = shapedHttpError(statusCode, connectionRefused());
    expect(storeFault(original, SOURCE)).toBeInstanceOf(BackendUnavailableError);
  });

  it('returns an unknown error as the same reference', () => {
    const original = new Error('something else');
    expect(storeFault(original, SOURCE)).toBe(original);
  });

  it('returns a non-Error value unchanged', () => {
    expect(storeFault('boom', SOURCE)).toBe('boom');
    expect(storeFault(null, SOURCE)).toBe(null);
    expect(storeFault(42, SOURCE)).toBe(42);
  });
});

describe('callStore', () => {
  it('returns the answer of the call', async () => {
    await expect(callStore(SOURCE, () => 42)).resolves.toBe(42);
    await expect(callStore(SOURCE, () => Promise.resolve('answered'))).resolves.toBe('answered');
  });

  it('classifies a rejection the way storeFault does', async () => {
    const original = connectionRefused();
    const fault = await callStore(SOURCE, () => Promise.reject(original)).then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(fault).toBeInstanceOf(BackendUnavailableError);
    expect(httpStatusHintOf(fault)?.status).toBe(503);
    expect((fault as Error).cause).toBe(original);
  });

  it('classifies a synchronous throw the way storeFault does', async () => {
    const original = new Error('Command timed out');
    const fault = await callStore(SOURCE, () => {
      throw original;
    }).then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(fault).toBeInstanceOf(BackendOutcomeUnknownError);
    expect(httpStatusHintOf(fault)?.status).toBe(504);
    expect((fault as Error).cause).toBe(original);
  });

  it('keeps an unrecognised synchronous throw as the same reference', async () => {
    const original = new Error('constraint broken');
    await expect(
      callStore(SOURCE, () => {
        throw original;
      }),
    ).rejects.toBe(original);
  });
});

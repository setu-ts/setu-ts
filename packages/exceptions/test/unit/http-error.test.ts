/**
 * Unit tests for `HttpError`.
 *
 * Covers construction, property assignment, cause chaining via ES2022
 * `Error.cause`, the `name` field, `instanceof`, and the `from()` factory.
 */
import { describe, expect, it } from 'vitest';

import { HTTP_STATUS_HINT, httpStatusHintOf, withHttpStatusHint } from '@setu-ts/common';
import type { HttpStatusHint } from '@setu-ts/common';
import { HttpError } from '../../src/errors/http-error.ts';
import {
  badRequest,
  conflict,
  forbidden,
  internalServerError,
  notFound,
  notImplemented,
  payloadTooLarge,
  serviceUnavailable,
  tooManyRequests,
  unauthorized,
  unsupportedMediaType,
  validationError,
} from '../../src/errors/exceptions.ts';

describe('HttpError', () => {
  describe('construction', () => {
    it('sets statusCode, message, and name', () => {
      const err = new HttpError(404, 'Not Found');
      expect(err.statusCode).toBe(404);
      expect(err.message).toBe('Not Found');
      expect(err.name).toBe('HttpError');
    });

    it('omits details when not provided (exactOptionalPropertyTypes)', () => {
      const err = new HttpError(400, 'Bad Request');
      expect('details' in err).toBe(false);
      expect(err.details).toBeUndefined();
    });

    it('sets details when provided', () => {
      const details = { field: 'email', issue: 'required' };
      const err = new HttpError(422, 'Validation failed', details);
      expect(err.details).toEqual(details);
    });

    it('omits cause when not provided', () => {
      const err = new HttpError(500, 'Server error');
      expect(err.cause).toBeUndefined();
    });

    it('forwards cause to the ES2022 Error cause chain', () => {
      const original = new Error('database down');
      const err = new HttpError(500, 'Server error', undefined, original);
      expect(err.cause).toBe(original);
    });

    it('accepts both details and cause', () => {
      const original = new TypeError('bad type');
      const details = { hint: 'expected string' };
      const err = new HttpError(400, 'Bad input', details, original);
      expect(err.details).toEqual(details);
      expect(err.cause).toBe(original);
    });
  });

  describe('inheritance', () => {
    it('is an instance of Error', () => {
      const err = new HttpError(404, 'Not Found');
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(HttpError);
    });

    it('has a stack trace', () => {
      const err = new HttpError(500, 'boom');
      expect(typeof err.stack).toBe('string');
      expect(err.stack).toContain('HttpError');
    });
  });

  describe('from()', () => {
    it('creates an HttpError from an HttpErrorInit object', () => {
      const original = new Error('root cause');
      const err = HttpError.from({
        statusCode: 500,
        message: 'wrapped',
        details: { retry: true },
        cause: original,
      });
      expect(err.statusCode).toBe(500);
      expect(err.message).toBe('wrapped');
      expect(err.details).toEqual({ retry: true });
      expect(err.cause).toBe(original);
    });

    it('omits details and cause when absent', () => {
      const err = HttpError.from({ statusCode: 404, message: 'gone' });
      expect(err.details).toBeUndefined();
      expect(err.cause).toBeUndefined();
    });
  });
});

describe('HttpError status hint', () => {
  // Each 4xx factory → the hint a package that cannot import this one reads.
  const BRANDED: ReadonlyArray<[HttpError, number, string]> = [
    [badRequest('bad'), 400, 'Bad Request'],
    [unauthorized('who'), 401, 'Unauthorized'],
    [forbidden('no'), 403, 'Forbidden'],
    [notFound('gone'), 404, 'Not Found'],
    [conflict('clash'), 409, 'Conflict'],
    [payloadTooLarge('too big'), 413, 'Payload Too Large'],
    [unsupportedMediaType('wrong type'), 415, 'Unsupported Media Type'],
    [validationError([{ field: 'a', message: 'required' }], 'invalid'), 400, 'Bad Request'],
    [tooManyRequests('slow down'), 429, 'Too Many Requests'],
    [new HttpError(418, 'teapot'), 418, 'Error'],
  ];

  for (const [error, status, title] of BRANDED) {
    it(`brands a ${status} with its status, title and message`, () => {
      expect(httpStatusHintOf(error)).toEqual({ status, title, detail: error.message });
    });
  }

  // A hint promises a caller-safe detail; a server fault's message does not.
  const UNBRANDED: readonly HttpError[] = [
    internalServerError('db password=x'),
    notImplemented('later'),
    serviceUnavailable('down'),
    new HttpError(502, 'upstream'),
  ];

  for (const error of UNBRANDED) {
    it(`does not brand a ${error.statusCode}`, () => {
      expect(httpStatusHintOf(error)).toBeUndefined();
    });
  }

  it('keeps the brand out of enumeration and serialization', () => {
    const error = notFound('gone');
    expect(Object.getOwnPropertyDescriptor(error, HTTP_STATUS_HINT)?.enumerable).toBe(false);
    expect(JSON.stringify(error)).not.toContain('Not Found');
  });
});

/**
 * A second library's error class: it carries a `statusCode` like an
 * `HttpError` would, but the framework brands nothing it did not build. The
 * odd values an `HttpError` no longer accepts — a typo like `4004`, a
 * redirect, a fraction — live here, where handling them is the READER's
 * business (a foreign error with a conforming hint is served as hinted; an
 * odd hint is treated as absent, which `status-hint.test.ts` pins).
 */
class ForeignStatusError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'ForeignStatusError';
    this.statusCode = statusCode;
  }
}

describe('a foreign error class carrying a status', () => {
  for (const status of [4004, 302, 400.5]) {
    it(`is not branded on its own for ${String(status)}`, () => {
      expect(httpStatusHintOf(new ForeignStatusError(status, 'odd'))).toBeUndefined();
    });
  }

  it('is served as hinted when its brand conforms', () => {
    // The reader, not the constructor, decides what a foreign error means: a
    // conforming hint is read from any error the reader is given.
    const hint: HttpStatusHint = { status: 501, title: 'Not Implemented', detail: 'D' };
    const branded = withHttpStatusHint(new ForeignStatusError(500, 'fault'), hint);
    expect(httpStatusHintOf(branded)).toEqual(hint);
  });
});

describe('HttpError refuses a status that is not a whole number from 400 to 599', () => {
  const REFUSED: readonly number[] = [
    0,
    -1,
    302,
    399,
    600,
    999,
    400.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ];

  for (const status of REFUSED) {
    it(`refuses ${String(status)} with the documented RangeError`, () => {
      expect(() => new HttpError(status, 'nope')).toThrow(RangeError);
      expect(() => new HttpError(status, 'nope')).toThrow(
        'HttpError status must be a whole number from 400 to 599.',
      );
    });

    it(`HttpError.from refuses ${String(status)} too`, () => {
      expect(() => HttpError.from({ statusCode: status, message: 'nope' })).toThrow(RangeError);
    });
  }

  it('constructs at both boundaries', () => {
    expect(new HttpError(400, 'floor').statusCode).toBe(400);
    expect(new HttpError(599, 'ceiling').statusCode).toBe(599);
  });

  it('leaves odd HINT values from other errors to the reader, as before', () => {
    // The hint mechanism, not the constructor, decides what a foreign value
    // means: a hint carrying an odd status is treated as absent, which the
    // status-hint tests pin against the handler and the kernel fallback.
    const hint: HttpStatusHint = {
      status: 4004,
      title: 'Not Found',
      detail: 'D',
    };
    const branded = httpStatusHintOf(
      withHttpStatusHint(new ForeignStatusError(4004, 'typo'), hint),
    );
    expect(branded).toBeUndefined();
  });
});

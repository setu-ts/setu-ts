/**
 * `SerializationConflictError`: what its producer reads and what the client
 * receives, for both reasons.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import {
  DATABASE_PROBLEM_TYPES,
  httpStatusHintOf,
  SerializationConflictError,
} from '../../src/index.ts';

describe('SerializationConflictError', () => {
  it('answers 409 with a detail that promises nothing about the request', () => {
    const cause = new Error('driver');
    const error = new SerializationConflictError('row 7 lost the race', { cause });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('SerializationConflictError');
    expect(error.message).toBe('row 7 lost the race');
    expect(error.cause).toBe(cause);
    expect(error.reason).toBe('write-conflict');
    expect(httpStatusHintOf(error)).toEqual({
      status: 409,
      title: 'Conflict',
      detail: 'The write conflicted with a concurrent transaction.',
      problem: DATABASE_PROBLEM_TYPES['write-conflict'],
    });
  });

  it('selects the lock-timeout problem type by its reason', () => {
    const error = new SerializationConflictError('no lock', { reason: 'lock-timeout' });
    expect(error.reason).toBe('lock-timeout');
    expect(httpStatusHintOf(error)).toMatchObject({
      detail: 'The write conflicted with a concurrent transaction.',
      problem: DATABASE_PROBLEM_TYPES['lock-timeout'],
    });
  });
});

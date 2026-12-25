/**
 * `EntityNotFoundError`: what its producer reads and what the client receives.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { EntityNotFoundError, httpStatusHintOf } from '../../src/index.ts';

describe('EntityNotFoundError', () => {
  it('answers 404 with a fixed detail and keeps the entity for the producer', () => {
    const error = new EntityNotFoundError('No Account row matches the update.', {
      entity: 'Account',
    });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('EntityNotFoundError');
    expect(error.message).toBe('No Account row matches the update.');
    expect(error.entity).toBe('Account');
    expect(httpStatusHintOf(error)).toEqual({
      status: 404,
      title: 'Not Found',
      detail: 'The record does not exist.',
    });
  });

  it('leaves the entity undefined when the producer does not know it', () => {
    expect(new EntityNotFoundError('No row matches.').entity).toBeUndefined();
  });
});

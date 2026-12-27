import { describe, expect, it } from 'vitest';
import {
  httpStatusHintOf,
  isMissingFileError,
  isSecretNotFound,
  isUnreachablePathError,
  SecretNotFoundError,
} from '../../src/index.ts';

describe('missing files', () => {
  it.each([
    [{ code: 'ENOENT' }, true, true],
    [{ code: 'ENOTDIR' }, true, true],
    [{ name: 'NotFound' }, true, true],
    [{ code: 'ELOOP' }, false, true],
    [{ code: 'EINVAL' }, false, true],
    [{ code: 'ENAMETOOLONG' }, false, true],
    [{ code: 'EACCES' }, false, false],
    [{ code: 'EIO' }, false, false],
    [new Error('ENOENT'), false, false],
    ['ENOENT', false, false],
    [null, false, false],
    [
      {
        get code() {
          throw new Error('getter');
        },
      },
      false,
      false,
    ],
    [
      {
        code: 'ENOENT',
        get name() {
          throw new Error('getter');
        },
      },
      false,
      false,
    ],
  ] as const)('classifies a filesystem failure (%#)', (error, missing, unreachable) => {
    expect(isMissingFileError(error)).toBe(missing);
    expect(isUnreachablePathError(error)).toBe(unreachable);
  });
});

describe('missing secrets', () => {
  it('carries the secret name and cause without a status hint', () => {
    const cause = new Error('provider');
    const error = new SecretNotFoundError('db', { cause });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('SecretNotFoundError');
    expect(error.message).toBe('Secret not found: db');
    expect(error.secretName).toBe('db');
    expect(error.cause).toBe(cause);
    expect(httpStatusHintOf(error)).toBeUndefined();
  });

  it('identifies missing secrets by name across package copies', () => {
    expect(isSecretNotFound(new SecretNotFoundError('db'))).toBe(true);
    expect(isSecretNotFound({ name: 'SecretNotFoundError' })).toBe(true);
    expect(isSecretNotFound('SecretNotFoundError')).toBe(false);
    expect(isSecretNotFound(null)).toBe(false);
    expect(isSecretNotFound(new Error('denied'))).toBe(false);
    expect(
      isSecretNotFound({
        get name() {
          throw new Error('getter');
        },
      }),
    ).toBe(false);
  });
});

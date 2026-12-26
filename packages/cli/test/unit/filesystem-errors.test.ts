import { describe, expect, it } from 'vitest';
import {
  failureMessage,
  failureText,
  isFileSystemFailure,
  isMissingPath,
  refusedPathOf,
  withFailedPath,
} from '../../src/utils/filesystem-errors.ts';

describe('missing-path classification', () => {
  it('recognizes the three runtime adapters and refuses unrelated failures', () => {
    const deno = new Error('missing');
    deno.name = 'NotFound';
    const node = Object.assign(new Error('missing'), { code: 'ENOENT' });
    const cases: readonly [unknown, boolean][] = [
      [deno, true],
      [node, true],
      [new Error("ENOENT: no such file or directory, read 'x'"), true],
      [Object.assign(new Error('denied'), { code: 'EACCES' }), false],
      [new Error('disk full'), false],
      ['ENOENT', false],
      [null, false],
    ];
    for (const [cause, missing] of cases) expect(isMissingPath(cause)).toBe(missing);
  });
});

describe('filesystem-failure classification', () => {
  it('recognizes a coded filesystem error and nothing else', () => {
    const cases: readonly [unknown, boolean][] = [
      [Object.assign(new Error('denied'), { code: 'EACCES' }), true],
      [Object.assign(new Error('missing'), { code: 'ENOENT' }), true],
      [Object.assign(new Error('invalid'), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' }), false],
      [Object.assign(new Error('numeric'), { code: 2 }), false],
      [new Error('no code'), false],
      ['EACCES', false],
      [null, false],
      [{ code: 'EACCES' }, false],
    ];
    for (const [cause, failure] of cases) expect(isFileSystemFailure(cause)).toBe(failure);
  });
});

describe('the path a caught failure names', () => {
  it('returns the project-relative path only when the failure names one inside the root', () => {
    const cases: readonly [unknown, string | undefined][] = [
      [
        Object.assign(new Error('denied'), {
          code: 'EACCES',
          path: '/app/src/modules/orders/helper.ts',
        }),
        'src/modules/orders/helper.ts',
      ],
      [
        Object.assign(new Error('escape'), { path: '/app/src/modules/orders/notes.md' }),
        'src/modules/orders/notes.md',
      ],
      [Object.assign(new Error('elsewhere'), { path: '/outside/x' }), undefined],
      [Object.assign(new Error('odd'), { path: 7 }), undefined],
      [new Error('nameless'), undefined],
      ['EACCES', undefined],
      [null, undefined],
    ];
    for (const [cause, path] of cases) expect(refusedPathOf(cause, '/app')).toBe(path);
  });
});

describe('the path a failure is printed with', () => {
  it('adds the file to a failure that names none, keeping the error itself', () => {
    const full = Object.assign(new Error('ENOSPC: no space left on device, write'), {
      code: 'ENOSPC',
    });
    const failure = withFailedPath(full, '/app/main.ts');
    expect(failure).toBe(full);
    expect(failureMessage(failure)).toBe('/app/main.ts: ENOSPC: no space left on device, write');
    // A second, outer writer does not move it to another file.
    expect(failureMessage(withFailedPath(failure, '/app/other.ts'))).toContain('/app/main.ts: ');
  });

  it('keeps a message that names its path as it is, and a path the error already carries', () => {
    const denied = Object.assign(new Error("EACCES: permission denied, open '/app/.tmp'"), {
      path: '/app/.tmp',
    });
    expect(failureMessage(withFailedPath(denied, '/app/main.ts'))).toBe(denied.message);
    const numeric = Object.assign(new Error('odd'), { path: 3 });
    expect(failureMessage(numeric)).toBe('odd');
  });

  it('prints a thrown value that is no error, escaped', () => {
    expect(failureText(withFailedPath('disk full', '/app/a\u202e.ts'))).toBe(
      '/app/a\\u202e.ts: disk full',
    );
    expect(failureText('disk full')).toBe('disk full');
  });
});

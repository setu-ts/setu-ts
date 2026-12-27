import { describe, expect, it } from 'vitest';

import { assertStorageKey, httpStatusHintOf, storageKeyRefusal } from '../../src/index.ts';

const REFUSED: readonly (readonly [string, readonly unknown[]])[] = [
  ['A storage key must be a string.', [undefined, null, 7, ['a'], new String('a')]],
  ["A storage key may not be empty or only '/'.", ['', '/', '//']],
  ["A storage key may not contain a '.' or '..' path segment.", ['.', '..', 'a/../b', './a']],
];

describe('storage keys', () => {
  for (const [detail, keys] of REFUSED) {
    it.each(keys.map((key) => [key]))(`refuses %j: ${detail}`, (key) => {
      const hint = { status: 400, title: 'Bad Request', detail };
      expect(httpStatusHintOf(storageKeyRefusal(key))).toEqual(hint);
      let thrown: unknown;
      try {
        assertStorageKey(key as string);
      } catch (error) {
        thrown = error;
      }
      expect(httpStatusHintOf(thrown)).toEqual(hint);
    });
  }

  it.each(['a.txt', 'docs/a b.txt', '.hidden', 'a..b', '/leading', 'a//b'])('accepts %j', (key) => {
    expect(storageKeyRefusal(key)).toBeUndefined();
    expect(() => {
      assertStorageKey(key);
    }).not.toThrow();
  });
});

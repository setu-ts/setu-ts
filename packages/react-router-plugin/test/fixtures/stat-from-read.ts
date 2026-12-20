/**
 * Gives a read-only fake filesystem the `stat` the file handlers call first:
 * the size comes from what `readFile` returns, and a rejected read is a
 * rejected stat (a missing file).
 *
 * @module
 */

import type { IFileSystem, StatResult } from '@setu-ts/common';

/**
 * Adds a `stat` derived from `readFile` to a fake filesystem.
 *
 * @param fs - The fake, which must define `readFile`
 * @returns The same fake with `stat`
 */
export function statFromRead(fs: IFileSystem): IFileSystem {
  return {
    ...fs,
    stat: async (path: string): Promise<StatResult> => {
      const bytes = await fs.readFile(path);
      return { isFile: true, isDirectory: false, size: bytes.length };
    },
  };
}

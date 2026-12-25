/**
 * The `--dir` flag of a command the CLI prints for the developer to run.
 *
 * @module
 */

import { escapeName } from './names.ts';

/**
 * The ` --dir=…` a printed command needs to reach the project this run wrote to:
 * without it, a run started elsewhere advises a command that a workspace root
 * refuses, or that changes a sibling project.
 *
 * Special characters are escaped with a backslash rather than put in single
 * quotes: fish reads `\\` and `\'` as escapes inside single quotes, so a folder
 * name could end the quoted text there and run as a command. The backslash form
 * is one word in sh, bash, zsh and fish.
 *
 * @param dirFlag - The `--dir` value of this run, or `undefined`
 * @returns The flag with a leading space, escaped when needed, or `''`. The `=`
 *   form, because a value may begin with `-`.
 * @since 0.15.0
 */
export function dirArgument(dirFlag: string | undefined): string {
  if (dirFlag === undefined) return '';
  return ` --dir=${escapeName(dirFlag).replace(/[^\w@%+=:,./\p{L}\p{N}-]/gu, '\\$&')}`;
}

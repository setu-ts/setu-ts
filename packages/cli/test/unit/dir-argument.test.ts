import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { dirArgument } from '../../src/utils/dir-argument.ts';

const CASES: readonly (readonly [folder: string, printed: string])[] = [
  ['apps/api', 'apps/api'],
  ['-api', '-api'],
  ['../my api', '../my\\ api'],
  ['~/svc', '\\~/svc'],
  ["it's", "it\\'s"],
  ["a\\'; echo RAN #", "a\\\\\\'\\;\\ echo\\ RAN\\ \\#"],
  ['ends\\', 'ends\\\\'],
  ['$(echo RAN)', '\\$\\(echo\\ RAN\\)'],
  ['`echo RAN`', '\\`echo\\ RAN\\`'],
  ['{a,b}*?', '\\{a,b\\}\\*\\?'],
  ['a"b|c&d<e>f', 'a\\"b\\|c\\&d\\<e\\>f'],
  ['café', 'café'],
  ['🙂', '\\🙂'],
];

describe('dirArgument', () => {
  it('prints nothing without --dir', () => {
    expect(dirArgument(undefined)).toBe('');
  });

  it.each(CASES)('escapes %s', (folder, printed) => {
    expect(dirArgument(folder)).toBe(` --dir=${printed}`);
  });

  it('prints a line break as its escape, so the command stays one line', () => {
    expect(dirArgument('a\necho RAN')).toBe(' --dir=a\\\\u000aecho\\ RAN');
  });

  // Every shell the machine has: CI images carry sh and bash, not always zsh and fish.
  for (const shell of ['sh', 'bash', 'zsh', 'fish']) {
    const installed = spawnSync(shell, ['-c', 'true']).status === 0;
    it.skipIf(!installed)(`is one word holding the exact folder in ${shell}`, () => {
      for (const [folder] of CASES) {
        const run = spawnSync(shell, ['-c', `printf '%s|'${dirArgument(folder)}`], {
          encoding: 'utf8',
        });
        expect(run.stdout).toBe(`--dir=${folder}|`);
      }
    });
  }
});

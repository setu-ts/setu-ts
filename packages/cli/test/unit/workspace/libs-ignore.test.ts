import { describe, expect, it } from 'vitest';

import {
  cannotBeCarried,
  rulesInsideLibs,
  spelledForFolder,
} from '../../../src/workspace/libs-ignore.ts';

/**
 * Each row was checked against `docker build`: the project with the rule, and the
 * workspace with the rewritten rules, put the same `libs/` files into the image.
 */
describe('a project rule rewritten for its libs/ folder', () => {
  it.each<readonly [string, readonly string[]]>([
    // Written for the folder outright, in every spelling Docker cleans.
    ['libs/secret.key', ['secret.key']],
    ['./libs//./secret.key', ['secret.key']],
    ['libs/money/', ['money']],
    ['libs/**/*.key', ['**/*.key']],
    ['libs/mon**', ['mon**']],
    ['libs/**.key', ['**/.key']],
    ['*/**.ts', ['**/.ts']],
    ['libs[^a]**.key', ['**/.key', '.key']],
    // The first segment is a pattern the folder matches.
    ['*/secret.key', ['secret.key']],
    ['*/*/secret.key', ['*/secret.key']],
    ['li*s/m?/*.ts', ['m?/*.ts']],
    ['lib[a-s]/ok.ts', ['ok.ts']],
    ['lib[^a]/ok.ts', ['ok.ts']],
    ['lib\\w/ok.ts', ['ok.ts']],
    // A set can stand for a slash; `*` and `?` cannot.
    ['libs[^a]secret.key', ['secret.key']],
    ['li*[+-9]ok*', ['ok*']],
    ['libs[a-z]ok.ts', []],
    ['libs[^a]', []],
    ['l**./ok.ts', []],
    ['**./*', []],
    ['l**s[^a]ok.ts', ['**/s[^a]ok.ts']],
    ['libs[^a]/ok.ts', []],
    // `**` reaches any depth, the folder itself included.
    ['**/*.key', ['**/*.key']],
    ['**/libs/secret.key', ['**/libs/secret.key', 'secret.key']],
    ['**/*s/ok.ts', ['**/*s/ok.ts', 'ok.ts']],
    ['lib**/secret.key', ['**/secret.key']],
    ['li**/bs/secret.key', ['**/bs/secret.key', 'secret.key']],
    ['l**s/ok.ts', ['**/s/ok.ts']],
    // Before plain text, a leading `**` means "ends with".
    ['**.key', ['**/*.key']],
    ['**bs/secret.key', ['**/*bs/secret.key', 'secret.key']],
    // On its own a leading `#` or `!` would not be a rule.
    ['libs/#x', ['./#x']],
    ['libs/!x', ['./!x']],
  ])('%s', (rule, expected) => {
    expect(rulesInsideLibs(rule)).toEqual(expected);
  });

  it.each([
    'libs',
    'libs/',
    'libs/.',
    'libs/**',
    'l*',
    '*',
    '**',
    '**/',
    '**/libs',
    '**s',
    'lib**',
  ])('%s leaves the whole folder out', (rule) => {
    expect(rulesInsideLibs(rule)).toEqual(['**']);
  });

  it.each([
    'secret.key',
    '*.key',
    'src/libs',
    'libsx/**',
    'lib/ok.ts',
    'LIBS/ok.ts',
    'a**/ok.ts',
    'a**',
    'lib[^s]/ok.ts',
    // Docker refuses a build with this pattern.
    'lib[z-a]/ok.ts',
    'lib.s/ok.ts',
  ])('%s matches nothing in it', (rule) => {
    expect(rulesInsideLibs(rule)).toEqual([]);
  });
});

/** `docker build` stops applying the first two rows once a folder is written before them. */
describe('a rule that cannot be carried to another folder', () => {
  it.each([
    ['**/a^b', true],
    ['^libs/*.key', true],
    ['libs\\/x', true],
    ['l\\**ibs/x', true],
    ['libs[/]x', true],
    ['lib[\\]s]/x', true],
    ['lib[[:alpha:]]/x', true],
    ['lib[]s]/x', true],
    ['lib[^a]/x', false],
    ['lib[a-s]/**/*.key', false],
    ['\\Alibs/x', true],
    ['libs*|secrets*', true],
    ['lib{1}s/*', true],
    ['templates/{{name}}/dist', false],
    ['a|b', false],
    ['^x/y', false],
    ['a\\^b', false],
    ['lib\\s/#x', false],
    ['**/*.key', false],
  ])('%s: %s', (rule, expected) => {
    expect(cannotBeCarried(rule)).toBe(expected);
  });
});

/** Without the change, `docker build` puts the file back into the image. */
describe('a rule written after a folder', () => {
  it.each([
    ['**.key', '**/*.key'],
    ['./**.key', './**/*.key'],
    ['**s/ok.ts', '**/*s/ok.ts'],
    ['**/*.key', '**/*.key'],
    ['**', '**'],
    ['**/', '**/'],
    ['**.k?y', '**.k?y'],
    ['config/**.key', 'config/**.key'],
  ])('%s is spelled %s', (rule, expected) => {
    expect(spelledForFolder(rule)).toBe(expected);
  });
});

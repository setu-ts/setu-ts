/** The CLI's reading of an ignore file, compared with Git's own answers. */
import { spawnSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decidingRule, ignoreRulesOf, ruleHidingFolder } from '../../src/utils/git-ignore.ts';
import { tempDir } from '../../../../test/node-helpers.ts';

const gitRuns = spawnSync('git', ['--version']).status === 0;

/** Every rule shape the two callers meet, and the ones a hand-written file adds. */
const FILES: readonly string[] = [
  '',
  '# .env.test\n',
  '.env\n',
  '/.env\n',
  '**/.env\n',
  '.env*\n',
  '.env.*\n',
  '.env.*\n!/.env.test\n',
  '!/.env.test\n.env.*\n',
  '.env.*\n !/.env.test\n',
  '.env.*\n!/.env.test  \n',
  '.env.*\n!/.env.test\t\n',
  '.env.*\r\n!/.env.test\r\n',
  '\uFEFF.env.*\n',
  '!/.env.test\n.en?.test\n',
  '.env.[a-z]*\n',
  '.env.[!a-s]*\n',
  '.env.[^t]*\n',
  '.env.[t\n',
  '.env.[]t]*\n',
  '.env[.]test\n',
  '\\.env\\.test\n',
  '.env.test\\\n',
  '.env.test/\n',
  'a/.env.test\n',
  '*.test\n',
  '**\n',
  '**/*.test\n',
  '/**/.env.test\n',
  '/*\n',
  '/*\n!/apps/\n',
  '/*\n!/apps/**\n',
  '/*\n!/apps/*\n',
  '/*\n!/apps\n!/.env.*\n',
  '*\n!/apps/**\n',
  '*\n!/apps/\n',
  '*\n!*/\n',
  '/apps/*\n!/apps/\n',
  '/apps/*\n!/apps/shop\n',
  'apps/**\n',
  '**/apps\n',
  'shop\n',
  '/shop\n',
  '/apps/shop/\n',
  'apps/*/\n',
  'apps/s?op\n',
  'ap*\n',
  'apps/shop/**\n',
  '**/apps/**/shop\n',
  '/\n',
  '!\n',
  '.env.[[:alpha:]]*\n',
  '.env.[[:upper:]]*\n',
  '.env.[[:letters:]]*\n',
  '!/.env.test\n.env.[[:alnum:][:punct:]]*\n',
  '.env.[[:\n',
  '.env.[!]est\n',
  '.env.[[:t]est\n',
  '.env.[![:]est\n',
  '.env.[[]t]est\n',
  '.env.[t-a]est\n',
  '/apps\\/shop\n',
  '.env.[\\w]est\n',
  '.env.[\\t]est\n',
  '.env.[s-\\u]est\n',
  '.env.[s-\n',
  '.env.[\\\n',
  '***/.env.test\n',
  '/****\n',
  '****/*op\n',
  'a**/shop\n',
  '\\!.env.test\n',
  '.env.test\\ \n',
];

describe('ignore rules', { skip: !gitRuns }, () => {
  let root = '';
  const git = (...args: readonly string[]) =>
    spawnSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      // The machine's own ignore files are not part of the question.
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
  const ignored = (path: string): boolean => {
    const { status, stderr } = git('-c', 'core.excludesFile=', 'check-ignore', '-q', path);
    expect(stderr).toBe('');
    return status === 0;
  };

  beforeAll(async () => {
    root = await tempDir({ prefix: 'ignore-rules-' });
    expect(git('init', '-q').status).toBe(0);
    await mkdir(`${root}/apps/shop`, { recursive: true });
    await writeFile(`${root}/.env.test`, '');
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  it.each(FILES)('are read as Git reads them: %j', async (text) => {
    await writeFile(`${root}/.gitignore`, text);
    const rules = ignoreRulesOf(text);
    const rule = decidingRule(rules, '.env.test');
    expect(rule !== undefined && !rule.startsWith('!'), '.env.test').toBe(ignored('.env.test'));
    for (const folder of ['apps', 'apps/shop'])
      expect(ruleHidingFolder(rules, folder) !== undefined, folder).toBe(ignored(folder));
  });

  // The file is the project's, so nothing in it may stop the command.
  it.each([
    ['a long name', 'a'.repeat(200_000)],
    ['folders of any depth', `${'**/'.repeat(50_000)}zz`],
    ['wildcards', `${'*a'.repeat(50_000)}b`],
    ['spaces', `a${' '.repeat(200_000)}b`],
    ['open sets', '['.repeat(100_000)],
    ['unnamed sets', `[${'[:a'.repeat(200_000)}]`],
  ])('are read at once when a line repeats %s', (_what, line) => {
    const started = performance.now();
    expect(ruleHidingFolder(ignoreRulesOf(line), `apps/${'a'.repeat(64)}`)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

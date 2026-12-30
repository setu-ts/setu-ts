/** The CLI's reading of an ignore file, compared with Git's own answers. */
import { spawnSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decidingRule, ignoreRulesOf, ruleHidingFolder } from '../../src/utils/git-ignore.ts';
import { planIgnoreEntries, planSecretEnvFileGuards } from '../../src/utils/env-planning.ts';
import type { GeneratedFile } from '../../src/utils/file-writer.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';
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

/** An ignore file, and whether the run must list `.env` in it. */
const LISTINGS: readonly (readonly [text: string, adds: boolean])[] = [
  ['.env\n', false],
  ['/.env\n', false],
  ['.env', false],
  ['.env   \n', false],
  ['.env\r\n', false],
  ['\uFEFF.env\n', false],
  [' .env\n', true],
  ['\t.env\n', true],
  ['.env\t\n', true],
  ['.env\t \n', true],
  ['.env\\ \n', true],
  ['# .env\n', true],
  ['.env\n !.env\n', false],
  ['.env\n\t!.env\n', false],
  ['.env\n!.env\n', true],
  ['.env\n!.env  \n', true],
  ['!.env\n.env\n', false],
  ['!.env\n .env\n', true],
  ['.env\n!/.env.test\n', false],
  // An exception is never evaluated, so one that matches nothing costs a repeated line.
  ['.env\n!.env\t\n', true],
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

  it.each(LISTINGS)('list a dotenv file only where Git reads the line: %j', async (text, adds) => {
    await writeFile(`${root}/.gitignore`, text);
    // Without an addition Git must already ignore the file.
    if (!adds) expect(ignored('.env')).toBe(true);

    const fs = createFakeFs();
    await fs.writeFile('/app/.gitignore', new TextEncoder().encode(text));
    const deps = { fs, log: () => {}, error: () => {} };
    const secret: GeneratedFile[] = [];
    await planSecretEnvFileGuards(deps, '/app', secret, '.env', 'JWT_SECRET', false);
    const listed: GeneratedFile[] = [];
    await planIgnoreEntries(deps, '/app', listed, '.gitignore', ['.env'], 'it is local');
    for (const edits of [secret, listed]) {
      expect(edits.map((edit) => edit.path)).toEqual(adds ? ['/app/.gitignore'] : []);
      if (edits[0] !== undefined) {
        await writeFile(`${root}/.gitignore`, edits[0].contents);
        expect(ignored('.env')).toBe(true);
      }
    }
  });

  // Docker trims both ends of a line, so its file keeps its own reading.
  it.each([' .env\n', '.env\t\n', '\t/.env \n'])(
    'leave a .dockerignore line Docker reads as listed: %j',
    async (text) => {
      const fs = createFakeFs();
      await fs.writeFile('/app/.gitignore', new TextEncoder().encode('.env\n'));
      await fs.writeFile('/app/.dockerignore', new TextEncoder().encode(text));
      const deps = { fs, log: () => {}, error: () => {} };
      const edits: GeneratedFile[] = [];
      await planSecretEnvFileGuards(deps, '/app', edits, '.env', 'JWT_SECRET', false);
      await planIgnoreEntries(deps, '/app', edits, '.dockerignore', ['.env'], 'it is local');
      expect(edits).toEqual([]);
    },
  );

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

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { describe, expect, it } from 'vitest';
import { createConfigParseBudget } from '../../../src/diagnostics/config-ast.ts';
import type { Finding } from '../../../src/diagnostics/diagnose.ts';
import {
  readProjectSources,
  registeredInAnotherFile,
  unlistedGateways,
} from '../../../src/diagnostics/project-sources.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';

const sourcesOf = (files: Readonly<Record<string, string>>) =>
  readProjectSources(
    createFakeFs(Object.fromEntries(Object.entries(files).map(([k, v]) => [`/p/${k}`, v]))),
    '/p',
  );

describe('readProjectSources', () => {
  it('reads the TypeScript files under src/, without tests, declarations and other files', async () => {
    const { files, complete } = await sourcesOf({
      'src/a.ts': '1',
      'src/deep/b.tsx': '2',
      'src/a.test.ts': '3',
      'src/types.d.ts': '4',
      'src/data.json': '5',
      'src/.hidden/c.ts': '6',
      'src/node_modules/d.ts': '7',
      'setu.config.ts': '8',
    });
    expect([...files.keys()]).toEqual(['src/a.ts', 'src/deep/b.tsx']);
    expect(complete).toBe(true);
  });

  it('reads past a file without an extension, which a real disk refuses to list', async () => {
    const fs = createFakeFs({ '/p/src/a.ts': '1', '/p/src/LICENSE': '2' });
    const readdir = (path: string) =>
      path.endsWith('LICENSE') ? Promise.reject(new Error('ENOTDIR')) : fs.readdir(path);
    const read = await readProjectSources({ ...fs, readdir }, '/p');
    expect([...read.files.keys()]).toEqual(['src/a.ts']);
    expect(read.complete).toBe(true);
  });

  it('does not enter a folder through a link, which could lead back up', async () => {
    const root = await mkdtemp(join(tmpdir(), 'project-sources-'));
    try {
      await mkdir(join(root, 'src'));
      await writeFile(join(root, 'src/a.ts'), '1');
      for (const name of ['one', 'two', 'three']) await symlink('.', join(root, 'src', name));
      const read = await readProjectSources(createNodeRuntimeServices().fs!, root);
      expect([...read.files.keys()]).toEqual(['src/a.ts']);
      expect(read.complete).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('says when it stopped before the end', async () => {
    const deep = `src/${'d/'.repeat(20)}a.ts`;
    expect((await sourcesOf({ [deep]: '1' })).complete).toBe(false);
    const many = Object.fromEntries(
      Array.from({ length: 2_001 }, (_, index) => [`src/f${index}.ts`, '']),
    );
    const read = await sourcesOf(many);
    expect(read.complete).toBe(false);
    expect(read.files.size).toBe(2_000);
  });

  it('reads nothing from a project without src/', async () => {
    expect(await sourcesOf({ 'main.ts': '' })).toEqual({ files: new Map(), complete: true });
  });
});

describe('registeredInAnotherFile', () => {
  const finding: Finding = {
    kind: 'plugin-unregistered',
    pkg: 'cache-plugin',
    symbol: 'CachePlugin',
  };
  const IMPORT = "import { CachePlugin } from '@setu-ts/cache-plugin';\n";

  it.each([
    ['a call of the imported factory', `${IMPORT}export const cache = () => CachePlugin();`, true],
    [
      'a call under another name',
      "import { CachePlugin as C } from '@setu-ts/cache-plugin';\nC();",
      true,
    ],
    ['an import alone', `${IMPORT}export { CachePlugin };`, false],
    ['a call in a comment', `${IMPORT}// CachePlugin()`, false],
    ['a call in a string', `${IMPORT}const text = 'CachePlugin()';`, false],
    ['another module’s factory', "import { CachePlugin } from './mine.ts';\nCachePlugin();", false],
    ['another name that ends the same', `${IMPORT}myCachePlugin();`, false],
  ])('%s', async (_label, source, registered) => {
    expect(registeredInAnotherFile(finding, await sourcesOf({ 'src/x.ts': source }))).toBe(
      registered,
    );
  });

  it('the generated user:add script registers no database', async () => {
    const database: Finding = {
      kind: 'plugin-unregistered',
      pkg: 'database-plugin',
      symbol: 'DatabasePlugin',
    };
    const text = "import { DatabasePlugin } from '@setu-ts/database-plugin';\nDatabasePlugin();";
    const own = await sourcesOf({ 'src/db.ts': text });
    expect(registeredInAnotherFile(database, own)).toBe(true);
    const generated = await sourcesOf({ 'src/modules/account/add-user.ts': text });
    expect(registeredInAnotherFile(database, generated)).toBe(false);
  });

  it('keeps a finding about a call the configuration throws away', async () => {
    const sources = await sourcesOf({ 'src/x.ts': `${IMPORT}CachePlugin();` });
    expect(registeredInAnotherFile({ ...finding, line: 4 }, sources)).toBe(false);
  });
});

describe('unlistedGateways', () => {
  const IMPORT = "import { Gateway } from '@setu-ts/decorator-plugin';\n";
  const gateway = (name: string) => `@Gateway('/ws')\nexport class ${name} {}\n`;
  const run = async (files: Readonly<Record<string, string>>, config = '') =>
    unlistedGateways(await sourcesOf(files), config, createConfigParseBudget());

  it('reports a second gateway in a file whose first is listed', async () => {
    expect(
      await run({
        'src/ingress/chat.ingress.ts': IMPORT + gateway('Chat') + gateway('Feed'),
        'src/ingress/index.ts':
          "import { Chat } from './chat.ingress.ts';\nexport const X = [Chat];",
      }),
    ).toEqual([
      { kind: 'gateway-unlisted', path: 'src/ingress/chat.ingress.ts', symbol: 'Feed', line: 4 },
    ]);
  });

  it.each([
    ['named in the configuration', { 'src/a.ts': IMPORT + gateway('Feed') }, 'ingress: [Feed]'],
    ['named again in its own file', { 'src/a.ts': `${IMPORT}${gateway('Feed')}list(Feed);` }, ''],
    [
      'listed in a folder with a dot in its name',
      { 'src/a.ts': IMPORT + gateway('Feed'), 'src/v1.0/l.ts': 'export const X = [Feed];' },
      '',
    ],
    [
      'exported as the default',
      { 'src/a.ts': `${IMPORT}@Gateway('/ws')\nexport default class Feed {}` },
      '',
    ],
    [
      'taken with its whole file',
      { 'src/a.ts': IMPORT + gateway('Feed'), 'src/b.ts': "import * as all from './a.ts';" },
      '',
    ],
    [
      'that a file beside the configuration may list',
      { 'src/a.ts': IMPORT + gateway('Feed') },
      "import { gateways } from './gateways.ts';",
    ],
    ['another package’s decorator', { 'src/a.ts': gateway('Feed') }, ''],
    ['a class without the decorator', { 'src/a.ts': `${IMPORT}export class Feed {}` }, ''],
    ['a file that does not parse', { 'src/a.ts': `${IMPORT}@Gateway( class {` }, ''],
    ['an unnamed class', { 'src/a.ts': `${IMPORT}@Gateway('/ws')\nexport default class {}` }, ''],
  ])('leaves a gateway %s', async (_label, files, config) => {
    expect(await run(files, config)).toEqual([]);
  });

  it('compares whole names, in every alphabet', async () => {
    const files = {
      'src/a.ts': IMPORT + gateway('Feed') + gateway('Über') + gateway('$Live'),
      'src/b.ts': 'export const X = [Feeds, MyFeed, $Feed, Über, $Live];',
    };
    expect((await run(files)).map((finding) => 'symbol' in finding && finding.symbol)).toEqual([
      'Feed',
    ]);
  });

  it('reports each of thousands of gateways', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 20 }, (_, file) => [
        `src/f${file}.ts`,
        IMPORT + Array.from({ length: 500 }, (_, at) => gateway(`G${file}x${at}`)).join(''),
      ]),
    );
    expect(await run(files)).toHaveLength(10_000);
  });

  it('reports nothing when a source could not be read', async () => {
    const sources = await sourcesOf({ 'src/a.ts': IMPORT + gateway('Feed') });
    expect(
      await unlistedGateways({ ...sources, complete: false }, '', createConfigParseBudget()),
    ).toEqual([]);
  });

  it('reports nothing once the parser budget is spent', async () => {
    const sources = await sourcesOf({ 'src/a.ts': IMPORT + gateway('Feed') });
    expect(await unlistedGateways(sources, '', { usedBytes: 0, limitBytes: 0 })).toEqual([]);
  });
});

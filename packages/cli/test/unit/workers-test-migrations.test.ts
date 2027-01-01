import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../../test/node-helpers.ts';
import { renderTestServer } from '../../src/schematics/test-harness.ts';

/** Records what the generated server asks wrangler to do; `run` fails on text that says so. */
const WRANGLER = `
export const calls = [];
const database = (name) => ({
  prepare: (sql) => ({
    run: () => {
      calls.push([name, sql]);
      return sql.includes('BROKEN') ? Promise.reject(new Error('bad SQL')) : Promise.resolve();
    },
  }),
});
export const createTestHarness = () => ({
  listen: () => Promise.resolve({ url: new URL('http://127.0.0.1:1') }),
  debug: () => (calls.push(['debug']), Promise.resolve()),
  getWorker: () => ({
    getEnv: () => Promise.resolve({ DB: database('DB'), OTHER: database('OTHER') }),
  }),
  close: () => (calls.push(['closed']), Promise.resolve()),
});
`;

/** A harness whose Worker fails to start, recording that its log was asked for. */
const WRANGLER_FAILING = `
export const calls = [];
export const createTestHarness = () => ({
  listen: () => Promise.reject(new Error('application failed to start')),
  debug: () => (calls.push(['debug']), Promise.resolve()),
  getWorker: () => ({ getEnv: () => Promise.resolve({}) }),
  close: () => (calls.push(['closed']), Promise.resolve()),
});
`;

async function start(files: Readonly<Record<string, string>>, wrangler = WRANGLER) {
  const root = await tempDir({ prefix: 'workers-test-server-' });
  const server = ts.transpileModule(renderTestServer('cloudflare-workers'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const all = {
    'test/support/server.mjs': server,
    'node_modules/wrangler/package.json': '{"type":"module","exports":"./index.js"}',
    'node_modules/wrangler/index.js': wrangler,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const load = async (path: string): Promise<Record<string, unknown>> =>
    (await import(/* @vite-ignore */ pathToFileURL(join(root, path)).href)) as Record<
      string,
      unknown
    >;
  const { calls } = (await load('node_modules/wrangler/index.js')) as { calls: string[][] };
  const { startTestServer } = (await load('test/support/server.mjs')) as {
    startTestServer: () => Promise<{ baseUrl: string }>;
  };
  return { calls, started: startTestServer() };
}

const ONE = '[[d1_databases]]\nbinding = "DB"\ndatabase_name = "app"\n';

describe('the database of a Workers test server', () => {
  it('gets every SQL file, in the order of its number', async () => {
    const { calls, started } = await start({
      'wrangler.toml': `name = "app"\n${ONE}\n[vars]\nbinding = "NO"\n`,
      'migrations/10_last.sql': 'C;',
      'migrations/2_second.sql': 'B; -- done',
      'migrations/0001_first.sql': 'A;',
      'migrations/notes.md': 'not SQL',
    });
    expect((await started).baseUrl).toBe('http://127.0.0.1:1');
    expect(calls).toEqual([
      ['DB', 'A;\nSELECT 1;'],
      ['DB', 'B; -- done\nSELECT 1;'],
      ['DB', 'C;\nSELECT 1;'],
    ]);
  });

  it('reads the folder wrangler.toml names', async () => {
    const { calls, started } = await start({
      'wrangler.toml': `${ONE}migrations_dir = "db/sql"\n`,
      'migrations/1.sql': 'NO;',
      'db/sql/1.sql': 'YES;',
    });
    await started;
    expect(calls).toEqual([['DB', 'YES;\nSELECT 1;']]);
  });

  it.each([
    ['no database', 'name = "app"\n'],
    ['two databases', `${ONE}\n${ONE.replace('"DB"', '"OTHER"')}`],
    ['no binding name', '[[d1_databases]]\ndatabase_name = "app"\n'],
  ])('is left alone with %s', async (_label, toml) => {
    const { calls, started } = await start({ 'wrangler.toml': toml, 'migrations/1.sql': 'A;' });
    await started;
    expect(calls).toEqual([]);
  });

  it('is left alone without a migrations folder', async () => {
    const { calls, started } = await start({ 'wrangler.toml': ONE });
    await started;
    expect(calls).toEqual([]);
  });

  it('stops the Worker and fails when a file fails', async () => {
    const { calls, started } = await start({
      'wrangler.toml': ONE,
      'migrations/1.sql': 'BROKEN;',
    });
    await expect(started).rejects.toThrow('bad SQL');
    expect(calls.at(-1)).toEqual(['closed']);
  });

  it('prints the Worker log when the Worker fails to start', async () => {
    const { calls, started } = await start({ 'wrangler.toml': ONE }, WRANGLER_FAILING);
    await expect(started).rejects.toThrow('application failed to start');
    expect(calls).toContainEqual(['debug']);
  });

  it('does not print the Worker log when the Worker starts', async () => {
    const { calls, started } = await start({ 'wrangler.toml': ONE });
    await started;
    expect(calls).not.toContainEqual(['debug']);
  });
});

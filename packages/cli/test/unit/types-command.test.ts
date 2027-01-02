import type { IRouterApi, RouteInfo } from '@setu-ts/common';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { parseArgs } from '../../src/args.ts';
import { runTypesCommand } from '../../src/commands/types.ts';
import { missingRouteTypes, readCommonDeclarations } from '../../src/types/installed-common.ts';
import { renderRouteNames, TYPES_MARKER } from '../../src/types/render.ts';
import { createFakeApp } from '../fixtures/fake-app.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';

const OUTPUT = '/app/src/setu-types.ts';
const ROUTES: readonly RouteInfo[] = [
  {
    method: 'GET',
    path: '/todos/:id',
    definition: { name: 'todos.show', handler: (ctx) => ctx.response.json({}) },
  },
];
const TEXT = renderRouteNames(ROUTES, 'node');

function harness(seed: Readonly<Record<string, string>> = {}) {
  const fs = createFakeFs({
    '/app/package.json': '{}',
    ...seed,
  });
  const out: string[] = [];
  const err: string[] = [];
  const base = createFakeApp();
  const router = { listRoutes: () => ROUTES } as unknown as IRouterApi;
  const start = vi.fn(base.start);
  const stop = vi.fn(base.stop);
  const createApp = vi.fn((): unknown =>
    Object.create(base, {
      router: { value: router },
      start: { value: start },
      stop: { value: stop },
    }),
  );
  const deps = {
    fs,
    cwd: '/app',
    log: (line: string) => out.push(line),
    error: (line: string) => err.push(line),
    warnAboutAncestorManifest: () => {},
    loadApp: vi.fn(() => Promise.resolve({ createApp })),
    importFromProject: () =>
      Promise.resolve({
        resolveConfigFile: () => Promise.resolve(null),
        resolveConfig: () => Promise.resolve(null),
        format: (text: string) => Promise.resolve(text),
      }),
    readCommonDeclarations: (_root: string): Promise<string | undefined> =>
      Promise.resolve('export type { AppRoutes };'),
  };
  const run = (argv: readonly string[] = [], changed: Partial<typeof deps> = {}) =>
    runTypesCommand(parseArgs(argv), { ...deps, ...changed });
  return { fs, out, err, base, start, stop, createApp, deps, run };
}

describe('setu types', () => {
  it('writes the route names of the started application, then finds it up to date', async () => {
    const h = harness();
    expect(await h.run(), h.err.join('\n')).toBe(0);
    expect(h.fs.read(OUTPUT)).toBe(TEXT);
    // No port: the application starts without listening, and is stopped.
    expect(h.start).toHaveBeenCalledExactlyOnceWith();
    expect(h.stop).toHaveBeenCalledOnce();
    expect(await h.run(['--check']), h.err.join('\n')).toBe(0);
    expect(h.out.at(-1)).toBe('src/setu-types.ts is up to date');
    expect(h.fs.projectWrites).toEqual([OUTPUT]);
  });

  it.each([
    ['a missing file', undefined, 'does not exist; run `setu types`.'],
    ['a stale file', `${TYPES_MARKER}\nexport {};\n`, 'is out of date; run `setu types`'],
  ])('--check fails on %s and writes nothing', async (_state, contents, message) => {
    const h = harness(contents === undefined ? {} : { [OUTPUT]: contents });
    expect(await h.run(['--check'])).toBe(1);
    expect(h.err.join('\n')).toContain(message);
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('--dry-run plans the file and writes nothing', async () => {
    const h = harness();
    expect(await h.run(['--dry-run', '--output', 'types/routes.ts'])).toBe(0);
    expect(h.out.join('\n')).toContain('types/routes.ts');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it.each([
    ['--check with --dry-run', ['--check', '--dry-run'], 'cannot be used together'],
    ['--output without a value', ['--output'], '--output requires a value'],
    ['an absolute output', ['--output', '/tmp/x.ts'], 'must be a relative .ts path'],
    ['another extension', ['--output', 'x.js'], 'must be a relative .ts path'],
    ['a path outside the project', ['--output', '../x.ts'], 'must be a relative .ts path'],
  ])('refuses %s as a usage error', async (_case, argv, message) => {
    const h = harness();
    expect(await h.run(argv)).toBe(2);
    expect(h.err.join('\n')).toContain(message);
    expect(h.deps.loadApp).not.toHaveBeenCalled();
  });

  it('refuses a file it did not write before it starts the application', async () => {
    const h = harness({ [OUTPUT]: 'export const mine = 1;\n' });
    expect(await h.run()).toBe(1);
    expect(h.err.join('\n')).toContain('was not written by `setu types`');
    expect(h.deps.loadApp).not.toHaveBeenCalled();
    expect(h.fs.read(OUTPUT)).toBe('export const mine = 1;\n');
  });

  it.each([
    ['a writing run', []],
    ['--dry-run', ['--dry-run']],
  ])('refuses a file the application wrote there while it ran: %s', async (_run, argv) => {
    const h = harness();
    h.start.mockImplementation(async () => {
      await h.base.start();
      await h.fs.writeFile(OUTPUT, new TextEncoder().encode('from a startup hook'));
    });
    expect(await h.run(argv)).toBe(1);
    expect(h.err.join('\n')).toContain('was not written by `setu types`');
    expect(h.fs.read(OUTPUT)).toBe('from a startup hook');
  });

  it.each([
    ['is not installed', undefined, 'setu add common'],
    ['has no route types', 'export type { IRouterApi };', 'update the @setu-ts packages'],
  ])('refuses when @setu-ts/common %s', async (_case, declarations, message) => {
    const h = harness();
    const readCommonDeclarations = () => Promise.resolve(declarations);
    expect(await h.run([], { readCommonDeclarations })).toBe(1);
    expect(h.err.join('\n')).toContain(message);
    expect(h.deps.loadApp).not.toHaveBeenCalled();
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('names --config when the application cannot be built', async () => {
    const h = harness();
    h.createApp.mockImplementation(() => {
      throw new Error('no binding');
    });
    expect(await h.run()).toBe(1);
    expect(h.err.join('\n')).toContain('no binding');
    expect(h.err.join('\n')).toContain('pass `--config <module>`');
  });

  it('boots with the declared Workers variables in the environment, the shell winning', async () => {
    // A Workers project keeps its variables in wrangler.toml and .dev.vars, and
    // this boot runs on Node, where the runtime reads the process environment.
    const h = harness();
    const fs = createFakeFs({
      '/app/package.json': '{}',
      '/app/wrangler.toml': '[vars]\nLEVEL = "info"\n',
      '/app/.dev.vars': `JWT_SECRET=${'a'.repeat(32)}\n`,
    });
    let seen: Record<string, string | undefined> = {};
    const loadApp = vi.fn(() => {
      seen = {
        jwt: process.env['JWT_SECRET'],
        level: process.env['LEVEL'],
        kept: process.env['SETU_TYPES_SHELL_VAR'],
      };
      return Promise.resolve({ createApp: h.createApp });
    });
    const had = {
      jwt: process.env['JWT_SECRET'],
      level: process.env['LEVEL'],
      shell: process.env['SETU_TYPES_SHELL_VAR'],
    };
    process.env['SETU_TYPES_SHELL_VAR'] = 'from the shell';
    delete process.env['JWT_SECRET'];
    delete process.env['LEVEL'];
    try {
      expect(await h.run([], { fs, loadApp }), fs.read(OUTPUT)).toBe(0);
    } finally {
      for (const [name, value] of Object.entries({
        JWT_SECRET: had.jwt,
        LEVEL: had.level,
        SETU_TYPES_SHELL_VAR: had.shell,
      })) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    expect(seen['jwt']).toBe('a'.repeat(32));
    expect(seen['level']).toBe('info');
    expect(seen['kept']).toBe('from the shell');
  });

  it('stops an application whose start fails, and writes nothing', async () => {
    const h = harness();
    h.start.mockRejectedValue(new Error('database unreachable'));
    expect(await h.run()).toBe(1);
    expect(h.err.join('\n')).toContain('database unreachable');
    expect(h.stop).toHaveBeenCalledOnce();
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('reports an interrupt during start and writes nothing', async () => {
    const h = harness();
    const abort = new AbortController();
    h.start.mockImplementation(() => {
      abort.abort();
      return h.base.start();
    });
    const code = await runTypesCommand(parseArgs([]), { ...h.deps, interrupt: abort.signal });
    expect(code).toBe(130);
    expect(h.err).toEqual(['Interrupted; nothing was written.']);
    expect(h.stop).toHaveBeenCalledOnce();
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('refuses a workspace root and a folder without a project', async () => {
    const h = harness({ '/app/setu.workspace.json': '{"version":2,"members":[]}' });
    expect(await h.run()).toBe(1);
    expect(h.err.join('\n')).toContain('Run `setu types` in a member');
    expect(await h.run(['--dir', '/empty'])).toBe(1);
    expect(h.err.at(-1)).toContain('holds no deno.json, deno.jsonc or package.json');
  });
});

describe('setu types in a Deno project', () => {
  const DENO = '{"tasks":{"start":"deno run main.ts"}';
  const LISTED = `${DENO},"compilerOptions":{"types":["./src/setu-types.ts"]}}`;
  const seed = (contents: string, file = 'deno.json') => ({
    [`/app/${file}`]: contents,
    '/app/node_modules/@setu-ts/kernel/package.json': '{}',
  });

  it('writes the file, prints the line to add, exits 0 and leaves deno.json alone', async () => {
    const h = harness(seed(`${DENO}}`));
    expect(await h.run(), h.err.join('\n')).toBe(0);
    expect(h.fs.projectWrites).toEqual([OUTPUT]);
    expect(h.out.at(-1)).toBe(
      'deno.json does not list src/setu-types.ts, so `deno check` misses a wrong route name ' +
        'unless it reads that file another way. Set this line under "compilerOptions" in deno.json:\n' +
        '  "types": ["./src/setu-types.ts"]',
    );
    expect(h.err).toEqual([]);
  });

  it('--check fails on a current file until the line is there', async () => {
    const h = harness(seed(`${DENO}}`));
    expect(await h.run()).toBe(0);
    expect(await h.run(['--check'])).toBe(1);
    expect(h.out.at(-1)).toBe('src/setu-types.ts is up to date');
    expect(h.err.join('\n')).toContain('  "types": ["./src/setu-types.ts"]');
    await h.fs.writeFile('/app/deno.json', new TextEncoder().encode(LISTED));
    expect(await h.run(['--check'])).toBe(0);
    expect(await h.run()).toBe(0);
    expect(h.out.at(-1)).toBe(`unchanged ${OUTPUT}`);
  });

  it('--dry-run prints the line too, and exits 0', async () => {
    const h = harness(seed(`${DENO}}`));
    expect(await h.run(['--dry-run'])).toBe(0);
    expect(h.out.at(-1)).toContain('  "types": ["./src/setu-types.ts"]');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it.each([
    ['deno.jsonc with comments', 'deno.jsonc', '// why\n{"compilerOptions":{"types":['],
    ['deno.json with comments', 'deno.json', '{/* why */"compilerOptions":{"types":['],
  ])('reads %s, with and without the entry', async (_case, file, start) => {
    const manifest = (entries: string) => `${start}${entries}],},"tasks":{},}`;
    const without = harness(seed(manifest('"vite/client",'), file));
    expect(await without.run()).toBe(0);
    expect(without.out.at(-1)).toContain(
      `in ${file}:\n  "types": ["vite/client", "./src/setu-types.ts"]`,
    );
    expect(await without.run(['--check'])).toBe(1);
    const listed = harness(seed(manifest('"./src/setu-types.ts",'), file));
    expect(await listed.run()).toBe(0);
    expect(await listed.run(['--check'])).toBe(0);
  });

  it('asks for a custom --output, written as Deno reads it', async () => {
    const output = 'types/a#b%c.ts';
    const h = harness(seed(LISTED));
    expect(await h.run(['--output', output])).toBe(0);
    expect(h.out.at(-1)).toContain('"types": ["./src/setu-types.ts", "./types/a%23b%25c.ts"]');
    const listed = harness(seed(`${DENO},"compilerOptions":{"types":["./types/a%23b%25c.ts"]}}`));
    expect(await listed.run(['--output', output])).toBe(0);
    expect(await listed.run(['--output', `./types/../${output}`, '--check'])).toBe(0);
  });

  it('refuses a configuration that cannot be parsed before it starts the application', async () => {
    const h = harness(seed('{"tasks":'));
    for (const argv of [[], ['--check']]) expect(await h.run(argv)).toBe(1);
    expect(h.err.join('\n')).toContain('Cannot read /app/deno.json');
    expect(h.err.join('\n')).not.toContain('does not list');
    expect(h.deps.loadApp).not.toHaveBeenCalled();
  });

  it('says it cannot tell when the configuration breaks while the application runs', async () => {
    const h = harness(seed(`${DENO}}`));
    h.start.mockImplementation(async () => {
      await h.base.start();
      await h.fs.writeFile('/app/deno.json', new TextEncoder().encode('{'));
    });
    expect(await h.run()).toBe(0);
    expect(h.out.at(-1)).toMatch(/^Cannot tell whether Deno reads src\/setu-types\.ts: deno\.json/);
  });
});

describe('the installed @setu-ts/common', () => {
  it('is read from the project or a folder above it, and from nowhere else', async () => {
    const root = await mkdtemp(join(tmpdir(), 'setu-types-'));
    try {
      expect(await readCommonDeclarations(root)).toBeUndefined();
      const common = join(root, 'node_modules/@setu-ts/common');
      await mkdir(join(common, 'dist'), { recursive: true });
      await writeFile(join(common, 'dist/index.d.ts'), 'export type { AppRoutesOld };');
      expect(await missingRouteTypes(root)).toContain('cannot check route names');
      await writeFile(join(common, 'dist/index.d.ts'), 'export type { AppRoutes };');
      expect(await missingRouteTypes(root)).toBeUndefined();
      expect(await missingRouteTypes(join(root, 'apps/api'))).toBeUndefined();
      // Something other than a missing file is reported, not read as "not installed".
      await rm(join(common, 'dist/index.d.ts'));
      await mkdir(join(common, 'dist/index.d.ts'));
      await expect(readCommonDeclarations(root)).rejects.toMatchObject({ code: 'EISDIR' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

/**
 * `setu add database` without `--type` in a project that already uses a schema
 * tool: the tool's own arm is chosen, listed first at the question, and seen by
 * every reader of the type, so the memory store is never registered beside it.
 */
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.ts';
import type { PromptChoice, PromptSelection } from '../../src/prompt.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';

type Files = Readonly<Record<string, string>>;

/** A scaffolded REST project holding `files`, with `dependencies` declared. */
async function project(
  files: Files = {},
  dependencies: Files = {},
  options: { readonly runtime?: string; readonly answer?: PromptSelection } = {},
) {
  const fs = createFakeFs();
  const out: string[] = [];
  const err: string[] = [];
  const asked: { readonly question: string; readonly values: readonly string[] }[] = [];
  const run = (argv: readonly string[], cwd = '/work/svc') =>
    runCli(argv, {
      fs,
      cwd,
      now: () => 0,
      log: (line) => out.push(line),
      error: (line) => err.push(line),
      ...(options.answer === undefined
        ? {}
        : {
            ask: {
              select: (question: string, choices: readonly PromptChoice[]) => {
                asked.push({ question, values: choices.map((choice) => choice.value) });
                return Promise.resolve(options.answer!);
              },
            },
          }),
    });
  const runtime = options.runtime ?? 'node';
  expect(
    await run(['new', 'svc', '--template', 'rest', '--runtime', runtime, '--yes'], '/work'),
    err.join('\n'),
  ).toBe(0);
  const write = (path: string, text: string) =>
    fs.writeFile(`/work/svc/${path}`, new TextEncoder().encode(text));
  const manifestPath = runtime === 'deno' ? 'deno.json' : 'package.json';
  const field = runtime === 'deno' ? 'imports' : 'dependencies';
  const manifest = JSON.parse(fs.read(`/work/svc/${manifestPath}`)) as Record<string, Files>;
  manifest[field] = { ...manifest[field], ...dependencies };
  await write(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  for (const [path, text] of Object.entries(files)) await write(path, text);
  out.length = 0;
  err.length = 0;
  return { fs, out, err, asked, run, config: () => fs.read('/work/svc/setu.config.ts') };
}

const DRIZZLE = {
  'drizzle.config.ts': "export default { dialect: 'sqlite', schema: './src/schema.ts' };\n",
};
const PRISMA = { 'prisma.config.ts': "export default { schema: './prisma/schema.prisma' };\n" };

describe('setu add database without --type', () => {
  const CASES: readonly [string, Files, Files, 'drizzle' | 'prisma' | 'memory'][] = [
    ['drizzle.config.ts', DRIZZLE, {}, 'drizzle'],
    ['a pinned drizzle-kit', {}, { 'drizzle-kit': '^0.31.0' }, 'drizzle'],
    ['prisma.config.ts', PRISMA, {}, 'prisma'],
    ['a pinned prisma', {}, { prisma: '^7.0.0' }, 'prisma'],
    ['a declared @prisma/client', {}, { '@prisma/client': '^7.0.0' }, 'prisma'],
    ['drizzle beside @prisma/client', DRIZZLE, { '@prisma/client': '^7.0.0' }, 'drizzle'],
    ['drizzle-orm alone, as pgvector installs it', {}, { 'drizzle-orm': '*' }, 'memory'],
    ['no schema tool', {}, {}, 'memory'],
  ];
  it.each(CASES)('keeps the tool the project uses: %s', async (_name, files, dependencies, arm) => {
    const p = await project(files, dependencies);
    expect(await p.run(['add', 'database', '--yes']), p.err.join('\n')).toBe(0);
    expect(p.config().includes("DatabasePlugin({ type: 'memory' })")).toBe(arm === 'memory');
    const manifest = p.fs.read('/work/svc/package.json');
    expect(manifest.includes('drizzle-kit migrate')).toBe(arm === 'drizzle');
    expect(manifest.includes('prisma migrate dev')).toBe(arm === 'prisma');
    // No dialect was asked for, so none is named as the one the project lacks.
    expect(p.out.join('\n')).not.toContain("not 'postgresql'");
  });

  it('reads the tool in a Deno project from its import map', async () => {
    const p = await project({}, { '@prisma/client': 'npm:@prisma/client@^7' }, { runtime: 'deno' });
    expect(await p.run(['add', 'database', '--yes']), p.err.join('\n')).toBe(0);
    expect(p.config()).not.toContain('DatabasePlugin(');
    expect(p.out).toContain('db:generate: deno run -A --no-lock npm:prisma@7 generate');
    expect(p.out).toContain('db:deploy: deno run -A --no-lock npm:prisma@7 migrate deploy');
  });

  // drizzle-kit connects over the network, and opens a SQLite file with a native library.
  it.each([
    ['postgresql', '--allow-net'],
    ['sqlite', '--allow-ffi'],
  ])(
    'prints Drizzle commands Deno can run for %s, and writes their config',
    async (dialect, needs) => {
      const p = await project({}, {}, { runtime: 'deno' });
      const add = ['add', 'database', '--type', 'drizzle', '--dialect', dialect, '--yes'];
      expect(await p.run(add), p.err.join('\n')).toBe(0);
      const base = 'deno run --no-lock --allow-env --allow-read --allow-sys';
      expect(p.out.filter((line) => line.startsWith('db:'))).toEqual([
        `db:generate: ${base} --allow-write=drizzle npm:drizzle-kit@0.31 generate`,
        `db:migrate: ${base} ${needs} npm:drizzle-kit@0.31 migrate`,
        'db:migrate:test: deno run -A test/support/migrate.ts',
      ]);
      // The tool is no dependency of a Deno project, so its config cannot import it.
      const config = p.fs.read('/work/svc/drizzle.config.ts');
      expect(config).toContain(`dialect: '${dialect}'`);
      expect(config).not.toContain('drizzle-kit');
      // The tool lays its snapshots out in its own way, which a format check would reject.
      const manifest = JSON.parse(p.fs.read('/work/svc/deno.json')) as {
        fmt: { exclude: string[]; singleQuote: boolean };
      };
      expect(manifest.fmt.exclude.filter((entry) => entry === 'drizzle/')).toHaveLength(1);
      expect(manifest.fmt.singleQuote).toBe(true);
      // A later run keeps the file, and follows the dialect it names.
      await p.fs.writeFile(
        '/work/svc/drizzle.config.ts',
        new TextEncoder().encode(`// mine\n${config}`),
      );
      p.out.length = 0;
      expect(await p.run(['add', 'database', '--yes']), p.err.join('\n')).toBe(0);
      expect(p.fs.read('/work/svc/drizzle.config.ts')).toBe(`// mine\n${config}`);
      expect(p.out).toContain('left drizzle.config.ts unchanged: already present.');
      expect(p.out).toContain(`db:migrate: ${base} ${needs} npm:drizzle-kit@0.31 migrate`);
    },
  );

  it.each([
    ["out: './migrations'", '--allow-write=migrations', ['migrations/']],
    ["out: './/src/../db/'", '--allow-write=db', ['db/']],
    // drizzle-kit's own default, when the config sets none.
    ["schema: './src/database/schema.ts'", '--allow-write=drizzle', ['drizzle/']],
    // Outside the project, or all of it: nothing is taken from the formatter.
    ["out: '../shared'", '--allow-write=../shared', []],
    ["out: '/abs/db'", '--allow-write=/abs/db', []],
    ["out: '.'", '--allow-write=.', []],
    ["...shared, schema: './schema.ts'", '--allow-write', []],
    ["__proto__: shared, schema: './schema.ts'", '--allow-write', []],
    // A folder this cannot read is not guessed: the grant stays open rather than wrong.
    ["out: ['a', 'b'].join('/')", '--allow-write', []],
    ["out: './my migrations'", '--allow-write', []],
  ])('lets drizzle-kit write where a kept config says: %s', async (out, grant, added) => {
    const p = await project(
      { 'drizzle.config.ts': `export default { dialect: 'sqlite', ${out} };\n` },
      {},
      { runtime: 'deno' },
    );
    const excluded = (): string[] =>
      (JSON.parse(p.fs.read('/work/svc/deno.json')) as { fmt?: { exclude?: string[] } }).fmt
        ?.exclude ?? [];
    const before = excluded();
    const add = ['add', 'database', '--type', 'drizzle', '--dialect', 'sqlite', '--yes'];
    expect(await p.run(add), p.err.join('\n')).toBe(0);
    expect(p.out).toContain(
      `db:generate: deno run --no-lock --allow-env --allow-read --allow-sys ${grant} npm:drizzle-kit@0.31 generate`,
    );
    expect(excluded()).toEqual([...before, ...added]);
  });

  it('adds the Drizzle folder to the formatter only when it is missing and the run writes', async () => {
    const p = await project({}, {}, { runtime: 'deno' });
    const add = ['add', 'database', '--type', 'drizzle', '--yes'];
    const line = 'Added drizzle/ to fmt.exclude: drizzle-kit writes the migrations there.';
    expect(await p.run([...add, '--dry-run'])).toBe(0);
    expect(p.out).not.toContain(line);
    expect(await p.run(add)).toBe(0);
    expect(p.out).toContain(line);
    const manifest = JSON.parse(p.fs.read('/work/svc/deno.json')) as Record<string, unknown>;
    for (const [fmt, exclude] of [
      [{ exclude: ['./drizzle'] }, undefined],
      [{}, ['drizzle']],
      [{ exclude: 'drizzle' }, undefined],
      [[], undefined],
    ] as const) {
      const source = JSON.stringify({ ...manifest, fmt, ...(exclude ? { exclude } : {}) });
      await p.fs.writeFile('/work/svc/deno.json', new TextEncoder().encode(source));
      p.out.length = 0;
      expect(await p.run(add)).toBe(0);
      expect(p.out).not.toContain(line);
      expect(JSON.parse(p.fs.read('/work/svc/deno.json'))).toEqual(JSON.parse(source));
    }
  });

  it('writes the Prisma config on Deno, which its migrate commands need', async () => {
    const p = await project({}, {}, { runtime: 'deno' });
    expect(await p.run(['add', 'database', '--type', 'prisma', '--yes'])).toBe(0);
    expect(p.fs.read('/work/svc/prisma.config.ts')).toContain('datasource: { url }');
  });

  // The latest `prisma` is a major ahead of the one the scripts pin.
  it.each([
    ['node', 'npm install @prisma/client@7 @prisma/adapter-pg@7 pg'],
    ['bun', 'bun add @prisma/client@7 @prisma/adapter-pg@7 pg'],
    ['deno', 'deno add npm:@prisma/client@7 npm:@prisma/adapter-pg@7 npm:pg'],
  ] as const)('prints a Prisma install line at the pinned major on %s', async (runtime, line) => {
    for (const argv of [
      ['add', 'database', '--type', 'prisma', '--dry-run'],
      ['add', 'database', '--type', 'prisma'],
      ['add', 'database', 'cache', '--type', 'prisma'],
    ]) {
      const p = await project({}, {}, { runtime });
      expect(await p.run([...argv, '--yes']), p.err.join('\n')).toBe(0);
      expect(p.out).toContain(`  ${line}`);
      expect(p.out).toContain(
        '  App-owned clients (install them yourself): @prisma/client@7 @prisma/adapter-pg@7 pg',
      );
      expect(p.out.join('\n')).not.toMatch(/@prisma\/[a-z-]+(?!@7|[a-z-])/);
    }
  });

  it('plans a batch around the detected tool, its Compose service included', async () => {
    const p = await project({}, { 'drizzle-kit': '^0.31.0' });
    expect(await p.run(['add', 'database', 'cache', '--store', 'redis', '--yes'])).toBe(0);
    expect(p.config()).not.toContain("DatabasePlugin({ type: 'memory' })");
    const compose = p.fs.read('/work/svc/docker/compose.yaml');
    expect(compose).toContain('postgres:');
    expect(compose).toContain('redis:');
  });

  it('lists the detected tool first at the question, and takes the answer given', async () => {
    const p = await project(PRISMA, {}, { answer: { kind: 'answer', value: 'memory' } });
    expect(await p.run(['add', 'database']), p.err.join('\n')).toBe(0);
    expect(p.asked[0]).toMatchObject({ question: 'Choose the type for database-plugin' });
    expect(p.asked[0]!.values[0]).toBe('prisma');
    expect(p.asked[0]!.values).not.toContain('drizzle');
    expect(p.config()).toContain("DatabasePlugin({ type: 'memory' })");
  });

  it('refuses to choose between two schema tools, and writes nothing', async () => {
    const p = await project({ ...DRIZZLE, ...PRISMA }, { prisma: '^7.0.0' });
    const writes = [...p.fs.projectWrites];
    expect(await p.run(['add', 'database', '--yes'])).toBe(1);
    expect(p.err).toEqual([
      'Cannot choose a database --type: this project uses two schema tools, drizzle-kit (drizzle.config.ts) and prisma (prisma.config.ts, dependencies prisma). Remove one of them, or pass --type for a database that uses neither.',
    ]);
    expect(p.fs.projectWrites).toEqual(writes);
    expect(await p.run(['add', 'database', '--type', 'memory']), p.err.join('\n')).toBe(0);
    expect(p.config()).toContain("DatabasePlugin({ type: 'memory' })");
  });

  it('prints how to register a dialect the CLI does not scaffold, and writes nothing', async () => {
    const p = await project({
      'drizzle.config.ts': "export default { dialect: 'mysql', schema: './src/schema.ts' };\n",
    });
    const writes = [...p.fs.projectWrites];
    expect(await p.run(['add', 'database', '--yes'])).toBe(1);
    expect(p.err.join('\n')).toContain(
      "DatabasePlugin({ type: 'drizzle', options: { drizzleInstance, drizzleTables } })",
    );
    expect(p.fs.projectWrites).toEqual(writes);
  });

  it('keeps the D1 guidance on Workers, whatever schema tool is there', async () => {
    const p = await project(DRIZZLE, {}, { runtime: 'cloudflare-workers' });
    expect(await p.run(['add', 'database', '--yes']), p.err.join('\n')).toBe(0);
    expect(p.out.join('\n')).toContain('serve the database from D1');
  });
});

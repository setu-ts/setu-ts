/**
 * `setu add database --type drizzle` writes the project's own database files:
 * the schema the tables are exported from and the client module the
 * registration calls, with the registration beside them and the dialect driver
 * pinned exactly when the module is written. Each numbered rule of the task is
 * one named test.
 *
 * @module
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../../src/cli.ts';
import {
  DATABASE_CLIENT_PATH,
  DATABASE_OPTIONS_FACTORY,
  DATABASE_SCHEMA_PATH,
  DRIZZLE_TABLES_EXPRESSION,
  databaseClientFile,
  databaseSchemaFile,
} from '../../../src/templates/database-module.ts';
import { CLIENT_RANGES } from '../../../src/templates/client-dependencies.ts';
import { createFakeFs, createRecorder } from '../../fixtures/fake-fs.ts';

/** The rule-13 lines, in the order the command prints them. */
const FILES_LINE = `${DATABASE_SCHEMA_PATH} holds the tables; ${DATABASE_CLIENT_PATH} builds the options DatabasePlugin registers.`;
const START_LINE = '  Next: start the PostgreSQL service that DATABASE_URL names.';
const STEPS_LINE = `  Next: export a table from ${DATABASE_SCHEMA_PATH}, then run db:generate and db:migrate.`;

/** A scaffolded project and a runner inside it, in the shape the tests need. */
async function project(...options: readonly string[]) {
  const fs = createFakeFs();
  const out = createRecorder();
  const err = createRecorder();
  const run = (argv: readonly string[], cwd = '/work/svc') => {
    (out.lines as string[]).length = 0;
    (err.lines as string[]).length = 0;
    return runCli(argv, {
      fs,
      cwd,
      now: () => 0,
      log: out.sink,
      error: err.sink,
    });
  };
  expect(await run(['new', 'svc', '--yes', ...options], '/work'), err.text()).toBe(0);
  return {
    fs,
    out,
    err,
    run,
    has: (path: string) =>
      fs.stat(`/work/svc/${path}`).then(
        () => true,
        () => false,
      ),
    read: (path: string) => fs.read(`/work/svc/${path}`),
    write: (path: string, text: string) =>
      fs.writeFile(`/work/svc/${path}`, new TextEncoder().encode(text)),
  };
}

/** A project whose manifest edit names the driver (or does not), read back. */
function dependencies(h: Awaited<ReturnType<typeof project>>): Record<string, string> {
  return (JSON.parse(h.read('package.json')) as { dependencies: Record<string, string> })
    .dependencies;
}

describe('the generated database modules', () => {
  it('rule 12: the drizzleTables comment shows how to add a table under another name', () => {
    const client = databaseClientFile('postgresql', 'node');
    expect(client.path).toBe(DATABASE_CLIENT_PATH);
    expect(client.contents).toContain('{ ...tables, Outbox: schema.outbox }');
    expect(client.contents).toContain(`export function ${DATABASE_OPTIONS_FACTORY}()`);
    // The map is built from the schema's own exports, so an entry added beside
    // it is named once and read through schema.ts.
    expect(client.contents).toContain(DRIZZLE_TABLES_EXPRESSION);
  });

  it('renders the schema example and the client of both dialects', () => {
    for (const dialect of ['postgresql', 'sqlite'] as const) {
      const schema = databaseSchemaFile(dialect);
      expect(schema.path).toBe(DATABASE_SCHEMA_PATH);
      expect(schema.contents).toContain('the name getRepository() takes');
      expect(schema.contents).toContain('db:generate');
      expect(schema.contents).toContain('db:migrate');
      expect(schema.contents.trimEnd().endsWith('export {};')).toBe(true);
      expect(schema.contents).toContain(
        dialect === 'postgresql' ? 'drizzle-orm/pg-core' : 'drizzle-orm/sqlite-core',
      );
    }
    const postgres = databaseClientFile('postgresql', 'bun');
    expect(postgres.contents).toContain("from 'drizzle-orm/node-postgres'");
    expect(postgres.contents).toContain('connectionTimeoutMillis: 5000');
    expect(postgres.contents).toContain('database.$client.end()');
    expect(postgres.contents).toContain('process.env.DATABASE_URL');
    expect(postgres.contents).not.toContain('@libsql/client');
    const sqlite = databaseClientFile('sqlite', 'deno');
    expect(sqlite.contents).toContain("from '@libsql/client'");
    expect(sqlite.contents).toContain("from 'drizzle-orm/libsql'");
    expect(sqlite.contents).toContain('database.$client.close()');
    expect(sqlite.contents).not.toContain('node-postgres');
  });

  // The rendered module runs for real: importing it must neither read the
  // environment nor open the pool, and only a call does both.
  it('rule 1: importing the client module opens nothing and reads no environment; each call does', async () => {
    const directory = new URL('../../../.tmp/database-client-rule1/', import.meta.url);
    await mkdir(directory, { recursive: true });
    await writeFile(new URL('schema.ts', directory), databaseSchemaFile('postgresql').contents);
    await writeFile(
      new URL('client.ts', directory),
      databaseClientFile('postgresql', 'node').contents,
    );
    const previous = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const module_ = (await import(new URL('client.ts', directory).href)) as {
        databaseOptions: () => unknown;
      };
      // The import answered with the factory alone: a module-level read would
      // have thrown, and a module-level pool would have opened a socket.
      expect(typeof module_.databaseOptions).toBe('function');
      expect(() => module_.databaseOptions()).toThrow('DATABASE_URL is not set.');
      process.env.DATABASE_URL = 'postgresql://user:pass@127.0.0.1:5432/db';
      const options = module_.databaseOptions() as {
        drizzleTables: Record<string, unknown>;
        onClose: () => Promise<void> | void;
      };
      // The empty schema gives the empty map, and ending the pool it built
      // needs no connection: drizzle opens sockets lazily, first query first.
      expect(options.drizzleTables).toEqual({});
      await expect(options.onClose()).resolves.toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rule 7: keeps only the tables, under their export names, when the rendered map runs for real', async () => {
    const directory = new URL('../../../.tmp/database-tables-rule7/', import.meta.url);
    await mkdir(directory, { recursive: true });
    await writeFile(
      new URL('fixture.ts', directory),
      [
        "import { relations } from 'drizzle-orm';",
        "import { pgEnum, pgTable, pgView, text } from 'drizzle-orm/pg-core';",
        '',
        "export const users = pgTable('users', { id: text('id').primaryKey() });",
        "export const posts = pgTable('posts', { id: text('id').primaryKey() });",
        "export const mood = pgEnum('mood', ['up', 'down']);",
        'export const userRelations = relations(users, ({ many }) => ({ posts: many(posts) }));',
        "export const stats = pgView('stats').as((sq) => sq.select().from(users));",
        'export const notATable = 7;',
        '',
      ].join('\n'),
    );
    await writeFile(
      new URL('map.ts', directory),
      [
        "import { is, Table } from 'drizzle-orm';",
        "import * as schema from './fixture.ts';",
        '',
        `export const drizzleTables = ${DRIZZLE_TABLES_EXPRESSION};`,
        '',
      ].join('\n'),
    );
    try {
      const { drizzleTables } = (await import(new URL('map.ts', directory).href)) as {
        drizzleTables: Record<string, unknown>;
      };
      expect(Object.keys(drizzleTables).sort()).toEqual(['posts', 'users']);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('setu add database --type drizzle writes the database files', () => {
  it('rule 2: writes the files and the registration for --type drizzle, and nothing for prisma (control present)', async () => {
    const prisma = await project('--template', 'rest');
    expect(await prisma.run(['add', 'database', '--type', 'prisma']), prisma.err.text()).toBe(0);
    expect(await prisma.has(DATABASE_SCHEMA_PATH)).toBe(false);
    expect(await prisma.has(DATABASE_CLIENT_PATH)).toBe(false);
    expect(prisma.read('setu.config.ts')).not.toContain('DatabasePlugin(');
    expect(Object.keys(dependencies(prisma))).not.toContain('pg');

    const drizzle = await project('--template', 'rest');
    expect(await drizzle.run(['add', 'database', '--type', 'drizzle']), drizzle.err.text()).toBe(0);
    expect(await drizzle.has(DATABASE_SCHEMA_PATH)).toBe(true);
    expect(await drizzle.has(DATABASE_CLIENT_PATH)).toBe(true);
    expect(drizzle.read('setu.config.ts')).toContain(
      "DatabasePlugin({ type: 'drizzle', options: databaseOptions() })",
    );
    expect(drizzle.read('setu.config.ts')).toContain(
      `import { ${DATABASE_OPTIONS_FACTORY} } from './src/database/client.ts';`,
    );
  });

  it('rule 2: writes nothing on Cloudflare Workers, and everything on Node (controls)', async () => {
    const workers = await project('--template', 'rest', '--runtime', 'cloudflare-workers');
    const config = workers.read('setu.config.ts');
    const manifest = workers.read('package.json');
    expect(await workers.run(['add', 'database', '--type', 'drizzle'])).toBe(1);
    expect(workers.err.text()).toContain(
      '--type drizzle cannot apply on Cloudflare Workers: its driver opens a socket connection.',
    );
    expect(await workers.has(DATABASE_SCHEMA_PATH)).toBe(false);
    expect(await workers.has(DATABASE_CLIENT_PATH)).toBe(false);
    expect(workers.read('setu.config.ts')).toBe(config);
    expect(workers.read('package.json')).toBe(manifest);

    const node = await project('--template', 'rest');
    expect(await node.run(['add', 'database', '--type', 'drizzle']), node.err.text()).toBe(0);
    expect(await node.has(DATABASE_SCHEMA_PATH)).toBe(true);
  });

  it('rule 2: writes nothing while a database file already exists, and everything when neither exists (controls)', async () => {
    const mine = await project('--template', 'rest');
    await mine.write(DATABASE_SCHEMA_PATH, '// mine\n');
    const config = mine.read('setu.config.ts');
    expect(await mine.run(['add', 'database', '--type', 'drizzle']), mine.err.text()).toBe(0);
    expect(mine.read(DATABASE_SCHEMA_PATH)).toBe('// mine\n');
    expect(await mine.has(DATABASE_CLIENT_PATH)).toBe(false);
    // Nothing of the registration is written either: the output is as today.
    expect(mine.read('setu.config.ts')).toBe(config);
    expect(mine.out.text()).toContain(
      "In setu.config.ts: DatabasePlugin({ type: 'drizzle', options: { drizzleInstance, drizzleTables } })",
    );

    const fresh = await project('--template', 'rest');
    expect(await fresh.run(['add', 'database', '--type', 'drizzle']), fresh.err.text()).toBe(0);
    expect(await fresh.has(DATABASE_SCHEMA_PATH)).toBe(true);
    expect(await fresh.has(DATABASE_CLIENT_PATH)).toBe(true);
  });

  it('rule 2: writes nothing when the configuration already registers a database, and everything when it registers none (controls)', async () => {
    const registered = await project('--template', 'rest');
    expect(await registered.run(['add', 'database']), registered.err.text()).toBe(0);
    expect(registered.read('setu.config.ts')).toContain("DatabasePlugin({ type: 'memory' })");
    const config = registered.read('setu.config.ts');
    expect(
      await registered.run(['add', 'database', '--type', 'drizzle']),
      registered.err.text(),
    ).toBe(0);
    expect(await registered.has(DATABASE_SCHEMA_PATH)).toBe(false);
    expect(await registered.has(DATABASE_CLIENT_PATH)).toBe(false);
    expect(registered.read('setu.config.ts')).toBe(config);
    expect(registered.out.text()).toContain(
      "In setu.config.ts: DatabasePlugin({ type: 'drizzle', options: { drizzleInstance, drizzleTables } })",
    );

    const fresh = await project('--template', 'rest');
    expect(await fresh.run(['add', 'database', '--type', 'drizzle']), fresh.err.text()).toBe(0);
    expect(fresh.read('setu.config.ts')).toContain('options: databaseOptions()');
  });

  it('rule 2: writes nothing when the command cannot edit the configuration, and everything when it can (controls)', async () => {
    const withheld = await project('--template', 'rest');
    const config = 'export const createApp = () => buildMyApp();\n';
    await withheld.write('setu.config.ts', config);
    expect(await withheld.run(['add', 'database', '--type', 'drizzle']), withheld.err.text()).toBe(
      0,
    );
    expect(await withheld.has(DATABASE_SCHEMA_PATH)).toBe(false);
    expect(await withheld.has(DATABASE_CLIENT_PATH)).toBe(false);
    expect(withheld.read('setu.config.ts')).toBe(config);
    expect(Object.keys(dependencies(withheld))).not.toContain('pg');
    expect(Object.keys(dependencies(withheld))).not.toContain('@libsql/client');
    expect(withheld.out.text()).toContain(
      "In setu.config.ts: DatabasePlugin({ type: 'drizzle', options: { drizzleInstance, drizzleTables } })",
    );

    const editable = await project('--template', 'rest');
    expect(await editable.run(['add', 'database', '--type', 'drizzle']), editable.err.text()).toBe(
      0,
    );
    expect(await editable.has(DATABASE_SCHEMA_PATH)).toBe(true);
    expect(await editable.has(DATABASE_CLIENT_PATH)).toBe(true);
    expect(editable.read('setu.config.ts')).toContain('options: databaseOptions()');
  });

  it('rule 3: refuses when an existing database file cannot be read, and proceeds when it is absent', async () => {
    for (const denied of [DATABASE_SCHEMA_PATH, DATABASE_CLIENT_PATH]) {
      const h = await project('--template', 'rest');
      await h.write(denied, '// mine\n');
      const readFile = h.fs.readFile.bind(h.fs);
      h.fs.readFile = (path: string) =>
        path === `/work/svc/${denied}`
          ? Promise.reject(new Error('EACCES: permission denied'))
          : readFile(path);
      const writes = h.fs.projectWrites.length;
      expect(await h.run(['add', 'database', '--type', 'drizzle'])).toBe(1);
      expect(h.err.lines).toEqual([`Cannot read ${denied}: Error: EACCES: permission denied`]);
      expect(h.fs.projectWrites.slice(writes)).toEqual([]);
    }
    const absent = await project('--template', 'rest');
    expect(await absent.run(['add', 'database', '--type', 'drizzle']), absent.err.text()).toBe(0);
    expect(await absent.has(DATABASE_CLIENT_PATH)).toBe(true);
  });

  it('rule 4: registers the whole call on rest, microservice and minimal, with the client import', async () => {
    for (const template of ['rest', 'microservice', undefined] as const) {
      const h = await project(
        ...(template === undefined ? [] : (['--template', template] as const)),
      );
      expect(await h.run(['add', 'database', '--type', 'drizzle']), h.err.text()).toBe(0);
      const config = h.read('setu.config.ts');
      expect(config, `template ${template ?? 'minimal'}: registration`).toContain(
        "DatabasePlugin({ type: 'drizzle', options: databaseOptions() })",
      );
      expect(config, `template ${template ?? 'minimal'}: import`).toContain(
        `import { ${DATABASE_OPTIONS_FACTORY} } from './src/database/client.ts';`,
      );
      expect(h.out.text()).toContain(
        "setu.config.ts now registers DatabasePlugin({ type: 'drizzle', options: databaseOptions() }).",
      );
    }
  });

  it('rule 4: writes the database arm into the full-stack starter, and names nothing on a re-run', async () => {
    const h = await project('--template', 'full-stack');
    expect(await h.run(['add', 'database', '--type', 'drizzle']), h.err.text()).toBe(0);
    const config = h.read('setu.config.ts');
    expect(config).toContain("database: { type: 'drizzle', options: databaseOptions() }");
    expect(config).toContain(
      `import { ${DATABASE_OPTIONS_FACTORY} } from './src/database/client.ts';`,
    );
    expect(h.out.text()).toContain('wired database in setu.config.ts');
    expect(h.out.text()).not.toContain('In setu.config.ts: DatabasePlugin(');
    // The arm is the registration this command wrote: a second run names no
    // registration to add for it.
    (h.out.lines as string[]).length = 0;
    expect(await h.run(['add', 'database', '--type', 'drizzle']), h.err.text()).toBe(0);
    expect(h.read('setu.config.ts')).toBe(config);
    expect(h.out.text()).toContain('is already installed');
    expect(h.out.text()).not.toContain('In setu.config.ts:');
    expect(h.out.text()).not.toContain('database: { type');
  });

  it('rule 4: registers in a workspace member and pins the driver at the root and member', async () => {
    const fs = createFakeFs();
    const out = createRecorder();
    const err = createRecorder();
    const run = (argv: readonly string[], cwd: string) => {
      (out.lines as string[]).length = 0;
      (err.lines as string[]).length = 0;
      return runCli(argv, { fs, cwd, now: () => 0, log: out.sink, error: err.sink });
    };
    expect(await run(['new', 'ws', '--workspace', '--runtime', 'node'], '/app'), err.text()).toBe(
      0,
    );
    expect(await run(['g', 'app', 'api', '--template', 'rest', '--dir', '/app/ws'], '/app')).toBe(
      0,
    );
    const member = '/app/ws/apps/api';
    (out.lines as string[]).length = 0;
    expect(
      await run(['add', 'database', '--type', 'drizzle', '--dir', member], '/app'),
      err.text(),
    ).toBe(0);
    const config = fs.read(`${member}/setu.config.ts`);
    expect(config).toContain("DatabasePlugin({ type: 'drizzle', options: databaseOptions() })");
    expect(config).toContain(
      `import { ${DATABASE_OPTIONS_FACTORY} } from './src/database/client.ts';`,
    );
    const memberManifest = JSON.parse(fs.read(`${member}/package.json`)) as {
      dependencies: Record<string, string>;
    };
    expect(memberManifest.dependencies['pg']).toBe('^8.23.1');
    const rootManifest = JSON.parse(fs.read('/app/ws/package.json')) as {
      dependencies: Record<string, string>;
    };
    expect(rootManifest.dependencies['pg']).toBe('^8.23.1');
  });

  it('rule 5: pins the dialect driver only in the rule-2 case, on node, bun and deno', async () => {
    const node = await project('--template', 'rest');
    expect(await node.run(['add', 'database', '--type', 'drizzle']), node.err.text()).toBe(0);
    expect(dependencies(node)).toEqual(
      expect.objectContaining({
        'drizzle-orm': CLIENT_RANGES['drizzle-orm'],
        pg: '^8.23.1',
      }),
    );
    const bun = await project('--template', 'rest', '--runtime', 'bun');
    expect(await bun.run(['add', 'database', '--type', 'drizzle']), bun.err.text()).toBe(0);
    expect(dependencies(bun)['pg']).toBe('^8.23.1');
    const deno = await project('--template', 'rest', '--runtime', 'deno');
    expect(await deno.run(['add', 'database', '--type', 'drizzle']), deno.err.text()).toBe(0);
    expect(deno.read('deno.json')).toContain('npm:pg@^8.23.1');
    const sqlite = await project('--template', 'rest');
    expect(
      await sqlite.run(['add', 'database', '--type', 'drizzle', '--dialect', 'sqlite']),
      sqlite.err.text(),
    ).toBe(0);
    expect(dependencies(sqlite)['@libsql/client']).toBe('^0.18.0');
    expect(Object.keys(dependencies(sqlite))).not.toContain('pg');
  });

  it('rule 5: names the driver on the install line only when this run does not pin it (controls)', async () => {
    // Eligible: the run pins pg itself, so neither the Next line nor the
    // app-owned line names it.
    const eligible = await project('--template', 'rest');
    expect(await eligible.run(['add', 'database', '--type', 'drizzle']), eligible.err.text()).toBe(
      0,
    );
    const next = eligible.out.text().split('Next:\n')[1] ?? '';
    expect(next).not.toContain('pg');
    expect(eligible.out.text()).not.toContain('App-owned clients');

    // No configuration: the registration is printed, so the driver is still
    // the developer's to install, as today.
    const bare = await project('--template', 'rest');
    await bare.fs.rm('/work/svc/setu.config.ts');
    expect(await bare.run(['add', 'database', '--type', 'drizzle']), bare.err.text()).toBe(0);
    expect(Object.keys(dependencies(bare))).not.toContain('pg');
    expect(bare.out.text()).toContain('npm install pg');
    expect(bare.out.text()).toContain('App-owned clients (install them yourself): pg');

    // The files exist: a second run pins nothing, so the line names pg again.
    const second = await project('--template', 'rest');
    expect(await second.run(['add', 'database', '--type', 'drizzle']), second.err.text()).toBe(0);
    (second.out.lines as string[]).length = 0;
    expect(await second.run(['add', 'database', '--type', 'drizzle']), second.err.text()).toBe(0);
    expect(second.out.text()).not.toContain('npm install');

    // One batch on a fresh project: the database request pins the driver, so
    // the batch install line drops it; a later batch finds it in the manifest.
    const batch = await project('--template', 'rest');
    expect(
      await batch.run(['add', 'database', 'cache', '--type', 'drizzle']),
      batch.err.text(),
    ).toBe(0);
    expect(dependencies(batch)['pg']).toBe('^8.23.1');
    expect(batch.out.text().split('Next:\n')[1]).not.toContain('npm install pg');
    expect(
      await second.run(['add', 'database', 'cache', '--type', 'drizzle']),
      second.err.text(),
    ).toBe(0);
    expect(second.out.text().split('Next:\n')[1]).not.toContain('pg');
  });

  it.each([
    [
      'by name',
      "import { DatabasePlugin } from '@setu-ts/database-plugin';\nexport const database = DatabasePlugin();\n",
    ],
    [
      'through a namespace',
      "import * as db from '@setu-ts/database-plugin';\nexport const database = db.DatabasePlugin();\n",
    ],
  ])(
    'rule 4: writes none of the files when a file under src/ registers the database %s',
    async (_how, source) => {
      const h = await project('--template', 'rest');
      await h.write('src/plugins/database.ts', source);
      expect(await h.run(['add', 'database', '--type', 'drizzle']), h.err.text()).toBe(0);
      expect(h.read('setu.config.ts')).not.toContain('DatabasePlugin');
      expect(await h.has(DATABASE_CLIENT_PATH)).toBe(false);
      expect(h.out.text()).toContain(
        'A file under src/ already names DatabasePlugin, so this run wrote no registration and no src/database/ files.',
      );
      expect(h.out.text()).not.toContain('In setu.config.ts: DatabasePlugin');
      expect(h.out.text()).toContain('npm install pg');
      expect(h.out.text()).toContain('create it using');
    },
  );

  it('rule 4: a mention in a comment under src/ does not stop the files (control)', async () => {
    const h = await project('--template', 'rest');
    await h.write(
      'src/notes.ts',
      '// DatabasePlugin() is registered in setu.config.ts\nexport {};\n',
    );
    expect(await h.run(['add', 'database', '--type', 'drizzle']), h.err.text()).toBe(0);
    expect(await h.has(DATABASE_CLIENT_PATH)).toBe(true);
    expect(h.out.text()).not.toContain('A file under src/ already names');
  });

  it('rule 4: writes none of the files when a file under src/ cannot be read', async () => {
    const h = await project('--template', 'rest');
    await h.write('src/blocked.ts', 'export {};\n');
    const read = h.fs.readFile.bind(h.fs);
    h.fs.readFile = (path) =>
      String(path).endsWith('src/blocked.ts')
        ? Promise.reject(new Error('EACCES: permission denied'))
        : read(path);
    expect(await h.run(['add', 'database', '--type', 'drizzle']), h.err.text()).toBe(0);
    expect(await h.has(DATABASE_CLIENT_PATH)).toBe(false);
    expect(h.out.text()).toContain('In setu.config.ts: DatabasePlugin');
  });

  it('names the schema as read, not as a file to create, once it is written', async () => {
    const h = await project('--template', 'rest');
    for (let run = 0; run < 2; run += 1) {
      (h.out.lines as string[]).length = 0;
      expect(await h.run(['add', 'database', '--type', 'drizzle']), h.err.text()).toBe(0);
      expect(h.out.text()).toContain('Schema migrations read ');
      expect(h.out.text()).not.toContain('create it using');
    }
  });

  it('rule 6: renders the dialect the project runs, kept config included, and writes nothing for a kept config that names another schema (control)', async () => {
    const kept = await project('--template', 'rest');
    await kept.write(
      'drizzle.config.ts',
      [
        "import { defineConfig } from 'drizzle-kit';",
        'export default defineConfig({',
        "  dialect: 'sqlite',",
        `  schema: './${DATABASE_SCHEMA_PATH}',`,
        "  out: './drizzle',",
        '});',
        '',
      ].join('\n'),
    );
    expect(await kept.run(['add', 'database', '--type', 'drizzle']), kept.err.text()).toBe(0);
    expect(kept.read(DATABASE_CLIENT_PATH)).toContain('@libsql/client');
    expect(kept.read(DATABASE_CLIENT_PATH)).not.toContain('node-postgres');
    expect(await kept.has('docker/compose.yaml')).toBe(false);
    expect(kept.read('drizzle.config.ts')).toContain("dialect: 'sqlite'");

    const other = await project('--template', 'rest');
    await other.write(
      'drizzle.config.ts',
      [
        "import { defineConfig } from 'drizzle-kit';",
        'export default defineConfig({',
        "  dialect: 'postgresql',",
        "  schema: './src/db/tables.ts',",
        "  out: './drizzle',",
        '});',
        '',
      ].join('\n'),
    );
    const config = other.read('setu.config.ts');
    expect(await other.run(['add', 'database', '--type', 'drizzle']), other.err.text()).toBe(0);
    expect(await other.has(DATABASE_SCHEMA_PATH)).toBe(false);
    expect(await other.has(DATABASE_CLIENT_PATH)).toBe(false);
    expect(other.read('setu.config.ts')).toBe(config);
    expect(Object.keys(dependencies(other))).not.toContain('pg');
    expect(other.out.text()).toContain(
      "In setu.config.ts: DatabasePlugin({ type: 'drizzle', options: { drizzleInstance, drizzleTables } })",
    );
    expect(other.out.text()).toContain('left drizzle.config.ts unchanged: already present.');
    expect(other.out.text()).toContain(
      'Schema migrations read the schema drizzle.config.ts names. ',
    );
  });

  it('rule 8: a second run changes nothing and prints no registration to add (control: the first does)', async () => {
    const h = await project('--template', 'rest');
    expect(await h.run(['add', 'database', '--type', 'drizzle']), h.err.text()).toBe(0);
    expect(h.out.text()).toContain(
      "setu.config.ts now registers DatabasePlugin({ type: 'drizzle', options: databaseOptions() }).",
    );
    const config = h.read('setu.config.ts');
    const schema = h.read(DATABASE_SCHEMA_PATH);
    const client = h.read(DATABASE_CLIENT_PATH);
    const manifest = h.read('package.json');
    (h.out.lines as string[]).length = 0;
    expect(await h.run(['add', 'database', '--type', 'drizzle']), h.err.text()).toBe(0);
    expect(h.out.text()).toContain('is already installed');
    expect(h.read('setu.config.ts')).toBe(config);
    expect(h.read(DATABASE_SCHEMA_PATH)).toBe(schema);
    expect(h.read(DATABASE_CLIENT_PATH)).toBe(client);
    expect(h.read('package.json')).toBe(manifest);
    expect(h.out.text()).not.toContain('In setu.config.ts:');
    expect(h.out.text()).not.toContain('Register DatabasePlugin(');
  });

  it('rule 9: a dry run lists the same files and prints the same messages, and writes nothing (control: the run writes)', async () => {
    const h = await project('--template', 'rest');
    const command = ['add', 'database', '--type', 'drizzle'];
    expect(await h.run([...command, '--dry-run']), h.err.text()).toBe(0);
    const planned = h.out.lines.flatMap(
      (line) => /^would (?:create|update) (.+)$/.exec(line)?.[1] ?? [],
    );
    const printed = h.out.lines.filter(
      (line) => line === FILES_LINE || line === START_LINE || line === STEPS_LINE,
    );
    expect(planned).toContain(`/work/svc/${DATABASE_SCHEMA_PATH}`);
    expect(planned).toContain(`/work/svc/${DATABASE_CLIENT_PATH}`);
    expect(await h.has(DATABASE_SCHEMA_PATH)).toBe(false);
    expect(await h.has(DATABASE_CLIENT_PATH)).toBe(false);
    expect(await h.run(command), h.err.text()).toBe(0);
    expect(
      h.out.lines.flatMap((line) => /^(?:created|updated) (.+)$/.exec(line)?.[1] ?? []),
    ).toEqual(planned);
    expect(
      h.out.lines.filter(
        (line) => line === FILES_LINE || line === START_LINE || line === STEPS_LINE,
      ),
    ).toEqual(printed);
  });

  it('rule 10: prisma and Cloudflare Workers behave as today, with the drizzle and memory controls', async () => {
    const prisma = await project('--template', 'rest');
    expect(await prisma.run(['add', 'database', '--type', 'prisma']), prisma.err.text()).toBe(0);
    expect(await prisma.has('prisma.config.ts')).toBe(true);
    expect(await prisma.has(DATABASE_SCHEMA_PATH)).toBe(false);
    expect(await prisma.has(DATABASE_CLIENT_PATH)).toBe(false);
    expect(prisma.out.text()).toContain(
      'App-owned clients (install them yourself): @prisma/client@7 @prisma/adapter-pg@7 pg',
    );
    // The control: the same project takes the drizzle files.
    const drizzle = await project('--template', 'rest');
    expect(await drizzle.run(['add', 'database', '--type', 'drizzle']), drizzle.err.text()).toBe(0);
    expect(await drizzle.has(DATABASE_CLIENT_PATH)).toBe(true);

    // On Workers the memory arm prints the D1 guidance, as today, and the
    // drizzle refusal stands (control where the run does write).
    const memory = await project('--template', 'rest', '--runtime', 'cloudflare-workers');
    expect(await memory.run(['add', 'database', '--type', 'memory']), memory.err.text()).toBe(0);
    expect(memory.out.text()).toContain('serve the database from D1');
    const refused = await project('--template', 'rest', '--runtime', 'cloudflare-workers');
    expect(await refused.run(['add', 'database', '--type', 'drizzle'])).toBe(1);
  });

  it('rule 13: names the two files and the next steps in order, PostgreSQL only for starting the database', async () => {
    const postgres = await project('--template', 'rest');
    expect(await postgres.run(['add', 'database', '--type', 'drizzle']), postgres.err.text()).toBe(
      0,
    );
    const text = postgres.out.text();
    expect(text).toContain(FILES_LINE);
    expect(text).toContain(START_LINE);
    expect(text).toContain(STEPS_LINE);
    expect(text.indexOf(FILES_LINE)).toBeLessThan(text.indexOf(START_LINE));
    expect(text.indexOf(START_LINE)).toBeLessThan(text.indexOf(STEPS_LINE));

    const sqlite = await project('--template', 'rest');
    expect(
      await sqlite.run(['add', 'database', '--type', 'drizzle', '--dialect', 'sqlite']),
      sqlite.err.text(),
    ).toBe(0);
    expect(sqlite.out.text()).toContain(FILES_LINE);
    expect(sqlite.out.text()).toContain(STEPS_LINE);
    expect(sqlite.out.text()).not.toContain('start the PostgreSQL service');
  });
});

describe('agent-runs beside the generated database files', () => {
  it('rule 11: still adds its export to the generated schema and names the client map (control without the generated client)', async () => {
    const h = await project('--template', 'rest');
    expect(await h.run(['add', 'database', '--type', 'drizzle']), h.err.text()).toBe(0);
    const schemaBefore = h.read(DATABASE_SCHEMA_PATH);
    expect(await h.run(['add', 'agent-runs']), h.err.text()).toBe(0);
    // The export reaches the client module through the schema's own re-export,
    // and the runs' tables keep their entity names, not the export names.
    expect(h.read(DATABASE_SCHEMA_PATH)).toBe(
      `${schemaBefore}export * from './agent-run-tables.ts';\n`,
    );
    expect(h.read('src/database/agent-run-tables.ts')).toContain('AgentRun: agentRuns');
    expect(h.out.text()).toContain(
      `add ...schema.AGENT_RUN_TABLES to drizzleTables in ${DATABASE_CLIENT_PATH}, then run db:generate and db:migrate.`,
    );

    // A client module of the project's own has no table map to name.
    const own = await project('--template', 'rest');
    await own.write(DATABASE_CLIENT_PATH, 'export const mine = 1;\n');
    expect(await own.run(['add', 'database', '--type', 'drizzle']), own.err.text()).toBe(0);
    expect(await own.run(['add', 'agent-runs']), own.err.text()).toBe(0);
    expect(own.out.text()).toContain('pass ...AGENT_RUN_TABLES');

    // Control: with no generated client module, the message is as today — a
    // project whose database the CLI cannot build the files beside (here:
    // already registered) still gets the export and the old line.
    const memory = await project('--template', 'rest');
    expect(await memory.run(['add', 'database']), memory.err.text()).toBe(0);
    await memory.write(
      'drizzle.config.ts',
      [
        "import { defineConfig } from 'drizzle-kit';",
        'export default defineConfig({',
        "  dialect: 'postgresql',",
        `  schema: './${DATABASE_SCHEMA_PATH}',`,
        "  out: './drizzle',",
        '});',
        '',
      ].join('\n'),
    );
    expect(await memory.run(['add', 'database', '--type', 'drizzle']), memory.err.text()).toBe(0);
    expect(await memory.has(DATABASE_CLIENT_PATH)).toBe(false);
    expect(await memory.run(['add', 'agent-runs']), memory.err.text()).toBe(0);
    expect(memory.read(DATABASE_SCHEMA_PATH)).toBe("export * from './agent-run-tables.ts';\n");
    expect(memory.out.text()).toContain(
      "pass ...AGENT_RUN_TABLES from src/database/agent-run-tables.ts in DatabasePlugin's drizzleTables",
    );
  });
});

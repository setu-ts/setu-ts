/**
 * The project-local database modules `setu add database --type drizzle`
 * writes: the schema the project exports its tables from, and the client
 * module the registration calls.
 *
 * The client is built in its OWN module rather than inline in `setu.config.ts`
 * for the reason `templates/vector-store-module.ts` gives: the configuration
 * classifier (`devtool/sources.ts`) accepts only framework and relative
 * imports, so an `import { drizzle } from 'drizzle-orm/node-postgres'` line
 * there made the whole configuration unclassifiable (`setu.W001`), which hid
 * every other wiring finding. A relative import of this module keeps it
 * decidable.
 *
 * @module
 */

import type { TargetRuntime } from '../constants.ts';
import type { GeneratedFile } from '../utils/file-writer.ts';
import { workspaceProfile } from '../workspace/runtime-profile.ts';

/** The schema module's path, relative to the project root.
 *
 * @since 0.15.0
 */
export const DATABASE_SCHEMA_PATH = 'src/database/schema.ts';

/** The client module's path, relative to the project root.
 *
 * @since 0.15.0
 */
export const DATABASE_CLIENT_PATH = 'src/database/client.ts';

/** The client module's exported factory, which the registration calls.
 *
 * @since 0.15.0
 */
export const DATABASE_OPTIONS_FACTORY = 'databaseOptions';

/** A SQL dialect the generated client module renders.
 *
 * @since 0.15.0
 */
export type DatabaseDialect = 'postgresql' | 'sqlite';

/**
 * The expression `drizzleTables` is built from: every export of `schema.ts`
 * that is a Drizzle table, under its export name. Kept as one constant so the
 * template and its test use the same text against the real drizzle-orm — an enum, a
 * relation and a view must stay out of it, because only tables have
 * repositories.
 *
 * @since 0.15.0
 */
export const DRIZZLE_TABLES_EXPRESSION =
  'Object.fromEntries(Object.entries(schema).filter(([, value]) => is(value, Table)))';

/** The commented two-line example the schema module shows, per dialect. */
const SCHEMA_EXAMPLES: Readonly<Record<DatabaseDialect, readonly [string, string]>> = {
  postgresql: [
    "import { pgTable, text } from 'drizzle-orm/pg-core';",
    "export const users = pgTable('users', { id: text('id').primaryKey() });",
  ],
  sqlite: [
    "import { sqliteTable, text } from 'drizzle-orm/sqlite-core';",
    "export const users = sqliteTable('users', { id: text('id').primaryKey() });",
  ],
};

/**
 * The schema module's file: the place every table of the application is
 * exported from, until the project fills it with real tables.
 *
 * @param dialect - The dialect the project runs, for its example
 * @returns The generated `src/database/schema.ts`
 * @since 0.15.0
 */
export function databaseSchemaFile(dialect: DatabaseDialect): GeneratedFile {
  const [importLine, tableLine] = SCHEMA_EXAMPLES[dialect];
  return {
    path: DATABASE_SCHEMA_PATH,
    contents: `/**
 * The database tables of this application.
 *
 * Export each table here: the export's name is the name getRepository() takes.
 * When you add a table, run db:generate and then db:migrate to apply it.
 *
 * ${importLine}
 * ${tableLine}
 */
export {};
`,
  };
}

/**
 * The client module's file, for the dialect the project runs.
 *
 * The text is written as `deno fmt` and Prettier lay it out at the 100 columns
 * generated projects use, so both leave it unchanged.
 *
 * @param dialect - The dialect the project runs
 * @param runtime - The project's runtime, for its environment read
 * @returns The generated `src/database/client.ts`
 * @since 0.15.0
 */
export function databaseClientFile(
  dialect: DatabaseDialect,
  runtime: TargetRuntime,
): GeneratedFile {
  const url = workspaceProfile(runtime).envGet('DATABASE_URL');
  // PostgreSQL's pool comes from the URL; SQLite's client is built first and
  // handed to Drizzle. The header explains what runs when, so a reader of the
  // generated file knows an import opens nothing.
  const imports =
    dialect === 'postgresql'
      ? `import { is, Table } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createDrizzleDatabase } from '@setu-ts/database-plugin';
import type { DrizzleAdapterOptions } from '@setu-ts/database-plugin';
import * as schema from './schema.ts';`
      : `import { is, Table } from 'drizzle-orm';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { createDrizzleDatabase } from '@setu-ts/database-plugin';
import type { DrizzleAdapterOptions } from '@setu-ts/database-plugin';
import * as schema from './schema.ts';`;
  const databaseStatement =
    dialect === 'postgresql'
      ? `  const database = drizzle({
    connection: { connectionString: url, connectionTimeoutMillis: 5000 },
  });`
      : '  const database = drizzle(createClient({ url, timeout: 5000 }));';
  // Drizzle built the client from the URL, so this module ends it at shutdown:
  // the Node driver's pool ends with end(), the libsql client with close().
  const shutdown =
    dialect === 'postgresql'
      ? '    onClose: () => database.$client.end(),'
      : '    onClose: () => database.$client.close(),';
  return {
    path: DATABASE_CLIENT_PATH,
    contents: `/**
 * Builds the options DatabasePlugin registers, beside the tables in schema.ts.
 *
 * The factory runs each time createApp() is called: it reads DATABASE_URL and
 * opens a connection pool then. Importing this module does neither.
 */
${imports}

/**
 * The options of the application's database: the pool, the tables and the
 * shutdown that ends it. Throws when DATABASE_URL is not set.
 *
 * @returns The options DatabasePlugin registers
 */
export function ${DATABASE_OPTIONS_FACTORY}(): DrizzleAdapterOptions {
  const url = ${url};
  if (!url) throw new Error('DATABASE_URL is not set.');
${databaseStatement}
  // Every table schema.ts exports, under its export name.
  const tables = ${DRIZZLE_TABLES_EXPRESSION};
  return {
    drizzleInstance: createDrizzleDatabase(database, (db, work) => db.transaction(work)),
    // Some packages ask for a table by a fixed name. Add it like this:
    // { ...tables, Outbox: schema.outbox }
    drizzleTables: tables,
${shutdown}
  };
}
`,
  };
}

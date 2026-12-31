/** Additive schema-migration tooling; data migrations remain a separate CLI seam. @module */
import { posix } from 'node:path';
import type { IFileSystem } from '@setu-ts/common';
import type { TargetRuntime } from '../constants.ts';
import { CLIENT_RANGES, type ClientPackage } from '../templates/client-dependencies.ts';
import { localDotenvPath, nodeDotenvFiles } from '../templates/env-file.ts';
import { joinPath, readExistingText } from '../utils/file-writer.ts';
import { readJsonManifest } from '../utils/manifest-reader.ts';
import { escapeName } from '../utils/names.ts';
import { loadConfigParser, parseFile } from '../diagnostics/config-ast.ts';
import {
  type AstNode,
  field,
  identifierName,
  isNode,
  nodeList,
  stringValue,
} from '../diagnostics/ast.ts';

/** The schema tool each `--type` arm scaffolds: the package pinned, and its config file. */
type SchemaToolArm = 'drizzle' | 'prisma';
const SCHEMA_TOOLS: Readonly<
  Record<SchemaToolArm, { readonly tool: string; readonly config: string }>
> = {
  drizzle: { tool: 'drizzle-kit', config: 'drizzle.config.ts' },
  prisma: { tool: 'prisma', config: 'prisma.config.ts' },
};

/**
 * A package at the release line a {@linkcode CLIENT_RANGES} entry pins, for a command the
 * user runs: `@7` for `^7.10.0`, `@0.31` for `^0.31.11`. It holds no character a shell reads.
 */
function atPinnedLine(name: string, pin: ClientPackage): string {
  const [, major, minor] = /(\d+)\.(\d+)/.exec(CLIENT_RANGES[pin]!)!;
  return `${name}@${major === '0' ? `0.${minor}` : major}`;
}

/** A Prisma package at the major of the tool: its client and adapters must share it. */
export function prismaSpec(name: string): string {
  return atPinnedLine(name, 'prisma');
}

/**
 * A schema tool's command as Deno runs it, where nothing installs the tool. `--no-lock` keeps the
 * tool out of the project's `deno.lock`.
 *
 * drizzle-kit gets the permissions it uses: it writes migrations to one folder, and
 * migrates over the network, or through a native library for a SQLite file. Prisma
 * downloads and starts a native engine, which named permissions would not contain.
 *
 * @param output - The folder migrations are written to, when it is known
 */
function denoCommand(command: string, dialect: string, output: string | undefined): string {
  const [tool, ...rest] = command.split(' ');
  if (tool === 'prisma')
    return `deno run -A --no-lock npm:${prismaSpec('prisma')} ${rest.join(' ')}`;
  const needs =
    rest[0] === 'generate'
      ? `--allow-write${output === undefined ? '' : `=${output}`}`
      : dialect === 'sqlite'
        ? '--allow-ffi'
        : '--allow-net';
  return `deno run --no-lock --allow-env --allow-read --allow-sys ${needs} npm:${atPinnedLine('drizzle-kit', 'drizzle-kit')} ${rest.join(' ')}`;
}

/** Manifest sections that can pin a package. */
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

/**
 * Whether a command runs the schema tool's binary: one whitespace-delimited
 * token equal to the binary, optionally prefixed with Deno's `npm:` and
 * optionally carrying an `@version` suffix — `drizzle-kit generate`,
 * `npx drizzle-kit generate`, `deno run -A npm:drizzle-kit generate`,
 * `npx drizzle-kit@0.31 generate`. A longer word that merely contains the
 * binary is not a run. A word that merely mentions the binary (`echo prisma`)
 * counts too: a refusal that names the script beats a second schema tool
 * scaffolded silently.
 */
function runsBinary(command: string, binary: string): boolean {
  return command.split(/\s+/).some((token) => {
    const spec = token.startsWith('npm:') ? token.slice('npm:'.length) : token;
    const at = spec.indexOf('@');
    return (at === -1 ? spec : spec.slice(0, at)) === binary;
  });
}

/**
 * The `db:` entries of one manifest's command map whose command runs the
 * schema tool's binary: the name of each, in the manifest's own order.
 */
function dbCommandNames(map: Record<string, unknown>, binary: string): readonly string[] {
  return Object.entries(map)
    .filter(
      ([name, command]) =>
        name.startsWith('db:') && typeof command === 'string' && runsBinary(command, binary),
    )
    .map(([name]) => name);
}

/**
 * Every trace a schema tool left in the project: its config file, its package
 * pinned in any npm dependency field, and each `db:` script (npm) or `db:` task
 * (Deno) whose command runs its binary (see {@linkcode runsBinary}). Empty for a
 * folder with no manifest at all: the command's own not-a-project refusal comes
 * first, so a stray config file alone says nothing.
 */
async function schemaToolTraces(
  fs: IFileSystem,
  dir: string,
  arm: SchemaToolArm,
): Promise<readonly string[]> {
  const { tool, config } = SCHEMA_TOOLS[arm];
  const npm = await readJsonManifest(fs, joinPath(dir, 'package.json'));
  const denoJson = await readJsonManifest(fs, joinPath(dir, 'deno.json'));
  const deno =
    denoJson.kind === 'missing'
      ? await readJsonManifest(fs, joinPath(dir, 'deno.jsonc'))
      : denoJson;
  if (npm.kind === 'missing' && deno.kind === 'missing') return [];
  const found: string[] = [];
  if ((await readExistingText(fs, joinPath(dir, config))) !== undefined) found.push(config);
  if (npm.kind === 'ok' && typeof npm.value === 'object' && npm.value !== null) {
    const parsed = npm.value as Record<string, unknown>;
    for (const field of DEPENDENCY_FIELDS)
      if (pins(parsed[field], tool)) found.push(`${field} ${tool}`);
    const scripts = parsed['scripts'];
    if (scripts !== null && typeof scripts === 'object' && !Array.isArray(scripts))
      for (const name of dbCommandNames(scripts as Record<string, unknown>, tool))
        found.push(`script ${escapeName(name)}`);
  }
  if (deno.kind === 'ok' && typeof deno.value === 'object' && deno.value !== null) {
    const tasks = (deno.value as Record<string, unknown>)['tasks'];
    if (tasks !== null && typeof tasks === 'object' && !Array.isArray(tasks))
      for (const name of dbCommandNames(tasks as Record<string, unknown>, tool))
        found.push(`task ${escapeName(name)}`);
  }
  return found;
}

/** Whether a manifest section names a package. */
function pins(section: unknown, name: string): boolean {
  return section !== null && typeof section === 'object' && Object.hasOwn(section, name);
}

/**
 * Whether a manifest declares `@prisma/client`, the part of Prisma an
 * application imports, in an npm dependency field or a Deno import map.
 */
async function declaresPrismaClient(fs: IFileSystem, dir: string): Promise<boolean> {
  for (const file of ['package.json', 'deno.json', 'deno.jsonc']) {
    const manifest = await readJsonManifest(fs, joinPath(dir, file));
    if (manifest.kind !== 'ok' || typeof manifest.value !== 'object' || manifest.value === null)
      continue;
    const parsed = manifest.value as Record<string, unknown>;
    if ([...DEPENDENCY_FIELDS, 'imports'].some((field) => pins(parsed[field], '@prisma/client')))
      return true;
  }
  return false;
}

/** The schema tool a project already uses, for `setu add database` without `--type`. */
export type ExistingSchemaTool =
  | { readonly kind: 'none' }
  | { readonly kind: 'arm'; readonly arm: SchemaToolArm }
  | { readonly kind: 'both'; readonly refusal: string };

/**
 * Reads which schema tool a project already uses, so `setu add database`
 * without `--type` keeps it instead of registering the memory store beside it.
 *
 * A tool is in use when {@linkcode otherSchemaToolRefusal} would name a trace of
 * it. `@prisma/client` alone selects Prisma; beside Drizzle's own tool it does
 * not count. `drizzle-orm` selects nothing: the pgvector store installs it.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project directory
 * @returns The tool, `none`, or the refusal when the project holds both
 */
export async function existingSchemaTool(
  fs: IFileSystem,
  dir: string,
): Promise<ExistingSchemaTool> {
  const drizzle = await schemaToolTraces(fs, dir, 'drizzle');
  const prisma = await schemaToolTraces(fs, dir, 'prisma');
  if (drizzle.length > 0 && prisma.length > 0)
    return {
      kind: 'both',
      refusal:
        'Cannot choose a database --type: this project uses two schema tools, ' +
        `drizzle-kit (${drizzle.join(', ')}) and prisma (${prisma.join(', ')}). ` +
        'Remove one of them, or pass --type for a database that uses neither.',
    };
  if (drizzle.length > 0) return { kind: 'arm', arm: 'drizzle' };
  if (prisma.length > 0 || (await declaresPrismaClient(fs, dir)))
    return { kind: 'arm', arm: 'prisma' };
  return { kind: 'none' };
}

/**
 * The refusal `setu add database --type <arm>` earns when the project already
 * holds the OTHER schema tool, or `undefined` when it holds none of it (see
 * {@linkcode schemaToolTraces}). The refusal names every trace found, so the
 * developer can remove them all.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project directory
 * @param type - The `--type` arm the request selected
 * @returns The refusal line, or undefined when no other tool is present
 */
export async function otherSchemaToolRefusal(
  fs: IFileSystem,
  dir: string,
  type: string,
): Promise<string | undefined> {
  if (type !== 'drizzle' && type !== 'prisma') return undefined;
  const other = type === 'drizzle' ? 'prisma' : 'drizzle';
  const found = await schemaToolTraces(fs, dir, other);
  if (found.length === 0) return undefined;
  // One trace named is one thing to remove; the plural is for several.
  const remove = found.length === 1 ? 'it' : 'them';
  return (
    `Cannot add database --type ${type}: this project already uses ${SCHEMA_TOOLS[other].tool} ` +
    `(${found.join(', ')}). Remove ${remove} first, or keep --type ${other}.`
  );
}

/**
 * The dialect an existing `drizzle.config.ts` names, or `undefined` when the
 * project has none, the config cannot be parsed, or the reader cannot be sure
 * of its dialect. The reader fails closed: it reads only an inline
 * `export default defineConfig({ … })`, with `defineConfig` imported from
 * `drizzle-kit`, or `export default { … }`, either optionally wrapped in
 * `satisfies` or `as`, whose properties are all plain `key: value` pairs with
 * one `dialect` string. These shapes name none, and the caller says so: a
 * binding (its object can be changed after it is declared), a spread, a
 * computed or quoted key, a `__proto__` key, a getter, another or a local
 * `defineConfig`, any
 * mention of `module` or `exports` anywhere in the file (drizzle-kit loads
 * `default ?? module`, so they may hand it another config), or no default
 * export. The reader trusts the inline literal it reads: a change made to it at
 * run time — through a self-import, `require.cache` or `eval` — is not seen. A
 * kept config is the dialect the project actually runs, and a later run's flag
 * only plans around it — the schema tool's driver, the pg type pin, the
 * default `DATABASE_URL` and the Compose service all follow the kept config,
 * not the flag.
 *
 * The dialect is read from the parsed AST, not the raw text: a comment carrying
 * `dialect: 'sqlite'` above the real `dialect: 'postgresql'` is not the
 * config's dialect, and a text scan reads it as SQLite.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project directory
 * @returns The dialect the kept config names, when it names one
 */
export async function existingDrizzleDialect(
  fs: IFileSystem,
  dir: string,
): Promise<string | undefined> {
  const existing = await readExistingText(fs, joinPath(dir, 'drizzle.config.ts'));
  return existing === undefined ? undefined : await configString(existing, 'dialect');
}

/** The Drizzle schema file the CLI's own `drizzle.config.ts` names. */
export const DRIZZLE_SCHEMA_PATH = 'src/database/schema.ts';

/**
 * Whether a kept `drizzle.config.ts` names another schema than the CLI's, or names it in a
 * way the CLI cannot read.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project directory
 * @returns `false` when there is no config, or it names {@linkcode DRIZZLE_SCHEMA_PATH}
 */
export async function namesOtherDrizzleSchema(fs: IFileSystem, dir: string): Promise<boolean> {
  const existing = await readExistingText(fs, joinPath(dir, 'drizzle.config.ts'));
  if (existing === undefined) return false;
  const schema = await configString(existing, 'schema');
  return schema === undefined || posix.normalize(schema) !== DRIZZLE_SCHEMA_PATH;
}

/**
 * The folder drizzle-kit writes migrations to: the one a kept `drizzle.config.ts` names, or
 * `drizzle`, which is the tool's default and the one the CLI's own config names.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project directory
 * @returns The folder without a trailing slash, or `undefined` when a kept config cannot be
 *   read, or names a folder with anything but ASCII letters, digits, `_`, `.`, `/` and `-`
 */
export async function drizzleOutput(fs: IFileSystem, dir: string): Promise<string | undefined> {
  const existing = await readExistingText(fs, joinPath(dir, 'drizzle.config.ts'));
  if (existing === undefined) return 'drizzle';
  const output = await configString(existing, 'out', 'drizzle');
  if (output === undefined || !/^[\w./-]+$/.test(output)) return undefined;
  return posix.normalize(`${output}/`).slice(0, -1) || '/';
}

/**
 * One string a `drizzle.config.ts` sets, under the rules of {@linkcode existingDrizzleDialect}.
 *
 * @param absent - What a config that can be read and does not set the name gives
 */
async function configString(
  existing: string,
  name: string,
  absent?: string,
): Promise<string | undefined> {
  const file = parseFile(await loadConfigParser(), existing, false, 'drizzle.config.ts');
  if (file === undefined || mentionsModule(file.program)) return undefined;
  const body = nodeList(field(file.program, 'body'));
  const declared = body.find((statement) => statement.type === 'ExportDefaultDeclaration');
  const declaration = declared === undefined ? undefined : field(declared, 'declaration');
  if (!isNode(declaration)) return undefined;
  const value = unwrapExpression(declaration);
  if (value.type === 'ObjectExpression') return literalString(value, name, absent);
  if (value.type !== 'CallExpression') return undefined;
  const callee = identifierName(field(value, 'callee'));
  if (callee === undefined || callee !== importedDefineConfig(body)) return undefined;
  const [argument, ...rest] = nodeList(field(value, 'arguments'));
  return argument?.type === 'ObjectExpression' && rest.length === 0
    ? literalString(argument, name, absent)
    : undefined;
}

/**
 * The string literal an object literal gives one name, when every property is
 * a plain, non-computed `name: value` pair and exactly one has that name. A
 * spread, a computed or quoted key, a method, getter or `__proto__` may set the name
 * itself, so a literal holding one gives none. `absent` answers for a literal
 * that plainly does not set the name.
 */
function literalString(object: AstNode, name: string, absent?: string): string | undefined {
  const values: unknown[] = [];
  for (const property of nodeList(field(object, 'properties'))) {
    if (property.type !== 'ObjectProperty' || field(property, 'computed') === true)
      return undefined;
    const key = identifierName(field(property, 'key'));
    if (key === undefined || key === '__proto__') return undefined;
    if (key === name) values.push(field(property, 'value'));
  }
  if (values.length === 0) return absent;
  return values.length === 1 ? stringValue(values[0]) : undefined;
}

/**
 * The expression a `satisfies` or `as` type wrapper annotates, unwrapped to the
 * innermost expression. Babel emits no node for parentheses, so they carry no
 * wrapper to unwrap.
 *
 * @param node - The node to unwrap
 * @returns The innermost expression
 */
function unwrapExpression(node: AstNode): AstNode {
  let current = node;
  while (current.type === 'TSSatisfiesExpression' || current.type === 'TSAsExpression') {
    const inner = field(current, 'expression');
    if (!isNode(inner)) break;
    current = inner;
  }
  return current;
}

/**
 * The local name `defineConfig` is imported under from `drizzle-kit`, when the
 * file imports it once and declares nothing else by that name at top level.
 *
 * @param body - The program's top-level statements
 * @returns The local name, or `undefined` when it is not imported that way
 */
function importedDefineConfig(body: readonly AstNode[]): string | undefined {
  const locals: string[] = [];
  for (const statement of body) {
    if (statement.type !== 'ImportDeclaration') continue;
    if (stringValue(field(statement, 'source')) !== 'drizzle-kit') continue;
    for (const specifier of nodeList(field(statement, 'specifiers'))) {
      if (specifier.type !== 'ImportSpecifier') continue;
      const imported = field(specifier, 'imported');
      if ((identifierName(imported) ?? stringValue(imported)) !== 'defineConfig') continue;
      const local = identifierName(field(specifier, 'local'));
      if (local !== undefined) locals.push(local);
    }
  }
  if (locals.length !== 1) return undefined;
  const [local] = locals;
  const redeclared = body.some((statement) => {
    const declaration =
      statement.type === 'ExportNamedDeclaration' ? field(statement, 'declaration') : statement;
    if (!isNode(declaration)) return false;
    if (declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration')
      return identifierName(field(declaration, 'id')) === local;
    return (
      declaration.type === 'VariableDeclaration' &&
      nodeList(field(declaration, 'declarations')).some(
        (declarator) => identifierName(field(declarator, 'id')) === local,
      )
    );
  });
  return redeclared ? undefined : local;
}

/**
 * Whether the file names `module` or `exports` anywhere, or holds an
 * `export =`: drizzle-kit loads `default ?? module`, so either may hand it a
 * config other than the default export.
 *
 * @param node - The node to search, or a descendant of one
 * @returns `true` when the file may write the module object
 */
function mentionsModule(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(mentionsModule);
  if (!isNode(node)) return false;
  if (node.type === 'TSExportAssignment') return true;
  if (node.type === 'Identifier') {
    const name = identifierName(node);
    if (name === 'module' || name === 'exports') return true;
  }
  return Object.entries(node).some(
    ([key, value]) => key !== 'loc' && typeof value === 'object' && mentionsModule(value),
  );
}

/**
 * Keeps `deno fmt` off the folder drizzle-kit writes: the tool lays out its JSON snapshots in
 * its own way, which a format check would reject.
 *
 * @returns The new manifest, or `undefined` when an `exclude` list already names the folder,
 *   or when `fmt` holds something this cannot add to
 */
function withoutDenoFormatting(
  source: string,
  folder: string,
  log: (line: string) => void,
): string | undefined {
  const parsed = JSON.parse(source) as Record<string, unknown>;
  const fmt = parsed['fmt'] ?? {};
  if (typeof fmt !== 'object' || Array.isArray(fmt)) return undefined;
  const excluded = (fmt as Record<string, unknown>)['exclude'] ?? [];
  if (!Array.isArray(excluded)) return undefined;
  const everywhere = parsed['exclude'];
  const names = (entry: unknown): boolean =>
    typeof entry === 'string' && posix.normalize(`${entry}/`) === `${folder}/`;
  if (excluded.some(names) || (Array.isArray(everywhere) && everywhere.some(names)))
    return undefined;
  log(`Added ${folder}/ to fmt.exclude: drizzle-kit writes the migrations there.`);
  const next = {
    ...parsed,
    fmt: { ...fmt, exclude: [...(excluded as unknown[]), `${folder}/`] },
  };
  return `${JSON.stringify(next, null, 2)}\n`;
}

/**
 * Adds missing backend scripts and its CLI, preserving every existing script
 * and pin, and pins `@types/pg` beside the tool for the PostgreSQL dialects.
 */
export function withDatabaseScripts(
  source: string,
  type: string,
  dialect: string,
  runtime: TargetRuntime,
  log: (line: string) => void,
  output?: string,
  dryRun = false,
): string | undefined {
  if (!['drizzle', 'prisma'].includes(type) || runtime === 'cloudflare-workers') return undefined;
  const commands =
    type === 'drizzle'
      ? { 'db:generate': 'drizzle-kit generate', 'db:migrate': 'drizzle-kit migrate' }
      : {
          'db:generate': 'prisma generate',
          'db:migrate': 'prisma migrate dev',
          'db:deploy': 'prisma migrate deploy',
        };
  const migrateTest =
    runtime === 'deno'
      ? `deno run -A ${MIGRATE_TEST_PATH}`
      : `${runtime === 'bun' ? 'bun' : 'tsx'} ${MIGRATE_TEST_PATH}`;
  if (runtime === 'deno') {
    for (const [name, command] of Object.entries(commands))
      log(`${name}: ${denoCommand(command, dialect, output)}`);
    log(`db:migrate:test: ${migrateTest}`);
    // Only a relative folder inside the project, and never the project itself, is left out.
    return type === 'drizzle' && output !== undefined && /^(?!\.\.?(\/|$)|\/)/.test(output)
      ? withoutDenoFormatting(source, output, dryRun ? () => {} : log)
      : undefined;
  }
  const parsed = JSON.parse(source) as Record<string, unknown>;
  const scripts = parsed['scripts'];
  const dev = parsed['devDependencies'];
  if (
    (scripts !== undefined &&
      (scripts === null || typeof scripts !== 'object' || Array.isArray(scripts))) ||
    (dev !== undefined && (dev === null || typeof dev !== 'object' || Array.isArray(dev)))
  ) {
    log(
      'left package.json database scripts unchanged: scripts or devDependencies is not an object.',
    );
    return undefined;
  }
  let changed = false;
  const next = { ...(scripts as Record<string, unknown> | undefined) };
  for (const [name, command] of Object.entries({ ...commands, 'db:migrate:test': migrateTest })) {
    if (Object.hasOwn(next, name)) log(`left package.json ${name} unchanged: already present.`);
    else {
      next[name] = command;
      changed = true;
    }
  }
  const tool = type === 'drizzle' ? 'drizzle-kit' : 'prisma';
  const pinned = (name: string): boolean =>
    DEPENDENCY_FIELDS.some((field) => {
      const value = parsed[field];
      return value !== null && typeof value === 'object' && Object.hasOwn(value, name);
    });
  // pg ships no declarations: the PostgreSQL arms pin @types/pg beside the
  // schema tool, on the same "already pinned" rule as the tool itself.
  const additions: Record<string, string> = {};
  if (!pinned(tool)) additions[tool] = CLIENT_RANGES[tool];
  if (
    (type === 'prisma' || (type === 'drizzle' && dialect === 'postgresql')) &&
    !pinned('@types/pg')
  )
    additions['@types/pg'] = CLIENT_RANGES['@types/pg'];
  if (Object.keys(additions).length > 0) {
    parsed['devDependencies'] = { ...(dev as Record<string, unknown> | undefined), ...additions };
    changed = true;
  }
  return changed ? JSON.stringify({ ...parsed, scripts: next }, null, 2) + '\n' : undefined;
}

/** The application-owned script `db:migrate:test` runs. */
export const MIGRATE_TEST_PATH = 'test/support/migrate.ts';

/** The local PostgreSQL address this CLI writes to the dotenv file. */
export const LOCAL_POSTGRES_URL = 'postgresql://postgres:postgres@127.0.0.1:5432/app';

/**
 * The address of the database the tests use, beside the local one the config names.
 *
 * Workspace members share one PostgreSQL server, and a schema tool skips a migration older
 * than the last one it finds recorded, so each member's tests get a database of their own.
 *
 * @param localUrl - The local development address {@linkcode databaseConfig} gives
 * @param member - The workspace member's name, when the project is one
 * @returns The same server's `app_test` or `<member>_test` database, or a SQLite file
 */
export function testDatabaseUrl(localUrl: string, member?: string): string {
  return localUrl.startsWith('file:')
    ? 'file:./test.db'
    : localUrl.replace(/\/app$/, `/${(member ?? 'app').replaceAll('-', '_')}_test`);
}

/**
 * Renders the script that brings the test database up to date.
 *
 * It takes the address from `.env.test` alone, so a DATABASE_URL exported in the shell
 * cannot send it to another database. drizzle-kit does not create a missing PostgreSQL
 * database, so that arm creates it first; `prisma migrate deploy` does so itself.
 *
 * @param type - The backend arm
 * @param dialect - The dialect the project runs
 * @param runtime - The project's runtime
 * @returns The script's contents
 */
export function migrateTestScript(type: string, dialect: string, runtime: TargetRuntime): string {
  const creates = type === 'drizzle' && dialect === 'postgresql';
  const command = type === 'drizzle' ? 'drizzle-kit migrate' : 'prisma migrate deploy';
  const run = runtime === 'deno' ? denoCommand(command, dialect, undefined) : command;
  // The CLI does not format a Deno project, so the overlong line is broken here.
  const assigned = run.length > 80 ? `\n  '${run}'` : ` '${run}'`;
  return `import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
${creates ? "import pg from 'pg';\n" : ''}
/**
 * Applies the migrations to the test database, ${creates ? 'creating it first when it is missing' : 'the one `.env.test` names'}.
 *
 * The address comes from \`.env.test\` alone: a DATABASE_URL exported in the shell never
 * decides which database this changes. Run it again after every new migration.
 */
const file = new URL('../../.env.test', import.meta.url);
const url = parseEnv(readFileSync(fileURLToPath(file.href), 'utf8')).DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL in .env.test to the address of the test database.');
${
  creates
    ? `
// Not new URL(): its error prints the address, and with it the password.
const target = URL.parse(url);
if (!target) throw new Error('DATABASE_URL in .env.test is not a valid address.');
const name = decodeURIComponent(target.pathname.slice(1));
target.pathname = '/postgres';
const client = new pg.Client({ connectionString: target.href });
await client.connect();
try {
  const found = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
  if (found.rowCount === 0) {
    await client.query('CREATE DATABASE "' + name.replaceAll('"', '""') + '"');
  }
} finally {
  await client.end();
}
`
    : ''
}
const command =${assigned};
const result = spawnSync(command, {
  shell: true,
  stdio: 'inherit',
  env: { ...process.env, DATABASE_URL: url, SETU_KEEP_DATABASE_URL: '1' },
});
process.exitCode = result.status ?? 1;
`;
}

/**
 * Create-only config the chosen schema tool reads; schemas belong to the application.
 *
 * With no `DATABASE_URL`, both tools run the commands that never connect. Prisma 7 refuses the
 * others itself. drizzle-kit 0.31 reads `dbCredentials.url` only for a command that connects and
 * names the option rather than the variable, so its config throws an error that names the variable.
 * `add-database-tools.test.ts` runs both installed tools to keep that true.
 *
 * On Deno the drizzle config is a plain object: `drizzle-kit` is no dependency there, so
 * its `defineConfig` cannot be imported.
 *
 * @param type - The backend arm
 * @param dialect - The SQL dialect
 * @param envFiles - The dotenv files the config loads
 * @param runtime - The project's target runtime
 * @param example - Whether a committed example shows the variable
 * @returns The config and what goes with it, or undefined for an arm without a schema tool
 */
export function databaseConfig(
  type: string,
  dialect: string,
  envFiles: readonly string[] = ['.env'],
  runtime: TargetRuntime = 'node',
  example = true,
):
  | {
      readonly path: string;
      readonly contents: string;
      readonly schema: string;
      readonly localUrl: string;
    }
  | undefined {
  // The error names the file the project's own values go in, never the committed `.env.test`.
  const local = localDotenvPath(envFiles);
  // Deno's own loadEnvFile replaces a variable the shell set, so a migration would run
  // against the file's database instead: there the file fills only what is unset.
  const loaded = runtime === 'node' ? nodeDotenvFiles(envFiles) : envFiles;
  const undoesDotenv = type === 'drizzle' && runtime === 'node' && loaded[0] !== '.env';
  const loadEnv =
    runtime === 'deno'
      ? `import { existsSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { parseEnv } from 'node:util';

// Fills only what is unset, so a DATABASE_URL from the shell wins.
for (const file of ${JSON.stringify(loaded)}) {
  if (!existsSync(file)) continue;
  for (const [name, value] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) {
    process.env[name] ??= value;
  }
}
`
      : `import { existsSync${undoesDotenv ? ', readFileSync' : ''} } from 'node:fs';
import process from 'node:process';
${
  undoesDotenv
    ? `import { parseEnv } from 'node:util';

// drizzle-kit has already read .env. Its values are taken out again, so the files
// below decide in the order the application reads them. A shell value stays, unless it
// equals the one in .env: the two cannot be told apart. SETU_KEEP_DATABASE_URL=1 keeps
// the shell's DATABASE_URL in that case too, as test/support/migrate.ts does.
const preloaded = existsSync('.env') ? parseEnv(readFileSync('.env', 'utf8')) : {};
for (const [name, value] of Object.entries(preloaded)) {
  if (name === 'DATABASE_URL' && process.env.SETU_KEEP_DATABASE_URL) continue;
  if (process.env[name] === value) delete process.env[name];
}
`
    : ''
}
for (const file of ${JSON.stringify(loaded)}) {
  if (existsSync(file)) process.loadEnvFile(file);
}
`;
  if (type === 'drizzle')
    return {
      path: 'drizzle.config.ts',
      schema: DRIZZLE_SCHEMA_PATH,
      localUrl: dialect === 'sqlite' ? 'file:./local.db' : LOCAL_POSTGRES_URL,
      contents: `${runtime === 'deno' ? '' : "import { defineConfig } from 'drizzle-kit';\n"}${loadEnv}
export default ${runtime === 'deno' ? '{' : 'defineConfig({'}
  dialect: '${dialect}',
  schema: './src/database/schema.ts',
  out: './drizzle',
  dbCredentials: {
    // Read only by a command that connects: generate and check run without it.
    get url() {
      const url = process.env.DATABASE_URL;
      if (url) return url;
      throw new Error(${JSON.stringify(`DATABASE_URL is not set: set it in ${local === undefined ? '' : `${local}${example ? ` (${local}.example shows it)` : ''} or in `}the environment.`)});
    },
  },
${runtime === 'deno' ? '};' : '});'}
`,
    };
  if (type === 'prisma')
    return {
      path: 'prisma.config.ts',
      schema: 'prisma/schema.prisma',
      localUrl: LOCAL_POSTGRES_URL,
      contents: `${loadEnv}
// Unset in a fresh checkout${local === undefined ? '' : `: ${example ? `copy ${local}.example to ${local}` : `set it in ${local}`}`}. Prisma itself refuses a command that
// connects (\`migrate deploy\`, \`db push\`, \`generate --sql\`) when the URL is missing.
const url = process.env.DATABASE_URL || undefined;
export default {
  schema: './prisma/schema.prisma',
  migrations: { path: './prisma/migrations' },
  datasource: { url },
};
`,
    };
  return undefined;
}

/**
 * The Drizzle table names one database registration gives, read from
 * `setu.config.ts` and the project's own sources without executing either.
 *
 * The names are known only when the configuration holds exactly one database
 * registration — a `DatabasePlugin` call or a starter's `database` option —
 * whose type is the literal `'drizzle'`, that sets no `name`, and whose tables
 * are either an object literal with plain keys only, or the generated
 * `databaseOptions()` of an unedited client module. Everything else answers
 * "cannot tell": the check that consumes these names stays silent rather than
 * report against a map it has not read whole.
 *
 * @module
 */
import { TARGET_RUNTIMES } from '../constants.ts';
import {
  DATABASE_CLIENT_PATH,
  DATABASE_OPTIONS_FACTORY,
  DATABASE_SCHEMA_PATH,
  databaseClientFile,
  type DatabaseDialect,
} from '../templates/database-module.ts';
import { STARTER_ARMS } from '../utils/starter-arms.ts';
import {
  identifierName,
  isFunctionNode,
  isNode,
  lineOf,
  nodeList,
  stringValue,
  unwrapValue,
  visitNodes,
  type AstNode,
} from './ast.ts';
import {
  type ConfigAst,
  type ConfigParseBudget,
  type FactoryCallFact,
  loadConfigParser,
  parseFile,
  reserveConfigParseBytes,
} from './config-ast.ts';
import {
  collectPatternNames,
  moduleExports,
  packageOf,
  resolveCandidates,
  valueImports,
} from './import-bindings.ts';
import type { ProjectSources } from './project-sources.ts';
import { referenceMask } from './reference-mask.ts';

/** The answer about one registration's table names.
 *
 * @since 0.15.0
 */
export type DrizzleTables =
  | {
      /** The tables are an object literal in the configuration; these are its keys. */
      readonly kind: 'map';
      /** Every key, sorted. */
      readonly names: readonly string[];
    }
  | {
      /** The tables come from the generated `databaseOptions()`; the names are the schema module's exports. */
      readonly kind: 'schema';
    }
  | {
      /** No map, or one that cannot be told; a check that consumes the names stays silent. */
      readonly kind: 'unknown';
    };

/** The shared answer, safe to hand out because every field is readonly. */
const UNKNOWN: DrizzleTables = { kind: 'unknown' };

/** The option that holds the table map. */
const TABLES_OPTION = 'drizzleTables';

/** The SQL dialects the generated client module is written for. */
const DIALECTS: readonly DatabaseDialect[] = ['postgresql', 'sqlite'];

/**
 * The entries of an object literal, when every one is a plain `key: value`
 * pair: a spread, a method, a getter or a computed key may set or hide an
 * entry, so a literal holding one gives none. A `__proto__` key names the
 * literal's prototype, not an entry.
 *
 * @param node - The literal to read
 * @returns Each key mapped to its value node, or undefined when one entry is not plain
 */
function plainObjectEntries(node: AstNode | undefined): ReadonlyMap<string, AstNode> | undefined {
  if (node === undefined || node.type !== 'ObjectExpression') return undefined;
  const entries = new Map<string, AstNode>();
  for (const property of nodeList(node.properties)) {
    if (property.type !== 'ObjectProperty' || property.computed === true) return undefined;
    const key = identifierName(property.key) ?? stringValue(property.key);
    const value = property.value;
    if (key === undefined || key === '__proto__' || !isNode(value)) return undefined;
    entries.set(key, value);
  }
  return entries;
}

/**
 * The options object a starter is called with: the object itself, or the one a
 * callback such as `(config) => ({ … })` returns. A callback with a second
 * `return` may choose between two objects, so it gives none.
 */
function starterOptions(argument: AstNode): AstNode | undefined {
  if (!isFunctionNode(argument)) return argument;
  const body = isNode(argument.body) ? argument.body : undefined;
  if (body?.type !== 'BlockStatement') return unwrapValue(body);
  const returned: (AstNode | undefined)[] = [];
  visitNodes(body, (node) => {
    if (node.type === 'ReturnStatement')
      returned.push(isNode(node.argument) ? unwrapValue(node.argument) : undefined);
    return !isFunctionNode(node);
  });
  return returned.length === 1 ? returned[0] : undefined;
}

/** The statically visible shape of one `DatabasePlugin` call or starter `database` arm. */
function readRegistration(node: AstNode, optionsFactories: ReadonlySet<string>): DrizzleTables {
  const registration = plainObjectEntries(node);
  if (registration === undefined) return UNKNOWN;
  const type = registration.get('type');
  if (type === undefined || stringValue(unwrapValue(type)) !== 'drizzle') return UNKNOWN;
  // A named registration is one instance of several; the calls a project writes
  // may target another one, whose map is not the map read here.
  if (registration.has('name')) return UNKNOWN;
  const options = unwrapValue(registration.get('options'));
  if (options === undefined) return UNKNOWN;
  const optionsObject = plainObjectEntries(options);
  if (optionsObject !== undefined) {
    const tables = optionsObject.get(TABLES_OPTION);
    if (tables === undefined) return UNKNOWN;
    const map = plainObjectEntries(unwrapValue(tables));
    if (map === undefined) return UNKNOWN;
    return { kind: 'map', names: [...map.keys()].sort() };
  }
  if (options.type === 'CallExpression') {
    const factory = identifierName(options.callee);
    if (factory !== undefined && optionsFactories.has(factory)) return { kind: 'schema' };
  }
  return UNKNOWN;
}

/** One walked call and the first argument the registration reader needs. */
interface WalkedCall {
  readonly line: number;
  readonly argument: AstNode | undefined;
}

/** The argument of the one call on a line; two calls on it cannot be told apart. */
function argumentAt(calls: readonly WalkedCall[], line: number): AstNode | undefined {
  const onLine = calls.filter((call) => call.line === line);
  return onLine.length === 1 ? onLine[0]!.argument : undefined;
}

/** A call whose value is thrown away registers nothing, wherever its options point. */
const registrationNodes = (ast: ConfigAst): readonly FactoryCallFact[] =>
  ast.factoryCalls.filter(
    (call) =>
      call.pkg === 'database-plugin' && call.factory === 'DatabasePlugin' && !call.discarded,
  );

/**
 * The table names the configuration's one database registration gives, read
 * from the configuration alone. The configuration is parsed once more here, so
 * the reader sees the registration's options: the shared facts
 * (`ConfigAst`) carry a registration's name and backend, not its tables.
 *
 * The configuration's own parse and the walk share the diagnosis-wide parser
 * budget; a parse that outlives its allowance throws
 * {@linkcode ConfigParseTimeoutError} to the caller, which reports it as the
 * neighbouring scans do.
 *
 * @param config - The text of `setu.config.ts`
 * @param ast - The parsed configuration's shared facts
 * @param budget - The diagnosis-wide byte budget
 * @returns The names, or the answer that keeps the consuming check silent
 * @since 0.15.0
 */
export async function drizzleTables(
  config: string,
  ast: ConfigAst,
  budget: ConfigParseBudget,
): Promise<DrizzleTables> {
  if (ast.undecidable !== undefined) return UNKNOWN;
  if (!reserveConfigParseBytes(budget, config)) return UNKNOWN;
  const parser = await loadConfigParser();
  const parsed = parseFile(parser, config, false, 'setu.config.ts');
  if (parsed === undefined) return UNKNOWN;
  const databaseLocals = new Set<string>();
  const starterLocals = new Set<string>();
  const optionsFactories = new Set<string>();
  for (const binding of valueImports(parsed.program)) {
    // A project file outside src/ is not read, and may register a second database. The
    // full-stack template's context keys do not.
    if (
      binding.specifier.startsWith('.') &&
      !resolveCandidates('', binding.specifier).some(
        (path) => path.startsWith('src/') || path === 'app/server/context-keys.server.ts',
      )
    )
      return UNKNOWN;
    const pkg = packageOf(binding.specifier);
    if (binding.imported === 'DatabasePlugin' && pkg === '@setu-ts/database-plugin')
      databaseLocals.add(binding.local);
    else if (
      binding.imported !== undefined &&
      STARTER_ARMS.some(
        (starter) => `@setu-ts/${starter.pkg}` === pkg && starter.symbol === binding.imported,
      )
    )
      starterLocals.add(binding.local);
    else if (
      binding.imported === DATABASE_OPTIONS_FACTORY &&
      resolveCandidates('', binding.specifier).includes(DATABASE_CLIENT_PATH)
    )
      optionsFactories.add(binding.local);
  }
  const databaseCalls: WalkedCall[] = [];
  const starterCalls: WalkedCall[] = [];
  // A declaration that shares a name with one of the imports read below — the
  // factory, a starter, or the generated options — changes what the call it
  // shadows reads, so the names cannot be told.
  const shadowingLocals = new Set<string>();
  visitNodes(parsed.program, (node) => {
    if (node.type === 'VariableDeclarator') {
      collectPatternNames(node.id, shadowingLocals);
      return;
    }
    if (isFunctionNode(node))
      for (const parameter of nodeList(node.params))
        collectPatternNames(parameter, shadowingLocals);
    if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
      const declared = identifierName(node.id);
      if (declared !== undefined) shadowingLocals.add(declared);
      return;
    }
    if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return;
    const name = identifierName(node.callee);
    if (name === undefined) return;
    const walked: WalkedCall = { line: lineOf(node), argument: nodeList(node.arguments)[0] };
    if (databaseLocals.has(name)) databaseCalls.push(walked);
    else if (starterLocals.has(name)) starterCalls.push(walked);
  });
  for (const name of shadowingLocals)
    if (databaseLocals.has(name) || starterLocals.has(name) || optionsFactories.has(name))
      return UNKNOWN;
  const registrations: AstNode[] = [];
  for (const call of registrationNodes(ast)) {
    const argument = argumentAt(databaseCalls, call.line);
    if (argument === undefined) return UNKNOWN;
    registrations.push(argument);
  }
  for (const starter of ast.starterCalls) {
    const arm = starter.arms.get('database-plugin');
    if (arm === undefined || arm.state === 'absent' || arm.state === 'off' || arm.state === 'unset')
      continue;
    const argument = argumentAt(starterCalls, starter.line);
    if (argument === undefined) return UNKNOWN;
    const armValue = plainObjectEntries(starterOptions(argument))?.get('database');
    if (armValue === undefined) return UNKNOWN;
    registrations.push(armValue);
  }
  // No registration means no map, and two mean two: a call cannot be told against one of them.
  if (registrations.length !== 1) return UNKNOWN;
  // Exactly one registration stands, so the first is the only one.
  const tables = readRegistration(registrations[0]!, optionsFactories);
  // Tables named once more belong to another database, such as a tenant's.
  const mentions = (referenceMask(config) ?? config).split(TABLES_OPTION).length - 1;
  return mentions > (tables.kind === 'map' ? 1 : 0) ? UNKNOWN : tables;
}

/** The schema module's value exports, when every one could be read.
 *
 * @since 0.15.0
 */
export type SchemaTableNames =
  { readonly known: true; readonly names: readonly string[] } | { readonly known: false };

/** Options text without the whitespace and trailing commas a formatter chooses. */
function layoutFree(text: string): string {
  return text.replace(/\s+/g, '').replace(/,([}\])])/g, '$1');
}

/**
 * Whether a client module's text is what the CLI writes, a formatter's layout
 * apart. The dialect and runtime the project was generated for are not known
 * here, so a module written for any of the arms counts: every one derives the
 * table map from the whole schema namespace the same way.
 *
 * @param source - The text on disk
 * @returns Whether the CLI writes this text
 */
function isGeneratedClient(source: string): boolean {
  const onDisk = layoutFree(source);
  for (const dialect of DIALECTS)
    for (const runtime of TARGET_RUNTIMES)
      if (onDisk === layoutFree(databaseClientFile(dialect, runtime).contents)) return true;
  return false;
}

/**
 * The names the schema module and the modules it re-exports declare, when
 * every one of them could be read whole. A re-export from a package, a file
 * the sources lack, or one that cannot be parsed leaves the answer unknown —
 * the exports read so far are never reported as the whole set.
 *
 * @param sources - The project's sources, all read
 * @param budget - The diagnosis-wide byte budget
 * @returns The value exports, sorted, or "not known"
 * @since 0.15.0
 */
export async function schemaTableNames(
  sources: ProjectSources,
  budget: ConfigParseBudget,
): Promise<SchemaTableNames> {
  const client = sources.files.get(DATABASE_CLIENT_PATH);
  if (client === undefined || !isGeneratedClient(client)) return { known: false };
  const parser = await loadConfigParser();
  const names = new Set<string>();
  const visited = new Set<string>();
  const pending = [DATABASE_SCHEMA_PATH];
  while (pending.length > 0) {
    // Only set when the length check above saw it.
    const path = pending.pop()!;
    if (visited.has(path)) continue;
    visited.add(path);
    const source = sources.files.get(path);
    if (source === undefined) return { known: false };
    if (!reserveConfigParseBytes(budget, source)) return { known: false };
    const parsed = parseFile(parser, source, path.endsWith('x'), path);
    if (parsed === undefined) return { known: false };
    const exported = moduleExports(parsed.program);
    for (const name of exported.declared) names.add(name);
    for (const reExport of exported.reExports) {
      // A named re-export contributes the name it exports; a whole-module one
      // contributes every export of its target, which only a relative module
      // inside the project can be.
      if (reExport.exported !== undefined) {
        names.add(reExport.exported);
        continue;
      }
      const candidates = resolveCandidates(path, reExport.specifier);
      const target = candidates.find((candidate) => sources.files.has(candidate));
      if (target === undefined) return { known: false };
      pending.push(target);
    }
  }
  return { known: true, names: [...names].sort() };
}

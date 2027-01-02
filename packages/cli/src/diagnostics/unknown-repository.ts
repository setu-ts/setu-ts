/**
 * The `setu check` finding for a `getRepository` call whose name is not an
 * entry of the application's Drizzle table map: the call always throws when it
 * runs, so the map's known names are reported before the code does.
 *
 * Everything the answer depends on must have been read whole — the sources,
 * the schema module, the files it re-exports — and the call must be one the
 * application wrote at a literal name. Anything else stays silent: a report
 * against a map that was not read in full is the worse fault.
 *
 * @module
 */
import {
  identifierName,
  isNode,
  lineOf,
  nodeList,
  stringValue,
  visitNodes,
  type AstNode,
} from './ast.ts';
import {
  loadConfigParser,
  parseFile,
  reserveConfigParseBytes,
  type ConfigParseBudget,
} from './config-ast.ts';
import type { Finding } from './diagnose.ts';
import { schemaTableNames, type DrizzleTables, type SchemaTableNames } from './drizzle-tables.ts';
import { collectPatternNames } from './import-bindings.ts';
import type { ProjectSources } from './project-sources.ts';
import { referenceMask } from './reference-mask.ts';
import { DATABASE_CLIENT_PATH } from '../templates/database-module.ts';
import { ADD_USER_PATH } from '../templates/sign-in-files.ts';

/** The member a Drizzle repository is asked by. */
const REPOSITORY_MEMBER = 'getRepository';

/** Code that builds a database, under an import alias too; comments and strings are left out. */
const SETS_UP_DATABASE = /\b(?:DatabasePlugin|drizzleTables)\b/;

/** The declarations whose name, written once, makes every repository call the project's own. */
const NAMED_DECLARATIONS: ReadonlySet<string> = new Set([
  'FunctionDeclaration',
  'TSDeclareFunction',
  'ClassDeclaration',
]);

/** The member declarations whose key names a repository accessor. */
const KEYED_DECLARATIONS: ReadonlySet<string> = new Set([
  'ClassMethod',
  'ClassPrivateMethod',
  'ClassPrivateProperty',
  'ClassProperty',
  'ObjectMethod',
  'ObjectProperty',
  'PropertyDefinition',
  'TSDeclareMethod',
  'TSMethodSignature',
  'TSPropertySignature',
]);

/** The name of a `#private` key, whose identifier sits one node down. */
function privateName(key: unknown): string | undefined {
  if (!isNode(key) || key.type !== 'PrivateName') return undefined;
  return identifierName(key.id);
}

/**
 * Whether any file declares its own `getRepository`: a function, a class, a
 * binding, or a method or signature of any object — the call a scan sees may
 * then be the project's own, not the database service's.
 *
 * @param program - The parsed file
 * @returns Whether the file declares the name
 */
function declaresRepositoryMember(program: AstNode): boolean {
  let declared = false;
  visitNodes(program, (node) => {
    if (declared) return;
    if (node.type === 'VariableDeclarator') {
      const names = new Set<string>();
      collectPatternNames(node.id, names);
      if (names.has(REPOSITORY_MEMBER)) declared = true;
      return;
    }
    if (!NAMED_DECLARATIONS.has(node.type) && !KEYED_DECLARATIONS.has(node.type)) return;
    const key = NAMED_DECLARATIONS.has(node.type) ? node.id : node.key;
    const name = identifierName(key) ?? stringValue(key) ?? privateName(key);
    if (name === REPOSITORY_MEMBER) declared = true;
  });
  return declared;
}

/** Whether the file imports anything from a `@setu-ts/` package. */
function importsFrameworkPackage(program: AstNode): boolean {
  for (const statement of nodeList(program.body)) {
    if (statement.type !== 'ImportDeclaration') continue;
    const source = stringValue(statement.source);
    if (source !== undefined && source.startsWith('@setu-ts/')) return true;
  }
  return false;
}

/** One call to report, with the name it asks for and the line it stands on. */
interface RepositoryCall {
  readonly name: string;
  readonly line: number;
}

/** The name a template literal without a substitution spells. */
function templateName(node: AstNode): string | undefined {
  if (node.type !== 'TemplateLiteral' || nodeList(node.expressions).length > 0) return undefined;
  const [quasi] = nodeList(node.quasis);
  if (quasi === undefined) return undefined;
  const cooked = (quasi.value as { readonly cooked?: unknown } | undefined)?.cooked;
  return typeof cooked === 'string' ? cooked : undefined;
}

/** The repository calls of one file that ask for a name the map does not hold. */
function repositoryCalls(program: AstNode, known: ReadonlySet<string>): readonly RepositoryCall[] {
  const calls: RepositoryCall[] = [];
  visitNodes(program, (node) => {
    if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return;
    const callee = node.callee;
    if (!isNode(callee)) return;
    if (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression') return;
    const member =
      callee.computed === true ? stringValue(callee.property) : identifierName(callee.property);
    if (member !== REPOSITORY_MEMBER) return;
    const [first] = nodeList(node.arguments);
    const name =
      first === undefined || first.type === 'SpreadElement'
        ? undefined
        : (stringValue(first) ?? templateName(first));
    if (name === undefined || known.has(name)) return;
    calls.push({ name, line: lineOf(node) });
  });
  return calls;
}

/**
 * Finds the `getRepository` calls of a project whose table map is known, and
 * reports the ones whose name is not in it. Files that import nothing from a
 * `@setu-ts/` package are not application code and are skipped; a project
 * whose sources were not all read, or in which any file declares its own
 * `getRepository`, is left alone.
 *
 * A file that cannot be parsed, or one the parser budget no longer covers,
 * ends the scan: the files read so far never become findings on their own.
 *
 * @param tables - The table answer {@linkcode drizzleTables} read
 * @param sources - The project's sources
 * @param budget - The diagnosis-wide byte budget
 * @returns One finding per call with a name the map lacks
 * @since 0.15.0
 */
export async function unknownRepositoryFindings(
  tables: DrizzleTables,
  sources: ProjectSources,
  budget: ConfigParseBudget,
): Promise<readonly Finding[]> {
  if (tables.kind !== 'map' && tables.kind !== 'schema') return [];
  if (!sources.complete) return [];
  // A source file that sets up a database itself may have repositories of its own.
  for (const [path, source] of sources.files)
    if (
      // The generated client module holds the map this check reads, and the generated
      // user:add script opens that same database.
      !(tables.kind === 'schema' && (path === DATABASE_CLIENT_PATH || path === ADD_USER_PATH)) &&
      SETS_UP_DATABASE.test(referenceMask(source) ?? source)
    )
      return [];
  const names: SchemaTableNames =
    tables.kind === 'map'
      ? { known: true, names: tables.names }
      : await schemaTableNames(sources, budget);
  if (!names.known) return [];
  const known = new Set(names.names);
  const candidates = [...sources.files].filter(([, source]) => source.includes(REPOSITORY_MEMBER));
  if (candidates.length === 0) return [];
  const parser = await loadConfigParser();
  const calls: (RepositoryCall & { readonly path: string })[] = [];
  for (const [path, source] of candidates) {
    if (!reserveConfigParseBytes(budget, source)) return [];
    const parsed = parseFile(parser, source, path.endsWith('x'), path);
    if (parsed === undefined) return [];
    if (declaresRepositoryMember(parsed.program)) return [];
    if (!importsFrameworkPackage(parsed.program)) continue;
    for (const call of repositoryCalls(parsed.program, known)) calls.push({ path, ...call });
  }
  // One file's calls in source order, every file in path order.
  const sorted = calls.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  return sorted.map((call) => ({
    kind: 'unknown-repository',
    path: call.path,
    line: call.line,
    name: call.name,
    known: names.names,
    origin: tables.kind,
  }));
}

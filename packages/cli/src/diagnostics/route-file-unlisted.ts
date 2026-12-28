/**
 * `setu.W010` route-file-unlisted: a route file under `app/routes/` that
 * `app/routes.ts` never reads.
 *
 * `app/routes.ts` reads only the folders its `flatRoutes` calls name, so a
 * file directly in `app/routes/` is silently ignored. The scan reads the
 * route configuration with the package's parser and walks `app/routes/`
 * once. A file whose name the configuration spells out as text, in a route
 * helper or a plain route object, counts as read. Whenever the answer is not
 * certain it reports nothing rather than guess: a `flatRoutes` call without a
 * literal `rootDirectory`, a route helper or route object with a computed file,
 * a call to anything else, an import from another module, a syntax error, a
 * missing or linked `app/routes.ts`, or a link in the walk. A file that only
 * re-exports another module with `export *` is left out for the same reason.
 *
 * A helper kept beside its page is not a finding: a file is reported only when
 * it exports something only a route module has, such as a default component or a
 * loader.
 *
 * @module
 */
import type { IFileSystem } from '@setu-ts/common';
import {
  ConfigParseTimeoutError,
  loadConfigParser,
  parseFile,
  reserveConfigParseBytes,
  type ConfigParseBudget,
} from './config-ast.ts';
import { field, identifierName, isNode, nodeList, stringValue, type AstNode } from './ast.ts';
import { readBarrel } from './barrel-drift.ts';
import { joinPath } from '../utils/file-writer.ts';
import { memberPath } from '../utils/member-path.ts';
import { isMissingPath } from '../utils/filesystem-errors.ts';

/** Route files the walk considers, by extension. */
const ROUTE_FILE = /\.(?:tsx|ts|jsx|js)$/;

/** Files with a route file's extension that nobody means as a page. */
const NOT_A_PAGE = /\.(?:d|test|spec|server|client)\.(?:tsx|ts|jsx|js)$/;

/** Directories whose modules React Router keeps out of the other bundle; none is a page. */
const NOT_PAGES = /^\.(?:server|client)$/;

/** The exports that make a module a page or a resource route. */
const ROUTE_EXPORTS: ReadonlySet<string> = new Set([
  'default',
  'loader',
  'action',
  'clientLoader',
  'clientAction',
  'middleware',
  'clientMiddleware',
]);

/**
 * React Router's route helpers and the argument each reads its file from:
 * `route(path, file)`, `layout(file)`, `index(file)`. `prefix(path, routes)`
 * names no file itself.
 */
const ROUTE_HELPERS: ReadonlyMap<string, number | undefined> = new Map([
  ['route', 1],
  ['layout', 0],
  ['index', 0],
  ['prefix', undefined],
]);

/** The modules whose exports this scan understands. */
const ROUTE_MODULES: ReadonlySet<string> = new Set([
  '@react-router/dev/routes',
  '@react-router/fs-routes',
]);

/** Directories below `app/routes/` the walk descends into. */
const MAX_ROUTE_DEPTH = 32;

/** What `app/routes.ts` provably covers. */
interface RouteCoverage {
  coversAll: boolean;
  readonly prefixes: string[];
  readonly named: Set<string>;
  uncertain: boolean;
}

/**
 * The string a node spells literally: a string literal, or a template
 * literal with no substitutions.
 *
 * @param node - A parsed node
 * @returns The literal value, or `undefined` when the node is computed
 */
function literalString(node: AstNode | undefined): string | undefined {
  if (node === undefined) return undefined;
  const value = stringValue(node);
  if (value !== undefined) return value;
  if (node.type !== 'TemplateLiteral') return undefined;
  if (nodeList(field(node, 'expressions')).length > 0) return undefined;
  const quasis = nodeList(field(node, 'quasis'));
  const cooked = field(quasis[0], 'value');
  return typeof cooked === 'object' &&
    cooked !== null &&
    'cooked' in cooked &&
    typeof cooked.cooked === 'string'
    ? cooked.cooked
    : undefined;
}

/**
 * Normalizes a `rootDirectory` value to a path below `app/`, dropping `.` and
 * empty segments. A backslash separates folders too, as it does on Windows.
 *
 * @param value - The literal `rootDirectory` value
 * @returns The normalized path, or `undefined` when it climbs or is absolute
 */
function normalizeBelowApp(value: string): string | undefined {
  const segments = value.split(/[\\/]/);
  if (/^(?:[\\/]|[A-Za-z]:)/.test(value) || segments.includes('..')) return undefined;
  return segments.filter((segment) => segment !== '' && segment !== '.').join('/');
}

/**
 * Records one `flatRoutes` call's coverage.
 *
 * @param node - The call expression
 * @param coverage - The coverage being collected
 */
function readFlatRoutes(node: AstNode, coverage: RouteCoverage): void {
  const args = nodeList(field(node, 'arguments'));
  if (args.length === 0) {
    coverage.coversAll = true;
    return;
  }
  const first = args[0];
  if (first?.type !== 'ObjectExpression') {
    coverage.uncertain = true;
    return;
  }
  const properties = nodeList(field(first, 'properties'));
  if (properties.some((property) => property.type === 'SpreadElement')) {
    coverage.uncertain = true;
    return;
  }
  const rootDirectory = properties.find(
    (property) =>
      property.type === 'ObjectProperty' &&
      field(property, 'computed') !== true &&
      identifierName(field(property, 'key')) === 'rootDirectory',
  );
  if (rootDirectory === undefined) {
    coverage.uncertain = true;
    return;
  }
  const valueNode = field(rootDirectory, 'value');
  const value = literalString(isNode(valueNode) ? valueNode : undefined);
  const normalized = value === undefined ? undefined : normalizeBelowApp(value);
  if (normalized === undefined) {
    coverage.uncertain = true;
    return;
  }
  coverage.prefixes.push(normalized === '' ? 'app/' : `app/${normalized}/`);
}

/**
 * Records one call: `flatRoutes`, a route helper, or something this scan
 * does not understand, which makes the answer uncertain.
 *
 * @param node - The call expression
 * @param coverage - The coverage being collected
 */
function readCall(node: AstNode, coverage: RouteCoverage): void {
  const callee = identifierName(field(node, 'callee'));
  if (callee === 'flatRoutes') return readFlatRoutes(node, coverage);
  if (callee === undefined || !ROUTE_HELPERS.has(callee)) {
    coverage.uncertain = true;
    return;
  }
  const position = ROUTE_HELPERS.get(callee);
  if (position === undefined) return;
  if (literalString(nodeList(field(node, 'arguments'))[position]) === undefined)
    coverage.uncertain = true;
}

/**
 * Whether a statement brings in values from a module this scan does not
 * understand: routes imported from another file cannot be listed here.
 *
 * @param node - A parsed node
 * @returns Whether the node is such an import or re-export
 */
function readsAnotherModule(node: AstNode): boolean {
  if (!/^(?:Import|ExportNamed|ExportAll)Declaration$/.test(node.type)) return false;
  if (field(node, 'importKind') === 'type' || field(node, 'exportKind') === 'type') return false;
  const source = field(node, 'source');
  const value = isNode(source) ? stringValue(source) : undefined;
  return value !== undefined && !ROUTE_MODULES.has(value);
}

/** Whether a node is a plain route object's `file`, or may be, that is not spelled out. */
function isComputedFile(node: AstNode): boolean {
  if (node.type !== 'ObjectProperty') return false;
  const key = field(node, 'key');
  const spelled = literalString(isNode(key) ? key : undefined);
  const computed = field(node, 'computed') === true;
  // A key worked out at run time may be `file`.
  if (computed && spelled === undefined) return true;
  const name = computed ? spelled : (identifierName(key) ?? spelled);
  const value = field(node, 'value');
  return name === 'file' && literalString(isNode(value) ? value : undefined) === undefined;
}

/** Collects what the parsed program covers, and whether that is certain. */
function collectCoverage(program: AstNode): RouteCoverage {
  const coverage: RouteCoverage = {
    coversAll: false,
    prefixes: [],
    named: new Set(),
    uncertain: false,
  };
  const seen = new Set<object>();
  // A list, not recursion: a long expression nests deeper than the call stack.
  const pending: unknown[] = [program];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== 'object' || value === null || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const entry of value) pending.push(entry);
    } else if (isNode(value)) {
      if (value.type === 'CallExpression') readCall(value, coverage);
      if (readsAnotherModule(value) || isComputedFile(value)) coverage.uncertain = true;
      const text = literalString(value);
      const named = text === undefined ? undefined : normalizeBelowApp(text);
      if (named !== undefined) coverage.named.add(`app/${named}`);
      for (const [key, child] of Object.entries(value))
        if (key !== 'loc' && key !== 'range' && key !== 'start' && key !== 'end')
          pending.push(child);
    }
  }
  return coverage;
}

/**
 * Whether a walked path is the path it was reached by, through `realPath`:
 * a link in any component resolves elsewhere and makes the answer uncertain.
 *
 * @param fs - The filesystem to resolve through
 * @param dir - The project root
 * @param relative - The project-relative path, starting with `app/`
 * @param realRoot - The canonical project root, when `realPath` resolved one
 * @returns Whether the path is itself, or `undefined` when it cannot be told
 */
async function isItself(
  fs: IFileSystem,
  dir: string,
  relative: string,
  realRoot: string | undefined,
): Promise<boolean | undefined> {
  if (fs.realPath === undefined || realRoot === undefined) return undefined;
  let real: string;
  try {
    real = memberPath(await fs.realPath(joinPath(dir, relative)));
  } catch {
    return false;
  }
  return real === memberPath(`${realRoot}/${relative}`);
}

/**
 * Walks `app/routes/`, collecting route files. A link, an unreadable entry
 * or a walk past the depth bound makes the answer uncertain.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root
 * @param realRoot - The canonical project root, when `realPath` resolved one
 * @param prefix - The directory as walked, starting with `app/routes`
 * @param depth - Directories below `app/routes/`
 * @param files - The route files collected so far
 * @returns Whether the walk is certain
 */
async function walkRouteFiles(
  fs: IFileSystem,
  dir: string,
  realRoot: string | undefined,
  prefix: string,
  depth: number,
  files: string[],
): Promise<boolean> {
  if ((await isItself(fs, dir, prefix, realRoot)) === false) return false;
  let entries: readonly string[];
  try {
    entries = await fs.readdir(joinPath(dir, prefix));
  } catch (cause) {
    return isMissingPath(cause);
  }
  for (const entry of [...entries].sort()) {
    const relative = `${prefix}/${entry}`;
    let stat: Awaited<ReturnType<IFileSystem['stat']>>;
    try {
      stat = await fs.stat(joinPath(dir, relative));
    } catch {
      return false;
    }
    if (stat.isDirectory) {
      if (NOT_PAGES.test(entry)) continue;
      if (depth >= MAX_ROUTE_DEPTH) return false;
      if (!(await walkRouteFiles(fs, dir, realRoot, relative, depth + 1, files))) return false;
    } else if (stat.isFile && ROUTE_FILE.test(entry) && !NOT_A_PAGE.test(entry)) {
      if ((await isItself(fs, dir, relative, realRoot)) === false) return false;
      files.push(relative);
    }
  }
  return true;
}

/**
 * Reads and parses one file of the project.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root
 * @param path - The project-relative path
 * @param parseBudget - The diagnosis-wide parser budget, when one is shared
 * @returns The program, or `undefined` when it cannot be read or parsed
 */
async function parseProgram(
  fs: IFileSystem,
  dir: string,
  path: string,
  parseBudget: ConfigParseBudget | undefined,
): Promise<AstNode | undefined> {
  const read = await readBarrel(fs, dir, joinPath(dir, path));
  if (read.kind !== 'source') return undefined;
  if (parseBudget !== undefined && !reserveConfigParseBytes(parseBudget, read.source))
    return undefined;
  try {
    return parseFile(await loadConfigParser(), read.source, !path.endsWith('.ts'), path)?.program;
  } catch (error) {
    if (error instanceof ConfigParseTimeoutError) throw error;
    return undefined;
  }
}

/** The names a declaration binds: an identifier, or each one inside a pattern. */
function boundNames(value: unknown): readonly string[] {
  if (!isNode(value)) return [];
  if (value.type === 'ObjectPattern')
    return nodeList(field(value, 'properties')).flatMap((property) =>
      boundNames(field(property, property.type === 'RestElement' ? 'argument' : 'value')),
    );
  if (value.type === 'ArrayPattern') return nodeList(field(value, 'elements')).flatMap(boundNames);
  if (value.type === 'AssignmentPattern') return boundNames(field(value, 'left'));
  const name = identifierName(value);
  return name === undefined ? [] : [name];
}

/** Whether a declaration, import or import specifier gives its name to a type alone. */
function isTypeOnly(node: AstNode): boolean {
  return (
    /^TS(?:Interface|TypeAlias)Declaration$/.test(node.type) || field(node, 'importKind') === 'type'
  );
}

/** Whether a module exports something only a route module has. A type is no such export. */
function exportsRoute(program: AstNode): boolean {
  const body = nodeList(field(program, 'body'));
  const declared = body
    .map((entry) => (entry.type === 'ExportNamedDeclaration' ? field(entry, 'declaration') : entry))
    .filter(isNode);
  const types = new Set<string>();
  const values = new Set<string>();
  for (const entry of declared) {
    const own = isTypeOnly(entry) ? types : values;
    const ids = [entry, ...nodeList(field(entry, 'declarations'))];
    for (const name of ids.flatMap((item) => boundNames(field(item, 'id')))) own.add(name);
    for (const item of nodeList(field(entry, 'specifiers')))
      for (const name of boundNames(field(item, 'local')))
        (isTypeOnly(item) ? types : own).add(name);
  }
  // A value may share a type's name, and then the export is the value too.
  for (const name of values) types.delete(name);
  const isType = (value: unknown): boolean => {
    if (!isNode(value)) return false;
    const name = identifierName(value);
    return isTypeOnly(value) || (name !== undefined && types.has(name));
  };
  return body.some((statement) => {
    if (statement.type === 'ExportDefaultDeclaration')
      return !isType(field(statement, 'declaration'));
    if (statement.type !== 'ExportNamedDeclaration') return false;
    if (field(statement, 'exportKind') === 'type') return false;
    const declaration = field(statement, 'declaration');
    const names = isNode(declaration)
      ? [
          ...boundNames(field(declaration, 'id')),
          ...nodeList(field(declaration, 'declarations')).flatMap((entry) =>
            boundNames(field(entry, 'id')),
          ),
        ]
      : nodeList(field(statement, 'specifiers'))
          .filter(
            (entry) =>
              field(entry, 'exportKind') !== 'type' &&
              (isNode(field(statement, 'source')) || !isType(field(entry, 'local'))),
          )
          .flatMap((entry) => boundNames(field(entry, 'exported')));
    return names.some((name) => ROUTE_EXPORTS.has(name));
  });
}

/**
 * Finds route files under `app/routes/` that `app/routes.ts` does not cover.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root
 * @param parseBudget - The diagnosis-wide parser budget, when one is shared
 * @returns The uncovered route files, sorted, or nothing when uncertain
 */
export async function findUnlistedRouteFiles(
  fs: IFileSystem,
  dir: string,
  parseBudget?: ConfigParseBudget,
): Promise<readonly string[]> {
  const program = await parseProgram(fs, dir, 'app/routes.ts', parseBudget);
  if (program === undefined) return [];
  const coverage = collectCoverage(program);
  if (coverage.uncertain || coverage.coversAll) return [];
  let realRoot: string | undefined;
  if (fs.realPath !== undefined) {
    try {
      realRoot = memberPath(await fs.realPath(dir));
    } catch {
      return [];
    }
  }
  const files: string[] = [];
  if (!(await walkRouteFiles(fs, dir, realRoot, 'app/routes', 0, files))) return [];
  const uncovered = files
    .filter(
      (path) =>
        !coverage.named.has(path) &&
        !coverage.named.has(path.replace(ROUTE_FILE, '')) &&
        !coverage.prefixes.some((prefix) => path.startsWith(prefix)),
    )
    .sort();
  const pages: string[] = [];
  for (const path of uncovered) {
    const module = await parseProgram(fs, dir, path, parseBudget);
    if (module !== undefined && exportsRoute(module)) pages.push(path);
  }
  return pages;
}

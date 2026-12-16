/** Finds route registrars that no generated controller barrel can list. @module */
import type { IFileSystem } from '@setu-ts/common';
import { assertRealPathInside, joinPath } from '../utils/file-writer.ts';
import { normalizeRelative } from '../utils/artifact-path.ts';
import { isMissingPath } from '../utils/filesystem-errors.ts';
import { readBarrel } from './barrel-drift.ts';
import {
  loadConfigParser,
  parseFile,
  reserveConfigParseBytes,
  type ConfigParseBudget,
} from './config-ast.ts';
import type { Finding } from './diagnose.ts';
import { identifierName, isNode, nodeList, stringValue, type AstNode } from './ast.ts';

interface SourceFacts {
  /**
   * The route registrars the file plainly defines, in source order (see
   * {@linkcode plainDefinition}). Any other `register…Routes` export is not
   * reported.
   */
  readonly registrars: readonly string[];
  /**
   * Every module this file names that may run, resolved relative to the project:
   * a value import of any form (named, default, namespace, side-effect),
   * `export … from`, `export * from`, and a string-literal `import()`. Type-only
   * imports run nothing and are left out.
   */
  readonly reaches: ReadonlySet<string>;
  /**
   * Whether the file exports a `register…Routes` name: declared, exported by
   * name, or in an `export { … } from`. An `export *` is not counted.
   */
  readonly exportsRegistrar: boolean;
}

const REGISTRAR = /^register[A-Z][A-Za-z0-9]*Routes$/;

/** A `.controller.ts` file, in any spelling a resolver maps to one. */
const CONTROLLER_FILE = /\.controller(?:\.[mc]?[jt]s)?$/;

/** Wrappers that leave a value as it is: `x as T`, `x satisfies T`, `x!`, `(x)`, `<T>x`. */
const VALUE_WRAPPERS: ReadonlySet<string> = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'ParenthesizedExpression',
]);

/**
 * Values a file plainly defines as a registrar: a function or arrow expression.
 * A class is left out: the barrel calls a registrar, and calling a class throws.
 */
const PLAIN_VALUES: ReadonlySet<string> = new Set([
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

/**
 * The callable names a top-level statement plainly defines in this file: a
 * function declaration, or a `const` whose one value, through type-only
 * wrappers, is a function or arrow expression. Anything else (an import, a
 * call, a member, an alias) may be defined elsewhere, so W005 leaves it alone:
 * an unknown value can never produce advice to register routes twice. A class
 * is left alone too, since the barrel would call it and the call throws.
 *
 * @param node - A top-level statement, or the declaration an `export` carries
 * @returns The names it plainly defines
 */
function plainDefinition(node: unknown): readonly string[] {
  if (!isNode(node)) return [];
  if (node.type === 'FunctionDeclaration')
    return [identifierName(node.id)].filter((name) => name !== undefined);
  if (node.type !== 'VariableDeclaration' || node.kind !== 'const') return [];
  return nodeList(node.declarations).flatMap((entry) => {
    let value: unknown = entry.init;
    while (isNode(value) && VALUE_WRAPPERS.has(value.type)) value = value.expression;
    const name = identifierName(entry.id);
    return name !== undefined && isNode(value) && PLAIN_VALUES.has(value.type) ? [name] : [];
  });
}

/** The names an exported declaration introduces, whatever its value. */
function declaredNames(node: unknown): readonly string[] {
  if (!isNode(node)) return [];
  const ids =
    node.type === 'VariableDeclaration'
      ? nodeList(node.declarations).map((entry) => identifierName(entry.id))
      : [identifierName(node.id)];
  return ids.filter((name) => name !== undefined);
}

/** The string-literal sources of every `import()` in a file, at any depth. */
function dynamicImports(node: unknown, out: string[]): string[] {
  if (Array.isArray(node)) for (const entry of node) dynamicImports(entry, out);
  else if (isNode(node)) {
    const callee = node.callee;
    const source =
      node.type === 'ImportExpression'
        ? stringValue(node.source)
        : node.type === 'CallExpression' && isNode(callee) && callee.type === 'Import'
          ? stringValue(nodeList(node.arguments)[0])
          : undefined;
    if (source !== undefined) out.push(source);
    for (const [key, value] of Object.entries(node))
      if (key !== 'loc' && key !== 'leadingComments' && key !== 'trailingComments')
        dynamicImports(value, out);
  }
  return out;
}

/**
 * Every file name a TypeScript resolver maps a resolved relative specifier to:
 * as written, a `.js`/`.mjs` spelling's `.ts`/`.mts` source, and an
 * extensionless spelling's `.ts` file.
 */
function spellings(resolved: string): readonly string[] {
  if (resolved.endsWith('.js')) return [resolved, `${resolved.slice(0, -3)}.ts`];
  if (resolved.endsWith('.mjs')) return [resolved, `${resolved.slice(0, -4)}.mts`];
  return resolved.endsWith('.ts') ? [resolved] : [resolved, `${resolved}.ts`];
}

function sourceFacts(program: AstNode, directory: string): SourceFacts {
  const imports = new Set<string>();
  const registrars: string[] = [];
  const body = nodeList(program.body);
  // Every name the file plainly defines, exported where it is defined or not.
  const plain = new Set(
    body.flatMap((statement) =>
      plainDefinition(
        statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement,
      ),
    ),
  );
  const record = (name: string | undefined): void => {
    if (name !== undefined && REGISTRAR.test(name)) registrars.push(name);
  };
  for (const statement of body) {
    // A type-only import or re-export, or one whose every specifier is
    // type-only, binds no registrar at run time.
    if (statement.importKind === 'type' || statement.exportKind === 'type') continue;
    const specifiers = nodeList(statement.specifiers);
    if (
      specifiers.length > 0 &&
      specifiers.every((entry) => entry.importKind === 'type' || entry.exportKind === 'type')
    )
      continue;
    const source = stringValue(statement.source);
    if (source?.startsWith('.') === true)
      for (const path of spellings(normalizeRelative(`${directory}/${source}`))) imports.add(path);
    // `export { … } from '…'`, `export *` and `export default` define nothing here.
    if (statement.type !== 'ExportNamedDeclaration' || source !== undefined) continue;
    for (const name of plainDefinition(statement.declaration)) record(name);
    // `export { x as registerXRoutes }` of a plainly defined local `x`.
    for (const entry of specifiers) {
      const local = identifierName(entry.local);
      if (entry.exportKind !== 'type' && local !== undefined && plain.has(local))
        record(identifierName(entry.exported) ?? stringValue(entry.exported));
    }
  }
  const reaches = new Set(imports);
  for (const source of dynamicImports(body, []))
    if (source.startsWith('.'))
      for (const path of spellings(normalizeRelative(`${directory}/${source}`))) reaches.add(path);
  const exportsRegistrar = body.some((statement) =>
    statement.type === 'ExportNamedDeclaration'
      ? nodeList(statement.specifiers).some((entry) =>
          REGISTRAR.test(identifierName(entry.exported) ?? stringValue(entry.exported) ?? ''),
        ) || declaredNames(statement.declaration).some((name) => REGISTRAR.test(name))
      : false,
  );
  return { registrars, reaches, exportsRegistrar };
}

/**
 * {@linkcode sourceFacts}, or undefined when its walk overflows the stack on a
 * file the parser accepted (a deep chain): such a file is as unreadable as one
 * the parser refuses.
 */
function safeFacts(program: AstNode, directory: string): SourceFacts | undefined {
  try {
    return sourceFacts(program, directory);
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

/** One scanned directory's parsed files, or undefined when one could not be read. */
async function readDirectory(
  fs: IFileSystem,
  dir: string,
  directory: string,
  budget: ConfigParseBudget,
  parser: Awaited<ReturnType<typeof loadConfigParser>>,
): Promise<ReadonlyMap<string, SourceFacts> | undefined> {
  const absolute = joinPath(dir, directory);
  // A directory a link places outside the project is not listed: whether it
  // holds a `.ts` file must not decide W005, so it is refused before the
  // listing, whatever the directory outside holds — the caller reports nothing
  // when a scanned directory cannot be read.
  if (fs.realPath !== undefined) {
    try {
      await assertRealPathInside(fs, dir, absolute);
    } catch {
      return undefined;
    }
  }
  let files: readonly string[];
  try {
    files = await fs.readdir(absolute);
  } catch (cause) {
    // An absent directory holds nothing; any other failure leaves the scan incomplete.
    return isMissingPath(cause) ? new Map() : undefined;
  }
  const sources = new Map<string, SourceFacts>();
  for (const file of [...files].sort()) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
    const read = await readBarrel(fs, dir, joinPath(dir, `${directory}/${file}`));
    if (read.kind !== 'source' || !reserveConfigParseBytes(budget, read.source)) return undefined;
    const parsed = parseFile(parser, read.source);
    if (parsed === undefined) return undefined;
    const facts = safeFacts(parsed.program, directory);
    if (facts === undefined) return undefined;
    sources.set(file, facts);
  }
  return sources;
}

/**
 * Scans flat and module controller directories for unlisted route registrars.
 *
 * @param fs - The project filesystem
 * @param dir - The project root
 * @param modules - Module directory names, including candidates missing an index
 * @param suffixes - Artifact family suffixes already claimed by generated barrels
 * @param budget - The diagnosis-wide parser budget
 * @param config - The diagnosis's one snapshot of `setu.config.ts`: empty when
 *   absent, undefined when it exists but could not be read
 * @returns W005 findings for files the config and every scanned file leave
 *   unreached; none unless the config and every scanned directory were read in full
 */
export async function findUnlistedRegistrars(
  fs: IFileSystem,
  dir: string,
  modules: readonly string[],
  suffixes: readonly string[],
  budget: ConfigParseBudget,
  config: string | undefined,
): Promise<readonly Finding[]> {
  // W005 judges a file unused only when it has read everything that could use
  // it: an unread config or directory may reach any file, and advice built on
  // a partial read could register routes twice. So nothing is reported then.
  if (config === undefined) return [];
  const parser = await loadConfigParser();
  // A registrar `setu.config.ts` reaches is registered there, not unlisted. A
  // config over the parse budget, unparsable or too deep to walk reports nothing too.
  let configReaches: ReadonlySet<string> = new Set();
  if (config !== '') {
    const parsedConfig = reserveConfigParseBytes(budget, config)
      ? parseFile(parser, config)
      : undefined;
    const facts = parsedConfig === undefined ? undefined : safeFacts(parsedConfig.program, '.');
    if (facts === undefined) return [];
    configReaches = facts.reaches;
  }
  const directories = ['src/controllers', ...modules.map((module) => `src/modules/${module}`)];
  const scanned = new Map<string, ReadonlyMap<string, SourceFacts>>();
  for (const directory of directories) {
    const sources = await readDirectory(fs, dir, directory, budget, parser);
    // A directory with a file that cannot be read: what it reaches is unknown.
    if (sources === undefined) return [];
    scanned.set(directory, sources);
  }
  // A route file: a `.controller.ts` file, or a scanned file that exports a
  // `register…Routes` name in any form, inside a scanned route directory.
  const exporting = new Set(
    [...scanned].flatMap(([directory, sources]) =>
      [...sources]
        .filter(([, facts]) => facts.exportsRegistrar)
        .map(([file]) => `${directory}/${file}`),
    ),
  );
  const inRouteDirectory = (path: string): boolean =>
    directories.some((directory) => path.startsWith(`${directory}/`));
  const routeFile = (path: string): boolean =>
    inRouteDirectory(path) && (CONTROLLER_FILE.test(path) || exporting.has(path));
  // Any file the config or any scanned file reaches, in any form that runs and
  // from any scanned directory, is used (V13-158): a registrar reached only
  // through a re-export chain nothing lists is the documented gap.
  const used = new Set([
    ...configReaches,
    ...[...scanned.values()].flatMap((sources) =>
      [...sources.values()].flatMap((facts) => [...facts.reaches]),
    ),
  ]);
  const findings: Finding[] = [];
  for (const [directory, sources] of scanned) {
    for (const [file, facts] of sources) {
      if (file === 'index.ts' || suffixes.some((suffix) => file.endsWith(suffix))) continue;
      const [first, ...rest] = facts.registrars;
      if (first === undefined) continue;
      const path = `${directory}/${file}`;
      if (used.has(normalizeRelative(path))) continue;
      // An aggregator: it names another route file, in any form, so making it a
      // controller would register those routes a second time.
      if ([...facts.reaches].some((target) => target !== path && routeFile(target))) continue;
      findings.push({
        kind: 'artifact-unlisted',
        path,
        missing: [],
        reason: 'unlisted-registrar',
        registrars: [first, ...rest],
      });
    }
  }
  return findings;
}

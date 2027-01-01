/** What the project's own files under `src/` say about its registrations. @module */
import type { IFileSystem } from '@setu-ts/common';
import { assertInsideProject, joinPath } from '../utils/file-writer.ts';
import {
  identifierName,
  isNode,
  nodeList,
  stringValue,
  VALUE_WRAPPERS,
  type AstNode,
} from './ast.ts';
import { readBarrel } from './barrel-drift.ts';
import {
  createConfigParseBudget,
  loadConfigParser,
  parseFile,
  reserveConfigParseBytes,
  type ConfigParseBudget,
} from './config-ast.ts';
import type { Finding } from './diagnose.ts';
import { referenceMask } from './reference-mask.ts';

/** Files read in one check: far more than a project keeps under `src/`. */
const MAX_FILES = 2_000;
/** Directory levels walked below `src/`. */
const MAX_DEPTH = 16;

/** The project's sources, and whether every file was read. */
interface ProjectSources {
  readonly files: ReadonlyMap<string, string>;
  readonly complete: boolean;
}

/** Whether a path is a folder. One that cannot be inspected is, unless its name has an extension. */
async function isDirectory(fs: IFileSystem, path: string): Promise<boolean> {
  try {
    return (await fs.stat(path)).isDirectory;
  } catch {
    return !path.slice(path.lastIndexOf('/')).includes('.');
  }
}

/** Whether a path is reached through a link, or its real place cannot be told. */
async function isLinked(fs: IFileSystem, dir: string, path: string): Promise<boolean> {
  try {
    await assertInsideProject(fs, dir, path);
    return false;
  } catch {
    return true;
  }
}

/**
 * Reads the TypeScript files under `src/`, tests and declarations left out.
 *
 * @param fs - The project filesystem
 * @param dir - The project root
 * @returns The sources by project-relative path
 */
export async function readProjectSources(fs: IFileSystem, dir: string): Promise<ProjectSources> {
  const files = new Map<string, string>();
  let complete = true;
  const walk = async (directory: string, depth: number): Promise<void> => {
    let entries: readonly string[];
    try {
      entries = await fs.readdir(joinPath(dir, directory));
    } catch {
      // A project without `src/` has nothing to read.
      if (depth > 0) complete = false;
      return;
    }
    for (const entry of [...entries].sort()) {
      const path = `${directory}/${entry}`;
      if (entry.startsWith('.') || entry === 'node_modules') continue;
      if (!/\.tsx?$/.test(entry)) {
        if (!(await isDirectory(fs, joinPath(dir, path)))) continue;
        // A folder reached through a link may lead back up, and would be read again each time.
        if (depth === MAX_DEPTH || (await isLinked(fs, dir, joinPath(dir, path)))) complete = false;
        else await walk(path, depth + 1);
        continue;
      }
      if (/\.(?:test|d)\.tsx?$/.test(entry)) continue;
      if (files.size === MAX_FILES) {
        complete = false;
        return;
      }
      const read = await readBarrel(fs, dir, joinPath(dir, path));
      if (read.kind === 'source') files.set(path, read.source);
      else complete = false;
    }
  };
  await walk('src', 0);
  return { files, complete };
}

/** One ancestor of a node, with the field of the ancestor the node sits in. */
interface Ancestor {
  readonly node: AstNode;
  readonly key: string;
}

/** Whether a call's value can reach the application, from its ancestors. */
function callReachesApplication(
  ancestors: readonly Ancestor[],
  uses: ReadonlyMap<string, number>,
): boolean {
  // Ancestors run from the program root to the immediate parent; skip value
  // wrappers (`as`, `!`, …) between the call and what holds it.
  const holderIndex = [...ancestors]
    .reverse()
    .findIndex(({ node }) => !VALUE_WRAPPERS.has(node.type));
  if (holderIndex < 0) return true;
  const holder = ancestors[ancestors.length - 1 - holderIndex]!;
  const parent = holder.node;
  const outer = ancestors[ancestors.length - 2 - holderIndex];
  if (parent.type === 'CallExpression' || parent.type === 'OptionalCallExpression')
    return holder.key === 'arguments';
  if (parent.type === 'ReturnStatement' || parent.type === 'ArrowFunctionExpression') return true;
  if (parent.type === 'ExportDefaultDeclaration') return true;
  if (parent.type === 'VariableDeclarator' && holder.key === 'init') {
    if (outer?.node.type === 'ExportNamedDeclaration') return true;
    if (
      outer?.node.type === 'VariableDeclaration' &&
      ancestors[ancestors.length - 3 - holderIndex]?.node.type === 'ExportNamedDeclaration'
    )
      return true;
    const name = identifierName(parent.id);
    return name !== undefined && (uses.get(name) ?? 0) > 0;
  }
  if (parent.type === 'ArrayExpression') {
    if (
      outer !== undefined &&
      (outer.node.type === 'CallExpression' || outer.node.type === 'OptionalCallExpression')
    )
      return true;
    if (
      outer?.node.type === 'ObjectProperty' &&
      outer.node.computed !== true &&
      (identifierName(outer.node.key) === 'plugins' || stringValue(outer.node.key) === 'plugins')
    )
      return true;
    if (outer?.node.type === 'VariableDeclarator') {
      const name = identifierName(outer.node.id);
      return name !== undefined && (uses.get(name) ?? 0) > 0;
    }
    return false;
  }
  // A discarded bare call registers nothing; anything else is counted, when in doubt.
  return parent.type !== 'ExpressionStatement';
}

/**
 * Whether a parsed file calls the imported factory in a way that can reach the
 * application: an argument of `register(...)` or of another call, an element
 * of a `plugins` list or a call argument, a returned or exported value, or a
 * value bound to a variable used elsewhere. A call into a variable used
 * nowhere else, or thrown away, does not count.
 *
 * @param program - The parsed file
 * @param pkg - The plugin's package name
 * @param symbol - The factory's exported name
 * @returns True when a call reaches the application
 */
function parsedRegisters(program: AstNode, pkg: string, symbol: string): boolean {
  const locals = new Set<string>();
  const uses = new Map<string, number>();
  const visit = (node: AstNode, ancestors: readonly Ancestor[]): void => {
    if (node.type === 'ImportDeclaration' && stringValue(node.source) === `@setu-ts/${pkg}`) {
      for (const entry of nodeList(node.specifiers)) {
        if (entry.type === 'ImportSpecifier' && identifierName(entry.imported) === symbol) {
          const local = identifierName(entry.local);
          if (local !== undefined) locals.add(local);
        }
      }
    }
    if (
      node.type === 'Identifier' &&
      typeof node.name === 'string' &&
      !(
        (ancestors.at(-1)?.node.type === 'VariableDeclarator' && ancestors.at(-1)?.key === 'id') ||
        (ancestors.at(-1)?.node.type === 'ImportSpecifier' && ancestors.at(-1)?.key === 'local')
      )
    )
      uses.set(node.name, (uses.get(node.name) ?? 0) + 1);
    for (const [key, value] of Object.entries(node)) {
      if (['start', 'end', 'loc', 'extra', 'comments', 'tokens', 'errors'].includes(key)) continue;
      if (Array.isArray(value)) {
        for (const entry of nodeList(value)) visit(entry, [...ancestors, { node, key }]);
      } else if (isNode(value)) visit(value, [...ancestors, { node, key }]);
    }
  };
  visit(program, []);
  // Calls are judged after the whole file is walked, so an import below a call still binds it.
  const reaching: Ancestor[][] = [];
  const visitCalls = (node: AstNode, ancestors: readonly Ancestor[]): void => {
    if (
      (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') &&
      locals.has(identifierName(node.callee) ?? '')
    )
      reaching.push([...ancestors]);
    for (const [key, value] of Object.entries(node)) {
      if (['start', 'end', 'loc', 'extra', 'comments', 'tokens', 'errors'].includes(key)) continue;
      if (Array.isArray(value)) {
        for (const entry of nodeList(value)) visitCalls(entry, [...ancestors, { node, key }]);
      } else if (isNode(value)) visitCalls(value, [...ancestors, { node, key }]);
    }
  };
  visitCalls(program, []);
  return reaching.some((ancestors) => callReachesApplication(ancestors, uses));
}

/** The fallback read for a file the parser cannot read: search its text, counting a call when in doubt. */
function textRegisters(
  source: string,
  finding: Extract<Finding, { kind: 'plugin-unregistered' }>,
): boolean {
  const code = referenceMask(source) ?? source;
  const alias = new RegExp(`\\b${finding.symbol}\\s+as\\s+([\\w$]+)`).exec(code)?.[1];
  const name = (alias ?? finding.symbol).replaceAll('$', '\\$');
  return new RegExp(`(?<![\\w$.])${name}\\s*\\(`).test(code);
}

/**
 * Whether a file under `src/` calls the factory `setu.config.ts` lacks. The call
 * must be of the package's own export, imported in that file, and must reach the
 * application; a call whose result goes nowhere does not count.
 *
 * Files are read with the parser the rest of the check uses, so a file the
 * reference mask cannot read — one importing `node:fs` or `zod`, or holding a
 * computed key — is still read. A file the parser cannot read falls back to a
 * text search, counting a call when in doubt: a missed warning is better than
 * a false one.
 *
 * @param finding - A finding about the configuration
 * @param sources - The project's sources
 * @param budget - The diagnosis-wide parser budget
 * @returns True when another file registers the plugin
 */
export async function registeredInAnotherFile(
  finding: Finding,
  sources: ProjectSources,
  budget: ConfigParseBudget = createConfigParseBudget(),
): Promise<boolean> {
  // A call whose result is thrown away in the configuration is wrong wherever else it is called.
  if (finding.kind !== 'plugin-unregistered' || finding.line !== undefined) return false;
  const imported = new RegExp(`from\\s*['"]@setu-ts/${finding.pkg}['"]`);
  const candidates = [...sources.files].filter(
    ([, source]) => source.includes(finding.symbol) && imported.test(source),
  );
  if (candidates.length === 0) return false;
  let parser: Awaited<ReturnType<typeof loadConfigParser>> | undefined;
  try {
    parser = await loadConfigParser();
  } catch {
    parser = undefined;
  }
  for (const [path, source] of candidates) {
    if (parser !== undefined && reserveConfigParseBytes(budget, source)) {
      let parsed: ReturnType<typeof parseFile> | undefined;
      try {
        parsed = parseFile(parser, source, path.endsWith('x'), path);
      } catch {
        parsed = undefined;
      }
      if (parsed !== undefined && parsedRegisters(parsed.program, finding.pkg, finding.symbol))
        return true;
      if (parsed !== undefined) continue;
    }
    if (textRegisters(source, finding)) return true;
  }
  return false;
}

/** The gateway classes a file declares at its top level, exported or not. */
function gatewayClasses(program: AstNode): readonly { name: string; line: number }[] {
  return nodeList(program.body).flatMap((statement) => {
    // Another file imports a default export under any name.
    if (statement.type === 'ExportDefaultDeclaration') return [];
    const declaration = isNode(statement.declaration) ? statement.declaration : statement;
    if (declaration.type !== 'ClassDeclaration') return [];
    const decorated = [...nodeList(declaration.decorators), ...nodeList(statement.decorators)].some(
      ({ expression }) =>
        isNode(expression) &&
        expression.type === 'CallExpression' &&
        identifierName(expression.callee) === 'Gateway',
    );
    const name = identifierName(declaration.id);
    if (!decorated || name === undefined) return [];
    const loc = declaration.loc as { readonly start?: { readonly line?: number } } | undefined;
    return [{ name, line: loc?.start?.line ?? 1 }];
  });
}

/** `import * as x from './a.ts'` and `import('./a.ts')`: they reach a class without its name. */
const WHOLE_FILE = /(?:\*\s*as\s+[\w$]+\s+from\s*|\bimport\s*\(\s*)['"](\.[^'"]+)['"]/g;

/** One name in a source, letters of every language included. */
const IDENTIFIER = /[\p{ID_Continue}$\u200c\u200d]+/gu;

/** The last part of a path, without its extension. */
function stem(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1).replace(/\.[cm]?[jt]sx?$/, '');
}

/**
 * Finds the `@Gateway` classes nothing registers: a class named by no other file
 * and nowhere else in its own. The generated ingress list takes one class per
 * file, so a second one there is served only when the project lists it itself.
 *
 * @param sources - The project's sources
 * @param config - The text of `setu.config.ts`
 * @param budget - The diagnosis-wide parser budget
 * @returns One finding per class; none unless every source could be read
 */
export async function unlistedGateways(
  sources: ProjectSources,
  config: string,
  budget: ConfigParseBudget,
): Promise<readonly Finding[]> {
  if (!sources.complete) return [];
  const candidates = [...sources.files].filter(
    ([, source]) => source.includes('@Gateway') && source.includes('@setu-ts/decorator-plugin'),
  );
  if (candidates.length === 0) return [];
  // A file of the project's own outside `src/` is not read, and may list the class.
  if (/\bfrom\s*['"]\.\.?\/(?!src\/)/.test(config)) return [];
  const whole = new Set(
    [config, ...sources.files.values()].flatMap((source) =>
      [...source.matchAll(WHOLE_FILE)].map((match) => stem(match[1]!)),
    ),
  );
  const parser = await loadConfigParser();
  const code = new Map(
    [['setu.config.ts', config] as const, ...sources.files].map(([path, source]) => [
      path,
      referenceMask(source) ?? source,
    ]),
  );
  const gateways: { readonly path: string; readonly name: string; readonly line: number }[] = [];
  for (const [path, source] of candidates) {
    // An `index` file taken whole may pass on every file beside it.
    if (whole.has(stem(path)) || whole.has('index')) continue;
    if (!reserveConfigParseBytes(budget, source)) continue;
    const parsed = parseFile(parser, source, path.endsWith('x'), path);
    if (parsed === undefined) continue;
    for (const { name, line } of gatewayClasses(parsed.program))
      gateways.push({ path, name, line });
  }
  // How often each file names each class, counted in one pass over the sources.
  const counts = new Map(gateways.map(({ name }) => [name, new Map<string, number>()]));
  for (const [file, text] of code) {
    for (const [word] of text.matchAll(IDENTIFIER)) {
      const files = counts.get(word);
      files?.set(file, (files.get(file) ?? 0) + 1);
    }
  }
  const findings: Finding[] = [];
  for (const { path, name, line } of gateways) {
    const named = [...counts.get(name)!].some(([file, times]) => times > (file === path ? 1 : 0));
    if (!named) findings.push({ kind: 'gateway-unlisted', path, symbol: name, line });
  }
  return findings;
}

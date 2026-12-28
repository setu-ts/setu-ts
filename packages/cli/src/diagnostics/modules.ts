/** Feature activation uses the generator's original import-stripped rule. @module */
import type { IFileSystem } from '@setu-ts/common';
import { referenceMask } from './reference-mask.ts';
import { readBarrel } from './barrel-drift.ts';
import type { Finding } from './diagnose.ts';
import { MODULES_EXPORT } from '../schematics/module-barrel.ts';
import { registerModuleSymbol } from '../seams/modules.ts';
import {
  ConfigParseTimeoutError,
  createConfigParseBudget,
  loadConfigParser,
  parseFile,
  reserveConfigParseBytes,
} from './config-ast.ts';
import type { ConfigParseBudget, ConfigParserLoader } from './config-ast.ts';
import { field, identifierName, isNode, nodeList, stringValue, type AstNode } from './ast.ts';
import { joinPath } from '../utils/file-writer.ts';
import { normalizeRelative } from '../utils/artifact-path.ts';
import { deriveNames } from '../utils/names.ts';
import type { GeneratorMode } from '../utils/generator-mode.ts';

/**
 * Drops imports while preserving a following semicolonless statement.
 *
 * The same cut as `code.replace(/\bimport\b[^;]*?\bfrom\b/g, '')` — from an
 * `import` to the first `from` with no `;` between — computed in one pass over
 * the three tokens. The regular expression rescanned to the next `;` from every
 * `import`, so a config of repeated `import` words took 19 s at 1 MiB, and
 * `setu check` reads that file from a pull request (M118 audit F3).
 */
export function withoutImports(code: string | undefined): string | undefined {
  if (code === undefined) return undefined;
  let kept = '';
  let copied = 0;
  let open = -1;
  // Only `import` followed by `{`, `*` or a binding opens a declaration: a
  // side-effect `import 'x'`, `import.meta` and `import(` have no `from`, and in
  // code without semicolons would otherwise swallow everything up to a later
  // `.from(` (M131c review). The lookahead stays on the `import` line — the
  // code mask blanks a side-effect specifier to spaces — and reads only blanks,
  // so the scan stays linear.
  for (const token of code.matchAll(/\bimport\b(?=[ \t]*[{*A-Za-z_$])|\bfrom\b|;/g)) {
    if (token[0] === ';') open = -1;
    else if (token[0] === 'import') open = open < 0 ? token.index : open;
    else if (open >= 0) {
      kept += code.slice(copied, open);
      copied = token.index + token[0].length;
      open = -1;
    }
  }
  return kept + code.slice(copied);
}

/**
 * The element list of the first `MODULES … = [ … ]`, or undefined.
 *
 * Linear form of `/\bMODULES\b[^=]*=\s*\[([^\]]*)\]/`: every occurrence before
 * the same `=` shares its outcome, so each `=` is examined once (M118 audit F3:
 * the expression took 45 s on a 1 MiB activation barrel of `MODULES`).
 */
function modulesList(code: string): string | undefined {
  let examined = -1;
  for (const occurrence of code.matchAll(new RegExp(`\\b${MODULES_EXPORT}\\b`, 'g'))) {
    const after = occurrence.index + occurrence[0].length;
    if (after <= examined) continue;
    const equals = code.indexOf('=', after);
    if (equals < 0) return undefined;
    examined = equals;
    let open = equals + 1;
    while (/\s/.test(code.charAt(open))) open++;
    if (code[open] !== '[') continue;
    const close = code.indexOf(']', open + 1);
    return close < 0 ? undefined : code.slice(open + 1, close);
  }
  return undefined;
}

/** Whether the activation barrel calls a registrar or lists a class in MODULES. */
export function moduleActive(source: string, symbol: string, mode: GeneratorMode): boolean {
  const code = withoutImports(referenceMask(source));
  if (code === undefined) return false;
  if (mode !== 'class-based') return new RegExp(`\\b${symbol}\\s*\\(`).test(code);
  const listed = modulesList(code);
  return listed !== undefined && new RegExp(`\\b${symbol}\\b`).test(listed);
}

/** The mode-specific symbol declared by a feature module. */
export function moduleSymbol(module: string, mode: GeneratorMode): string {
  const names = deriveNames(module);
  return mode === 'class-based' ? `${names.pascal}Module` : registerModuleSymbol(names);
}

/**
 * Reads one module declaration and its class artifacts through the Babel parser
 * `setu check` already loads ({@linkcode parseFile}, the parse budget and the
 * bounded reader).
 *
 * A listed element is the module file's LOCAL name: it is resolved through the
 * file's imports to the artifact file and exported name it names, so an aliased
 * (`{ X as Y }`) or default import counts as listed. The reading fails open —
 * anything that cannot be decided statically proves nothing, so it reports
 * nothing: an undecidable property, a namespace import, or an import whose
 * source does not resolve exactly to a scanned artifact file. Only an exported
 * class can be imported, so a class the artifact does not export is never
 * reported.
 */

/** The `@Module` properties an artifact class is listed under. */
type ListingProperty = 'providers' | 'controllers';

const LISTING_PROPERTIES: readonly ListingProperty[] = ['providers', 'controllers'];

/**
 * The class names each `@Module` property lists.
 *
 * A property decides only when EVERY occurrence of it, across every `@Module`
 * object literal in the file, is an array literal of bare identifiers. Anything
 * else — the property absent, a shorthand or variable binding, a spread element,
 * a call, a computed or string key — leaves the whole property undecided, and
 * the caller reports nothing for the artifact kind it names.
 */
type ModuleListings = ReadonlyMap<ListingProperty, ReadonlySet<string>>;

/** One local name's import binding in the module file. */
interface ImportBinding {
  /** The import source, exactly as written. */
  readonly source: string;
  /** The imported name, or `default` for a default import. */
  readonly imported: string;
}

/** What the module file says about its `@Module` listing and the names it imports. */
interface ModuleFacts {
  /** Local name → import binding, for named and default imports. */
  readonly bindings: ReadonlyMap<string, ImportBinding>;
  /** Local names bound by `import * as ns`, whose members cannot be resolved. */
  readonly namespaces: ReadonlySet<string>;
  /** Classes the module file declares in its own top-level statements. */
  readonly classes: ReadonlySet<string>;
  /** Per property, the listed identifiers — absent when undecidable. */
  readonly listed: ModuleListings;
}

/**
 * The program's own top-level statements, each export unwrapped to what it
 * declares. Nothing nested — in a function, a block or a TypeScript
 * `namespace` — is a module-level binding, so nothing nested is read.
 */
function topLevelStatements(program: AstNode): readonly AstNode[] {
  return nodeList(field(program, 'body')).flatMap((statement) => {
    if (
      statement.type === 'ExportNamedDeclaration' ||
      statement.type === 'ExportDefaultDeclaration'
    ) {
      const declared = nodeList([field(statement, 'declaration')]);
      return [statement, ...declared];
    }
    return [statement];
  });
}

/**
 * Reads the module file's top-level import bindings, keyed by local name, and
 * the classes it declares at the top level.
 *
 * A provider element names a local binding: `import { OrdersService as Svc }`
 * and `import Svc from './orders.service.ts'` both list the class under a name
 * that differs from the class's own. A namespace import binds no class name at
 * all, so a listing that uses one decides nothing.
 */
function moduleImports(program: AstNode): Pick<ModuleFacts, 'bindings' | 'namespaces' | 'classes'> {
  const bindings = new Map<string, ImportBinding>();
  const namespaces = new Set<string>();
  const classes = new Set<string>();
  for (const node of topLevelStatements(program)) {
    if (node.type === 'ClassDeclaration') {
      const name = identifierName(field(node, 'id'));
      if (name !== undefined) classes.add(name);
      continue;
    }
    if (node.type !== 'ImportDeclaration') continue;
    const source = stringValue(field(node, 'source'));
    if (source === undefined) continue;
    for (const specifier of nodeList(field(node, 'specifiers'))) {
      const local = identifierName(field(specifier, 'local'));
      if (local === undefined) continue;
      if (specifier.type === 'ImportDefaultSpecifier') {
        bindings.set(local, { source, imported: 'default' });
      } else if (specifier.type === 'ImportSpecifier') {
        const importedNode = field(specifier, 'imported');
        const imported = identifierName(importedNode) ?? stringValue(importedNode);
        if (imported !== undefined) bindings.set(local, { source, imported });
      } else if (specifier.type === 'ImportNamespaceSpecifier') {
        namespaces.add(local);
      }
    }
  }
  return { bindings, namespaces, classes };
}

/**
 * Resolves a module file's same-directory import source to one of the module's
 * scanned artifact files, the way `moduleResolution: 'bundler'` would for the
 * artifact forms only: an exact `./x.ts`, an extensionless `./x` (→ `./x.ts`),
 * and `.js` → `.ts`. Anything else — a package, a climb out of the module
 * directory, a barrel or a non-artifact file — does not resolve.
 */
function resolveModuleImport(
  moduleDir: string,
  source: string,
  artifacts: ReadonlySet<string>,
): string | undefined {
  if (!source.startsWith('./')) return undefined;
  const joined = normalizeRelative(joinPath(moduleDir, source));
  if (!joined.startsWith(`${moduleDir}/`)) return undefined;
  const candidates = joined.endsWith('.js')
    ? [`${joined.slice(0, -'.js'.length)}.ts`]
    : joined.endsWith('.ts')
      ? [joined]
      : [`${joined}.ts`];
  return candidates.find((candidate) => artifacts.has(candidate));
}

/** What a decided property's listed identifiers resolve to in the project. */
interface ListedNames {
  /** Classes the module file declares at its top level, compared by name. */
  readonly sameFile: ReadonlySet<string>;
  /** Imports that resolve exactly to a scanned artifact file. */
  readonly bindings: readonly { readonly path: string; readonly imported: string }[];
}

/**
 * Resolves one property's listed identifiers to what they can name.
 *
 * A listed name decides only when it is one of two things this check can
 * identify for certain: a class the module file declares at its top level,
 * compared by name, or a top-level import, which resolves to the artifact file
 * it names — see
 * {@linkcode resolveModuleImport} for the forms that resolve. A source that
 * does not resolve exactly to a scanned artifact file (a package, a climb out
 * of the directory, a barrel, a non-artifact file) could still name one of the
 * module's classes, so the WHOLE property becomes undecidable and the caller
 * reports nothing for it: fail open, always. Anything else — a namespace
 * import, a local alias in any form (`const P = OrdersService`, destructuring,
 * `import P = …`), or a name the file does not bind at the top level — names no
 * class this check can identify, and decides nothing either.
 *
 * @param facts - The module file's listing and import facts
 * @param moduleDir - The module's directory, relative to the project root
 * @param names - The property's listed local names
 * @param artifacts - The module's scanned artifact files
 * @returns The resolved names — or undefined when the property is undecidable
 */
function resolveListed(
  facts: ModuleFacts,
  moduleDir: string,
  names: ReadonlySet<string>,
  artifacts: ReadonlySet<string>,
): ListedNames | undefined {
  const sameFile = new Set<string>();
  const bindings: { path: string; imported: string }[] = [];
  for (const local of names) {
    // Only a top-level import or a top-level class names a class this check
    // can identify; any other name leaves the property undecided.
    if (facts.namespaces.has(local)) return undefined;
    const binding = facts.bindings.get(local);
    if (binding === undefined) {
      if (!facts.classes.has(local)) return undefined;
      sameFile.add(local);
      continue;
    }
    const path = resolveModuleImport(moduleDir, binding.source, artifacts);
    if (path === undefined) return undefined;
    bindings.push({ path, imported: binding.imported });
  }
  return { sameFile, bindings };
}

/**
 * Visits every AST node in the tree, parents before children, in source order.
 *
 * The visitor receives the node's parent: whether a class is exported depends on
 * the declaration that wraps it. The walk keeps its own stack, so a deeply
 * nested tree — a member chain of many thousand links parses without deep
 * recursion — cannot overflow the call stack.
 */
function walkAst(root: unknown, visit: (node: AstNode, parent: AstNode | undefined) => void): void {
  const pending: { readonly node: unknown; readonly parent: AstNode | undefined }[] = [
    { node: root, parent: undefined },
  ];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { node, parent } = next;
    if (!isNode(node)) continue;
    visit(node, parent);
    // Pushed in reverse, one child at a time, so children are visited in
    // source order and a wide node (a file of many thousand statements) never
    // passes a huge argument list to `push`.
    const values = Object.values(node);
    for (let index = values.length - 1; index >= 0; index -= 1) {
      const value: unknown = values[index];
      if (Array.isArray(value)) {
        for (let item = value.length - 1; item >= 0; item -= 1)
          pending.push({ node: value[item], parent: node });
      } else if (typeof value === 'object' && value !== null) {
        pending.push({ node: value, parent: node });
      }
    }
  }
}

/**
 * The static name of a decorator: `@Injectable` or `@Injectable(…)`.
 *
 * A member expression (`@di.Injectable(…)`) has no static name here and decides
 * nothing: the call's callee is a `MemberExpression`, not an identifier.
 */
function decoratorName(decorator: AstNode): string | undefined {
  // Babel wraps each decorator in a `Decorator` node carrying the expression.
  const expression = decorator.type === 'Decorator' ? field(decorator, 'expression') : decorator;
  if (identifierName(expression) !== undefined) return identifierName(expression);
  if (isNode(expression) && expression.type === 'CallExpression')
    return identifierName(field(expression, 'callee'));
  return undefined;
}

/**
 * Collects the class names each `@Module` property lists in one module file.
 *
 * Only an object literal whose every member is a plain `name: value` property
 * can be read: any other argument — not an object, or an object with a spread,
 * a computed or string key, a method or an accessor, any of which can replace
 * a listing — makes both properties undecidable for the whole file, as does a
 * `Module(…)` call that is not a decorator of a top-level class. A property
 * first decided by a clean array stays decided unless any occurrence of it is
 * undecidable: fail open, always.
 *
 * @param program - The module file's parsed program
 * @returns Per property, the listed names — or undefined when undecidable
 */
function moduleListings(program: AstNode): ModuleListings {
  const names: Record<ListingProperty, Set<string>> = {
    providers: new Set<string>(),
    controllers: new Set<string>(),
  };
  const decided = new Set<ListingProperty>();
  const tainted = new Set<ListingProperty>();
  // The decorator calls of top-level classes: the only `@Module(…)` the
  // top-level names a listing is resolved against can describe.
  const topLevelCalls = new Set<AstNode>();
  for (const statement of topLevelStatements(program)) {
    if (statement.type !== 'ClassDeclaration') continue;
    for (const entry of nodeList(field(statement, 'decorators'))) {
      const expression = field(entry, 'expression');
      if (isNode(expression)) topLevelCalls.add(expression);
    }
  }
  walkAst(program, (node) => {
    if (node.type !== 'CallExpression') return;
    if (identifierName(field(node, 'callee')) !== 'Module') return;
    // A `Module(…)` call anywhere else — nested in a function or a block, or
    // not a decorator at all — lists names that may be bound in a scope this
    // check does not read: the whole file decides nothing.
    if (!topLevelCalls.has(node)) {
      for (const key of LISTING_PROPERTIES) tainted.add(key);
      return;
    }
    const object = nodeList(field(node, 'arguments'))[0];
    const properties =
      isNode(object) && object.type === 'ObjectExpression'
        ? nodeList(field(object, 'properties'))
        : undefined;
    const readable =
      properties?.every(
        (property) =>
          property.type === 'ObjectProperty' &&
          field(property, 'computed') !== true &&
          identifierName(field(property, 'key')) !== undefined,
      ) === true;
    if (properties === undefined || !readable) {
      for (const key of LISTING_PROPERTIES) tainted.add(key);
      return;
    }
    for (const key of LISTING_PROPERTIES) {
      for (const property of properties) {
        if (identifierName(field(property, 'key')) !== key) continue;
        const value = field(property, 'value');
        const elements =
          isNode(value) && value.type === 'ArrayExpression'
            ? nodeList(field(value, 'elements'))
            : undefined;
        const memberNames: string[] = [];
        for (const element of elements ?? []) {
          const name = identifierName(element);
          if (name === undefined) break;
          memberNames.push(name);
        }
        if (elements === undefined || memberNames.length !== elements.length) {
          // Not an array literal, or a member the grammar cannot name — a
          // variable, a shorthand binding, a spread element or a call: the
          // membership cannot be decided statically.
          tainted.add(key);
          continue;
        }
        for (const name of memberNames) names[key].add(name);
        decided.add(key);
      }
    }
  });
  const out = new Map<ListingProperty, ReadonlySet<string>>();
  for (const key of LISTING_PROPERTIES) {
    if (decided.has(key) && !tainted.has(key)) out.set(key, names[key]);
  }
  return out;
}

/** The module file's `@Module` listing and import facts. */
function moduleFacts(program: AstNode): ModuleFacts {
  return { ...moduleImports(program), listed: moduleListings(program) };
}

/** One decorated class an artifact declares. */
interface ArtifactClass {
  /** The class's static name; undefined for an anonymous default-exported class. */
  readonly name: string | undefined;
  /**
   * The names the class can be imported under: the name its wrapping declaration
   * exports it under (`export class X` → `X`, `export default class X` →
   * `default`), plus every `export { X as Y }` specifier that names it.
   */
  readonly exportedAs: ReadonlySet<string>;
}

/**
 * Reads one parsed artifact's decorated classes and the names each can be
 * imported under.
 *
 * Only an exported class can be imported by the module, so a local class is
 * never a wiring defect: the finding's remedy — list it under the property —
 * would not compile. An `export { X as Y }` specifier exports X under Y, not
 * under X, so the set the caller matches an import's name against carries the
 * exported names, never the class's own when it differs.
 */
function decoratedClasses(
  program: AstNode,
  decorator: 'Injectable' | 'Controller',
): readonly ArtifactClass[] {
  // Local name → the names the `export { … }` specifiers export it under.
  const specifiers = new Map<string, string[]>();
  const declarations: { parent: AstNode; name: string | undefined }[] = [];
  // Only top-level statements: a class or an `export { … }` nested in a
  // function, a block or a TypeScript `namespace` is not what the module file
  // can import (a namespace member would need `Ns.X`).
  for (const statement of nodeList(field(program, 'body'))) {
    const isExport =
      statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration';
    const node = isExport ? nodeList([field(statement, 'declaration')])[0] : statement;
    const parent = isExport ? statement : program;
    if (statement.type === 'ExportNamedDeclaration' && field(statement, 'declaration') == null) {
      // A re-export (`export { X } from './other.ts'`) names another module's
      // binding, never a class declared here, and a type-only export exports no
      // value: neither makes a class here importable, so neither decides.
      if (
        stringValue(field(statement, 'source')) !== undefined ||
        field(statement, 'exportKind') === 'type'
      )
        continue;
      for (const specifier of nodeList(field(statement, 'specifiers'))) {
        // `export { type X }` exports the type, not the value.
        if (field(specifier, 'exportKind') === 'type') continue;
        const local = identifierName(field(specifier, 'local'));
        if (local === undefined) continue;
        // An export name may be a string literal (`export { X as "x-svc" }`),
        // exactly as an import side may import one.
        const exported =
          identifierName(field(specifier, 'exported')) ??
          stringValue(field(specifier, 'exported')) ??
          local;
        const names = specifiers.get(local);
        if (names === undefined) specifiers.set(local, [exported]);
        else names.push(exported);
      }
      continue;
    }
    if (node?.type !== 'ClassDeclaration') continue;
    for (const entry of nodeList(field(node, 'decorators'))) {
      if (decoratorName(entry) !== decorator) continue;
      declarations.push({ parent, name: identifierName(field(node, 'id')) });
      break;
    }
  }
  // A specifier may follow the class it names in source order, so the
  // importable names are resolved after every top-level statement is read.
  return declarations.map(({ parent, name }) => {
    const exportedAs = new Set<string>(name === undefined ? [] : (specifiers.get(name) ?? []));
    if (parent.type === 'ExportNamedDeclaration' && name !== undefined) exportedAs.add(name);
    if (parent.type === 'ExportDefaultDeclaration') exportedAs.add('default');
    return { name, exportedAs };
  });
}

/** How many slow files of one module are waited for before its scan stops. */
const MAX_MODULE_TIMEOUTS = 2;

/**
 * Reports each `@Injectable` service or `@Controller` controller in a class-based
 * module's directory whose class the module's `@Module({ … })` does not list
 * under the property that artifact kind registers through.
 *
 * A listed element is resolved through the module file's imports, so an aliased
 * or default import of a class counts as listed, and only an exported class is
 * ever reported: an unexported one cannot be imported or listed.
 *
 * Both the declaration and each artifact are read through the bounded project
 * reader and parsed with the CLI's Babel parser against the diagnosis's parse
 * budget. Only top-level statements are read, on both sides. A listed name
 * decides only when it is a top-level import that resolves exactly to a
 * scanned artifact file, or a class the module file declares at its top level.
 * A declaration that cannot be read or parsed, a property that is absent or not
 * a plain array of identifiers, a listed name that is anything else (a
 * namespace import, a local alias in any form, an unbound name), and an artifact
 * that cannot be read or parsed all prove nothing, so they report nothing.
 * A class nested in a function, a block or a TypeScript `namespace` is never
 * reported.
 * Functional modules register through their index, not a declaration, and are
 * never passed here.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root (absolute)
 * @param module - The admitted module's kebab name
 * @param parseBudget - The diagnosis's shared parse budget; a fresh one when absent
 * @param loader - Internal test seam for the parser
 * @param onTimeout - Told of each artifact that takes too long to parse, so the
 *   rest are still read, up to {@linkcode MAX_MODULE_TIMEOUTS}; without it the timeout is thrown
 * @returns One finding per unlisted decorated class, in file order
 */
export async function moduleDeclarationFindings(
  fs: IFileSystem,
  dir: string,
  module: string,
  parseBudget?: ConfigParseBudget,
  loader?: ConfigParserLoader,
  onTimeout?: (cause: ConfigParseTimeoutError) => void,
): Promise<readonly Finding[]> {
  const moduleFile = `src/modules/${module}/${module}.module.ts`;
  const declaration = await readBarrel(fs, dir, joinPath(dir, moduleFile));
  if (declaration.kind !== 'source') return [];
  const budget = parseBudget ?? createConfigParseBudget();
  const parser = await loadConfigParser(loader);
  const parsedDeclaration = reserveConfigParseBytes(budget, declaration.source)
    ? parseFile(parser, declaration.source, false, moduleFile)
    : undefined;
  if (parsedDeclaration === undefined) return [];
  const facts = moduleFacts(parsedDeclaration.program);
  const moduleDir = `src/modules/${module}`;
  let entries: readonly string[];
  try {
    entries = await fs.readdir(joinPath(dir, moduleDir));
  } catch {
    return [];
  }
  const findings: Finding[] = [];
  let timeouts = 0;
  // The scanned artifact files: an import resolves only when it names exactly
  // one of these, so every other source leaves the listing undecidable.
  const artifacts = new Set(
    [...entries]
      .sort()
      .filter((entry) => entry.endsWith('.service.ts') || entry.endsWith('.controller.ts'))
      .map((entry) => `${moduleDir}/${entry}`),
  );
  for (const entry of [...entries].sort()) {
    const service = entry.endsWith('.service.ts');
    if (!service && !entry.endsWith('.controller.ts')) continue;
    const property: ListingProperty = service ? 'providers' : 'controllers';
    const names = facts.listed.get(property);
    // An absent or undecidable property proves nothing, so it reports nothing.
    if (names === undefined) continue;
    const listed = resolveListed(facts, moduleDir, names, artifacts);
    if (listed === undefined) continue;
    const path = `${moduleDir}/${entry}`;
    const read = await readBarrel(fs, dir, joinPath(dir, path));
    if (read.kind !== 'source' || !reserveConfigParseBytes(budget, read.source)) continue;
    let parsed: ReturnType<typeof parseFile>;
    try {
      parsed = parseFile(parser, read.source, false, path);
    } catch (cause) {
      if (onTimeout === undefined || !(cause instanceof ConfigParseTimeoutError)) throw cause;
      onTimeout(cause);
      // One module must not use up the time the others need.
      if (++timeouts === MAX_MODULE_TIMEOUTS) break;
    }
    if (parsed === undefined) continue;
    const artifact = decoratedClasses(parsed.program, service ? 'Injectable' : 'Controller');
    for (const artifactClass of artifact) {
      const className = artifactClass.name;
      // Only an exported class can be imported and listed.
      if (artifactClass.exportedAs.size === 0) continue;
      const isListed =
        (className !== undefined && listed.sameFile.has(className)) ||
        listed.bindings.some(
          (binding) => binding.path === path && artifactClass.exportedAs.has(binding.imported),
        );
      // An anonymous class cannot be named by an identifier list.
      if (isListed || className === undefined) continue;
      findings.push({
        kind: 'module-declaration-missing',
        path,
        className,
        property,
        moduleFile,
      });
    }
  }
  return findings;
}

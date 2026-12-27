/**
 * Value imports, module exports and relative-import candidates, read from a
 * parsed module without executing it.
 *
 * The hand-registration module rule follows value imports through re-exports,
 * so these readers are the single definition of which import bindings and
 * export forms count. They are pure: no filesystem access and no parsing.
 *
 * @module
 */
import type { AstNode } from './ast.ts';
import { identifierName, isNode, nodeList, stringValue } from './ast.ts';

/** One value import binding: its source specifier, local name and imported name. */
export interface ValueImport {
  /** The module specifier, exactly as written in the import declaration. */
  readonly specifier: string;
  /** The local binding the import declares. */
  readonly local: string;
  /**
   * The exported name the binding imports: `'default'` for a default import,
   * the named export for a named import, or absent for a namespace import.
   */
  readonly imported?: string;
}

/** One re-export in a module, named, star or namespace. */
export interface ReExport {
  /** The module specifier re-exported from. */
  readonly specifier: string;
  /**
   * The name the module exports; absent for `export * from`.
   */
  readonly exported?: string;
  /**
   * The name imported from the target module; absent for a namespace re-export
   * (`export * from` or `export * as ns from`) and for a namespace import
   * re-exported under a name.
   */
  readonly imported?: string;
}

/** A module's own exported value names and every value re-export it holds. */
export interface ModuleExports {
  /** Names the module exports from its own value declarations. */
  readonly declared: ReadonlySet<string>;
  /** Value re-exports, in source order. */
  readonly reExports: readonly ReExport[];
}

/**
 * The string name of an identifier or string-literal export name.
 *
 * @param value - An `Identifier` or `StringLiteral` node field
 * @returns The name, or undefined when it is neither
 */
function exportName(value: unknown): string | undefined {
  return identifierName(value) ?? stringValue(value);
}

/**
 * Collects every name a binding pattern declares into `names`.
 *
 * @param value - A binding pattern or identifier node
 * @param names - The set to add the declared names to
 */
export function collectPatternNames(value: unknown, names: Set<string>): void {
  const pending = [value];
  while (pending.length > 0) {
    const node = pending.pop();
    const name = identifierName(node);
    if (name !== undefined) {
      names.add(name);
      continue;
    }
    if (!isNode(node)) continue;
    if (node.type === 'ObjectPattern') {
      for (const entry of nodeList(node.properties))
        pending.push(entry.type === 'RestElement' ? entry.argument : entry.value);
    } else if (node.type === 'ArrayPattern') {
      for (const entry of nodeList(node.elements)) pending.push(entry);
    } else if (node.type === 'AssignmentPattern') {
      pending.push(node.left);
    } else if (node.type === 'RestElement') {
      pending.push(node.argument);
    } else if (node.type === 'TSParameterProperty') {
      pending.push(node.parameter);
    }
  }
}

const TYPE_ONLY_DECLARATIONS = new Set(['TSInterfaceDeclaration', 'TSTypeAliasDeclaration']);

/**
 * Whether one statement in a namespace body makes the namespace emit code, as
 * esbuild decides it. An exported `const`, `let`, `var`, function, class or
 * enum counts even when it is `declare`, an exported import alias counts, and
 * an exported namespace counts only when it emits itself. A type, an overload
 * signature (a function without a body and without `declare`), a non-exported
 * `declare`, a non-exported import alias and a nested namespace that emits
 * nothing do not.
 *
 * @param statement - One statement of the namespace body
 * @returns True when the statement makes the namespace emit code
 */
function emitsInNamespace(statement: AstNode): boolean {
  if (statement.type === 'ExportNamedDeclaration') {
    const declaration = statement.declaration;
    if (!isNode(declaration) || TYPE_ONLY_DECLARATIONS.has(declaration.type)) return false;
    // A function signature without a body: `declare` makes it emit, nothing else does.
    if (declaration.type === 'TSDeclareFunction') return declaration.declare === true;
    if (declaration.type === 'TSModuleDeclaration') return namespaceInstantiated(declaration);
    return true;
  }
  if (statement.type === 'TSImportEqualsDeclaration') return statement.isExport === true;
  if (TYPE_ONLY_DECLARATIONS.has(statement.type) || statement.type === 'TSDeclareFunction')
    return false;
  if (statement.declare === true) return false;
  if (statement.type === 'TSModuleDeclaration') return namespaceInstantiated(statement);
  return true;
}

/**
 * Whether a TypeScript namespace emits a runtime object, as esbuild decides
 * it: the namespace is not `declare`, and it has a dotted name (whose outer
 * parts esbuild always emits) or one of its statements emits code.
 * Where esbuild and tsc disagree (for example, a body of only non-exported
 * `declare` statements, which tsc emits), esbuild's answer is the one kept.
 *
 * @param declaration - The `TSModuleDeclaration` node
 * @returns True when esbuild emits the namespace
 */
function namespaceInstantiated(declaration: AstNode): boolean {
  if (declaration.declare === true) return false;
  const body = declaration.body;
  if (!isNode(body)) return false;
  // A dotted name (`namespace X.Y`): esbuild emits every outer part whatever the body holds.
  if (body.type === 'TSModuleDeclaration') return true;
  return nodeList(body.body).some(emitsInNamespace);
}

/**
 * Collects the value export names a declaration statement declares.
 *
 * @param declaration - The exported declaration node
 * @param declared - The set to add the names to
 */
function collectDeclarationNames(declaration: AstNode, declared: Set<string>): void {
  if (declaration.type === 'VariableDeclaration') {
    for (const entry of nodeList(declaration.declarations)) {
      collectPatternNames(entry.id, declared);
    }
    return;
  }
  if (
    declaration.type === 'FunctionDeclaration' ||
    declaration.type === 'ClassDeclaration' ||
    declaration.type === 'TSEnumDeclaration'
  ) {
    const name = identifierName(declaration.id);
    if (name !== undefined) declared.add(name);
    return;
  }
  if (declaration.type === 'TSModuleDeclaration' && namespaceInstantiated(declaration)) {
    const name = identifierName(declaration.id);
    if (name !== undefined) declared.add(name);
  }
}

/** Reads a scoped root package specifier, including Deno's versioned form. */
export function packageOf(specifier: string): string {
  return specifier.replace(/^(?:npm|jsr):\/?(@[^/]+\/[^@/]+)(?:@[^/]*)?$/, '$1');
}

/**
 * Lists every value import binding in one parsed program.
 *
 * Type-only imports, declaration-level `import type` and inline `type`
 * specifiers are skipped. Each specifier maps to its local binding and the
 * imported export name, with string-literal imported names decoded.
 *
 * @param program - The parsed program node
 * @returns The value import bindings in source order
 */
export function valueImports(program: AstNode): readonly ValueImport[] {
  const imports: ValueImport[] = [];
  for (const statement of nodeList(program.body)) {
    if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') continue;
    const specifier = stringValue(statement.source);
    if (specifier === undefined) continue;
    for (const entry of nodeList(statement.specifiers)) {
      const local = identifierName(entry.local);
      if (local === undefined) continue;
      if (entry.type === 'ImportDefaultSpecifier') {
        imports.push({ specifier, local, imported: 'default' });
        continue;
      }
      if (entry.type === 'ImportNamespaceSpecifier') {
        imports.push({ specifier, local });
        continue;
      }
      if (entry.type !== 'ImportSpecifier' || entry.importKind === 'type') continue;
      const imported = exportName(entry.imported);
      if (imported !== undefined) imports.push({ specifier, local, imported });
    }
  }
  return imports;
}

/**
 * Reads every value export a parsed module declares or re-exports.
 *
 * Own value declarations (`export const|let|var|function|class|enum` and
 * `export default` of a non-imported value) go to `declared`; every re-export
 * form goes to `reExports`: `export { a as b } from`, `export * from`,
 * `export * as ns from`, and local re-exports of value import bindings
 * (`export { a as b }`, `export default a`). Type-only exports and specifiers
 * are skipped.
 *
 * @param program - The parsed program node
 * @returns The declared names and re-exports
 */
export function moduleExports(program: AstNode): ModuleExports {
  const declared = new Set<string>();
  const reExports: ReExport[] = [];
  const valueImportsByLocal = new Map<string, ValueImport>();
  const typeOnlyLocals = new Set<string>();
  for (const statement of nodeList(program.body)) {
    if (statement.type !== 'ImportDeclaration') continue;
    const declarationTypeOnly = statement.importKind === 'type';
    for (const entry of nodeList(statement.specifiers)) {
      const local = identifierName(entry.local);
      if (local === undefined) continue;
      if (declarationTypeOnly || entry.importKind === 'type') {
        typeOnlyLocals.add(local);
        continue;
      }
      if (entry.type === 'ImportDefaultSpecifier') {
        const specifier = stringValue(statement.source);
        if (specifier !== undefined)
          valueImportsByLocal.set(local, { specifier, local, imported: 'default' });
      } else if (entry.type === 'ImportNamespaceSpecifier') {
        const specifier = stringValue(statement.source);
        if (specifier !== undefined) valueImportsByLocal.set(local, { specifier, local });
      } else if (entry.type === 'ImportSpecifier') {
        const specifier = stringValue(statement.source);
        const imported = exportName(entry.imported);
        if (specifier !== undefined && imported !== undefined)
          valueImportsByLocal.set(local, { specifier, local, imported });
      }
    }
  }

  for (const statement of nodeList(program.body)) {
    if (statement.type === 'ExportNamedDeclaration') {
      if (statement.exportKind === 'type') continue;
      const source = stringValue(statement.source);
      for (const entry of nodeList(statement.specifiers)) {
        if (
          entry.type === 'ExportNamespaceSpecifier' &&
          source !== undefined &&
          entry.exportKind !== 'type'
        ) {
          const exported = exportName(entry.exported);
          if (exported !== undefined) reExports.push({ specifier: source, exported });
          continue;
        }
        if (entry.type !== 'ExportSpecifier' || entry.exportKind === 'type') continue;
        const exported = exportName(entry.exported);
        if (exported === undefined) continue;
        if (source !== undefined) {
          const imported = exportName(entry.local);
          if (imported !== undefined) reExports.push({ specifier: source, exported, imported });
          continue;
        }
        const local = identifierName(entry.local);
        const binding = local === undefined ? undefined : valueImportsByLocal.get(local);
        if (binding !== undefined) {
          reExports.push({
            specifier: binding.specifier,
            exported,
            ...(binding.imported === undefined ? {} : { imported: binding.imported }),
          });
        } else if (local === undefined || !typeOnlyLocals.has(local)) {
          declared.add(exported);
        }
      }
      if (isNode(statement.declaration)) collectDeclarationNames(statement.declaration, declared);
      continue;
    }
    if (
      statement.type === 'TSImportEqualsDeclaration' &&
      statement.isExport === true &&
      statement.importKind !== 'type'
    ) {
      const name = identifierName(statement.id);
      if (name !== undefined) declared.add(name);
      continue;
    }
    if (statement.type === 'ExportAllDeclaration') {
      if (statement.exportKind === 'type') continue;
      const specifier = stringValue(statement.source);
      if (specifier === undefined) continue;
      const exported = exportName(statement.exported);
      if (exported === undefined) reExports.push({ specifier });
      else reExports.push({ specifier, exported });
      continue;
    }
    if (statement.type === 'ExportDefaultDeclaration') {
      if (statement.exportKind === 'type') continue;
      const local = identifierName(statement.declaration);
      const binding = local === undefined ? undefined : valueImportsByLocal.get(local);
      if (binding !== undefined) {
        reExports.push({
          specifier: binding.specifier,
          exported: 'default',
          ...(binding.imported === undefined ? {} : { imported: binding.imported }),
        });
      } else if (!(local !== undefined && typeOnlyLocals.has(local))) {
        declared.add('default');
      }
    }
  }
  return { declared, reExports };
}

/**
 * Lists the project-relative files a relative import specifier can resolve to,
 * in TypeScript's resolution order.
 *
 * Only specifiers starting with `./` or `../` resolve; anything else (a bare
 * package, an absolute path, `file:`, `#` or a path alias) returns `[]`. The
 * specifier is joined to the importing file's directory and `.`/`..` segments
 * are normalized; a path that climbs above the project root returns `[]`.
 *
 * @param fromFile - The importing file's project-relative path, or `''` for the config
 * @param specifier - The module specifier as written
 * @returns The candidate paths in resolution order
 */
export function resolveCandidates(fromFile: string, specifier: string): readonly string[] {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return [];
  const segments = fromFile
    .split('/')
    .slice(0, -1)
    .filter((part) => part !== '');
  for (const part of specifier.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (segments.length === 0) return [];
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  if (segments.length === 0) return [];
  const path = segments.join('/');
  if (
    path.endsWith('.ts') ||
    path.endsWith('.tsx') ||
    path.endsWith('.mts') ||
    path.endsWith('.cts')
  )
    return [path];
  if (path.endsWith('.js')) {
    const base = path.slice(0, -'.js'.length);
    return [`${base}.ts`, `${base}.tsx`];
  }
  if (path.endsWith('.jsx')) return [`${path.slice(0, -'.jsx'.length)}.tsx`];
  if (path.endsWith('.mjs')) return [`${path.slice(0, -'.mjs'.length)}.mts`];
  if (path.endsWith('.cjs')) return [`${path.slice(0, -'.cjs'.length)}.cts`];
  return [`${path}.ts`, `${path}.tsx`, `${path}/index.ts`, `${path}/index.tsx`];
}

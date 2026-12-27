/**
 * Finds a `createApp` that hands its work to another module of the project: an
 * alias of an import, or a function that returns what an imported call built.
 *
 * `setu check` reads `setu.config.ts` alone, so an application composed elsewhere
 * would look like one that registers nothing.
 *
 * @module
 */
import {
  identifierName,
  isFunctionNode,
  isNode,
  lineOf,
  nodeList,
  stringValue,
  unwrapValue,
  type AstNode,
} from './ast.ts';

/** Where a configuration's application comes from when it does not compose it alone. */
export interface DelegatedCreateApp {
  /** What the configuration holds, worded for the W001 text. */
  readonly reason: string;
  /** Line of the export or of the returned expression. */
  readonly line: number;
  /** Whether the configuration composes nothing at all, so no registration in it counts. */
  readonly whole: boolean;
}

/** Another module's value: the name it is used under and the module. */
interface Origin {
  readonly name: string;
  readonly specifier: string;
  readonly node: AstNode;
  readonly called: boolean;
}

/** What a name stands for: every value it is given, at the top level or in one function. */
type Values = ReadonlyMap<string, readonly AstNode[]>;

/** The program's imports from outside the framework, and its own top-level values. */
interface Scope {
  readonly imported: ReadonlyMap<string, string>;
  readonly values: Values;
}

const CALLS: ReadonlySet<string> = new Set(['CallExpression', 'OptionalCallExpression']);
const MEMBERS: ReadonlySet<string> = new Set(['MemberExpression', 'OptionalMemberExpression']);

/** Visits a node and what it holds, without entering a nested function. */
function visitOwn(node: AstNode, visit: (node: AstNode) => void): void {
  visit(node);
  for (const value of Object.values(node))
    for (const child of Array.isArray(value) ? value : [value])
      if (isNode(child) && !isFunctionNode(child)) visitOwn(child, visit);
}

/** Every name a declaration target binds, destructuring included. */
function boundNames(target: unknown): string[] {
  const name = identifierName(target);
  if (name !== undefined) return [name];
  if (!isNode(target)) return [];
  return [
    ...nodeList(target.properties).map((property) => property.value ?? property.argument),
    ...nodeList(target.elements),
    ...(target.type === 'AssignmentPattern' ? [target.left] : []),
    ...(target.type === 'RestElement' ? [target.argument] : []),
  ].flatMap(boundNames);
}

/** The values a body gives each name, by declaration or by assignment. */
function valuesIn(body: AstNode): Map<string, AstNode[]> {
  const values = new Map<string, AstNode[]>();
  visitOwn(body, (node) => {
    const [target, value] =
      node.type === 'VariableDeclarator'
        ? [node.id, node.init]
        : node.type === 'AssignmentExpression'
          ? [node.left, node.right]
          : [];
    if (!isNode(value)) return;
    for (const name of boundNames(target)) {
      const given = values.get(name);
      if (given === undefined) values.set(name, [value]);
      else given.push(value);
    }
  });
  return values;
}

function scopeOf(body: readonly AstNode[]): Scope {
  const imported = new Map<string, string>();
  const values = new Map<string, AstNode[]>();
  for (const statement of body) {
    if (statement.type === 'ImportDeclaration') {
      const specifier = stringValue(statement.source);
      if (specifier === undefined || specifier.startsWith('@setu-ts/')) continue;
      for (const entry of nodeList(statement.specifiers)) {
        const local = identifierName(entry.local);
        if (local !== undefined) imported.set(local, specifier);
      }
      continue;
    }
    const declared = isNode(statement.declaration) ? statement.declaration : statement;
    const name = declared.type === 'FunctionDeclaration' ? identifierName(declared.id) : undefined;
    if (name !== undefined) values.set(name, [declared]);
    else if (declared.type === 'VariableDeclaration')
      for (const [variable, given] of valuesIn(declared)) values.set(variable, given);
  }
  return { imported, values };
}

/**
 * The first other module's value among what an expression may evaluate to.
 *
 * `seen` is shared by the whole search, so each node and each name's list of values is
 * read once however often a name is reused, and a name defined by itself ends.
 */
function originOf(
  value: AstNode | undefined,
  local: Values,
  scope: Scope,
  seen: Set<unknown>,
): Origin | undefined {
  if (value === undefined || seen.has(value)) return undefined;
  let node = unwrapValue(value);
  while (node?.type === 'AwaitExpression')
    node = unwrapValue(isNode(node.argument) ? node.argument : undefined);
  if (node === undefined || seen.has(node)) return undefined;
  seen.add(value).add(node);
  const first = (nodes: readonly unknown[], within: Values): Origin | undefined => {
    for (const entry of nodes) {
      const origin = isNode(entry) ? originOf(entry, within, scope, seen) : undefined;
      if (origin !== undefined) return origin;
    }
    return undefined;
  };
  const given = (values: readonly AstNode[] | undefined, within: Values): Origin | undefined => {
    if (values === undefined || seen.has(values)) return undefined;
    seen.add(values);
    return first(values, within);
  };
  if (node.type === 'ConditionalExpression') return first([node.consequent, node.alternate], local);
  if (node.type === 'LogicalExpression') return first([node.left, node.right], local);
  if (isFunctionNode(node)) return returnedOrigin(node, scope, seen);
  // `return built.app`: what the other module returned, by property.
  if (MEMBERS.has(node.type)) return first([node.object], local);
  if (CALLS.has(node.type)) {
    let callee = isNode(node.callee) ? unwrapValue(node.callee) : undefined;
    // `factories.create()`: the module is the one the object comes from.
    while (callee !== undefined && MEMBERS.has(callee.type) && isNode(callee.object))
      callee = unwrapValue(callee.object);
    const direct = callee === node.callee;
    const name = identifierName(callee);
    // `build().then(…)`: the value starts at the first call.
    if (name === undefined)
      return callee !== undefined && CALLS.has(callee.type) ? first([callee], local) : undefined;
    const specifier = local.has(name) ? undefined : scope.imported.get(name);
    if (specifier !== undefined) return { name, specifier, node, called: true };
    // A method of a value built here says nothing about where the value came from.
    if (!direct) return undefined;
    // A top-level value sees the top level's names, not this function's.
    return local.has(name)
      ? given(local.get(name), local)
      : given(scope.values.get(name), new Map());
  }
  const name = identifierName(node);
  if (name === undefined) return undefined;
  if (local.has(name)) return given(local.get(name), local);
  const specifier = scope.imported.get(name);
  if (specifier !== undefined) return { name, specifier, node, called: false };
  return given(scope.values.get(name), new Map());
}

/** The other module's value a function returns. */
function returnedOrigin(fn: AstNode, scope: Scope, seen: Set<unknown>): Origin | undefined {
  if (!isNode(fn.body)) return undefined;
  if (fn.body.type !== 'BlockStatement') return originOf(fn.body, new Map(), scope, seen);
  const local = valuesIn(fn.body);
  const returned: AstNode[] = [];
  visitOwn(fn.body, (node) => {
    if (node.type === 'ReturnStatement' && isNode(node.argument)) returned.push(node.argument);
  });
  for (const value of returned) {
    const origin = originOf(value, local, scope, seen);
    if (origin !== undefined) return origin;
  }
  return undefined;
}

/** The value exported as `createApp`, or as the default when nothing is. */
function exportedValue(
  body: readonly AstNode[],
  values: Values,
): { readonly value: AstNode; readonly isDefault: boolean } | undefined {
  let fallback: AstNode | undefined;
  for (const statement of body) {
    if (statement.type === 'ExportDefaultDeclaration' && isNode(statement.declaration))
      fallback = statement.declaration;
    if (statement.type !== 'ExportNamedDeclaration') continue;
    if (isNode(statement.declaration)) {
      const declared =
        statement.declaration.type === 'FunctionDeclaration' &&
        identifierName(statement.declaration.id) === 'createApp'
          ? statement.declaration
          : valuesIn(statement.declaration).get('createApp')?.[0];
      if (declared !== undefined) return { value: declared, isDefault: false };
    }
    if (statement.source != null) continue;
    for (const entry of nodeList(statement.specifiers)) {
      if ((identifierName(entry.exported) ?? stringValue(entry.exported)) !== 'createApp') continue;
      const value = values.get(identifierName(entry.local) ?? '')?.[0];
      if (value !== undefined) return { value, isDefault: false };
    }
  }
  return fallback === undefined ? undefined : { value: fallback, isDefault: true };
}

/**
 * Finds the other module a configuration's `createApp` comes from.
 *
 * A direct `export { createApp } from` is not read here. An import from `@setu-ts/*`
 * never counts: calling a starter or `createApplication` is what a configuration does.
 *
 * @param program - The parsed configuration
 * @returns The delegation, or `undefined` when the configuration composes the application
 */
export function findDelegatedCreateApp(program: AstNode): DelegatedCreateApp | undefined {
  const body = nodeList(program.body);
  const scope = scopeOf(body);
  const exported = exportedValue(body, scope.values);
  if (exported === undefined) return undefined;
  const origin = originOf(exported.value, new Map(), scope, new Set());
  if (origin === undefined) return undefined;
  const { name, specifier, node, called } = origin;
  // Only a function, or what a call returned, composes anything here; an alias is the import.
  const whole = !called && !isFunctionNode(unwrapValue(exported.value) ?? exported.value);
  const source = `${name}${called ? '()' : ''} from ${specifier}`;
  return {
    reason: exported.isDefault
      ? `a default export of ${source} but no export named createApp (plugin commands load only that name)`
      : `a createApp that ${whole ? 'is' : 'returns'} ${source}`,
    line: lineOf(whole ? exported.value : node),
    whole,
  };
}

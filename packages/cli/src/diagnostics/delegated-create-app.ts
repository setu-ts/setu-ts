/**
 * Finds a `createApp` that hands its work to another module of the project: an
 * alias of an import, or a function that returns what an imported call built.
 * The search follows values assigned to their lexical bindings.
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
  VALUE_WRAPPERS,
  type AstNode,
} from './ast.ts';
import {
  indexConfigBindings,
  LOGICAL_ASSIGNMENTS,
  type ConfigBinding,
  type ConfigBindings,
} from './config-bindings.ts';
import { collectPatternNames, packageOf } from './import-bindings.ts';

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

/** The application builders that compose a configuration at the call site. */
const APPLICATION_BUILDERS: ReadonlyMap<string, readonly string[]> = new Map([
  ['@setu-ts/kernel', ['createApplication']],
  ['@setu-ts/rest-starter', ['createRestApp']],
  ['@setu-ts/microservice-starter', ['createMicroserviceApp']],
  ['@setu-ts/full-stack-starter', ['createFullStackApp', 'createFullStackAppFromConfig']],
]);

const CALLS: ReadonlySet<string> = new Set(['CallExpression', 'OptionalCallExpression']);
const MEMBERS: ReadonlySet<string> = new Set(['MemberExpression', 'OptionalMemberExpression']);

type Value = AstNode | ConfigBinding;

function originOf(value: Value, scope: ConfigBindings): Origin | undefined {
  const pending: Value[] = [value];
  const seen = new Set<Value>();
  const packages = new Map<string, string>();
  const add = (...nodes: readonly unknown[]): void => {
    for (let index = nodes.length - 1; index >= 0; index--) {
      const node = nodes[index];
      if (isNode(node)) pending.push(node);
    }
  };
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    if (!isNode(current)) {
      for (let index = current.values.length - 1; index >= 0; index--)
        pending.push(current.values[index]!);
      continue;
    }
    const node = current;
    if (VALUE_WRAPPERS.has(node.type)) add(node.expression);
    else if (node.type === 'AwaitExpression') add(node.argument);
    else if (node.type === 'ConditionalExpression') add(node.consequent, node.alternate);
    else if (node.type === 'LogicalExpression') add(node.left, node.right);
    else if (node.type === 'AssignmentExpression')
      add(node.right, LOGICAL_ASSIGNMENTS.has(node.operator) ? node.left : undefined);
    else if (isFunctionNode(node)) {
      const returned = scope.returns.get(node) ?? [];
      for (let index = returned.length - 1; index >= 0; index--) pending.push(returned[index]!);
    } else if (MEMBERS.has(node.type)) add(node.object);
    else {
      const called = CALLS.has(node.type);
      let root = called && isNode(node.callee) ? unwrapValue(node.callee) : node;
      const direct = root === node.callee;
      let member: string | undefined;
      while (root !== undefined && MEMBERS.has(root.type) && isNode(root.object)) {
        member =
          root.computed === true ? stringValue(root.property) : identifierName(root.property);
        root = unwrapValue(root.object);
      }
      if (root === undefined) continue;
      if (called && CALLS.has(root.type)) {
        add(root);
        continue;
      }
      const bound = scope.bindings.get(root);
      const imported = bound?.imported;
      if (imported !== undefined) {
        const specifier = imported.specifier;
        let pkg = packages.get(specifier);
        if (pkg === undefined) {
          pkg = packageOf(specifier);
          packages.set(specifier, pkg);
        }
        const exportName = imported.imported ?? member;
        const builders = APPLICATION_BUILDERS.get(pkg);
        // Without a member name, a namespace of a builder package may still be the builder's.
        if (builders === undefined || (exportName !== undefined && !builders.includes(exportName)))
          return { name: imported.local, specifier, node, called };
      }
      if (bound !== undefined && (!called || direct)) pending.push(bound);
    }
  }
  return undefined;
}

interface ExportedValue {
  readonly node: AstNode;
  readonly binding?: ConfigBinding;
  readonly isDefault: boolean;
}

/** The named entry takes precedence over a default export. */
function exportedValue(body: readonly AstNode[], scope: ConfigBindings): ExportedValue | undefined {
  let fallback: ExportedValue | undefined;
  for (const statement of body) {
    if (statement.exportKind === 'type') continue;
    if (statement.type === 'ExportDefaultDeclaration' && isNode(statement.declaration))
      fallback = { node: statement.declaration, isDefault: true };
    if (statement.type !== 'ExportNamedDeclaration' || statement.source != null) continue;
    const declaration = statement.declaration;
    if (isNode(declaration)) {
      if (
        declaration.type === 'FunctionDeclaration' &&
        identifierName(declaration.id) === 'createApp'
      ) {
        const binding = scope.top.get('createApp');
        return {
          node: declaration,
          ...(binding === undefined ? {} : { binding }),
          isDefault: false,
        };
      }
      if (declaration.type === 'VariableDeclaration') {
        for (const entry of nodeList(declaration.declarations)) {
          const names = new Set<string>();
          collectPatternNames(entry.id, names);
          if (!names.has('createApp')) continue;
          const binding = scope.top.get('createApp');
          if (binding !== undefined)
            return { node: binding.values[0] ?? entry, binding, isDefault: false };
        }
      }
    }
    for (const entry of nodeList(statement.specifiers)) {
      if (entry.exportKind === 'type' || !isNode(entry.local)) continue;
      if ((identifierName(entry.exported) ?? stringValue(entry.exported)) !== 'createApp') continue;
      const binding = scope.bindings.get(entry.local);
      return {
        node: binding?.values[0] ?? entry.local,
        ...(binding === undefined || binding.imported !== undefined ? {} : { binding }),
        isDefault: false,
      };
    }
  }
  return fallback;
}

/**
 * Finds the imported value a configuration exports or returns as its application.
 * Each reachable binding's initializers and assignments are read once.
 * Direct re-exports are handled by the caller.
 */
export function findDelegatedCreateApp(
  program: AstNode,
  indexed?: ConfigBindings,
): DelegatedCreateApp | undefined {
  const body = nodeList(program.body);
  if (
    !body.some(
      (entry) =>
        entry.type === 'ExportNamedDeclaration' || entry.type === 'ExportDefaultDeclaration',
    )
  )
    return undefined;
  const scope = indexed ?? indexConfigBindings(program);
  const exported = exportedValue(body, scope);
  if (exported === undefined) return undefined;
  const origin = originOf(exported.binding ?? exported.node, scope);
  if (origin === undefined) return undefined;
  const { name, specifier, node, called } = origin;
  const whole = !called && !isFunctionNode(unwrapValue(exported.node) ?? exported.node);
  const source = `${name}${called ? '()' : ''} from ${specifier}`;
  return {
    reason: exported.isDefault
      ? `a default export of ${source} but no export named createApp (plugin commands load only that name)`
      : `a createApp that ${whole ? 'is' : 'returns'} ${source}`,
    line: lineOf(whole ? exported.node : node),
    whole,
  };
}

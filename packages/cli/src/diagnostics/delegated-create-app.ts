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
  localFunction,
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
export const APPLICATION_BUILDERS: ReadonlyMap<string, readonly string[]> = new Map([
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
        if (
          exportName === undefined ||
          APPLICATION_BUILDERS.get(pkg)?.includes(exportName) !== true
        )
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

/** The receiver of the kernel's fluent registration form, when written directly. */
function registrationReceiver(call: AstNode): AstNode | undefined {
  if (call.type !== 'CallExpression' || !isNode(call.callee)) return undefined;
  const member = unwrapValue(call.callee);
  if (member?.type !== 'MemberExpression' || !isNode(member.object)) return undefined;
  return memberName(member) === 'register' ? unwrapValue(member.object) : undefined;
}

/** The value passed to the global promise constructor's resolution method. */
export function promiseResolution(call: AstNode, scope: ConfigBindings): AstNode | undefined {
  const callee = isNode(call.callee) ? unwrapValue(call.callee) : undefined;
  if (
    callee?.type !== 'MemberExpression' ||
    memberName(callee) !== 'resolve' ||
    !isNode(callee.object) ||
    identifierName(callee.object) !== 'Promise' ||
    scope.bindings.has(callee.object)
  )
    return undefined;
  const args = nodeList(call.arguments);
  return args.length === 1 && args[0]?.type !== 'SpreadElement' ? args[0] : undefined;
}

function memberName(member: AstNode): string | undefined {
  return member.computed === true ? stringValue(member.property) : identifierName(member.property);
}

export type ApplicationOrigin =
  | { readonly kind: 'local'; readonly entry?: AstNode | ConfigBinding }
  | { readonly kind: 'elsewhere' | 'unknown' };

/**
 * Proves the exported entry's results for dotenv selection. The separate
 * delegation search still supplies the existing wiring diagnostics.
 */
export function applicationOrigin(
  program: AstNode,
  builders: ReadonlySet<AstNode>,
  scope: ConfigBindings = indexConfigBindings(program),
): ApplicationOrigin {
  const body = nodeList(program.body);
  const entry = exportedValue(body, scope);
  let reachedBuilder = false;
  const seenReturns = new Set<AstNode>();
  if (entry === undefined)
    return body.some((node) => node.type === 'TSExportAssignment')
      ? { kind: 'unknown' }
      : { kind: 'local' };

  const pending: { readonly value: Value; readonly entry: boolean }[] = [];
  const seen = [new Set<Value>(), new Set<Value>()] as const;
  const inputs = new Map<ConfigBinding, AstNode[]>();
  const minArguments = new Map<AstNode, number>();
  const usedParameters = new Set<ConfigBinding>();
  let unknown = false;
  const add = (value: unknown, entry = false): void => {
    if (isNode(value)) pending.push({ value, entry });
    else unknown = true;
  };
  const returns = (fn: AstNode): void => {
    if (seenReturns.has(fn)) return;
    seenReturns.add(fn);
    const values = scope.returns.get(fn) ?? [];
    if (fn.generator === true) unknown = true;
    else for (const value of values) add(value);
  };

  pending.push({ value: entry.binding ?? entry.node, entry: true });
  while (pending.length > 0) {
    const item = pending.pop()!;
    const { value } = item;
    const visited = seen[item.entry ? 1 : 0];
    if (visited.has(value)) continue;
    visited.add(value);
    if (!isNode(value)) {
      if (value.imported !== undefined) return { kind: 'elsewhere' };
      if (value.indirect === true || value.loopLists !== undefined) unknown = true;
      if (value.parameter !== undefined) {
        usedParameters.add(value);
        for (const argument of inputs.get(value) ?? []) add(argument);
      } else if (value.values.length === 0) unknown = true;
      for (const assigned of value.values) add(assigned, item.entry);
      continue;
    }
    if (VALUE_WRAPPERS.has(value.type)) add(value.expression, item.entry);
    else if (
      value.type === 'NullLiteral' ||
      value.type === 'ReturnStatement' ||
      (identifierName(value) === 'undefined' && !scope.bindings.has(value))
    )
      continue;
    else if (value.type === 'AwaitExpression') add(value.argument, item.entry);
    else if (value.type === 'ConditionalExpression') {
      add(value.consequent, item.entry);
      add(value.alternate, item.entry);
    } else if (value.type === 'LogicalExpression') {
      add(value.left, item.entry);
      add(value.right, item.entry);
    } else if (value.type === 'AssignmentExpression') {
      add(value.right, item.entry);
      if (LOGICAL_ASSIGNMENTS.has(value.operator)) add(value.left, item.entry);
      else if (value.operator !== '=') unknown = true;
    } else if (item.entry && isFunctionNode(value)) {
      minArguments.set(value, 0);
      returns(value);
    } else if (builders.has(value)) reachedBuilder = true;
    else if (value.type === 'CallExpression') {
      const receiver = registrationReceiver(value) ?? promiseResolution(value, scope);
      if (receiver !== undefined) {
        add(receiver, item.entry);
        continue;
      }
      const callee = isNode(value.callee) ? unwrapValue(value.callee) : undefined;
      const binding = callee === undefined ? undefined : scope.bindings.get(callee);
      if (binding?.imported !== undefined) return { kind: 'elsewhere' };
      const fn = callee !== undefined && isFunctionNode(callee) ? callee : localFunction(binding);
      if (fn === undefined || binding?.indirect === true) {
        unknown = true;
        continue;
      }
      const args = nodeList(value.arguments);
      const params: readonly unknown[] = Array.isArray(fn.params) ? fn.params : [];
      const spread = args.findIndex((arg) => arg.type === 'SpreadElement');
      const count = spread === -1 ? args.length : spread;
      minArguments.set(fn, Math.min(count, minArguments.get(fn) ?? count));
      for (let i = 0; i < Math.min(count, params.length); i++) {
        const param: unknown = params[i];
        const target = isNode(param) ? scope.bindings.get(param) : undefined;
        if (target?.parameter === undefined) continue;
        if (usedParameters.has(target)) add(args[i]);
        else {
          const values = inputs.get(target);
          if (values === undefined) inputs.set(target, [args[i]!]);
          else values.push(args[i]!);
        }
      }
      returns(fn);
    } else {
      const binding = value.type === 'Identifier' ? scope.bindings.get(value) : undefined;
      if (binding === undefined) unknown = true;
      else pending.push({ value: binding, entry: item.entry });
    }
  }
  for (const binding of usedParameters) {
    const { owner, index } = binding.parameter!;
    if (index >= (minArguments.get(owner) ?? 0)) unknown = true;
  }
  return reachedBuilder && !unknown
    ? { kind: 'local', entry: entry.binding ?? entry.node }
    : { kind: 'unknown' };
}

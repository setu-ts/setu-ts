/** Lexical bindings and value assignments used by the configuration readers. */
import {
  identifierName,
  isFunctionNode,
  isNode,
  nodeList,
  unwrapValue,
  type AstNode,
} from './ast.ts';
import { collectPatternNames, type ValueImport, valueImports } from './import-bindings.ts';

export interface ConfigBinding {
  readonly values: AstNode[];
  readonly uses: AstNode[];
  imported?: ValueImport;
  fn?: AstNode;
  classDeclaration?: AstNode;
  argumentsOwner?: AstNode;
  constant?: AstNode;
  loopLists?: AstNode[];
  parameter?: { readonly owner: AstNode; readonly index: number };
  indirect?: true;
  namespaceBlocks?: number;
}

export interface ConfigPosition {
  readonly parent: AstNode;
  readonly key: string;
  readonly index: number;
}

export interface ConfigBindings {
  readonly top: ReadonlyMap<string, ConfigBinding>;
  readonly bindings: ReadonlyMap<AstNode, ConfigBinding>;
  readonly positions: ReadonlyMap<AstNode, ConfigPosition>;
  readonly returns: ReadonlyMap<AstNode, readonly AstNode[]>;
  readonly returnOwners: ReadonlyMap<AstNode, AstNode>;
  readonly functionBindings: ReadonlyMap<AstNode, ConfigBinding>;
}

type ConfigIndex = Pick<
  ConfigBindings,
  'positions' | 'returns' | 'returnOwners' | 'functionBindings'
>;

type Names = Map<string, ConfigBinding>;

const BLOCK_SCOPES: ReadonlySet<string> = new Set([
  'BlockStatement',
  'CatchClause',
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
  'SwitchStatement',
  'ClassDeclaration',
  'ClassExpression',
  'StaticBlock',
  'TSModuleBlock',
]);

export const LOGICAL_ASSIGNMENTS: ReadonlySet<unknown> = new Set(['??=', '||=', '&&=']);

const METHODS: ReadonlySet<string> = new Set(['ObjectMethod', 'ClassMethod', 'ClassPrivateMethod']);

export const AST_METADATA: ReadonlySet<string> = new Set([
  'start',
  'end',
  'loc',
  'range',
  'extra',
  'comments',
  'tokens',
  'errors',
  'leadingComments',
  'innerComments',
  'trailingComments',
]);

interface Scope {
  readonly names: Names;
  readonly owner: AstNode | undefined;
  readonly functionNames: Names;
}

type Event =
  | { readonly kind: 'enter' | 'leave'; readonly names: Names }
  | { readonly kind: 'identifier'; readonly name: string; readonly node: AstNode }
  | {
      readonly kind: 'assignment';
      readonly target: AstNode;
      readonly value?: AstNode;
      readonly operator: unknown;
    };

type Frame =
  | { readonly node: AstNode; readonly scope: Scope; readonly position?: ConfigPosition }
  | { readonly leave: Names };

function bindingIn(names: Names, name: string): ConfigBinding {
  let binding = names.get(name);
  if (binding === undefined) {
    binding = { values: [], uses: [] };
    names.set(name, binding);
  }
  return binding;
}

function declarePattern(names: Names, pattern: unknown, value: unknown): void {
  const bound = new Set<string>();
  collectPatternNames(pattern, bound);
  for (const name of bound) {
    const binding = bindingIn(names, name);
    if (isNode(value)) binding.values.push(value);
    if (identifierName(pattern) === undefined) binding.indirect = true;
  }
}

function childScope(node: AstNode, outer: Scope): Scope {
  const fn = isFunctionNode(node) || METHODS.has(node.type);
  if (!fn && !BLOCK_SCOPES.has(node.type)) return outer;
  const names: Names = new Map();
  const ownsVars = fn || node.type === 'StaticBlock' || node.type === 'TSModuleBlock';
  return {
    names,
    owner: fn ? node : outer.owner,
    functionNames: ownsVars ? names : outer.functionNames,
  };
}

/** Records declarations before resolving references, so hoisted and shadowing names are visible. */
function indexNodes(
  program: AstNode,
  top: Names,
  keepPositions: boolean,
): ConfigIndex & { readonly events: readonly Event[] } {
  const positions = new Map<AstNode, ConfigPosition>();
  const returns = new Map<AstNode, AstNode[]>();
  const returnOwners = new Map<AstNode, AstNode>();
  const functionBindings = new Map<AstNode, ConfigBinding>();
  const events: Event[] = [{ kind: 'enter', names: top }];
  const pending: Frame[] = [
    { node: program, scope: { names: top, functionNames: top, owner: undefined } },
  ];
  while (pending.length > 0) {
    const frame = pending.pop();
    if (frame === undefined) break;
    if ('leave' in frame) {
      events.push({ kind: 'leave', names: frame.leave });
      continue;
    }
    const { node, position } = frame;
    if (keepPositions && position !== undefined) positions.set(node, position);
    const name = identifierName(node.id);
    if (node.type === 'FunctionExpression' && name !== undefined) {
      const self: Names = new Map();
      const binding = bindingIn(self, name);
      binding.values.push(node);
      binding.fn = node;
      functionBindings.set(node, binding);
      events.push({ kind: 'enter', names: self });
      pending.push({ leave: self });
    }
    const scope = childScope(node, frame.scope);
    if (scope !== frame.scope) events.push({ kind: 'enter', names: scope.names });
    if (node.type === 'FunctionDeclaration' && name !== undefined) {
      const binding = bindingIn(frame.scope.names, name);
      binding.values.push(node);
      binding.fn = node;
      functionBindings.set(node, binding);
    } else if (node.type === 'ClassDeclaration' && name !== undefined) {
      bindingIn(frame.scope.names, name).classDeclaration = node;
    } else if (node.type === 'ClassExpression' && name !== undefined) {
      bindingIn(scope.names, name);
    } else if (node.type === 'VariableDeclarator') {
      const names = position?.parent.kind === 'var' ? scope.functionNames : scope.names;
      declarePattern(names, node.id, node.init);
      const local = identifierName(node.id);
      if (local !== undefined && position?.parent.kind === 'const' && isNode(node.init)) {
        const binding = bindingIn(names, local);
        binding.constant = node.init;
        const fn = unwrapValue(node.init);
        if (fn !== undefined && isFunctionNode(fn)) binding.fn = fn;
        if (fn?.type === 'ClassExpression') binding.classDeclaration = fn;
      }
    } else if (node.type === 'CatchClause') {
      declarePattern(scope.names, node.param, undefined);
    } else if (
      name !== undefined &&
      [
        'TSImportEqualsDeclaration',
        'TSEnumDeclaration',
        'TSModuleDeclaration',
        'TSDeclareFunction',
      ].includes(node.type)
    ) {
      const binding = bindingIn(scope.names, name);
      if (node.type === 'TSModuleDeclaration')
        binding.namespaceBlocks = (binding.namespaceBlocks ?? 0) + 1;
    }
    if (scope.owner === node) {
      if (node.type !== 'ArrowFunctionExpression')
        bindingIn(scope.names, 'arguments').argumentsOwner = node;
      nodeList(node.params).forEach((param, index) => {
        declarePattern(scope.names, param, undefined);
        const name = identifierName(param);
        if (name !== undefined) bindingIn(scope.names, name).parameter = { owner: node, index };
      });
      returns.set(
        node,
        isNode(node.body) && node.body.type !== 'BlockStatement' ? [node.body] : [],
      );
    }
    if (node.type === 'ForOfStatement' && isNode(node.left) && isNode(node.right)) {
      const item = nodeList(node.left.declarations)[0];
      const local = identifierName(item?.id);
      if (local !== undefined) {
        const binding = bindingIn(
          node.left.kind === 'var' ? scope.functionNames : scope.names,
          local,
        );
        (binding.loopLists ??= []).push(node.right);
      }
    }
    if (node.type === 'ReturnStatement' && scope.owner !== undefined) {
      returns.get(scope.owner)?.push(isNode(node.argument) ? node.argument : node);
      if (keepPositions) returnOwners.set(node, scope.owner);
    }
    const reference = identifierName(node);
    if (reference !== undefined) events.push({ kind: 'identifier', name: reference, node });
    if (node.type === 'AssignmentExpression' && isNode(node.left) && isNode(node.right))
      events.push({
        kind: 'assignment',
        target: node.left,
        value: node.right,
        operator: node.operator,
      });
    // Mutations without an ordinary value assignment leave the binding's
    // value uncertain. The imported-delegation search ignores this marker.
    if (node.type === 'UpdateExpression' && isNode(node.argument))
      events.push({ kind: 'assignment', target: node.argument, operator: node.operator });
    if (
      (node.type === 'ForInStatement' || node.type === 'ForOfStatement') &&
      isNode(node.left) &&
      node.left.type !== 'VariableDeclaration'
    )
      events.push({ kind: 'assignment', target: node.left, operator: node.type });
    const children: Frame[] = [];
    const enclosingChildren: Frame[] = [];
    for (const [key, value] of Object.entries(node)) {
      if (AST_METADATA.has(key)) continue;
      // A method's key and decorators are evaluated in the enclosing scope.
      const outside = METHODS.has(node.type) && (key === 'key' || key === 'decorators');
      const enclosing = outside ? frame.scope : scope;
      const target = outside ? enclosingChildren : children;
      if (Array.isArray(value)) {
        value.forEach((child, index) => {
          if (isNode(child))
            target.push({
              node: child,
              scope: enclosing,
              position: { parent: node, key, index },
            });
        });
      } else if (isNode(value)) {
        target.push({ node: value, scope: enclosing, position: { parent: node, key, index: 0 } });
      }
    }
    for (let index = enclosingChildren.length - 1; index >= 0; index--)
      pending.push(enclosingChildren[index]!);
    if (scope !== frame.scope) pending.push({ leave: scope.names });
    for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]!);
  }
  return { events, positions, returns, returnOwners, functionBindings };
}

/** Resolves each identifier and assignment with one lookup in the active lexical bindings. */
export function indexConfigBindings(
  program: AstNode,
  imports: readonly ValueImport[] = valueImports(program),
  keepPositions = false,
): ConfigBindings {
  const top: Names = new Map();
  for (const entry of imports) bindingIn(top, entry.local).imported = entry;
  const { events, ...index } = indexNodes(program, top, keepPositions);
  const active = new Map<string, ConfigBinding[]>();
  const bindings = new Map<AstNode, ConfigBinding>();
  for (const event of events) {
    if (event.kind === 'enter') {
      for (const [name, binding] of event.names) {
        const stack = active.get(name);
        if (stack === undefined) active.set(name, [binding]);
        else stack.push(binding);
      }
    } else if (event.kind === 'leave') {
      for (const name of event.names.keys()) active.get(name)?.pop();
    } else if (event.kind === 'assignment') {
      const names = new Set<string>();
      collectPatternNames(event.target, names);
      for (const name of names) {
        const binding = active.get(name)?.at(-1);
        if (binding === undefined) continue;
        if (event.value !== undefined) binding.values.push(event.value);
        if (
          identifierName(event.target) === undefined ||
          (event.operator !== '=' && !LOGICAL_ASSIGNMENTS.has(event.operator))
        )
          binding.indirect = true;
      }
    } else if (event.kind === 'identifier') {
      const binding = active.get(event.name)?.at(-1);
      if (binding === undefined) continue;
      bindings.set(event.node, binding);
      binding.uses.push(event.node);
    }
  }
  return { top, bindings, ...index };
}

/** The only value of an ordinary local function binding. */
export function localFunction(binding: ConfigBinding | undefined): AstNode | undefined {
  return binding?.values.length === 1 ? binding.fn : undefined;
}

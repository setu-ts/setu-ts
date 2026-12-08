/** Parser-backed, non-executing analysis of setu.config.ts. @module */
import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import type { ParserOptions, ParseResult } from '@babel/parser';
import { isRecognizedSpecifier, UNDECIDABLE_IDENTIFIERS } from '../devtool/sources.ts';
import {
  identifierName,
  isNode,
  lineOf,
  nodeList,
  stringLiteral,
  stringValue,
  type AstNode,
} from './ast.ts';
import { STARTER_ARMS } from '../utils/starter-arms.ts';

/** The Babel surface this module uses; tests may inject it at the loader seam. */
export interface ConfigParser {
  parse(input: string, options?: ParserOptions): ParseResult;
}

/** Loads the parser without resolving it from the checked project. */
export type ConfigParserLoader = () => Promise<ConfigParser>;

/** The first source construct whose wiring cannot be decided. */
export interface ConfigUndecidable {
  readonly reason: string;
  readonly line: number;
}

/** A createApp export whose wiring lives in another module. */
export interface ReexportedCreateApp {
  readonly specifier: string;
  readonly line: number;
}

/** The statically visible name of a plugin instance. */
export type PluginNameFact =
  | { readonly kind: 'absent' }
  | { readonly kind: 'literal'; readonly value: string }
  | { readonly kind: 'opaque' };

/** One imported provider factory call and the flow facts check needs. */
export interface FactoryCallFact {
  readonly pkg: string;
  readonly factory: string;
  readonly line: number;
  readonly registered: boolean;
  readonly discarded: boolean;
  readonly name: PluginNameFact;
}

/** Whether a starter arm is present and enabled. */
export type StarterArmState = 'absent' | 'unset' | 'set' | 'unknown';

/** One starter option arm and its statically visible instance name. */
export interface StarterArmFact {
  readonly state: StarterArmState;
  readonly name: PluginNameFact;
}

/** One starter factory call and the options object visible to the parser. */
export interface StarterCallFact {
  readonly symbol: string;
  readonly pkg: string;
  readonly line: number;
  readonly optionsKnown: boolean;
  readonly arms: ReadonlyMap<string, StarterArmFact>;
}

/** Parser facts shared by every wiring decision in one project diagnosis. */
export interface ConfigAst {
  readonly references: ReadonlySet<string>;
  readonly calls: ReadonlySet<string>;
  readonly imports: ReadonlySet<string>;
  readonly factoryCalls: readonly FactoryCallFact[];
  readonly starterCalls: readonly StarterCallFact[];
  readonly starterOwnedPackages: ReadonlySet<string>;
  readonly workers: boolean;
  /**
   * Whether a `CloudflarePlugin` factory call's first argument is an object
   * literal with a `messaging` property — the Workers messaging arm. Spread
   * elements are skipped, so the scaffold's conditional `waitUntil` spread does
   * not hide it.
   */
  readonly cloudflareMessaging: boolean;
  readonly undecidable?: ConfigUndecidable;
  readonly reexportedCreateApp?: ReexportedCreateApp;
}

/** Mutable byte accounting shared by every parser call in one diagnosis. */
export interface ConfigParseBudget {
  usedBytes: number;
  readonly limitBytes: number;
}

/** The parser plugins approved for config and CLI-owned TypeScript files. */
export const CONFIG_PARSER_PLUGINS: NonNullable<ParserOptions['plugins']> = [
  'typescript',
  'decorators',
  'sourcePhaseImports',
  'deferredImportEvaluation',
];

/** The exact parser options approved for config and CLI-owned TypeScript files. */
export const CONFIG_PARSER_OPTIONS: ParserOptions = {
  sourceType: 'module',
  errorRecovery: false,
  plugins: CONFIG_PARSER_PLUGINS,
};

/** Total bytes one diagnosis may parse across the config and managed files. */
export const CONFIG_PARSE_BUDGET_BYTES: number = 16 * 1024 * 1024;

/**
 * Creates one project's parser budget: one per diagnosis, so `setu check`
 * gives each workspace member its own, and `setu sync` (which diagnoses before
 * and after it writes) a fresh one for each pass.
 */
export function createConfigParseBudget(): ConfigParseBudget {
  return { usedBytes: 0, limitBytes: CONFIG_PARSE_BUDGET_BYTES };
}

/**
 * Reserves one source input against the diagnosis-wide parser budget.
 *
 * @param budget - The shared per-run budget
 * @param source - The source about to be parsed
 * @returns True when the full input fits; false when it is past the bound
 */
export function reserveConfigParseBytes(budget: ConfigParseBudget, source: string): boolean {
  const bytes = new TextEncoder().encode(source).length;
  if (bytes > budget.limitBytes - budget.usedBytes) return false;
  budget.usedBytes += bytes;
  return true;
}

/**
 * Loads Babel lazily from the CLI's own dependency tree.
 *
 * @param loader - Internal test seam; the default is the literal package import
 * @returns The parser API used by config analysis
 */
export async function loadConfigParser(loader?: ConfigParserLoader): Promise<ConfigParser> {
  try {
    return loader === undefined ? await import('@babel/parser') : await loader();
  } catch (error) {
    throw new OptionalDependencyUnavailableError('@babel/parser', {
      requiredBy: '@setu-ts/cli',
      cause: error,
    });
  }
}

interface WalkContext {
  readonly parent: AstNode | undefined;
  readonly key: string | undefined;
  readonly insideImport: boolean;
  readonly binding: boolean;
  readonly functionRoot: AstNode | undefined;
}

interface LocatedStop extends ConfigUndecidable {
  readonly start: number;
}

interface ImportedFactory {
  readonly pkg: string;
  readonly factory: string;
}

interface ObjectFact {
  readonly complete: boolean;
  readonly properties: ReadonlyMap<string, AstNode>;
}

interface PendingFactoryCall {
  readonly pkg: string;
  readonly factory: string;
  readonly line: number;
  readonly argument: AstNode | undefined;
  readonly binding: string | undefined;
  registered: boolean;
  discarded: boolean;
}

interface PendingStarterCall {
  readonly symbol: string;
  readonly pkg: string;
  readonly line: number;
  readonly argument: AstNode | undefined;
}

interface FunctionReturns {
  count: number;
  object: AstNode | undefined;
}

interface WalkState {
  currentLine: number;
  readonly references: Set<string>;
  readonly calls: Set<string>;
  readonly imports: Set<string>;
  readonly factoryImports: Map<string, ImportedFactory>;
  readonly namespaceImports: Map<string, string>;
  readonly constBindings: Set<string>;
  readonly registerIdentifiers: Set<string>;
  readonly registeredArrays: Set<number>;
  readonly objects: Map<number, ObjectFact>;
  readonly functionReturns: Map<number, FunctionReturns>;
  readonly pendingFactoryCalls: PendingFactoryCall[];
  readonly pendingStarterCalls: PendingStarterCall[];
  readonly starterOwnedPackages: Set<string>;
  workers: boolean;
  stop: LocatedStop | undefined;
}

const ROOT_CONTEXT: WalkContext = {
  parent: undefined,
  key: undefined,
  insideImport: false,
  binding: false,
  functionRoot: undefined,
};

function frameworkPackage(specifier: string | undefined): string | undefined {
  if (!specifier?.startsWith('@setu-ts/')) return undefined;
  const rest = specifier.slice('@setu-ts/'.length);
  const slash = rest.indexOf('/');
  return slash < 0 ? rest : rest.slice(0, slash);
}

function isUnsetValue(node: AstNode): boolean {
  if (node.type === 'Identifier') return node.name === 'undefined';
  if (node.type === 'NullLiteral') return true;
  return node.type === 'BooleanLiteral' && node.value === false;
}

function isRegisterCall(node: AstNode): boolean {
  if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return false;
  const callee = node.callee;
  return (
    isNode(callee) &&
    (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') &&
    callee.computed !== true &&
    identifierName(callee.property) === 'register'
  );
}

function isRegisterArgument(context: WalkContext): boolean {
  return (
    context.parent !== undefined && isRegisterCall(context.parent) && context.key === 'arguments'
  );
}

function constBindingFor(context: WalkContext, state: WalkState): string | undefined {
  if (context.parent?.type !== 'VariableDeclarator' || context.key !== 'init') return undefined;
  const name = identifierName(context.parent.id);
  return name !== undefined && state.constBindings.has(name) ? name : undefined;
}

function objectFact(node: AstNode): ObjectFact {
  const properties = new Map<string, AstNode>();
  let complete = true;
  for (const entry of nodeList(node.properties)) {
    if (entry.type === 'SpreadElement' || entry.computed === true) {
      complete = false;
      continue;
    }
    const key = identifierName(entry.key) ?? stringValue(entry.key);
    if (key === undefined) {
      complete = false;
      continue;
    }
    properties.set(
      key,
      entry.type === 'ObjectProperty' && isNode(entry.value) ? entry.value : entry,
    );
  }
  return { complete, properties };
}

function importedFactory(callee: unknown, state: WalkState): ImportedFactory | undefined {
  const direct = identifierName(callee);
  if (direct !== undefined) return state.factoryImports.get(direct);
  if (
    !isNode(callee) ||
    (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression') ||
    callee.computed === true
  )
    return undefined;
  const namespace = identifierName(callee.object);
  const factory = identifierName(callee.property);
  const pkg = namespace === undefined ? undefined : state.namespaceImports.get(namespace);
  return pkg === undefined || factory === undefined ? undefined : { pkg, factory };
}

function isFunctionNode(node: AstNode): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function startOf(node: AstNode): number {
  return typeof node.start === 'number' ? node.start : 0;
}

function recordStop(state: WalkState, reason: string, node: AstNode): void {
  const start = startOf(node);
  if (state.stop !== undefined && state.stop.start <= start) return;
  state.stop = { reason, line: lineOf(node), start };
}

function isLiteralPropertyKey(context: WalkContext): boolean {
  const parent = context.parent;
  if (parent === undefined) return false;
  if (
    (parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression') &&
    context.key === 'property'
  )
    return true;
  if (context.key !== 'key') return false;
  return [
    'ObjectProperty',
    'ObjectMethod',
    'ClassProperty',
    'ClassPrivateProperty',
    'ClassMethod',
    'ClassPrivateMethod',
    'ClassAccessorProperty',
    'TSDeclareMethod',
    'TSPropertySignature',
    'TSMethodSignature',
  ].includes(parent.type);
}

function isNoncomputedPropertyKey(context: WalkContext): boolean {
  const parent = context.parent;
  if (parent?.type === 'MemberExpression' || parent?.type === 'OptionalMemberExpression')
    return false;
  return isLiteralPropertyKey(context) && parent?.computed !== true;
}

function isReferenceIdentifier(context: WalkContext): boolean {
  if (context.insideImport) return false;
  if (context.binding) {
    return (
      context.parent?.type === 'ObjectProperty' &&
      context.key === 'key' &&
      context.parent.computed === true
    );
  }
  if (isNoncomputedPropertyKey(context)) return false;
  if (context.parent?.type === 'ExportSpecifier' && context.key === 'exported') return false;
  if (context.parent?.type === 'MetaProperty') return false;
  if (
    (context.parent?.type === 'LabeledStatement' ||
      context.parent?.type === 'BreakStatement' ||
      context.parent?.type === 'ContinueStatement') &&
    context.key === 'label'
  )
    return false;
  return true;
}

function isBindingPosition(parent: AstNode, key: string): boolean {
  if (parent.type === 'VariableDeclarator') return key === 'id';
  if (
    parent.type === 'FunctionDeclaration' ||
    parent.type === 'FunctionExpression' ||
    parent.type === 'ArrowFunctionExpression'
  )
    return key === 'id' || key === 'params';
  if (parent.type === 'ClassDeclaration' || parent.type === 'ClassExpression') return key === 'id';
  if (parent.type === 'CatchClause') return key === 'param';
  return parent.type === 'TSDeclareFunction' && key === 'id';
}

function childContext(parent: AstNode, key: string, context: WalkContext): WalkContext {
  const binding = context.binding
    ? !(
        (parent.type === 'ObjectProperty' && key === 'key' && parent.computed === true) ||
        (parent.type === 'AssignmentPattern' && key === 'right')
      )
    : isBindingPosition(parent, key);
  return {
    parent,
    key,
    insideImport: context.insideImport || parent.type === 'ImportDeclaration',
    binding,
    functionRoot: isFunctionNode(parent) ? parent : context.functionRoot,
  };
}

function inspectModuleSpecifier(node: AstNode, state: WalkState): void {
  const source = stringLiteral(node.source);
  if (source !== undefined && !isRecognizedSpecifier(source.value))
    recordStop(state, `import ${source.value}`, source);
}

function inspectNode(node: AstNode, context: WalkContext, state: WalkState): void {
  const name = identifierName(node);
  if (name !== undefined && UNDECIDABLE_IDENTIFIERS.has(name)) recordStop(state, name, node);

  if (node.type === 'StringLiteral' && isLiteralPropertyKey(context)) {
    const key = stringValue(node);
    if (key !== undefined && UNDECIDABLE_IDENTIFIERS.has(key)) recordStop(state, key, node);
  }

  if (
    (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') &&
    node.computed === true
  ) {
    const property = node.property;
    if (!isNode(property) || !['StringLiteral', 'NumericLiteral'].includes(property.type))
      recordStop(state, 'computed member access', node);
  }

  if (node.type === 'ObjectExpression') state.objects.set(startOf(node), objectFact(node));
  if (node.type === 'ExportNamedDeclaration' && isNode(node.declaration)) {
    const declaration = node.declaration;
    if (declaration.type === 'VariableDeclaration')
      for (const entry of nodeList(declaration.declarations)) {
        const exported = identifierName(entry.id);
        if (exported !== undefined) state.references.add(exported);
      }
  }
  if (node.type === 'VariableDeclaration' && node.kind === 'const') {
    for (const entry of nodeList(node.declarations)) {
      const binding = identifierName(entry.id);
      if (binding !== undefined) state.constBindings.add(binding);
    }
  }
  if (node.type === 'ArrayExpression' && isRegisterArgument(context))
    state.registeredArrays.add(startOf(node));
  if (node.type === 'ReturnStatement' && context.functionRoot !== undefined) {
    const root = startOf(context.functionRoot);
    const returns = state.functionReturns.get(root) ?? { count: 0, object: undefined };
    returns.count++;
    if (isNode(node.argument) && node.argument.type === 'ObjectExpression')
      returns.object = node.argument;
    state.functionReturns.set(root, returns);
  }

  if (
    node.type === 'ImportDeclaration' ||
    node.type === 'ExportAllDeclaration' ||
    (node.type === 'ExportNamedDeclaration' && isNode(node.source))
  )
    inspectModuleSpecifier(node, state);

  if (node.type === 'ImportDeclaration') {
    const pkg = frameworkPackage(stringValue(node.source));
    const importedStarter = STARTER_ARMS.find((starter) => starter.pkg === pkg);
    if (importedStarter !== undefined)
      for (const owned of importedStarter.arms.keys()) state.starterOwnedPackages.add(owned);
    for (const entry of nodeList(node.specifiers)) {
      const imported = identifierName(entry.imported);
      const local = identifierName(entry.local);
      if (imported !== undefined) state.imports.add(imported);
      if (local !== undefined) state.imports.add(local);
      if (pkg === undefined || local === undefined || entry.importKind === 'type') continue;
      if (entry.type === 'ImportSpecifier' && imported !== undefined)
        state.factoryImports.set(local, { pkg, factory: imported });
      else if (entry.type === 'ImportNamespaceSpecifier') state.namespaceImports.set(local, pkg);
    }
  }

  if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
    const callee = node.callee;
    const called = identifierName(callee);
    if (isNode(callee) && callee.type === 'Import') recordStop(state, 'dynamic import(', node);
    else if (!context.insideImport) {
      if (called !== undefined) state.calls.add(called);
      else if (
        isNode(callee) &&
        (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') &&
        callee.computed !== true
      ) {
        const memberCalled = identifierName(callee.property);
        if (memberCalled !== undefined) state.calls.add(memberCalled);
      }

      const factory = importedFactory(callee, state);
      if (factory !== undefined) {
        const argument = nodeList(node.arguments)[0];
        const binding = constBindingFor(context, state);
        const inRegisteredArray =
          context.parent?.type === 'ArrayExpression' &&
          state.registeredArrays.has(startOf(context.parent));
        state.pendingFactoryCalls.push({
          ...factory,
          line: lineOf(node),
          argument,
          binding,
          registered: isRegisterArgument(context) || inRegisteredArray,
          discarded: context.parent?.type === 'ExpressionStatement' && context.key === 'expression',
        });
        const starter = STARTER_ARMS.find(
          ({ pkg, symbol }) => pkg === factory.pkg && symbol === factory.factory,
        );
        if (starter !== undefined)
          state.pendingStarterCalls.push({
            symbol: starter.symbol,
            pkg: starter.pkg,
            line: lineOf(node),
            argument,
          });
      }
    }
  }
  if (node.type === 'ImportExpression') recordStop(state, 'dynamic import(', node);
  if (node.type === 'WithStatement') recordStop(state, 'with', node);

  if (name !== undefined) {
    if (isRegisterArgument(context)) state.registerIdentifiers.add(name);
    if (
      node.type === 'Identifier' &&
      context.key === 'key' &&
      (context.parent?.type === 'ObjectProperty' ||
        context.parent?.type === 'TSPropertySignature') &&
      context.parent.computed !== true &&
      (name === 'waitUntil' || name === '_waitUntil')
    )
      state.workers = true;
    // A Workers `createApp` parameter, optional or required: `waitUntil?: …`,
    // `waitUntil: …` or `_waitUntil: …`.
    if (
      node.type === 'Identifier' &&
      (node.optional === true || isNode(node.typeAnnotation)) &&
      (name === 'waitUntil' || name === '_waitUntil')
    )
      state.workers = true;
    if (isReferenceIdentifier(context)) state.references.add(name);
  }
}

function walkNode(node: AstNode, context: WalkContext, state: WalkState): void {
  state.currentLine = lineOf(node);
  inspectNode(node, context, state);
  for (const [key, value] of Object.entries(node)) {
    if (
      [
        'start',
        'end',
        'loc',
        'extra',
        'comments',
        'tokens',
        'errors',
        'leadingComments',
        'innerComments',
        'trailingComments',
      ].includes(key)
    )
      continue;
    const child = childContext(node, key, context);
    if (Array.isArray(value)) for (const entry of nodeList(value)) walkNode(entry, child, state);
    else if (isNode(value)) walkNode(value, child, state);
  }
}

function patternBinds(node: unknown, name: string): boolean {
  if (!isNode(node)) return false;
  if (identifierName(node) === name) return true;
  if (node.type === 'RestElement') return patternBinds(node.argument, name);
  if (node.type === 'AssignmentPattern') return patternBinds(node.left, name);
  if (node.type === 'ArrayPattern')
    return nodeList(node.elements).some((entry) => patternBinds(entry, name));
  if (node.type === 'ObjectPattern')
    return nodeList(node.properties).some((entry) => patternBinds(entry, name));
  if (node.type === 'ObjectProperty') return patternBinds(node.value, name);
  return false;
}

function declarationBinds(node: unknown, name: string): boolean {
  if (!isNode(node)) return false;
  if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration')
    return identifierName(node.id) === name;
  if (node.type === 'TSDeclareFunction') return identifierName(node.id) === name;
  if (node.type === 'VariableDeclaration')
    return nodeList(node.declarations).some((entry) => patternBinds(entry.id, name));
  return false;
}

function topLevelDeclaresCreateApp(statement: AstNode): boolean {
  if (statement.type === 'ImportDeclaration')
    return nodeList(statement.specifiers).some(
      (entry) => identifierName(entry.local) === 'createApp',
    );
  if (declarationBinds(statement, 'createApp')) return true;
  if (statement.type === 'ExportNamedDeclaration')
    return declarationBinds(statement.declaration, 'createApp');
  if (statement.type === 'ExportDefaultDeclaration')
    return declarationBinds(statement.declaration, 'createApp');
  return false;
}

function exportedName(node: AstNode): string | undefined {
  if (node.type !== 'ExportSpecifier') return undefined;
  return identifierName(node.exported) ?? stringValue(node.exported);
}

/**
 * The module a config's `createApp` comes from, when the config re-exports it
 * rather than defining it. Imports are hoisted, so an `export { x as createApp }`
 * of an imported `x`, aliased or not and wherever the import sits, re-exports
 * that import's module. An explicit `createApp` export, or a local `createApp`,
 * wins over an `export *`, as it does at run time.
 */
function findReexportedCreateApp(program: AstNode): ReexportedCreateApp | undefined {
  const body = nodeList(program.body);
  const importedFrom = new Map<string, string>();
  let localCreateApp = false;
  for (const statement of body) {
    localCreateApp ||= topLevelDeclaresCreateApp(statement);
    if (
      statement.type === 'ExportNamedDeclaration' &&
      statement.exportKind !== 'type' &&
      nodeList(statement.specifiers).some(
        (entry) => exportedName(entry) === 'createApp' && entry.exportKind !== 'type',
      )
    )
      localCreateApp = true;
    if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') continue;
    const specifier = stringValue(statement.source);
    if (specifier === undefined) continue;
    for (const entry of nodeList(statement.specifiers)) {
      const local = identifierName(entry.local);
      if (local !== undefined && entry.importKind !== 'type') importedFrom.set(local, specifier);
    }
  }

  let found: (ReexportedCreateApp & { readonly start: number }) | undefined;
  const record = (specifier: string, statement: AstNode): void => {
    const start = startOf(statement);
    if (found !== undefined && found.start <= start) return;
    found = { specifier, line: lineOf(statement), start };
  };
  for (const statement of body) {
    if (statement.type === 'ExportAllDeclaration') {
      if (statement.exportKind === 'type' || localCreateApp) continue;
      const specifier = stringValue(statement.source);
      if (specifier !== undefined) record(specifier, statement);
      continue;
    }
    if (statement.type !== 'ExportNamedDeclaration' || statement.exportKind === 'type') continue;
    const source = stringValue(statement.source);
    for (const entry of nodeList(statement.specifiers)) {
      if (exportedName(entry) !== 'createApp' || entry.exportKind === 'type') continue;
      const from = source ?? importedFrom.get(identifierName(entry.local) ?? '');
      if (from !== undefined) record(from, statement);
    }
  }
  return found === undefined ? undefined : { specifier: found.specifier, line: found.line };
}

function nameFromObjectFact(object: ObjectFact | undefined): PluginNameFact {
  if (object === undefined || !object.complete) return { kind: 'opaque' };
  const value = object.properties.get('name');
  if (value === undefined) return { kind: 'absent' };
  const literal = stringValue(value);
  return literal === undefined ? { kind: 'opaque' } : { kind: 'literal', value: literal };
}

function starterOptionsObject(argument: AstNode, state: WalkState): ObjectFact | undefined {
  if (argument.type === 'ObjectExpression') return state.objects.get(startOf(argument));
  if (
    argument.type === 'ArrowFunctionExpression' &&
    isNode(argument.body) &&
    argument.body.type === 'ObjectExpression'
  )
    return state.objects.get(startOf(argument.body));
  if (argument.type === 'ArrowFunctionExpression' || argument.type === 'FunctionExpression') {
    const returns = state.functionReturns.get(startOf(argument));
    return returns?.count === 1 && returns.object !== undefined
      ? state.objects.get(startOf(returns.object))
      : undefined;
  }
  return undefined;
}

function starterArmFact(
  options: ObjectFact | undefined,
  arm: string,
  state: WalkState,
): StarterArmFact {
  if (options === undefined) return { state: 'unknown', name: { kind: 'opaque' } };
  const [parentKey, childKey] = arm.split('.');
  let value = options.properties.get(parentKey!);
  if (value === undefined) return { state: 'absent', name: { kind: 'absent' } };
  if (isUnsetValue(value)) return { state: 'unset', name: { kind: 'absent' } };
  if (childKey !== undefined) {
    const parentObject =
      value.type === 'ObjectExpression' ? state.objects.get(startOf(value)) : undefined;
    if (parentObject === undefined || !parentObject.complete)
      return { state: 'unknown', name: { kind: 'opaque' } };
    value = parentObject.properties.get(childKey);
    if (value === undefined) return { state: 'absent', name: { kind: 'absent' } };
    if (isUnsetValue(value)) return { state: 'unset', name: { kind: 'absent' } };
  }
  return {
    state: 'set',
    name:
      value.type === 'ObjectExpression'
        ? nameFromObjectFact(state.objects.get(startOf(value)))
        : { kind: 'opaque' },
  };
}

function finalizeFactoryCalls(state: WalkState): FactoryCallFact[] {
  return state.pendingFactoryCalls.map((call) => ({
    pkg: call.pkg,
    factory: call.factory,
    line: call.line,
    registered:
      call.registered ||
      (call.binding !== undefined && state.registerIdentifiers.has(call.binding)),
    discarded:
      call.discarded || (call.binding !== undefined && !state.references.has(call.binding)),
    name:
      call.argument === undefined
        ? { kind: 'absent' }
        : call.argument.type === 'ObjectExpression'
          ? nameFromObjectFact(state.objects.get(startOf(call.argument)))
          : { kind: 'opaque' },
  }));
}

/**
 * Whether a `CloudflarePlugin` factory call's first argument is an object
 * literal with a `messaging` property.
 *
 * Read from the walked objects, whose entries skip spread elements: the Workers
 * scaffold's call carries a conditional `waitUntil` spread, which a
 * literal-entries reader refuses and this walk reads past. A computed key never
 * reaches `properties`, so it does not count.
 */
function hasCloudflareMessaging(state: WalkState): boolean {
  return state.pendingFactoryCalls.some((call) => {
    if (call.pkg !== 'cloudflare-plugin' || call.factory !== 'CloudflarePlugin') return false;
    const argument = call.argument;
    if (argument === undefined || argument.type !== 'ObjectExpression') return false;
    const fact = state.objects.get(startOf(argument));
    return fact !== undefined && fact.properties.has('messaging');
  });
}

function finalizeStarterCalls(state: WalkState): StarterCallFact[] {
  return state.pendingStarterCalls.map((call) => {
    const object =
      call.argument === undefined
        ? { complete: true, properties: new Map<string, AstNode>() }
        : starterOptionsObject(call.argument, state);
    const options = object?.complete === true ? object : undefined;
    const starter = STARTER_ARMS.find(({ symbol }) => symbol === call.symbol)!;
    return {
      symbol: call.symbol,
      pkg: call.pkg,
      line: call.line,
      optionsKnown: options !== undefined,
      arms: new Map(
        [...starter.arms.keys()].map((pkg) => [
          pkg,
          starterArmFact(options, starter.arms.get(pkg)!, state),
        ]),
      ),
    };
  });
}

/** One parsed file: its program and its comments. */
export interface ParsedFile {
  readonly program: AstNode;
  readonly comments: readonly AstNode[];
}

/**
 * Parses one source for a structural comparison or scan, where any failure is
 * one outcome: a syntax error, a stack overflow on deep nesting (`RangeError`)
 * or a result with no program reads as unparsable, and anything else is a
 * defect that propagates.
 *
 * @param parser - The loaded parser
 * @param source - The source, already counted against the parse budget
 * @returns The program and comments, or undefined when the source cannot be parsed
 */
export function parseFile(parser: ConfigParser, source: string): ParsedFile | undefined {
  try {
    const file = parser.parse(source, CONFIG_PARSER_OPTIONS) as {
      readonly program?: unknown;
      readonly comments?: unknown;
    };
    return isNode(file.program)
      ? { program: file.program, comments: nodeList(file.comments) }
      : undefined;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof RangeError) return undefined;
    throw error;
  }
}

function failedAst(reason: string, line: number): ConfigAst {
  return {
    references: new Set(),
    calls: new Set(),
    imports: new Set(),
    factoryCalls: [],
    starterCalls: [],
    starterOwnedPackages: new Set(),
    workers: false,
    cloudflareMessaging: false,
    undecidable: { reason, line },
  };
}

function syntaxErrorLine(error: SyntaxError): number {
  const loc = (error as SyntaxError & { readonly loc?: { readonly line?: unknown } }).loc;
  return typeof loc?.line === 'number' ? loc.line : 1;
}

/**
 * Parses and analyses one config without executing it.
 *
 * The parse and every AST walk share one failure boundary so syntax and stack
 * failures become undecidable wiring data rather than a pass.
 *
 * @param source - The already bounded config source
 * @param budget - The diagnosis-wide byte budget
 * @param loader - Internal parser injection seam
 * @returns References, calls, imports and the first undecidable construct
 */
export async function parseConfigAst(
  source: string,
  budget: ConfigParseBudget = createConfigParseBudget(),
  loader?: ConfigParserLoader,
): Promise<ConfigAst> {
  if (!reserveConfigParseBytes(budget, source)) return failedAst('too-large', 1);

  const parser = await loadConfigParser(loader);
  const state: WalkState = {
    currentLine: 1,
    references: new Set(),
    calls: new Set(),
    imports: new Set(),
    factoryImports: new Map(),
    namespaceImports: new Map(),
    constBindings: new Set(),
    registerIdentifiers: new Set(),
    registeredArrays: new Set(),
    objects: new Map(),
    functionReturns: new Map(),
    pendingFactoryCalls: [],
    pendingStarterCalls: [],
    starterOwnedPackages: new Set(),
    workers: false,
    stop: undefined,
  };
  try {
    const file = parser.parse(source, CONFIG_PARSER_OPTIONS);
    const program: unknown = file.program;
    if (!isNode(program)) throw new Error('Babel returned no program AST');
    walkNode(program, ROOT_CONTEXT, state);
    const reexportedCreateApp = findReexportedCreateApp(program);
    return {
      references: state.references,
      calls: state.calls,
      imports: state.imports,
      factoryCalls: finalizeFactoryCalls(state),
      starterCalls: finalizeStarterCalls(state),
      starterOwnedPackages: state.starterOwnedPackages,
      workers: state.workers,
      cloudflareMessaging: hasCloudflareMessaging(state),
      ...(state.stop === undefined
        ? {}
        : { undecidable: { reason: state.stop.reason, line: state.stop.line } }),
      ...(reexportedCreateApp === undefined ? {} : { reexportedCreateApp }),
    };
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof RangeError)) throw error;
    const line = error instanceof SyntaxError ? syntaxErrorLine(error) : state.currentLine;
    return failedAst(`could not parse: ${error.message}`, line);
  }
}

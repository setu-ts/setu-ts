/** Parser-backed, non-executing analysis of setu.config.ts. @module */
import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import type { ParserOptions, ParseResult } from '@babel/parser';
import { isRecognizedSpecifier, UNDECIDABLE_IDENTIFIERS } from '../devtool/sources.ts';
import { TRANSPORT_EXPORTS } from '../workspace/transport-module.ts';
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

/** Whether a configuration's auth registration sets a `signedValues` key. */
export type AuthSignedValuesState = 'set' | 'absent' | 'unknown';

/**
 * Which registration a fact was read from, under the CLI's direct-only rule.
 *
 * A registration is counted only when it is written directly, inline, in the
 * configuration: the starter's `auth`/`session` arm (an object literal in the
 * starter call), an element of a `plugins: [ … ]` list, or the argument of
 * `app.register( … )`. `'arm'` and `'call'` name those two sites. `'none'` means
 * the configuration holds no registration text for the plugin at all. Any other
 * registration — reached through a helper, a variable or `const` binding, a
 * spread or a factory, or written with a computed key — or more than one
 * registration, or a configuration that cannot be parsed, leaves the CLI unable
 * to tell what is registered: it reads `'unconfirmed'`, and the run leaves
 * `setu.config.ts` unchanged.
 */
export type FactSource = 'arm' | 'call' | 'none' | 'unconfirmed';

/**
 * The value of one numeric session option (`maxAge`, `rememberMaxAge`): the
 * seconds a positive integer literal names, `absent` when the registration
 * does not set the key and the object cannot hide it behind a spread, `present`
 * when the key is written but its value is not such a literal, or `unknown`
 * when the CLI cannot tell what the registration sets at all — its options hold
 * a spread or a computed key, live in a variable, or the configuration cannot be
 * parsed.
 */
export type SessionNumber =
  | { readonly kind: 'absent' }
  | { readonly kind: 'seconds'; readonly seconds: number }
  | { readonly kind: 'present' }
  | { readonly kind: 'unknown' };

/**
 * The two numeric options of one session registration, read per key, and the
 * registration they were read from.
 */
export interface SessionOptionsFact {
  readonly maxAge: SessionNumber;
  readonly rememberMaxAge: SessionNumber;
  readonly source: FactSource;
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

/**
 * Whether a workspace config calls the transport module's `transportPlugins`
 * export with at least one argument — the per-client gRPC options the CLI's
 * generated module takes only while the member serves or calls gRPC. The
 * check FAILS CLOSED: `'none'` reads only a config in which every reference
 * to the transport module's binding (the import may sit on any specifier Bun
 * resolves to `./src/transport/index.ts` — `.js`, extensionless, the
 * directory — and a local alias counts) and every identifier named
 * `transportPlugins` is a direct call with zero arguments; `'some'` reads one
 * call that passes an argument, carrying its line; every other case — a
 * `const` alias, a computed member, a dynamic `import()`, a reference that is
 * not a call, or an undecidable parse — reads `'unknown'`. A caller refuses
 * `'some'` and `'unknown'` alike; `--force` overrides.
 */
export type TransportPluginsArgumentFact =
  | { readonly state: 'none' }
  | { readonly state: 'some'; readonly line: number }
  | { readonly state: 'unknown' };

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
  /**
   * Whether the configuration's auth registration already sets `signedValues`.
   * Only a direct, inline registration is read: the starter's `auth` arm (an
   * object literal in the starter call), an element of a `plugins: [ … ]` list,
   * or the argument of `app.register( … )`. A registration reached any other way
   * — a helper, a variable or `const` binding, a spread, a factory, a computed
   * key — more than one registration, or a failed parse reads `'unknown'` and
   * {@link authSignedValuesSource} says `'unconfirmed'`. A bare call runs the
   * plugin on its defaults, so it reads `'absent'`.
   */
  readonly authSignedValues: AuthSignedValuesState;
  /**
   * Which registration {@link authSignedValues} was read from: the starter's
   * `auth` arm, a direct `AuthPlugin` call in a plugin list or `app.register`,
   * `none` when the configuration holds no registration text at all, or
   * `unconfirmed` when a registration exists outside those sites, more than one
   * exists, or the configuration could not be parsed.
   */
  readonly authSignedValuesSource: FactSource;
  /**
   * Whether the config calls the transport module's `transportPlugins` export
   * with at least one argument, FAIL CLOSED: `'none'` only when every
   * reference to that binding — the import may be aliased, and may sit on any
   * specifier Bun resolves the module by — and every identifier named
   * `transportPlugins` is a direct call with zero arguments; `'some'` and
   * `'unknown'` both refuse. See {@link TransportPluginsArgumentFact}.
   */
  readonly transportPluginsArgument: TransportPluginsArgumentFact;
  /**
   * The `maxAge` and `rememberMaxAge` of the configuration's session
   * registration, read under the same direct-only rule as
   * {@link authSignedValues}: the starter's `session` arm, an element of a
   * `plugins: [ … ]` list, or the argument of `app.register( … )`. Per key, a
   * positive integer literal — separators and wrappers included, which Babel
   * already reads — is the seconds it names, a key present with any other value
   * reads `present`, and an absent key of a readable object reads `absent`. A
   * registration reached any other way, more than one registration, a spread or
   * computed key, an options value that is not an object literal, or a failed
   * parse reads every key `unknown` with source `'unconfirmed'`. No registration
   * text — and a direct call with no argument, which runs the plugin on its
   * defaults — reads both keys `absent`.
   */
  readonly sessionOptions: SessionOptionsFact;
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
  /** Whether the call is written inline in a `plugins` list or `app.register`. */
  readonly direct: boolean;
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
  /** Local names bound to the transport module's `transportPlugins` export. */
  readonly transportBindingLocals: Set<string>;
  /** Local names of namespace imports of the transport module. */
  readonly transportNamespaceLocals: Set<string>;
  readonly constBindings: Set<string>;
  readonly registerIdentifiers: Set<string>;
  readonly registeredArrays: Set<number>;
  /** Arrays written as a `plugins: [ … ]` value, whose elements register. */
  readonly pluginsArrays: Set<number>;
  readonly objects: Map<number, ObjectFact>;
  readonly functionReturns: Map<number, FunctionReturns>;
  readonly pendingFactoryCalls: PendingFactoryCall[];
  readonly pendingStarterCalls: PendingStarterCall[];
  readonly starterOwnedPackages: Set<string>;
  workers: boolean;
  transportPluginsArgument: TransportPluginsArgumentFact;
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
      // A spread or a computed key can supply or override any key, so the
      // object's keys cannot be read as the whole argument.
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

/** An object fact for a starter call with no argument: complete, holding no key. */
function emptyObjectFact(): ObjectFact {
  return {
    complete: true,
    properties: new Map<string, AstNode>(),
  };
}

/**
 * The import specifiers a config may bind the transport module by: the CLI
 * writes `./src/transport/index.ts`, and Bun (which runs TS configs) resolves
 * its `.js`, extensionless and directory forms to the same module. A binding
 * from any of them is the transport module's export.
 */
const TRANSPORT_MODULE_SPECIFIERS: ReadonlySet<string> = new Set([
  './src/transport/index.ts',
  './src/transport/index.js',
  './src/transport/index',
  './src/transport',
]);

/** Marks the fact `some`: a `transportPlugins` call that passes an argument. */
function markTransportPluginsSome(state: WalkState, node: AstNode): void {
  if (state.transportPluginsArgument.state === 'some') return;
  state.transportPluginsArgument = { state: 'some', line: lineOf(node) };
}

/** Marks the fact `unknown`, unless an argument has already decided `some`. */
function markTransportPluginsUnknown(state: WalkState): void {
  if (state.transportPluginsArgument.state !== 'some') {
    state.transportPluginsArgument = { state: 'unknown' };
  }
}

/**
 * Classifies one CALL whose callee names `transportPlugins` — through the
 * transport module's binding (a local alias counts, and any identifier the
 * config named `transportPlugins` counts: over-refusal is safe) — or through
 * a namespace import's member access. An argument decides `'some'`; a
 * zero-argument direct call is the one `'none'` shape the check allows.
 *
 * @param state - The walk facts, holding the answer so far
 * @param node - The call node, for its line
 * @param callee - The call's callee expression
 * @param called - The callee's plain identifier name, when it has one
 */
function classifyTransportPluginsCall(
  state: WalkState,
  node: AstNode,
  callee: unknown,
  called: string | undefined,
): void {
  if (state.transportPluginsArgument.state === 'some') return;
  const args = nodeList(node.arguments).length;
  if (
    called !== undefined &&
    (state.transportBindingLocals.has(called) || called === TRANSPORT_EXPORTS.plugins)
  ) {
    if (args > 0) markTransportPluginsSome(state, node);
    return;
  }
  if (
    !isNode(callee) ||
    callee.computed === true ||
    (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression')
  )
    return;
  const namespace = identifierName(callee.object);
  if (namespace === undefined || !state.transportNamespaceLocals.has(namespace)) return;
  if (identifierName(callee.property) === TRANSPORT_EXPORTS.plugins && args > 0) {
    markTransportPluginsSome(state, node);
  }
}

/**
 * Classifies one identifier REFERENCE in the name the check tracks — the
 * transport module's `transportPlugins` binding (a local alias counts), any
 * identifier the config named `transportPlugins`, or a namespace import of the
 * transport module. A direct call is classified by the call itself; a
 * namespace reference as a member's object by the member. Every OTHER
 * reference — a `const` alias, a value passed around, a member of another
 * name — cannot be followed, and reads `'unknown'`: the check fails closed.
 *
 * @param state - The walk facts, holding the answer so far
 * @param context - The reference's walk context
 * @param name - The referenced name
 */
function classifyTransportPluginsReference(
  state: WalkState,
  context: WalkContext,
  name: string,
): void {
  if (state.transportPluginsArgument.state === 'some') return;
  const isCallee =
    (context.parent?.type === 'CallExpression' ||
      context.parent?.type === 'OptionalCallExpression') &&
    context.key === 'callee';
  if (state.transportBindingLocals.has(name) || name === TRANSPORT_EXPORTS.plugins) {
    if (!isCallee) markTransportPluginsUnknown(state);
    return;
  }
  if (state.transportNamespaceLocals.has(name)) {
    const memberObject =
      (context.parent?.type === 'MemberExpression' ||
        context.parent?.type === 'OptionalMemberExpression') &&
      context.key === 'object';
    if (!memberObject) markTransportPluginsUnknown(state);
  }
}

/**
 * Classifies one member expression over a transport-module namespace: the
 * `ns.transportPlugins` access. Called directly, the call classifies its own
 * arguments; accessed any other way — aliased, passed around — the reference
 * cannot be followed and reads `'unknown'`.
 *
 * @param state - The walk facts, holding the answer so far
 * @param node - The member expression
 * @param context - Its walk context
 */
function classifyTransportPluginsMember(
  state: WalkState,
  node: AstNode,
  context: WalkContext,
): void {
  if (state.transportPluginsArgument.state === 'some') return;
  const object = identifierName(node.object);
  if (object === undefined || !state.transportNamespaceLocals.has(object)) return;
  if (identifierName(node.property) !== TRANSPORT_EXPORTS.plugins) return;
  const isCallee =
    (context.parent?.type === 'CallExpression' ||
      context.parent?.type === 'OptionalCallExpression') &&
    context.key === 'callee';
  if (!isCallee) {
    markTransportPluginsUnknown(state);
    return;
  }
  if (nodeList(context.parent.arguments).length > 0) markTransportPluginsSome(state, node);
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

  if (
    (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') &&
    node.computed !== true
  )
    classifyTransportPluginsMember(state, node, context);

  if (
    node.type === 'StringLiteral' &&
    stringValue(node) === TRANSPORT_EXPORTS.plugins &&
    context.key === 'property' &&
    context.parent !== undefined &&
    (context.parent.type === 'MemberExpression' ||
      context.parent.type === 'OptionalMemberExpression') &&
    context.parent.computed === true
  ) {
    // `t['transportPlugins']` — a computed member keyed by the checked name:
    // the access cannot be followed, so the fact fails closed.
    markTransportPluginsUnknown(state);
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
  if (node.type === 'ArrayExpression') {
    if (isRegisterArgument(context)) state.registeredArrays.add(startOf(node));
    // A `plugins: [ … ]` list is the configuration's plugin list: a provider
    // call written inline as one of its elements is a direct registration.
    if (
      context.parent?.type === 'ObjectProperty' &&
      context.key === 'value' &&
      context.parent.computed !== true &&
      (identifierName(context.parent.key) === 'plugins' ||
        stringValue(context.parent.key) === 'plugins')
    )
      state.pluginsArrays.add(startOf(node));
  }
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
    const specifier = stringValue(node.source);
    for (const entry of nodeList(node.specifiers)) {
      const imported = identifierName(entry.imported) ?? stringValue(entry.imported);
      const local = identifierName(entry.local);
      if (imported !== undefined) state.imports.add(imported);
      if (local !== undefined) state.imports.add(local);
      if (specifier === undefined || local === undefined || entry.importKind === 'type') continue;
      if (entry.type === 'ImportSpecifier' && imported !== undefined) {
        if (pkg !== undefined) state.factoryImports.set(local, { pkg, factory: imported });
        if (TRANSPORT_MODULE_SPECIFIERS.has(specifier) && imported === TRANSPORT_EXPORTS.plugins)
          state.transportBindingLocals.add(local);
      } else if (entry.type === 'ImportNamespaceSpecifier') {
        if (pkg !== undefined) state.namespaceImports.set(local, pkg);
        if (TRANSPORT_MODULE_SPECIFIERS.has(specifier)) state.transportNamespaceLocals.add(local);
      }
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

      classifyTransportPluginsCall(state, node, callee, called);

      const factory = importedFactory(callee, state);
      if (factory !== undefined) {
        const argument = nodeList(node.arguments)[0];
        const binding = constBindingFor(context, state);
        const inRegisteredArray =
          context.parent?.type === 'ArrayExpression' &&
          state.registeredArrays.has(startOf(context.parent));
        const inPluginsArray =
          context.parent?.type === 'ArrayExpression' &&
          state.pluginsArrays.has(startOf(context.parent));
        state.pendingFactoryCalls.push({
          ...factory,
          line: lineOf(node),
          argument,
          binding,
          direct: isRegisterArgument(context) || inRegisteredArray || inPluginsArray,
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
    if (isReferenceIdentifier(context)) {
      state.references.add(name);
      classifyTransportPluginsReference(state, context, name);
    }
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

/** Wrappers that leave a value as it is: `x as T`, `x satisfies T`, `x!`, `(x)`, `<T>x`. */
const VALUE_WRAPPERS: ReadonlySet<string> = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'ParenthesizedExpression',
]);

/**
 * The expression a type or non-null wrapper annotates, unwrapped to the
 * innermost expression.
 *
 * @param node - The node to unwrap
 * @returns The innermost expression, or `undefined` when a wrapper holds no node
 */
function unwrapValue(node: AstNode | undefined): AstNode | undefined {
  let current = node;
  while (isNode(current) && VALUE_WRAPPERS.has(current.type)) {
    const inner = current.expression;
    if (!isNode(inner)) return undefined;
    current = inner;
  }
  return current;
}

/**
 * The `signedValues` state of a readable object literal: `'set'` when the key is
 * written, `'absent'` when it is not. `undefined` when the value is not a
 * complete object literal — a spread or computed key may supply the key, so the
 * registration cannot be read.
 *
 * @param node - The value expected to be the object
 * @param state - The walk facts
 * @returns The state, or `undefined` for an object that cannot be read
 */
function readableSignedValues(
  node: AstNode | undefined,
  state: WalkState,
): AuthSignedValuesState | undefined {
  const value = unwrapValue(node);
  if (value === undefined || value.type !== 'ObjectExpression') return undefined;
  const fact = state.objects.get(startOf(value));
  if (fact === undefined || !fact.complete) return undefined;
  return fact.properties.has('signedValues') ? 'set' : 'absent';
}

/** The starter arm a fact reads, under the direct-only rule. */
type StarterArmReading<T> =
  | { readonly kind: 'unset' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'read'; readonly value: T };

/**
 * The starter's arm for one plugin, when the configuration writes it directly:
 * the starter call's options must be a readable object literal and the arm's
 * value a readable object literal. An arm the options do not set, or set to
 * `undefined`, `null` or `false` (the starter registers nothing then), is `unset`; an
 * options object behind a spread or a variable, an arm value that is not a
 * readable object, and an arm holding a spread or computed key are `unreadable`,
 * because the arm's registration cannot be confirmed.
 *
 * @param state - The walk facts
 * @param pkg - The plugin package whose arm is read
 * @param read - Reads the arm's value; `undefined` when it cannot be
 * @returns The arm reading
 */
function starterArmRegistration<T>(
  state: WalkState,
  pkg: string,
  read: (value: AstNode) => T | undefined,
): StarterArmReading<T> {
  for (const call of state.pendingStarterCalls) {
    const starter = STARTER_ARMS.find(({ symbol }) => symbol === call.symbol);
    const arm = starter?.arms.get(pkg);
    if (arm === undefined) continue;
    const options =
      call.argument === undefined ? emptyObjectFact() : starterOptionsObject(call.argument, state);
    if (options === undefined || !options.complete) return { kind: 'unreadable' };
    const [parent, child] = arm.split('.');
    let value = options.properties.get(parent!);
    if (child !== undefined) {
      const parentObject =
        value?.type === 'ObjectExpression' ? state.objects.get(startOf(value)) : undefined;
      if (parentObject === undefined || !parentObject.complete) return { kind: 'unreadable' };
      value = parentObject.properties.get(child);
    }
    // The arm is gated: unset, the starter registers nothing, so there is no
    // registration to read here.
    if (value === undefined || isUnsetValue(value)) return { kind: 'unset' };
    const readValue = read(value);
    return readValue === undefined ? { kind: 'unreadable' } : { kind: 'read', value: readValue };
  }
  return { kind: 'unset' };
}

/**
 * Whether every registration of one plugin is readable under the direct-only
 * rule: every call must be direct, the starter arm must be unset or readable,
 * and there may be at most one registration (the arm counts as one). Any other
 * call — a helper, a binding, a factory — reads `false`, because the
 * configuration registers the plugin somewhere the CLI cannot follow.
 *
 * @param calls - Every call of the plugin
 * @param arm - The starter arm reading
 * @returns Whether the registrations are readable
 */
function directOnly<T>(calls: readonly PendingFactoryCall[], arm: StarterArmReading<T>): boolean {
  if (arm.kind === 'unreadable') return false;
  if (calls.some((call) => !call.direct)) return false;
  return calls.length + (arm.kind === 'read' ? 1 : 0) <= 1;
}

/** The `AuthPlugin` calls a configuration holds. */
function authCalls(state: WalkState): PendingFactoryCall[] {
  return state.pendingFactoryCalls.filter(
    (call) => call.pkg === 'auth-plugin' && call.factory === 'AuthPlugin',
  );
}

/**
 * The configuration's `signedValues` state, read under the direct-only rule.
 *
 * @param state - The walk facts
 * @returns The state and the registration it was read from
 */
function authSignedValuesFact(state: WalkState): {
  state: AuthSignedValuesState;
  source: FactSource;
} {
  const calls = authCalls(state);
  const arm = starterArmRegistration(state, 'auth-plugin', (value) =>
    readableSignedValues(value, state),
  );
  if (!directOnly(calls, arm)) return { state: 'unknown', source: 'unconfirmed' };
  if (calls.length === 1) {
    // The guard leaves exactly one direct call: a bare one runs the plugin on its
    // defaults and reads absent; any other argument must be a readable object
    // literal, or the registration cannot be confirmed.
    const argument = calls[0]!.argument;
    if (argument === undefined) return { state: 'absent', source: 'call' };
    const signedValues = readableSignedValues(argument, state);
    return signedValues === undefined
      ? { state: 'unknown', source: 'unconfirmed' }
      : { state: signedValues, source: 'call' };
  }
  if (arm.kind === 'read') return { state: arm.value, source: 'arm' };
  return { state: 'absent', source: 'none' };
}

/** Both session numbers `unknown`: the answer when the registration cannot be read. */
function unknownSessionOptions(source: FactSource): SessionOptionsFact {
  return { maxAge: { kind: 'unknown' }, rememberMaxAge: { kind: 'unknown' }, source };
}

/** Both session numbers `absent`: no session registration sets either key. */
function absentSessionOptions(source: FactSource): SessionOptionsFact {
  return { maxAge: { kind: 'absent' }, rememberMaxAge: { kind: 'absent' }, source };
}

/**
 * One numeric session option of a readable object fact: a positive integer
 * literal is the seconds it names; a key present with any other value reads
 * `present`; an absent key reads `absent`.
 */
function sessionNumber(fact: ObjectFact, key: string): SessionNumber {
  const value = fact.properties.get(key);
  if (value === undefined) return { kind: 'absent' };
  const inner = unwrapValue(value);
  if (!isNode(inner) || inner.type !== 'NumericLiteral' || typeof inner.value !== 'number')
    return { kind: 'present' };
  const seconds = inner.value;
  if (Number.isSafeInteger(seconds) && seconds > 0) return { kind: 'seconds', seconds };
  return { kind: 'present' };
}

/**
 * The `maxAge` and `rememberMaxAge` of a readable session object literal, or
 * `undefined` when the value is not a complete object literal.
 *
 * @param value - The value expected to be the object
 * @param state - The walk facts
 * @returns The two numbers, or undefined
 */
function readableSessionOptions(
  value: AstNode,
  state: WalkState,
): Pick<SessionOptionsFact, 'maxAge' | 'rememberMaxAge'> | undefined {
  const inner = unwrapValue(value);
  if (inner === undefined || inner.type !== 'ObjectExpression') return undefined;
  const fact = state.objects.get(startOf(inner));
  if (fact === undefined || !fact.complete) return undefined;
  return {
    maxAge: sessionNumber(fact, 'maxAge'),
    rememberMaxAge: sessionNumber(fact, 'rememberMaxAge'),
  };
}

/** The `SessionPlugin` calls a configuration holds. */
function sessionCalls(state: WalkState): PendingFactoryCall[] {
  return state.pendingFactoryCalls.filter(
    (call) => call.pkg === 'session-plugin' && call.factory === 'SessionPlugin',
  );
}

/**
 * The configuration's session options, read under the direct-only rule.
 *
 * @param state - The walk facts
 * @returns The two numbers and the registration they were read from
 */
function sessionOptionsFact(state: WalkState): SessionOptionsFact {
  const calls = sessionCalls(state);
  const arm = starterArmRegistration(state, 'session-plugin', (value) =>
    readableSessionOptions(value, state),
  );
  if (!directOnly(calls, arm)) return unknownSessionOptions('unconfirmed');
  if (calls.length === 1) {
    // The guard leaves exactly one direct call: a bare one runs the plugin on its
    // defaults, so both keys read absent; any other argument must be a readable
    // object literal, or the registration cannot be confirmed.
    const argument = calls[0]!.argument;
    if (argument === undefined) return absentSessionOptions('call');
    const numbers = readableSessionOptions(argument, state);
    return numbers === undefined
      ? unknownSessionOptions('unconfirmed')
      : { ...numbers, source: 'call' };
  }
  if (arm.kind === 'read') return { ...arm.value, source: 'arm' };
  return absentSessionOptions('none');
}

/**
 * The fact the walk leaves, made fail-closed: `'some'` and `'unknown'` stand
 * as the walk marked them, and a `'none'` the walk recorded beside an
 * UNDECIDABLE construct — a dynamic `import()`, a computed member over an
 * opaque key, an identifier the lexer cannot decide — reads `'unknown'`,
 * because a construct the walk could not follow may hold or alias the
 * transport module's binding. Over-refusal is safe: `--force` overrides.
 *
 * @param state - The completed walk facts
 * @returns The fact as the walk marked it, made `'unknown'` by undecidability
 */
function finalizeTransportPluginsArgument(state: WalkState): TransportPluginsArgumentFact {
  if (state.transportPluginsArgument.state !== 'none') return state.transportPluginsArgument;
  return state.stop === undefined ? state.transportPluginsArgument : { state: 'unknown' };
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
      call.argument === undefined ? emptyObjectFact() : starterOptionsObject(call.argument, state);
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
    authSignedValues: 'unknown',
    authSignedValuesSource: 'unconfirmed',
    sessionOptions: unknownSessionOptions('unconfirmed'),
    transportPluginsArgument: { state: 'unknown' },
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
    transportBindingLocals: new Set(),
    transportNamespaceLocals: new Set(),
    constBindings: new Set(),
    registerIdentifiers: new Set(),
    registeredArrays: new Set(),
    pluginsArrays: new Set(),
    objects: new Map(),
    functionReturns: new Map(),
    pendingFactoryCalls: [],
    pendingStarterCalls: [],
    starterOwnedPackages: new Set(),
    workers: false,
    transportPluginsArgument: { state: 'none' },
    stop: undefined,
  };
  try {
    const file = parser.parse(source, CONFIG_PARSER_OPTIONS);
    const program: unknown = file.program;
    if (!isNode(program)) throw new Error('Babel returned no program AST');
    walkNode(program, ROOT_CONTEXT, state);
    const reexportedCreateApp = findReexportedCreateApp(program);
    const authSignedValues = authSignedValuesFact(state);
    return {
      references: state.references,
      calls: state.calls,
      imports: state.imports,
      factoryCalls: finalizeFactoryCalls(state),
      starterCalls: finalizeStarterCalls(state),
      starterOwnedPackages: state.starterOwnedPackages,
      workers: state.workers,
      cloudflareMessaging: hasCloudflareMessaging(state),
      authSignedValues: authSignedValues.state,
      authSignedValuesSource: authSignedValues.source,
      sessionOptions: sessionOptionsFact(state),
      transportPluginsArgument: finalizeTransportPluginsArgument(state),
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

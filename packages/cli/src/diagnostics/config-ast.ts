/** Parser-backed, non-executing analysis of setu.config.ts. @module */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createContext, Script } from 'node:vm';
import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import type { ParserOptions, ParseResult } from '@babel/parser';
import { isRecognizedSpecifier, UNDECIDABLE_IDENTIFIERS } from '../devtool/sources.ts';
import {
  identifierName,
  isFunctionNode,
  isNode,
  lineOf,
  nodeList,
  stringLiteral,
  stringValue,
  unwrapValue,
  type AstNode,
} from './ast.ts';
import { findDelegatedCreateApp, type DelegatedCreateApp } from './delegated-create-app.ts';
import { collectPatternNames, valueImports } from './import-bindings.ts';
import { escapeName } from '../utils/names.ts';
import { STARTER_ARMS } from '../utils/starter-arms.ts';

/** The Babel surface this module uses; tests may inject it at the loader seam. */
export interface ConfigParser {
  parse(input: string, options?: ParserOptions): ParseResult;
}

const PARSE_TIMEOUT_MS = 5_000;
const TIMEOUT_BUDGET_MS = 20_000;
const parseTimeBudget = new AsyncLocalStorage<{ remainingMs: number }>();

/** Runs one CLI invocation with its own allowance for timed-out parses. */
export function withConfigParseTimeBudget<T>(run: () => T, limitMs: number = TIMEOUT_BUDGET_MS): T {
  return parseTimeBudget.run({ remainingMs: limitMs }, run);
}

const PARSE_TIMEOUT_REASON = 'took longer than 5 seconds to parse';
const PARSE_BUDGET_REASON = 'the command’s 20-second parse timeout budget was exhausted';

export type ConfigParseTimeoutReason = typeof PARSE_TIMEOUT_REASON | typeof PARSE_BUDGET_REASON;

/** The parse could not finish within the time available to this command. */
export class ConfigParseTimeoutError extends SyntaxError {
  readonly reason: ConfigParseTimeoutReason;
  readonly path: string | undefined;

  constructor(reason: ConfigParseTimeoutReason = PARSE_TIMEOUT_REASON, path?: string) {
    super(path === undefined ? reason : `Cannot read ${escapeName(path)}: ${reason}.`);
    this.name = 'ConfigParseTimeoutError';
    this.reason = reason;
    this.path = path;
  }
}

/** One context serves every parse: making a new one costs more than parsing a small file. */
let parseRunner:
  | { readonly script: Script; readonly context: { parse: (() => ParseResult) | undefined } }
  | undefined;

/**
 * Runs one parse under the VM's time limit. The context only ever runs `parse()`; the parser itself
 * belongs to the CLI's own realm, so parses share no state through the context.
 */
function runBounded(parse: () => ParseResult, timeout: number): ParseResult {
  if (parseRunner === undefined) {
    const context: { parse: (() => ParseResult) | undefined } = { parse: undefined };
    createContext(context);
    parseRunner = { script: new Script('parse()'), context };
  }
  const { script, context } = parseRunner;
  const outer = context.parse;
  context.parse = parse;
  try {
    return script.runInContext(context, { timeout }) as ParseResult;
  } finally {
    // The closure holds the project's source text, so it must not outlive its parse.
    context.parse = outer;
  }
}

/** Bounds each parse without passing project text to the VM as code. */
export function wrapConfigParser(
  parser: ConfigParser,
  timeoutMs: number = PARSE_TIMEOUT_MS,
): ConfigParser {
  return {
    parse(source, options): ParseResult {
      const budget = parseTimeBudget.getStore();
      const remaining = budget?.remainingMs ?? TIMEOUT_BUDGET_MS;
      const timeout = Math.min(timeoutMs, Math.floor(remaining));
      if (timeout < 1) throw new ConfigParseTimeoutError(PARSE_BUDGET_REASON);
      const start = performance.now();
      try {
        return runBounded(() => parser.parse(source, options), timeout);
      } catch (error) {
        // The VM's timeout error comes from a different realm.
        if ((error as { readonly code?: unknown } | null)?.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT')
          throw error;
        if (budget !== undefined)
          budget.remainingMs -= Math.max(timeout, performance.now() - start);
        throw new ConfigParseTimeoutError(
          timeout < timeoutMs ? PARSE_BUDGET_REASON : PARSE_TIMEOUT_REASON,
        );
      }
    },
  };
}

/** Loads the parser without resolving it from the checked project. */
export type ConfigParserLoader = () => Promise<ConfigParser>;

/** The first source construct whose wiring cannot be decided. */
export interface ConfigUndecidable {
  readonly reason: string;
  readonly line: number;
  readonly timeout?: ConfigParseTimeoutReason;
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
  /** The backend the options name: `adapter`, `store`, `provider` or `transport`. */
  readonly backend: PluginNameFact;
}

/** Whether a starter arm is present and enabled; `off` is a literal `false`. */
export type StarterArmState = 'absent' | 'unset' | 'off' | 'set' | 'unknown';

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

/** Whether the OpenAPI call leaves room for documented bearer sign-in. */
export type OpenApiSecurityFact = 'absent' | 'editable' | 'set' | 'unconfirmed';

/** Parser facts shared by every wiring decision in one project diagnosis. */
export interface ConfigAst {
  readonly references: ReadonlySet<string>;
  readonly calls: ReadonlySet<string>;
  readonly imports: ReadonlySet<string>;
  /**
   * Value-imported names mapped to every local name they were bound to, so
   * `classifyWiring` can follow an alias. Type-only, namespace and default
   * imports are absent.
   */
  readonly importLocals: ReadonlyMap<string, ReadonlySet<string>>;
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
   * Whether that `messaging` option has an `rpc` property: `unknown` when the
   * option is not an object literal whose keys are all visible.
   */
  readonly cloudflareMessagingRpc: 'set' | 'absent' | 'unknown';
  /**
   * Whether a `ServiceDiscoveryPlugin` call's argument is the microservice
   * template's own literal: `provider: 'static'` with an empty `services` map,
   * and nothing else.
   */
  readonly emptyStaticDiscovery: boolean;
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
  /** The direct auth call uses the default bearer credential exclusively. */
  readonly tokenOnlyAuth: boolean;
  /** Whether a project-owned OpenAPI registration accepts the bearer options. */
  readonly openApiSecurity: OpenApiSecurityFact;
  readonly undecidable?: ConfigUndecidable;
  readonly reexportedCreateApp?: ReexportedCreateApp;
  /** Another project module that builds the application `createApp` returns. */
  readonly delegatedCreateApp?: DelegatedCreateApp;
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
 * @param timeoutMs - Internal test seam for the per-file allowance
 * @returns The parser API used by config analysis
 */
export async function loadConfigParser(
  loader?: ConfigParserLoader,
  timeoutMs: number = PARSE_TIMEOUT_MS,
): Promise<ConfigParser> {
  try {
    return wrapConfigParser(
      loader === undefined ? await import('@babel/parser') : await loader(),
      timeoutMs,
    );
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
  readonly argumentCount: number;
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
  readonly importLocals: Map<string, Set<string>>;
  readonly factoryImports: Map<string, ImportedFactory>;
  readonly namespaceImports: Map<string, string>;
  readonly constBindings: Set<string>;
  readonly registerIdentifiers: Set<string>;
  readonly registeredArrays: Set<number>;
  /** Arrays written as a `plugins: [ … ]` value, whose elements register. */
  readonly pluginsArrays: Set<number>;
  readonly objects: Map<number, ObjectFact>;
  readonly functionReturns: Map<number, FunctionReturns>;
  readonly pendingFactoryCalls: PendingFactoryCall[];
  readonly pendingStarterCalls: PendingStarterCall[];
  /** The value names a file imports from each starter package. */
  readonly starterImports: Map<string, Set<string>>;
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

/** An arm set to `false` is off even when the starter registers it by default. */
function emptyArmState(node: AstNode): 'unset' | 'off' {
  return node.type === 'BooleanLiteral' ? 'off' : 'unset';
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
    for (const entry of nodeList(node.specifiers)) {
      const imported = identifierName(entry.imported);
      const local = identifierName(entry.local);
      if (imported !== undefined) state.imports.add(imported);
      if (local !== undefined) state.imports.add(local);
      if (
        node.importKind !== 'type' &&
        entry.importKind !== 'type' &&
        local !== undefined &&
        STARTER_ARMS.some((starter) => starter.pkg === pkg)
      )
        state.starterImports.set(pkg!, (state.starterImports.get(pkg!) ?? new Set()).add(local));
      if (
        node.importKind !== 'type' &&
        entry.type === 'ImportSpecifier' &&
        entry.importKind !== 'type'
      ) {
        const importedName = imported ?? stringLiteral(entry.imported)?.value;
        if (importedName !== undefined && local !== undefined) {
          const locals = state.importLocals.get(importedName) ?? new Set<string>();
          locals.add(local);
          state.importLocals.set(importedName, locals);
        }
      }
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
        const inPluginsArray =
          context.parent?.type === 'ArrayExpression' &&
          state.pluginsArrays.has(startOf(context.parent));
        state.pendingFactoryCalls.push({
          ...factory,
          line: lineOf(node),
          argument,
          argumentCount: nodeList(node.arguments).length,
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

function declarationBinds(node: unknown, name: string): boolean {
  if (!isNode(node)) return false;
  if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration')
    return identifierName(node.id) === name;
  if (node.type === 'TSDeclareFunction') return identifierName(node.id) === name;
  if (node.type === 'VariableDeclaration') {
    const names = new Set<string>();
    for (const entry of nodeList(node.declarations)) collectPatternNames(entry.id, names);
    return names.has(name);
  }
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

function exportedName(node: AstNode, includeOtherForms: boolean): string | undefined {
  if (
    node.type !== 'ExportSpecifier' &&
    !(includeOtherForms && node.type === 'ExportNamespaceSpecifier')
  )
    return undefined;
  return identifierName(node.exported) ?? stringValue(node.exported);
}

/**
 * The module a config's `createApp` comes from, when the config re-exports it
 * rather than defining it. Imports are hoisted, so an `export { x as createApp }`
 * of an imported `x`, aliased or not and wherever the import sits, re-exports
 * that import's module. An explicit `createApp` export, or a local `createApp`,
 * wins over an `export *`. The dotenv reader also handles namespace exports
 * and uses a default export when there is no named entry.
 */
export function findReexportedCreateApp(
  program: AstNode,
  includeOtherForms = false,
): ReexportedCreateApp | undefined {
  const body = nodeList(program.body);
  const importedFrom = new Map(
    valueImports(program).map((entry) => [entry.local, entry.specifier]),
  );
  let localCreateApp = false;
  for (const statement of body) {
    localCreateApp ||= topLevelDeclaresCreateApp(statement);
    if (
      statement.type === 'ExportNamedDeclaration' &&
      statement.exportKind !== 'type' &&
      nodeList(statement.specifiers).some(
        (entry) =>
          exportedName(entry, includeOtherForms) === 'createApp' && entry.exportKind !== 'type',
      )
    )
      localCreateApp = true;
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
    if (includeOtherForms && !localCreateApp && statement.type === 'ExportDefaultDeclaration') {
      const from = importedFrom.get(identifierName(statement.declaration) ?? '');
      if (from !== undefined) record(from, statement);
      continue;
    }
    if (statement.type !== 'ExportNamedDeclaration' || statement.exportKind === 'type') continue;
    const source = stringValue(statement.source);
    for (const entry of nodeList(statement.specifiers)) {
      const name = exportedName(entry, includeOtherForms);
      if (
        (name !== 'createApp' && !(includeOtherForms && !localCreateApp && name === 'default')) ||
        entry.exportKind === 'type'
      )
        continue;
      const from = source ?? importedFrom.get(identifierName(entry.local) ?? '');
      if (from !== undefined) record(from, statement);
    }
  }
  return found === undefined ? undefined : { specifier: found.specifier, line: found.line };
}

function optionFromObjectFact(object: ObjectFact | undefined, key: string): PluginNameFact {
  if (object === undefined || !object.complete) return { kind: 'opaque' };
  const value = object.properties.get(key);
  if (value === undefined) return { kind: 'absent' };
  const literal = stringValue(value);
  return literal === undefined ? { kind: 'opaque' } : { kind: 'literal', value: literal };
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

/** Reads only literal option shapes, using the objects collected by the config walk. */
function optionsObject(value: AstNode | undefined, state: WalkState): ObjectFact | undefined {
  const inner = unwrapValue(value);
  return inner?.type === 'ObjectExpression' ? state.objects.get(startOf(inner)) : undefined;
}

/** Empty arrays add no strategy. An opaque value or spread adds uncertainty. */
function arrayEntries(value: AstNode | undefined): readonly AstNode[] | undefined {
  if (value === undefined) return [];
  const inner = unwrapValue(value);
  if (inner?.type !== 'ArrayExpression' || !Array.isArray(inner.elements)) return undefined;
  return inner.elements.every((entry) => isNode(entry) && entry.type !== 'SpreadElement')
    ? nodeList(inner.elements)
    : undefined;
}

function usesDefaultCredential(value: AstNode | undefined, expected: string): boolean {
  return value === undefined || stringValue(unwrapValue(value))?.toLowerCase() === expected;
}

function tokenOnlyAuthFact(state: WalkState): boolean {
  const calls = authCalls(state);
  const call = calls[0];
  if (calls.length !== 1 || !call?.direct || call.argumentCount !== 1) return false;
  const auth = optionsObject(call.argument, state);
  if (!auth?.complete || ['session', 'signIn', 'apiKey'].some((key) => auth.properties.has(key)))
    return false;
  const issuers = arrayEntries(auth.properties.get('issuers'));
  const strategies = arrayEntries(auth.properties.get('strategies'));
  if (
    issuers === undefined ||
    issuers.some((issuer) => optionsObject(issuer, state)?.complete !== true) ||
    strategies?.length !== 0
  )
    return false;
  const jwt = auth.properties.get('jwt');
  if (jwt === undefined) return issuers.length > 0;
  const settings = optionsObject(jwt, state);
  return (
    settings?.complete === true &&
    usesDefaultCredential(settings.properties.get('header'), 'authorization') &&
    usesDefaultCredential(settings.properties.get('scheme'), 'bearer')
  );
}

function setsSecurity(options: ObjectFact | undefined): boolean {
  return ['securitySchemes', 'security', 'deriveSecurity'].some(
    (key) => options?.properties.has(key) === true,
  );
}

function openApiCallSecurity(call: PendingFactoryCall, state: WalkState): OpenApiSecurityFact {
  const options = optionsObject(call.argument, state);
  if (setsSecurity(options)) return 'set';
  const documents = options?.properties.get('documents');
  if (documents !== undefined) {
    const map = optionsObject(documents, state);
    const definitions = [...(map?.properties.values() ?? [])].map((value) =>
      optionsObject(value, state),
    );
    if (definitions.some(setsSecurity)) return 'set';
    if (!map?.complete || definitions.some((definition) => !definition?.complete))
      return 'unconfirmed';
  }
  return call.direct &&
    (call.argumentCount === 0 || (call.argumentCount === 1 && options?.complete === true))
    ? 'editable'
    : 'unconfirmed';
}

function openApiSecurityFact(state: WalkState): OpenApiSecurityFact {
  const calls = state.pendingFactoryCalls.filter(
    (call) => call.pkg === 'openapi-plugin' && call.factory === 'OpenApiPlugin',
  );
  const facts = calls.map((call) => openApiCallSecurity(call, state));
  if (facts.includes('set')) return 'set';
  if (facts.length > 1) return 'unconfirmed';
  return facts[0] ?? 'absent';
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
  if (isUnsetValue(value)) return { state: emptyArmState(value), name: { kind: 'absent' } };
  if (childKey !== undefined) {
    const parentObject =
      value.type === 'ObjectExpression' ? state.objects.get(startOf(value)) : undefined;
    if (parentObject === undefined || !parentObject.complete)
      return { state: 'unknown', name: { kind: 'opaque' } };
    value = parentObject.properties.get(childKey);
    if (value === undefined) return { state: 'absent', name: { kind: 'absent' } };
    if (isUnsetValue(value)) return { state: emptyArmState(value), name: { kind: 'absent' } };
  }
  return {
    state: 'set',
    name:
      value.type === 'ObjectExpression'
        ? optionFromObjectFact(state.objects.get(startOf(value)), 'name')
        : { kind: 'opaque' },
  };
}

/** The options that name a plugin's backend; no plugin has two of them. */
const BACKEND_OPTIONS = ['adapter', 'store', 'provider', 'transport'] as const;

/** One statically visible option of a plugin call. */
function callOption(
  call: PendingFactoryCall,
  keys: readonly string[],
  state: WalkState,
): PluginNameFact {
  if (call.argument === undefined) return { kind: 'absent' };
  if (call.argument.type !== 'ObjectExpression') return { kind: 'opaque' };
  const object = state.objects.get(startOf(call.argument));
  return optionFromObjectFact(object, keys.find((key) => object?.properties.has(key)) ?? keys[0]!);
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
    name: callOption(call, ['name'], state),
    backend: callOption(call, BACKEND_OPTIONS, state),
  }));
}

/**
 * The `messaging` property of a `CloudflarePlugin` factory call whose first
 * argument is an object literal, or undefined when no call has one.
 *
 * Read from the walked objects, whose entries skip spread elements: the Workers
 * scaffold's call carries a conditional `waitUntil` spread, which a
 * literal-entries reader refuses and this walk reads past. A computed key never
 * reaches `properties`, so it does not count.
 */
function cloudflareMessagingOption(state: WalkState): AstNode | undefined {
  for (const call of state.pendingFactoryCalls) {
    if (call.pkg !== 'cloudflare-plugin' || call.factory !== 'CloudflarePlugin') continue;
    const argument = call.argument;
    if (argument === undefined || argument.type !== 'ObjectExpression') continue;
    const option = state.objects.get(startOf(argument))?.properties.get('messaging');
    if (option !== undefined) return option;
  }
  return undefined;
}

/** Whether the Workers `messaging` option configures request/reply. */
function cloudflareRpcFact(
  option: AstNode | undefined,
  state: WalkState,
): ConfigAst['cloudflareMessagingRpc'] {
  if (option === undefined) return 'absent';
  const fact = option.type === 'ObjectExpression' ? state.objects.get(startOf(option)) : undefined;
  if (fact?.properties.has('rpc') === true) return 'set';
  return fact?.complete === true ? 'absent' : 'unknown';
}

/**
 * Whether a `ServiceDiscoveryPlugin` call still passes the template's empty
 * static map. A map the project filled in is its own and does not count.
 */
function hasEmptyStaticDiscovery(state: WalkState): boolean {
  return state.pendingFactoryCalls.some((call) => {
    if (call.pkg !== 'service-discovery-plugin' || call.factory !== 'ServiceDiscoveryPlugin')
      return false;
    const options =
      call.argument === undefined ? undefined : state.objects.get(startOf(call.argument));
    if (options === undefined || !options.complete || options.properties.size !== 2) return false;
    const provider = options.properties.get('provider');
    const services = options.properties.get('services');
    return (
      stringLiteral(provider)?.value === 'static' &&
      services?.type === 'ObjectExpression' &&
      nodeList(services.properties).length === 0
    );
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
 * one outcome: a syntax error, a parse timeout, a stack overflow on deep
 * nesting, or a result with no program reads as unparsable. Callers that have
 * a fallback for ordinary syntax errors can opt to report timeouts separately.
 *
 * @param parser - The loaded parser
 * @param source - The source, already counted against the parse budget
 * @param jsx - Whether the file may hold JSX, which a `.ts` file cannot
 * @param pathOnTimeout - When set, report a timeout for this path instead of returning undefined
 * @returns The program and comments, or undefined when the source cannot be parsed
 */
export function parseFile(
  parser: ConfigParser,
  source: string,
  jsx = false,
  pathOnTimeout?: string,
): ParsedFile | undefined {
  try {
    const options = jsx
      ? { ...CONFIG_PARSER_OPTIONS, plugins: [...CONFIG_PARSER_PLUGINS, 'jsx' as const] }
      : CONFIG_PARSER_OPTIONS;
    const file = parser.parse(source, options) as {
      readonly program?: unknown;
      readonly comments?: unknown;
    };
    return isNode(file.program)
      ? { program: file.program, comments: nodeList(file.comments) }
      : undefined;
  } catch (error) {
    if (error instanceof ConfigParseTimeoutError && pathOnTimeout !== undefined)
      throw new ConfigParseTimeoutError(error.reason, pathOnTimeout);
    if (error instanceof SyntaxError || error instanceof RangeError) return undefined;
    throw error;
  }
}

function failedAst(reason: string, line: number, timeout?: ConfigParseTimeoutReason): ConfigAst {
  return {
    references: new Set(),
    calls: new Set(),
    imports: new Set(),
    importLocals: new Map(),
    factoryCalls: [],
    starterCalls: [],
    starterOwnedPackages: new Set(),
    workers: false,
    cloudflareMessaging: false,
    cloudflareMessagingRpc: 'unknown',
    emptyStaticDiscovery: false,
    authSignedValues: 'unknown',
    authSignedValuesSource: 'unconfirmed',
    sessionOptions: unknownSessionOptions('unconfirmed'),
    tokenOnlyAuth: false,
    openApiSecurity: 'absent',
    undecidable: { reason, line, ...(timeout === undefined ? {} : { timeout }) },
  };
}

/**
 * The packages the starters this file uses register. Importing a starter, or a type
 * of it, registers nothing; `buildRestPlugins()` counts as much as `createRestApp()`.
 */
function starterOwnedPackages(state: WalkState): ReadonlySet<string> {
  const used = STARTER_ARMS.filter(({ pkg }) =>
    [...(state.starterImports.get(pkg) ?? [])].some((local) => state.references.has(local)),
  );
  return new Set(used.flatMap(({ arms }) => [...arms.keys()]));
}

function parseErrorLine(error: SyntaxError | RangeError, fallback: number): number {
  const loc = (error as Error & { readonly loc?: { readonly line?: unknown } }).loc;
  return typeof loc?.line === 'number' ? loc.line : fallback;
}

/**
 * Parses and analyses one config without executing it.
 *
 * Syntax and stack failures become undecidable wiring data. A timeout also
 * marks the source unreadable so callers can report it or refuse an edit.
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
    importLocals: new Map(),
    factoryImports: new Map(),
    namespaceImports: new Map(),
    constBindings: new Set(),
    registerIdentifiers: new Set(),
    registeredArrays: new Set(),
    pluginsArrays: new Set(),
    objects: new Map(),
    functionReturns: new Map(),
    pendingFactoryCalls: [],
    pendingStarterCalls: [],
    starterImports: new Map(),
    workers: false,
    stop: undefined,
  };
  try {
    const file = parser.parse(source, CONFIG_PARSER_OPTIONS);
    const program: unknown = file.program;
    if (!isNode(program)) throw new Error('Babel returned no program AST');
    walkNode(program, ROOT_CONTEXT, state);
    const reexportedCreateApp = findReexportedCreateApp(program);
    const delegatedCreateApp =
      reexportedCreateApp === undefined ? findDelegatedCreateApp(program) : undefined;
    const authSignedValues = authSignedValuesFact(state);
    const cloudflareMessaging = cloudflareMessagingOption(state);
    return {
      references: state.references,
      calls: state.calls,
      imports: state.imports,
      importLocals: state.importLocals,
      factoryCalls: finalizeFactoryCalls(state),
      starterCalls: finalizeStarterCalls(state),
      starterOwnedPackages: starterOwnedPackages(state),
      workers: state.workers,
      cloudflareMessaging: cloudflareMessaging !== undefined,
      cloudflareMessagingRpc: cloudflareRpcFact(cloudflareMessaging, state),
      emptyStaticDiscovery: hasEmptyStaticDiscovery(state),
      authSignedValues: authSignedValues.state,
      authSignedValuesSource: authSignedValues.source,
      sessionOptions: sessionOptionsFact(state),
      tokenOnlyAuth: tokenOnlyAuthFact(state),
      openApiSecurity: openApiSecurityFact(state),
      ...(state.stop === undefined
        ? {}
        : { undecidable: { reason: state.stop.reason, line: state.stop.line } }),
      ...(reexportedCreateApp === undefined ? {} : { reexportedCreateApp }),
      ...(delegatedCreateApp === undefined ? {} : { delegatedCreateApp }),
    };
  } catch (error) {
    if (error instanceof ConfigParseTimeoutError) return failedAst(error.reason, 1, error.reason);
    if (!(error instanceof SyntaxError) && !(error instanceof RangeError)) throw error;
    const line = parseErrorLine(error, state.currentLine);
    return failedAst(`could not parse: ${error.message}`, line);
  }
}

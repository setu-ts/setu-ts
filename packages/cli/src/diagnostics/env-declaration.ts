/**
 * Reading a configuration's `envFilePath` from the parsed syntax tree.
 *
 * The CLI writes generated keys and secrets into the dotenv file an
 * application loads, so it must know which file that is without executing the
 * configuration. This reader parses the file with the parser
 * {@linkcode loadConfigParser} provides. Iterative passes index the file's
 * bindings, calls and uses. The reader then combines the recognised loading
 * calls with the facts about how the application is composed.
 *
 * An uncertain declaration reads `unreadable`, so commands that rely on
 * this reader can report a generated value for manual setup.
 *
 * The walks use explicit stacks and visit each node a constant number of
 * times. The properties, spreads and paths read during resolution are bounded.
 *
 * @module
 */
import type { AstNode } from './ast.ts';
import {
  identifierName,
  isFunctionNode,
  isNode,
  nodeList,
  stringValue,
  unwrapValue,
  VALUE_WRAPPERS,
} from './ast.ts';
import { findReexportedCreateApp, loadConfigParser, parseFile } from './config-ast.ts';
import { DEVTOOL_SOURCES_MODULE, GENERATED_PLUGIN_LISTS } from '../constants.ts';
import {
  APPLICATION_BUILDERS,
  applicationOrigin,
  promiseResolution,
} from './delegated-create-app.ts';
import {
  AST_METADATA,
  indexConfigBindings,
  localFunction,
  LOGICAL_ASSIGNMENTS,
  type ConfigBinding,
  type ConfigBindings,
  type ConfigPosition,
} from './config-bindings.ts';
import { packageOf, resolveCandidates, valueImports } from './import-bindings.ts';
import { readEnvFilePath } from '../templates/env-file.ts';

/** What a configuration's `envFilePath` property says, read without executing it. */
export type EnvFileDeclaration =
  | { readonly kind: 'paths'; readonly paths: readonly string[] }
  | { readonly kind: 'absent' | 'unreadable' };

/** The module specifiers whose exported factories the reader recognises. */
const CONFIG_PLUGIN_SPECIFIER = '@setu-ts/config-plugin';

/**
 * The recognised factories, by module specifier. `ConfigPlugin(options)` and
 * `loadConfig(runtime, options)` carry the loading options directly; every
 * starter factory carries them at `options.config`.
 */
const RECOGNIZED_EXPORTS: ReadonlyMap<string, readonly string[]> = new Map([
  ['@setu-ts/kernel', ['createApplication']],
  [CONFIG_PLUGIN_SPECIFIER, ['ConfigPlugin', 'loadConfig']],
  ['@setu-ts/rest-starter', ['createRestApp', 'buildRestPlugins']],
  ['@setu-ts/microservice-starter', ['createMicroserviceApp', 'buildMicroservicePlugins']],
  [
    '@setu-ts/full-stack-starter',
    ['createFullStackApp', 'buildFullStackPlugins', 'createFullStackAppFromConfig'],
  ],
]);

const BUILDERS: ReadonlySet<string> = new Set([...APPLICATION_BUILDERS.values()].flat());

/** Every recognised factory's name. */
const RECOGNIZED_NAMES: ReadonlySet<string> = new Set([...RECOGNIZED_EXPORTS.values()].flat());

/** The exports whose loading options are the SECOND call argument. */
const SECOND_ARGUMENT_EXPORTS: ReadonlySet<string> = new Set([
  'loadConfig',
  'createFullStackAppFromConfig',
]);

/** The zero-based index of the argument holding a recognised factory's loading options. */
function optionsIndexOf(name: string): number {
  return SECOND_ARGUMENT_EXPORTS.has(name) ? 1 : 0;
}

/** Whether an import is a plugin list the CLI itself writes, which never holds a `ConfigPlugin`. */
function isGeneratedList(specifier: string, imported: string | undefined): boolean {
  return Object.values(GENERATED_PLUGIN_LISTS).some(
    (list) => list.name === imported && list.specifier === specifier,
  );
}

/** What the file's imports bind, by local name. */
interface ImportedLocals {
  /** Recognised factories. */
  readonly functions: ReadonlyMap<string, { readonly specifier: string; readonly name: string }>;
  /** Recognised packages imported as a namespace. */
  readonly namespaces: ReadonlyMap<string, string>;
  /** The generated plugin lists. */
  readonly generatedLists: ReadonlyMap<string, string>;
  /** Whether `DEVTOOL_SOURCES` comes from the file the CLI keeps. */
  readonly devtoolSources: boolean;
  /** Whether the generated imports include an additional binding or a namespace. */
  readonly generatedUntrusted: boolean;
}

/** The follow limit, so chains and cycles end (`const a = b; const b = a`). */
const FOLLOW_LIMIT = 8;

/** How many options, spreads and list entries one file may cost before the reader refuses. */
const SPREAD_WORK_LIMIT = 10_000;

/** How deep the spread analysis may follow nested literals before refusing. */
const SPREAD_DEPTH_LIMIT = 64;

/** How many type wrappers (`x!`, `x as T`) one value may stand in, since each reading passes them all. */
const WRAPPER_LIMIT = 64;

/** The longest dotenv path read, since each call that names one checks it again. */
const PATH_LENGTH_LIMIT = 1_024;

/** Whether a recognised factory is a starter, so its options live at `config`. */
function isStarter(name: string): boolean {
  return name !== 'ConfigPlugin' && name !== 'loadConfig';
}

/** TypeScript nodes whose subtree can hold a value position. */
const VALUE_BEARING_TS: ReadonlySet<string> = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'TSInstantiationExpression',
  'TSParameterProperty',
  'TSModuleDeclaration',
  'TSModuleBlock',
  'TSEnumDeclaration',
  'TSEnumBody',
  'TSEnumMember',
  'TSImportEqualsDeclaration',
  'TSExternalModuleReference',
  'TSQualifiedName',
  'TSExportAssignment',
]);

/** Whether a node's whole subtree is type-level (members there are not uses). */
export function isTypeOnlyNode(node: AstNode): boolean {
  return node.type.startsWith('TS') && !VALUE_BEARING_TS.has(node.type);
}

/** One recognised factory call with its argument list, spreads included. */
interface RecognizedCall {
  /** The exported name the call invokes. */
  readonly name: string;
  /** The argument nodes in order; a spread argument is a `SpreadElement`. */
  readonly args: readonly AstNode[];
}

/** Everything the one walk collects, plus the misuse flag the walk sets. */
interface WalkFacts {
  /** A second declaration can shadow a recognised factory import. */
  readonly declarations: Map<string, number>;
  /** How often each binding is read in a value position. */
  readonly references: Map<ConfigBinding, number>;
  readonly scope: ConfigBindings | undefined;
  /** The bindings used in a way that could change the object they hold. */
  readonly changeable: Set<ConfigBinding>;
  /** The nodes of the recognised factory calls. */
  readonly callNodes: Set<AstNode>;
  /** The same calls with their names and arguments, by node. */
  readonly recognized: Map<AstNode, RecognizedCall>;
  readonly localPluginDeclarations: Map<AstNode, boolean>;
  readonly localLoops: Map<ConfigBinding, boolean>;
  /** Options, spreads and list entries read so far, held under {@linkcode SPREAD_WORK_LIMIT}. */
  spreadWork: number;
  /** A configuration package or a project module is loaded in a way the reader does not follow. */
  delegated: boolean;
  /** The values that must be plugin lists written in this file. */
  readonly lists: AstNode[];
  /** The options of each `createApplication` call. */
  readonly appOptions: AstNode[];
  readonly applications: AstNode[];
  readonly loadCalls: Set<AstNode>;
  readonly valueReferences: Set<AstNode>;
  readonly argumentReaders: Set<AstNode>;
  generatedUntrusted: boolean;
  /** Whether `DEVTOOL_SOURCES` is the CLI's own list of development sources. */
  readonly devtoolSources: boolean;
  /** The `devtool` parameter declared by `createApp`. */
  readonly devtoolParameter: ConfigBinding | undefined;
  /** Whether a devtool value is used in a way the CLI never writes, which could change it. */
  devtoolChangeable: boolean;
  /** A recognised function could be aliased, or a value stands in too many type wrappers. */
  misused: boolean;
  /** Where the name `envFilePath` occurs outside a type: the node holding each use. */
  readonly nameUses: Set<AstNode>;
  /** The object members that answered a call, which are no other use of the name. */
  readonly answered: Set<AstNode>;
}

/** Where a name's value can be read: a node, `undefined`, or nowhere. */
type FollowedValue =
  | { readonly kind: 'node'; readonly node: AstNode }
  | { readonly kind: 'undefined' }
  | { readonly kind: 'unknown' };

/** What an object literal says about one property and about `instance`. */
interface ObjectReading {
  /** Whether the literal sets `instance`, which ignores `envFilePath`. */
  readonly instance: 'set' | 'maybe' | 'clear' | 'untouched';
  /** The property's last value and the member that holds it, `unknown`, or untouched. */
  readonly prop:
    | { readonly kind: 'clear' }
    | { readonly kind: 'unknown' }
    | { readonly kind: 'value'; readonly node: AstNode; readonly member: AstNode };
}

/** What a spread can contribute for one property and for `instance`. */
interface SpreadReading {
  prop: 'absent' | 'maybe';
  instance: ObjectReading['instance'];
}

/** One frame of the explicit walk stack. */
interface WalkFrame {
  readonly node: AstNode;
  readonly parent: AstNode | undefined;
  readonly key: string | undefined;
  /** Every node under a type-only ancestor: its names are not uses. */
  readonly inType: boolean;
  readonly inNamespaceOrEnum: boolean;
  readonly insideImport: boolean;
  /** Whether identifiers in this subtree bind rather than reference. */
  readonly binding: boolean;
  /** Inside the arguments of a recognised call, which changes no option it is given. */
  readonly inOptions: boolean;
  readonly outer: WalkFrame | undefined;
  /** How many type wrappers directly hold this node. */
  readonly wrappers: number;
}

/** The initial frame: the whole program, in value space. */
function rootFrame(program: AstNode): WalkFrame {
  return {
    node: program,
    parent: undefined,
    key: undefined,
    inType: false,
    inNamespaceOrEnum: false,
    insideImport: false,
    binding: false,
    inOptions: false,
    outer: undefined,
    wrappers: 0,
  };
}

/** The nodes whose `id` declares a name. */
const NAMED_DECLARATIONS: ReadonlySet<string> = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ClassDeclaration',
  'ClassExpression',
  'TSEnumDeclaration',
  'TSModuleDeclaration',
]);

/** Whether a field of a parent is a binding position. */
function isBindingPosition(parent: AstNode, key: string): boolean {
  if (parent.type === 'VariableDeclarator') return key === 'id';
  // Only a function, a method or an arrow function has `params`.
  if (key === 'params') return true;
  if (parent.type === 'CatchClause') return key === 'param';
  return key === 'id' && NAMED_DECLARATIONS.has(parent.type);
}

/**
 * The binding flag of one child field, following patterns into their bound
 * names and out of a default value's expression.
 */
function childBinding(parent: AstNode, key: string, binding: boolean): boolean {
  if (binding) {
    return !(
      (parent.type === 'ObjectProperty' && key === 'key' && parent.computed === true) ||
      (parent.type === 'AssignmentPattern' && key === 'right')
    );
  }
  return isBindingPosition(parent, key);
}

function count<K>(counts: Map<K, number>, key: K): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/**
 * Recognises a factory call: a direct or renamed local, or a member of a
 * namespace import, of one of {@linkcode RECOGNIZED_EXPORTS}' exports.
 *
 * @param node - The call expression
 * @param functionLocals - Recognised named imports, by local binding
 * @param namespaceLocals - Recognised namespace imports, by local binding
 * @returns The call, or undefined when the callee is not recognised
 */
function recognizeCall(
  node: AstNode,
  functionLocals: ReadonlyMap<string, { readonly specifier: string; readonly name: string }>,
  namespaceLocals: ReadonlyMap<string, string>,
): RecognizedCall | undefined {
  const callee = node.callee;
  if (!isNode(callee)) return undefined;
  const direct = identifierName(callee);
  if (direct !== undefined) {
    const binding = functionLocals.get(direct);
    if (binding === undefined) return undefined;
    return { name: binding.name, args: argumentNodes(node) };
  }
  if (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression')
    return undefined;
  const namespace = identifierName(callee.object);
  const specifier = namespace === undefined ? undefined : namespaceLocals.get(namespace);
  const names = specifier === undefined ? undefined : RECOGNIZED_EXPORTS.get(specifier);
  if (names === undefined) return undefined;
  const property =
    callee.computed === true ? stringValue(callee.property) : identifierName(callee.property);
  if (property === undefined || !names.includes(property)) return undefined;
  return { name: property, args: argumentNodes(node) };
}

/** The argument nodes of a call, spreads included, holes skipped. */
function argumentNodes(node: AstNode): readonly AstNode[] {
  return Array.isArray(node.arguments) ? node.arguments.filter(isNode) : [];
}

/** Whether the frame's node is its parent call's callee. */
function isCalleeOf(parent: AstNode | undefined, key: string | undefined): boolean {
  return (
    key === 'callee' &&
    (parent?.type === 'CallExpression' || parent?.type === 'OptionalCallExpression')
  );
}

/**
 * Collects the recognised calls and value uses in one iterative pass.
 *
 * @param program - The parsed program
 * @param imports - What the file's imports bind
 * @param scope - The lexical bindings of the file, when it imports a recognised factory
 * @returns The collected facts
 */
function collectFacts(
  program: AstNode,
  imports: ImportedLocals,
  scope: ConfigBindings | undefined,
): WalkFacts {
  const factory = scope?.top.get('createApp')?.fn;
  const candidate =
    factory?.type === 'FunctionDeclaration'
      ? nodeList(factory.params).find((param) => identifierName(param) === 'devtool')
      : undefined;
  const { functions: functionLocals, namespaces: namespaceLocals } = imports;
  const facts: WalkFacts = {
    declarations: new Map(),
    references: new Map(),
    scope,
    devtoolParameter: candidate === undefined ? undefined : scope?.bindings.get(candidate),
    changeable: new Set(),
    callNodes: new Set(),
    recognized: new Map(),
    localPluginDeclarations: new Map(),
    localLoops: new Map(),
    spreadWork: 0,
    delegated: false,
    lists: [],
    appOptions: [],
    applications: [],
    loadCalls: new Set(),
    valueReferences: new Set(),
    argumentReaders: new Set(),
    generatedUntrusted: imports.generatedUntrusted,
    devtoolSources: imports.devtoolSources,
    devtoolChangeable: false,
    misused: false,
    nameUses: new Set(),
    answered: new Set(),
  };
  const stack: WalkFrame[] = [rootFrame(program)];
  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    const { node, parent, key } = frame;
    if (frame.inType) continue;

    if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
      const call = recognizeCall(node, functionLocals, namespaceLocals);
      if (call !== undefined) {
        if (frame.inNamespaceOrEnum) facts.misused = true;
        if (BUILDERS.has(call.name)) facts.applications.push(node);
        if (call.name === 'createApplication') {
          const [options] = call.args;
          if (options !== undefined) facts.appOptions.push(options);
        } else {
          if (call.name === 'loadConfig') facts.loadCalls.add(node);
        }
        facts.callNodes.add(node);
        facts.recognized.set(node, call);
      } else {
        const namespace = identifierName(node.callee);
        if (namespace !== undefined && namespaceLocals.has(namespace)) {
          // Calling the namespace object itself could invoke anything it holds.
          facts.misused = true;
        }
      }
    } else if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
      const namespace = identifierName(node.object);
      const specifier = namespace === undefined ? undefined : namespaceLocals.get(namespace);
      const names = specifier === undefined ? undefined : RECOGNIZED_EXPORTS.get(specifier);
      const property =
        node.computed === true ? stringValue(node.property) : identifierName(node.property);
      if (
        names !== undefined &&
        (property === undefined || (names.includes(property) && !isCalleeOf(parent, key)))
      ) {
        // A recognised export read off its namespace without calling it there
        // can be bound to another name and called anywhere, and a computed
        // name can be any export.
        facts.misused = true;
      }
    } else if (node.type === 'ImportDeclaration') {
      for (const entry of nodeList(node.specifiers)) {
        const local = identifierName(entry.local);
        if (local !== undefined) count(facts.declarations, local);
      }
    } else if (node.type === 'TSImportEqualsDeclaration') {
      const local = identifierName(node.id);
      if (local !== undefined) count(facts.declarations, local);
    } else if (node.type === 'Identifier') {
      inspectIdentifier(frame, facts, functionLocals, namespaceLocals);
    } else if (node.type === 'StringLiteral' || node.type === 'TemplateLiteral') {
      inspectText(frame, facts);
    }

    if (frame.wrappers > WRAPPER_LIMIT) facts.misused = true;
    collectComposition(frame, facts);
    facts.devtoolChangeable ||= changesDevtoolValue(frame, facts);
    facts.generatedUntrusted ||= changesGeneratedList(frame, facts, imports);

    const subtreeInType = frame.inType || isTypeOnlyNode(node);
    const uncertainTypeScope =
      node.type === 'TSEnumDeclaration' ||
      (node.type === 'TSModuleDeclaration' &&
        isNode(node.id) &&
        (scope?.bindings.get(node.id)?.namespaceBlocks ?? 0) > 1);
    for (const [field, value] of Object.entries(node)) {
      if (AST_METADATA.has(field)) continue;
      const common = {
        parent: node,
        key: field,
        inType: subtreeInType,
        inNamespaceOrEnum: frame.inNamespaceOrEnum || uncertainTypeScope,
        insideImport: frame.insideImport || node.type === 'ImportDeclaration',
        binding: childBinding(node, field, frame.binding),
        inOptions:
          (field === 'arguments' && facts.callNodes.has(node)) ||
          (frame.inOptions && OPTION_PARTS.has(node.type)),
        outer: frame,
        wrappers: VALUE_WRAPPERS.has(node.type) ? frame.wrappers + 1 : 0,
      };
      if (Array.isArray(value)) {
        for (const child of nodeList(value)) stack.push({ node: child, ...common });
      } else if (isNode(value)) {
        stack.push({ node: value, ...common });
      }
    }
  }
  return facts;
}

/**
 * Records plugin lists and module loading outside the recognised imports.
 */
function collectComposition(frame: WalkFrame, facts: WalkFacts): void {
  const { node, parent, key } = frame;
  if (CALL_TYPES.has(node.type)) {
    const callee = isNode(node.callee) ? node.callee : undefined;
    const [first] = argumentNodes(node);
    if (first === undefined) return;
    if (callee?.type === 'Import') facts.delegated ||= mayHoldConfiguration(first);
    return;
  }
  if (node.type === 'ImportExpression' && isNode(node.source)) {
    facts.delegated ||= mayHoldConfiguration(node.source);
  } else if (node.type === 'StringLiteral') {
    // Configuration packages named by loaders outside an import declaration.
    facts.delegated ||=
      RECOGNIZED_EXPORTS.has(packageOf(stringValue(node) ?? '')) &&
      !(key === 'source' && parent !== undefined && parent.type.endsWith('Declaration'));
  } else if (memberKey(node).name === 'plugins') {
    if (node.type === 'ObjectProperty') facts.lists.push(propertyValue(node));
    else if (node.type === 'ObjectMethod') facts.delegated = true;
  }
}

/** What an options object is written with; a function or another call inside it is not part of it. */
const OPTION_PARTS: ReadonlySet<string> = new Set([
  'ObjectExpression',
  'ObjectProperty',
  'SpreadElement',
  'ConditionalExpression',
  'LogicalExpression',
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
]);

const CALL_TYPES: ReadonlySet<string> = new Set(['CallExpression', 'OptionalCallExpression']);

/**
 * Whether a module loaded by `import()` can hold the configuration: any but a
 * `node:`, `bun:` or `cloudflare:` module and the framework's packages without a
 * factory the reader knows.
 * A workspace library or a path alias looks like any other package.
 */
function mayHoldConfiguration(source: AstNode): boolean {
  const specifier = stringValue(source) ?? templateCooked(source);
  if (specifier === undefined) return true;
  const name = packageOf(specifier);
  if (/^(?:node|bun|cloudflare):/.test(specifier)) return false;
  return !name.startsWith('@setu-ts/') || RECOGNIZED_EXPORTS.has(name);
}

/** The names the CLI gives the devtool's values in a configuration. */
const DEVTOOL_NAMES: ReadonlySet<string> = new Set(['devtool', 'sources', 'DEVTOOL_SOURCES']);

/** The object a member expression reads by a plain name, when it is one of the devtool's values. */
function devtoolObject(node: AstNode | undefined): string | undefined {
  if (node?.type !== 'MemberExpression' && node?.type !== 'OptionalMemberExpression')
    return undefined;
  const object = node.computed === true ? undefined : identifierName(node.object);
  return object !== undefined && DEVTOOL_NAMES.has(object) ? object : undefined;
}

const COMPARISONS: ReadonlySet<unknown> = new Set([
  '===',
  '!==',
  '==',
  '!=',
  '<',
  '>',
  '<=',
  '>=',
  'in',
  'instanceof',
]);

function isValueReference({ parent, key, binding, insideImport }: WalkFrame): boolean {
  if (binding || insideImport) return false;
  if (parent?.type === 'ExportSpecifier' && key === 'exported') return false;
  if (parent?.type === 'TSQualifiedName' && key === 'right') return false;
  if (key === 'key' && parent?.computed !== true) return false;
  return !(
    key === 'property' &&
    (parent?.type === 'MemberExpression' || parent?.type === 'OptionalMemberExpression') &&
    parent.computed !== true
  );
}

function isCompared(node: AstNode | undefined): boolean {
  return node?.type === 'BinaryExpression' && COMPARISONS.has(node.operator);
}

function isEmptyLiteral(value: unknown, type: string, field: string): boolean {
  return (
    isNode(value) && value.type === type && Array.isArray(value[field]) && value[field].length === 0
  );
}

function isSourceChoice(node: AstNode | undefined): boolean {
  const test = isNode(node?.test) ? node.test : undefined;
  return (
    node?.type === 'ConditionalExpression' &&
    test?.type === 'BinaryExpression' &&
    test.operator === '===' &&
    identifierName(test.left) === 'devtool' &&
    identifierName(test.right) === 'undefined' &&
    isEmptyLiteral(node.consequent, 'ObjectExpression', 'properties') &&
    identifierName(node.alternate) === 'DEVTOOL_SOURCES'
  );
}

/** Recognises the value positions written by the project templates and devtool. */
function changesDevtoolValue(frame: WalkFrame, facts: WalkFacts): boolean {
  const { node, parent, key, outer } = frame;
  const object = devtoolObject(node);
  if (object !== undefined && isNode(node.object)) {
    const binding = facts.scope?.bindings.get(node.object);
    if (binding === undefined) return false;
    if (object === 'sources' && !isSourceChoice(binding.constant)) return false;
    if (object === 'devtool' && binding !== facts.devtoolParameter) return false;
    if (object === 'sources')
      return parent?.type !== 'SpreadElement' || outer?.parent?.type !== 'ObjectExpression';
    const member = identifierName(node.property);
    if (member === 'plugins')
      return !(
        parent?.type === 'LogicalExpression' &&
        parent.operator === '??' &&
        key === 'left' &&
        isEmptyLiteral(parent.right, 'ArrayExpression', 'elements') &&
        outer?.parent?.type === 'SpreadElement' &&
        outer.outer?.parent?.type === 'ArrayExpression'
      );
    return !(
      member === 'diagnostics' &&
      (isCompared(parent) ||
        (parent?.type === 'ObjectProperty' &&
          key === 'value' &&
          memberKey(parent).name === 'diagnostics' &&
          outer?.parent?.type === 'ObjectExpression'))
    );
  }
  const name = identifierName(node);
  if (name === undefined || !isValueReference(frame)) return false;
  const binding = facts.scope?.bindings.get(node);
  if (name === 'createApp' && binding !== undefined && binding === facts.scope?.top.get(name))
    return !(
      (parent?.type === 'ExportSpecifier' &&
        key === 'local' &&
        (identifierName(parent.exported) ?? stringValue(parent.exported)) === 'createApp') ||
      parent?.type === 'ExportDefaultDeclaration'
    );
  if (!DEVTOOL_NAMES.has(name)) return false;
  if (key === 'object' && devtoolObject(parent) !== undefined) return false;
  if (name === 'devtool')
    return binding !== undefined && binding === facts.devtoolParameter && !isCompared(parent);
  if (name === 'sources' && !isSourceChoice(binding?.constant)) return false;
  if (name === 'DEVTOOL_SOURCES' && binding !== facts.scope?.top.get(name)) return false;
  return !(
    name === 'DEVTOOL_SOURCES' &&
    key === 'alternate' &&
    isSourceChoice(parent) &&
    outer?.parent?.type === 'VariableDeclarator' &&
    identifierName(outer.parent.id) === 'sources'
  );
}

function generatedExport(
  node: unknown,
  facts: WalkFacts,
  imports: ImportedLocals,
): string | undefined {
  if (!isNode(node)) return undefined;
  const imported = facts.scope?.bindings.get(node)?.imported;
  return imported === undefined ? undefined : imports.generatedLists.get(imported.local);
}

function changesGeneratedList(
  frame: WalkFrame,
  facts: WalkFacts,
  imports: ImportedLocals,
): boolean {
  const { node, parent, key, outer } = frame;
  const name = generatedExport(node, facts, imports);
  if (name === undefined || !isValueReference(frame)) return false;
  const isListPosition = (parent: AstNode | undefined, key: string | undefined): boolean =>
    parent?.type === 'SpreadElement' || (parent?.type === 'ForOfStatement' && key === 'right');
  if (isListPosition(parent, key)) return false;
  return !(
    name === GENERATED_PLUGIN_LISTS.transport.name &&
    isCalleeOf(parent, key) &&
    isListPosition(outer?.parent, outer?.key)
  );
}

/**
 * Whether an expression reads one member of a value only the CLI's development
 * entry supplies: `devtool.plugins`, the parameter `createApp` takes, or
 * `sources.config`, the constant the CLI sets to its own `DEVTOOL_SOURCES`.
 * Neither holds an `envFilePath` or a `ConfigPlugin`, as long as the file only
 * reads them.
 */
function isDevtoolMember(
  node: AstNode,
  object: 'devtool' | 'sources',
  member: string,
  facts: WalkFacts,
): boolean {
  if (node.type !== 'MemberExpression' && node.type !== 'OptionalMemberExpression') return false;
  if (
    facts.devtoolChangeable ||
    node.computed === true ||
    identifierName(node.object) !== object ||
    identifierName(node.property) !== member
  )
    return false;
  const binding = isNode(node.object) ? facts.scope?.bindings.get(node.object) : undefined;
  if (binding === undefined) return false;
  if (object === 'devtool') {
    return binding === facts.devtoolParameter;
  }
  const choice = binding.constant;
  return (
    facts.devtoolSources &&
    isSourceChoice(choice) &&
    isNode(choice?.alternate) &&
    facts.scope?.bindings.get(choice.alternate) === facts.scope?.top.get('DEVTOOL_SOURCES')
  );
}

/** Checks forwarding independently of application uses and plugin lists. */
function forwardedOrigin(
  program: AstNode,
  applications: readonly AstNode[],
  indexed: ConfigBindings | undefined,
): ReturnType<typeof applicationOrigin> {
  return findReexportedCreateApp(program, true) === undefined
    ? applicationOrigin(program, new Set(applications), indexed)
    : { kind: 'elsewhere' };
}

/**
 * Checks a local class declaration or constant class expression used for construction.
 * Private members are allowed. The class has no superclass or decorators and its
 * constructor returns no value. The caller checks that its arguments are constants.
 */
function isLocalPluginClass(
  declaration: AstNode,
  binding: ConfigBinding,
  facts: WalkFacts,
  scope: ConfigBindings,
): boolean {
  if (
    declaration.superClass != null ||
    nodeList(declaration.decorators).length !== 0 ||
    !isNode(declaration.body)
  )
    return false;
  for (const use of binding.uses) {
    if (!facts.valueReferences.has(use)) continue;
    const position = outsideValueWrappers(use, scope);
    if (position?.parent.type !== 'NewExpression' || position.key !== 'callee') return false;
  }
  return nodeList(declaration.body.body).every(
    (member) =>
      (member.type === 'ClassProperty' ||
        member.type === 'ClassPrivateProperty' ||
        member.type === 'ClassMethod' ||
        member.type === 'ClassPrivateMethod') &&
      nodeList(member.decorators).length === 0 &&
      memberKey(member).constant &&
      (member.kind !== 'constructor' ||
        (scope.returns.get(member) ?? []).every((returned) => returned.type === 'ReturnStatement')),
  );
}

/** Resolves local factory calls and local construction with constant arguments. */
function isLocalPluginConstruction(
  value: AstNode,
  scope: ConfigBindings,
  facts: WalkFacts,
): boolean {
  const callee = isNode(value.callee) ? unwrapValue(value.callee) : undefined;
  const binding = callee?.type === 'Identifier' ? scope.bindings.get(callee) : undefined;
  if (binding === undefined || binding.indirect === true) return false;
  const constructs = value.type === 'NewExpression';
  const declaration = constructs ? binding.classDeclaration : localFunction(binding);
  if (declaration === undefined) return false;
  if (constructs) {
    const ownValue = declaration.type === 'ClassExpression' ? 1 : 0;
    if (
      binding.values.length !== ownValue ||
      !argumentNodes(value).every((arg) => {
        const followed = followValue(arg, 0, facts);
        return (
          followed.kind === 'undefined' ||
          (followed.kind === 'node' &&
            CONSTANT_LITERALS.has(followed.node.type) &&
            (followed.node.type !== 'TemplateLiteral' ||
              templateCooked(followed.node) !== undefined))
        );
      })
    )
      return false;
  }
  if (declaration.async === true || declaration.generator === true) return false;

  const cached = facts.localPluginDeclarations.get(declaration);
  if (cached !== undefined) return cached;
  const returned = scope.returns.get(declaration) ?? [];
  const safe = constructs
    ? isLocalPluginClass(declaration, binding, facts, scope)
    : returned.length > 0 &&
      returned.every((value) => {
        const object = unwrapValue(value);
        return object?.type === 'ObjectExpression' && isLocalObject(object, facts, 0);
      });
  facts.localPluginDeclarations.set(declaration, safe);
  return safe;
}

function localRegistration(
  call: AstNode,
  scope: ConfigBindings,
  facts: WalkFacts,
  imports: ImportedLocals,
): boolean {
  const args = argumentNodes(call);
  const [first] = args;
  if (args.length !== 1 || first === undefined) return false;
  const argument = unwrapValue(first);
  if (argument === undefined) return false;
  const isPluginCall = (call: AstNode): boolean =>
    facts.callNodes.has(call) ||
    (isNode(call.callee) && scope.bindings.get(call.callee)?.imported !== undefined);
  const isLocalPlugin = (value: AstNode): boolean =>
    (CALL_TYPES.has(value.type) && isPluginCall(value)) ||
    (value.type === 'ObjectExpression' && isLocalObject(value, facts, 0));
  if (CALL_TYPES.has(argument.type) || argument.type === 'NewExpression')
    return isLocalPlugin(argument) || isLocalPluginConstruction(argument, scope, facts);
  const name = identifierName(argument);
  if (name === undefined)
    return argument.type === 'ObjectExpression' && isLocalObject(argument, facts, 0);
  const binding = scope.bindings.get(argument);
  if (binding?.indirect === true) return false;
  if (binding?.loopLists !== undefined) {
    if (!binding.loopLists.every((list) => isLocalList(list, facts, imports, 0))) return false;
    const cached = facts.localLoops.get(binding);
    if (cached !== undefined) return cached;
    const safe = binding.values.every((value) => {
      const plain = unwrapValue(value);
      if (plain === undefined) return false;
      const name = identifierName(plain);
      if (name === undefined) return isLocalPlugin(plain);
      if (scope.bindings.get(plain)?.imported !== undefined) return true;
      const followed = followName(plain, name, 0, facts);
      return followed.kind === 'node' && isLocalPlugin(followed.node);
    });
    facts.localLoops.set(binding, safe);
    return safe;
  }
  if (binding?.imported !== undefined) return true;
  const followed = followName(argument, name, 0, facts);
  if (followed.kind !== 'node') return false;
  return isLocalPlugin(followed.node);
}

const PROMISE_MEMBERS: ReadonlySet<string> = new Set(['then', 'catch', 'finally']);

/** Where a value is used, looking through the wrappers that leave it as it is. */
export function outsideValueWrappers(
  node: AstNode,
  scope: ConfigBindings,
): ConfigPosition | undefined {
  let position = scope.positions.get(node);
  while (position?.key === 'expression' && VALUE_WRAPPERS.has(position.parent.type))
    position = scope.positions.get(position.parent);
  return position;
}

function trackedMember(
  member: AstNode,
  pending: AstNode[],
  scope: ConfigBindings,
  facts: WalkFacts,
  imports: ImportedLocals,
): boolean {
  const { name, constant } = memberKey(member);
  if (!constant || (name !== undefined && PROMISE_MEMBERS.has(name))) return false;
  const use = outsideValueWrappers(member, scope);
  const written =
    use?.parent.type === 'UpdateExpression' ||
    (use?.parent.type === 'AssignmentExpression' && use.key === 'left') ||
    (use?.parent.type === 'UnaryExpression' && use.parent.operator === 'delete');
  if (name === 'register') {
    if (
      use === undefined ||
      !isCalleeOf(use.parent, use.key) ||
      !localRegistration(use.parent, scope, facts, imports)
    )
      return false;
    pending.push(use.parent);
  }
  return !written;
}

/** Schedules the results of direct calls and checks every other reference to the helper. */
function followFunctionCalls(
  binding: ConfigBinding,
  pending: AstNode[],
  scope: ConfigBindings,
  facts: WalkFacts,
): boolean {
  for (const use of binding.uses) {
    if (!facts.valueReferences.has(use)) continue;
    const position = outsideValueWrappers(use, scope);
    if (position === undefined) return false;
    const { parent, key } = position;
    if (isCalleeOf(parent, key)) pending.push(parent);
    else if (
      parent.type !== 'ExportSpecifier' &&
      parent.type !== 'ExportDefaultDeclaration' &&
      parent.type !== 'TSExportAssignment'
    )
      return false;
  }
  return true;
}

/** Checks how the returning function is held and follows its named call sites. */
function followReturnedApplication(
  fn: AstNode,
  pending: AstNode[],
  scope: ConfigBindings,
  facts: WalkFacts,
): boolean {
  if (!isFunctionNode(fn) || fn.generator === true) return false;
  const outer = outsideValueWrappers(fn, scope);
  const self = scope.functionBindings.get(fn);
  if (fn.type === 'FunctionDeclaration' && self !== undefined) {
    return localFunction(self) === fn && followFunctionCalls(self, pending, scope, facts);
  }
  if (outer !== undefined && isCalleeOf(outer.parent, outer.key)) {
    pending.push(outer.parent);
    return self === undefined || followFunctionCalls(self, pending, scope, facts);
  }
  if (outer?.parent.type !== 'ExportDefaultDeclaration') {
    if (outer?.parent.type !== 'VariableDeclarator' || outer.key !== 'init') return false;
    const target = outer.parent.id;
    if (!isNode(target) || identifierName(target) === undefined) return false;
    const binding = scope.bindings.get(target);
    if (
      binding === undefined ||
      localFunction(binding) !== fn ||
      !followFunctionCalls(binding, pending, scope, facts)
    )
      return false;
  }
  return self === undefined || followFunctionCalls(self, pending, scope, facts);
}

/** Follows application aliases, arguments and function results through their uses. */
function usesAreLocal(scope: ConfigBindings, facts: WalkFacts, imports: ImportedLocals): boolean {
  const pending = [...facts.applications];
  const seenNodes = new Set<AstNode>();
  const seenBindings = new Set<ConfigBinding>();
  const returningFunctions = new Set<AstNode>();
  const returnedParameters = new Map<AstNode, ReadonlySet<ConfigBinding>>();
  const localCalls = new Map<
    AstNode,
    { readonly fn: AstNode; readonly params: readonly unknown[]; readonly spread: number }
  >();
  const addBinding = (target: unknown): boolean => {
    if (identifierName(target) === undefined || !isNode(target)) return false;
    const bound = scope.bindings.get(target);
    if (bound === undefined || bound.imported !== undefined) return false;
    if (!seenBindings.has(bound)) {
      seenBindings.add(bound);
      for (const use of bound.uses) if (facts.valueReferences.has(use)) pending.push(use);
    }
    return true;
  };
  const visit = (value: AstNode): boolean => {
    const position = scope.positions.get(value);
    if (position === undefined) return false;
    const { parent, key, index } = position;
    if (
      VALUE_WRAPPERS.has(parent.type) ||
      parent.type === 'AwaitExpression' ||
      (parent.type === 'ConditionalExpression' && key !== 'test') ||
      (parent.type === 'LogicalExpression' && !(key === 'left' && parent.operator === '&&'))
    ) {
      pending.push(parent);
    } else if (parent.type === 'VariableDeclarator' && key === 'init') {
      if (!addBinding(parent.id)) return false;
    } else if (parent.type === 'AssignmentExpression') {
      if (parent.operator !== '=' && !LOGICAL_ASSIGNMENTS.has(parent.operator)) return false;
      if (key === 'right' && !addBinding(parent.left)) return false;
      if (key === 'right' || LOGICAL_ASSIGNMENTS.has(parent.operator)) pending.push(parent);
    } else if (
      key === 'object' &&
      (parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression')
    ) {
      if (!trackedMember(parent, pending, scope, facts, imports)) return false;
    } else if (CALL_TYPES.has(parent.type) && key === 'arguments') {
      if (promiseResolution(parent, scope) !== undefined) {
        pending.push(parent);
        return true;
      }
      let call = localCalls.get(parent);
      if (call === undefined) {
        const callee = isNode(parent.callee) ? unwrapValue(parent.callee) : undefined;
        const fn =
          callee === undefined
            ? undefined
            : isFunctionNode(callee)
              ? callee
              : localFunction(scope.bindings.get(callee));
        if (fn === undefined || facts.argumentReaders.has(fn) || !Array.isArray(fn.params))
          return false;
        call = {
          fn,
          params: fn.params,
          spread: argumentNodes(parent).findIndex((arg) => arg.type === 'SpreadElement'),
        };
        localCalls.set(parent, call);
      }
      const param = call.params[index];
      if (identifierName(value) === undefined) {
        // A constructed value can travel through a helper that returns this
        // very parameter. Its other uses are checked below like any alias.
        let returned = returnedParameters.get(call.fn);
        if (returned === undefined) {
          const bindings = new Set<ConfigBinding>();
          for (const result of scope.returns.get(call.fn) ?? []) {
            const inner = unwrapValue(result);
            const binding = inner === undefined ? undefined : scope.bindings.get(inner);
            if (binding?.parameter?.owner === call.fn) bindings.add(binding);
          }
          returned = bindings;
          returnedParameters.set(call.fn, returned);
        }
        const target = isNode(param) ? scope.bindings.get(param) : undefined;
        if (target === undefined || !returned.has(target)) return false;
      }
      if ((call.spread >= 0 && call.spread < index) || !addBinding(param)) return false;
    } else if (
      parent.type === 'ReturnStatement' ||
      (parent.type === 'ArrowFunctionExpression' && key === 'body')
    ) {
      const fn = parent.type === 'ReturnStatement' ? scope.returnOwners.get(parent) : parent;
      if (fn === undefined) return false;
      if (!returningFunctions.has(fn)) {
        returningFunctions.add(fn);
        if (!followReturnedApplication(fn, pending, scope, facts)) return false;
      }
    } else if (!(
      parent.type === 'ExportDefaultDeclaration' ||
      parent.type === 'ExportSpecifier' ||
      parent.type === 'ExpressionStatement' ||
      (parent.type === 'UnaryExpression' && parent.operator === '!') ||
      isCompared(parent) ||
      key === 'test' ||
      (parent.type === 'LogicalExpression' && key === 'left')
    ))
      return false;
    return true;
  };
  while (pending.length > 0) {
    const value = pending.pop()!;
    if (seenNodes.has(value)) continue;
    seenNodes.add(value);
    if (!visit(value)) return false;
  }
  return true;
}

/** Whether every plugin of a list is visible: array literals, and the CLI's own lists. */
function isLocalList(
  value: AstNode,
  facts: WalkFacts,
  imports: ImportedLocals,
  depth: number,
): boolean {
  const node = unwrapValue(value);
  facts.spreadWork += 1 + nodeList(node?.elements).length;
  if (node === undefined || depth > SPREAD_DEPTH_LIMIT || facts.spreadWork > SPREAD_WORK_LIMIT)
    return false;
  const every = (parts: readonly unknown[]): boolean =>
    parts.every((part) => isNode(part) && isLocalList(part, facts, imports, depth + 1));
  if (node.type === 'ArrayExpression')
    return every(
      nodeList(node.elements)
        .filter((entry) => entry.type === 'SpreadElement')
        .map((entry) => entry.argument),
    );
  if (node.type === 'ConditionalExpression') return every([node.consequent, node.alternate]);
  if (node.type === 'LogicalExpression')
    return every(node.operator === '&&' ? [node.right] : [node.left, node.right]);
  if (node.type === 'NullLiteral' || node.type === 'BooleanLiteral') return true;
  if (CALL_TYPES.has(node.type)) {
    return (
      facts.callNodes.has(node) ||
      generatedExport(node.callee, facts, imports) === GENERATED_PLUGIN_LISTS.transport.name
    );
  }
  if (isDevtoolMember(node, 'devtool', 'plugins', facts)) return true;
  const name = identifierName(node);
  if (name === undefined) return false;
  if (generatedExport(node, facts, imports) !== undefined) return true;
  const followed = followName(node, name, 0, facts);
  if (followed.kind === 'undefined') return true;
  return followed.kind === 'node' && every([followed.node]);
}

/** Whether an options object is written here, with everything it spreads. */
function isLocalObject(value: AstNode, facts: WalkFacts, depth: number): boolean {
  return spreadableValues(value, facts, depth).every(
    (object) =>
      object === EMPTY_SPREAD ||
      (object.type === 'ObjectExpression' &&
        nodeList(object.properties).every((entry) =>
          entry.type === 'SpreadElement'
            ? isNode(entry.argument) && isLocalObject(entry.argument, facts, depth + 1)
            : memberKey(entry).constant,
        )),
  );
}

/**
 * One identifier outside a type: a binding (a declaration of its name),
 * a property key or member name (a use of the name, never a reference), or a
 * value reference.
 */
function inspectIdentifier(
  frame: WalkFrame,
  facts: WalkFacts,
  functionLocals: ReadonlyMap<string, { readonly specifier: string; readonly name: string }>,
  namespaceLocals: ReadonlyMap<string, string>,
): void {
  const { node, parent, key } = frame;
  const name = identifierName(node);
  if (name === undefined) return;
  if (name === 'envFilePath') facts.nameUses.add(parent ?? node);
  // An import binding is recorded at its declaration node.
  if (frame.insideImport || (parent?.type === 'TSImportEqualsDeclaration' && key === 'id')) return;
  if (frame.binding) {
    count(facts.declarations, name);
    return;
  }
  if (!isValueReference(frame)) return;
  // A recognised call, and a copy made for one, leave the object as it is.
  const unchanged =
    frame.inOptions &&
    (parent?.type === 'SpreadElement' || (parent !== undefined && facts.callNodes.has(parent)));
  const binding = facts.scope?.bindings.get(node);
  if (binding !== undefined) {
    facts.valueReferences.add(node);
    if (binding.argumentsOwner !== undefined) facts.argumentReaders.add(binding.argumentsOwner);
    count(facts.references, binding);
    if (!unchanged) facts.changeable.add(binding);
  }
  if (functionLocals.has(name) && !isCalleeOf(parent, key)) {
    // The recognised factory appears as a value: it can be bound to another
    // name, so no call of that name can be trusted either.
    facts.misused = true;
  }
  if (namespaceLocals.has(name)) {
    const memberObject =
      key === 'object' &&
      (parent?.type === 'MemberExpression' || parent?.type === 'OptionalMemberExpression');
    if (!memberObject) facts.misused = true;
  }
}

/** One constant text outside a type: a key or member name can be a use. */
function inspectText(frame: WalkFrame, facts: WalkFacts): void {
  const { node, parent, key } = frame;
  if (parent === undefined || (stringValue(node) ?? templateCooked(node)) !== 'envFilePath') return;
  const isNamePosition =
    (key === 'key' && (parent?.type === 'ObjectProperty' || parent?.type === 'ObjectMethod')) ||
    ((parent?.type === 'MemberExpression' || parent?.type === 'OptionalMemberExpression') &&
      key === 'property');
  if (isNamePosition) facts.nameUses.add(parent);
}

/**
 * Follows a name to its value: exactly one `const` declaration with a plain
 * name, anywhere in the file, followed at most a bounded number of steps, so
 * a cycle (`const a = b, b = a`) ends. Unless the value is a constant that
 * cannot change, a name on the way that is referenced more than once may only
 * be given to recognised calls: any other reference could change it.
 */
function followName(node: AstNode, name: string, steps: number, facts: WalkFacts): FollowedValue {
  const binding = facts.scope?.bindings.get(node);
  if (name === 'undefined' && binding === undefined) return { kind: 'undefined' };
  if (steps >= FOLLOW_LIMIT) return { kind: 'unknown' };
  if (binding?.constant === undefined || binding.values.length !== 1) return { kind: 'unknown' };
  const value = followValue(binding.constant, steps + 1, facts);
  if (value.kind !== 'node' || CONSTANT_LITERALS.has(value.node.type)) return value;
  return (facts.references.get(binding) ?? 0) > 1 && facts.changeable.has(binding)
    ? { kind: 'unknown' }
    : value;
}

/** The values nothing can change after their declaration. */
const CONSTANT_LITERALS: ReadonlySet<string> = new Set([
  'StringLiteral',
  'TemplateLiteral',
  'NullLiteral',
  'BooleanLiteral',
  'NumericLiteral',
]);

/**
 * The value a node denotes: type wrappers unwrapped, a plain identifier
 * followed by {@linkcode followName}, anything else as the node itself.
 */
function followValue(node: AstNode, steps: number, facts: WalkFacts): FollowedValue {
  const inner = unwrapValue(node);
  if (inner === undefined) return { kind: 'unknown' };
  const name = identifierName(inner);
  if (name !== undefined) return followName(inner, name, steps, facts);
  return { kind: 'node', node: inner };
}

/** The cooked text of a template literal without substitutions. */
function templateCooked(node: AstNode): string | undefined {
  if (node.type !== 'TemplateLiteral') return undefined;
  const quasis = Array.isArray(node.quasis) ? node.quasis : [];
  const expressions = Array.isArray(node.expressions) ? node.expressions : [];
  if (quasis.length !== 1 || expressions.length !== 0) return undefined;
  const only = quasis[0];
  const cooked = isNode(only)
    ? (only.value as { readonly cooked?: unknown } | undefined)
    : undefined;
  return typeof cooked?.cooked === 'string' ? cooked.cooked : undefined;
}

/** One declared path when it is valid. */
function validPath(value: string): string | undefined {
  if (value.length > PATH_LENGTH_LIMIT) return undefined;
  const read = readEnvFilePath(value);
  return read.ok ? read.path : undefined;
}

/** One path as a declaration: validated, or `unreadable` when refused. */
function pathDeclaration(value: string): EnvFileDeclaration {
  const path = validPath(value);
  return path === undefined ? { kind: 'unreadable' } : { kind: 'paths', paths: [path] };
}

/**
 * The paths a value declares: a string literal, a template literal
 * without substitutions, or a non-empty list of those — each name followed —
 * and every path {@linkcode readEnvFilePath} accepts. The value `undefined`
 * declares none; everything else cannot be read.
 */
function declaredPaths(node: AstNode, facts: WalkFacts): EnvFileDeclaration {
  const value = followValue(node, 0, facts);
  if (value.kind === 'unknown') return { kind: 'unreadable' };
  if (value.kind === 'undefined') return { kind: 'absent' };
  if (value.node.type === 'StringLiteral') {
    const text = stringValue(value.node);
    return text === undefined ? { kind: 'unreadable' } : pathDeclaration(text);
  }
  if (value.node.type === 'TemplateLiteral') {
    const cooked = templateCooked(value.node);
    return cooked === undefined ? { kind: 'unreadable' } : pathDeclaration(cooked);
  }
  if (value.node.type === 'ArrayExpression') {
    const elements = Array.isArray(value.node.elements) ? value.node.elements : [];
    // Every call that names the list reads it again.
    if (elements.length === 0 || !withinWork(value.node, facts)) return { kind: 'unreadable' };
    const paths: string[] = [];
    for (const element of elements) {
      if (!isNode(element) || element.type === 'SpreadElement') return { kind: 'unreadable' };
      const entry = followValue(element, 0, facts);
      if (entry.kind !== 'node') return { kind: 'unreadable' };
      const text =
        entry.node.type === 'StringLiteral'
          ? stringValue(entry.node)
          : entry.node.type === 'TemplateLiteral'
            ? templateCooked(entry.node)
            : undefined;
      if (text === undefined) return { kind: 'unreadable' };
      const path = validPath(text);
      if (path === undefined) return { kind: 'unreadable' };
      paths.push(path);
    }
    return { kind: 'paths', paths };
  }
  return { kind: 'unreadable' };
}

/**
 * The key an object member writes, when it is constant: an identifier, a
 * string, or a computed constant string. `constant: false` — a computed key
 * the reader cannot evaluate — could name any property.
 */
function memberKey(entry: AstNode): { readonly name?: string; readonly constant: boolean } {
  const key = isNode(entry.key) ? entry.key : isNode(entry.property) ? entry.property : entry;
  if (entry.computed !== true) {
    const name = identifierName(key) ?? stringValue(key);
    // It sets the object the missing properties are read from.
    if (name === '__proto__' && entry.shorthand !== true) return { constant: false };
    return name === undefined ? { constant: true } : { name, constant: true };
  }
  const inner = unwrapValue(key);
  if (inner === undefined) return { constant: false };
  if (inner.type === 'NumericLiteral' && typeof inner.value === 'number')
    return { name: String(inner.value), constant: true };
  if (inner.type === 'StringLiteral') {
    const name = stringValue(inner);
    return name === undefined ? { constant: false } : { name, constant: true };
  }
  if (inner.type === 'TemplateLiteral') {
    const cooked = templateCooked(inner);
    return cooked === undefined ? { constant: false } : { name: cooked, constant: true };
  }
  return { constant: false };
}

/** The value an ordinary property writes. */
function propertyValue(entry: AstNode): AstNode {
  return isNode(entry.value) ? entry.value : entry;
}

/** Classifies the value that an explicit instance property writes. */
function instanceValue(node: AstNode, facts: WalkFacts): ObjectReading['instance'] {
  let value = node;
  for (let depth = 0; depth <= SPREAD_DEPTH_LIMIT; depth++) {
    if (++facts.spreadWork > SPREAD_WORK_LIMIT) return 'maybe';
    const followed = followValue(value, 0, facts);
    if (followed.kind === 'undefined') return 'clear';
    if (followed.kind === 'unknown') return 'maybe';
    const inner = followed.node;
    if (inner.type === 'AwaitExpression' && isNode(inner.argument)) {
      value = inner.argument;
      continue;
    }
    return inner.type === 'ObjectExpression' ||
      inner.type === 'NewExpression' ||
      facts.loadCalls.has(inner)
      ? 'set'
      : 'maybe';
  }
  return 'maybe';
}

/** Charges one more reading of a literal, and says whether the limit still allows it. */
function withinWork(literal: AstNode, facts: WalkFacts): boolean {
  if (facts.spreadWork > SPREAD_WORK_LIMIT) return false;
  facts.spreadWork += 1 + nodeList(literal.properties ?? literal.elements).length;
  return facts.spreadWork <= SPREAD_WORK_LIMIT;
}

/** What a spread past the limits reads as: no object literal, so anything. */
const UNREAD_VALUE: AstNode = { type: 'Unread' };
const EMPTY_SPREAD: AstNode = { type: 'EmptySpread' };

/**
 * The values a spread argument can spread: the literal itself, both branches
 * of a condition, the right side of `c && a`, or a name followed by the
 * declaration rules. Anything else is an unknown shape; `undefined`, `null`
 * and `false` spread nothing. Depth-bounded, so nested spreads stay bounded.
 */
function spreadableValues(node: AstNode, facts: WalkFacts, depth: number): readonly AstNode[] {
  const inner = unwrapValue(node);
  // Names can be spread more than once, so the depth alone does not bound the work.
  facts.spreadWork += 1;
  if (inner === undefined || depth > SPREAD_DEPTH_LIMIT || facts.spreadWork > SPREAD_WORK_LIMIT)
    return [UNREAD_VALUE];
  if (inner.type === 'ObjectExpression') {
    // Each spread reads every member again.
    facts.spreadWork += nodeList(inner.properties).length;
    return [inner];
  }
  if (inner.type === 'ConditionalExpression') {
    const consequent = isNode(inner.consequent)
      ? spreadableValues(inner.consequent, facts, depth + 1)
      : [inner];
    const alternate = isNode(inner.alternate)
      ? spreadableValues(inner.alternate, facts, depth + 1)
      : [inner];
    return [...consequent, ...alternate];
  }
  if (inner.type === 'LogicalExpression' && inner.operator === '&&' && isNode(inner.right)) {
    return [EMPTY_SPREAD, ...spreadableValues(inner.right, facts, depth + 1)];
  }
  if (inner.type === 'NullLiteral') return [EMPTY_SPREAD];
  if (inner.type === 'BooleanLiteral' && inner.value === false) return [EMPTY_SPREAD];
  if (isDevtoolMember(inner, 'sources', 'config', facts)) return [EMPTY_SPREAD];
  if (inner.type === 'Identifier') {
    const name = identifierName(inner);
    if (name === undefined) return [inner];
    const followed = followName(inner, name, 0, facts);
    if (followed.kind === 'undefined') return [EMPTY_SPREAD];
    if (followed.kind === 'node') return spreadableValues(followed.node, facts, depth + 1);
    return [inner];
  }
  return [inner];
}

/** Combines alternatives after applying each spread to the preceding instance state. */
function spreadReading(
  argument: AstNode,
  prop: string,
  instance: ObjectReading['instance'],
  facts: WalkFacts,
  depth: number,
): SpreadReading {
  if (depth > SPREAD_DEPTH_LIMIT) return { prop: 'maybe', instance: 'maybe' };
  let spreadProp: SpreadReading['prop'] = 'absent';
  let spreadInstance: ObjectReading['instance'] | undefined;
  for (const value of spreadableValues(argument, facts, depth + 1)) {
    let alternative = instance;
    if (value.type === 'ObjectExpression') {
      const nested = readObject(value, prop, facts, depth + 1);
      if (nested.prop.kind !== 'clear') spreadProp = 'maybe';
      if (nested.instance !== 'untouched') alternative = nested.instance;
    } else if (value !== EMPTY_SPREAD) {
      spreadProp = 'maybe';
      alternative = 'maybe';
    }
    if (spreadInstance === undefined) spreadInstance = alternative;
    else if (spreadInstance !== alternative) spreadInstance = 'maybe';
  }
  return { prop: spreadProp, instance: spreadInstance ?? instance };
}

/**
 * Reads an object literal in order, the last member that touches a name
 * winning: an ordinary property sets its value, a getter, setter or method or
 * an unevaluable computed key can make it unknown. Instance writes preserve
 * the distinction between a set, cleared and uncertain value, including when
 * a spread supplies the write.
 */
function readObject(
  literal: AstNode,
  prop: string,
  facts: WalkFacts,
  depth: number,
): ObjectReading {
  let instance: ObjectReading['instance'] = 'untouched';
  let propState: ObjectReading['prop'] = { kind: 'clear' };
  for (const entry of nodeList(literal.properties)) {
    if (entry.type === 'SpreadElement') {
      if (!isNode(entry.argument)) {
        propState = { kind: 'unknown' };
        instance = 'maybe';
        continue;
      }
      const whole = objectLike(entry.argument, facts);
      if (
        whole.kind === 'object' &&
        depth <= SPREAD_DEPTH_LIMIT &&
        withinWork(whole.literal, facts)
      ) {
        // One literal, spread as it is: its members count as if written here.
        const copied = readObject(whole.literal, prop, facts, depth + 1);
        if (copied.prop.kind !== 'clear') propState = copied.prop;
        if (copied.instance !== 'untouched') instance = copied.instance;
        continue;
      }
      const reading = spreadReading(entry.argument, prop, instance, facts, depth + 1);
      if (reading.prop !== 'absent') propState = { kind: 'unknown' };
      instance = reading.instance;
      continue;
    }
    const key = memberKey(entry);
    if (!key.constant) {
      // A key evaluated at runtime could write either property.
      propState = { kind: 'unknown' };
      instance = 'maybe';
      continue;
    }
    const methodish = entry.type !== 'ObjectProperty';
    if (key.name === prop)
      propState = methodish
        ? { kind: 'unknown' }
        : { kind: 'value', node: propertyValue(entry), member: entry };
    else if (key.name === 'instance')
      instance = methodish ? 'maybe' : instanceValue(propertyValue(entry), facts);
  }
  return { instance, prop: propState };
}

/**
 * Resolves an argument that should be an options object: the object literal,
 * `none` for `undefined`, `unknown` for anything the reader cannot prove.
 */
function objectLike(
  node: AstNode,
  facts: WalkFacts,
):
  | { readonly kind: 'object'; readonly literal: AstNode }
  | { readonly kind: 'none' }
  | {
      readonly kind: 'unknown';
    } {
  const value = followValue(node, 0, facts);
  if (value.kind === 'unknown') return { kind: 'unknown' };
  if (value.kind === 'undefined') return { kind: 'none' };
  return value.node.type === 'ObjectExpression'
    ? { kind: 'object', literal: value.node }
    : { kind: 'unknown' };
}

/** One recognised call's own answer. `instance` gives no answer of its own. */
type CallAnswer =
  | { readonly kind: 'paths'; readonly paths: readonly string[] }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'instance'; readonly beside: EnvFileDeclaration; readonly certain: boolean };

/** Turns a property reading into the call's answer. */
function answerOfProp(reading: ObjectReading['prop'], facts: WalkFacts): EnvFileDeclaration {
  if (reading.kind === 'clear') return { kind: 'absent' };
  if (reading.kind === 'unknown') return { kind: 'unreadable' };
  facts.answered.add(reading.member);
  return declaredPaths(reading.node, facts);
}

/** The answer of one object of loading options. */
function answerOfOptions(literal: AstNode, facts: WalkFacts): CallAnswer {
  if (!withinWork(literal, facts)) return { kind: 'unreadable' };
  const reading = readObject(literal, 'envFilePath', facts, 0);
  if (reading.instance === 'set' || reading.instance === 'maybe')
    return {
      kind: 'instance',
      beside: answerOfProp(reading.prop, facts),
      certain: reading.instance === 'set',
    };
  return answerOfProp(reading.prop, facts);
}

/**
 * One recognised call's answer: the options are the argument at the factory's
 * own position (a spread before it cannot be located, a missing argument
 * loads no file); a starter reads `config` first; and an options object that
 * sets `instance` gives only the path written beside it.
 */
function resolveCall(call: RecognizedCall, facts: WalkFacts): CallAnswer {
  const target = optionsIndexOf(call.name);
  for (let index = 0; index <= target && index < call.args.length; index++) {
    const argument = call.args[index];
    if (argument !== undefined && argument.type === 'SpreadElement') return { kind: 'unreadable' };
  }
  if (call.args.length <= target) return { kind: 'absent' };
  const argument = call.args[target];
  if (argument === undefined) return { kind: 'absent' };
  const options = objectLike(argument, facts);
  if (options.kind === 'unknown') return { kind: 'unreadable' };
  if (options.kind === 'none') return { kind: 'absent' };
  if (!isStarter(call.name)) {
    return answerOfOptions(options.literal, facts);
  }
  if (!withinWork(options.literal, facts)) return { kind: 'unreadable' };
  const config = readObject(options.literal, 'config', facts, 0);
  if (config.prop.kind === 'unknown') return { kind: 'unreadable' };
  if (config.prop.kind === 'clear') return { kind: 'absent' };
  const configLiteral = objectLike(config.prop.node, facts);
  if (configLiteral.kind === 'unknown') return { kind: 'unreadable' };
  if (configLiteral.kind === 'none') return { kind: 'absent' };
  return answerOfOptions(configLiteral.literal, facts);
}

/**
 * Follows references from the exported entry, the statements at the top level of
 * the file, and the top-level variables that hold a `loadConfig` result.
 */
function reachesNamedPath(
  program: AstNode,
  entry: AstNode | ConfigBinding,
  scope: ConfigBindings,
  facts: WalkFacts,
  named: ReadonlySet<AstNode>,
): boolean {
  const pending: (AstNode | ConfigBinding)[] = [entry];
  for (const statement of nodeList(program.body)) {
    if (statement.type.endsWith('Statement')) pending.push(statement);
    const declaration =
      statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (!isNode(declaration) || declaration.type !== 'VariableDeclaration') continue;
    for (const declarator of nodeList(declaration.declarations)) {
      const init = isNode(declarator.init) ? unwrapValue(declarator.init) : undefined;
      const call =
        init?.type === 'AwaitExpression' && isNode(init.argument)
          ? unwrapValue(init.argument)
          : init;
      if (call !== undefined && facts.loadCalls.has(call)) pending.push(call);
    }
  }
  const seen = new Set<AstNode | ConfigBinding>();
  while (pending.length > 0) {
    const value = pending.pop()!;
    if (seen.has(value)) continue;
    seen.add(value);
    if (!isNode(value)) {
      if (value.imported !== undefined) continue;
      for (const node of value.values) pending.push(node);
      if (value.fn !== undefined) pending.push(value.fn);
      if (value.classDeclaration !== undefined) pending.push(value.classDeclaration);
      continue;
    }
    if (isTypeOnlyNode(value)) continue;
    if (named.has(value)) return true;
    if (facts.valueReferences.has(value)) {
      const binding = scope.bindings.get(value);
      if (binding !== undefined) pending.push(binding);
    }
    for (const [key, child] of Object.entries(value)) {
      if (AST_METADATA.has(key)) continue;
      if (isNode(child)) pending.push(child);
      else for (const node of nodeList(child)) pending.push(node);
    }
  }
  return false;
}

/** An answer that is certain. */
type Definite =
  { readonly kind: 'paths'; readonly paths: readonly string[] } | { readonly kind: 'absent' };

/** Whether two definite answers agree. */
function sameDeclaration(left: Definite, right: Definite): boolean {
  if (left.kind === 'absent' || right.kind === 'absent')
    return left.kind === 'absent' && right.kind === 'absent';
  return (
    left.paths.length === right.paths.length &&
    left.paths.every((path, index) => path === right.paths[index])
  );
}

/**
 * Reads `setu.config.ts` without executing it. Recognises imported
 * `ConfigPlugin` and `loadConfig` from `@setu-ts/config-plugin`,
 * and `createApplication` from `@setu-ts/kernel`. It also reads the `config`
 * options of `createRestApp`, `createMicroserviceApp`, `createFullStackApp`,
 * `createFullStackAppFromConfig`, and the three starter plugin-list builders
 * (`buildRestPlugins`, `buildMicroservicePlugins`, `buildFullStackPlugins`).
 * Renamed and namespace imports retain their meaning.
 *
 * - `paths` means the loading options establish the same validated literal
 *   path or ordered list, and the exported application, when present, can
 *   be followed to recognised builders called here. A loading call naming the
 *   path must be reachable from that entry or from a top-level statement or
 *   `loadConfig` variable.
 *   A possibly unset instance must have a matching fallback path.
 * - `absent` means the file is empty, or it builds the application here with
 *   visible options and plugin lists, and the loading calls establish no
 *   path. Application aliases and helper results may be used through visible
 *   local calls, constant member reads or exports. Promise continuation
 *   members and returns through unsupported functions make absence uncertain.
 *   The CLI can apply the runtime's dotenv convention to `absent`.
 * - `unreadable` covers applications built elsewhere or of unknown origin, conflicting
 *   loading options, and missing or externally used application composition
 *   when no path is known. The caller can report the value for manual setup.
 *
 * @param configSource - The project's `setu.config.ts` text
 * @param pathOnTimeout - The file to name if the caller reports a timeout separately
 * @returns The declaration's kind, with its validated paths when it has them
 */
export async function envFileDeclaration(
  configSource: string,
  pathOnTimeout?: string,
): Promise<EnvFileDeclaration> {
  const parser = await loadConfigParser();
  const parsed = parseFile(parser, configSource, false, pathOnTimeout);
  if (parsed === undefined) return { kind: 'unreadable' };
  const functionLocals = new Map<string, { readonly specifier: string; readonly name: string }>();
  const namespaceLocals = new Map<string, string>();
  const generatedLists = new Map<string, string>();
  const ownedBindings = new Set<string>();
  const ownedNamespaces = new Set<string>();
  const sourcesModule = `./${DEVTOOL_SOURCES_MODULE}`;
  let generatedUntrusted = false;
  let sourcesUntrusted = false;
  let factoryElsewhere = false;
  let devtoolSources = false;
  // One import can bind thousands of names, so its package is read once.
  const packages = new Map<string, string>();
  const managedModules = new Set([
    sourcesModule,
    ...Object.values(GENERATED_PLUGIN_LISTS).map((list) => list.specifier),
  ]);
  const resolved = new Map<string, string>();
  const valueBindings = valueImports(parsed.program);
  for (const binding of valueBindings) {
    let module = resolved.get(binding.specifier);
    if (module === undefined) {
      const candidates = resolveCandidates('setu.config.ts', binding.specifier);
      module =
        candidates.map((path) => `./${path}`).find((path) => managedModules.has(path)) ??
        binding.specifier;
      resolved.set(binding.specifier, module);
    }
    if (binding.imported === undefined) ownedNamespaces.add(module);
    if (module === sourcesModule && binding.imported === 'DEVTOOL_SOURCES') {
      sourcesUntrusted ||= ownedBindings.has('DEVTOOL_SOURCES');
      ownedBindings.add('DEVTOOL_SOURCES');
      devtoolSources ||= binding.specifier === sourcesModule && binding.local === 'DEVTOOL_SOURCES';
    }
    if (binding.imported !== undefined && isGeneratedList(module, binding.imported)) {
      generatedUntrusted ||= ownedBindings.has(binding.imported);
      ownedBindings.add(binding.imported);
      if (binding.specifier === module) generatedLists.set(binding.local, binding.imported);
    }
    const specifier = packages.get(binding.specifier) ?? packageOf(binding.specifier);
    packages.set(binding.specifier, specifier);
    const names = RECOGNIZED_EXPORTS.get(specifier);
    if (names === undefined) {
      // A factory passed on by another module is not one this reader can trust.
      factoryElsewhere ||= RECOGNIZED_NAMES.has(binding.imported ?? '');
      continue;
    }
    if (binding.imported === undefined) namespaceLocals.set(binding.local, specifier);
    else if (names.includes(binding.imported))
      functionLocals.set(binding.local, { specifier, name: binding.imported });
  }
  sourcesUntrusted ||= ownedNamespaces.has(sourcesModule);
  for (const list of Object.values(GENERATED_PLUGIN_LISTS))
    generatedUntrusted ||= ownedNamespaces.has(list.specifier);
  const imports: ImportedLocals = {
    functions: functionLocals,
    namespaces: namespaceLocals,
    generatedLists,
    devtoolSources: devtoolSources && !sourcesUntrusted,
    generatedUntrusted,
  };
  const canBuild =
    [...functionLocals.values()].some((factory) => BUILDERS.has(factory.name)) ||
    [...namespaceLocals.values()].some((module) => APPLICATION_BUILDERS.has(module));
  const indexed =
    functionLocals.size > 0 || namespaceLocals.size > 0
      ? indexConfigBindings(parsed.program, valueBindings, canBuild)
      : undefined;
  const facts = collectFacts(parsed.program, imports, indexed);
  const sourcesBinding = indexed?.top.get('DEVTOOL_SOURCES');
  facts.devtoolChangeable ||=
    sourcesUntrusted ||
    (devtoolSources && sourcesBinding !== undefined && facts.references.get(sourcesBinding) !== 1);
  facts.delegated ||= factoryElsewhere;
  // A second declaration can shadow the import, so a call may be another function's.
  const shadowed = [...functionLocals.keys(), ...namespaceLocals.keys()].some(
    (local) => facts.declarations.get(local) !== 1,
  );
  if (facts.misused || shadowed) return { kind: 'unreadable' };
  const hasApplication = facts.applications.length > 0;
  const origin = forwardedOrigin(parsed.program, facts.applications, indexed);
  if (origin.kind !== 'local') return { kind: 'unreadable' };
  const answers: CallAnswer[] = [];
  const named = new Set<AstNode>();
  for (const [node, call] of facts.recognized) {
    if (call.name === 'createApplication') continue;
    const answer = resolveCall(call, facts);
    if (answer.kind === 'unreadable') return { kind: 'unreadable' };
    if (answer.kind === 'paths') named.add(node);
    answers.push(answer);
  }
  const definite = answers.filter(
    (answer): answer is Definite => answer.kind === 'paths' || answer.kind === 'absent',
  );
  const first = definite[0];
  let result: EnvFileDeclaration;
  if (first === undefined) {
    // No definite answer: instance-only calls load the file somewhere else.
    result = answers.length > 0 ? { kind: 'unreadable' } : { kind: 'absent' };
  } else {
    result = definite.every((answer) => sameDeclaration(answer, first))
      ? first.kind === 'paths'
        ? { kind: 'paths', paths: [...first.paths] }
        : { kind: 'absent' }
      : { kind: 'unreadable' };
  }
  // An instance that is undefined when the application runs leaves the path
  // written beside it in force, so that path must be the same one.
  if (
    result.kind !== 'unreadable' &&
    answers.some(
      (answer) =>
        answer.kind === 'instance' &&
        !answer.certain &&
        !(answer.beside.kind === 'paths' && sameDeclaration(answer.beside, result as Definite)),
    )
  )
    return { kind: 'unreadable' };
  if (
    result.kind === 'absent' &&
    configSource.trim() !== '' &&
    (!hasApplication ||
      indexed === undefined ||
      facts.delegated ||
      facts.generatedUntrusted ||
      facts.devtoolChangeable ||
      !facts.lists.every((list) => isLocalList(list, facts, imports, 0)) ||
      !facts.appOptions.every((options) => isLocalObject(options, facts, 0)) ||
      !usesAreLocal(indexed, facts, imports))
  )
    return { kind: 'unreadable' };
  if (
    result.kind === 'paths' &&
    indexed !== undefined &&
    origin.entry !== undefined &&
    !reachesNamedPath(parsed.program, origin.entry, indexed, facts, named)
  )
    return { kind: 'unreadable' };
  // Another use of the name could change what the application loads, so it
  // forbids `absent` — only a certain `paths` answer may ignore it.
  if (result.kind !== 'paths' && [...facts.nameUses].some((use) => !facts.answered.has(use)))
    return { kind: 'unreadable' };
  return result;
}

/**
 * The dotenv path a configuration declares, when it declares exactly one
 * valid one.
 *
 * Used by the devtool's approved-key scan. `setu adopt` reads the same
 * declaration through {@linkcode envFileDeclaration}. Validation is {@linkcode readEnvFilePath}'s, so an absolute
 * path, an empty or `.`/`..` segment, or a character outside the accepted set
 * makes the declaration unusable rather than moving a file somewhere
 * unexpected.
 *
 * @param configSource - The project's `setu.config.ts` text
 * @returns The validated relative path, or `undefined` when none, several, or
 *   an unusable one is declared
 */
export async function configuredEnvFilePath(configSource: string): Promise<string | undefined> {
  const declaration = await envFileDeclaration(configSource);
  return declaration.kind === 'paths' && declaration.paths.length === 1
    ? declaration.paths[0]
    : undefined;
}

/**
 * Reading a configuration's `envFilePath` from the parsed syntax tree.
 *
 * The CLI writes generated keys and secrets into the dotenv file an
 * application loads, so it must know which file that is without executing the
 * configuration. This reader parses the file with the parser
 * {@linkcode loadConfigParser} already provides and walks the tree once,
 * collecting the facts any question about a name needs (declarations,
 * reference counts, recognised calls), then answers per recognised call and
 * combines.
 *
 * The bar is fail-closed. A wrong `paths` answer — or a wrong `absent` — puts
 * a secret in a file the application does not load, so every form the reader
 * cannot prove (a computed value, a name it cannot follow, a spread it cannot
 * bound) reads `unreadable`, and the commands then refuse to guess: a project
 * whose declaration reads `unreadable` has its key printed instead of
 * written.
 *
 * The walk uses an explicit stack, never recursion over the source, and
 * visits each node a constant number of times, so a large or deeply nested
 * file ends with an answer.
 *
 * NOT exported from `src/index.ts`: internal command machinery, read by
 * every command that must know which dotenv file a project loads.
 *
 * @module
 */
import type { AstNode } from './ast.ts';
import {
  identifierName,
  isNode,
  nodeList,
  stringValue,
  unwrapValue,
  VALUE_WRAPPERS,
} from './ast.ts';
import { loadConfigParser, parseFile } from './config-ast.ts';
import { DEVTOOL_SOURCES_MODULE, GENERATED_PLUGIN_LISTS } from '../constants.ts';
import { findDelegatedCreateApp } from './delegated-create-app.ts';
import { moduleExports, valueImports } from './import-bindings.ts';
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
  [CONFIG_PLUGIN_SPECIFIER, ['ConfigPlugin', 'loadConfig']],
  ['@setu-ts/rest-starter', ['createRestApp', 'buildRestPlugins']],
  ['@setu-ts/microservice-starter', ['createMicroserviceApp', 'buildMicroservicePlugins']],
  [
    '@setu-ts/full-stack-starter',
    ['createFullStackApp', 'buildFullStackPlugins', 'createFullStackAppFromConfig'],
  ],
]);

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
  readonly generatedLists: ReadonlySet<string>;
  /** Whether `DEVTOOL_SOURCES` comes from the file the CLI keeps. */
  readonly devtoolSources: boolean;
  /** Every value import. */
  readonly all: ReadonlySet<string>;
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

/** AST fields that carry parser metadata, never program structure. */
const META_FIELDS: ReadonlySet<string> = new Set([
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
  'TSExportAssignment',
]);

/** Whether a node's whole subtree is type-level (members there are not uses). */
function isTypeOnlyNode(node: AstNode): boolean {
  return node.type.startsWith('TS') && !VALUE_BEARING_TS.has(node.type);
}

/** One recognised factory call with its argument list, spreads included. */
interface RecognizedCall {
  /** The exported name the call invokes. */
  readonly name: string;
  /** The argument nodes in order; a spread argument is a `SpreadElement`. */
  readonly args: readonly AstNode[];
}

/** How often a name is declared, and a `const` initialiser when there is one. */
interface NameDeclarations {
  count: number;
  /** The initialiser of a `const` declaration with a plain name, when found. */
  init?: AstNode;
}

/** Everything the one walk collects, plus the misuse flag the walk sets. */
interface WalkFacts {
  /** Every declared name of the file, with its `const` initialiser when plain. */
  readonly declarations: Map<string, NameDeclarations>;
  /** How often each name is referenced in a value position. */
  readonly references: Map<string, number>;
  /** The names with a reference that could change the object they hold. */
  readonly changeable: Set<string>;
  /** The recognised factory calls. */
  readonly calls: RecognizedCall[];
  /** The nodes of those calls. */
  readonly callNodes: Set<AstNode>;
  /** Options, spreads and list entries read so far, held under {@linkcode SPREAD_WORK_LIMIT}. */
  spreadWork: number;
  /** A configuration package or a project module is loaded in a way the reader does not follow. */
  delegated: boolean;
  /** The values that must be plugin lists written in this file. */
  readonly lists: AstNode[];
  /** The options of each `createApplication` call. */
  readonly appOptions: AstNode[];
  /** The names given to a `register()` call. */
  readonly registered: Set<string>;
  /** Whether `DEVTOOL_SOURCES` is the CLI's own list of development sources. */
  readonly devtoolSources: boolean;
  /** Whether a function `createApp` takes a parameter named `devtool`. */
  devtoolParameter: boolean;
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
  readonly instance: 'set' | 'maybe' | 'clear';
  /** The property's last value and the member that holds it, `unknown`, or untouched. */
  readonly prop:
    | { readonly kind: 'clear' }
    | { readonly kind: 'unknown' }
    | { readonly kind: 'value'; readonly node: AstNode; readonly member: AstNode };
}

/** What a spread can contribute for one property and for `instance`. */
interface SpreadReading {
  prop: 'absent' | 'maybe';
  instance: 'clear' | 'maybe';
}

/** One frame of the explicit walk stack. */
interface WalkFrame {
  readonly node: AstNode;
  readonly parent: AstNode | undefined;
  readonly key: string | undefined;
  /** Every node under a type-only ancestor: its names are not uses. */
  readonly inType: boolean;
  readonly insideImport: boolean;
  /** Whether identifiers in this subtree bind rather than reference. */
  readonly binding: boolean;
  /** Inside the arguments of a recognised call, which changes no option it is given. */
  readonly inOptions: boolean;
  /** The declaration kind, held while descending to a declarator's pattern. */
  readonly constKind: string | undefined;
  /** The `for … of` loops around this node, innermost first. */
  readonly loop: LoopScope | undefined;
  /** How many type wrappers directly hold this node. */
  readonly wrappers: number;
}

/** The name a `for … of` loop binds and the list it reads. */
interface LoopScope {
  readonly name: string;
  readonly list: AstNode;
  readonly outer: LoopScope | undefined;
}

/** The loop a statement opens for its body, or the one already open. */
function loopScope(node: AstNode, outer: LoopScope | undefined): LoopScope | undefined {
  if (node.type !== 'ForOfStatement' || !isNode(node.left) || !isNode(node.right)) return outer;
  const name = identifierName(nodeList(node.left.declarations)[0]?.id);
  return name === undefined ? outer : { name, list: node.right, outer };
}

/** The initial frame: the whole program, in value space. */
function rootFrame(program: AstNode): WalkFrame {
  return {
    node: program,
    parent: undefined,
    key: undefined,
    inType: false,
    insideImport: false,
    binding: false,
    inOptions: false,
    constKind: undefined,
    loop: undefined,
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

/** The declarations entry of a name, created on first use. */
function declarationsOf(facts: WalkFacts, name: string): NameDeclarations {
  const entry = facts.declarations.get(name);
  if (entry !== undefined) return entry;
  const created: NameDeclarations = { count: 0 };
  facts.declarations.set(name, created);
  return created;
}

/** Records one more declaration of a name. */
function declare(facts: WalkFacts, name: string): void {
  declarationsOf(facts, name).count += 1;
}

/** Records one more value reference of a name. */
function reference(facts: WalkFacts, name: string): void {
  const count = facts.references.get(name);
  facts.references.set(name, count === undefined ? 1 : count + 1);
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
 * The one walk. It visits each node a constant number of times — once as a
 * frame, plus a pattern's bound names once where a declaration owns them — so
 * it ends on any file the parser accepts, however deeply nested.
 *
 * @param program - The parsed program
 * @param imports - What the file's imports bind
 * @returns The collected facts
 */
function collectFacts(program: AstNode, imports: ImportedLocals): WalkFacts {
  const { functions: functionLocals, namespaces: namespaceLocals } = imports;
  const facts: WalkFacts = {
    declarations: new Map(),
    references: new Map(),
    changeable: new Set(),
    calls: [],
    callNodes: new Set(),
    spreadWork: 0,
    delegated: false,
    lists: [],
    appOptions: [],
    registered: new Set(),
    devtoolSources: imports.devtoolSources,
    devtoolParameter: false,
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
        facts.calls.push(call);
        facts.callNodes.add(node);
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
        if (local !== undefined) declare(facts, local);
      }
    } else if (node.type === 'TSImportEqualsDeclaration') {
      const local = identifierName(node.id);
      if (local !== undefined) declare(facts, local);
    } else if (node.type === 'Identifier') {
      inspectIdentifier(frame, facts, functionLocals, namespaceLocals);
    } else if (node.type === 'StringLiteral' || node.type === 'TemplateLiteral') {
      inspectText(frame, facts);
    }

    if (frame.wrappers > WRAPPER_LIMIT) facts.misused = true;
    collectComposition(frame, facts);
    facts.devtoolChangeable ||= changesDevtoolValue(frame);

    const subtreeInType = frame.inType || isTypeOnlyNode(node);
    for (const [field, value] of Object.entries(node)) {
      if (META_FIELDS.has(field)) continue;
      const common = {
        parent: node,
        key: field,
        inType: subtreeInType,
        insideImport: frame.insideImport || node.type === 'ImportDeclaration',
        binding: childBinding(node, field, frame.binding),
        inOptions:
          (field === 'arguments' && facts.callNodes.has(node)) ||
          (frame.inOptions && OPTION_PARTS.has(node.type)),
        constKind:
          node.type === 'VariableDeclaration' && typeof node.kind === 'string'
            ? node.kind
            : frame.constKind,
        loop: field === 'body' ? loopScope(node, frame.loop) : frame.loop,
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
 * Collects what decides whether the application is put together in this file:
 * the plugin lists, the options of `createApplication`, what is registered, and
 * modules loaded by `import()` or `require()`.
 */
function collectComposition(frame: WalkFrame, facts: WalkFacts): void {
  const { node, parent, key } = frame;
  if (node.type === 'FunctionDeclaration' && identifierName(node.id) === 'createApp') {
    facts.devtoolParameter = nodeList(node.params).some(
      (parameter) => identifierName(parameter) === 'devtool',
    );
    return;
  }
  if (CALL_TYPES.has(node.type)) {
    const callee = isNode(node.callee) ? node.callee : undefined;
    const [first] = argumentNodes(node);
    if (first === undefined) return;
    if (identifierName(callee) === 'createApplication') facts.appOptions.push(first);
    if (identifierName(callee?.property) === 'register') {
      const name = identifierName(unwrapValue(first));
      let loop = frame.loop;
      while (loop !== undefined && loop.name !== name) loop = loop.outer;
      if (loop !== undefined) facts.lists.push(loop.list);
      else if (name !== undefined) facts.registered.add(name);
    }
    if (callee?.type === 'Import') facts.delegated ||= mayHoldConfiguration(first);
    return;
  }
  if (node.type === 'ImportExpression' && isNode(node.source)) {
    facts.delegated ||= mayHoldConfiguration(node.source);
  } else if (node.type === 'StringLiteral') {
    // `require()`, `import x = require()` and any other loader named by text.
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

/**
 * Whether a node uses a devtool value in a form the CLI does not write: it
 * writes comparisons with `undefined`, the choice of `DEVTOOL_SOURCES`, and
 * members that are spread, defaulted or given to an option. Anything else could
 * change the value, as calling `createApp` in the file could supply another.
 */
function changesDevtoolValue({ node, parent, key, binding, insideImport }: WalkFrame): boolean {
  if (CALL_TYPES.has(node.type)) return identifierName(node.callee) === 'createApp';
  const object = devtoolObject(node);
  if (object !== undefined) {
    if (parent?.type === 'SpreadElement' || parent?.type === 'BinaryExpression') return false;
    return !(
      object === 'devtool' &&
      (parent?.type === 'LogicalExpression' || parent?.type === 'ObjectProperty')
    );
  }
  const name = identifierName(node);
  if (name === undefined || !DEVTOOL_NAMES.has(name) || binding || insideImport) return false;
  if (key === 'object' && devtoolObject(parent) !== undefined) return false;
  if (key === 'key' || (key === 'property' && parent?.computed !== true)) return false;
  if (parent?.type === 'BinaryExpression') return false;
  return !(name === 'DEVTOOL_SOURCES' && parent?.type === 'ConditionalExpression');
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
    identifierName(node.property) !== member ||
    facts.declarations.get(object)?.count !== 1
  )
    return false;
  if (object === 'devtool') return facts.devtoolParameter;
  const value = facts.declarations.get(object)?.init;
  return (
    value?.type === 'ConditionalExpression' &&
    isNode(value.consequent) &&
    value.consequent.type === 'ObjectExpression' &&
    Array.isArray(value.consequent.properties) &&
    value.consequent.properties.length === 0 &&
    identifierName(value.alternate) === 'DEVTOOL_SOURCES' &&
    facts.devtoolSources &&
    isImport('DEVTOOL_SOURCES', facts)
  );
}

/**
 * Whether the reader sees everything this file's application is made of, which
 * `absent` needs: `createApp` is not another module's, and every plugin list
 * is written here or by the CLI. One imported plugin does not count against
 * it, because a project's own plugins are imported that way too.
 */
function isComposedHere(program: AstNode, facts: WalkFacts, imports: ImportedLocals): boolean {
  if (facts.delegated || isDelegated(program)) return false;
  const passedOn = moduleExports(program).reExports.some(
    (entry) => entry.exported === undefined || ['createApp', 'default'].includes(entry.exported),
  );
  if (passedOn) return false;
  if (!facts.lists.every((list) => isLocalList(list, facts, imports, 0))) return false;
  if (!facts.appOptions.every((options) => isLocalObject(options, facts, 0))) return false;
  return [...facts.registered].every(
    (name) => imports.all.has(name) || followName(name, 0, facts).kind === 'node',
  );
}

/** Whether `createApp` comes from another module, or nests too deeply to tell. */
function isDelegated(program: AstNode): boolean {
  try {
    return findDelegatedCreateApp(program) !== undefined;
  } catch (error) {
    // That search recurses, so a chain of thousands of calls exhausts the stack.
    if (error instanceof RangeError) return true;
    throw error;
  }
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
    const callee = identifierName(node.callee) ?? '';
    return (
      facts.callNodes.has(node) || (imports.generatedLists.has(callee) && isImport(callee, facts))
    );
  }
  if (isDevtoolMember(node, 'devtool', 'plugins', facts)) return true;
  const name = identifierName(node);
  if (name === undefined) return false;
  if (imports.generatedLists.has(name)) return isImport(name, facts);
  const followed = followName(name, 0, facts);
  if (followed.kind === 'undefined') return true;
  return followed.kind === 'node' && every([followed.node]);
}

/** Whether a name is only the import, and no second declaration hides it. */
function isImport(name: string, facts: WalkFacts): boolean {
  return facts.declarations.get(name)?.count === 1;
}

/** Whether an options object is written here, with everything it spreads. */
function isLocalObject(value: AstNode, facts: WalkFacts, depth: number): boolean {
  return spreadableValues(value, facts, depth).every(
    (object) =>
      object.type === 'ObjectExpression' &&
      nodeList(object.properties).every(
        (entry) =>
          entry.type !== 'SpreadElement' ||
          (isNode(entry.argument) && isLocalObject(entry.argument, facts, depth + 1)),
      ),
  );
}

/** The package a specifier names, without Deno's inline `npm:`/`jsr:` prefix and version. */
function packageOf(specifier: string): string {
  return specifier.replace(/^(?:npm|jsr):\/?(@[^/]+\/[^@/]+)(?:@[^/]*)?$/, '$1');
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
  if (frame.insideImport) return;
  if (frame.binding) {
    declare(facts, name);
    if (
      parent?.type === 'VariableDeclarator' &&
      key === 'id' &&
      frame.constKind === 'const' &&
      isNode(parent.init)
    )
      declarationsOf(facts, name).init = parent.init;
    return;
  }
  const isKeyish =
    (key === 'key' &&
      (parent?.type === 'ObjectProperty' || parent?.type === 'ObjectMethod') &&
      parent.computed !== true) ||
    ((parent?.type === 'MemberExpression' || parent?.type === 'OptionalMemberExpression') &&
      key === 'property' &&
      parent.computed !== true);
  if (isKeyish) return;
  // A recognised call, and a copy made for one, leave the object as it is.
  const unchanged =
    frame.inOptions &&
    (parent?.type === 'SpreadElement' || (parent !== undefined && facts.callNodes.has(parent)));
  reference(facts, name);
  if (!unchanged) facts.changeable.add(name);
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
function followName(name: string, steps: number, facts: WalkFacts): FollowedValue {
  if (name === 'undefined' && !facts.declarations.has('undefined')) return { kind: 'undefined' };
  if (steps >= FOLLOW_LIMIT) return { kind: 'unknown' };
  const entry = facts.declarations.get(name);
  if (entry === undefined || entry.count !== 1 || entry.init === undefined)
    return { kind: 'unknown' };
  const value = followValue(entry.init, steps + 1, facts);
  if (value.kind !== 'node' || CONSTANT_LITERALS.has(value.node.type)) return value;
  return (facts.references.get(name) ?? 0) > 1 && facts.changeable.has(name)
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
  if (name !== undefined) return followName(name, steps, facts);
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
 * The paths a value declares (R5): a string literal, a template literal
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
  const key = isNode(entry.key) ? entry.key : entry;
  if (entry.computed !== true) {
    const name = identifierName(key) ?? stringValue(key);
    // It sets the object the missing properties are read from.
    if (name === '__proto__' && entry.shorthand !== true) return { constant: false };
    return name === undefined ? { constant: true } : { name, constant: true };
  }
  const inner = unwrapValue(key);
  if (inner === undefined) return { constant: false };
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

/** Whether an ordinary property's value is the identifier `undefined`. */
function isUndefinedValue(entry: AstNode): boolean {
  const value = unwrapValue(propertyValue(entry));
  return value !== undefined && identifierName(value) === 'undefined';
}

/** Charges one more reading of a literal, and says whether the limit still allows it. */
function withinWork(literal: AstNode, facts: WalkFacts): boolean {
  if (facts.spreadWork > SPREAD_WORK_LIMIT) return false;
  facts.spreadWork += 1 + nodeList(literal.properties ?? literal.elements).length;
  return facts.spreadWork <= SPREAD_WORK_LIMIT;
}

/** What a spread past the limits reads as: no object literal, so anything. */
const UNREAD_VALUE: AstNode = { type: 'Unread' };

/**
 * The values a spread argument can spread: the literal itself, both branches
 * of a condition, the right side of `c && a`, or a name followed by the
 * declaration rules. Anything else is an unknown shape; `undefined`, `null`
 * and `false` spread nothing. Depth-bounded, so a hostile tree ends.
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
    return spreadableValues(inner.right, facts, depth + 1);
  }
  if (inner.type === 'NullLiteral') return [];
  if (inner.type === 'BooleanLiteral' && inner.value === false) return [];
  if (isDevtoolMember(inner, 'sources', 'config', facts)) return [];
  if (inner.type === 'Identifier') {
    const name = identifierName(inner);
    if (name === undefined) return [inner];
    const followed = followName(name, 0, facts);
    if (followed.kind === 'undefined') return [];
    if (followed.kind === 'node') return spreadableValues(followed.node, facts, depth + 1);
    return [inner];
  }
  return [inner];
}

/**
 * Whether a property is certainly absent from an object literal: no member of
 * any kind writes it, and every spread spreads only literals that themselves
 * certainly lack it.
 */
function certainlyAbsent(literal: AstNode, prop: string, facts: WalkFacts, depth: number): boolean {
  if (depth > SPREAD_DEPTH_LIMIT) return false;
  for (const entry of nodeList(literal.properties)) {
    if (entry.type === 'SpreadElement') {
      if (!isNode(entry.argument)) return false;
      for (const value of spreadableValues(entry.argument, facts, depth + 1)) {
        if (value.type !== 'ObjectExpression') return false;
        if (!certainlyAbsent(value, prop, facts, depth + 1)) return false;
      }
      continue;
    }
    const key = memberKey(entry);
    if (!key.constant || key.name === prop) return false;
  }
  return true;
}

/**
 * What a spread argument contributes: for the property, `absent` only when
 * every value it can spread is an object literal the property is certainly
 * absent from; for `instance`, `maybe` when any of those literals sets or may
 * set it. Depth-bounded, so a hostile tree ends.
 */
function spreadReading(
  argument: AstNode,
  prop: string,
  facts: WalkFacts,
  depth: number,
): SpreadReading {
  const reading: SpreadReading = { prop: 'absent', instance: 'clear' };
  if (depth > SPREAD_DEPTH_LIMIT) return { prop: 'maybe', instance: 'maybe' };
  for (const value of spreadableValues(argument, facts, depth + 1)) {
    if (value.type !== 'ObjectExpression') {
      reading.prop = 'maybe';
      reading.instance = 'maybe';
      continue;
    }
    if (!certainlyAbsent(value, prop, facts, depth + 1)) reading.prop = 'maybe';
    const nested = readObject(value, prop, facts, depth + 1);
    if (nested.instance !== 'clear') reading.instance = 'maybe';
  }
  return reading;
}

/**
 * Reads an object literal in order, the last member that touches a name
 * winning: an ordinary property sets its value, a getter, setter or method or
 * an unevaluable computed key makes it unknown, and a spread that might
 * supply it makes it unknown too. An ordinary `instance` property whose value
 * is not `undefined` sets `instance`; anything else that could write
 * `instance` makes it `maybe`.
 */
function readObject(
  literal: AstNode,
  prop: string,
  facts: WalkFacts,
  depth: number,
): ObjectReading {
  let instance: ObjectReading['instance'] = 'clear';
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
        if (copied.instance !== 'clear') instance = copied.instance;
        continue;
      }
      const reading = spreadReading(entry.argument, prop, facts, depth + 1);
      if (reading.prop !== 'absent') propState = { kind: 'unknown' };
      if (reading.instance !== 'clear' && instance === 'clear') instance = 'maybe';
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
      instance = methodish || !isUndefinedValue(entry) ? 'set' : 'clear';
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
  | { readonly kind: 'instance'; readonly beside: CallAnswer };

/** Turns a property reading into the call's answer. */
function answerOfProp(reading: ObjectReading['prop'], facts: WalkFacts): CallAnswer {
  if (reading.kind === 'clear') return { kind: 'absent' };
  if (reading.kind === 'unknown') return { kind: 'unreadable' };
  facts.answered.add(reading.member);
  return declaredPaths(reading.node, facts);
}

/** The answer of one object of loading options. */
function answerOfOptions(literal: AstNode, facts: WalkFacts): CallAnswer {
  if (!withinWork(literal, facts)) return { kind: 'unreadable' };
  const reading = readObject(literal, 'envFilePath', facts, 0);
  if (reading.instance === 'set')
    return {
      kind: 'instance',
      beside: answerOfProp(reading.prop, facts),
    };
  // It loads `envFilePath`, or ignores it for an instance: no telling which.
  if (reading.instance === 'maybe') return { kind: 'unreadable' };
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
 * What a configuration's `envFilePath` property says, read from the parsed
 * syntax tree without executing it.
 *
 * - `paths`: the file the application loads is certain. Every path is a
 *   string literal (or a template literal without substitutions, or a name
 *   bound once to one), each valid by {@linkcode readEnvFilePath}, declared
 *   by a call the reader recognises — `ConfigPlugin(options)` and
 *   `loadConfig(runtime, options)` from `@setu-ts/config-plugin`, a starter
 *   factory's `config` arm from the starter packages — or by several such
 *   calls that agree. ConfigPlugin loads them in order and an earlier file
 *   overrides a later one.
 * - `absent`: this file sets no `envFilePath` — it holds no recognised call,
 *   its calls set none, or one sets it explicitly to `undefined` — and it puts
 *   the application together itself: `createApp`, the options and every plugin
 *   list are written here or by the CLI, and no `import()` loads a module that
 *   could hold them. One plugin imported ready-made from
 *   another file still reads `absent`.
 * - `unreadable`: anything else. A value the reader cannot prove (a
 *   computed string, a name it cannot follow, a spread it cannot bound), a
 *   call used through another name, calls that disagree, a set `instance`
 *   option with no other answer, a use of the name the reader did not read,
 *   and a file that does not parse all read `unreadable`, and the commands
 *   then refuse to write rather than put a secret in a file the application
 *   does not load.
 *
 * Options that set `instance` give no answer of their own, because the
 * configuration was loaded somewhere else. A path written beside `instance`
 * must agree with the other calls: it applies when the instance is undefined. The walk visits each node a constant
 * number of times through an explicit stack, so a large or deeply nested file
 * ends.
 *
 * @param configSource - The project's `setu.config.ts` text
 * @returns The declaration's kind, with its validated paths when it has them
 * @example Reading what a generated project loads
 * ```typescript
 * const declaration = await envFileDeclaration(configText);
 * // Never `.env.test`, which is committed.
 * const file = declaration.kind === 'paths' ? localDotenvPath(declaration.paths) : undefined;
 * if (file !== undefined) writeSecret(file);
 * ```
 */
export async function envFileDeclaration(configSource: string): Promise<EnvFileDeclaration> {
  const parser = await loadConfigParser();
  const parsed = parseFile(parser, configSource);
  if (parsed === undefined) return { kind: 'unreadable' };
  const functionLocals = new Map<string, { readonly specifier: string; readonly name: string }>();
  const namespaceLocals = new Map<string, string>();
  const generatedLists = new Set<string>();
  const all = new Set<string>();
  let factoryElsewhere = false;
  let devtoolSources = false;
  // One import can bind thousands of names, so its package is read once.
  const packages = new Map<string, string>();
  for (const binding of valueImports(parsed.program)) {
    all.add(binding.local);
    devtoolSources ||=
      binding.local === 'DEVTOOL_SOURCES' &&
      binding.imported === 'DEVTOOL_SOURCES' &&
      binding.specifier === `./${DEVTOOL_SOURCES_MODULE}`;
    if (isGeneratedList(binding.specifier, binding.imported)) generatedLists.add(binding.local);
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
  const imports: ImportedLocals = {
    functions: functionLocals,
    namespaces: namespaceLocals,
    generatedLists,
    devtoolSources,
    all,
  };
  const facts = collectFacts(parsed.program, imports);
  facts.delegated ||= factoryElsewhere;
  // A second declaration can shadow the import, so a call may be another function's.
  const shadowed = [...functionLocals.keys(), ...namespaceLocals.keys()].some(
    (local) => facts.declarations.get(local)?.count !== 1,
  );
  if (facts.misused || shadowed) return { kind: 'unreadable' };
  const answers: CallAnswer[] = [];
  for (const call of facts.calls) {
    const answer = resolveCall(call, facts);
    if (answer.kind === 'unreadable') return { kind: 'unreadable' };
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
        answer.beside.kind !== 'absent' &&
        !(answer.beside.kind === 'paths' && sameDeclaration(answer.beside, result as Definite)),
    )
  )
    return { kind: 'unreadable' };
  if (result.kind === 'absent' && !isComposedHere(parsed.program, facts, imports))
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

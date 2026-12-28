/**
 * What `setu adopt` reads from the project's own `setu.config.ts`, and what it
 * records from it.
 *
 * A workspace manifest names one broker, and a member's generated transport
 * module is rendered from it. A project being adopted already talks to a broker
 * its configuration names, so the manifest has to record that one: the module's
 * lines `adopt` prints would otherwise move the service to another backend.
 *
 * Read with the parser and never executed. Only what a reader can decide from
 * the text is recorded: a call that is conditional, repeated, or names its
 * backend in anything but a literal records the in-memory default, and the
 * output says so.
 *
 * @module
 */

import { CONFIG_MODULE } from '../constants.ts';
import { identifierName, isNode, nodeList, stringValue, type AstNode } from '../diagnostics/ast.ts';
import { DEVTOOL_ENTRY_MODULE } from '../devtool/dev-entry.ts';
import {
  CONFIG_PARSER_OPTIONS,
  ConfigParseTimeoutError,
  type ConfigParser,
} from '../diagnostics/config-ast.ts';
import { NODE_REDIS_FACTORY } from '../templates/node-redis.ts';
import { escapeName } from '../utils/names.ts';
import { STARTER_ARMS } from '../utils/starter-arms.ts';
import { TRANSPORT_EXPORTS } from './transport-module.ts';
import { BROKERS, brokerSpec, type BrokerName, type BrokerSpec } from './transport.ts';

/** The two capabilities a workspace's broker backs. */
export type BusCapability = 'messaging' | 'queue';

/** How each capability is registered, and which option names its backend. */
const CAPABILITY_CALLS: Readonly<
  Record<
    BusCapability,
    {
      readonly symbol: string;
      readonly specifier: string;
      readonly backendKey: string;
      /** The transport module's function that returns the capability's options. */
      readonly moduleExport: string;
    }
  >
> = {
  messaging: {
    symbol: 'MessagingPlugin',
    specifier: '@setu-ts/messaging-plugin',
    backendKey: 'broker',
    moduleExport: TRANSPORT_EXPORTS.messaging,
  },
  queue: {
    symbol: 'QueuePlugin',
    specifier: '@setu-ts/queue-plugin',
    backendKey: 'adapter',
    moduleExport: TRANSPORT_EXPORTS.queue,
  },
};

/** Where an option's connection value comes from. */
interface EndpointFact {
  /** The literal the option holds, or falls back to. */
  readonly literal?: string;
  /** The environment or configuration key it reads first. */
  readonly variable?: string;
  /** The option's own source, compacted; absent when the call names no connection. */
  readonly text?: string;
  /** Set when the value comes from code this reader cannot name a variable in. */
  readonly computed?: true;
}

/** One capability's registration, as the configuration's text decides it. */
export type CapabilityFact =
  | { readonly kind: 'absent' }
  | {
      readonly kind: 'undecided';
      readonly reason: string;
      /** Whether the options come from the member's transport module. */
      readonly module?: true;
    }
  | {
      readonly kind: 'named';
      /** The plugin's own backend value, such as `redis-streams`; `memory` when unset. */
      readonly backend: string;
      /** Every option the call passes, by name, as its source with whitespace removed. */
      readonly options: ReadonlyMap<string, string>;
      readonly endpoint: EndpointFact;
      /** Whether the client is the CLI's node-redis helper. */
      readonly nodeRedis: boolean;
    };

/** Where the project keeps its encrypted credentials file. */
export type CredentialsFact =
  | { readonly kind: 'default' }
  | { readonly kind: 'path'; readonly path: string }
  | { readonly kind: 'unreadable' };

/** Everything `adopt` reads from one configuration. */
export interface AdoptedConfig {
  readonly messaging: CapabilityFact;
  readonly queue: CapabilityFact;
  readonly credentials: CredentialsFact;
}

/** The bus the manifest records, and what the output has to say about it. */
export interface AdoptedBus {
  readonly broker: BrokerName;
  readonly redisClient?: 'node-redis';
  readonly brokerUrl?: string;
  /** Capabilities whose transport line would change the backend, with the reason. */
  readonly omitted: ReadonlyMap<BusCapability, string>;
  /** Lines for the developer, in order. */
  readonly notes: readonly string[];
}

/** A visited node with the nodes above it, outermost first. */
type Visit = (node: AstNode, ancestors: readonly AstNode[]) => void;

/** Fields that hold positions, comments or tokens rather than syntax. */
const NON_SYNTAX_FIELDS: ReadonlySet<string> = new Set([
  'loc',
  'leadingComments',
  'trailingComments',
  'innerComments',
  'comments',
  'tokens',
  'errors',
  'extra',
]);

/** Node kinds under which a registration may or may not run, or may run twice. */
const CONDITIONAL_NODES: ReadonlySet<string> = new Set([
  'ConditionalExpression',
  'LogicalExpression',
  'IfStatement',
  'SwitchCase',
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
  'WhileStatement',
  'DoWhileStatement',
  'CatchClause',
]);

/** Visits every node, parents first, without recursion. */
function walk(root: AstNode, visit: Visit): void {
  const pending: { readonly node: AstNode; readonly ancestors: readonly AstNode[] }[] = [
    { node: root, ancestors: [] },
  ];
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const { node, ancestors } = entry;
    visit(node, ancestors);
    const below = [...ancestors, node];
    for (const [key, value] of Object.entries(node)) {
      if (NON_SYNTAX_FIELDS.has(key)) continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        if (isNode(child)) pending.push({ node: child, ancestors: below });
      }
    }
  }
}

/** The expression under the wrappers that change its type and not its value. */
function unwrap(value: unknown): AstNode | undefined {
  let node = isNode(value) ? value : undefined;
  while (
    node !== undefined &&
    (node.type === 'TSAsExpression' ||
      node.type === 'TSSatisfiesExpression' ||
      node.type === 'TSNonNullExpression' ||
      node.type === 'ParenthesizedExpression')
  ) {
    node = isNode(node.expression) ? node.expression : undefined;
  }
  return node;
}

/** A string the source states outright: a literal, or a template without substitutions. */
function literalText(value: unknown): string | undefined {
  const node = unwrap(value);
  const plain = stringValue(node);
  if (plain !== undefined || node?.type !== 'TemplateLiteral') return plain;
  const [only, ...rest] = nodeList(node.quasis);
  if (only === undefined || rest.length > 0) return undefined;
  const text = only.value as { readonly cooked?: unknown } | undefined;
  return typeof text?.cooked === 'string' ? text.cooked : undefined;
}

/** A property's name, when it is not computed. */
function propertyName(node: AstNode): string | undefined {
  return node.computed === true ? undefined : (identifierName(node.key) ?? stringValue(node.key));
}

/** A node's source with whitespace, trailing commas and quote style removed. */
function compact(source: string, node: AstNode): string {
  const end = typeof node.end === 'number' ? node.end : 0;
  return compactText(source.slice(node.start ?? 0, end));
}

function compactText(text: string): string {
  return text
    .replace(/\s+/g, '')
    .replace(/,(?=[\]})])/g, '')
    .replaceAll('"', "'");
}

/** The local names a symbol is imported under, and its namespace imports. */
function importedNames(
  program: AstNode,
  symbol: string,
  specifier: string,
): { readonly locals: ReadonlySet<string>; readonly namespaces: ReadonlySet<string> } {
  const locals = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of nodeList(program.body)) {
    if (statement.type !== 'ImportDeclaration' || stringValue(statement.source) !== specifier)
      continue;
    for (const entry of nodeList(statement.specifiers)) {
      const local = identifierName(entry.local);
      if (local === undefined) continue;
      if (entry.type === 'ImportNamespaceSpecifier') namespaces.add(local);
      const imported = identifierName(entry.imported) ?? stringValue(entry.imported);
      if (imported === symbol) locals.add(local);
    }
  }
  return { locals, namespaces };
}

/** Whether a call's callee is one of the imported names. */
function callsImported(
  call: AstNode,
  symbol: string,
  names: { readonly locals: ReadonlySet<string>; readonly namespaces: ReadonlySet<string> },
): boolean {
  if (call.type !== 'CallExpression') return false;
  const direct = identifierName(call.callee);
  if (direct !== undefined) return names.locals.has(direct);
  const callee = call.callee;
  if (!isNode(callee) || callee.type !== 'MemberExpression' || callee.computed === true)
    return false;
  const namespace = identifierName(callee.object);
  return (
    namespace !== undefined &&
    names.namespaces.has(namespace) &&
    identifierName(callee.property) === symbol
  );
}

/** Whether a spread is the diagnostics parameter the CLI's own templates pass. */
function isDiagnosticsSpread(node: AstNode | undefined): boolean {
  return node?.type === 'MemberExpression' && identifierName(node.object) === 'sources';
}

/** An environment variable's name, which is what a reader function is given. */
const VARIABLE_NAME = /^[A-Z][A-Z0-9_]*$/;

/** An expression's dotted name, `Deno.env.get`, or undefined for anything else. */
function dottedName(value: unknown): string | undefined {
  const node = unwrap(value);
  const name = identifierName(node);
  if (name !== undefined || node?.type !== 'MemberExpression' || node.computed === true)
    return name;
  const object = dottedName(node.object);
  return object === undefined ? undefined : `${object}.${identifierName(node.property) ?? ''}`;
}

/** The environment, as an object with a property for each variable. */
const ENVIRONMENT_OBJECTS: ReadonlySet<string> = new Set(['process.env', 'Bun.env', 'env']);

/** The functions that read one variable, the configuration service's included. */
const ENVIRONMENT_READERS: ReadonlySet<string> = new Set([
  'Deno.env.get',
  'config.get',
  'config.getOrThrow',
]);

/**
 * The environment variable a connection expression reads: `process.env.X`,
 * `Deno.env.get('X')`, `config.get('X')`. Anything else, `BUS.URL` or `busEnv('URL')`,
 * is the application's own value under a name that says nothing about its source.
 */
function readVariable(value: unknown): string | undefined {
  const node = unwrap(value);
  let key: string | undefined;
  if (node?.type === 'MemberExpression') {
    if (!ENVIRONMENT_OBJECTS.has(dottedName(node.object) ?? '')) return undefined;
    key = node.computed === true ? stringValue(node.property) : identifierName(node.property);
  } else if (node?.type === 'CallExpression' && nodeList(node.arguments).length === 1) {
    if (!ENVIRONMENT_READERS.has(dottedName(node.callee) ?? '')) return undefined;
    key = stringValue(nodeList(node.arguments)[0]);
  }
  return key !== undefined && VARIABLE_NAME.test(key) ? key : undefined;
}

/** Reads a connection option: a literal, a read, or a read with a literal fallback. */
function endpointOf(value: unknown): EndpointFact {
  const node = unwrap(value);
  const literal = literalText(node);
  if (literal !== undefined) return { literal };
  if (node?.type === 'ArrayExpression') {
    const elements = nodeList(node.elements);
    return elements.length === 1 ? endpointOf(elements[0]) : { computed: true };
  }
  if (node?.type === 'LogicalExpression' && (node.operator === '||' || node.operator === '??')) {
    const fallback = literalText(node.right);
    const variable = readVariable(node.left);
    return {
      ...(fallback === undefined ? {} : { literal: fallback }),
      // Neither an unnamed read nor a fallback that is code can be compared.
      ...(variable === undefined ? {} : { variable }),
      ...(variable === undefined || fallback === undefined ? { computed: true } : {}),
    };
  }
  const variable = readVariable(node);
  return variable === undefined ? { computed: true } : { variable };
}

/**
 * Whether an address is only a scheme, host, port and path, or a list of those, so it can be
 * copied into committed files. A user, password, query or anything unexpected may be a credential.
 */
function isPlainAddress(address: string): boolean {
  const plain =
    /^(?:[a-z][a-z\d+.-]*:\/\/)?(?:[\w.-]+|\[[\da-f:.]+\])(?::\d{1,5})?(?:\/[\w.%-]*)*$/i;
  return address.split(',').every((part) => plain.test(part.trim()));
}

/** One spelling for this machine: the plugins default to one, the CLI's templates to the other. */
function sameHost(address: string | undefined): string | undefined {
  return address?.replace(/(^|\/\/|@)127\.0\.0\.1(?=[:/]|$)/, '$1localhost');
}

/**
 * Whether two registrations are on one server wherever the application runs: they
 * are written alike, or read one variable and fall back to one address. A call
 * that names no address falls back to the plugin's own default, `fallback`.
 */
function shareConnection(
  first: EndpointFact,
  second: EndpointFact,
  fallback: string | undefined,
): boolean {
  if (first.text === second.text) return true;
  if (first.computed === true || second.computed === true) return false;
  return (
    first.variable === second.variable &&
    sameHost(first.literal ?? fallback) === sameHost(second.literal ?? fallback)
  );
}

/** The options that carry a connection, one per arm. */
const ENDPOINT_OPTIONS = ['url', 'brokers', 'projectId', 'connectionString'] as const;

/** Reads one registration's options into a fact. */
function readRegistration(
  source: string,
  argument: AstNode | undefined,
  capability: BusCapability,
): CapabilityFact {
  const { backendKey, symbol, moduleExport } = CAPABILITY_CALLS[capability];
  const options = new Map<string, AstNode>();
  // Cleared by a value that can name the backend without the text saying which.
  let decided = true;
  let module = false;
  const readsModule = (node: AstNode | undefined): boolean =>
    node?.type === 'CallExpression' && identifierName(node.callee) === moduleExport;
  const readInto = (object: AstNode): void => {
    for (const entry of nodeList(object.properties)) {
      if (entry.type === 'SpreadElement') {
        const spread = unwrap(entry.argument);
        if (spread?.type === 'ObjectExpression') readInto(spread);
        else if (spread?.type === 'ConditionalExpression') {
          for (const branch of [unwrap(spread.consequent), unwrap(spread.alternate)]) {
            if (branch?.type !== 'ObjectExpression') {
              decided = false;
              continue;
            }
            for (const nested of nodeList(branch.properties)) {
              const name = propertyName(nested);
              if (name === undefined || name === backendKey) decided = false;
              else options.set(name, spread);
            }
          }
        } else if (!isDiagnosticsSpread(spread)) {
          decided = false;
          module ||= readsModule(spread);
        }
        continue;
      }
      const name = propertyName(entry);
      if (name === undefined) {
        decided = false;
        continue;
      }
      if (name === backendKey) decided = true;
      options.set(name, isNode(entry.value) ? entry.value : entry);
    }
  };
  const object = unwrap(argument);
  if (object?.type === 'ObjectExpression') readInto(object);
  else if (object !== undefined) {
    decided = false;
    module = readsModule(object);
  }

  const named = options.get(backendKey);
  const backend = named === undefined ? 'memory' : literalText(named);
  if (!decided || backend === undefined) {
    return {
      kind: 'undecided',
      reason: `${symbol} does not name its ${backendKey} in a literal`,
      ...(module ? { module } : {}),
    };
  }
  options.delete(backendKey);

  const client = unwrap(options.get('client'));
  const nodeRedis =
    client?.type === 'CallExpression' && identifierName(client.callee) === NODE_REDIS_FACTORY;
  // A client of the application's own carries its connection where the text does not say.
  const connection = nodeRedis
    ? nodeList(client.arguments)[0]
    : (options.get(ENDPOINT_OPTIONS.find((name) => options.has(name)) ?? '') ??
      options.get('client'));
  return {
    kind: 'named',
    backend,
    options: new Map([...options].map(([name, node]) => [name, compact(source, node)])),
    endpoint:
      connection === undefined
        ? {}
        : { ...endpointOf(connection), text: compact(source, connection) },
    nodeRedis,
  };
}

/** The objects a starter's options argument can evaluate to. */
function starterOptionObjects(argument: unknown): readonly AstNode[] {
  const node = unwrap(argument);
  if (node === undefined) return [];
  if (node.type === 'ObjectExpression') return [node];
  if (node.type !== 'ArrowFunctionExpression' && node.type !== 'FunctionExpression') return [];
  const body = unwrap(node.body);
  if (body?.type === 'ObjectExpression') return [body];
  const returned: AstNode[] = [];
  if (body !== undefined) {
    walk(body, (child, ancestors) => {
      if (child.type !== 'ReturnStatement') return;
      if (ancestors.some((ancestor) => ancestor.type.includes('Function'))) return;
      const value = unwrap(child.argument);
      if (value?.type === 'ObjectExpression') returned.push(value);
    });
  }
  return returned;
}

/** Reads how one capability is registered, through its plugin call or a starter's option. */
function readCapability(
  source: string,
  program: AstNode,
  capability: BusCapability,
): CapabilityFact {
  const { symbol, specifier } = CAPABILITY_CALLS[capability];
  const names = importedNames(program, symbol, specifier);
  const starters = STARTER_ARMS.filter(
    ({ arms }) => arms.get(`${capability}-plugin`) === capability,
  ).map((starter) => ({
    symbol: starter.symbol,
    names: importedNames(program, starter.symbol, `@setu-ts/${starter.pkg}`),
  }));
  const found: { readonly argument: AstNode | undefined; readonly conditional: boolean }[] = [];
  walk(program, (node, ancestors) => {
    const conditional = ancestors.some((ancestor) => CONDITIONAL_NODES.has(ancestor.type));
    if (callsImported(node, symbol, names)) {
      found.push({ argument: nodeList(node.arguments)[0], conditional });
      return;
    }
    if (!starters.some((starter) => callsImported(node, starter.symbol, starter.names))) return;
    const objects = starterOptionObjects(nodeList(node.arguments)[0]);
    for (const object of objects) {
      for (const entry of nodeList(object.properties)) {
        if (propertyName(entry) !== capability) continue;
        const value = isNode(entry.value) ? entry.value : entry;
        // `messaging: undefined` leaves the starter on its own default.
        if (identifierName(value) === 'undefined') continue;
        found.push({ argument: value, conditional: conditional || objects.length > 1 });
      }
    }
  });
  const [only, ...others] = found;
  if (only === undefined) return { kind: 'absent' };
  if (others.length > 0)
    return { kind: 'undecided', reason: `${symbol} is registered more than once` };
  if (only.conditional)
    return { kind: 'undecided', reason: `${symbol} is registered under a condition` };
  return readRegistration(source, only.argument, capability);
}

/**
 * Reads the credentials file's path: the one literal, the default, or neither.
 *
 * The path is known when `credentialsFile` is written once and the nearest call around it
 * is of something imported from a `@setu-ts` package, such as `SecretsPlugin` or a
 * starter. A second one, or one another package's call or a constant holds, may or may
 * not be the one in use, so the path is unreadable then rather than guessed.
 */
function readCredentials(program: AstNode): CredentialsFact {
  const imported = new Set<string>();
  for (const statement of nodeList(program.body)) {
    if (statement.type !== 'ImportDeclaration') continue;
    if (!/^(?:npm:)?@setu-ts\//.test(stringValue(statement.source) ?? '')) continue;
    for (const entry of nodeList(statement.specifiers)) {
      const local = identifierName(entry.local);
      if (local !== undefined) imported.add(local);
    }
  }
  const configured = (ancestors: readonly AstNode[]): boolean => {
    const call = ancestors.findLast(({ type }) =>
      /^(?:Optional)?(?:Call|New)Expression$/.test(type),
    );
    if (call === undefined || !isNode(call.callee)) return false;
    const callee = call.callee;
    const root = callee.type === 'MemberExpression' ? callee.object : callee;
    return imported.has(identifierName(root) ?? '');
  };
  const paths: (string | undefined)[] = [];
  walk(program, (node, ancestors) => {
    if (node.type !== 'ObjectProperty' || propertyName(node) !== 'credentialsFile') return;
    const object = unwrap(node.value);
    const path = nodeList(object?.properties).find((entry) => propertyName(entry) === 'path');
    paths.push(path === undefined || !configured(ancestors) ? undefined : literalText(path.value));
  });
  if (paths.length === 0) return { kind: 'default' };
  const [path] = paths;
  return paths.length === 1 && path !== undefined ? { kind: 'path', path } : { kind: 'unreadable' };
}

/**
 * Reads what `adopt` records from a project's configuration.
 *
 * @param parser - The parser, from `loadConfigParser`
 * @param source - The `setu.config.ts` text
 * @param path - The config's path relative to the project or workspace
 * @returns The two registrations and the credentials file's path
 * @throws {ConfigParseTimeoutError} When the project config cannot be parsed in time
 */
export function readAdoptedConfig(
  parser: ConfigParser,
  source: string,
  path: string = 'setu.config.ts',
): AdoptedConfig {
  let program: AstNode;
  try {
    program = parser.parse(source, CONFIG_PARSER_OPTIONS).program as unknown as AstNode;
  } catch (error) {
    if (error instanceof ConfigParseTimeoutError)
      throw new ConfigParseTimeoutError(error.reason, path);
    const reason = 'setu.config.ts could not be parsed';
    return {
      messaging: { kind: 'undecided', reason },
      queue: { kind: 'undecided', reason },
      credentials: { kind: 'default' },
    };
  }
  return {
    messaging: readCapability(source, program, 'messaging'),
    queue: readCapability(source, program, 'queue'),
    credentials: readCredentials(program),
  };
}

/** What a broker's rendered options say: the backend value, and every option passed. */
interface RenderedArm {
  readonly backend: string;
  readonly options: ReadonlyMap<string, string>;
}

/** Stands in for the connection expression, so a rendered arm can be read back. */
const CONNECTION_PLACEHOLDER = 'CONNECTION';

/** Reads the options a broker's generated line passes, from the renderer itself. */
function renderedArm(
  parser: ConfigParser,
  spec: BrokerSpec,
  capability: BusCapability,
): RenderedArm {
  const builder = capability === 'messaging' ? spec.messagingArgs : spec.queueArgs;
  if (builder === undefined) return { backend: 'memory', options: new Map() };
  const text = `(${builder(CONNECTION_PLACEHOLDER, `adminConnectionString: ${CONNECTION_PLACEHOLDER}`)})`;
  const program = parser.parse(text, CONFIG_PARSER_OPTIONS).program as unknown as AstNode;
  const object = unwrap(nodeList(program.body)[0]?.expression);
  const { backendKey } = CAPABILITY_CALLS[capability];
  let backend = 'memory';
  const options = new Map<string, string>();
  for (const entry of nodeList(object?.properties)) {
    const name = propertyName(entry);
    if (name === undefined || !isNode(entry.value)) continue;
    if (name === backendKey) backend = literalText(entry.value) ?? backend;
    else options.set(name, compact(text, entry.value));
  }
  return { backend, options };
}

/** The workspace broker whose arm names a plugin's backend value. */
function brokerFor(
  parser: ConfigParser,
  capability: BusCapability,
  backend: string,
): BrokerName | undefined {
  return BROKERS.find(
    (name) => renderedArm(parser, brokerSpec(name), capability).backend === backend,
  );
}

/** The processor lists the printed queue line passes as they are. */
const PRINTED_PROCESSORS: ReadonlySet<string> = new Set(['[]', '[...QUEUE_PROCESSORS]']);

/** The options a printed transport line would drop or replace, in the call's order. */
function lostOptions(
  fact: Extract<CapabilityFact, { kind: 'named' }>,
  rendered: RenderedArm,
): readonly string[] {
  return [...fact.options]
    .filter(([name, value]) => {
      if (name === 'processors') return !PRINTED_PROCESSORS.has(value);
      const generated = rendered.options.get(name);
      if (generated === undefined) return true;
      return !generated.includes(CONNECTION_PLACEHOLDER) && generated !== value;
    })
    .map(([name]) => name);
}

/**
 * The capabilities whose transport line would move them to another backend.
 *
 * @param parser - The parser the configuration was read with
 * @param config - What the configuration says
 * @param installed - The bare `@setu-ts` packages the project declares
 * @param spec - The broker the workspace records
 * @param brokerUrl - The broker's address, when the workspace records one
 * @returns Each capability to leave on its own call, with the reason
 */
export function omittedCapabilities(
  parser: ConfigParser,
  config: AdoptedConfig,
  installed: ReadonlySet<string>,
  spec: BrokerSpec,
  brokerUrl?: string,
): ReadonlyMap<BusCapability, string> {
  const starter = installed.has('full-stack-starter');
  const omitted = new Map<BusCapability, string>();
  for (const capability of ['messaging', 'queue'] as const) {
    if (!starter && !installed.has(`${capability}-plugin`)) continue;
    const own = config[capability];
    const { backend: generated } = renderedArm(parser, spec, capability);
    if (own.kind === 'undecided') {
      if (own.module === true) continue;
      omitted.set(capability, `${own.reason}, and the transport module would use ${generated}`);
      continue;
    }
    // A starter registers both capabilities itself, in memory unless told otherwise.
    const backend = own.kind === 'named' ? own.backend : starter ? 'memory' : undefined;
    if (backend !== undefined && backend !== generated)
      omitted.set(
        capability,
        `the ${capability === 'queue' ? 'queue' : 'broker'} is ${escapeName(backend)}, and the transport module would use ${generated}`,
      );
  }
  // The module passes one connection to both, so a queue on another server than
  // the bus would leave the jobs waiting there unread.
  const { messaging, queue } = config;
  const { connection } = spec;
  const bus: EndpointFact | undefined =
    messaging.kind === 'named'
      ? messaging.endpoint
      : messaging.kind === 'undecided' && messaging.module === true && connection !== undefined
        ? {
            variable: connection.variable,
            literal: brokerUrl ?? connection.localDefault,
            text: TRANSPORT_EXPORTS.messaging,
          }
        : undefined;
  if (
    bus !== undefined &&
    queue.kind === 'named' &&
    queue.backend !== 'memory' &&
    !omitted.has('messaging') &&
    !omitted.has('queue') &&
    !shareConnection(bus, queue.endpoint, connection?.localDefault)
  )
    omitted.set(
      'queue',
      "the queue has a connection of its own, and the transport module would use the broker's",
    );
  return omitted;
}

/**
 * Decides the bus an adopted project's manifest records, and what to say about it.
 *
 * Messaging decides the broker, because it is what members share; the queue
 * decides it only when nothing registers messaging. A capability on another
 * backend than the recorded one keeps its own call: its transport line is left
 * out, with the reason, because adding it would move the capability.
 *
 * @param parser - The parser the configuration was read with
 * @param config - What the configuration says
 * @param installed - The bare `@setu-ts` packages the project declares
 * @returns The bus to record, the lines to leave out, and the notes to print
 */
export function planAdoptedBus(
  parser: ConfigParser,
  config: AdoptedConfig,
  installed: ReadonlySet<string>,
): AdoptedBus {
  const starter = installed.has('full-stack-starter');
  const present: Readonly<Record<BusCapability, boolean>> = {
    messaging: starter || installed.has('messaging-plugin'),
    queue: starter || installed.has('queue-plugin'),
  };
  const deciding: BusCapability =
    config.messaging.kind === 'absent' && config.queue.kind !== 'absent' ? 'queue' : 'messaging';
  const fact = config[deciding];
  const { symbol } = CAPABILITY_CALLS[deciding];
  const notes: string[] = [];

  let broker: BrokerName = 'memory';
  let redisClient: 'node-redis' | undefined;
  let brokerUrl: string | undefined;
  if (fact.kind === 'undecided') {
    notes.push(
      `Recorded broker "memory" in setu.workspace.json: ${fact.reason}. ` +
        'If the project uses another, run `setu workspace broker <name>` once its config calls the transport module.',
    );
  } else if (fact.kind === 'named') {
    const matched = brokerFor(parser, deciding, fact.backend);
    if (matched === undefined) {
      notes.push(
        `Recorded broker "memory" in setu.workspace.json: ${symbol} uses "${escapeName(fact.backend)}", which a workspace cannot record.`,
      );
    } else {
      broker = matched;
      if (matched === 'redis' && fact.nodeRedis) redisClient = 'node-redis';
      const connection = brokerSpec(matched).connection;
      if (
        connection?.urlOverridable === true &&
        fact.endpoint.literal !== undefined &&
        isPlainAddress(fact.endpoint.literal) &&
        fact.endpoint.literal !== connection.localDefault
      )
        brokerUrl = fact.endpoint.literal;
      if (matched !== 'memory')
        notes.push(`Recorded broker "${matched}" in setu.workspace.json, as ${symbol} names it.`);
    }
  }

  const spec = brokerSpec(broker, redisClient);
  const omitted = omittedCapabilities(parser, config, installed, spec, brokerUrl);
  for (const capability of ['messaging', 'queue'] as const) {
    const own = config[capability];
    if (own.kind !== 'named') continue;
    const { symbol: factory } = CAPABILITY_CALLS[capability];
    if (!present[capability]) {
      // Only a starter's own option: its call takes nothing from the transport module.
      if (capability === deciding && own.endpoint.literal && !isPlainAddress(own.endpoint.literal))
        notes.push(
          `The address in ${CONFIG_MODULE} has more than a host, port and path, so it may hold a password and was not copied: ` +
            (own.endpoint.variable !== undefined &&
            own.endpoint.variable === spec.connection?.variable
              ? `the service reads ${own.endpoint.variable} first, which the workspace's Compose and Kubernetes files set to the workspace's broker.`
              : 'the service keeps its own, and the workspace runs its broker at the default address.'),
        );
      continue;
    }
    const { backend } = own;
    if (omitted.has(capability)) {
      if (backend !== 'memory' && backend !== 'custom')
        notes.push(
          `The workspace's Compose and Kubernetes files run no server for ${factory}, which keeps its own ${escapeName(backend)}: add one, or point ${own.endpoint.variable === undefined ? 'its connection' : escapeName(own.endpoint.variable)} at a server the member's container can reach.`,
        );
      continue;
    }
    const lost = lostOptions(own, renderedArm(parser, spec, capability));
    if (lost.length > 0) {
      notes.push(
        `The transport module does not pass ${lost.map((name) => escapeName(name)).join(', ')}: keep ${lost.length === 1 ? 'it' : 'them'} after its spread, as in ${factory}({ ...${capability === 'messaging' ? 'messagingOptions' : 'queueOptions'}(${starter ? 'config' : ''}), <your options> }).`,
      );
    }
    const variable = spec.connection?.variable;
    if (
      backend !== 'memory' &&
      variable !== undefined &&
      own.endpoint.variable !== undefined &&
      own.endpoint.variable !== variable
    ) {
      notes.push(
        `${factory} reads ${escapeName(own.endpoint.variable)}; the transport module reads ${variable}, so set that variable too.`,
      );
    }
    if (
      backend !== 'memory' &&
      variable !== undefined &&
      own.endpoint.computed === true &&
      // Kept beside the spread, an own client connects as it did.
      !lost.includes('client')
    ) {
      notes.push(
        `${factory} builds its connection in code; the transport module reads one address from ${variable}, so set that variable.`,
      );
    }
    if (
      spec.connection?.urlOverridable === true &&
      own.endpoint.literal !== undefined &&
      own.endpoint.literal !== '' &&
      !isPlainAddress(own.endpoint.literal)
    ) {
      notes.push(
        `${factory}'s address has more than a host, port and path, so it may hold a password and was not copied: ` +
          `set ${spec.connection.variable} to it. Without that, the transport module uses ${spec.connection.localDefault}.`,
      );
    }
    if (spec.connection?.urlOverridable === false && own.endpoint.literal !== undefined) {
      const literal = own.endpoint.literal;
      if (literal !== spec.connection.localDefault)
        notes.push(
          `The transport module does not carry ${factory}'s connection literal: set ${variable} to it.`,
        );
    }
  }

  return {
    broker,
    ...(redisClient === undefined ? {} : { redisClient }),
    ...(brokerUrl === undefined ? {} : { brokerUrl }),
    omitted,
    notes,
  };
}

/**
 * The port an edited development entry binds its diagnostics listener to.
 *
 * @param parser - The parser, from `loadConfigParser`
 * @param source - The `main.dev.ts` text
 * @returns The literal port, or undefined when the entry does not state one
 * @throws {ConfigParseTimeoutError} When the development entry cannot be parsed in time
 */
export function readDevEntryPort(parser: ConfigParser, source: string): number | undefined {
  let program: AstNode;
  try {
    program = parser.parse(source, CONFIG_PARSER_OPTIONS).program as unknown as AstNode;
  } catch (error) {
    if (error instanceof ConfigParseTimeoutError)
      throw new ConfigParseTimeoutError(error.reason, DEVTOOL_ENTRY_MODULE);
    return undefined;
  }
  const names = importedNames(program, 'DiagnosticsPlugin', '@setu-ts/diagnostics-plugin');
  let port: number | undefined;
  walk(program, (node) => {
    if (!callsImported(node, 'DiagnosticsPlugin', names)) return;
    const options = unwrap(nodeList(node.arguments)[0]);
    const value = nodeList(options?.properties).find((entry) => propertyName(entry) === 'port');
    const literal = unwrap(value?.value);
    if (literal?.type === 'NumericLiteral' && typeof literal.value === 'number')
      port = literal.value;
  });
  return port;
}

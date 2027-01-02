/**
 * Reads which dotenv files a `setu.config.ts` loads, without running it.
 *
 * A path counts only where it is written out in the one call that loads it, in
 * a file with exactly one recognised application. A file that names no path
 * loads none only when nothing it imports could load one. Everything else is
 * `unreadable`, and the command says what to set instead of guessing a file.
 *
 * @module
 */
import { DEVTOOL_SOURCES_MODULE, GENERATED_PLUGIN_LISTS } from '../constants.ts';
import { readEnvFilePath } from '../templates/env-file.ts';
import { NODE_REDIS_FACTORY, NODE_REDIS_MODULE_PATH } from '../templates/node-redis.ts';
import { DISCOVERY_MODULE } from '../workspace/discovery-module.ts';
import {
  identifierName,
  isNode,
  isTypeOnlyNode,
  nodeList,
  stringValue,
  unwrapValue,
  type AstNode,
} from './ast.ts';
import { AST_METADATA } from './config-bindings.ts';
import { loadConfigParser, parseFile } from './config-ast.ts';
import { collectPatternNames, valueImports } from './import-bindings.ts';

/** What a configuration says about the dotenv files it loads. */
export type EnvFileDeclaration =
  | { readonly kind: 'paths'; readonly paths: readonly string[] }
  | { readonly kind: 'absent' | 'unreadable' };

const UNREADABLE: EnvFileDeclaration = { kind: 'unreadable' };
const LOADERS = new Set(['ConfigPlugin', 'loadConfig']);
/** Takes a function first, and its options second. */
const CONFIG_BACKED_STARTER = 'createFullStackAppFromConfig';
const BUILDERS = new Set([
  'createApplication',
  'createRestApp',
  'createMicroserviceApp',
  'createFullStackApp',
  CONFIG_BACKED_STARTER,
]);
/** The modules the CLI writes, with the names a generated configuration imports from each. */
export const GENERATED_IMPORTS: ReadonlyMap<string, readonly string[]> = new Map([
  ['./app/server/context-keys.server.ts', ['csrfContext', 'requestIdContext', 'sessionContext']],
  ['./src/controllers/index.ts', ['APP_CONTROLLERS', 'registerGeneratedRoutes']],
  ['./src/cqrs/index.ts', ['COMMAND_HANDLERS', 'QUERY_HANDLERS']],
  [`./${DEVTOOL_SOURCES_MODULE}`, ['DEVTOOL_SOURCES']],
  [`./${DISCOVERY_MODULE}`, ['discoveryOptions']],
  ['./src/events/index.ts', ['EVENT_HANDLERS']],
  ['./src/health/index.ts', ['HEALTH_INDICATORS']],
  ['./src/ingress/index.ts', ['INGRESS_HANDLERS']],
  ['./src/jobs/index.ts', ['QUEUE_PROCESSORS']],
  ['./src/messaging/index.ts', ['messageHandlers']],
  ['./src/metrics/index.ts', ['CUSTOM_METRICS']],
  ['./src/middleware/index.ts', ['GENERATED_MIDDLEWARE']],
  ['./src/modules/index.ts', ['MODULES', 'registerModules']],
  [`./${NODE_REDIS_MODULE_PATH}`, [NODE_REDIS_FACTORY]],
  [GENERATED_PLUGIN_LISTS.plugins.specifier, [GENERATED_PLUGIN_LISTS.plugins.name]],
  ['./src/services/index.ts', ['APP_SERVICES']],
  [
    GENERATED_PLUGIN_LISTS.transport.specifier,
    ['csrfExclusions', 'messagingOptions', 'queueOptions', 'runtimeOptions', 'transportPlugins'],
  ],
]);
const PATH_KEY = 'envFilePath';

/**
 * Whether a statement runs a module that could load a dotenv file unseen. The
 * `@setu-ts` packages load only the paths they are given, and the CLI wrote the
 * generated modules; no other module can be judged from this file. Only
 * `import type` and `export type` are erased: a generated project keeps an
 * import whose names are all marked `type`, so its module still runs.
 */
function runsUnseenModule(statement: AstNode): boolean {
  const specifier = stringValue(statement.source);
  if (specifier === undefined) return false;
  if (statement.importKind === 'type' || statement.exportKind === 'type') return false;
  if (specifier.startsWith('@setu-ts/') || specifier.startsWith('node:')) return false;
  const written = GENERATED_IMPORTS.get(specifier);
  return (
    written === undefined ||
    statement.type !== 'ImportDeclaration' ||
    !nodeList(statement.specifiers).every((entry) =>
      written.includes(identifierName(entry.imported) ?? ''),
    )
  );
}

/** The valid relative paths a literal or a list of literals names. */
function writtenPaths(value: unknown): readonly string[] | undefined {
  const node = unwrapValue(isNode(value) ? value : undefined);
  if (node === undefined) return undefined;
  const items: readonly unknown[] =
    node.type === 'ArrayExpression' && Array.isArray(node.elements) ? node.elements : [node];
  if (items.length === 0) return undefined;
  const paths: string[] = [];
  for (const item of items) {
    const text = stringValue(unwrapValue(isNode(item) ? item : undefined));
    const read = readEnvFilePath(text);
    if (!read.ok || read.path === undefined) return undefined;
    paths.push(read.path);
  }
  return paths;
}

/**
 * Whether a spread is the `...sources.<name>` that the generated devtool code
 * writes, in a file that imports the generated devtool module.
 */
function generatedSpread(property: AstNode, devtool: boolean): boolean {
  if (!devtool) return false;
  const argument = unwrapValue(isNode(property.argument) ? property.argument : undefined);
  return argument?.type === 'MemberExpression' && identifierName(argument.object) === 'sources';
}

/**
 * The options an application call is given, or `undefined` when one of its
 * arguments is not written out there and could therefore name a path unseen.
 */
function writtenOptions(call: AstNode, name: string): readonly AstNode[] | undefined {
  const given = nodeList(call.arguments).slice(name === CONFIG_BACKED_STARTER ? 1 : 0);
  const options = given.map((argument) => unwrapValue(argument) ?? argument);
  return options.every((option) => option.type === 'ObjectExpression') ? options : undefined;
}

/** A starter's `config` option, or `false` when a spread or a computed key could be it. */
function starterConfig(options: readonly AstNode[], devtool: boolean): AstNode | undefined | false {
  let config: AstNode | undefined;
  for (const property of options.flatMap((option) => nodeList(option.properties))) {
    if (property.type === 'SpreadElement' && !generatedSpread(property, devtool)) return false;
    if (property.computed === true) return false;
    if ((identifierName(property.key) ?? stringValue(property.key)) === 'config')
      config = unwrapValue(isNode(property.value) ? property.value : undefined);
  }
  return config;
}

/** Reads the loading options, given how often the file mentions `envFilePath` at all. */
function readOptions(
  options: AstNode | undefined,
  mentions: number,
  unseenModules: boolean,
  devtool: boolean,
): EnvFileDeclaration {
  if (options !== undefined && options.type !== 'ObjectExpression') return UNREADABLE;
  let paths: readonly string[] | undefined;
  let found = 0;
  for (const property of nodeList(options?.properties).flatMap((entry) => {
    const argument =
      entry.type === 'SpreadElement' && isNode(entry.argument)
        ? unwrapValue(entry.argument)
        : undefined;
    return argument?.type === 'ObjectExpression' ? nodeList(argument.properties) : [entry];
  })) {
    if (property.type === 'SpreadElement' && !generatedSpread(property, devtool)) return UNREADABLE;
    if (property.computed === true) return UNREADABLE;
    const key = identifierName(property.key) ?? stringValue(property.key);
    // A configuration that is already loaded ignores `envFilePath`.
    if (key === 'instance') return UNREADABLE;
    if (key !== PATH_KEY) continue;
    found++;
    paths = property.type === 'ObjectProperty' ? writtenPaths(property.value) : undefined;
  }
  if (mentions !== found || found > 1) return UNREADABLE;
  if (found === 1) return paths === undefined ? UNREADABLE : { kind: 'paths', paths };
  return unseenModules ? UNREADABLE : { kind: 'absent' };
}

/**
 * Reads the dotenv files a configuration loads.
 *
 * @param source - The project's `setu.config.ts` text
 * @param pathOnTimeout - The file to name if the caller reports a parse timeout itself
 * @returns `paths` with the validated paths, `absent` when the application loads
 *   none, or `unreadable` when the CLI cannot tell
 */
export async function envFileDeclaration(
  source: string,
  pathOnTimeout?: string,
): Promise<EnvFileDeclaration> {
  const parsed = parseFile(await loadConfigParser(), source, false, pathOnTimeout);
  if (parsed === undefined) return UNREADABLE;
  const names = new Map<string, string>();
  let unseenModules = nodeList(parsed.program.body).some(runsUnseenModule);
  let devtool = false;
  for (const { specifier, local, imported } of valueImports(parsed.program)) {
    if (specifier === `./${DEVTOOL_SOURCES_MODULE}`) devtool = true;
    const framework = specifier.startsWith('@setu-ts/');
    if (imported === PATH_KEY || local === PATH_KEY || (framework && imported === undefined))
      return UNREADABLE;
    if (
      imported !== undefined &&
      ((specifier === '@setu-ts/config-plugin' && LOADERS.has(imported)) ||
        (framework && BUILDERS.has(imported)))
    )
      names.set(local, imported);
  }

  let builder: AstNode | undefined;
  let builderName = '';
  let loader: { readonly call: AstNode; readonly argument: number } | undefined;
  let mentions = 0;
  const declarations = new Set<string>();
  const pending = [{ node: parsed.program, inBuilder: false }];
  while (pending.length > 0) {
    const { node, inBuilder } = pending.pop()!;
    if (node.type === 'ImportDeclaration' || isTypeOnlyNode(node)) continue;
    if ((identifierName(node) ?? stringValue(node)) === PATH_KEY) mentions++;
    // `import()` and `import x = require()` can bring in any module, so neither is judged.
    if (node.type === 'Import' || node.type === 'TSExternalModuleReference') unseenModules = true;
    if (
      [
        'VariableDeclarator',
        'FunctionDeclaration',
        'FunctionExpression',
        'ClassDeclaration',
        'ClassExpression',
        'TSImportEqualsDeclaration',
      ].includes(node.type)
    )
      collectPatternNames(node.id, declarations);
    if (node.type === 'CatchClause') collectPatternNames(node.param, declarations);
    for (const parameter of nodeList(node.params)) collectPatternNames(parameter, declarations);
    const name =
      node.type === 'CallExpression' ? names.get(identifierName(node.callee) ?? '') : undefined;
    if (name !== undefined && LOADERS.has(name)) {
      if (!inBuilder || loader !== undefined) return UNREADABLE;
      loader = { call: node, argument: name === 'loadConfig' ? 1 : 0 };
    } else if (name !== undefined) {
      if (builder !== undefined) return UNREADABLE;
      builder = node;
      builderName = name;
    }
    for (const [key, value] of Object.entries(node)) {
      if (AST_METADATA.has(key)) continue;
      for (const child of Array.isArray(value) ? value : [value])
        if (isNode(child)) pending.push({ node: child, inBuilder: inBuilder || node === builder });
    }
  }

  if (builder === undefined) return UNREADABLE;
  const written = writtenOptions(builder, builderName);
  const starter = builderName !== 'createApplication';
  if (written === undefined || (starter && loader !== undefined)) return UNREADABLE;
  for (const name of declarations) if (names.has(name)) return UNREADABLE;
  if (loader !== undefined) {
    const args = nodeList(loader.call.arguments);
    const options = unwrapValue(args[loader.argument]);
    if (options === undefined && args.length > 0) return UNREADABLE;
    return readOptions(options, mentions, unseenModules, devtool);
  }
  const options = starter ? starterConfig(written, devtool) : undefined;
  return options === false ? UNREADABLE : readOptions(options, mentions, unseenModules, devtool);
}

/**
 * The dotenv path a configuration names, when it names exactly one.
 *
 * @param source - The project's `setu.config.ts` text
 * @returns The validated relative path, or `undefined`
 */
export async function configuredEnvFilePath(source: string): Promise<string | undefined> {
  const declaration = await envFileDeclaration(source);
  return declaration.kind === 'paths' && declaration.paths.length === 1
    ? declaration.paths[0]
    : undefined;
}

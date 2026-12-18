/**
 * Changing a workspace's broker, or one member's RPC style, after scaffolding.
 *
 * One planner for every entry point (M138 §3.7): `setu workspace broker`,
 * `setu workspace rpc`, `setu add grpc` inside a member, and the module
 * regeneration `generate app`, `setu add messaging|queue` and `setu sync` run.
 * It sorts every file a change touches into one of four ownership classes and
 * never writes the developer's own source:
 *
 * 1. CLI-owned, rewritten: each member's `src/transport/index.ts` and the
 *    manifest, and on a broker change also the Dockerfile, `.dockerignore`, the
 *    Compose stack, the Kubernetes objects, and the README's marked section.
 * 2. Merged, never removed: the member manifest gains the packages the new
 *    choice loads (a full-stack member on a broker that backs a queue gains
 *    `@setu-ts/queue-plugin`); packages no longer needed are listed, not deleted.
 * 3. Create-only: the proto toolchain, the node-redis helper, and (on a broker
 *    change) each Node member's telemetry preload.
 * 4. User-owned: `setu.config.ts` and all other source. The planner checks the
 *    config CALLS the module, and refuses — writing nothing — when it does not,
 *    printing the lines to add. That refusal is also the migration path for a
 *    member made before the module existed. A config that does not yet pass
 *    its queue the generated job processors is told the lines in a note.
 *
 * @module
 */

import type { IFileSystem } from '@setu-ts/common';
import {
  strictlyCalledOutsideImports,
  strictlyReferencedOutsideImports,
} from '../diagnostics/wiring.ts';
import {
  createConfigParseBudget,
  parseConfigAst,
  type ConfigParseBudget,
} from '../diagnostics/config-ast.ts';
import { JOBS_SEAM, QUEUE_PROCESSORS_EXPORT } from '../seams/jobs.ts';
import {
  DISCOVERY_MODULE,
  DISCOVERY_OPTIONS_EXPORT,
  DISCOVERY_SPECIFIER,
} from './discovery-module.ts';
import { maskComments, maskSourceDiagnosis, sourceLine } from '../devtool/sources.ts';
import { CLIENT_RANGES } from '../templates/client-dependencies.ts';
import { frameworkSpecifier } from '../templates/framework-specifier.ts';
import { NODE_REDIS_MODULE_PATH, nodeRedisModuleFile } from '../templates/node-redis.ts';
import { type GeneratedFile, joinPath } from '../utils/file-writer.ts';
import { escapeName } from '../utils/names.ts';
import { isMissingPath } from '../utils/filesystem-errors.ts';
import { detectPlugins } from '../utils/plugin-detector.ts';
import { walkProjectFiles } from './adopt.ts';
import { lexImportSpecifiers, readValueImports } from '../utils/import-specifiers.ts';
import { workspaceContainerFiles } from './compose.ts';
import { workspaceK8sFiles } from './k8s.ts';
import {
  MEMBERS_DIR,
  renderWorkspaceManifest,
  WORKSPACE_MANIFEST,
  workspaceSecretVariables,
  type WorkspaceManifest,
  type WorkspaceMember,
} from './manifest.ts';
import { PROTO_OUT_DIR } from './proto-toolchain.ts';
import { type PluginReach, readPluginReach } from './config-graph.ts';
import { renderTransportSection, replaceTransportSection } from './root-files.ts';
import { GRPC_CALLER_CLIENTS, GRPC_PLUGIN, grpcTargets, rpcSpec, type RpcStyle } from './rpc.ts';
import { workspaceProfile } from './runtime-profile.ts';
import { type BrokerName, brokerSpec } from './transport.ts';
import {
  renderTransportModule,
  TRANSPORT_EXPORTS,
  TRANSPORT_MODULE,
  TRANSPORT_SPECIFIER,
  transportModuleShape,
  type TransportHostKind,
  type TransportModuleInput,
} from './transport-module.ts';

/** The discovery plugin's exported factory, which a member with gRPC targets registers. */
const DISCOVERY_PLUGIN_SYMBOL = 'ServiceDiscoveryPlugin';

/** The member config the planner reads, never writes. */
const CONFIG_FILE = 'setu.config.ts';

/** A requested change to how a workspace's members talk. */
export type TransportChange =
  | {
      readonly kind: 'broker';
      readonly broker: BrokerName;
      readonly brokerUrl?: string;
      readonly redisClient?: 'node-redis';
    }
  | { readonly kind: 'rpc'; readonly member: string; readonly rpc: RpcStyle };

/** How the planner behaves. */
export interface TransportChangeOptions {
  /** Turn orphan refusals (§3.8) into warnings. Never bypasses a missing-call refusal. */
  readonly force?: boolean;
  /**
   * Plan even when the manifest already records the change, so a member's module,
   * packages and create-only files are brought back to what its choice needs.
   * `setu add grpc` on a member already on gRPC uses it: adding a package is a
   * request for that package, whatever the manifest says.
   */
  readonly reconcile?: boolean;
}

/** What planning a change produced. Paths are relative to the workspace root. */
export type TransportChangePlan =
  | {
      readonly ok: true;
      /** The manifest as it will be after the change. */
      readonly manifest: WorkspaceManifest;
      /** Nothing would change: same broker, endpoint, client and styles. */
      readonly unchanged: boolean;
      readonly files: readonly GeneratedFile[];
      /** What the developer may still want to do by hand, in order. */
      readonly notes: readonly string[];
      /** Orphaned references the change goes ahead past, under `--force`. */
      readonly warnings: readonly string[];
    }
  | { readonly ok: false; readonly messages: readonly string[] };

/** What the planner knows about one member before it renders anything. */
interface MemberContext {
  readonly member: WorkspaceMember;
  /** The member directory, relative to the workspace root. */
  readonly root: string;
  readonly host: TransportHostKind;
  readonly installed: ReadonlySet<string>;
}

/**
 * Reads how a member's config composes its plugins, and which it installs.
 *
 * The host kind comes from the manifest, not the config: a member declaring
 * `full-stack-starter` is composed by the starter's factory, whatever its
 * config's shape has become.
 *
 * @param fs - The filesystem
 * @param dir - The workspace root (absolute)
 * @param member - The manifest's member
 * @returns Its context
 */
async function memberContext(
  fs: IFileSystem,
  dir: string,
  member: WorkspaceMember,
): Promise<MemberContext> {
  const root = joinPath(MEMBERS_DIR, member.name);
  const installed = await detectPlugins(fs, joinPath(dir, root));
  return {
    member,
    root,
    host: installed.has('full-stack-starter') ? 'app-factory' : 'plugin-list',
    installed,
  };
}

/**
 * The module inputs for a member under a manifest.
 *
 * @param manifest - The workspace manifest
 * @param context - The member's context
 * @returns The inputs
 */
function moduleInput(manifest: WorkspaceManifest, context: MemberContext): TransportModuleInput {
  return {
    broker: brokerSpec(manifest.broker, manifest.redisClient),
    rpc: rpcSpec(context.member.rpc),
    member: context.member.name,
    grpcTargets: grpcTargets(manifest.members, context.member.name),
    host: context.host,
    profile: workspaceProfile(manifest.runtime),
    messaging: context.installed.has('messaging-plugin'),
    queue: context.installed.has('queue-plugin'),
    ...(manifest.brokerUrl === undefined ? {} : { brokerUrl: manifest.brokerUrl }),
  };
}

/**
 * Renders one member's transport module from the manifest and what it installs.
 *
 * Read by `generate app`, `setu add messaging|queue` and `setu sync`, which
 * regenerate the module without changing the transport.
 *
 * @param fs - The filesystem
 * @param dir - The workspace root (absolute)
 * @param manifest - The workspace manifest
 * @param member - The member to render for
 * @param installed - The member's packages, when a caller is about to change them
 * (`setu add` renders the module for the set it is installing, not the one on disk)
 * @returns The module, relative to the workspace root and marked CLI-owned
 */
export async function memberTransportModule(
  fs: IFileSystem,
  dir: string,
  manifest: WorkspaceManifest,
  member: WorkspaceMember,
  installed?: ReadonlySet<string>,
): Promise<GeneratedFile> {
  // A caller that passes `installed` is already holding the set the module must
  // reflect — `setu add` passes the set it is installing, and `adopt` passes the
  // packages it unioned from the project, whose member does not exist on disk yet.
  // The context read is skipped entirely: it would read a member manifest the
  // caller deliberately does not want, and its host is derivable from the set.
  const context: MemberContext =
    installed === undefined
      ? await memberContext(fs, dir, member)
      : {
          member,
          root: joinPath(MEMBERS_DIR, member.name),
          host: installed.has('full-stack-starter') ? 'app-factory' : 'plugin-list',
          installed,
        };
  return {
    path: joinPath(context.root, TRANSPORT_MODULE),
    contents: renderTransportModule(moduleInput(manifest, context)),
    managed: true,
  };
}

/**
 * The transport-module lines a member's config is missing, computed by the same
 * `missingCalls` the refusal uses, never a second copy of it.
 *
 * Read by `adopt`, which prints them once, so the lines an adopted member is
 * told to add are the lines a later switch would ask for.
 *
 * @param fs - The filesystem
 * @param dir - The workspace root (absolute)
 * @param manifest - The workspace manifest
 * @param member - The member to check
 * @returns The lines to add, in order
 */
export async function missingModuleCalls(
  fs: IFileSystem,
  dir: string,
  manifest: WorkspaceManifest,
  member: WorkspaceMember,
): Promise<readonly string[]> {
  const context = await memberContext(fs, dir, member);
  const config = await readText(fs, joinPath(dir, context.root, CONFIG_FILE));
  const input = moduleInput(manifest, context);
  const reach = await discoveryReach(fs, dir, joinPath(dir, context.root), config, input);
  return missingCalls(config, input, reach).lines;
}

/**
 * The name a config already calls an imported value by: its local alias, or
 * `<namespace>.<symbol>` for a namespace import. `undefined` when the config has
 * no value import of it, so the suggested lines add one. The repository's import
 * lexer reads comments, aliases and type imports.
 *
 * @param config - The member's `setu.config.ts`
 * @param symbol - The exported symbol to look for
 * @param specifier - The import specifier to match
 * @returns The local name, or `undefined` when there is no value import
 */
function importedLocal(
  config: string | undefined,
  symbol: string,
  specifier: string,
): string | undefined {
  if (config === undefined) return undefined;
  const imports = readValueImports(config, specifier);
  const local = imports?.pairs.find(([imported]) => imported === symbol)?.[1];
  if (local !== undefined) return local;
  const namespace = imports?.namespaces[0];
  return namespace === undefined ? undefined : `${namespace}.${symbol}`;
}

/**
 * The line that makes `symbol` a value import.
 *
 * A second import of a name the config already binds would not compile
 * ("Duplicate identifier"), whatever module it came from. So when any import
 * already binds the name, the line says what to change instead: drop `type`
 * from a type-only import of it, or import it from `specifier` in place of the
 * module it comes from now. Otherwise it is a new import line.
 *
 * @param config - The member's `setu.config.ts`
 * @param symbol - The exported symbol
 * @param specifier - The module it comes from
 * @returns The suggested line
 */
function valueImportLine(config: string | undefined, symbol: string, specifier: string): string {
  const lexed = config === undefined ? undefined : lexImportSpecifiers(config);
  const binding =
    lexed?.kind === 'ok'
      ? lexed.spans.find(
          (span) =>
            span.kind === 'static' &&
            span.declaration !== undefined &&
            span.declaration.bindings.includes(symbol),
        )
      : undefined;
  if (binding === undefined) return `import { ${symbol} } from '${specifier}';`;
  const isValue = binding.declaration?.valuePairs.some(([, local]) => local === symbol) === true;
  if (!isValue) {
    return `// drop \`type\` from the existing import of ${symbol} from '${binding.value}', so it imports the value`;
  }
  return `// ${symbol} is already imported from '${binding.value}'; import it from '${specifier}' in its place`;
}

/**
 * Why the discovery check cannot read a config, or `undefined` when it can.
 *
 * Two readers decide it: the import lexer (aliases and namespaces) and the
 * call scanner (whether the plugin is called). Either failing means the
 * registration cannot be told apart from its absence. The call scanner records
 * the construct it stopped at, so its reason names that construct and its line;
 * the import lexer's reasons name the construct only.
 *
 * @param config - The member's `setu.config.ts`
 * @returns The reason, or `undefined` when both readers classify it
 */
function discoveryUnreadableReason(config: string): string | undefined {
  const lexed = lexImportSpecifiers(config);
  if (lexed.kind === 'unclassifiable') return lexed.reason;
  // The call check reads the masked source; it cannot run exactly when the mask stops.
  const diagnosis = maskSourceDiagnosis(config);
  return 'stop' in diagnosis
    ? `${diagnosis.stop.reason} at line ${sourceLine(config, diagnosis.stop.offset)}`
    : undefined;
}

/**
 * Reads a file, or `undefined` when it is absent or unreadable.
 *
 * @param fs - The filesystem
 * @param path - Absolute path
 * @returns Its text
 */
async function readText(fs: IFileSystem, path: string): Promise<string | undefined> {
  try {
    return new TextDecoder().decode(await fs.readFile(path));
  } catch {
    return undefined;
  }
}

/**
 * The framework packages that can register `ServiceDiscoveryPlugin` themselves
 * (the starters' plugin builders take a `serviceDiscovery` option), so a config
 * that imports one may already register it. A test derives this list from the
 * packages' manifests: every package that installs the plugin, and its dependents.
 */
export const DISCOVERY_REGISTERING_PACKAGES: readonly string[] = [
  '@setu-ts/full-stack-starter',
  '@setu-ts/microservice-starter',
  '@setu-ts/rest-starter',
];

/**
 * Whether a member's config reaches the discovery plugin, read with esbuild only
 * when the check needs it: a plugin-list member with gRPC targets whose config
 * can be read.
 *
 * @param fs - The filesystem
 * @param root - The workspace root, which no read leaves
 * @param memberDir - The member directory (absolute)
 * @param config - The config's source, when it exists
 * @param input - The member's transport-module input
 * @returns The reach, or undefined when the check does not need it
 */
async function discoveryReach(
  fs: IFileSystem,
  root: string,
  memberDir: string,
  config: string | undefined,
  input: TransportModuleInput,
): Promise<PluginReach | undefined> {
  if (
    config === undefined ||
    (input.grpcTargets ?? []).length === 0 ||
    input.host === 'app-factory' ||
    discoveryUnreadableReason(config) !== undefined
  )
    return undefined;
  return await readPluginReach(
    fs,
    root,
    joinPath(memberDir, CONFIG_FILE),
    `@setu-ts/${DISCOVERY_PACKAGE}`,
    DISCOVERY_PLUGIN_SYMBOL,
    DISCOVERY_REGISTERING_PACKAGES,
  );
}

/**
 * The lines a member's config is missing to call the module, and to register the
 * discovery its gRPC targets need.
 *
 * The discovery half is the other half of `withWorkspaceMember`: a member with
 * gRPC targets but no discovery wiring of its own is a member whose callers
 * will not reach it, so the config is refused until it registers the discovery
 * — with the import lines the config is also missing, and without the plugin
 * import a full-stack starter owns, because the starter is what imports it.
 *
 * @param config - The member's `setu.config.ts`, or `undefined` when unreadable
 * @param input - The module's inputs
 * @returns The lines to add, whether the transport half is among them, and why the
 * discovery registration could not be read, when it could not
 */
function missingCalls(
  config: string | undefined,
  input: TransportModuleInput,
  reach?: PluginReach,
): {
  readonly lines: readonly string[];
  readonly transportMissing: boolean;
  readonly discoveryUnreadable?: string;
  /** Imports the config's graph could not read, when no registration was found. */
  readonly discoveryUnresolved?: readonly string[];
  readonly discoveryForm: string;
} {
  const shape = transportModuleShape(input);
  const factory = input.host === 'app-factory';
  const wantedTransport: readonly (readonly [string, string])[] = [
    [
      TRANSPORT_EXPORTS.runtime,
      factory
        ? 'runtime: runtimeOptions(),'
        : 'RuntimePlugin({ ...runtimeOptions(), <its existing options> }),',
    ],
    ...(shape.messaging
      ? [
          [
            TRANSPORT_EXPORTS.messaging,
            factory
              ? 'messaging: messagingOptions(config),'
              : 'MessagingPlugin(messagingOptions()),',
          ] as const,
        ]
      : []),
    ...(shape.queue
      ? [
          [
            TRANSPORT_EXPORTS.queue,
            factory
              ? 'queue: { ...queueOptions(config) },'
              : 'QueuePlugin({ processors: [...QUEUE_PROCESSORS], ...queueOptions() }),',
          ] as const,
        ]
      : []),
    [
      TRANSPORT_EXPORTS.plugins,
      factory
        ? 'for (const plugin of transportPlugins()) app.register(plugin);'
        : '...transportPlugins(),  // in the plugins array',
    ],
    ...(shape.csrf
      ? [[TRANSPORT_EXPORTS.csrf, 'csrf: { exclude: [...csrfExclusions()] },'] as const]
      : []),
  ];
  // An unreadable or unclassifiable config counts as missing every call: the
  // planner cannot show the module is read, and writing it anyway could leave a
  // member on the old broker with nothing saying so.
  const transportMissing = wantedTransport
    .filter(
      ([symbol]) => config === undefined || strictlyCalledOutsideImports(config, symbol) !== true,
    )
    .map(([, line]) => line);
  const importLine =
    transportMissing.length === 0
      ? undefined
      : `import { ${wantedTransport.map(([symbol]) => symbol).join(', ')} } from '${TRANSPORT_SPECIFIER}';`;

  // A member with gRPC targets registers the discovery its callers need, the
  // way `withWorkspaceMember` wires it. A plugin-list member may register its
  // own provider (for example consul), so any aliased call satisfies the check;
  // the generated discoveryOptions import is demanded only when that call is
  // missing. Merely importing the plugin is not a registration.
  const discoveryLines: string[] = [];
  const discoveryImports: string[] = [];
  let discoveryUnresolved: readonly string[] | undefined;
  // A config neither reader can classify cannot show the registration is
  // there or absent. The switch still refuses it, with the reason and without
  // lines: suggesting a registration it may already have would register the
  // plugin twice, which throws at startup.
  const discoveryUnreadable =
    (input.grpcTargets ?? []).length > 0 && config !== undefined
      ? discoveryUnreadableReason(config)
      : undefined;
  if ((input.grpcTargets ?? []).length > 0 && discoveryUnreadable === undefined) {
    const options =
      importedLocal(config, DISCOVERY_OPTIONS_EXPORT, DISCOVERY_SPECIFIER) ??
      DISCOVERY_OPTIONS_EXPORT;
    const optionsImport = valueImportLine(config, DISCOVERY_OPTIONS_EXPORT, DISCOVERY_SPECIFIER);
    if (factory) {
      if (strictlyReferencedOutsideImports(config ?? '', 'serviceDiscovery') !== true) {
        discoveryLines.push(`serviceDiscovery: ${options}(),`);
        if (options === DISCOVERY_OPTIONS_EXPORT && !optionsImported(config)) {
          discoveryImports.push(optionsImport);
        }
      }
    } else {
      const pkg = `@setu-ts/${DISCOVERY_PACKAGE}`;
      // esbuild's answer: code reachable from the config references the plugin,
      // through any alias, namespace, re-export or spread (a plugin list exported
      // from `./src/platform.ts` and spread in counts; an unused helper does not).
      const discoveryRegistered = reach?.reached === true;
      if (!discoveryRegistered && reach !== undefined && reach.unresolved.length > 0) {
        // An import the bundle could not read may hold the registration. A second
        // one would throw at startup, so the refusal names those imports and
        // offers no lines to paste.
        discoveryUnresolved = reach.unresolved;
      } else if (!discoveryRegistered) {
        // Suggested under the names the config already imports them by, so an
        // aliased import gets a call that compiles and no second import line.
        // A config that imports the plugin through `npm:`/`jsr:` never reaches
        // here: the source mask stops at that import in the config itself, so the
        // config is refused as unreadable first.
        const plugin = importedLocal(config, DISCOVERY_PLUGIN_SYMBOL, pkg);
        discoveryLines.push(`${plugin ?? DISCOVERY_PLUGIN_SYMBOL}(${options}()),`);
        if (plugin === undefined) {
          discoveryImports.push(valueImportLine(config, DISCOVERY_PLUGIN_SYMBOL, pkg));
        }
        if (options === DISCOVERY_OPTIONS_EXPORT && !optionsImported(config)) {
          discoveryImports.push(optionsImport);
        }
      }
    }
  }

  const lines = [
    ...(importLine === undefined ? [] : [importLine]),
    ...discoveryImports,
    ...transportMissing,
    ...discoveryLines,
  ];
  return {
    lines,
    transportMissing: importLine !== undefined,
    ...(discoveryUnreadable === undefined ? {} : { discoveryUnreadable }),
    ...(discoveryUnresolved === undefined ? {} : { discoveryUnresolved }),
    // How this member's host registers discovery: a full-stack member through the
    // starter's option, which the starter turns into the plugin.
    // Any registration passes the check, a provider of the member's own included.
    discoveryForm: factory
      ? `the \`serviceDiscovery\` option (\`${DISCOVERY_OPTIONS_EXPORT}()\` or a provider of its own)`
      : `\`${DISCOVERY_PLUGIN_SYMBOL}(…)\` (with \`${DISCOVERY_OPTIONS_EXPORT}()\` or a provider of its own)`,
  };
}

/**
 * Whether the config already imports `discoveryOptions` under its own name.
 *
 * @param config - The member's `setu.config.ts`
 * @returns `true` when the plain import is there
 */
function optionsImported(config: string | undefined): boolean {
  return (
    importedLocal(config, DISCOVERY_OPTIONS_EXPORT, DISCOVERY_SPECIFIER) ===
    DISCOVERY_OPTIONS_EXPORT
  );
}

/**
 * Finds the references a switch would leave dangling in one member.
 *
 * Every path is escaped where it enters a message: file names come from the
 * developer's tree, and the output sinks leave a line feed alone, so an unescaped
 * name could forge a whole line of output.
 *
 * Scanned with comments masked; a file the masker cannot classify (a template
 * literal, a regex, a division) is scanned as raw text, so it can refuse but is
 * never skipped. The module itself and the proto output are excluded.
 *
 * @param fs - The filesystem
 * @param dir - The workspace root (absolute)
 * @param context - The member's context
 * @param patterns - Each pattern and what stops working if it is left behind
 * @returns `file:line — reason` for every hit
 */
async function orphans(
  fs: IFileSystem,
  dir: string,
  context: MemberContext,
  patterns: readonly (readonly [RegExp, string])[],
  options: { readonly skipConfig?: boolean } = {},
): Promise<readonly string[]> {
  if (patterns.length === 0) return [];
  const memberDir = joinPath(dir, context.root);
  const hits: string[] = [];
  // Only an ABSENT `src/` is an empty scan. Any other failure — a link the walk
  // refuses, an unreadable directory — leaves the scan incomplete, and an
  // incomplete scan is reported like a hit: it is refused unless `--force`.
  const unscanned = (path: string): string =>
    `${escapeName(path)} — could not be scanned, so what it uses is unknown`;
  let sources: readonly string[] = [];
  try {
    sources = await walkProjectFiles(fs, memberDir, 'src');
  } catch (cause) {
    if (!isMissingPath(cause)) hits.push(unscanned(joinPath(context.root, 'src')));
  }
  // `skipConfig` drops `setu.config.ts` from a scan whose pattern is meaningful
  // only in `src/**`: the config's own `transportPlugins()` call is read from
  // its parse tree, not matched as text.
  const leading = options.skipConfig === true ? sources : [CONFIG_FILE, ...sources];
  const files = leading.filter(
    (path) =>
      /\.(?:[cm]?[jt]sx?)$/.test(path) &&
      path !== TRANSPORT_MODULE &&
      !path.startsWith(`${PROTO_OUT_DIR}/`),
  );
  for (const path of files) {
    const text = await readText(fs, joinPath(memberDir, path));
    if (text === undefined) {
      // The config is checked (and refused when unreadable) before this scan runs.
      if (path !== CONFIG_FILE) hits.push(unscanned(joinPath(context.root, path)));
      continue;
    }
    const scanned = maskComments(text) ?? text;
    const lines = scanned.split('\n');
    for (const [pattern, reason] of patterns) {
      lines.forEach((line, index) => {
        if (pattern.test(line))
          hits.push(`${escapeName(joinPath(context.root, path))}:${index + 1} — ${reason}`);
      });
    }
  }
  return hits;
}

/**
 * The string-literal topics a NATS switch would refuse, warned about, never refused.
 *
 * Only messaging positions in files that import `@setu-ts/messaging-plugin` or
 * reference `CAPABILITIES.MESSAGING`: the first argument of `.publish(`,
 * `.request(`, `.respond(` and `.subscribe(`, and a `topic:` property (which
 * covers `defineIntegrationEvent({ topic })`, whose options object is one
 * argument). In-process event names (`IEventBus.subscribe`) and other
 * `subscribe(string)` APIs in files without those markers are not read. This is
 * deliberately a string-literal scan: a topic held in a constant or built at run
 * time is not read.
 *
 * The scan is all-or-nothing per file, and never refuses: a hit is a warning
 * printed with the switch, because a text scan cannot type its receiver. Files
 * that cannot be read are skipped — the orphan scan reports those. The module
 * itself and the proto output are excluded.
 *
 * @param fs - The filesystem
 * @param dir - The workspace root (absolute)
 * @param context - The member's context
 * @returns `file:line` warnings for every string-literal topic outside `app.`
 */
async function natsTopicWarnings(
  fs: IFileSystem,
  dir: string,
  context: MemberContext,
): Promise<readonly string[]> {
  const memberDir = joinPath(dir, context.root);
  let sources: readonly string[] = [];
  try {
    sources = await walkProjectFiles(fs, memberDir, 'src');
  } catch (cause) {
    if (isMissingPath(cause)) {
      // Only an ABSENT `src/` is an empty scan; the config is still read.
    } else {
      // Any other failure leaves the scan incomplete; the orphan scan reports it.
      return [];
    }
  }
  const files = [CONFIG_FILE, ...sources].filter(
    (path) =>
      /\.(?:[cm]?[jt]sx?)$/.test(path) &&
      path !== TRANSPORT_MODULE &&
      !path.startsWith(`${PROTO_OUT_DIR}/`),
  );
  const warnings: string[] = [];
  // The line a position falls on, from the line starts of the masked text the
  // patterns read. They are found once per file and binary-searched: slicing and
  // splitting the text per match is quadratic in a file with one match per line.
  const lineOf = (starts: readonly number[], index: number): number => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle]! <= index) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
  const report = (
    path: string,
    starts: readonly number[],
    index: number,
    topic: string,
    verb: string,
  ): void => {
    if (topic.startsWith('app.')) return;
    warnings.push(
      `${escapeName(joinPath(context.root, path))}:${lineOf(starts, index)} ${verb} "${escapeName(topic)}", which the NATS stream (subjects app.>) refuses; rename it under app.`,
    );
  };
  const verbByMethod: Readonly<Record<string, string>> = {
    publish: 'publishes',
    request: 'requests',
    respond: 'responds on',
    subscribe: 'subscribes to',
  };
  for (const path of files) {
    const text = await readText(fs, joinPath(memberDir, path));
    if (text === undefined) continue;
    const scanned = maskComments(text) ?? text;
    // A marker in a comment is not an import; the pattern runs on the scanned text.
    if (!/['"]@setu-ts\/messaging-plugin['"]|CAPABILITIES\.MESSAGING\b/.test(scanned)) continue;
    const starts = [0];
    for (let at = scanned.indexOf('\n'); at !== -1; at = scanned.indexOf('\n', at + 1))
      starts.push(at + 1);
    // The first argument of a messaging call, and a `topic:` property. A template
    // literal with no substitution is a literal too; one with `${` is built at run
    // time and is not guessed at, so `$` never matches inside the quotes.
    for (const match of scanned.matchAll(
      /\.(publish|request|respond|subscribe)\(\s*(['"`])([^'"`$\n]*?)\2/g,
    )) {
      const verb = verbByMethod[match[1] ?? ''];
      const topic = match[3];
      if (verb === undefined || topic === undefined) continue;
      report(path, starts, match.index ?? 0, topic, verb);
    }
    for (const match of scanned.matchAll(/\btopic\s*:\s*(['"`])([^'"`$\n]*?)\1/g)) {
      const topic = match[2];
      if (topic === undefined) continue;
      report(path, starts, match.index ?? 0, topic, 'declares for');
    }
  }
  return warnings;
}

/**
 * Merges the packages a member now needs into its own manifest.
 *
 * Additive only. A package already declared in any section is left exactly as it
 * is, at its own spec: a second entry beside a `devDependencies` pin makes npm
 * install the dev one. A manifest that is not plain JSON (a JSONC `deno.json`,
 * comments, trailing commas) refuses the whole change by name, because
 * rewriting it would discard what makes it JSONC.
 *
 * @param text - The member manifest's contents
 * @param path - Its path, for the refusal
 * @param additions - Per section, the entries to add
 * @returns The new contents (undefined when nothing changes), or the refusal
 */
function mergeManifest(
  text: string,
  path: string,
  additions: Readonly<Record<string, Readonly<Record<string, string>>>>,
): { readonly contents?: string } | { readonly refusal: string } {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown>;
  } catch {
    const lines = Object.entries(additions).flatMap(([section, entries]) =>
      Object.entries(entries).map(([name, value]) => `  "${section}": { "${name}": "${value}" }`),
    );
    return {
      refusal: `${escapeName(path)} is not plain JSON, so it cannot be rewritten without losing its comments; add these yourself, then run this again:\n${lines.join('\n')}`,
    };
  }
  const declared = new Set<string>();
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'imports']) {
    const entries = parsed[section];
    if (entries !== null && typeof entries === 'object') {
      for (const name of Object.keys(entries)) declared.add(`${section}:${name}`);
    }
  }
  const dependencyLike = new Set(['dependencies', 'devDependencies', 'peerDependencies']);
  let changed = false;
  const next: Record<string, unknown> = { ...parsed };
  for (const [section, entries] of Object.entries(additions)) {
    const current = parsed[section];
    const map: Record<string, unknown> =
      current !== null && typeof current === 'object' ? { ...(current as object) } : {};
    for (const [name, value] of Object.entries(entries)) {
      const elsewhere =
        dependencyLike.has(section) &&
        [...dependencyLike].some((other) => declared.has(`${other}:${name}`));
      if (name in map || elsewhere) continue;
      map[name] = value;
      changed = true;
    }
    next[section] = map;
  }
  return changed ? { contents: `${JSON.stringify(next, null, 2)}\n` } : {};
}

/** The framework package a full-stack member's Redis-backed queue needs. */
const QUEUE_PACKAGE = 'queue-plugin';

/** The framework package a member with gRPC targets needs to resolve its siblings. */
const DISCOVERY_PACKAGE = 'service-discovery-plugin';

/**
 * Whether a member under these inputs needs the queue package, as generating it
 * on that broker gives it (`member-host.ts`, M139d V12-33): a full-stack member on
 * a broker that backs a queue (Redis, RabbitMQ). Switching to one later merges the
 * package so `setu g job` works (V12-60). The jobs seam is NOT pre-created: the
 * config is the developer's, and a barrel it does not read yet would fail
 * `setu check` with setu.E006 before any job exists; `setu g job` writes it.
 *
 * @param input - The module's inputs
 * @returns `true` when the member needs them
 */
function needsQueueSeam(input: TransportModuleInput): boolean {
  return (
    input.host === 'app-factory' &&
    input.broker.connection !== undefined &&
    input.broker.queueArgs !== undefined
  );
}

/**
 * The packages and manifest entries a member needs under a manifest.
 *
 * @param input - The module's inputs
 * @returns Per manifest section, the entries a scaffold would write
 */
function neededEntries(
  input: TransportModuleInput,
): Readonly<Record<string, Readonly<Record<string, string>>>> {
  const shape = transportModuleShape(input);
  const { broker, rpc } = input;
  const clients = [
    ...(shape.messaging && broker.messagingArgs !== undefined
      ? (broker.messagingClients ?? [])
      : []),
    ...(shape.queue && broker.queueArgs !== undefined ? (broker.queueClients ?? []) : []),
    ...(rpc.clients ?? []),
    ...((input.grpcTargets ?? []).length === 0 ? [] : GRPC_CALLER_CLIENTS),
  ].filter((name, index, all) => all.indexOf(name) === index);
  const framework = [
    ...(needsQueueSeam(input) ? [QUEUE_PACKAGE] : []),
    ...(rpc.plugin === undefined && (input.grpcTargets ?? []).length === 0
      ? []
      : [GRPC_PLUGIN.pkg]),
    // A member with gRPC targets resolves its siblings through the discovery
    // map: the package the member's config imports, whether or not the template
    // already registers the plugin.
    ...((input.grpcTargets ?? []).length === 0 ? [] : [DISCOVERY_PACKAGE]),
  ];
  if (input.profile.manifestKind === 'deno') {
    return {
      imports: {
        ...Object.fromEntries(clients.map((name) => [name, `npm:${name}@${CLIENT_RANGES[name]}`])),
        ...Object.fromEntries(
          framework.map((pkg) => [`@setu-ts/${pkg}`, frameworkSpecifier(pkg, 'deno')]),
        ),
        ...rpc.memberImports,
      },
      ...(rpc.memberTasks === undefined ? {} : { tasks: rpc.memberTasks }),
    };
  }
  return {
    dependencies: {
      ...Object.fromEntries(clients.map((name) => [name, CLIENT_RANGES[name]!])),
      ...Object.fromEntries(
        framework.map((pkg) => [`@setu-ts/${pkg}`, frameworkSpecifier(pkg, 'npm')]),
      ),
    },
    ...(rpc.memberScripts === undefined ? {} : { scripts: rpc.memberScripts }),
    ...(rpc.memberDevDependencies === undefined
      ? {}
      : { devDependencies: rpc.memberDevDependencies }),
  };
}

/**
 * The manifest a change produces.
 *
 * @param manifest - The workspace manifest now
 * @param change - The requested change
 * @returns The manifest after it
 */
function applyChange(manifest: WorkspaceManifest, change: TransportChange): WorkspaceManifest {
  if (change.kind === 'rpc') {
    return {
      ...manifest,
      members: manifest.members.map((member) => {
        if (member.name !== change.member) return member;
        const { rpc: _previous, ...rest } = member;
        return change.rpc === 'grpc' ? { ...rest, rpc: 'grpc' } : rest;
      }),
    };
  }
  const { brokerUrl: _url, redisClient: _client, ...rest } = manifest;
  return {
    ...rest,
    broker: change.broker,
    ...(change.brokerUrl === undefined ? {} : { brokerUrl: change.brokerUrl }),
    ...(change.redisClient === undefined || change.broker !== 'redis'
      ? {}
      : { redisClient: change.redisClient }),
  };
}

/**
 * Whether two manifests record the same thing, whatever order their keys are in.
 *
 * A change rebuilds the manifest object, so its keys can come out in another order
 * than the file's; comparing the rendered text would call a no-op a change.
 *
 * @param a - One manifest
 * @param b - The other
 * @returns `true` when every field, and every member's, is equal
 */
function sameManifest(a: WorkspaceManifest, b: WorkspaceManifest): boolean {
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value !== null && typeof value === 'object'
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
          )
        : value;
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/**
 * Why this member's config must lose its `transportPlugins()` argument before
 * the switch goes ahead, read from the config's OWN parse tree
 * (`parseConfigAst`, the reader `setu check` uses): the regenerated module
 * takes the argument only while the member serves or calls gRPC, so a config
 * still passing options there would fail the member's type-check. The local
 * name is resolved through the config's import of the transport module, so an
 * aliased binding counts, and a `transportPlugins` inside a string or comment
 * never does. A config the parser cannot read is refused too — the check must
 * not guess.
 *
 * @param config - The member's `setu.config.ts` as read, or `undefined` when
 *   it could not be read (refused fail-closed)
 * @param context - The member's context, for the path the refusal names
 * @param budget - The run's shared parser budget
 * @returns The refusal, or `undefined` when the config passes no argument
 */
async function transportPluginsArgumentRefusal(
  config: string | undefined,
  context: MemberContext,
  budget: ConfigParseBudget,
): Promise<string | undefined> {
  const named = escapeName(joinPath(context.root, CONFIG_FILE));
  if (config === undefined) {
    return `${named} could not be read to check whether its transportPlugins() call passes options, so the change is refused for this member.`;
  }
  const ast = await parseConfigAst(config, budget);
  if (ast.transportPluginsArgument.state === 'some') {
    return (
      `${named}:${ast.transportPluginsArgument.line} — passes options to transportPlugins(), ` +
      'which the regenerated module will no longer take, so remove the argument from the transportPlugins() call'
    );
  }
  if (ast.transportPluginsArgument.state === 'unknown') {
    const reason = ast.undecidable?.reason ?? 'could not parse';
    return (
      `${named}:${ast.undecidable?.line ?? 1} could not be parsed to check whether its ` +
      `transportPlugins() call passes options (${escapeName(reason)}), so the change is refused ` +
      'for this member. Fix the parse error at that line, then run this again.'
    );
  }
  return undefined;
}

/**
 * The member's `src/**` files that mention `transportPlugins` at all — the
 * transport module itself excluded, its zero-argument call is the generated
 * one. The plugins may be composed in a `src/plugins.ts` instead of the
 * config, so a mention outside the config fails the switch closed: whatever
 * the mention is, the regenerated module may no longer take what it passes.
 * The scan reuses the orphan scan's file walk, and a plain word match is
 * deliberate — a false positive refuses a switch `--force` can carry, while a
 * false negative leaves the member failing its own type-check.
 *
 * @param fs - The filesystem
 * @param dir - The workspace root (absolute)
 * @param context - The member's context
 * @returns `file:line — reason` for every mention outside the config
 */
function transportPluginsSourceHits(
  fs: IFileSystem,
  dir: string,
  context: MemberContext,
): Promise<readonly string[]> {
  return orphans(
    fs,
    dir,
    context,
    [
      [
        /\btransportPlugins\b/,
        'mentions transportPlugins(), which the regenerated module will no longer take options for, so remove the argument from the transportPlugins() call',
      ],
    ],
    { skipConfig: true },
  );
}

/**
 * Plans a change to the workspace broker or one member's RPC style.
 *
 * @param fs - The filesystem
 * @param dir - The workspace root (absolute)
 * @param manifest - The workspace manifest as read
 * @param change - The validated change
 * @param options - `force` turns orphan refusals into warnings
 * @returns Every file to write, or why nothing may be written
 */
export async function planTransportChange(
  fs: IFileSystem,
  dir: string,
  manifest: WorkspaceManifest,
  change: TransportChange,
  options: TransportChangeOptions = {},
): Promise<TransportChangePlan> {
  const next = applyChange(manifest, change);
  if (options.reconcile !== true && sameManifest(next, manifest)) {
    return { ok: true, manifest: next, unchanged: true, files: [], notes: [], warnings: [] };
  }
  const profile = workspaceProfile(next.runtime);
  const before = brokerSpec(manifest.broker, manifest.redisClient);
  const after = brokerSpec(next.broker, next.redisClient);
  // An RPC change reaches the member and every member that calls it: a caller's
  // module registers the plugin's client for its gRPC targets (M139b §3.12).
  const affected =
    change.kind === 'rpc'
      ? next.members.filter(
          (member) =>
            member.name === change.member || (member.dependsOn ?? []).includes(change.member),
        )
      : next.members;

  const files: GeneratedFile[] = [];
  const notes: string[] = [];
  const refusals: string[] = [];
  const orphaned: string[] = [];
  // One parser budget for the whole plan: every config this change reads —
  // the transportPlugins check below — shares the diagnosis-wide bound.
  const parseBudget = createConfigParseBudget();
  const natsWarnings: string[] = [];

  for (const member of affected) {
    const context = await memberContext(fs, dir, member);
    const input = moduleInput(next, context);
    const previous = manifest.members.find((entry) => entry.name === member.name)!;
    const memberDir = joinPath(dir, context.root);

    const config = await readText(fs, joinPath(memberDir, CONFIG_FILE));
    const missing = missingCalls(
      config,
      input,
      await discoveryReach(fs, dir, memberDir, config, input),
    );
    if (missing.discoveryUnreadable !== undefined) {
      refusals.push(
        `${escapeName(joinPath(context.root, CONFIG_FILE))} cannot be read to check its transport and discovery wiring (${escapeName(missing.discoveryUnreadable)}), so the change is refused for this member. Make sure it registers discovery exactly once, through ${missing.discoveryForm}, then rewrite or move that construct out of the file: the check reads the file again on every run and refuses until it can.`,
      );
      continue;
    }
    if (missing.lines.length > 0) {
      // An adopted member's module was just written, so the sync hint would tell
      // it to re-create a file that exists; it is dropped for an existing module.
      const transportExists =
        (await readText(fs, joinPath(memberDir, TRANSPORT_MODULE))) !== undefined;
      const discoveryExists =
        (await readText(fs, joinPath(memberDir, DISCOVERY_MODULE))) !== undefined;
      const intro = missing.transportMissing
        ? `${escapeName(joinPath(context.root, CONFIG_FILE))} does not read its CLI-owned transport module, so the change would not reach it. Add these lines (the module is ${escapeName(joinPath(context.root, TRANSPORT_MODULE))}${transportExists ? '' : '; `setu sync` writes it'}), then run this again:`
        : `${escapeName(joinPath(context.root, CONFIG_FILE))} does not register the discovery its gRPC targets need, so the change would not reach it. Add these lines (the module is ${escapeName(joinPath(context.root, DISCOVERY_MODULE))}${discoveryExists ? '' : '; `setu sync` writes it'}), then run this again:`;
      refusals.push(intro, ...missing.lines.map((line) => `  ${line}`));
      continue;
    }
    if (missing.discoveryUnresolved !== undefined) {
      refusals.push(
        `${escapeName(joinPath(context.root, CONFIG_FILE))} registers no ${DISCOVERY_PLUGIN_SYMBOL} that this check can see, which its gRPC targets need, and its imports include some this check does not read: ${missing.discoveryUnresolved.map((entry) => escapeName(entry)).join('; ')}. The registration may be in one of them. If it is, do not add a second one: the app throws at startup on a duplicate plugin; move it into a module this check reads instead (for a starter's \`serviceDiscovery\` option, drop the option and register ${DISCOVERY_PLUGIN_SYMBOL}(discoveryOptions()) in the plugin list). If none of them registers it, register discovery once through ${missing.discoveryForm}. Then run this again.`,
      );
      continue;
    }

    const patterns: (readonly [RegExp, string])[] = [];
    const oldVariable = before.connection?.variable;
    if (
      change.kind === 'broker' &&
      oldVariable !== undefined &&
      oldVariable !== after.connection?.variable
    ) {
      patterns.push([
        new RegExp(`\\b${oldVariable}\\b`),
        `reads ${oldVariable}, whose ${before.name} service the Compose stack will no longer start`,
      ]);
    }
    if (
      change.kind === 'rpc' &&
      member.name === change.member &&
      previous.rpc === 'grpc' &&
      change.rpc === 'http'
    ) {
      patterns.push(
        [
          /\bCAPABILITIES\.GRPC\b/,
          'resolves the gRPC service, which this member will no longer register',
        ],
        [
          /['"]@setu-ts\/grpc-plugin['"]/,
          'imports the gRPC plugin, which this member will no longer register',
        ],
        [
          /['"](?:\.{1,2}\/)*(?:src\/)?gen\//,
          'imports generated proto descriptors no plugin will serve',
        ],
      );
      // The regenerated module takes no `transportPlugins()` argument once no
      // `GrpcPlugin` call is rendered, so a config still passing options there
      // would fail the member's own type-check. Read from the config's AST,
      // fail closed; and any OTHER src file mentioning the name refuses too —
      // the plugins may be composed there instead of in the config.
      const configRefusal = await transportPluginsArgumentRefusal(config, context, parseBudget);
      if (configRefusal !== undefined) orphaned.push(configRefusal);
      for (const hit of await transportPluginsSourceHits(fs, dir, context)) orphaned.push(hit);
    }
    // A caller whose gRPC targets this change empties loses the plugin's client
    // with them (M139b §3.12), so code still calling it is orphaned the same way.
    // A caller that serves gRPC itself keeps the plugin: only its client calls lose
    // their target, and its own services still import the plugin and resolve it.
    if (
      change.kind === 'rpc' &&
      member.name !== change.member &&
      grpcTargets(manifest.members, member.name).length > 0 &&
      grpcTargets(next.members, member.name).length === 0
    ) {
      if (member.rpc === 'grpc') {
        patterns.push([
          /\bgrpcClient(?:Provider)?\b/,
          `calls ${change.member} over gRPC, which it will no longer serve`,
        ]);
      } else {
        patterns.push(
          [
            /['"]@setu-ts\/grpc-plugin['"]/,
            `imports the gRPC plugin, whose client this member will no longer register once ${change.member} stops serving gRPC`,
          ],
          [
            /\bCAPABILITIES\.GRPC\b/,
            `resolves the gRPC service, which this member will no longer register`,
          ],
        );
        // Its module loses the `GrpcPlugin` call with its last target, so its
        // `transportPlugins()` takes no argument after the re-render: a config
        // still passing options there would fail the type-check. Same AST
        // check as the switched member's, same fail-closed rule, and the same
        // src/** mention scan.
        const configRefusal = await transportPluginsArgumentRefusal(config, context, parseBudget);
        if (configRefusal !== undefined) orphaned.push(configRefusal);
        for (const hit of await transportPluginsSourceHits(fs, dir, context)) orphaned.push(hit);
      }
    }
    // One push per hit: a file with ~130,000 matching lines, or that many files,
    // gives more hits than a spread call can pass without overflowing the stack.
    for (const hit of await orphans(fs, dir, context, patterns)) orphaned.push(hit);
    // NATS refuses a subject outside its stream subjects, so a switch to NATS
    // warns about every string-literal topic left behind — a warning, never a
    // refusal: a text scan cannot type its receiver.
    if (change.kind === 'broker' && next.broker === 'nats')
      for (const warning of await natsTopicWarnings(fs, dir, context)) natsWarnings.push(warning);

    files.push({
      path: joinPath(context.root, TRANSPORT_MODULE),
      contents: renderTransportModule(input),
      managed: true,
    });

    // A Deno member's manifest is `deno.json`, else `deno.jsonc` — the order Deno and
    // `detectPlugins` read them in. A JSONC file that is not plain JSON is refused by
    // `mergeManifest`, which prints the lines to add by hand.
    const candidates =
      profile.manifestKind === 'deno' ? ['deno.json', 'deno.jsonc'] : ['package.json'];
    let manifestPath = joinPath(context.root, candidates[0] ?? 'package.json');
    let text: string | undefined;
    for (const candidate of candidates) {
      const path = joinPath(context.root, candidate);
      text = await readText(fs, joinPath(dir, path));
      if (text !== undefined) {
        manifestPath = path;
        break;
      }
    }
    if (text === undefined) {
      refusals.push(
        `${escapeName(manifestPath)} cannot be read, so the packages this change needs cannot be declared.`,
      );
    } else {
      const merged = mergeManifest(text, manifestPath, neededEntries(input));
      if ('refusal' in merged) refusals.push(merged.refusal);
      else if (merged.contents !== undefined)
        files.push({ path: manifestPath, contents: merged.contents, managed: true });
    }

    const shape = transportModuleShape(input);
    const created = [
      ...(input.rpc.memberFiles?.(member.name, profile.manifestKind === 'deno') ?? []),
      ...(after.redisClient === 'node-redis' && (shape.messaging || shape.queue)
        ? [nodeRedisModuleFile()]
        : []),
    ];
    for (const file of created) {
      const path = joinPath(context.root, file.path);
      if ((await readText(fs, joinPath(dir, path))) === undefined) files.push({ ...file, path });
    }

    // What the module needed before and no longer does, for THIS member's shape:
    // a REST member never had the broker's client, so it is never listed. Worded
    // as the module's need, not the member's — another plugin (a cache from
    // `setu add cache`) may still load the package.
    const previousInput = moduleInput(manifest, { ...context, member: previous });
    const names = (entries: ReturnType<typeof neededEntries>): readonly string[] =>
      Object.entries(entries)
        .filter(([section]) => section === 'dependencies' || section === 'imports')
        .flatMap(([, map]) => Object.keys(map));
    const nowNeeded = new Set(names(neededEntries(input)));
    // The starter registers the queue on every broker, and a jobs seam imports
    // the package, so leaving a broker that backs a queue never orphans it.
    // The discovery package is likewise never orphaned: the config keeps the
    // wiring regardless of the targets, so the package is never reported as left.
    const left = names(neededEntries(previousInput)).filter(
      (name) =>
        !nowNeeded.has(name) &&
        name !== `@setu-ts/${QUEUE_PACKAGE}` &&
        name !== `@setu-ts/${DISCOVERY_PACKAGE}`,
    );
    if (left.length > 0) {
      notes.push(
        `${escapeName(context.root)}: its transport module no longer uses ${left.join(', ')}; left in its manifest, so remove what nothing else needs.`,
      );
    }
    // The config is the developer's: the planner never writes it, so a member that
    // does not yet hand its jobs to the queue is told the two lines that do, and
    // that `setu check` requires them once `setu g job` has written a job.
    if (
      needsQueueSeam(input) &&
      config !== undefined &&
      strictlyReferencedOutsideImports(config, QUEUE_PROCESSORS_EXPORT) !== true
    ) {
      notes.push(
        `${escapeName(joinPath(context.root, CONFIG_FILE))}: once \`setu g job\` writes a job, \`setu check\` reports setu.E006 until this file imports { ${QUEUE_PROCESSORS_EXPORT} } from './${JOBS_SEAM.barrel}' and starts its queue option with processors: [...${QUEUE_PROCESSORS_EXPORT}],`,
      );
    }
    if (previous.rpc === 'grpc' && member.rpc !== 'grpc') {
      notes.push(`${escapeName(context.root)}: the proto toolchain files were left in place.`);
    }
    if (before.redisClient === 'node-redis' && after.redisClient !== 'node-redis') {
      notes.push(
        `${escapeName(joinPath(context.root, NODE_REDIS_MODULE_PATH))} is no longer imported by the transport module; it was left in place.`,
      );
    }
  }

  if (refusals.length > 0) return { ok: false, messages: refusals };
  if (orphaned.length > 0 && options.force !== true) {
    return {
      ok: false,
      messages: [
        'Refusing the change: code still uses what it removes, or could not be checked. Fix these, or pass --force to go ahead anyway:',
        ...orphaned.map((hit) => `  ${hit}`),
      ],
    };
  }

  files.push({ path: WORKSPACE_MANIFEST, contents: renderWorkspaceManifest(next), managed: true });
  if (change.kind === 'broker') {
    // A create-only file is the developer's to keep: the two flags are exclusive,
    // so the preload is left as it is rather than marked managed.
    files.push(
      ...workspaceContainerFiles(next, after, profile).map((file) =>
        file.createOnly === true ? file : { ...file, managed: true },
      ),
    );
    files.push(...workspaceK8sFiles(next, after).map((file) => ({ ...file, managed: true })));
    const readme = await readText(fs, joinPath(dir, 'README.md'));
    const section = renderTransportSection(
      after,
      profile,
      next.brokerUrl,
      workspaceSecretVariables(next.members),
    );
    const result = replaceTransportSection(readme, section);
    if ('contents' in result) {
      files.push({ path: 'README.md', contents: result.contents, managed: true });
    } else {
      notes.push(result.notice);
    }
    if (before.compose?.files !== undefined) {
      const kept = before.compose.files.filter(
        (file) => !(after.compose?.files ?? []).some((other) => other.path === file.path),
      );
      for (const file of kept)
        notes.push(`${file.path} belonged to the ${before.name} broker; it was left in place.`);
    }
  }

  // The NATS note is printed once, after the switch, however many members
  // carried a topic the stream will refuse.
  if (change.kind === 'broker' && next.broker === 'nats' && after.connection?.note !== undefined)
    notes.push(after.connection.note);

  return {
    ok: true,
    manifest: next,
    unchanged: false,
    files,
    notes,
    warnings: [...orphaned, ...natsWarnings],
  };
}

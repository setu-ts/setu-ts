import { newerCliRefusal } from '../utils/project-version.ts';
import { failureText } from '../utils/filesystem-errors.ts';
import type { CommandRunner } from '../utils/run-command.ts';
import { startTaskAccess, withReadGrant, withWriteGrant } from '../utils/deno-read-grant.ts';
import { ZERO_CONFIG_WIRINGS } from '../utils/plugin-wirings.ts';
/**
 * `setu add <plugin>` — installing a framework package into a project.
 *
 * D3: `setu generate --help` printed
 * `guard  (unavailable — install @setu-ts/auth-plugin)` and offered no command
 * to do it, so unlocking a gated schematic meant hand-editing `deno.json` and
 * re-running `deno install`. Every gate the CLI ships pointed at a step the CLI
 * would not take.
 *
 * Dispatched before the schematic registry, exactly as `custom` and the `app`
 * verb are, and deliberately NOT a registry entry: a `Schematic` is a pure
 * `(names, options) => GeneratedFile[]` that performs no I/O, while this reads
 * the target's manifest and rewrites it.
 *
 * @module
 */

import { runWithProjectLock, type IProjectLockDependencies } from '../utils/project-lock.ts';
import { devtoolRuntimeRefusal } from '../devtool/planner.ts';
import {
  ConfigParseTimeoutError,
  loadConfigParser,
  parseFile,
  parseConfigAst,
  type AuthSignedValuesState,
  type FactSource,
  type SessionOptionsFact,
} from '../diagnostics/config-ast.ts';
import {
  drizzleOutput,
  MIGRATE_TEST_PATH,
  migrateTestScript,
  testDatabaseUrl,
  DRIZZLE_SCHEMA_PATH,
  existingDrizzleDialect,
  namesOtherDrizzleSchema,
  existingSchemaTool,
  type ExistingSchemaTool,
  otherSchemaToolRefusal,
  prismaSpec,
  withDatabaseScripts,
  databaseConfig,
} from './add-database.ts';
import type { Prompter } from '../prompt.ts';
import { planViewSetup, VIEWS_CONTROLLER } from './add-view.ts';
import { diagnoseProject, barrelPlanInput } from '../diagnostics/diagnose.ts';
import { readBarrel } from '../diagnostics/barrel-drift.ts';
import { readProjectSources } from '../diagnostics/project-sources.ts';
import { referenceMask } from '../diagnostics/reference-mask.ts';
import { planBarrel, type BarrelHoldReason } from '../diagnostics/barrel-hold.ts';
import {
  CONTROLLERS_SEAM,
  FUNCTIONAL_CONTROLLERS_SEAM,
  HTTP_SEAM_DIR,
  withControllerArtifact,
} from '../seams/http.ts';
import { renderModuleIndex } from '../seams/modules.ts';
import {
  identifierName,
  isFunctionNode,
  isNode,
  isTypeOnlyNode,
  nodeList,
  stringValue,
  unwrapValue,
  type AstNode,
} from '../diagnostics/ast.ts';
import {
  AST_METADATA,
  indexConfigBindings,
  localFunction,
  outsideValueWrappers,
} from '../diagnostics/config-bindings.ts';
import { createConfigParseBudget } from '../diagnostics/config-ast.ts';
import { compareManagedFiles } from '../diagnostics/managed-files.ts';
import {
  refuseHeldModule,
  refuseLegacyRegistrations,
  refuseParseTimeout,
  renderHeldBarrel,
} from '../diagnostics/render.ts';
import { formatForTarget } from '../utils/prettier-format.ts';
import { reportDryRunPlan } from '../utils/file-writer.ts';
import { afterLastImport } from '../utils/import-placement.ts';
import { barrelImportPlan } from '../utils/barrel-imports.ts';
import type { IFileSystem } from '@setu-ts/common';
import { parseEnv } from '@setu-ts/common';
import { parseEnv as parseNodeEnv } from 'node:util';
import { deriveNames, escapeName, isKebabIdentifier } from '../utils/names.ts';
import { suggestName } from '../flags.ts';
import type { ParsedArgs } from '../args.ts';
import {
  CONFIG_MODULE,
  EXIT_ERROR,
  EXIT_INTERRUPTED,
  EXIT_OK,
  EXIT_USAGE,
  PROGRAM_NAME,
  type TargetRuntime,
} from '../constants.ts';
import {
  type GeneratedFile,
  type ICliFileSystem,
  findExisting,
  joinPath,
  keptFileLines,
  readExistingText,
  resolveDir,
  writeFiles,
} from '../utils/file-writer.ts';
import {
  databaseFilePath,
  dotenvDestination,
  lacksEnvValue,
  planEnvVariableAt,
  planIgnoreEntries,
  planMemberIgnores,
  assignsEnv,
  loadsEnvValue,
  planMemberEnvFile,
  planMemberEnvFileRecord,
  planMemberPostgres,
  planSecretEnvFileGuards,
  secretEnvIgnoreNotice,
  readProjectText,
  withEnvVariable,
  withFilledSecret,
} from '../utils/env-planning.ts';
import { assignedEnvValue } from '../utils/env-assignment.ts';
import { planTestSecrets, sameButFormatted } from '../utils/test-secrets.ts';
import { configNamesEnvTest, ENV_TEST_FILE, isEnvTestPath } from '../templates/env-test-file.ts';
import { frameworkSpecifier } from '../templates/framework-specifier.ts';
import { generateSecret } from '../templates/secret.ts';
import { operatorSecretFiles } from '../workspace/operator-secrets.ts';
import {
  BROKER_COMPOSE_FILE,
  cliInvocation,
  AFTER_CLONING_HEADING,
  cloneEnvText,
  LOCAL_TRANSPORT_HEADING,
  renderLocalTransportSection,
  resolveHost,
} from '../templates/project-files.ts';
import {
  APP_SUPPORT_PATH,
  MODULE_CONTEXT_PATH,
  renderModuleContextSupport,
  postgresAddressNeedsDatabase,
  TEST_DATABASE_NAME_REQUIRED,
  TEST_DATABASE_REFERENCE,
  renderTestAppSupport,
  renderTestServer,
  renderTestServerWithoutDatabaseCheck,
  TEST_SERVER_PATH,
} from '../schematics/test-harness.ts';
import { MINIMAL_HOST } from '../templates/minimal.ts';
import { isCoveredDotenvName, localDotenvPath } from '../templates/env-file.ts';
import { envFileDeclaration, type EnvFileDeclaration } from '../diagnostics/env-declaration.ts';
import { GENERATED_LINE_WIDTH } from '../templates/root-settings.ts';
import type { EnvVariable, LocalImport } from '../templates/registry.ts';
import { WORKERS_CLIENT_ADDRESS } from '../templates/workers-client-address.ts';
import {
  brokerComposeFiles,
  brokerEnvVariables,
  armFlagValues,
  missingComposeName,
  missingComposeServices,
  withComposeServices,
  readArmFlag,
  redisClientRefusal,
  standaloneOverlayRefusal,
  starterOptionLiteral,
  REDIS_CLIENTS,
} from '../templates/broker.ts';
import {
  starterArmSet,
  starterOptionValue,
  withStarterOption,
  withStarterOptionReplaced,
  withStarterArmEntry,
  starterLiteralEntries,
} from './starter-options.ts';
import { stringFlag } from '../args.ts';
import { refuseSymlinkedMember, type AncestorManifestWarning } from '../utils/symlinked-member.ts';
import { reportAgentsHint, withRefreshedBriefs } from '../agents/refresh.ts';
import { dirArgument } from '../utils/dir-argument.ts';
import { detectTargetRuntime, RuntimeMarkerUnreadableError } from '../utils/runtime-detector.ts';
import { findWorkspaceMarker } from '../utils/project-detector.ts';
import { readJsonManifest } from '../utils/manifest-reader.ts';
import { interruptionMessage } from '../utils/interruption.ts';
import { detectPlugins } from '../utils/plugin-detector.ts';
import { composingStarter, GATED_STARTER_ARMS } from '../utils/starter-arms.ts';
import { generatorMode } from '../utils/generator-mode.ts';
import {
  MESSAGE_HANDLERS_EXPORT,
  MESSAGING_BARREL,
  MESSAGING_BARREL_MARKER,
  SUBSCRIPTION_SEAM,
} from '../seams/messaging.ts';
import { scanModules } from '../utils/module-scanner.ts';
import { siteUrl } from '../utils/repository-links.ts';
import { detectPackageManager, installCommand } from '../utils/package-manager.ts';
import { hostSeamSpecs } from '../seams/registry.ts';
import type { SeamArtifacts, SeamSpec } from '../seams/seam-spec.ts';
import { DuplicateArtifactNameError, scanArtifacts } from '../utils/artifact-scanner.ts';
import {
  seamFiles,
  seamLocalImports,
  withPluginOptionSeams,
  STARTER_SEAMS,
  starterSeamLiteral,
} from '../templates/seam.ts';
import { renderPluginCall } from '../utils/render-call.ts';
import {
  installSearchDirs,
  unknownWorkspaceRedisClient,
  workspaceManifestRefusal,
  workspaceMemberOf,
} from '../app-loader.ts';
import {
  findSecretCollision,
  manifestProblemDetail,
  renderWorkspaceManifest,
  workspaceSecretVariables,
  workspaceProjectSlugOf,
  MEMBERS_DIR,
  WORKSPACE_MANIFEST,
  type WorkspaceManifest,
  type WorkspaceMember,
} from '../workspace/manifest.ts';
import { DISCOVERY_OPTIONS_EXPORT, DISCOVERY_SPECIFIER } from '../workspace/discovery-module.ts';
import { projectComposeName } from '../workspace/compose-name.ts';
import { memberTransportModule } from '../workspace/rewire.ts';
import { renderTransportSection, replaceTransportSection } from '../workspace/root-files.ts';
import { applyTransportChange } from './workspace.ts';
import { TRANSPORT_EXPORTS, TRANSPORT_SPECIFIER } from '../workspace/transport-module.ts';
import {
  brokerSpec,
  memberPostgresService,
  optionCarryingEmulatorEntry,
  renderConnection,
  realtimeTopic,
  type RedisClient,
  type BrokerName,
  type BrokerSpec,
  type ComposeBacking,
  type TransportConnection,
} from '../workspace/transport.ts';
import { workspaceProfile } from '../workspace/runtime-profile.ts';
import { CLIENT_RANGES, TELEMETRY_PEERS } from '../templates/client-dependencies.ts';
import {
  isGeneratedTelemetryPreload,
  telemetryArmsOfDependencies,
  TELEMETRY_HOOK_MODULES,
  TELEMETRY_PRELOAD_PATH,
  telemetryHookModules,
  telemetryPreloadContents,
  type TelemetryDriverArm,
} from '../templates/telemetry-preload.ts';
import {
  planWorkspacePeers,
  readDependencyManifest,
  withPeerDependencies,
} from '../utils/peer-dependencies.ts';
import {
  NODE_REDIS_FACTORY,
  NODE_REDIS_IMPORT,
  NODE_REDIS_IMPORT_LINE,
  NODE_REDIS_MODULE_PATH,
  nodeRedisModuleFile,
} from '../templates/node-redis.ts';
import {
  AGENT_RUN_TABLES,
  AGENT_RUN_TABLES_EXPORT,
  AGENT_RUN_TABLES_PATH,
  AGENT_RUNS_FACTORY,
  AGENT_RUNS_MODULE_PATH,
  agentRunsModuleFile,
  agentRunTablesFile,
} from '../templates/agent-runs-module.ts';
import {
  DATABASE_CLIENT_PATH,
  DATABASE_OPTIONS_FACTORY,
  DATABASE_SCHEMA_PATH,
  type DatabaseDialect,
  databaseClientFile,
  databaseSchemaFile,
} from '../templates/database-module.ts';
import {
  POSTGRES_COMPOSE,
  VECTOR_STORE_COMPOSE,
  VECTOR_STORE_CONNECTION,
  VECTOR_STORE_FACTORY,
  VECTOR_STORE_MODULE_PATH,
  vectorStoreModuleFile,
} from '../templates/vector-store-module.ts';
import {
  callArguments,
  callsIdentifier,
  DEVTOOL_SOURCES_MODULE,
  factoryScope,
  frameworkImportsRetargeted,
  maskComments,
  maskImportDeclarations,
  maskSourceCode,
  packageSpecifierCount,
  parseImportItem,
  readDevtoolSourceNames,
  referencesIdentifier,
  renderDevtoolSources,
  withDevtoolSourceWiring,
} from '../devtool/sources.ts';
import type { ISpecifierSpan } from '../utils/import-specifiers.ts';
import {
  CONFIG_LEXER_MAX_BYTES,
  hasNonImportBinding,
  lexImportSpecifiers,
} from '../utils/import-specifiers.ts';
import { reindentLiteral } from '../templates/plugin-args.ts';
import { RUNTIME_WIRING } from '../templates/rest.ts';
import { runAddSignIn } from './add-sign-in.ts';
import { ADD_USER_PATH } from '../templates/sign-in-files.ts';

/** What `runAddCommand` reaches the outside world through. */
export interface AddCommandDependencies extends IProjectLockDependencies {
  /** Runs external tools; formatting a Deno project's files runs `deno fmt`. */
  readonly runCommand?: CommandRunner;
  /** Reports skipped ancestor manifests through the current command. */
  readonly warnAboutAncestorManifest: AncestorManifestWarning;
  /** Creates a fresh local secret when adding session support. */
  readonly secret?: () => string;
  readonly ask?: Prompter;
  /** The filesystem all reads and writes go through. */
  readonly fs: IFileSystem;
  /** The working directory a relative `--dir` resolves against (absolute). */
  readonly cwd: string;
  /**
   * The shell's logical working directory, when it is absolute and resolves to
   * the same place as the physical `cwd`. Used ONLY to refuse a write through a
   * symlinked workspace member; it never authorizes one.
   */
  readonly logicalCwd?: string;
  /** Writes a line of normal output. */
  readonly log: (message: string) => void;
  /** Writes a line of error output. */
  readonly error: (message: string) => void;
  /** Cooperative interruption signal checked at write boundaries. */
  readonly interrupt?: AbortSignal;
  /** Collects what a dry run would write, by path, for the next package of the batch. */
  readonly planned?: Map<string, string>;
}

/** A package pin and the npm section that consumes it. */
interface IAddablePackage {
  /** Bare package name pinned at the CLI version. */
  readonly pkg: string;
  /** Packages used only while developing belong in npm devDependencies. */
  readonly section?: 'dev';
  /**
   * Optional peer packages a package manager will not install for the
   * consumer. Written on the runtimes listed here, at their
   * {@linkcode CLIENT_RANGES} range: into `package.json` `dependencies`, or
   * into a `deno.json`/`deno.jsonc` import map as `npm:<name>@<range>`.
   */
  readonly peers?: {
    readonly runtimes: readonly TargetRuntime[];
    readonly packages: readonly string[];
  };
}

/**
 * The framework packages this command will install.
 *
 * An explicit allow-list rather than "anything under `@setu-ts/`", because the
 * range this writes is the CLI's OWN version — which is only correct for
 * packages released as one version with it. A typo therefore has to be refused
 * rather than pinned to a version that does not exist.
 *
 * Short names are what a developer types; the full specifier is what the
 * manifest carries. Both resolve, so `setu add auth` and
 * `setu add @setu-ts/auth-plugin` are the same command.
 */
export const ADDABLE: ReadonlyMap<string, IAddablePackage> = new Map([
  [
    'agent-runs',
    {
      pkg: 'agent-runs-plugin',
      peers: { runtimes: ['node', 'deno', 'bun', 'cloudflare-workers'], packages: ['ai'] },
    },
  ],
  ['audit', { pkg: 'audit-plugin' }],
  ['auth', { pkg: 'auth-plugin' }],
  ['cache', { pkg: 'cache-plugin' }],
  ['cloudflare', { pkg: 'cloudflare-plugin' }],
  ['common', { pkg: 'common' }],
  ['config', { pkg: 'config-plugin' }],
  ['cqrs', { pkg: 'cqrs-plugin' }],
  ['database', { pkg: 'database-plugin' }],
  ['decorator', { pkg: 'decorator-plugin' }],
  ['di', { pkg: 'di-plugin' }],
  ['events', { pkg: 'events-plugin' }],
  ['exceptions', { pkg: 'exceptions' }],
  ['feature-flags', { pkg: 'feature-flags-plugin' }],
  // Both plugins import their runtime lazily from an OPTIONAL peer, which no
  // package manager installs for the consumer: without it the app fails at
  // start. `@connectrpc/connect-node` is left out — only an outbound client
  // needs it, and the workspace RPC path records the same two packages.
  [
    'graphql',
    {
      pkg: 'graphql-plugin',
      peers: { runtimes: ['node', 'deno', 'bun', 'cloudflare-workers'], packages: ['graphql'] },
    },
  ],
  [
    'grpc',
    {
      pkg: 'grpc-plugin',
      peers: {
        runtimes: ['node', 'deno', 'bun', 'cloudflare-workers'],
        packages: ['@connectrpc/connect', '@bufbuild/protobuf'],
      },
    },
  ],
  ['health', { pkg: 'health-plugin' }],
  ['http-security', { pkg: 'http-security-plugin' }],
  ['idempotency', { pkg: 'idempotency-plugin' }],
  ['localization', { pkg: 'localization-plugin' }],
  ['logger', { pkg: 'logger-plugin' }],
  ['mail', { pkg: 'mail-plugin' }],
  [
    'mcp',
    {
      pkg: 'mcp-plugin',
      peers: {
        runtimes: ['node', 'deno', 'bun', 'cloudflare-workers'],
        packages: ['@modelcontextprotocol/server'],
      },
    },
  ],
  ['messaging', { pkg: 'messaging-plugin' }],
  ['metrics', { pkg: 'metrics-plugin' }],
  ['multi-tenancy', { pkg: 'multi-tenancy-plugin' }],
  ['notification', { pkg: 'notification-plugin' }],
  [
    'openapi',
    {
      pkg: 'openapi-plugin',
      peers: {
        runtimes: ['node', 'deno', 'bun'],
        packages: ['swagger-ui-dist'],
      },
    },
  ],
  ['queue', { pkg: 'queue-plugin' }],
  ['react-router', { pkg: 'react-router-plugin' }],
  ['realtime-backplane', { pkg: 'realtime-backplane-plugin' }],
  ['resilience', { pkg: 'resilience-plugin' }],
  ['scheduler', { pkg: 'scheduler-plugin' }],
  ['secrets', { pkg: 'secrets-plugin' }],
  ['sdk', { pkg: 'sdk' }],
  ['service-discovery', { pkg: 'service-discovery-plugin' }],
  ['session', { pkg: 'session-plugin' }],
  ['sse', { pkg: 'sse-plugin' }],
  ['static', { pkg: 'static-plugin' }],
  ['storage', { pkg: 'storage-plugin' }],
  ['testing', { pkg: 'testing', section: 'dev' }],
  [
    'telemetry',
    {
      pkg: 'telemetry-plugin',
      peers: {
        runtimes: ['node', 'bun', 'deno', 'cloudflare-workers'],
        packages: Object.keys(TELEMETRY_PEERS),
      },
    },
  ],
  [
    'validation',
    {
      pkg: 'validation-plugin',
      peers: { runtimes: ['deno', 'node', 'bun', 'cloudflare-workers'], packages: ['zod'] },
    },
  ],
  // Collections and the adapter's client are the application's, so the
  // registration is printed, never inserted (M135 §3.13).
  ['vector-store', { pkg: 'vector-store-plugin' }],
  [
    'view',
    {
      pkg: 'view-plugin',
      peers: { runtimes: ['node', 'bun', 'deno', 'cloudflare-workers'], packages: ['hono'] },
    },
  ],
  ['websocket', { pkg: 'websocket-plugin', peers: { runtimes: ['node'], packages: ['ws'] } }],
  ['worker-pool', { pkg: 'worker-pool-plugin' }],
]);

export const RUNTIME_RESTRICTIONS: ReadonlyMap<
  string,
  { readonly runtimes: readonly TargetRuntime[]; readonly reason: string }
> = new Map([
  [
    'cloudflare-plugin',
    {
      runtimes: ['cloudflare-workers'],
      reason: 'it requires Cloudflare Workers environment bindings at registration',
    },
  ],
  [
    'queue-plugin',
    {
      runtimes: ['deno', 'node', 'bun'],
      reason:
        "its default queue lives in one isolate's memory, so a job added in one request is lost to the others; on Workers, register CloudflarePlugin({ queue: { binding } }) with a queue export in src/index.ts (setu add cloudflare)",
    },
  ],
  [
    'scheduler-plugin',
    {
      runtimes: ['deno', 'node', 'bun'],
      reason:
        'it runs jobs from a long-lived timer, which a Worker does not have; on Workers, schedule with WorkersCron from @setu-ts/cloudflare-plugin through a scheduled export in src/index.ts (createScheduledHandler) and [triggers] crons in wrangler.toml (its commented cron block)',
    },
  ],
  // An in-memory cache or store lives in one isolate, so a write one request
  // makes is missing in the next; CloudflarePlugin serves both capabilities
  // from KV and R2, and a second provider of either would refuse startup.
  [
    'realtime-backplane-plugin',
    {
      runtimes: ['deno', 'node', 'bun'],
      reason:
        "its memory transport lives in one isolate and its Redis transport needs a socket; on Workers, register CloudflarePlugin({ env, durableObject: { binding: 'REALTIME', topic: '<topic>' } }) and export RealtimeBackplaneObject (cloudflare-plugin README, Durable Objects — realtime backplane)",
    },
  ],
  [
    'static-plugin',
    {
      runtimes: ['deno', 'node', 'bun'],
      reason:
        'it reads files from disk, which a Worker does not have; on Workers, serve files as static assets through [assets] in wrangler.toml (a full-stack project already serves public/ that way)',
    },
  ],
  [
    'cache-plugin',
    {
      runtimes: ['deno', 'node', 'bun'],
      reason:
        "its stores live in one isolate's memory or need a Redis socket; on Workers, serve the cache from KV with CloudflarePlugin({ env, cache: { binding: 'CACHE_KV' } }) (setu add cloudflare registers it; wrangler.toml's commented KV block declares the binding)",
    },
  ],
  [
    'storage-plugin',
    {
      runtimes: ['deno', 'node', 'bun'],
      reason:
        "its default store lives in one isolate's memory; on Workers, serve storage from R2 with CloudflarePlugin({ env, storage: { binding: 'UPLOADS' } }) (setu add cloudflare registers it; wrangler.toml's commented R2 block declares the binding)",
    },
  ],
]);

/**
 * The generated-artifact seam a zero-config provider consumes through its options.
 *
 * `setu new` wires each seam into `setu.config.ts` at scaffold time (for example
 * `EventsPlugin({ handlers: EVENT_HANDLERS })` on `microservice`). `setu add` used to
 * insert the bare call instead, so every handler a later `setu generate` wrote into
 * the seam barrel was registered by nothing — the M60 defect class. This carries the
 * same wiring `setu new` emits, derived from the same seam registry.
 */
export interface AddSeam {
  /** Options argument for the provider call, e.g. `{ handlers: EVENT_HANDLERS }`. */
  readonly args: string;
  /** Config imports that bring the barrel symbols into scope. */
  readonly imports: readonly { readonly symbols: readonly string[]; readonly from: string }[];
  /** The seam barrels, rendered empty, for a project that has none yet. */
  readonly files: readonly GeneratedFile[];
}

/**
 * The members of a CLI-authored object literal, without its braces, edge
 * whitespace or trailing comma — so two of them join with one `, `.
 *
 * @param literal - An object literal such as `{ adapter: 'redis' }`
 * @returns Its members, e.g. `adapter: 'redis'`
 */
function objectBody(literal: string): string {
  return literal.trim().slice(1, -1).trim().replace(/,$/, '').trim();
}

/**
 * The options literal with the transactional store option appended: an
 * idempotency registration beside agent-runs carries it after whatever options
 * the transport selected, so one call holds both keys.
 *
 * @param args - The options literal built so far
 * @param append - Whether the transactional option is wanted
 * @returns The joined options, or `args` unchanged when not wanted
 */
function withTransactionalStoreOption(args: string, append: boolean): string {
  return append ? `{ ${objectBody(args)}, ${TRANSACTIONAL_STORE_OPTION} }` : args;
}

/**
 * The seams a provider consumes in a project with the given packages.
 *
 * Class-based projects receive handlers through `DecoratorPlugin`'s ingress barrel,
 * so `hostSeamSpecs` omits the functional event and CQRS seams there and this
 * returns none — the bare call stays correct.
 *
 * @param bare - Bare package name being added
 * @param installed - Bare package names installed after this add
 * @returns The provider's seam families, in registry order
 */
function addSeamSpecs(bare: string, installed: ReadonlySet<string>): readonly SeamSpec[] {
  if (ZERO_CONFIG_WIRINGS.get(bare) === undefined) return [];
  return hostSeamSpecs(installed).filter((spec) => spec.requiresPlugin === bare);
}

/**
 * The generated artifacts already on disk for a provider's seam families, keyed
 * by schematic name.
 *
 * `setu add` writes a seam barrel into an EXISTING project, which may already
 * hold generated artifacts of that family, so the barrel renders from a scan of
 * the project rather than from an empty list — otherwise `add queue` over a
 * project that had already run `g job` wrote `QUEUE_PROCESSORS = []`, and `setu
 * check` answered with `setu.E003` naming the barrel it had just watched the
 * CLI write. The scan is the SAME one `setu check` compares its barrels against
 * (`scanArtifacts` over the provider's specs), never a second one, so the bytes
 * `add` writes and the bytes `check` expects cannot disagree.
 *
 * Two files of one family with one base name make the scan refuse; as in `setu
 * check`, the read degrades to an empty scan, and the barrel written is the one
 * the check finding names as drifted.
 *
 * Exported for its degrade test; not part of the CLI's public API.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project's root directory (absolute)
 * @param bare - Bare package name being added
 * @param installed - Bare package names installed after this add
 * @returns Admitted artifact names by schematic name; empty when the provider consumes no seam
 */
export async function scannedSeamArtifacts(
  fs: IFileSystem,
  dir: string,
  bare: string,
  installed: ReadonlySet<string>,
): Promise<SeamArtifacts> {
  const specs = addSeamSpecs(bare, installed);
  if (specs.length === 0) return {};
  try {
    return (await scanArtifacts(fs, dir, specs)).artifacts;
  } catch (cause) {
    if (!(cause instanceof DuplicateArtifactNameError)) throw cause;
    return {};
  }
}

/**
 * Resolves the seam a provider consumes in a project with the given packages.
 *
 * Class-based projects receive handlers through `DecoratorPlugin`'s ingress barrel,
 * so `hostSeamSpecs` omits the functional event and CQRS seams there and this
 * returns `undefined` — the bare call stays correct.
 *
 * @param bare - Bare package name being added
 * @param installed - Bare package names installed after this add
 * @param artifacts - Artifact names already on disk, by schematic name; a barrel
 *   written into an existing project must list them
 * @returns The seam wiring, or `undefined` when the provider consumes none
 */
export function addSeam(
  bare: string,
  installed: ReadonlySet<string>,
  artifacts: SeamArtifacts = {},
): AddSeam | undefined {
  const provider = ZERO_CONFIG_WIRINGS.get(bare);
  if (provider === undefined) return undefined;
  const specs = addSeamSpecs(bare, installed);
  if (specs.length === 0) return undefined;
  const args = withPluginOptionSeams([{ pkg: bare, symbol: provider.symbol }], specs)[0]?.args;
  if (args === undefined) return undefined;
  return { args, imports: seamLocalImports(specs), files: seamFiles(specs, artifacts) };
}

/** The memory vector store's registration, for vectors of the given length. */
function memoryVectorStoreCall(dimensions: number): string {
  return `VectorStorePlugin({ adapter: new MemoryVectorStore(), collections: [{ name: 'documents', dimensions: ${dimensions} }] })`;
}

/** The store class {@linkcode memoryVectorStoreCall} reads, from the plugin's own package. */
const MEMORY_VECTOR_STORE_IMPORT: readonly LocalImport[] = [
  { symbols: ['MemoryVectorStore'], from: '@setu-ts/vector-store-plugin' },
];

/** The registration `setu add agent-runs` writes; the module it calls holds the definitions. */
const AGENT_RUNS_CALL = `AgentRunsPlugin(${AGENT_RUNS_FACTORY}())`;

/** The import {@linkcode AGENT_RUNS_CALL} reads. */
const AGENT_RUNS_IMPORT: readonly LocalImport[] = [
  { symbols: [AGENT_RUNS_FACTORY], from: `./${AGENT_RUNS_MODULE_PATH}` },
];

/** The registration `setu add database --type drizzle` writes beside its files. */
const DRIZZLE_DATABASE_CALL = `DatabasePlugin({ type: 'drizzle', options: ${DATABASE_OPTIONS_FACTORY}() })`;

/** The option value of {@linkcode DRIZZLE_DATABASE_CALL}, and a starter's `database` arm. */
const DRIZZLE_DATABASE_ARGS = callArgumentText(DRIZZLE_DATABASE_CALL);

/** The import {@linkcode DRIZZLE_DATABASE_CALL} reads: the client module's factory. */
const DATABASE_OPTIONS_IMPORT: readonly LocalImport[] = [
  { symbols: [DATABASE_OPTIONS_FACTORY], from: `./${DATABASE_CLIENT_PATH}` },
];

const WORKERS_OPENAPI_SWAGGER = "{ assets: 'cdn' }";

/** The concrete registration to show when configuration belongs to the application. */
function registrationLine(
  bare: string,
  signedValues = false,
  rememberSeconds?: number,
  runtime?: TargetRuntime,
): string | undefined {
  // The two whose whole call depends on nothing the application owns: the text
  // printed is the text this command writes where it can.
  if (runtime !== undefined && (bare === 'http-security-plugin' || bare === 'config-plugin'))
    return backendCallRegistration(bare, '', runtime);
  if (bare === 'openapi-plugin' && runtime === 'cloudflare-workers')
    return `OpenApiPlugin({ swagger: ${WORKERS_OPENAPI_SWAGGER} })`;
  if (bare === 'validation-plugin') return VALIDATION_CALL;
  const zero = ZERO_CONFIG_WIRINGS.get(bare);
  if (zero !== undefined) return `${zero.symbol}()`;
  if (bare === 'mcp-plugin') return 'McpPlugin({})';
  if (bare === 'agent-runs-plugin') return AGENT_RUNS_CALL;
  if (bare === 'di-plugin') return 'DiPlugin()';
  // `rbac` is what registers the authorization service a generated guard asks;
  // without it every permission check answers 501. `signedValues` joins the call
  // only when this run left the dotenv file holding both signing secrets usable
  // and different.
  if (bare === 'auth-plugin') {
    return signedValues
      ? 'AuthPlugin({ jwt: {}, rbac: { roles: {} }, signedValues: {} })'
      : 'AuthPlugin({ jwt: {}, rbac: { roles: {} } })';
  }
  // `--remember` gives the printed call the lifetime the written call carries,
  // so a project the CLI never writes still sees it.
  if (bare === 'session-plugin')
    return rememberSeconds === undefined
      ? 'SessionPlugin()'
      : `SessionPlugin({ rememberMaxAge: ${rememberSeconds} })`;
  if (bare === 'telemetry-plugin') {
    return "TelemetryPlugin({ serviceName: '<service-name>', exporter: 'console' })";
  }
  if (bare === 'localization-plugin') {
    return "LocalizationPlugin({ supportedLocales: ['en'], catalogues: { en: {} } })";
  }
  if (bare === 'grpc-plugin') return 'GrpcPlugin({ services: [] })';
  if (bare === 'database-plugin') return "DatabasePlugin({ type: 'memory' })";
  if (bare === 'feature-flags-plugin') return FEATURE_FLAGS_CALL;
  if (bare === 'notification-plugin') return 'NotificationPlugin({ channels: {} })';
  if (bare === 'graphql-plugin') {
    return "GraphqlPlugin({ typeDefs: '<your-schema>', resolvers: {} })";
  }
  if (bare === 'static-plugin') return "StaticPlugin({ root: '<public-directory>' })";
  if (bare === 'react-router-plugin') {
    return "ReactRouterPlugin({ serverBuildPath: '<server-build-module>' })";
  }
  if (bare === 'multi-tenancy-plugin') return "MultiTenancyPlugin({ resolver: 'header' })";
  if (bare === 'vector-store-plugin') {
    return memoryVectorStoreCall(768);
  }
  if (bare === 'service-discovery-plugin') {
    return "ServiceDiscoveryPlugin({ provider: 'static', services: {} })";
  }
  if (bare === 'cloudflare-plugin') {
    // `setu add cloudflare` is accepted only on cloudflare-workers, whose
    // generated factory passes the platform sink to RuntimePlugin, so the
    // plugin needs only `env`. A config whose RuntimePlugin does not receive
    // the sink gets the explicit form printed as the alternative.
    return 'CloudflarePlugin({ env })';
  }
  return undefined;
}

/**
 * Whether an existing option or call argument already carries exactly these options.
 *
 * Compared with whitespace and trailing commas removed, because Prettier rewraps the
 * literal an npm-target project was written with, and on the literal's properties rather
 * than its braces, because a generated call may carry a seam property first
 * (`processors: [...QUEUE_PROCESSORS]`). Callers pass the one option or call they read, never
 * the whole file, so an unrelated object cannot match (PR #519 review).
 *
 * @param existing - The existing option value or call arguments
 * @param literal - The options this command would write
 * @returns `true` when the same options are present
 */
function sameOptions(existing: string, literal: string): boolean {
  const body = layoutFree(literal).replace(/^\{|\}$/g, '');
  return body !== '' && layoutFree(existing).includes(body);
}

/** Options text without the whitespace and trailing commas a formatter chooses. */
function layoutFree(text: string): string {
  return text.replace(/\s+/g, '').replace(/,([}\])])/g, '$1');
}

/** Whether options are exactly these and nothing more, whatever their layout. */
function onlyOptions(existing: string, literal: string): boolean {
  return layoutFree(existing) === layoutFree(literal);
}

/**
 * Escapes the regex metacharacters in `name` so a pattern built from it matches
 * the name literally. A binding is an identifier, and `$` is both a valid
 * identifier character and a regex anchor, so an alias such as `$Mail` would
 * otherwise never match.
 *
 * @param name - The identifier to escape
 * @returns The name with every regex metacharacter backslash-escaped
 */
function escapeRegExp(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The body of the async `createApp` the full-stack template writes. Its header
 * is presented to the strict factory recognizer as the synchronous one, padded
 * so every offset still points into the source.
 *
 * @param source - The config source
 * @returns The factory's scope, or `undefined` when it is not classified
 */
function asyncFactoryScope(source: string): ReturnType<typeof factoryScope> {
  return factoryScope(
    source
      .replace(/^export async function createApp/m, 'export function createApp      ')
      .replace(': Promise<IKernelApplication>', ': IKernelApplication         '),
  );
}

/**
 * The app factory's body in either form a template writes: the plugin list's
 * synchronous factory, or the full-stack starter's async one.
 *
 * @param source - The config source
 * @returns The factory's scope, or `undefined` when it is not classified
 */
function appFactoryScope(source: string): ReturnType<typeof factoryScope> {
  return (
    factoryScope(source) ??
    (composingStarter(source)?.symbol === 'createFullStackAppFromConfig'
      ? asyncFactoryScope(source)
      : undefined)
  );
}

/**
 * The source text of each call's arguments to a provider inside the app factory.
 *
 * Calls are found on masked code, so a mention in a comment or string is not a call, and
 * read back from the source at the same offsets, so string values can be compared.
 *
 * @param source - The config source
 * @param bare - Bare package name of the provider
 * @param symbol - The provider's factory export
 * @returns Each call's argument text; empty when the factory is not classified
 */
function providerCallArguments(source: string, bare: string, symbol: string): readonly string[] {
  return providerCallSpans(source, bare, symbol).map(({ open, close }) =>
    source.slice(open + 1, close),
  );
}

/** Where each of those calls opens and closes its parentheses. */
function providerCallSpans(
  source: string,
  bare: string,
  symbol: string,
): readonly { readonly open: number; readonly close: number }[] {
  const binding = providerBinding(source, bare, symbol);
  const scope = appFactoryScope(source);
  if (binding === undefined || scope === undefined) return [];
  const found: { open: number; close: number }[] = [];
  const call = new RegExp(`(?<![\\w$.])${escapeRegExp(binding)}\\s*\\(`, 'g');
  for (const match of scope.code.slice(scope.start, scope.end).matchAll(call)) {
    const open = scope.start + match.index + match[0].length - 1;
    let depth = 0;
    for (let at = open; at < scope.end; at++) {
      const c = scope.code[at];
      if (c === '(' || c === '{' || c === '[') depth++;
      else if ((c === ')' || c === '}' || c === ']') && --depth === 0) {
        found.push({ open, close: at });
        break;
      }
    }
  }
  return found;
}

/**
 * The state of the `transactional` key in the configuration's one
 * IdempotencyPlugin call, read through the masked walkers: `set` when it holds
 * a value other than the literal falsy three — the developer's own
 * transactional configuration, left alone — `falsy` when it holds `false`,
 * `undefined` or `null`, and `absent` when the key is missing or the call is
 * not one readable plain-object literal (a spread, a computed key, more than
 * one call), which the merge refuses and the note reports.
 */
type TransactionalState =
  | { readonly kind: 'set' }
  | { readonly kind: 'falsy'; readonly value: string }
  | { readonly kind: 'absent' };

/**
 * Reads the `transactional` key of the configuration's one IdempotencyPlugin
 * call. A call that is not one readable plain-object literal answers `absent`.
 *
 * @param source - The configuration source
 * @returns The state of the `transactional` key
 */
function idempotencyTransactionalState(source: string): TransactionalState {
  const calls = providerCallArguments(source, 'idempotency-plugin', 'IdempotencyPlugin');
  if (calls.length !== 1) return { kind: 'absent' };
  const entries = starterLiteralEntries(calls[0]!.trim());
  if (entries === undefined) return { kind: 'absent' };
  const found = entries.find(([key]) => key === 'transactional');
  if (found === undefined) return { kind: 'absent' };
  return found[1] === 'false' || found[1] === 'undefined' || found[1] === 'null'
    ? { kind: 'falsy', value: found[1] }
    : { kind: 'set' };
}

/**
 * Whether the configuration's one IdempotencyPlugin call is the bare call the
 * CLI itself writes: an upgrade of it is the whole written registration, while
 * a merge into a configured call adds one option beside the developer's.
 *
 * @param source - The configuration source
 * @returns `true` when the one call is bare
 */
function idempotencyCallIsBare(source: string): boolean {
  const calls = providerCallArguments(source, 'idempotency-plugin', 'IdempotencyPlugin');
  return calls.length === 1 && calls[0]!.trim() === '';
}

/**
 * The note a run prints when the configuration's idempotency call beside
 * agent-runs cannot carry the transactional option: the option and the import
 * it reads, named for the developer to add by hand. A call whose
 * `transactional` key holds `false`, `undefined` or `null` is told to set it
 * rather than add it — the key is there, and a merge will not overwrite it.
 *
 * @param state - The state of the call's `transactional` key
 * @param log - Where guidance goes
 */
function printTransactionalNote(state: TransactionalState, log: (line: string) => void): void {
  log(
    state.kind === 'falsy'
      ? `  A run definition with transactionalTools needs a transactional IdempotencyPlugin; its transactional option is set to ${state.value} in setu.config.ts. Set it to: ${TRANSACTIONAL_STORE_OPTION}`
      : `  A run definition with transactionalTools needs a transactional IdempotencyPlugin; add to its options: ${TRANSACTIONAL_STORE_OPTION}`,
  );
  log("  import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';");
  log(TRANSACTIONAL_STORE_ENTITY_NOTE);
}

/**
 * The configuration with its one bare `Provider()` call given transport options.
 *
 * Only the zero-argument call the CLI itself writes, inside the factory, and only
 * when it is the binding's one use in the file (comments and imports masked):
 * then the user's choice of backend is applied rather than printed beside an
 * unchanged in-memory call. A call that already has arguments is the user's and
 * stays as it is, with the options printed.
 *
 * @param source - The configuration source
 * @param bare - The plugin package, without the scope
 * @param args - The transport options to pass
 * @param own - Arguments this command itself writes by default; a call holding
 *   exactly these is the CLI's as a bare one is
 * @returns The rewritten source, or `undefined` when the call is not one of those
 */
function withBareCallArguments(
  source: string,
  bare: string,
  args: string,
  own?: string,
): string | undefined {
  const symbol = ZERO_CONFIG_WIRINGS.get(bare)?.symbol;
  if (symbol === undefined) return undefined;
  const binding = providerBinding(source, bare, symbol);
  const scope = appFactoryScope(source);
  if (binding === undefined || scope === undefined) return undefined;
  const replaceable = providerCallSpans(source, bare, symbol).filter(({ open, close }) => {
    const existing = source.slice(open + 1, close);
    return (
      scope.code.slice(open - binding.length, open) === binding &&
      (existing.trim() === '' ||
        (own !== undefined && onlyOptions(existing, own) && !onlyOptions(args, own)))
    );
  });
  const uses = [
    ...maskImportDeclarations(maskComments(source) ?? source).matchAll(
      new RegExp(`(?<![\\w$.])${escapeRegExp(binding)}(?![\\w$])`, 'g'),
    ),
  ];
  if (replaceable.length !== 1 || uses.length !== 1) return undefined;
  const at = replaceable[0]!.open - binding.length;
  // Rendered at the width the project formats at, at the call's own column: a
  // long options literal — the SMTP arm, say — breaks the way `deno fmt` breaks
  // it instead of being written as one over-wide line. An upgrade that already
  // fits stays the one line it was.
  const lineStart = source.lastIndexOf('\n', at - 1) + 1;
  const call = renderPluginCall(binding, args, at - lineStart);
  return `${source.slice(0, at)}${call}${source.slice(replaceable[0]!.close + 1)}`;
}

/**
 * Gives the CLI's own bare provider call the selected options together with the
 * generated artifacts it consumes (the jobs barrel's `processors`, say), and
 * imports that barrel, so a rewrite never drops the wiring a fresh insert has.
 *
 * @param source - Existing `setu.config.ts` contents
 * @param bare - Bare package name being added
 * @param seam - The combined options and barrel imports
 * @returns The updated config, or `undefined` when the call or the imports
 *   cannot be edited safely, which leaves the printed guidance
 */
function withBareCallSeam(source: string, bare: string, seam: AddSeam): string | undefined {
  const plan = barrelImportPlan(source, seam.imports, true);
  if (plan === undefined) return undefined;
  const rewritten = withBareCallArguments(source, bare, seam.args);
  if (rewritten === undefined) return undefined;
  // The rewrite inserted the options inside the call's parentheses. A top-level
  // import may follow createApp, so the planned position can lie after the call:
  // it then moves by the inserted length.
  let changed = 0;
  while (changed < source.length && source[changed] === rewritten[changed]) changed++;
  const at = plan.at > changed ? plan.at + rewritten.length - source.length : plan.at;
  return `${rewritten.slice(0, at)}${plan.text}${rewritten.slice(at)}`;
}

/**
 * Adds the missing properties of a seam's options to an existing provider call's
 * single object-literal argument, and imports the barrel those options read.
 *
 * The microservice template registers `QueuePlugin({ processors })`, so a
 * transport flag must merge `adapter`/`url` into that literal instead of
 * printing a call without `processors` — pasting which would stop every job.
 * A merged key reads a generated barrel, so the import is planned here the same
 * way {@linkcode withBareCallSeam} plans it: a plan that cannot land refuses the
 * whole merge, leaving the call and the printed guidance. The literal is read
 * with the same masked walkers the starter edits use, never a regex: a spread,
 * a computed key, a duplicate, a non-literal argument, a key that already holds
 * a different value, or more than one call all answer `undefined`, and the
 * printed guidance is the fallback.
 *
 * @param source - The config source
 * @param bare - Bare package name of the provider
 * @param seam - The merged options and the barrel imports they read
 * @param symbol - The provider's factory export, when it is not in
 *   {@linkcode ZERO_CONFIG_WIRINGS}: `auth-plugin` is a configured provider, and
 *   `signedValues` merges into its call the same way a transport merges into a
 *   zero-config one.
 * @returns The rewritten source, or `undefined` when the call cannot be merged
 */
function withCallArgumentEntries(
  source: string,
  bare: string,
  seam: AddSeam,
  symbol?: string,
): string | undefined {
  const plan = barrelImportPlan(source, seam.imports, true);
  if (plan === undefined) return undefined;
  const factory = symbol ?? ZERO_CONFIG_WIRINGS.get(bare)?.symbol;
  if (factory === undefined) return undefined;
  const binding = providerBinding(source, bare, factory);
  const scope = appFactoryScope(source);
  if (binding === undefined || scope === undefined) return undefined;
  const body = scope.code.slice(scope.start, scope.end);
  const calls = [...body.matchAll(new RegExp(`(?<![\\w$.])${escapeRegExp(binding)}\\s*\\(`, 'g'))];
  if (calls.length !== 1) return undefined;
  // The call's opening parenthesis, in source offsets, and its closing one.
  const open = scope.start + calls[0]!.index + calls[0]![0].length - 1;
  let depth = 0;
  let close = -1;
  for (let at = open; at < scope.end; at++) {
    const c = scope.code[at];
    if (c === '(' || c === '{' || c === '[') depth++;
    else if ((c === ')' || c === '}' || c === ']') && --depth === 0) {
      close = at;
      break;
    }
  }
  if (close < 0) return undefined;
  const argument = source.slice(open + 1, close);
  const lead = argument.length - argument.trimStart().length;
  const at = open + 1 + lead;
  // Exactly one argument that is a plain object literal: `starterLiteralEntries`
  // refuses a spread, a computed or duplicate key, trailing text and anything
  // that is not one closed literal.
  if (argument.trim()[0] !== '{') return undefined;
  const existing = starterLiteralEntries(argument.trim());
  const wanted = starterLiteralEntries(seam.args);
  if (existing === undefined || wanted === undefined) return undefined;
  // The literal must BE the argument: `{} as Options` is the developer's.
  let literalDepth = 0;
  let literalEnd = -1;
  for (let pos = at; pos < scope.end; pos++) {
    const c = scope.code[pos];
    if (c === '{') literalDepth++;
    else if (c === '}' && --literalDepth === 0) {
      literalEnd = pos;
      break;
    }
  }
  if (literalEnd < 0 || source.slice(literalEnd + 1, close).trim() !== '') return undefined;
  const normalize = (text: string): string => text.replace(/\s+/g, '').replace(/,([}\])])/g, '$1');
  const additions: (readonly [string, string])[] = [];
  for (const [key, value] of wanted) {
    const found = existing.find(([name]) => name === key);
    if (found === undefined) {
      additions.push([key, value]);
      continue;
    }
    // A key the call already holds is the developer's: same value needs no
    // merge, a different one is a conflict this edit cannot resolve.
    if (normalize(found[1]) !== normalize(value)) return undefined;
  }
  if (additions.length === 0) return undefined;
  // The properties sit two spaces inside the line that holds the literal's brace.
  const lineStart = source.lastIndexOf('\n', at) + 1;
  const indent = /^ */.exec(source.slice(lineStart))![0].length + 2;
  const padding = ' '.repeat(indent);
  const rendered = additions.map(
    ([key, value]) => `${padding}${key}: ${reindentLiteral(value, 10, indent + 2)},`,
  );
  // The literal's own entries, split at top-level commas on masked code, so a
  // nested comma never moves a boundary and the original text is kept.
  const starts = [at + 1];
  let entryDepth = 0;
  for (let pos = at + 1; pos < literalEnd; pos++) {
    const c = scope.code[pos];
    if (c === '{' || c === '(' || c === '[') entryDepth++;
    else if (c === '}' || c === ')' || c === ']') entryDepth--;
    else if (c === ',' && entryDepth === 0) starts.push(pos + 1);
  }
  // A comma boundary ends its entry one before the next start (the comma);
  // the last entry ends at the closing brace itself, `literalEnd`.
  const ends = [...starts.slice(1).map((start) => start - 1), literalEnd];
  const visible = maskComments(source) ?? source;
  // A piece holding only a comment is kept as it is: a comma after it would be a
  // syntax error.
  const entries = starts
    .map((start, index) => ({
      text: source.slice(start, ends[index]).trim(),
      comma: visible.slice(start, ends[index]).trim() === '' ? '' : ',',
    }))
    .filter(({ text }) => text !== '');
  let merged: string;
  if (entries.length === 0 || !source.slice(at + 1, literalEnd).includes('\n')) {
    // A single-line (or empty) literal expands: its properties split onto lines
    // of their own, exactly as the starter-arm merge does.
    const lines = [
      ...entries.map(({ text, comma }) => `${padding}${text}${comma}`),
      ...rendered,
    ].join('\n');
    merged = `${source.slice(0, at)}{\n${lines}\n${' '.repeat(indent - 2)}}${source.slice(literalEnd + 1)}`;
  } else {
    // A multi-line literal keeps its body; a missing trailing comma is added
    // before any end-of-line comment, unless the body holds comments only.
    let literalBody = source.slice(at + 1, literalEnd).trimEnd();
    let last = literalEnd - 1;
    while (last >= at + 1 && visible[last]!.trim() === '') last--;
    if (last > at && visible[last] !== ',') {
      const relative = last + 1 - (at + 1);
      literalBody = `${literalBody.slice(0, relative)},${literalBody.slice(relative)}`;
    }
    merged = `${source.slice(0, at)}{${literalBody}\n${rendered.join('\n')}\n${' '.repeat(indent - 2)}}${source.slice(literalEnd + 1)}`;
  }
  // The merge inserted properties inside the call's literal. A top-level
  // import may follow createApp, so the planned position can lie after the
  // call: it then moves by the inserted length, as withBareCallSeam's does.
  let changed = 0;
  while (changed < source.length && source[changed] === merged[changed]) changed++;
  const inserted = plan.at > changed ? plan.at + merged.length - source.length : plan.at;
  return `${merged.slice(0, inserted)}${plan.text}${merged.slice(inserted)}`;
}

/**
 * Whether a configuration imports the node-redis helper, in either quote style;
 * comments are masked so a commented-out import does not count.
 *
 * @param source - The configuration source
 * @returns `true` when the helper is imported
 */
function importsNodeRedisHelper(source: string): boolean {
  const visible = maskComments(source) ?? source;
  return (
    visible.includes(`from '${NODE_REDIS_IMPORT.from}'`) ||
    visible.includes(`from "${NODE_REDIS_IMPORT.from}"`)
  );
}

/** Reads the project name and Redis dependency from the same manifests. */
async function redisProject(
  fs: IFileSystem,
  dir: string,
  manifestSources?: Map<string, string>,
): Promise<{ ioredis: boolean; name: string }> {
  let name: string | undefined;
  let ioredis = false;
  for (const [file, keys] of [
    ['package.json', ['dependencies', 'devDependencies']],
    ['deno.json', ['imports']],
  ] as const) {
    let parsed: unknown;
    try {
      const source = new TextDecoder().decode(await fs.readFile(joinPath(dir, file)));
      manifestSources?.set(file, source);
      parsed = JSON.parse(source);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== 'object') continue;
    const manifest = parsed as Record<string, unknown>;
    if (
      manifestSources !== undefined &&
      typeof manifest['name'] === 'string' &&
      manifest['name'].trim() !== ''
    ) {
      name ??= manifest['name'];
    }
    for (const key of keys) {
      const section = manifest[key];
      if (section !== null && typeof section === 'object' && Object.hasOwn(section, 'ioredis')) {
        ioredis = true;
        break;
      }
    }
    if (ioredis && (manifestSources === undefined || name !== undefined)) break;
  }
  return { ioredis, name: name ?? workspaceProjectSlugOf(dir) };
}

/**
 * Names the node-redis helper's import when the configuration does not have it.
 *
 * Every guidance line for the node-redis arm calls `nodeRedisClient(...)`; a
 * configuration this run did not wire has no import of it, and without this line
 * the printed call would not compile.
 *
 * @param source - The configuration, if readable
 * @param clients - The client packages the selected transport installs
 * @param log - Where guidance goes
 */
function printNodeRedisImportNote(
  source: string | undefined,
  clients: readonly string[],
  log: (line: string) => void,
): void {
  if (!clients.includes('redis')) return;
  if (source !== undefined && importsNodeRedisHelper(source)) return;
  log(`  Import ${NODE_REDIS_FACTORY} from '${NODE_REDIS_IMPORT.from}' for it.`);
}

/**
 * The ready-made sign-in line and the by-hand recipe, printed for every
 * `setu add auth` beside the full-stack starter's arm: the starter's own login
 * writes `userEmail`, so a password sign-in needs one of the two. The command
 * refuses beside an `auth` entry, which this run may just have written, so the
 * line says to take it out first. When `--signed-values` was given and no
 * registration sets it, the recipe's arm carries `signedValues: {}` too, so
 * every run names where to set it.
 *
 * @param log - Where guidance goes
 * @param runtime - The project's runtime; on Workers the command refuses, so it is not named
 * @param signedValues - Whether this run was given `--signed-values`, so the
 *   recipe's arm carries `signedValues: {}` as well
 */
function printAuthSignInRecipe(
  log: (line: string) => void,
  runtime: TargetRuntime | undefined,
  signedValues = false,
): void {
  if (runtime === 'cloudflare-workers') {
    log('  To write a password sign-in:');
  } else {
    log(
      '  For a ready-made password sign-in, run setu add auth --sign-in, after removing any auth',
    );
    log('  entry from setu.config.ts. To write one by hand:');
  }
  log(`  ${siteUrl('docs/auth-sign-in/#in-the-full-stack-template')}`);
  log(
    signedValues
      ? '  Its arm: auth: { signIn: { providers: [] }, local: { verify: (email, password, request) => <your credential check> }, signedValues: {} }'
      : '  Its arm: auth: { signIn: { providers: [] }, local: { verify: (email, password, request) => <your credential check> } }',
  );
  log(
    '  JWT_SECRET (written to the dotenv file) is read only when the arm also configures jwt; that recipe does not.',
  );
}

/**
 * The one line a `signedValues` merge prints when the configuration's
 * registration cannot be confirmed under the direct-only rule: the parser-held
 * registration the command does not count says to check it by hand.
 */
const SIGNED_VALUES_UNCONFIRMED_LINE =
  '  Could not confirm signedValues in setu.config.ts; check the AuthPlugin registration.';

/**
 * Prints the one line a refused `signedValues` merge gets: the unconfirmed
 * registration, or the call to set, beside the starter's arm only when the fact
 * read that arm.
 *
 * @param config - The configuration as it stands after this run's edits
 * @param signedValues - The config AST's state for the auth registration
 * @param source - Which registration the fact read: the starter's arm, a direct
 *   `AuthPlugin` call, or `unconfirmed` when the registration is not written
 *   directly. A direct call gets the direct-call wording even beside a starter,
 *   because naming the starter's arm there would register the plugin a second
 *   time.
 * @param log - Where guidance goes
 */
function printSignedValuesRefusal(
  config: string | undefined,
  signedValues: AuthSignedValuesState,
  source: FactSource,
  log: (line: string) => void,
): void {
  if (config === undefined || signedValues === 'set') return;
  if (source === 'unconfirmed' || signedValues === 'unknown') {
    log(SIGNED_VALUES_UNCONFIRMED_LINE);
    return;
  }
  const arm = source === 'call' ? undefined : composingStarter(config)?.arms.get('auth-plugin');
  // An existing registration keeps its other keys (`signIn`, `local`, `apiKey`,
  // …): the key to add is named, never a whole replacement value that would drop
  // them. Only a starter with no registration at all is shown a whole arm.
  if (arm !== undefined) {
    log(
      source === 'arm'
        ? `  signedValues: {} was not merged into the AuthPlugin call: its starter owns the ${arm} arm. ` +
            `Inside its existing ${arm} arm, add: signedValues: {}`
        : `  signedValues: {} was not merged into the AuthPlugin call: its starter owns the ${arm} arm. ` +
            `The call to set: ${arm}: { jwt: {}, rbac: { roles: {} }, signedValues: {} }.`,
    );
    return;
  }
  log(
    source === 'call'
      ? "  signedValues: {} was not merged into the AuthPlugin call: the CLI could not rewrite this call. Add signedValues: {} to the existing AuthPlugin call's options in setu.config.ts."
      : '  signedValues: {} was not merged into the AuthPlugin call: the CLI could not rewrite this call. ' +
          'The call to set: AuthPlugin({ jwt: {}, rbac: { roles: {} }, signedValues: {} }).',
  );
}

/**
 * The account-flows recipe: the command never generates an
 * `accounts` option, because the directory is the application's own user table.
 * Printed for every `setu add auth`, with or without `--signed-values`.
 *
 * @param log - Where guidance goes
 */
function printAccountFlowsRecipe(log: (line: string) => void): void {
  log(
    `  Password reset and email verification need an AccountDirectory over your own user table: ${siteUrl(
      'docs/auth-sign-in/#password-reset-and-email-verification',
    )}`,
  );
}

/**
 * Names the guide for signing in inside generated tests, which answer 401 once
 * their route carries `requireAuth()`. A full-stack project is skipped: its
 * generated `/api` tests already sign in.
 *
 * @param deps - The file system to look for generated tests in, and where guidance goes
 * @param dir - The project directory
 * @param installed - The framework packages the project has after this run
 * @param source - The configuration source, when the project has one
 */
async function printGeneratedTestSignIn(
  deps: Pick<AddCommandDependencies, 'fs' | 'log'>,
  dir: string,
  installed: ReadonlySet<string>,
  source: string | undefined,
): Promise<void> {
  if (
    installed.has('full-stack-starter') ||
    (source !== undefined && composingStarter(source)?.pkg === 'full-stack-starter')
  )
    return;
  const support = await readExistingText(deps.fs, joinPath(dir, APP_SUPPORT_PATH)).catch(
    () => undefined,
  );
  if (
    support === undefined &&
    (await scanModules(deps.fs, dir, generatorMode(installed))).names.length === 0
  )
    return;
  deps.log(
    `  A route you guard with requireAuth() answers 401 in its generated tests until they sign in: ${siteUrl('docs/tutorial/#sign-in-inside-the-tests')}`,
  );
}

/**
 * The custom-broker guidance `setu add messaging --broker custom` prints.
 *
 * The broker instance belongs to the application, so the command installs the
 * package and names the configuration instead of inserting one. Which line
 * says so depends on what the configuration holds: a starter-composed config
 * sets the starter's messaging option, a config that already calls
 * MessagingPlugin replaces that call's options — a second MessagingPlugin is
 * refused at startup — and any other config registers one.
 *
 * @param source - The configuration source, when the project has one
 * @param log - Where guidance goes
 */
function printMessagingCustomNote(source: string | undefined, log: (line: string) => void): void {
  const starter = source === undefined ? undefined : composingStarter(source);
  if (starter !== undefined && starter.arms.has('messaging-plugin')) {
    log(
      "  Set the starter's messaging option in setu.config.ts: messaging: { broker: 'custom', instance: <your ICustomMessageBroker> }",
    );
  } else if (
    source !== undefined &&
    factoryCallsProvider(source, 'messaging-plugin', 'MessagingPlugin')
  ) {
    log(
      "  Replace the options of the existing MessagingPlugin(...) call in setu.config.ts with { broker: 'custom', instance: <your ICustomMessageBroker> }; a second MessagingPlugin is refused at startup.",
    );
  } else {
    log(
      "  A custom broker is your own ICustomMessageBroker instance; register MessagingPlugin({ broker: 'custom', instance: <your broker> }) in setu.config.ts.",
    );
  }
  log(`  See ${siteUrl('docs/messaging-brokers/#writing-a-custom-broker')}`);
}

/**
 * The Workers messaging note: what serves messaging on Cloudflare, said only
 * when the config's CloudflarePlugin call does not already carry the arm.
 *
 * @param cloudflareMessaging - Whether the call already carries `messaging`
 * @param log - Where guidance goes
 */
function printWorkersMessagingNote(
  cloudflareMessaging: boolean,
  log: (line: string) => void,
): void {
  log(
    cloudflareMessaging
      ? "  CloudflarePlugin's messaging arm already serves messaging here; nothing to register."
      : "  On Workers, messaging runs on Cloudflare Queues: register CloudflarePlugin({ env, messaging: { binding: 'MESSAGES' } }) and export createMessagingHandler(app) as the queue handler (cloudflare-plugin README, Messaging).",
  );
}

/**
 * The Workers idempotency note: the store must outlive one isolate, so the
 * registration names a Durable Object store instead of an in-memory one.
 *
 * @param log - Where guidance goes
 */
function printWorkersIdempotencyNote(log: (line: string) => void): void {
  log(
    "  On Workers the store must outlive one isolate: export an IdempotencyObject Durable Object and register IdempotencyPlugin({ store: { type: 'custom', store: new DurableObjectIdempotencyStore(env.IDEMPOTENCY, { namespace: '<app>' }) } }) (cloudflare-plugin README, The Durable Object idempotency store).",
  );
}

/**
 * Explains the registration site without rewriting starter-owned composition.
 *
 * @param armArgs - The options a backend or memory arm would give the call, for
 *   the §3.20 preserved-call comparison when no transport args do; `''` is the
 *   memory arm's bare call
 * @param transactionalCall - The whole transactional call a refused write beside
 *   agent-runs would have made; printed instead of the bare registration, which
 *   a run definition with `transactionalTools` cannot use
 * @param signedValues - Whether this run left the dotenv file holding both of
 *   AuthPlugin's signing secrets usable and different, so the printed call
 *   carries `signedValues: {}` too
 * @param rememberSeconds - The remember-me lifetime `--remember` chose, so a
 *   printed session call carries it exactly as a written one does
 * @param sessionOptions - The session options fact read from the configuration
 *   as it was read, so an existing session arm is told the key to add inside it
 *   rather than a whole-arm value that would drop its other keys
 * @param optionSource - Where the config AST found this auth or session
 *   plugin's registration: a direct call (`call`), or a call it cannot read
 *   (`unconfirmed` with an `AuthPlugin`/`SessionPlugin` call written), is the
 *   registration already, so the starter's arm is never named beside it. An
 *   `unconfirmed` reading with no call is the starter's arm and keeps the arm
 *   guidance, without `signedValues` or `rememberMaxAge` in it: the arm could
 *   not be read, so its could-not-confirm line already covers them
 * @param optionCallWritten - Whether the parser found an `AuthPlugin` or
 *   `SessionPlugin` factory call (renamed imports included), or could not
 *   decide, so a call may exist
 * @param runtime - The project's target runtime, for the calls that differ by it
 */
function printWiringNote(
  source: string | undefined,
  bare: string,
  log: (line: string) => void,
  seam?: AddSeam,
  transportArgs?: string,
  armArgs?: string,
  transactionalCall?: string,
  signedValues = false,
  rememberSeconds?: number,
  sessionOptions?: SessionOptionsFact,
  optionSource?: FactSource,
  optionCallWritten = false,
  runtime?: TargetRuntime,
): void {
  if (bare === 'mcp-plugin') {
    log(
      '  The app boots with it only once at least one route is marked with mcpTool() or @McpTool().',
    );
    // McpPlugin refuses a marked route without declared security intent at startup.
    log(
      '  Each marked route also needs a security guard (publicRoute() or requireAuth() from @setu-ts/auth-plugin, or @Public()) or schema.security.',
    );
  }
  if (source !== undefined && keepsDefaultTopic(bare, source)) {
    log(
      "  setu.config.ts keeps its RealtimeBackplanePlugin call, which uses the plugin's default topic. Give it a topic of its own only when every running instance changes at once.",
    );
    return;
  }
  const starter = source === undefined ? undefined : composingStarter(source);
  if (starter !== undefined) {
    const arm = starter.arms.get(bare);
    if (arm !== undefined) {
      const fullStack = starter.symbol === 'createFullStackAppFromConfig';
      // A direct call beside the starter is the registration: naming the arm
      // too would register the plugin a second time and fail at boot.
      if (
        (bare === 'auth-plugin' || bare === 'session-plugin') &&
        (optionSource === 'call' || (optionSource === 'unconfirmed' && optionCallWritten))
      ) {
        const symbol = bare === 'auth-plugin' ? 'AuthPlugin' : 'SessionPlugin';
        log(
          optionSource === 'call'
            ? `  setu.config.ts registers ${symbol} directly beside ${starter.symbol}; it was left as it is.`
            : `  Could not confirm the ${symbol} registration in setu.config.ts; it was left as it is, and ${starter.symbol}'s ${arm} arm is not named beside it.`,
        );
        return;
      }
      // An arm the CLI could not read already got its could-not-confirm line for
      // `--signed-values` / `--remember`: the arm guidance below never repeats it
      // or prints a replacement value carrying those keys.
      if ((bare === 'auth-plugin' || bare === 'session-plugin') && optionSource === 'unconfirmed') {
        signedValues = false;
        rememberSeconds = undefined;
      }
      if (bare === 'messaging-plugin' || bare === 'queue-plugin') {
        const key = bare === 'messaging-plugin' ? 'messaging' : 'queue';
        const flag = key === 'messaging' ? 'broker' : 'queue';
        // The factory's own option, read with the same analysis withStarterOption edits
        // through; undefined for a hand-written starter config the CLI does not classify.
        const existing = source === undefined ? undefined : starterOptionValue(source, key);
        if (transportArgs === undefined) {
          log(
            existing === undefined
              ? `  ${starter.symbol} already registers ${key} in memory by default; select a backend with setu add ${key} --${flag} <name> (standalone), or configure its ${key} property.`
              : `  setu.config.ts already sets its own ${key} option; it was left as it is.`,
          );
        } else if (existing !== undefined && sameOptions(existing, transportArgs)) {
          log(`  setu.config.ts already sets these ${key} options.`);
        } else if (existing !== undefined) {
          log(`  The existing ${key} option was preserved; to use this transport, set:`);
          log(`  ${key}: ${transportArgs},`);
        } else {
          log(`  In setu.config.ts: ${key}: ${transportArgs},`);
        }
        return;
      }
      // The other transport arms (cache, scheduler, backplane) write the
      // starter's own option; when the edit could not land, the option is
      // printed exactly as it would be set. A dotted arm is read inside its
      // parent, so an arm this run wrote is found on a re-run.
      if (transportArgs !== undefined) {
        const existing = source === undefined ? undefined : starterArmValue(source, arm);
        if (existing === undefined) {
          const [parent, child] = arm.split('.');
          // A dotted arm is not a top-level option: a `realtime.backplane:` line
          // would name a parent the config may not hold as an object. Point at
          // the child inside the parent, the way the gated-arm branch does, and
          // give the whole nested literal when the parent is not set.
          if (child !== undefined && parent !== undefined) {
            log(
              source !== undefined && starterArmSet(source, parent) === true
                ? `  Inside its existing ${parent} arm, add: ${child}: ${transportArgs}`
                : `  In setu.config.ts: ${parent}: { ${child}: ${transportArgs} },`,
            );
          } else {
            log(`  In setu.config.ts: ${arm}: ${transportArgs},`);
          }
        } else if (
          carriesStarterOptions(existing, transportArgs.trim()) ||
          sameOptions(existing, transportArgs)
        ) {
          log(`  setu.config.ts already sets these ${arm} options.`);
        } else {
          const [parent, child] = arm.split('.');
          if (child !== undefined && parent !== undefined) {
            log(`  Inside its existing ${parent} arm, replace ${child}:`);
            log(`  ${child}: ${transportArgs},`);
          } else {
            log(`  The existing ${arm} option was preserved; to use this transport, set:`);
            log(`  ${arm}: ${transportArgs},`);
          }
        }
        return;
      }
      if (
        !GATED_STARTER_ARMS.has(bare) &&
        source !== undefined &&
        starterOptionValue(source, arm) === 'false'
      ) {
        log(
          `  setu.config.ts switches this plugin off with ${arm}: false; remove that option to register it.`,
        );
        return;
      }
      if (
        (fullStack || bare === 'session-plugin') &&
        source !== undefined &&
        // An auth or session arm written as `undefined`, `null` or `false`
        // registers nothing, so it is not "already set" for these two plugins.
        starterArmSet(source, arm, bare !== 'session-plugin' && bare !== 'auth-plugin') === true &&
        (seam === undefined || starterReferencesSeam(source, arm, seam))
      ) {
        log(`  setu.config.ts already sets its ${arm} arm; it was left as it is.`);
        // The lifetime `--remember` chose still has to reach the arm: the arm is
        // the developer's, so the key to add inside it is named, never written
        // into it and never printed as a whole-arm value that would drop the
        // arm's other keys. Every starter's session arm is treated the same.
        if (
          bare === 'session-plugin' &&
          rememberSeconds !== undefined &&
          sessionOptions !== undefined
        )
          printSessionRememberGuidance(sessionOptions, rememberSeconds, true, log);
        return;
      }
      log(
        fullStack && seam === undefined
          ? GATED_STARTER_ARMS.has(bare)
            ? `  ${starter.symbol} registers this plugin only once its ${arm} arm is set in setu.config.ts.`
            : `  ${starter.symbol} already registers this plugin with its defaults; set its ${arm} arm in setu.config.ts only to configure it.`
          : `  ${starter.symbol} owns this plugin; configure its ${arm} arm in setu.config.ts.`,
      );
      // The barrel exists by now; without this line nothing would ever pass it to
      // the arm, so every handler generated into it would register nowhere.
      if (seam !== undefined) {
        log(`  Pass the generated artifacts through it: ${arm}: ${seam.args}`);
        for (const item of seam.imports) {
          log(`  Import ${item.symbols.join(', ')} from '${item.from}' for it.`);
        }
      }
      // A gated arm passes its value straight to the plugin's factory, so the
      // registration printed elsewhere gives the arm's shape. Full-stack's auth arm
      // gets the password sign-in recipe below instead.
      const line =
        seam === undefined &&
        (GATED_STARTER_ARMS.has(bare) ||
          (bare === 'session-plugin' && rememberSeconds !== undefined)) &&
        !(bare === 'auth-plugin' && fullStack)
          ? registrationLine(bare, signedValues, rememberSeconds, runtime)
          : undefined;
      if (line !== undefined) {
        // `static` is a full-stack arm only, where React Router already serves GET /*.
        const value =
          bare === 'static-plugin'
            ? "{ root: '<public-directory>', urlPrefix: '/files' }"
            : line.slice(line.indexOf('(') + 1, -1).trim() || '{}';
        const [parent, child] = arm.split('.');
        // A second realtime arm goes inside the existing `realtime` object: a
        // second `realtime:` property would be a duplicate key.
        log(
          child === undefined
            ? `  Its arm: ${arm}: ${value}`
            : source !== undefined && starterArmSet(source, parent!) === true
              ? `  Inside its existing ${parent} arm, add: ${child}: ${value}`
              : `  Its arm: ${parent}: { ${child}: ${value} }`,
        );
      }
      if (bare === 'static-plugin') {
        log(
          '  The urlPrefix is required here: React Router already serves GET /*, and a root prefix would claim it too (static-plugin README: "A root urlPrefix claims the bare wildcard").',
        );
      }
      log(`  See ${siteUrl(`packages/${starter.pkg}/`)}`);
      // X89-3: the full-stack template's own login writes `userEmail`, so a
      // password-only sign-in needs the recipe, not the starter README. The arm
      // carries `signedValues: {}` when this run was given `--signed-values`.
      if (bare === 'auth-plugin' && starter.pkg === 'full-stack-starter')
        printAuthSignInRecipe(log, runtime, signedValues);
      log(
        '  Once that arm is configured, registering a second instance with app.register fails' +
          ' with a duplicate plugin name.',
      );
      return;
    }
  }
  const registration = registrationLine(bare, signedValues, rememberSeconds, runtime);
  const factory = registration?.slice(0, registration.indexOf('('));
  // Guidance is suppressed only by a real call in code. Inserting refuses on any
  // possible use (fail closed); guidance must not ALSO go quiet then, or a mention
  // in a string would leave the plugin unregistered with nothing said (audit 4).
  // Only a call inside the createApp body counts: a same-named method or
  // signature elsewhere registers nothing (audit round 6, G-R6). A plugin built at
  // module scope therefore still gets the line — guidance fails open.
  if (
    source !== undefined &&
    factory !== undefined &&
    factoryCallsProvider(source, bare, factory)
  ) {
    if (bare === 'openapi-plugin' && runtime === 'cloudflare-workers') {
      const configured = providerCallArguments(source, bare, factory).some((args) => {
        const swagger = starterLiteralEntries(args)?.find(([key]) => key === 'swagger')?.[1];
        return (
          swagger === 'false' ||
          (swagger !== undefined &&
            starterLiteralEntries(swagger)?.some(
              ([key, value]) => key === 'assets' && !/^['"`]self['"`]$/.test(value),
            ) === true)
        );
      });
      if (!configured)
        log(`  On Workers, the existing ${factory} call needs swagger.assets set to 'cdn'.`);
      return;
    }
    // The options this command would give the call. Beside agent-runs the run
    // wants the transactional write: the comparison and the printed call use the
    // transactional call's arguments, never the bare call a definition with
    // `transactionalTools` cannot use, whatever the store arm says. Otherwise the transport arm's — the
    // whole seam when one exists, so the printed call keeps the artifacts the
    // call already holds — or the backend/memory arm's target; a `memory`
    // transport arm compares against the bare call.
    const report =
      transactionalCall !== undefined
        ? callArgumentText(transactionalCall)
        : transportArgs === undefined
          ? armArgs
          : (seam?.args ?? transportArgs);
    if (report !== undefined)
      log(
        providerCallArguments(source, bare, factory).some((existing) =>
          report.trim() === ''
            ? existing.trim() === ''
            : // Key by key, so an extra property of the existing call does not
              // make the same options read as a different backend.
              carriesStarterOptions(existing.trim(), report.trim()) ||
              sameOptions(existing, report),
        )
          ? `  setu.config.ts already passes these options to ${factory}.`
          : `  Set ${factory}(${report}) in setu.config.ts; the existing call was preserved.`,
      );
    for (const line of seamGapLines(source, bare, seam)) log(line);
    return;
  }
  // No raw-text check here: a string or comment containing the registration's
  // text silenced the guidance for a plugin nothing registers (audit round 5).
  // Only a real call in classified code, checked above, suppresses it.
  if (registration !== undefined) {
    // Beside agent-runs a definition with `transactionalTools` cannot use the bare
    // registration: the whole call the transactional write would have made is printed instead,
    // store import and all (the import line registrationImports names).
    const call =
      transactionalCall !== undefined
        ? transactionalCall
        : // The whole seam when one exists: a transport alone would drop the
          // artifacts the call already carries (§3.3, V13-15).
          seam?.args !== undefined || transportArgs !== undefined
          ? `${factory}(${seam?.args ?? transportArgs})`
          : registration;
    log(
      starter === undefined
        ? // The memory vector store's length belongs to the application's embedding
          // model, so its call is written only when `--dimensions` names it.
          bare === 'vector-store-plugin'
          ? `  Register it yourself; this is the one step left: ${call}`
          : `  Register ${call} in setu.config.ts.`
        : `  Register it after the factory returns: app.register(${call});`,
    );
    for (const line of registrationImports(call, bare)) log(line);
    if (
      bare === 'vector-store-plugin' &&
      transactionalCall === undefined &&
      runtime !== 'cloudflare-workers'
    )
      log(
        "  Or run it with --dimensions <n>, your embedding model's vector length, to have the memory store registered.",
      );
    for (const item of seam?.imports ?? []) {
      log(`  Import ${item.symbols.join(', ')} from '${item.from}' for it.`);
    }
  }
}

/**
 * The import lines a printed registration needs: its plugin call and every
 * `new X(...)` class from the plugin's package, the vector-store factory
 * from the module `setu add vector-store` wrote, and the transactional store
 * factory the idempotency call reads. Named, because a symbol such as
 * `MemoryVectorStore` or `QdrantVectorStore` is not named after its package.
 *
 * @param call - The printed call expression
 * @param bare - The plugin package, without the scope
 * @returns The import guidance lines
 */
function registrationImports(call: string, bare: string): readonly string[] {
  const head = /^([A-Z][\w$]*)\(/.exec(call)?.[1];
  const classes = [...call.matchAll(/\bnew ([A-Z][\w$]*)\(/g)].map((match) => match[1]!);
  const symbols = [...new Set([...(head === undefined ? [] : [head]), ...classes])].sort();
  return [
    ...(symbols.length === 0
      ? []
      : [`  Import { ${symbols.join(', ')} } from '@setu-ts/${bare}' for it.`]),
    ...(call.includes(`${VECTOR_STORE_FACTORY}(`)
      ? [`  Import { ${VECTOR_STORE_FACTORY} } from './${VECTOR_STORE_MODULE_PATH}' for it.`]
      : []),
    ...(call === AGENT_RUNS_CALL
      ? [`  Import { ${AGENT_RUNS_FACTORY} } from './${AGENT_RUNS_MODULE_PATH}' for it.`]
      : []),
    // The transactional idempotency call reads a store factory the developer
    // imports by hand: name it beside the plugin's own import.
    ...(call.includes('createDatabaseIdempotencyStore(')
      ? [
          "  Import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin' for it.",
          TRANSACTIONAL_STORE_ENTITY_NOTE,
        ]
      : []),
  ];
}

/**
 * Guidance for a provider the factory already calls WITHOUT the seam it consumes.
 *
 * A config that registers a bare `EventsPlugin()` — the shape `setu add` emitted
 * before it learned the seam, and the shape a hand-written config may carry —
 * leaves every handler generated into `src/events/index.ts` registered nowhere.
 * Neither the insert nor the "Register …" guidance fires for it, since the call
 * exists, so this is the one place that says what the call is missing.
 *
 * @param source - The config source, if readable
 * @param bare - Bare package name being added
 * @param seam - The seam the provider consumes, if any
 * @returns The lines to print; empty when there is nothing to say
 */
function seamGapLines(
  source: string | undefined,
  bare: string,
  seam: AddSeam | undefined,
): readonly string[] {
  if (seam === undefined || source === undefined) return [];
  // A starter that owns the plugin has its own arm guidance; one that does not
  // (a REST starter has no `events` arm) leaves the call ours to check.
  if (composingStarter(source)?.arms.has(bare) === true) return [];
  const provider = ZERO_CONFIG_WIRINGS.get(bare);
  if (provider === undefined) return [];
  const binding = providerBinding(source, bare, provider.symbol);
  const scope = appFactoryScope(source);
  if (binding === undefined || scope === undefined) return [];
  const calls = callArguments(scope.code.slice(scope.start, scope.end), binding);
  if (calls.length === 0) return [];
  // The CALL's own arguments decide, not a reference anywhere in the factory: a
  // body that reads the barrel elsewhere and calls the provider bare still
  // registers nothing. Fails open — options built elsewhere and passed by name
  // draw the line, which says too much rather than nothing.
  const symbols = seam.imports.flatMap((item) => item.symbols);
  const wired = calls.some((args) => symbols.every((symbol) => referencesIdentifier(args, symbol)));
  if (wired) return [];
  return [
    `  The existing ${binding}(…) call does not pass the generated artifacts; give it ${seam.args}.`,
    ...seam.imports
      .filter((item) => !source.includes(`'${item.from}'`) && !source.includes(`"${item.from}"`))
      .map((item) => `  Import ${item.symbols.join(', ')} from '${item.from}' for it.`),
  ];
}

/**
 * Resolves what the user typed to a bare package name.
 *
 * @param input - The `<plugin>` argument
 * @returns The bare package name, or `undefined` when it names nothing
 */
export function resolveAddablePackage(input: string): string | undefined {
  const bare = input.startsWith('@setu-ts/') ? input.slice('@setu-ts/'.length) : input;
  if ([...ADDABLE.values()].some((entry) => entry.pkg === bare)) return bare;
  return ADDABLE.get(bare)?.pkg;
}

/** Every short name this command accepts, sorted, for a refusal to list. */
export function addableNames(): readonly string[] {
  return [...ADDABLE.keys()].sort();
}

/**
 * Reports a `package.json` that already pins the package, at this range, in the
 * npm section this command would NOT write. A scaffold may list a package under
 * `dependencies` that `setu add` places under `devDependencies` (or the reverse);
 * adding it to the second section would pin it twice. Malformed JSON answers
 * `false` so the caller's own parse reports it.
 *
 * @param source - The manifest's current contents
 * @param file - The manifest's file name
 * @param section - The section this command would write
 * @param specifier - The package specifier
 * @param range - The range this command would record
 * @returns Whether the other npm section already holds the identical pin
 */
export function pinnedInOtherNpmSection(
  source: string,
  file: string,
  section: string,
  specifier: string,
  range: string,
): boolean {
  if (file !== 'package.json') return false;
  const other = section === 'devDependencies' ? 'dependencies' : 'devDependencies';
  try {
    const parsed = JSON.parse(source) as Record<string, unknown>;
    const map = parsed[other];
    return (
      map !== null &&
      typeof map === 'object' &&
      (map as Record<string, unknown>)[specifier] === range
    );
  } catch {
    return false;
  }
}

/**
 * Inserts a dependency into a manifest's map, preserving key order.
 *
 * Rewritten from the parsed object rather than by text surgery: the manifests
 * this touches are the CLI's own output, and a regex insert would have to
 * reproduce their formatting exactly. Re-serializing at two-space indent
 * matches what every other emitter here writes, so the file stays byte-stable
 * under the project's own `deno fmt`.
 *
 * @param source - The manifest's current contents
 * @param section - The top-level key holding the dependency map
 * @param specifier - The import specifier to add
 * @param range - The value to record
 * @returns The rewritten manifest, or `undefined` when the entry is already
 * present with the same value
 */
export function withDependency(
  source: string,
  section: string,
  specifier: string,
  range: string,
): string | undefined {
  const parsed = readDependencyManifest(source, section);
  const existing = parsed[section];
  const map =
    existing !== null && typeof existing === 'object'
      ? { ...(existing as Record<string, string>) }
      : {};

  if (map[specifier] === range) return undefined;

  const entries = Object.entries(map);
  const keys = Object.keys(map);
  if (specifier in map) {
    map[specifier] = range;
    return `${JSON.stringify({ ...parsed, [section]: map }, null, 2)}\n`;
  }
  // Preserve the emitter's insertion order; a hand-sorted map stays sorted.
  const sorted = keys.every((key, index) => index === 0 || keys[index - 1]! < key);
  const scope = specifier.startsWith('@') ? specifier.slice(0, specifier.indexOf('/') + 1) : '';
  const afterScope = scope === '' ? -1 : keys.findLastIndex((key) => key.startsWith(scope));
  const sortedIndex = keys.findIndex((key) => key > specifier);
  const insertion = sorted
    ? sortedIndex < 0
      ? entries.length
      : sortedIndex
    : afterScope < 0
      ? entries.length
      : afterScope + 1;
  entries.splice(insertion, 0, [specifier, range]);
  return `${JSON.stringify({ ...parsed, [section]: Object.fromEntries(entries) }, null, 2)}\n`;
}

/** The OpenTelemetry instrumentation for each Redis client, and its option. */
const REDIS_INSTRUMENTATION: Readonly<
  Record<RedisClient, { readonly pkg: string; readonly option: string }>
> = {
  ioredis: { pkg: '@opentelemetry/instrumentation-ioredis', option: 'ioredis' },
  'node-redis': { pkg: '@opentelemetry/instrumentation-redis', option: 'redis' },
};

/** The OpenTelemetry instrumentation for each SQL/database arm. */
const DRIVER_INSTRUMENTATION: Readonly<
  Record<TelemetryDriverArm, { readonly pkg: string; readonly option: string }>
> = {
  pg: { pkg: '@opentelemetry/instrumentation-pg', option: 'pg' },
  mysql2: { pkg: '@opentelemetry/instrumentation-mysql2', option: 'mysql2' },
  mongodb: { pkg: '@opentelemetry/instrumentation-mongodb', option: 'mongodb' },
};

/**
 * The dependency that names a Prisma-on-MySQL project: Prisma v7 runs MySQL
 * through the mariadb adapter, which OpenTelemetry publishes no
 * instrumentation for, so the CLI installs nothing for it and says
 * so.
 */
const PRISMA_MARIADB_ADAPTER = '@prisma/adapter-mariadb';

/**
 * Reads the project's database drivers: each of `pg`, `mysql2` and `mongodb`
 * its `package.json` dependencies (or Deno import map) declare, plus `pg` for a
 * Drizzle project on PostgreSQL, whose driver is app-owned and may be in no
 * manifest: there the dialect a kept `drizzle.config.ts` names decides. The same
 * bounded read {@linkcode declaresIoredis} makes, plus the config's own dialect read.
 *
 * @param fs - The file system
 * @param dir - The project directory
 * @returns The drivers, empty when none is declared
 */
async function declaredDatabaseDrivers(
  fs: IFileSystem,
  dir: string,
): Promise<readonly TelemetryDriverArm[]> {
  const declared = new Set<string>();
  for (const [file, keys] of [
    ['package.json', ['dependencies', 'devDependencies']],
    ['deno.json', ['imports']],
  ] as const) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(await fs.readFile(joinPath(dir, file))));
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== 'object') continue;
    for (const key of keys) {
      const section = (parsed as Record<string, unknown>)[key];
      if (section !== null && typeof section === 'object') {
        for (const name of Object.keys(section as Record<string, unknown>)) declared.add(name);
      }
    }
  }
  // A config naming another dialect (sqlite) adds no driver.
  if ((await existingDrizzleDialect(fs, dir)) === 'postgresql') declared.add('pg');
  return telemetryArmsOfDependencies(declared);
}

/**
 * Whether the project's manifests name the Prisma mariadb adapter: the
 * uninstrumented arm the telemetry guidance names.
 *
 * @param fs - The file system
 * @param dir - The project directory
 * @returns Whether the adapter is declared
 */
async function declaresPrismaMariadb(fs: IFileSystem, dir: string): Promise<boolean> {
  for (const [file, keys] of [
    ['package.json', ['dependencies', 'devDependencies']],
    ['deno.json', ['imports']],
  ] as const) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(await fs.readFile(joinPath(dir, file))));
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== 'object') continue;
    for (const key of keys) {
      const section = (parsed as Record<string, unknown>)[key];
      if (
        section !== null &&
        typeof section === 'object' &&
        Object.hasOwn(section as Record<string, unknown>, PRISMA_MARIADB_ADAPTER)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * What `setu add telemetry` installs beyond the plugin's own peers (M131a
 * X88-10): the OTLP exporter on every socket runtime, and on Node the loader
 * hook the generated `instrumentation.mjs` registers, the instrumentation for
 * the Redis client the project already uses, and the instrumentation for the
 * project's database driver (pg, mysql2 or mongodb; a Prisma-on-MySQL
 * project names none, because the mariadb adapter has no instrumentation).
 * Deno and Bun get no hook or instrumentation: OpenTelemetry's
 * auto-instrumentation does not run there.
 *
 * @param bare - Bare package name being added
 * @param runtime - The detected target runtime
 * @param client - The project's Redis client, when it has one
 * @param drivers - The database drivers the project declares
 * @returns Each package and the range to record for it
 */
function telemetryPackagesFor(
  bare: string,
  runtime: TargetRuntime,
  client: RedisClient | undefined,
  drivers: readonly TelemetryDriverArm[],
): readonly { readonly name: string; readonly range: string }[] {
  if (bare !== 'telemetry-plugin' || runtime === 'cloudflare-workers') return [];
  const names = [
    '@opentelemetry/exporter-trace-otlp-http',
    ...(runtime === 'node'
      ? [
          '@opentelemetry/instrumentation',
          ...(client === undefined ? [] : [REDIS_INSTRUMENTATION[client].pkg]),
          ...drivers.map((driver) => DRIVER_INSTRUMENTATION[driver].pkg),
        ]
      : []),
  ];
  return names.map((name) => ({ name, range: CLIENT_RANGES[name]! }));
}

/**
 * The optional peer packages a package needs installed on a given runtime.
 *
 * @param bare - Bare package name being added
 * @param runtime - The detected target runtime
 * @returns Each peer and the range to record for it; empty when the package
 * declares none or the runtime is not listed
 */
function peerPackagesFor(
  bare: string,
  runtime: TargetRuntime,
): readonly { readonly name: string; readonly range: string }[] {
  const peers = [...ADDABLE.values()].find((entry) => entry.pkg === bare)?.peers;
  if (peers === undefined || !peers.runtimes.includes(runtime)) return [];
  return peers.packages.map((name) => {
    const range = CLIENT_RANGES[name];
    if (range === undefined) {
      throw new Error(`No client range for peer ${name}; add it to CLIENT_RANGES.`);
    }
    return { name, range };
  });
}

/** Adds the opt-in client scripts; existing script bodies remain the developer's choice. */
function withClientScripts(
  source: string,
  file: string,
  runtime: TargetRuntime,
  log: (line: string) => void,
): string | undefined {
  const parsed = JSON.parse(source) as Record<string, unknown>;
  const key = file === 'package.json' ? 'scripts' : 'tasks';
  const existing = parsed[key];
  if (
    existing !== undefined &&
    (existing === null || typeof existing !== 'object' || Array.isArray(existing))
  ) {
    log(`left ${file} ${key} unchanged: not an object.`);
    return undefined;
  }
  const scripts = { ...(existing as Record<string, unknown> | undefined) };
  const dev = parsed['devDependencies'];
  const localCli =
    file === 'package.json' &&
    typeof dev === 'object' &&
    dev !== null &&
    Object.hasOwn(dev, '@setu-ts/cli');
  const runner = localCli ? 'setu' : cliInvocation(runtime);
  let changed = false;
  for (const [name, body] of [
    ['client', `${runner} client`],
    ['client:check', `${runner} client --check`],
  ] as const) {
    if (Object.hasOwn(scripts, name)) log(`left ${file} ${name} unchanged: already present.`);
    else {
      scripts[name] = body;
      changed = true;
    }
  }
  return changed ? `${JSON.stringify({ ...parsed, [key]: scripts }, null, 2)}\n` : undefined;
}

/**
 * Finds the local name for one named provider import in the generated config shape.
 *
 * The config owns its import style, so this deliberately accepts only the
 * one-line named import form the CLI writes. It still understands aliases: a
 * hand-added `EventsPlugin as AppEvents` has to be invoked as `AppEvents`, not
 * reintroduced under a second local binding.
 */
function providerBinding(source: string, bare: string, symbol: string): string | undefined {
  const importStart = 'import {';
  const importEnd = `} from '@setu-ts/${bare}';`;
  const code = maskSourceCode(source);
  if (code === undefined) return undefined;
  let offset = 0;
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    const codeLine = code.slice(offset, offset + line.length).trim();
    offset += line.length + 1;
    if (!codeLine.startsWith('import {')) continue;
    if (!trimmed.startsWith(importStart) || !trimmed.endsWith(importEnd)) continue;
    const specifiers = trimmed.slice(importStart.length, -importEnd.length).split(',');
    for (const specifier of specifiers) {
      const item = parseImportItem(specifier);
      if (item?.symbol === symbol && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(item.local)) {
        return item.local;
      }
    }
  }
  return undefined;
}

/**
 * Adds a provider above the emitted development-plugin anchor.
 *
 * Both generator styles share this anchor. A configuration with another
 * registration site receives guidance. An existing call stays byte-identical.
 *
 * @param source - Existing `setu.config.ts` contents
 * @param bare - Bare package name being added
 * @param seam - The generated-artifact seam the provider consumes, if any: the
 * call then carries its options and the barrel imports are added
 * @param args - Explicit options for a classified insertion — a zero-config
 * provider's chosen options, or the whole argument of a provider whose
 * registration the CLI builds in full (StaticPlugin, CloudflarePlugin, and the
 * database, auth and telemetry calls); takes precedence over seam args
 * @returns The updated config, or `undefined` when it is not an eligible
 * generated config or needs no change
 */
export function withPluginWiring(
  source: string,
  bare: string,
  seam?: AddSeam,
  args?: string,
  extraImports?: readonly LocalImport[],
): string | undefined {
  return withRegistration(source, bare, seam, args, false, extraImports);
}

/** The explicit sink used by older scaffolds whose runtime receives only env. */
const CLOUDFLARE_ARGS = '{ env, ...(waitUntil ? { waitUntil } : {}) }';

/** The explicit-sink registration printed for a config the command cannot edit. */
const CLOUDFLARE_SINK_CALL = `CloudflarePlugin(${CLOUDFLARE_ARGS})`;

/** Prints the sink and handler guidance for a Worker. */
function printCloudflareGuidance(log: (line: string) => void, needsRegistration: boolean): void {
  if (needsRegistration) {
    log(
      `  If RuntimePlugin does not receive waitUntil, register ${CLOUDFLARE_SINK_CALL} instead, and rename the '_waitUntil' parameter to 'waitUntil' if needed.`,
    );
    log('  If your factory lacks a sink parameter, see docs/upgrading.md.');
  }
  log(
    '  To consume a queue or a Cron Trigger, add a `queue` or `scheduled` export to src/index.ts through withApplication — wrangler.toml shows both.',
  );
}

/**
 * Registers CloudflarePlugin in a classified Workers config. Current scaffolds
 * supply waitUntil through RuntimePlugin. Older scaffolds use the explicit
 * sink and may need the factory parameter and its JSDoc renamed.
 *
 * @param source - Existing `setu.config.ts` contents
 * @returns The updated config, or `undefined` when the shape is not certain
 */
export function withCloudflareWiring(source: string): string | undefined {
  const scope = factoryScope(source);
  if (scope === undefined) return undefined;
  const { code } = scope;
  const names = [...code.matchAll(/(?<![\w$.])_?waitUntil(?![\w$])/g)];
  const parameter = names[0];
  if (parameter === undefined || !/^\?\s*:/.test(code.slice(parameter.index + parameter[0].length)))
    return undefined;
  const at = parameter.index;
  const parameters = code.slice(scope.header, scope.start);
  if (
    at < scope.header ||
    at >= scope.start ||
    !/^export function createApp\s*\(\s*env(?![\w$])/.test(parameters)
  )
    return undefined;

  if (parameter[0] === 'waitUntil' && names.length === 3) {
    const binding = providerBinding(source, RUNTIME_WIRING.pkg, RUNTIME_WIRING.symbol);
    if (binding === undefined || hasNonImportBinding(source, [binding]) !== false) return undefined;
    const calls = callArguments(code.slice(scope.start, scope.end), binding);
    const compact = (args: string): string => args.replaceAll(/\s/g, '').replaceAll(/,}/g, '}');
    if (calls.length === 1 && compact(calls[0]!) === compact(RUNTIME_WIRING.workersArgs!)) {
      return withRegistration(source, 'cloudflare-plugin', undefined, '{ env }');
    }
  }

  if (names.length !== 1) return undefined;
  if (parameter[0] === 'waitUntil')
    return withRegistration(source, 'cloudflare-plugin', undefined, CLOUDFLARE_ARGS);
  const renamed = `${source.slice(0, at)}${source.slice(at + 1)}`;
  const tags = renamed.split('@param _waitUntil ');
  return withRegistration(
    tags.length === 2 ? tags.join('@param waitUntil ') : renamed,
    'cloudflare-plugin',
    undefined,
    CLOUDFLARE_ARGS,
  );
}

/**
 * A configuration that has just gained messaging, with the barrel of generated
 * subscriptions and responders registered beside it, so the first
 * `setu generate subscription` needs no edit by hand.
 *
 * A class-based project registers its handlers through the ingress barrel, and a
 * project's own `src/messaging/index.ts` is not the CLI's to register.
 *
 * @param deps - The filesystem
 * @param dir - The project directory
 * @param source - The configuration, messaging included
 * @param installed - The packages the project has after this run
 * @returns The edited configuration and the barrel when it is absent, or
 *   `undefined` when there is nothing to add or no place the CLI recognises
 */
async function messageHandlersWiring(
  deps: Pick<AddCommandDependencies, 'fs'>,
  dir: string,
  source: string,
  installed: ReadonlySet<string>,
): Promise<{ readonly source: string; readonly barrel?: GeneratedFile } | undefined> {
  const scope = appFactoryScope(source);
  if (
    generatorMode(installed) === 'class-based' ||
    scope === undefined ||
    referencesIdentifier(source, MESSAGE_HANDLERS_EXPORT)
  )
    return undefined;
  const anchors = [
    ...scope.code
      .slice(scope.start, scope.end)
      .matchAll(
        /\.\.\.GENERATED_PLUGINS(?=[ \t]*(?:,|\]))|for \(const generated of GENERATED_PLUGINS\)/g,
      ),
  ];
  const path = joinPath(dir, MESSAGING_BARREL);
  const barrel = await readExistingText(deps.fs, path);
  if (anchors.length !== 1 || barrel?.startsWith(MESSAGING_BARREL_MARKER) === false)
    return undefined;
  const at = scope.start + anchors[0]!.index;
  const indent = source.slice(source.lastIndexOf('\n', at - 1) + 1, at);
  const next = indent.trim() === '' ? `\n${indent}` : ' ';
  const call = anchors[0]![0].startsWith('for')
    ? `app.register(${MESSAGE_HANDLERS_EXPORT}());`
    : `${MESSAGE_HANDLERS_EXPORT}(),`;
  return {
    source: `import { ${MESSAGE_HANDLERS_EXPORT} } from './${MESSAGING_BARREL}';\n${source.slice(0, at)}${call}${next}${source.slice(at)}`,
    ...(barrel === undefined
      ? { barrel: { path, contents: SUBSCRIPTION_SEAM.renderBarrel({}) } }
      : {}),
  };
}

/** Inserts a zero-config provider above the full-stack generated-plugin loop. */
export function withFactoryRegistration(
  source: string,
  bare: string,
  args?: string,
  extraImports?: readonly LocalImport[],
): string | undefined {
  return withRegistration(source, bare, undefined, args, true, extraImports);
}

/**
 * The configured providers whose complete registration `setu add` inserts when
 * the caller passes the arguments it can build in full — the same pattern as the
 * `static-plugin` and `cloudflare-plugin` lookups below.
 */
const WRITTEN_PROVIDERS: ReadonlyMap<string, string> = new Map([
  ['database-plugin', 'DatabasePlugin'],
  ['auth-plugin', 'AuthPlugin'],
  ['telemetry-plugin', 'TelemetryPlugin'],
  ['session-plugin', 'SessionPlugin'],
  ['http-security-plugin', 'HttpSecurityPlugin'],
  ['config-plugin', 'ConfigPlugin'],
  ['di-plugin', 'DiPlugin'],
  ['feature-flags-plugin', 'FeatureFlagsPlugin'],
  ['vector-store-plugin', 'VectorStorePlugin'],
  ['agent-runs-plugin', 'AgentRunsPlugin'],
]);

/** One extra import merged into a configuration, and the new import lines the merge added. */
interface ConfigImportMerge {
  readonly source: string;
  /** New import lines for symbols whose package the configuration does not import yet. */
  readonly lines: readonly string[];
}

/**
 * A named clause holding plain specifiers only: no comment, `as` alias or `type`.
 * Tested on TRIMMED text, so no `\s*` run can be split two ways and the test
 * stays linear in the clause's length.
 */
const PLAIN_SPECIFIERS = /^[A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*(?:\s*,)?$/;

/**
 * Renders a named-import declaration the way `deno fmt` and Prettier write it:
 * one line while the whole declaration fits the generated line width, and one
 * specifier per line — a two-space indent and a trailing comma — once the
 * one-line form overflows it. The caller owns the order of `names`; this owns
 * only the width, keeping the declaration's own quote character and semicolon.
 *
 * @param names - The specifiers, in the order to write them
 * @param quote - The declaration's own quote character
 * @param specifier - The module specifier, without its quotes
 * @param semicolon - The declaration's own semicolon, `;` or empty
 * @returns The declaration, ready to replace the one it renders
 */
function renderNamedImport(
  names: readonly string[],
  quote: string,
  specifier: string,
  semicolon: string,
): string {
  const quoted = `${quote}${specifier}${quote}`;
  const oneLine = `import { ${names.join(', ')} } from ${quoted}${semicolon}`;
  return oneLine.length <= GENERATED_LINE_WIDTH
    ? oneLine
    : `import {\n${names.map((name) => `  ${name},`).join('\n')}\n} from ${quoted}${semicolon}`;
}

/**
 * `deno fmt`'s order for named import specifiers: case-insensitive, and for
 * names equal ignoring case the code-unit order that puts an uppercase initial
 * before a lowercase one. Prettier keeps the order it is given, so this is the
 * one order that satisfies both formatters.
 *
 * @param x - One specifier
 * @param y - The other specifier
 * @returns A negative number, zero, or a positive number
 */
function byDenoOrder(x: string, y: string): number {
  const lowerX = x.toLowerCase();
  const lowerY = y.toLowerCase();
  if (lowerX !== lowerY) return lowerX < lowerY ? -1 : 1;
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * Whether `names` are already in `deno fmt`'s order, so a merge may sort the
 * whole clause. A clause the developer ordered otherwise keeps its own order.
 *
 * @param names - The specifiers, in the order the config writes them
 * @returns Whether sorting them would change nothing
 */
function isDenoOrdered(names: readonly string[]): boolean {
  return names.every((name, index) => index === 0 || byDenoOrder(names[index - 1]!, name) <= 0);
}

/**
 * Refuses a `setu.config.ts` over the import lexer's bound, before it is
 * planned from or written: the cap is the bound every later reader inherits.
 *
 * @param text - The config as read, or `undefined` when there is none
 * @param configPath - Its path, for the message
 * @param deps - Where the refusal is printed
 * @returns `true` when the config is over the cap and was refused
 */
export function configOverCap(
  text: string | undefined,
  configPath: string,
  deps: Pick<AddCommandDependencies, 'error'>,
): boolean {
  if (text === undefined) return false;
  const configBytes = new TextEncoder().encode(text).length;
  if (configBytes <= CONFIG_LEXER_MAX_BYTES) return false;
  deps.error(
    `${escapeName(configPath)} is ${configBytes} bytes; setu add reads a setu.config.ts of at most ${CONFIG_LEXER_MAX_BYTES} bytes (${CONFIG_LEXER_MAX_BYTES / 1024} KiB). Move code out of it into a module it imports.`,
  );
  return true;
}

/**
 * Whether an import declaration other than `clause` already binds one of
 * `symbols` locally — `import { queueOptions } from './options'` beside the
 * transport import. Adding the name to `clause` would declare it twice, and the
 * module would not compile. An import whose clause the lexer cannot read counts
 * as binding it, since what it binds is unknown.
 *
 * @param spans - The lexed specifiers of the config
 * @param clause - The declaration the edit extends
 * @param symbols - The names the edit adds
 * @returns `true` when another declaration binds one of them
 */
function importedElsewhere(
  spans: readonly ISpecifierSpan[],
  clause: NonNullable<ISpecifierSpan['declaration']>,
  symbols: readonly string[],
): boolean {
  return spans.some(
    (span) =>
      span.declarationKind === 'import' &&
      // A clause the lexer cannot read (`import defer * as queueOptions`) has
      // no declaration: what it binds is unknown, so it counts as binding.
      (span.declaration === undefined ||
        (span.declaration.start !== clause.start &&
          symbols.some((symbol) => span.declaration!.bindings.includes(symbol)))),
  );
}

/**
 * Brings one generated symbol into a configuration's imports of its package.
 *
 * Merged into the one recognized named import when there is one, left alone
 * when the binding is already imported, and reported as a new import line when
 * the package is not imported at all. Any other shape — a second declaration,
 * a type-only, namespace or aliased import, a binding of the name elsewhere, an
 * unimported reference — refuses the edit, failing closed to the printed
 * guidance rather than declaring an identifier twice.
 *
 * @param source - The configuration source
 * @param item - The symbols to import, and the package they come from
 * @returns The merged source and any new import line, or `undefined` on refusal
 */
function withExtraImport(
  source: string,
  item: LocalImport,
): { readonly source: string; readonly added: string } | undefined {
  const lexed = lexImportSpecifiers(source);
  if (lexed.kind !== 'ok') return undefined;
  const code = maskSourceCode(source);
  if (code === undefined) return undefined;
  const declarations = lexed.spans.filter(
    (span) =>
      span.kind === 'static' &&
      span.value === item.from &&
      span.declarationKind === 'import' &&
      span.declaration !== undefined &&
      !span.typeOnly,
  );
  if (declarations.length === 0) {
    if (item.symbols.some((symbol) => referencesIdentifier(code, symbol))) return undefined;
    return { source, added: `import { ${item.symbols.join(', ')} } from '${item.from}';` };
  }
  if (declarations.length !== 1) return undefined;
  const declaration = declarations[0]!;
  const clause = declaration.declaration!;
  if (item.symbols.every((symbol) => clause.named.includes(symbol))) return { source, added: '' };
  // An aliased or type-only binding of a wanted symbol already exists: the call
  // this command writes reads the plain name, so the edit refuses.
  if (
    item.symbols.some(
      (symbol) =>
        clause.bindings.includes(symbol) ||
        clause.valuePairs.some(([exported]) => exported === symbol),
    )
  )
    return undefined;
  if (hasNonImportBinding(source, item.symbols) !== false) return undefined;
  if (importedElsewhere(lexed.spans, clause, item.symbols)) return undefined;
  // The named clause's closing and opening braces, found on the comment-masked
  // text: a `}` inside a comment is not the clause's, and an insertion computed
  // from the raw text can land inside a line comment. Masking blanks comments
  // and keeps every offset, so the positions also index the raw source.
  const masked = maskComments(source);
  if (masked === undefined) return undefined;
  const closing = masked.lastIndexOf('}', declaration.start);
  if (closing < 0 || !/^\s*from\s*$/.test(masked.slice(closing + 1, declaration.start)))
    return undefined;
  const opening = masked.lastIndexOf('{', closing);
  if (opening < 0) return undefined;
  const body = masked.slice(opening + 1, closing);
  const missing = item.symbols.filter((symbol) => !clause.named.includes(symbol));
  // A plain named clause — no comment inside the braces, no `as` alias, no
  // `type` modifier, no default binding, no import attributes — is re-rendered
  // whole so the merged import passes both formatters: in `deno fmt`'s order
  // when the config's own order already is that order, and otherwise kept as
  // the developer wrote it with the new symbol appended; wrapped one specifier
  // per line once the one line overflows the width. Every other shape falls
  // through to the insertion below, which never lands the symbol in a comment.
  const afterSpecifier = source.slice(declaration.end, clause.end).trim();
  if (
    /^import\s*$/.test(source.slice(clause.start, opening)) &&
    PLAIN_SPECIFIERS.test(source.slice(opening + 1, closing).trim()) &&
    (afterSpecifier === '' || afterSpecifier === ';')
  ) {
    const merged = [...clause.named, ...missing];
    const ordered = isDenoOrdered(clause.named) ? merged.sort(byDenoOrder) : merged;
    const rendered = renderNamedImport(
      ordered,
      source[declaration.start]!,
      declaration.value,
      afterSpecifier === ';' ? ';' : '',
    );
    return {
      source: source.slice(0, clause.start) + rendered + source.slice(clause.end),
      added: '',
    };
  }
  // A multi-line clause keeps its own layout: the symbol joins as a new line at
  // the entries' indent — clear of any end-of-line comment that would otherwise
  // swallow it — and a missing trailing comma is added after the last entry. A
  // one-line clause stays one line.
  if (body.trim() !== '' && body.includes('\n')) {
    const indent = /^ */.exec(body.slice(body.indexOf('\n') + 1))![0];
    // The last visible character before the closing brace: the comma, when the
    // clause lacks one, lands after it and before any end-of-line comment.
    let last = closing - 1;
    while (last > opening && masked[last]!.trim() === '') last--;
    const newLine = `${indent}${missing.join(', ')},\n`;
    const edited =
      masked[last] === ','
        ? `${source.slice(0, closing)}${newLine}${source.slice(closing)}`
        : `${source.slice(0, last + 1)},${source.slice(last + 1, closing)}${newLine}${source.slice(closing)}`;
    return { source: edited, added: '' };
  }
  const trimmed = source.slice(0, closing).trimEnd();
  const joined =
    body.trim() === '' || body.trimEnd().endsWith(',')
      ? `${trimmed} ${missing.join(', ')}`
      : `${trimmed}, ${missing.join(', ')}`;
  return { source: `${joined} ${source.slice(closing)}`, added: '' };
}

/**
 * Merges every extra import into a configuration, in order.
 *
 * @param source - The configuration source
 * @param extraImports - The imports to bring in, when the registration reads any
 * @returns The merged source and its new import lines, or `undefined` on refusal
 */
export function mergeConfigImports(
  source: string,
  extraImports: readonly LocalImport[] | undefined,
): ConfigImportMerge | undefined {
  if (extraImports === undefined || extraImports.length === 0) return { source, lines: [] };
  let current = source;
  const lines: string[] = [];
  for (const item of extraImports) {
    const merged = withExtraImport(current, item);
    if (merged === undefined) return undefined;
    current = merged.source;
    if (merged.added !== '') lines.push(merged.added);
  }
  return { source: current, lines };
}

/**
 * The configuration with its one bare provider call given the written arguments.
 *
 * The extra imports the call then reads merge into the configuration FIRST:
 * the call's own reference to a symbol is what the import brings into scope,
 * and a merge reading the configuration after the rewrite would see that
 * reference and refuse the import the call needs.
 *
 * @param source - The configuration source
 * @param bare - Bare package name of the provider
 * @param args - The written arguments for the upgraded call
 * @param extraImports - The imports the upgraded call reads, when any
 * @param own - Arguments that mark a call as the CLI's own, beside none at all
 * @returns The edited configuration, or `undefined` when no bare call was
 *   upgraded or the imports cannot be merged
 */
function withUpgradedCall(
  source: string,
  bare: string,
  args: string,
  extraImports: readonly LocalImport[] | undefined,
  own?: string,
): string | undefined {
  const merged = mergeConfigImports(source, extraImports);
  if (merged === undefined) return undefined;
  const rewritten = withBareCallArguments(merged.source, bare, args, own);
  if (rewritten === undefined) return undefined;
  return merged.lines.length === 0
    ? rewritten
    : `${merged.lines.map((line) => `${line}\n`).join('')}${rewritten}`;
}

/**
 * The configuration with an existing provider call given merged options, and
 * the imports the merged text reads brought along.
 *
 * The imports merge FIRST, as {@linkcode withUpgradedCall}'s do: the rewritten
 * call references them, and a merge reading the configuration afterwards would
 * see that reference and refuse the import the call needs. A bare call takes
 * the seam's arguments whole; any other configured call takes them as entries
 * merged into its literal.
 *
 * @param source - The configuration source
 * @param bare - Bare package name of the provider
 * @param seam - The merged options and the barrel imports they read
 * @param extraImports - The imports the merged text reads, when any
 * @param symbol - The provider's factory export, for a configured provider that
 *   {@linkcode ZERO_CONFIG_WIRINGS} does not list (`auth-plugin`)
 * @returns The edited configuration, or `undefined` when no call could be
 *   merged or the imports cannot be merged
 */
function withCallImportsBefore(
  source: string,
  bare: string,
  seam: AddSeam,
  extraImports: readonly LocalImport[] | undefined,
  symbol?: string,
): string | undefined {
  const merged = mergeConfigImports(source, extraImports);
  if (merged === undefined) return undefined;
  const edited =
    withBareCallSeam(merged.source, bare, seam) ??
    withCallArgumentEntries(merged.source, bare, seam, symbol);
  if (edited === undefined) return undefined;
  return merged.lines.length === 0
    ? edited
    : `${merged.lines.map((line) => `${line}\n`).join('')}${edited}`;
}

/** The OpenApiPlugin options that document a JWT bearer token on guarded routes. */
const BEARER_OPENAPI_OPTIONS = [
  "securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } }",
  "deriveSecurity: { scheme: 'bearerAuth' }",
] as const;

/** The edited configuration, or the reason to print the options instead. */
interface BearerOpenApiEdit {
  readonly source?: string;
  readonly guidance: 'wired' | 'manual';
}

/** Reads the config facts used to plan an edit, stopping if the parse times out. */
async function parseAddConfigAst(source: string): ReturnType<typeof parseConfigAst> {
  const ast = await parseConfigAst(source);
  const timeout = ast.undecidable?.timeout;
  if (timeout !== undefined) throw new ConfigParseTimeoutError(timeout, CONFIG_MODULE);
  return ast;
}

/** Plans the options on the same config text as the registration this run writes. */
async function bearerOpenApiEdit(
  source: string,
  bare: string,
  retargeted: boolean,
  authWillBePrinted: boolean,
): Promise<BearerOpenApiEdit | undefined> {
  if (bare !== 'auth-plugin' && bare !== 'openapi-plugin') return undefined;
  const ast = await parseAddConfigAst(source);
  if (ast.starterCalls.length > 0 || composingStarter(source) !== undefined) return undefined;
  if (ast.openApiSecurity === 'set' || ast.openApiSecurity === 'absent') return undefined;
  const printed = authWillBePrinted && ast.authSignedValuesSource === 'none';
  if (!ast.tokenOnlyAuth && !printed) return undefined;
  const edited =
    printed || retargeted || ast.openApiSecurity !== 'editable'
      ? undefined
      : withCallImportsBefore(
          source,
          'openapi-plugin',
          { args: `{ ${BEARER_OPENAPI_OPTIONS.join(', ')} }`, imports: [], files: [] },
          undefined,
        );
  // The edit is kept only when the parser finds the options in what it produced.
  return edited === undefined || (await parseAddConfigAst(edited)).openApiSecurity !== 'set'
    ? { guidance: 'manual' }
    : { source: edited, guidance: 'wired' };
}

/** Reports the merged options, or prints them for a call the CLI cannot edit. */
function printBearerOpenApiGuidance(
  log: (line: string) => void,
  edit: BearerOpenApiEdit | undefined,
  dryRun: boolean,
): void {
  if (edit?.guidance === 'wired') {
    log(
      dryRun
        ? 'would wire bearer sign-in in OpenApiPlugin in setu.config.ts'
        : 'wired bearer sign-in in OpenApiPlugin in setu.config.ts',
    );
  } else if (edit?.guidance === 'manual') {
    log('  To document bearer sign-in, add these OpenApiPlugin options in setu.config.ts:');
    log(`    ${BEARER_OPENAPI_OPTIONS[0]},`);
    log(`    ${BEARER_OPENAPI_OPTIONS[1]},`);
  }
}

function withRegistration(
  source: string,
  bare: string,
  seam?: AddSeam,
  args?: string,
  factoryMode = false,
  extraImports?: readonly LocalImport[],
): string | undefined {
  // What the call reads from the plugin's own package joins the plugin's import:
  // a second import of that package would hide the call from every later run.
  const own = (extraImports ?? []).filter((item) => item.from === `@setu-ts/${bare}`);
  if (own.length > 0 && packageSpecifierCount(maskComments(source) ?? source, bare) !== 0)
    return undefined;
  // The extra imports merge before anything reads an offset: a merged clause
  // shifts every later position in the file.
  const extra = mergeConfigImports(
    source,
    extraImports?.filter((item) => !own.includes(item)),
  );
  if (extra === undefined) return undefined;
  source = extra.source;
  const provider =
    ZERO_CONFIG_WIRINGS.get(bare) ??
    (bare === 'static-plugin' && args !== undefined ? { symbol: 'StaticPlugin' } : undefined) ??
    (bare === 'cloudflare-plugin' && args !== undefined
      ? { symbol: 'CloudflarePlugin' }
      : undefined) ??
    (args !== undefined && WRITTEN_PROVIDERS.has(bare)
      ? { symbol: WRITTEN_PROVIDERS.get(bare)! }
      : undefined);
  if (provider === undefined) return undefined;

  // The Workers template has no devtool spread (it has no devtool), so its plugin
  // list ends at the generated plugins; the call goes in before them there.
  const workersList = !factoryMode && !source.includes('...(devtool?.plugins ?? [])');
  const anchor = factoryMode
    ? 'for (const generated of GENERATED_PLUGINS) app.register(generated);'
    : workersList
      ? '...GENERATED_PLUGINS'
      : '...(devtool?.plugins ?? [])';
  const scope = factoryMode ? asyncFactoryScope(source) : factoryScope(source);
  const code = scope?.code.slice(scope.start, scope.end);
  // The spread as an ARRAY ELEMENT: followed by `,` or `]`, on its own line (the
  // CLI's Deno rendering) or inline (Prettier's rendering of a short array, which
  // is what an npm-target scaffold carries). Exactly one, so the insertion point
  // is never a guess.
  const anchors =
    code === undefined
      ? []
      : [
          ...code.matchAll(
            factoryMode
              ? /for \(const generated of GENERATED_PLUGINS\) app\.register\(generated\);/g
              : workersList
                ? /\.\.\.GENERATED_PLUGINS(?=[ \t]*(?:,|\]))/g
                : /\.\.\.\(devtool\?\.plugins \?\? \[\]\)(?=[ \t]*(?:,|\]))/g,
          ),
        ];
  const anchorMatch = anchors.length === 1 ? anchors[0]! : null;
  if (code === undefined || anchorMatch === null || code.split(anchor).length !== 2) {
    return undefined;
  }
  const providerImport = `import { ${[...own.flatMap((item) => item.symbols), provider.symbol].join(
    ', ',
  )} } from '@setu-ts/${bare}';`;
  const importedBinding = providerBinding(source, bare, provider.symbol);
  // Exactly the one recognized import, or none: any other import form (`* as ns`,
  // double quotes, a second declaration) can use the package without the binding
  // checked below ever appearing.
  const visible = maskComments(source)!;
  if (packageSpecifierCount(visible, bare) !== (importedBinding === undefined ? 0 : 1)) {
    return undefined;
  }
  // A starter registers plugins this file never names (audit round 6).
  const starter = composingStarter(source);
  if (
    factoryMode
      ? starter?.symbol !== 'createFullStackAppFromConfig' || starter.arms.has(bare)
      : starter !== undefined
  )
    return undefined;
  const factory = importedBinding ?? provider.symbol;
  // Any reference anywhere in the file, not only a call in the factory body: a
  // plugin built at module scope, through an alias, an optional call or `.call`, and
  // listed by name is already registered, and inserting a second call makes the
  // kernel refuse a duplicate plugin name. When the factory is imported, its own
  // import is not a use; when it is NOT imported, any binding of that name (from
  // another module, say) also blocks the insert, since adding the import would then
  // declare the identifier twice. A plugin constructed in a DIFFERENT module is not
  // visible from here — that boundary is stated in plan §10.
  //
  // Read with only comments masked, so a use inside a string or a template
  // substitution (`${list.push(CachePlugin())}`) is seen too (audit round 3).
  const uses = importedBinding === undefined ? visible : maskImportDeclarations(visible);
  if (!source.includes(anchor) || referencesIdentifier(uses, factory)) {
    return undefined;
  }
  // A barrel symbol already bound, or the barrel already imported, means the file
  // carries wiring this edit cannot see the whole of: fail closed to guidance
  // rather than declare an identifier twice.
  if (barrelImportPlan(source, seam?.imports ?? [], false) === undefined) return undefined;

  const prefix =
    (importedBinding === undefined ? `${providerImport}\n` : '') +
    (seam?.imports ?? [])
      .map((item) => `import { ${item.symbols.join(', ')} } from '${item.from}';\n`)
      .join('') +
    extra.lines.map((line) => `${line}\n`).join('');
  const withImport = `${prefix}${source}`;
  const insertion = anchorMatch.index + scope!.start + prefix.length;
  const lineStart = withImport.lastIndexOf('\n', insertion - 1) + 1;
  const before = withImport.slice(lineStart, insertion);
  // On its own line the new call takes a line of its own at the same indentation,
  // laid out for the width the project formats at (Deno has no formatter in the
  // CLI; an npm target's Prettier pass agrees); inline it joins the array where it
  // stands.
  const ownLine = before.trim() === '';
  const callArgs = args ?? seam?.args ?? '';
  const call = ownLine
    ? renderPluginCall(factory, callArgs, before.length)
    : `${factory}(${callArgs})`;
  if (factoryMode) {
    if (!ownLine) return undefined;
    // The registration is rendered the way the project formats at: a long
    // transactional call breaks `app.register(` and the factory call onto their
    // own lines instead of one over-wide line. What already fits stays a line.
    const registered = renderPluginCall('app.register', `${factory}(${callArgs})`, before.length);
    return `${withImport.slice(0, insertion)}${registered};\n${before}${withImport.slice(insertion)}`;
  }
  return `${withImport.slice(0, insertion)}${call},${ownLine ? `\n${before}` : ' '}${withImport.slice(insertion)}`;
}

/** Existing top-level keys must bind the same expressions; nested mentions do not count. */
function carriesStarterOptions(existing: string, literal: string): boolean {
  const actual = starterLiteralEntries(existing);
  const expected = starterLiteralEntries(literal);
  const normalize = (value: string): string =>
    value.replace(/\s+/g, '').replace(/,([}\])])/g, '$1');
  return (
    actual !== undefined &&
    expected !== undefined &&
    expected.every(([key, value]) => {
      const entry = actual.find(([name]) => name === key);
      return entry !== undefined && normalize(entry[1]) === normalize(value);
    })
  );
}

/** A seam is already passed through only when its bindings occur in the arm's code. */
function starterReferencesSeam(source: string, arm: string, seam: AddSeam): boolean {
  const existing = starterOptionValue(source, arm);
  const code = existing === undefined ? undefined : maskSourceCode(existing);
  const symbols = seam.imports.flatMap((item) => item.symbols);
  return (
    code !== undefined &&
    symbols.length > 0 &&
    symbols.every((symbol) => referencesIdentifier(code, symbol))
  );
}

/**
 * The value a starter arm currently holds, for a comparison the note makes.
 *
 * A dotted arm is read inside its parent's literal, the way `starterArmSet`
 * reads it; a parent that is absent or not a literal answers `undefined`.
 *
 * @param source - Developer-owned configuration
 * @param arm - Starter arm, possibly dotted
 * @returns The arm's current value text, or `undefined` when it cannot be read
 */
function starterArmValue(source: string, arm: string): string | undefined {
  const [parent, child] = arm.split('.');
  if (child === undefined || parent === undefined) return starterOptionValue(source, arm);
  const parentValue = starterOptionValue(source, parent);
  if (parentValue === undefined) return undefined;
  const entries = starterLiteralEntries(parentValue);
  if (entries === undefined) return undefined;
  return entries.find(([key]) => key === child)?.[1];
}

/** The options a plugin's registration holds: its direct call's, else its starter arm's. */
function registeredOptions(source: string, bare: string, symbol: string): string | undefined {
  const direct = providerCallArguments(source, bare, symbol)[0]?.trim();
  if (direct !== undefined) return direct;
  const arm = composingStarter(source)?.arms.get(bare);
  return arm === undefined ? undefined : starterArmValue(source, arm)?.trim();
}

/**
 * Whether the configuration registers DatabasePlugin: a direct call the
 * readers can follow, or a starter's `database` arm that is set.
 *
 * @param config - The configuration source
 * @returns Whether the plugin is registered somewhere this command can read
 */
function databaseRegisteredIn(config: string): boolean {
  const arm = composingStarter(config)?.arms.get('database-plugin');
  return (
    factoryCallsProvider(config, 'database-plugin', 'DatabasePlugin') ||
    (arm !== undefined && starterArmSet(config, arm) === true)
  );
}

/**
 * Whether the configuration holds exactly the registration
 * {@linkcode DRIZZLE_DATABASE_CALL} writes — the direct call or the starter arm
 * with the same options. That is the one registration a second
 * `setu add database --type drizzle` run must not print again; a registration
 * with different options is the developer's, and keeps its guidance.
 *
 * @param config - The configuration source
 * @returns Whether this registration is the one present
 */
function drizzleRegistrationPresent(config: string): boolean {
  const direct = providerCallArguments(config, 'database-plugin', 'DatabasePlugin')[0]?.trim();
  if (direct !== undefined) return onlyOptions(direct, DRIZZLE_DATABASE_ARGS);
  const arm = composingStarter(config)?.arms.get('database-plugin');
  const value = arm === undefined ? undefined : starterArmValue(config, arm)?.trim();
  return value !== undefined && onlyOptions(value, DRIZZLE_DATABASE_ARGS);
}

/**
 * Whether the project's messages go through NATS: this run's `--broker`, the
 * workspace's broker for a member, or the configuration's own messaging options.
 */
async function messagingRunsOnNats(
  fs: AddCommandDependencies['fs'],
  dir: string,
  source: string,
  flag: string | boolean | readonly string[] | undefined,
): Promise<boolean> {
  if (flag !== undefined) return flag === 'nats';
  const member = await workspaceMemberOf(fs, dir);
  if (member !== undefined) return member.manifest.broker === 'nats';
  const options = registeredOptions(source, 'messaging-plugin', 'MessagingPlugin');
  return options !== undefined && carriesStarterOptions(options, "{ broker: 'nats' }");
}

/**
 * Writes a starter arm's option value.
 *
 * A dotted arm (`realtime.sse`) whose parent already exists merges the child
 * inside the parent's literal — a second top-level `realtime:` property would be
 * a duplicate key; otherwise the arm is inserted as its own option.
 *
 * @param source - Developer-owned configuration
 * @param arm - Starter arm, possibly dotted
 * @param literal - The option literal to write
 * @param imports - Generated barrel bindings to reuse or add atomically
 * @returns Edited source, or `undefined` when the shape or absence is uncertain
 */
function writeArmValue(
  source: string,
  arm: string,
  literal: string,
  imports: readonly LocalImport[] = [],
): string | undefined {
  const [parent, child] = arm.split('.');
  if (child !== undefined && parent !== undefined && starterArmSet(source, parent, true) === true)
    return withStarterArmEntry(source, parent, child, literal);
  return withStarterOption(source, arm, literal, imports);
}

/** Merges seam options and selected transport atomically; uncertain edits retain guidance. */
function withStarterWiring(
  source: string,
  bare: string,
  seam: AddSeam | undefined,
  transportArgs: string | undefined,
  armLiteral: string | undefined,
  own?: string,
): string | undefined {
  const starter = composingStarter(source);
  const arm = starter?.arms.get(bare);
  if (arm === undefined) return undefined;
  const shape = STARTER_SEAMS.find((entry) => entry.plugin === bare);
  if (
    starter?.symbol === 'createFullStackAppFromConfig' &&
    transportArgs === undefined &&
    shape === undefined
  ) {
    const literal =
      seam?.args ??
      armLiteral ??
      (GATED_STARTER_ARMS.has(bare) && ZERO_CONFIG_WIRINGS.has(bare) ? '{}' : undefined);
    // The arm this command writes by default is its own to replace.
    const existing = own === undefined ? undefined : starterOptionValue(source, arm);
    if (own !== undefined && existing !== undefined && onlyOptions(existing, own))
      return literal === undefined || onlyOptions(literal, own)
        ? undefined
        : withStarterOptionReplaced(source, arm, literal);
    return literal === undefined ? undefined : writeArmValue(source, arm, literal, seam?.imports);
  }
  // §3.21: a transport arm's key is the starter's own option — `cache`,
  // `scheduler`, `realtime.backplane` — not only the seam's arm.
  const key = shape?.arm ?? (bare === 'messaging-plugin' ? 'messaging' : starter?.arms.get(bare));
  if (key === undefined) return undefined;
  const plan = barrelImportPlan(source, seam?.imports ?? [], true);
  if (plan === undefined) return undefined;
  let result = source;
  if (seam !== undefined && shape !== undefined) {
    const existing = starterOptionValue(result, key);
    if (existing === undefined) {
      const edited = withStarterOption(result, key, starterSeamLiteral(shape));
      if (edited === undefined) return undefined;
      result = edited;
    } else if (!carriesStarterOptions(existing, seam.args)) {
      for (const [property, value] of shape.entries) {
        const edited = withStarterArmEntry(result, key, property, value);
        if (edited === undefined) return undefined;
        result = edited;
      }
    }
  }
  if (transportArgs !== undefined) {
    const existing = starterOptionValue(result, key);
    if (existing === undefined) {
      const edited = writeArmValue(result, key, transportArgs);
      if (edited === undefined) return undefined;
      result = edited;
    } else if (
      !carriesStarterOptions(existing, transportArgs) &&
      // A member's arm already spreading its transport module's options (M138):
      // the call is the whole option, so it is present or it is not.
      !sameOptions(existing, transportArgs)
    ) {
      const entries = starterLiteralEntries(transportArgs);
      if (entries === undefined) return undefined;
      for (const [property, value] of entries) {
        const edited = withStarterArmEntry(result, key, property, value);
        if (edited === undefined) return undefined;
        result = edited;
      }
    }
  }
  if (result === source) return undefined;
  return `${result.slice(0, plan.at)}${plan.text}${result.slice(plan.at)}`;
}

/**
 * Whether the app factory body calls a provider through its recognized import.
 *
 * The same test {@linkcode printWiringNote} uses to stay quiet: a real call in
 * classified code, never a mention in a string or comment.
 *
 * @param source - The config source
 * @param bare - Bare package name of the provider
 * @param symbol - The provider's factory export
 * @returns `true` when the factory calls it
 */
export function factoryCallsProvider(source: string, bare: string, symbol: string): boolean {
  const binding = providerBinding(source, bare, symbol);
  const scope = appFactoryScope(source);
  return (
    binding !== undefined &&
    scope !== undefined &&
    callsIdentifier(scope.code.slice(scope.start, scope.end), binding)
  );
}

/**
 * Imports the project-local node-redis helper into a configuration the node-redis
 * arm just wired (see `templates/node-redis.ts` for why it is not a `redis` import).
 *
 * @param original - The configuration before the wiring
 * @param wired - The configuration after the wiring
 * @returns The wired configuration importing the helper once, or `undefined` when
 *   `nodeRedisClient` is already bound some other way and declaring it again would
 *   collide (the caller then prints guidance instead of writing)
 */
function withNodeRedisImport(original: string, wired: string): string | undefined {
  if (importsNodeRedisHelper(original)) return wired;
  if (referencesIdentifier(maskComments(original) ?? original, NODE_REDIS_FACTORY)) {
    return undefined;
  }
  return `${NODE_REDIS_IMPORT_LINE}\n${wired}`;
}

/** Where a member's options come from when they are its CLI-owned transport module's. */
interface MemberModuleSource {
  /** The workspace root. */
  readonly root: string;
  readonly manifest: WorkspaceManifest;
  readonly member: WorkspaceMember;
  /** The module export the config calls for this plugin. */
  readonly symbol: string;
}

/** What a workspace member's transport-backed `setu add` passes the plugin. */
type WorkspaceAddArgs = {
  readonly args: string;
  readonly clients: readonly string[];
  /** Present for messaging and queue: the options are the transport module's (M138 §3.7). */
  readonly module?: MemberModuleSource;
};

/**
 * Reads transport options only for a listed workspace member.
 *
 * Messaging and the queue follow the workspace broker, so a member's config calls
 * its CLI-owned transport module for them rather than holding a literal — the
 * call is the same on every broker, and `setu workspace broker` regenerates only
 * the module. The Redis-only arms keep their literals (M138 §3.9).
 */
async function workspaceAddArgs(
  deps: AddCommandDependencies,
  dirs: readonly string[],
  bare: string,
  runtime: TargetRuntime,
  starter: boolean,
  arm?: ArmSelector,
  selected?: BrokerSpec,
  memberSource?: Awaited<ReturnType<typeof workspaceMemberOf>>,
): Promise<WorkspaceAddArgs | undefined> {
  if (dirs.length === 1) return undefined;
  // The lookup `installSearchDirs` itself uses, so a native Windows path names the
  // same member it does (one separator comparison, `utils/member-path.ts`).
  const found = memberSource ?? (await workspaceMemberOf(deps.fs, dirs[0]!));
  if (found === undefined) return undefined;
  const { root, manifest, member } = found;
  const transport = selected ?? brokerSpec(manifest.broker, manifest.redisClient);
  const selector = arm ?? defaultArm(bare);
  if (selector === 'messagingArgs' || selector === 'queueArgs') {
    const messaging = selector === 'messagingArgs';
    const symbol = messaging ? TRANSPORT_EXPORTS.messaging : TRANSPORT_EXPORTS.queue;
    const call = `${symbol}(${starter ? 'config' : ''})`;
    const builder = transport[selector];
    return {
      args: messaging ? call : `{ ...${call} }`,
      clients:
        builder === undefined
          ? []
          : ((messaging ? transport.messagingClients : transport.queueClients) ?? []),
      module: { root, manifest, member, symbol },
    };
  }
  return transportAddArgs(
    transport,
    bare,
    runtime,
    starter,
    manifest.broker === transport.name ? manifest.brokerUrl : undefined,
    arm,
    // The members of a workspace reach each other's connections, so they share a topic.
    selector === 'backplaneArgs' ? manifest.name : `${manifest.name}:${member.name}`,
  );
}

/**
 * Adds one export to a config's import of its transport module.
 *
 * Exactly one recognised `import { … } from './src/transport/index.ts';` is
 * extended; with none, one is added after the last import. Anything else (two
 * declarations, a namespace import, an unclassifiable file) returns `undefined`,
 * and the caller prints guidance instead of editing.
 *
 * @param source - The member's `setu.config.ts`
 * @param symbol - The export the config will call
 * @returns The config importing it, or `undefined` when it cannot be shown safe
 */
function withTransportModuleImport(source: string, symbol: string): string | undefined {
  const lexed = lexImportSpecifiers(source);
  if (lexed.kind !== 'ok') return undefined;
  const declarations = lexed.spans.filter(
    (span) =>
      span.kind === 'static' &&
      span.value === TRANSPORT_SPECIFIER &&
      span.declarationKind === 'import' &&
      span.declaration !== undefined &&
      !span.typeOnly,
  );
  const visible = maskComments(source);
  if (visible === undefined) return undefined;
  const mentions =
    visible.split(`'${TRANSPORT_SPECIFIER}'`).length +
    visible.split(`"${TRANSPORT_SPECIFIER}"`).length -
    2;
  if (declarations.length > 1 || mentions !== declarations.length) return undefined;
  if (declarations.length === 1) {
    const span = declarations[0]!;
    const clause = span.declaration!;
    // A clause of value imports — plain or aliased — is re-rendered from its
    // exported/local pairs, so an alias keeps its alias and the new symbol joins
    // as a plain name. A default import, a namespace import or an inline `type`
    // entry is a shape the pairs cannot represent, so it refuses and the caller
    // prints guidance rather than dropping or rewriting a binding.
    if (
      clause.valuePairs.some(([name]) => name === 'default') ||
      clause.namespaces.length > 0 ||
      clause.bindings.length !== clause.valuePairs.length + clause.namespaces.length
    )
      return undefined;
    // `symbol` already imported under its own name leaves the clause as it is.
    if (clause.valuePairs.some(([exported, local]) => exported === symbol && local === symbol))
      return source;
    // `symbol` is already bound by the clause under another name — a plain name
    // it aliases (`queueOptions as qo`), or an alias whose local name is
    // `symbol` (`messagingOptions as queueOptions`) — so adding the plain
    // `symbol` would declare that local binding twice and Node would refuse the
    // module; the edit refuses and the caller prints guidance.
    if (
      clause.bindings.includes(symbol) ||
      clause.valuePairs.some(([exported]) => exported === symbol)
    )
      return undefined;
    // A non-import binding of the name refuses too, as the sibling withExtraImport
    // refuses: the import would shadow it or be shadowed by it.
    if (hasNonImportBinding(source, [symbol]) !== false) return undefined;
    // So does an import of the name from another module.
    if (importedElsewhere(lexed.spans, clause, [symbol])) return undefined;
    // `deno fmt` sorts named imports, and a Deno project has no formatter in
    // the CLI, so the added symbol joins in the formatter's order: the entries
    // sort by exported name. Every export of the transport module is a
    // lowercase-initial identifier differing at its first letter, so plain
    // code-unit order IS that order for every set this function can emit. The
    // declaration is written the way `deno fmt` writes it at this width: one
    // line while it fits the generated budget, and one name per line once the
    // one-line form overflows it — an import the formatter had already split
    // stays split, because the joined form of an over-budget import is what
    // `deno fmt --check` refuses.
    const entries = [...clause.valuePairs, [symbol, symbol] as const]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, local]) => (name === local ? name : `${name} as ${local}`));
    const declarationText = source.slice(clause.start, clause.end);
    const declaration = renderNamedImport(
      entries,
      source[span.start]!,
      TRANSPORT_SPECIFIER,
      declarationText.trimEnd().endsWith(';') ? ';' : '',
    );
    return `${source.slice(0, clause.start)}${declaration}${source.slice(clause.end)}`;
  }
  if (referencesIdentifier(visible, symbol)) return undefined;
  const at = afterLastImport(source, visible);
  if (at === undefined) return undefined;
  return `${source.slice(0, at)}\nimport { ${symbol} } from '${TRANSPORT_SPECIFIER}';${source.slice(at)}`;
}

/** The transport-spec arm a plugin's Redis arm flag selects. */
type ArmSelector =
  | 'messagingArgs'
  | 'queueArgs'
  | 'cacheArgs'
  | 'idempotencyArgs'
  | 'schedulerArgs'
  | 'backplaneArgs';

/** The arm a plugin's default (flag-less) Redis wiring selects. */
function defaultArm(bare: string): ArmSelector | undefined {
  return bare === 'cache-plugin'
    ? 'cacheArgs'
    : bare === 'scheduler-plugin'
      ? 'schedulerArgs'
      : bare === 'realtime-backplane-plugin'
        ? 'backplaneArgs'
        : bare === 'messaging-plugin'
          ? 'messagingArgs'
          : bare === 'queue-plugin'
            ? 'queueArgs'
            : bare === 'idempotency-plugin'
              ? 'idempotencyArgs'
              : undefined;
}

/** Shares arm selection and literal rendering between workspace and standalone adds. */
function transportAddArgs(
  transport: BrokerSpec,
  bare: string,
  runtime: TargetRuntime,
  starter: boolean,
  override?: string,
  arm?: ArmSelector,
  projectName?: string,
): WorkspaceAddArgs | undefined {
  const selector = arm ?? defaultArm(bare);
  const builder = selector === undefined ? undefined : transport[selector];
  if (builder === undefined || transport.connection === undefined) return undefined;
  // The non-starter host reads the option-carrying emulator entry from the
  // process environment through the runtime profile, like the connection value.
  const profile = workspaceProfile(runtime);
  const adminEntry = optionCarryingEmulatorEntry(transport.connection);
  const admin =
    adminEntry === undefined
      ? undefined
      : profile.envConditionalSpread(adminEntry.variable, adminEntry.option);
  return {
    args: starter
      ? starterOptionLiteral(builder, transport, override, projectName)
      : builder(renderConnection(transport.connection, profile, override), admin, projectName),
    clients:
      selector === 'messagingArgs'
        ? (transport.messagingClients ?? [])
        : selector === 'queueArgs'
          ? (transport.queueClients ?? [])
          : [transport.redisClient === 'node-redis' ? 'redis' : 'ioredis'],
  };
}

/** Uses the same JSONC/JSON refusal for a member or workspace root. */
async function reportManifestRefusal(
  deps: AddCommandDependencies,
  path: string,
  section: string,
  specifier: string,
  range: string,
): Promise<void> {
  const read = await readJsonManifest(deps.fs, path);
  if (read.kind === 'ok' && read.format === 'jsonc') {
    deps.error(
      `${escapeName(path)} is JSONC (comments, trailing commas); rewriting it would discard them. ` +
        `Add this line under "${section}" yourself: "${specifier}": "${range}"`,
    );
  } else {
    deps.error(`Cannot read ${escapeName(path)} as JSON; fix it and run this again.`);
  }
}

/** Optional peers loaded by each selected backend; app-owned clients are advised separately. */
export const BACKEND_PEERS: Readonly<
  Record<
    string,
    { readonly flag: string; readonly arms: Readonly<Record<string, readonly string[]>> }
  >
> = {
  'mail-plugin': {
    flag: 'provider',
    arms: { log: [], smtp: ['nodemailer'], ses: ['@aws-sdk/client-sesv2'], sendgrid: [] },
  },
  'storage-plugin': {
    flag: 'provider',
    arms: {
      memory: [],
      local: [],
      s3: ['@aws-sdk/client-s3', '@aws-sdk/s3-request-presigner'],
      b2: ['@aws-sdk/client-s3', '@aws-sdk/s3-request-presigner'],
      gcs: ['@google-cloud/storage'],
      azure: ['@azure/storage-blob'],
    },
  },
  // The two others, 'database' and a store object, need the application's own code.
  'audit-plugin': { flag: 'storage', arms: { log: [], memory: [], file: [] } },
  'database-plugin': {
    flag: 'type',
    arms: {
      memory: [],
      drizzle: ['drizzle-orm'],
      prisma: [],
      mongodb: ['mongodb'],
      dynamodb: ['@aws-sdk/client-dynamodb'],
      cosmos: ['@azure/cosmos'],
      bigtable: ['@google-cloud/bigtable'],
    },
  },
  'vector-store-plugin': {
    flag: 'adapter',
    arms: { memory: [], pgvector: ['drizzle-orm'], qdrant: [] },
  },
};

/** `set A, B and C where the app reads them`. */
function setWhereRead(names: readonly string[]): string {
  const last = names.at(-1) ?? '';
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${last}` : last;
  return `set ${list} where the app reads ${names.length > 1 ? 'them' : 'it'}`;
}

/** Names a variable whose line in a dotenv file holds no value; the app may still get one elsewhere. */
function lacksValueNotice(name: string, file: string): string {
  return `  ${name} has no value in ${escapeName(file)}: its line is empty or commented out, and was left as it is. Set it there unless the app gets the value elsewhere.`;
}

/** Says why no dotenv file received the variables, and names them for the developer to set. */
function unwrittenVariablesLine(declaration: EnvFileDeclaration, names: readonly string[]): string {
  const reason =
    declaration.kind === 'absent'
      ? `${CONFIG_MODULE} loads no dotenv file (no envFilePath)`
      : declaration.kind === 'paths'
        ? `${CONFIG_MODULE} loads no dotenv file but .env.test, which is for tests`
        : `The CLI cannot tell which dotenv file ${CONFIG_MODULE} loads`;
  return `  ${reason}; ${setWhereRead(names)}.`;
}

/**
 * The environment variables each mail provider's printed options read, with the
 * local value `setu add mail` writes.
 *
 * SMTP without a host sends to localhost, and SendGrid refuses every send
 * without an API key (mail-plugin's providers). SES has none: with `{}` the
 * AWS SDK resolves `AWS_REGION` and credentials from its own default chain, and
 * an empty `AWS_REGION=` written here would only shadow that.
 */
export const MAIL_ENV: Readonly<Record<string, readonly EnvVariable[]>> = {
  smtp: [
    {
      name: 'SMTP_HOST',
      develop: '127.0.0.1',
      description: 'SMTP_HOST is the server MailPlugin sends through.',
    },
    {
      name: 'SMTP_PORT',
      develop: '1025',
      description:
        'SMTP_PORT is that server port: 1025 for the local Mailpit; 587 (STARTTLS) or 465 (secure: true) for a real server.',
    },
  ],
  sendgrid: [
    {
      name: 'SENDGRID_API_KEY',
      develop: '',
      description:
        'SENDGRID_API_KEY is required: the SendGrid provider refuses every send without it. MailPlugin refuses to start while it is empty.',
    },
  ],
};

/** The sender a registration falls back to; `example.com` is reserved, so it reaches nobody. */
const MAIL_FROM_PLACEHOLDER = 'no-reply@example.com';

/** The sender every mail registration reads, for each message that names none of its own. */
const MAIL_FROM: EnvVariable = {
  name: 'MAIL_FROM',
  develop: MAIL_FROM_PLACEHOLDER,
  description:
    'MAIL_FROM is the sender of every message that names none. Set your own address before production.',
};

/**
 * The local SMTP catcher `setu add mail --provider smtp` puts in Compose: mail
 * the app sends locally lands in Mailpit's inbox (port 8025) instead of failing,
 * so the `mail` health indicator and the generated `/health` test stay up.
 */
export const MAILPIT_BACKING: { readonly name: string; readonly compose: ComposeBacking } = {
  name: 'mailpit',
  compose: {
    services: `  mailpit:
    image: axllent/mailpit:v1.27
    ports:
      - '127.0.0.1:\${SMTP_PORT:-1025}:1025'
      - '127.0.0.1:\${MAILPIT_UI_PORT:-8025}:8025'
`,
    dependsOn: ['mailpit'],
    condition: 'service_started',
    memberEnv: { SMTP_HOST: 'mailpit', SMTP_PORT: '1025' },
  },
};

/**
 * The dotenv file a project's variables go in, by {@linkcode localDotenvPath}.
 *
 * @param configText - The configuration, or undefined for a project without one
 * @returns The file, `.env` without a configuration, or undefined when the
 *   configuration loads none, loads `.env.test` alone, or names it in a form
 *   the CLI cannot read
 */
async function dotenvFile(configText: string | undefined): Promise<string | undefined> {
  if (configText === undefined) return '.env';
  const declaration = await envFileDeclaration(configText, CONFIG_MODULE);
  return declaration.kind === 'paths' ? localDotenvPath(declaration.paths) : undefined;
}

/**
 * Plans the README section `setu new --broker` writes about the local Compose
 * services, before `## Run`: without it a fresh clone's `start:dev` meets a
 * backend nothing told the developer to start. Extends a README edit already
 * planned this run, and leaves a README that has the section alone.
 *
 * @param lead - The section's opening sentence, when not the transport one
 * @returns `false` after reporting an unreadable README, otherwise `true`
 */
async function planLocalServicesReadme(
  deps: AddCommandDependencies,
  dir: string,
  edits: { path: string; contents: string; secret?: boolean }[],
  lead?: string,
): Promise<boolean> {
  const readmePath = joinPath(dir, 'README.md');
  const readme = await readProjectText(deps, readmePath, 'README.md');
  if (readme === null) return false;
  const pending = edits.find((edit) => edit.path === readmePath);
  // The writer gives a file with Windows line ends its own ends back.
  const base = (pending?.contents ?? readme)?.replaceAll('\r\n', '\n');
  if (base === undefined || base.includes(`\n${LOCAL_TRANSPORT_HEADING}\n`)) return true;
  const configText = await readProjectText(deps, joinPath(dir, CONFIG_MODULE), CONFIG_MODULE);
  if (configText === null) return false;
  const envFile = await dotenvFile(configText);
  const example = envFile === undefined ? undefined : joinPath(dir, `${envFile}.example`);
  const tracked =
    example !== undefined &&
    (edits.some((edit) => edit.path === example) ||
      (await findExisting(deps.fs, [{ path: example, contents: '' }])).length > 0);
  const section = renderLocalTransportSection('', tracked ? envFile : undefined, lead);
  const at = base.indexOf('\n## Run\n');
  if (at < 0) {
    deps.log(`  README.md has no "## Run" section; add this one before it:${section}`);
    return true;
  }
  const contents = `${base.slice(0, at + 1)}${section.slice(1)}\n${base.slice(at + 1)}`;
  if (pending === undefined) edits.push({ path: readmePath, contents });
  else edits.splice(edits.indexOf(pending), 1, { path: readmePath, contents });
  deps.log(`  README.md gains the ${LOCAL_TRANSPORT_HEADING.slice(3)} section.`);
  return true;
}

/**
 * Plans the README lines that tell a fresh clone to copy the dotenv file and set
 * a secret this run gave the project. A README without an "After cloning"
 * section, or one naming the variable already, is left alone.
 *
 * @param envFile - The dotenv file the secret is in
 * @param secrets - The secrets the project now needs
 * @returns `false` after reporting an unreadable README, otherwise `true`
 */
async function planCloneReadme(
  deps: AddCommandDependencies,
  dir: string,
  edits: { path: string; contents: string; secret?: boolean }[],
  envFile: string,
  secrets: readonly string[],
): Promise<boolean> {
  const path = joinPath(dir, 'README.md');
  const readme = await readProjectText(deps, path, 'README.md');
  if (readme === null) return false;
  const pending = edits.find((edit) => edit.path === path);
  // The writer gives a file with Windows line ends its own ends back.
  const base = (pending?.contents ?? readme)?.replaceAll('\r\n', '\n');
  const missing = secrets.filter((name) => base?.includes(`\`${name}\``) === false);
  const at = base?.indexOf(`\n${AFTER_CLONING_HEADING}\n`) ?? -1;
  if (base === undefined || at < 0 || missing.length === 0) return true;
  const next = base.indexOf('\n## ', at + 1);
  const end = next < 0 ? base.length : next;
  const paragraphs = cloneEnvText(envFile, missing).split('\n\n');
  // A project with a dotenv file already says how to copy it.
  const text = base.includes(`Copy \`${envFile}.example\``) ? paragraphs.slice(1) : paragraphs;
  const contents = `${base.slice(0, end).trimEnd()}\n\n${text.join('\n\n')}\n${base.slice(end)}`;
  if (pending !== undefined) edits.splice(edits.indexOf(pending), 1);
  edits.push({ path, contents });
  return true;
}

/**
 * Lists commands to run before the first deploy in the README's "Deploy" section,
 * above `npm run deploy`. A README without the section, or with the commands, is left alone.
 *
 * @returns `false` after reporting an unreadable README, otherwise `true`
 */
async function planDeployReadme(
  deps: AddCommandDependencies,
  dir: string,
  edits: { path: string; contents: string; secret?: boolean }[],
  commands: readonly string[],
): Promise<boolean> {
  const path = joinPath(dir, 'README.md');
  const readme = await readProjectText(deps, path, 'README.md');
  if (readme === null) return false;
  const pending = edits.find((edit) => edit.path === path);
  // The writer gives a file with Windows line ends its own ends back.
  const base = (pending?.contents ?? readme)?.replaceAll('\r\n', '\n');
  const missing = commands.filter((command) => base?.includes(command) === false);
  const at = base?.indexOf('\n```bash\nnpm run deploy\n', base.indexOf('\n## Deploy\n')) ?? -1;
  if (base === undefined || !base.includes('\n## Deploy\n') || at < 0 || missing.length === 0)
    return true;
  const contents = `${base.slice(0, at)}\n\`\`\`bash\n${missing.join('\n')}\n\`\`\`\n${base.slice(at)}`;
  if (pending !== undefined) edits.splice(edits.indexOf(pending), 1);
  edits.push({ path, contents });
  return true;
}

/** The README lead for services the app checks rather than a transport it connects at registration. */
const BACKING_SERVICES_LEAD =
  'Start these before the application: `/health` reports each one down until it is listening, and a plugin that connects at startup fails `start` without its service.';

/**
 * Plans a local backing service in `docker/compose.yaml`: creates the file when
 * it is absent, otherwise adds the service an existing file lacks, and prints
 * how to start it. A file with no `services:` section gets the block printed.
 *
 * @param readme - Write the README "Local transport services" section too; the
 *   mail caller passes whether this run wrote the registration the section
 *   claims, every other caller passes `true`
 * @param batchBackings - The other backings the whole batch selected; a file
 *   this call creates carries them all, as the broker path's does
 * @returns `false` after reporting an unreadable Compose file, otherwise `true`
 */
async function planComposeService(
  deps: AddCommandDependencies,
  dir: string,
  edits: { path: string; contents: string; secret?: boolean }[],
  createOnlyPaths: Set<string>,
  backing: { readonly name: string; readonly compose: ComposeBacking },
  sentence: string,
  readme: boolean,
  batchBackings?: readonly ComposeSelection[],
): Promise<boolean> {
  const start = `docker compose -f ${BROKER_COMPOSE_FILE} up -d ${backing.compose.dependsOn.join(' ')}`;
  const composePath = joinPath(dir, BROKER_COMPOSE_FILE);
  const pending = edits.find((edit) => edit.path === composePath);
  const existing =
    pending?.contents ?? (await readProjectText(deps, composePath, BROKER_COMPOSE_FILE));
  if (existing === null) return false;
  if (readme && !(await planLocalServicesReadme(deps, dir, edits, BACKING_SERVICES_LEAD)))
    return false;
  const projectName = await projectComposeName(deps.fs, dir);
  if (existing === undefined) {
    for (const file of brokerComposeFiles([backing, ...(batchBackings ?? [])], projectName)) {
      const path = joinPath(dir, file.path);
      createOnlyPaths.add(path);
      edits.push({ path, contents: file.contents });
    }
    deps.log(`  ${sentence} Start it: ${start}`);
    return true;
  }
  const missing = missingComposeServices(existing, backing);
  const nameLine = missingComposeName(existing, projectName);
  if (missing === undefined && nameLine === undefined) {
    deps.log(`  ${sentence} Start it: ${start}`);
    return true;
  }
  if (nameLine !== undefined) {
    deps.log(
      `  ${BROKER_COMPOSE_FILE} shows no top-level name: line; unless it names its project another way, add this near the top, and keep the rest:`,
    );
    deps.log(nameLine);
  }
  const extended = withComposeServices(existing, backing);
  if (extended !== undefined) {
    if (pending !== undefined) edits.splice(edits.indexOf(pending), 1);
    edits.push({ path: composePath, contents: extended });
    deps.log(`  ${BROKER_COMPOSE_FILE} gains the ${backing.name} service.`);
  } else if (missing !== undefined) {
    deps.log(
      `  ${BROKER_COMPOSE_FILE} exists and has no ${backing.name} service; add this under services: and keep the rest:`,
    );
    for (const line of missing.split('\n')) deps.log(line);
    deps.log(`  ${sentence} After adding that service, start it: ${start}`);
    return true;
  }
  deps.log(`  ${sentence} Start it: ${start}`);
  return true;
}

/** One environment read on one line, for a printed registration. */
function inlineEnvRead(runtime: TargetRuntime, variable: string, fallback: string): string {
  return workspaceProfile(runtime)
    .envRead(variable, fallback)
    .replace(/\s*\n\s*/g, ' ');
}

/** The options that give a mail registration its sender. */
function mailSenderOption(runtime: TargetRuntime): string {
  return `defaults: { from: ${inlineEnvRead(runtime, MAIL_FROM.name, MAIL_FROM_PLACEHOLDER)} }`;
}

/** The folder `setu add storage --provider local` keeps files in. */
const LOCAL_STORAGE_FOLDER = 'uploads';

/** The environment variables each cloud storage provider's printed options read. */
export const STORAGE_ENV: Readonly<Record<string, readonly EnvVariable[]>> = (() => {
  const bucket: EnvVariable = {
    name: 'STORAGE_BUCKET',
    develop: '',
    description: 'STORAGE_BUCKET is required: the bucket StoragePlugin keeps files in.',
  };
  const region = (description: string): EnvVariable => ({
    name: 'STORAGE_REGION',
    develop: '',
    description,
  });
  return {
    s3: [
      bucket,
      region('STORAGE_REGION is required: the AWS region of the bucket, such as us-east-1.'),
    ],
    b2: [bucket, region('STORAGE_REGION is required: the Backblaze region, such as us-west-004.')],
    gcs: [bucket],
    azure: [
      {
        name: 'STORAGE_CONTAINER',
        develop: '',
        description: 'STORAGE_CONTAINER is required: the container StoragePlugin keeps files in.',
      },
      {
        name: 'AZURE_STORAGE_CONNECTION_STRING',
        develop: '',
        description:
          'AZURE_STORAGE_CONNECTION_STRING is required: the storage account, from the Azure portal.',
      },
    ],
  };
})();

/** The whole `StoragePlugin` call for a provider. */
function storageRegistration(arm: string, runtime: TargetRuntime): string {
  const read = (name: string): string => inlineEnvRead(runtime, name, '');
  const bucket = `bucket: ${read('STORAGE_BUCKET')}`;
  const options: Readonly<Record<string, string>> = {
    local: `{ rootDir: './${LOCAL_STORAGE_FOLDER}' }`,
    s3: `{ ${bucket}, region: ${read('STORAGE_REGION')} }`,
    b2: `{ ${bucket}, region: ${read('STORAGE_REGION')} }`,
    gcs: `{ ${bucket} }`,
    azure: `{ containerName: ${read('STORAGE_CONTAINER')}, connectionString: ${read('AZURE_STORAGE_CONNECTION_STRING')} }`,
  };
  return options[arm] === undefined
    ? `StoragePlugin({ provider: '${arm}' })`
    : `StoragePlugin({ provider: '${arm}', options: ${options[arm]} })`;
}

/**
 * The file `setu add audit --storage file` keeps the trail in. A name without `./`, so
 * that on Deno the plugin needs write permission for this file only, not its folder.
 */
const AUDIT_FILE = 'audit.log';

/** The whole `AuditPlugin` call for a storage. */
function auditRegistration(arm: string): string {
  const options = arm === 'file' ? `, options: { path: '${AUDIT_FILE}' }` : '';
  return `AuditPlugin({ storage: '${arm}'${options} })`;
}

/** What to know before keeping an audit trail in a storage. */
const AUDIT_NOTES: Readonly<Record<string, string>> = {
  log: "  storage: 'log' writes each entry to the app's log, not to a table you can query.",
  memory: "  storage: 'memory' loses the audit trail when the app restarts.",
  file: `  Entries are kept in ./${AUDIT_FILE}, on this machine only: replicas do not share it.`,
};

/** The audit storages the command does not write. */
const AUDIT_OWN_CODE =
  "  To keep entries in a table, use storage: 'database' or a store of your own. Both need code you write: see the audit-plugin README.";

/** What to know before keeping files with a provider. */
const STORAGE_NOTES: Readonly<Record<string, string>> = {
  memory:
    "  provider: 'memory' loses every file when the app restarts. Keep files with setu add storage --provider local, s3, b2, gcs or azure.",
  local: `  Files are kept in ./${LOCAL_STORAGE_FOLDER}, on this machine only: replicas do not share it, and signed links need a cloud provider.`,
  s3: '  Credentials come from the AWS default chain: AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, a profile, or a role.',
  b2: '  Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY to a Backblaze application key.',
  gcs: '  Credentials come from the Google default chain: GOOGLE_APPLICATION_CREDENTIALS, or the service account the app runs as.',
};

/**
 * Whether the project's backplane call works on the plugin's own topic. Another
 * topic would cut the instances already running off from the new ones.
 */
function keepsDefaultTopic(bare: string, config: string): boolean {
  if (bare !== 'realtime-backplane-plugin') return false;
  const call = /\bRealtimeBackplanePlugin\(\s*\{([^}]*)\}/.exec(config)?.[1] ?? '';
  return (
    !/\btopic\b/.test(call) &&
    (/\btransport:\s*['"]messaging['"]/.test(call) ||
      (/\btransport:\s*['"]redis['"]/.test(call) && /\b(?:url|client)\b/.test(call)))
  );
}

/** Whether the configuration's audit registration names another file than the CLI's. */
function auditsElsewhere(config: string | undefined): boolean {
  if (config === undefined) return false;
  const options =
    providerCallArguments(config, 'audit-plugin', 'AuditPlugin')[0] ??
    starterOptionValue(config, 'audit') ??
    '';
  const path = /\bpath\s*:\s*([^\s,}]+)/.exec(options)?.[1];
  return path !== undefined && path.slice(1, -1).replace(/^\.\//, '') !== AUDIT_FILE;
}

/** Whether the configuration keeps local files in another folder than the CLI's. */
function storesElsewhere(config: string | undefined): boolean {
  return (
    config !== undefined &&
    /\brootDir\b/.test(config) &&
    !new RegExp(`\\brootDir:\\s*['"](?:\\./)?${LOCAL_STORAGE_FOLDER}/?['"]`).test(config)
  );
}

/** The whole `MailPlugin` call for a provider. */
function mailRegistration(arm: string, runtime: TargetRuntime): string {
  const options: Readonly<Record<string, string>> = {
    smtp: `{ host: ${inlineEnvRead(runtime, 'SMTP_HOST', '127.0.0.1')}, port: Number(${inlineEnvRead(runtime, 'SMTP_PORT', '1025')}) }`,
    sendgrid: `{ apiKey: ${inlineEnvRead(runtime, 'SENDGRID_API_KEY', '')} }`,
    ses: '{}',
  };
  const own = options[arm] === undefined ? '' : `, options: ${options[arm]}`;
  return `MailPlugin({ provider: '${arm}'${own}, ${mailSenderOption(runtime)} })`;
}

/**
 * The options of the configuration's mail registration: its direct call's, or a
 * starter's `mail` arm.
 *
 * @param source - The configuration source
 * @returns The options text, or `undefined` when nothing registers the plugin
 */
function mailOptions(source: string): string | undefined {
  const calls = providerCallArguments(source, 'mail-plugin', 'MailPlugin');
  if (calls.length > 0) return calls[0];
  return composingStarter(source)?.arms.has('mail-plugin') === true
    ? starterOptionValue(source, 'mail')
    : undefined;
}

/**
 * Whether a mail registration certainly has no sender. Options the CLI cannot
 * read may name one, so they answer `false`.
 *
 * @param options - The registration's options text
 * @returns `true` when neither `defaults` nor its `from` is there
 */
function lacksMailSender(options: string): boolean {
  if (options.trim() === '') return true;
  const entries = starterLiteralEntries(options.trim());
  if (entries === undefined) return false;
  const defaults = entries.find(([key]) => key === 'defaults');
  if (defaults === undefined) return true;
  const inner = starterLiteralEntries(defaults[1]);
  return inner !== undefined && !inner.some(([key]) => key === 'from');
}

function backendRegistration(
  bare: string,
  arm: string,
  runtime: TargetRuntime,
): string | undefined {
  if (bare === 'mail-plugin') return mailRegistration(arm, runtime);
  if (bare === 'storage-plugin') return storageRegistration(arm, runtime);
  if (bare === 'audit-plugin') return auditRegistration(arm);
  if (bare === 'database-plugin') {
    const options: Readonly<Record<string, string>> = {
      drizzle: '{ drizzleInstance, drizzleTables }',
      prisma: '{ prismaClient }',
      mongodb: '{ url: databaseUrl, collections: {} }',
      dynamodb: '{ region, entities: {} }',
      cosmos: '{ endpoint, key, database, containers: {} }',
      bigtable: '{ projectId, instance, apiEndpoint, tables: {} }',
    };
    if (options[arm]) return `DatabasePlugin({ type: '${arm}', options: ${options[arm]} })`;
  }
  if (bare === 'vector-store-plugin' && arm !== 'memory')
    return `VectorStorePlugin({ adapter: ${VECTOR_STORE_FACTORY}(), collections: [{ name: 'documents', dimensions: 768 }] })`;
  return undefined;
}

/**
 * The websocket registration the CLI builds whole: connection bounds a
 * realtime server needs, none of them application-owned.
 */
const WEBSOCKET_CONNECTION_CALL =
  'WebSocketPlugin({ maxConnections: 1_000, heartbeatMs: 30_000, idleTimeoutMs: 75_000 })';

/**
 * The transactional store option an idempotency registration beside agent-runs
 * carries: a run definition with `transactionalTools` needs it, and database-plugin
 * provides the store it names.
 */
const TRANSACTIONAL_STORE_OPTION =
  'transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }';

/** Printed with the transactional store: the application starts only once its table exists. */
const TRANSACTIONAL_STORE_ENTITY_NOTE =
  '  Before you start, create the table of its `Idempotency` entity: ' +
  siteUrl('docs/database-stores/#tier-c-idempotency-store');

/** The transactional idempotency registration, as one whole call. */
const TRANSACTIONAL_IDEMPOTENCY_CALL = `IdempotencyPlugin({ ${TRANSACTIONAL_STORE_OPTION} })`;

/** The backplane transport that runs on the project's message broker. */
const MESSAGING_BACKPLANE_OPTIONS = "{ transport: 'messaging' }";

/** The realtime backplane registration `--backplane messaging` selects. */
function messagingBackplaneCall(projectName: string): string {
  return `RealtimeBackplanePlugin({ transport: 'messaging', topic: '${realtimeTopic(projectName)}' })`;
}

/** What to know about the options of a first registration, per package. */
const FIRST_OPTIONS_NOTES: ReadonlyMap<string, readonly string[]> = new Map([
  [
    'feature-flags-plugin',
    [
      '  Replace the example flag with your own: a flag is on when enabled is true, and a flag that is not listed is off.',
      "  To switch flags while the app runs, use provider: 'database', 'launchdarkly' or 'custom'.",
    ],
  ],
  [
    'session-plugin',
    [
      "  The session is kept in the cookie. To keep it on the server, pass store: 'cache', with a cache every replica shares.",
      '  To protect HTML forms with a session token, pass csrf: {}.',
    ],
  ],
  [
    'multi-tenancy-plugin',
    [
      "  resolver: 'header' takes the tenant from the client's x-tenant-id header, so check that the signed-in user belongs to it.",
      "  If HttpSecurityPlugin's cors option lists allowedHeaders, add 'x-tenant-id' to that list.",
    ],
  ],
]);

/**
 * The D1 guidance `add database` prints on Cloudflare Workers, where the
 * database is served from a D1 binding: every driver but the memory one opens
 * a socket connection a Worker does not have.
 */
const WORKERS_DATABASE_GUIDANCE: readonly string[] = [
  '  On Cloudflare Workers, serve the database from D1 (it needs @setu-ts/cloudflare-plugin: setu add cloudflare):',
  "  DatabasePlugin({ type: 'custom', adapter: new D1Adapter(env.DB as ID1Database) })",
  "  import { DatabasePlugin } from '@setu-ts/database-plugin';",
  "  import { D1Adapter, type ID1Database } from '@setu-ts/cloudflare-plugin';",
  '  Uncomment the [[d1_databases]] block in wrangler.toml (binding DB), then manage tables with wrangler d1 migrations create <database> <name> and wrangler d1 migrations apply <database>.',
];

/** The database-plugin import the transactional store factory reads. */
const TRANSACTIONAL_STORE_IMPORT: readonly LocalImport[] = [
  { symbols: ['createDatabaseIdempotencyStore'], from: '@setu-ts/database-plugin' },
];

/**
 * The complete registration `setu add` WRITES for a backend it can build whole:
 * the call inserted into a non-starter config, and — through
 * {@linkcode callArgumentText} — the option value a full-stack starter arm
 * carries.
 *
 * Only what the CLI can render without an application-owned value: SendGrid
 * stays printed because an empty `SENDGRID_API_KEY` stops the app at startup,
 * the database's credential arms name identifiers only the project has, and
 * the vector store's dimensions are the application's, given as `--dimensions`. Telemetry is
 * never a starter arm value: the starter registers it already.
 *
 * @param bare - Bare package name of the provider
 * @param arm - The selected backend arm
 * @param runtime - The project's target runtime
 * @returns The whole call, or `undefined` when this backend stays printed
 */
function backendCallRegistration(
  bare: string,
  arm: string,
  runtime: TargetRuntime,
): string | undefined {
  if (bare === 'mail-plugin' && arm !== 'sendgrid') return backendRegistration(bare, arm, runtime);
  // A cloud provider stays printed: without its bucket the app does not start.
  if (bare === 'storage-plugin' && STORAGE_ENV[arm] === undefined)
    return backendRegistration(bare, arm, runtime);
  if (bare === 'audit-plugin') return auditRegistration(arm);
  if (bare === 'database-plugin' && arm === 'memory') return "DatabasePlugin({ type: 'memory' })";
  if (bare === 'auth-plugin') return 'AuthPlugin({ jwt: {}, rbac: { roles: {} } })';
  if (bare === 'telemetry-plugin') return TELEMETRY_CALL;
  if (bare === 'websocket-plugin') return WEBSOCKET_CONNECTION_CALL;
  if (bare === 'validation-plugin') return VALIDATION_CALL;
  // The request bound every template carries.
  if (bare === 'http-security-plugin')
    return runtime === 'cloudflare-workers'
      ? `HttpSecurityPlugin({ ${WORKERS_CLIENT_ADDRESS}, requestSize: { maxBodySize: 1_048_576 } })`
      : 'HttpSecurityPlugin({ requestSize: { maxBodySize: 1_048_576 } })';
  // A Worker has no filesystem: its configuration comes from the `env` binding.
  if (bare === 'config-plugin')
    return runtime === 'cloudflare-workers'
      ? 'ConfigPlugin()'
      : `ConfigPlugin({ envFilePath: '${CONFIG_ENV_FILE}', envFileOptional: true })`;
  if (bare === 'session-plugin') return 'SessionPlugin()';
  if (bare === 'di-plugin') return 'DiPlugin()';
  if (bare === 'feature-flags-plugin') return FEATURE_FLAGS_CALL;
  return undefined;
}

/**
 * The ValidationPlugin registration, in the error format the error handler this
 * command adds and every template use, so one application answers in one format.
 */
const VALIDATION_CALL = "ValidationPlugin({ errorFormat: 'rfc9457' })";

/** Probes and the metrics page get no span, as in the microservice template. */
const TELEMETRY_CALL =
  "TelemetryPlugin({ excludePaths: ['/live', '/ready', '/health', '/metrics'] })";

/** The flags are a map in the configuration, so the project switches them by editing it. */
const FEATURE_FLAGS_CALL =
  "FeatureFlagsPlugin({ provider: 'static', options: { flags: { example: { enabled: false } } } })";

/** Packages whose bare call in a project stays as it is on a later `setu add`. */
const KEEPS_BARE_CALL: ReadonlySet<string> = new Set([
  'validation-plugin',
  'openapi-plugin',
  'telemetry-plugin',
]);

/** The dotenv file the ConfigPlugin call `setu add config` writes declares. */
const CONFIG_ENV_FILE = '.env';

/** The middleware line every template that carries `@setu-ts/exceptions` registers. */
const ERROR_HANDLER_CALL =
  "app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0, name: 'error-handler' });";

/** The import {@linkcode ERROR_HANDLER_CALL} reads. */
const ERROR_HANDLER_IMPORT: readonly LocalImport[] = [
  { symbols: ['errorHandler'], from: '@setu-ts/exceptions' },
];

/**
 * Whether a configuration already uses `errorHandler`, or composes through a
 * starter, which adds it itself.
 */
function hasErrorHandler(source: string): boolean {
  return (
    composingStarter(source) !== undefined ||
    referencesIdentifier(maskComments(source) ?? source, 'errorHandler')
  );
}

/**
 * The configuration with the error-handler middleware added before the one
 * statement that registers the generated routes.
 *
 * `@setu-ts/exceptions` ships a middleware rather than a plugin, so no plugin
 * list can hold it.
 *
 * @param source - The configuration source
 * @returns The edited configuration, or `undefined` when the middleware is there
 *   already or the factory is not one the CLI recognises
 */
function withErrorHandler(source: string): string | undefined {
  if (hasErrorHandler(source)) return undefined;
  const merged = mergeConfigImports(source, ERROR_HANDLER_IMPORT);
  if (merged === undefined) return undefined;
  const scope = factoryScope(merged.source);
  if (scope === undefined) return undefined;
  const body = scope.code.slice(scope.start, scope.end);
  const statements = [
    ...body.matchAll(/^[ \t]*(?:await )?register(?:GeneratedRoutes|Modules)\(/gm),
  ];
  if (statements.length !== 1 || !/\bconst app = createApplication\(/.test(body)) return undefined;
  const at = scope.start + statements[0]!.index;
  const indent = /^[ \t]*/.exec(statements[0]![0])![0];
  return (
    merged.lines.map((line) => `${line}\n`).join('') +
    `${merged.source.slice(0, at)}${indent}${ERROR_HANDLER_CALL}\n${merged.source.slice(at)}`
  );
}

/**
 * Prints the error-handler middleware for a configuration the CLI did not edit;
 * nothing when it is there already.
 */
function printErrorHandlerNote(source: string | undefined, log: (message: string) => void): void {
  if (source !== undefined && hasErrorHandler(source)) return;
  log(`  In setu.config.ts, before your routes: ${ERROR_HANDLER_CALL}`);
  log("  Import { errorHandler } from '@setu-ts/exceptions' for it.");
}

/**
 * Whether `setu add` writes this package's whole registration on Cloudflare
 * Workers instead of printing it. The isolate has no threads, no Redis and no
 * socket a Worker can hold open, so the database (D1 serves it), idempotency,
 * messaging and the smtp mail arm stay printed; the sendgrid arm is printed on
 * every runtime, because its empty API key stops the app at registration. The SES mail arm
 * stays printed too: its reachability probe (`GetAccount`) cannot answer
 * without AWS credentials the Worker build does not record, so a written SES
 * registration would report the application unhealthy on `/health`. Telemetry,
 * websocket, mail's log arm and auth with a usable signing secret write the
 * call, exactly as on Node, Deno and Bun.
 *
 * @param bare - Bare package name of the provider
 * @param arm - The selected backend arm
 * @param secretUsable - Whether a dotenv file holds a usable signing secret
 * @returns Whether the registration is written on Workers rather than printed
 */
function workersWritesRegistration(bare: string, arm: string, secretUsable: boolean): boolean {
  if (bare === 'mail-plugin') return arm === 'log';
  if (bare === 'telemetry-plugin' || bare === 'websocket-plugin' || bare === 'audit-plugin')
    return true;
  if (bare === 'auth-plugin' || bare === 'session-plugin') return secretUsable;
  return WORKERS_COMPLETE_CALLS.has(bare);
}

/** Packages whose complete call runs in an isolate as it does everywhere else. */
const WORKERS_COMPLETE_CALLS: ReadonlySet<string> = new Set([
  'http-security-plugin',
  'config-plugin',
  'di-plugin',
  'feature-flags-plugin',
  'validation-plugin',
  'openapi-plugin',
]);

/**
 * The argument text of a rendered call, without the factory and parentheses.
 *
 * @param call - A rendered registration such as `DatabasePlugin({ type: 'memory' })`
 * @returns Its argument text, `''` for a bare call
 */
function callArgumentText(call: string): string {
  return call.slice(call.indexOf('(') + 1, -1);
}

/**
 * The providers whose §3.1 registration is also written as a full-stack starter
 * arm. Telemetry is not one:
 * the starter registers TelemetryPlugin with its defaults either way.
 */
const ARM_WRITABLE: ReadonlySet<string> = new Set([
  'mail-plugin',
  'storage-plugin',
  'audit-plugin',
  'database-plugin',
  'auth-plugin',
  'websocket-plugin',
  'realtime-backplane-plugin',
  'di-plugin',
  'feature-flags-plugin',
]);

/** The flags that select a transport arm. */
const ARM_FLAGS: readonly ('broker' | 'queue' | 'store' | 'lock' | 'backplane')[] = [
  'broker',
  'queue',
  'store',
  'lock',
  'backplane',
];

/** Each backend package's own arm flag, beside the transport flags in {@linkcode ARM_FLAGS}. */
const BACKEND_FLAGS: readonly ('type' | 'provider' | 'adapter' | 'storage')[] = [
  'type',
  'provider',
  'adapter',
  'storage',
];

/** The transport arm each plugin's `--broker`/`--queue`/`--store`/`--lock`/`--backplane` flag selects. */
const ARM_PLUGINS: Readonly<Record<string, string>> = {
  'messaging-plugin': 'messaging',
  'queue-plugin': 'queue',
  'cache-plugin': 'cache',
  'idempotency-plugin': 'idempotency',
  'scheduler-plugin': 'scheduler',
  'realtime-backplane-plugin': 'realtime-backplane',
};

/**
 * The notes a database arm's printed registration carries after it. The
 * Bigtable arm names where `apiEndpoint` comes from on the emulator: an
 * endpoint turns the SDK's client-side metrics off, which need Google
 * credentials the emulator host has none of (bigtable-client, the emulator
 * detection). The DynamoDB and Bigtable arms name the readiness probe they
 * have only once an entity or table exists, because `readinessEntity`
 * defaults to the first entry of `entities`/`tables` and with neither the
 * adapter has no probe. The Drizzle and Prisma arms name where the client
 * belongs: `setu check` cannot classify a `setu.config.ts` that imports a
 * driver and warns (setu.W001), so the client goes in a module of its own.
 *
 * @param arm - The `--type` arm the request selected
 * @returns The lines to print under the registration, in print order
 */
function backendArmNotes(arm: string): readonly string[] {
  if (arm === 'dynamodb')
    return [
      '  With entities: {} empty, /ready has no probe: name readinessEntity or register the first entity.',
    ];
  if (arm === 'bigtable')
    return [
      "  Set apiEndpoint from BIGTABLE_EMULATOR_HOST when it is set (127.0.0.1:8086 for cbtemulator); an endpoint turns the SDK's client-side metrics off, so a project on the emulator does not exit after 60 s on a host without Google credentials.",
      '  With tables: {} empty, /ready has no probe: name readinessEntity or register the first entity.',
    ];
  if (arm === 'drizzle')
    return [
      '  Create the database client and drizzleInstance in a module of their own (for example src/database.ts) and import drizzleInstance into setu.config.ts: setu check cannot read a setu.config.ts that imports a database driver or client package, and warns (setu.W001).',
    ];
  if (arm === 'prisma')
    return [
      '  Create prismaClient in a module of its own (for example src/database.ts) and import it into setu.config.ts: setu check cannot read a setu.config.ts that imports a database driver or client package, and warns (setu.W001).',
    ];
  return [];
}

/**
 * The registration line for a chosen backend: the starter's own option when a
 * composing starter owns the plugin, otherwise the plugin call.
 */
function backendGuidance(
  line: string,
  config: string | undefined,
  bare: string,
  arm: string,
): readonly string[] {
  const owner = config === undefined ? undefined : composingStarter(config)?.arms.get(bare);
  const value = line.slice(line.indexOf('(') + 1, -1);
  const imports = registrationImports(owner === undefined ? line : value, bare).filter(
    (entry) => owner === undefined || !entry.includes(`'@setu-ts/${bare}'`),
  );
  return [
    `  In setu.config.ts: ${owner === undefined ? line : `${owner}: ${value}`}`,
    ...imports,
    ...backendArmNotes(arm),
  ];
}

/**
 * The Drizzle dialects the CLI scaffolds, with the driver the app installs.
 *
 * MySQL is not one of them: register its adapter by hand per the
 * database-plugin README. SQLite goes through the Promise-aware libsql client
 * because the Drizzle adapter refuses synchronous drivers such as
 * `better-sqlite3`.
 */
const DRIZZLE_DIALECTS: Readonly<Record<string, readonly string[]>> = {
  postgresql: ['pg'],
  sqlite: ['@libsql/client'],
};

/**
 * The refusal `--dialect` earns beside the arm it accompanies, or `undefined`
 * when that arm scaffolds the dialect. The Prisma arm has one dialect and says
 * how another is registered by hand; Drizzle names MySQL as not scaffolded yet
 * and every other arm is told what `--dialect` needs.
 *
 * @param arm - The `--type` arm the request selected
 * @param flag - The `--dialect` flag's parsed value
 * @returns The refusal line, or undefined when the dialect applies
 */
function dialectRefusal(
  arm: string,
  flag: string | boolean | readonly string[],
): string | undefined {
  const generic = `--dialect requires database --type drizzle and ${Object.keys(DRIZZLE_DIALECTS).join(' or ')}.`;
  if (typeof flag !== 'string') return generic;
  if (arm === 'prisma') {
    if (flag === 'postgresql') return undefined;
    // Each dialect Prisma 7 serves through a driver adapter names its adapter.
    const adapter =
      flag === 'mysql'
        ? prismaSpec('@prisma/adapter-mariadb')
        : flag === 'sqlite'
          ? `${prismaSpec('@prisma/adapter-better-sqlite3')} (${prismaSpec('@prisma/adapter-libsql')} on Bun)`
          : undefined;
    return `--dialect ${escapeName(flag)} is not available for --type prisma: the Prisma arm scaffolds PostgreSQL only; ${adapter === undefined ? 'see the database-plugin README, Prisma 7 setup.' : `register ${adapter} by hand (database-plugin README, Prisma 7 setup).`}`;
  }
  if (arm !== 'drizzle') return generic;
  if (flag === 'mysql')
    return '--dialect mysql: the CLI does not scaffold MySQL yet; see the database-plugin README, Drizzle on MySQL.';
  return Object.hasOwn(DRIZZLE_DIALECTS, flag) ? undefined : generic;
}

/**
 * The `--type` arms each `--dialect` value scaffolds: the prompt offers only
 * the types that can build the dialect given, and Prisma has the one dialect.
 */
const DIALECT_ARMS: Readonly<Record<string, readonly string[]>> = {
  postgresql: ['drizzle', 'prisma'],
  sqlite: ['drizzle'],
};

/** How guidance names each connected backend. */
const BROKER_LABELS: Readonly<Record<BrokerName, string>> = {
  memory: 'memory',
  redis: 'Redis',
  rabbitmq: 'RabbitMQ',
  nats: 'NATS',
  kafka: 'Kafka',
  pubsub: 'the Pub/Sub emulator',
  'service-bus': 'the Service Bus emulator',
};

/**
 * Where the app reaches a broker: its connection setting, or the AMBIENT
 * emulator host when the SDK reads one, since the connection setting is then
 * the project id. An option-carrying entry (the Service Bus administration
 * string) is not where the app connects, so it never names the target.
 *
 * @param connection - The broker's connection settings
 * @returns The `at …` phrase naming the setting that holds the address
 */
function connectionTarget({ variable, emulator }: TransportConnection): string {
  const ambient = (emulator ?? []).find((entry) => entry.option === undefined);
  return ambient === undefined ? `at ${variable}` : `at ${ambient.variable} (project ${variable})`;
}

/** One `setu add` option that selects one of several values. */
interface AddChoice {
  /** The flag, without dashes. */
  readonly flag: string;
  /** The packages it applies to. */
  readonly packages: readonly string[];
  /** The accepted values, default first. */
  readonly values: () => readonly string[];
  /**
   * A transport backend: refused inside a workspace member (members share the
   * workspace broker) and on Cloudflare Workers, so neither is asked.
   */
  readonly standaloneOnly?: boolean;
  /** Asked only once another choice has this value. */
  readonly after?: { readonly flag: string; readonly value: string };
  /** On Cloudflare Workers only the default applies (the others are refused), so it is not asked. */
  readonly defaultOnWorkers?: boolean;
  /** What the help text says it selects, when not the package names. */
  readonly subject?: string;
  /**
   * A plain flag: the help text shows no value list, and the command line
   * refuses any value for it. The terminal still asks the yes/no question.
   */
  readonly boolean?: true;
}

/**
 * Every `setu add` option with more than one value, in the order a terminal asks.
 *
 * One table for the prompt and the help text. Validation stays with each flag's
 * own reader ({@linkcode BACKEND_PEERS}, {@linkcode DRIZZLE_DIALECTS},
 * `readArmFlag`), and the values come from the same sources, so a prompt can
 * only offer what the command then accepts.
 */
export const ADD_CHOICES: readonly AddChoice[] = [
  ...Object.entries(BACKEND_PEERS).map(([pkg, backend]) => ({
    flag: backend.flag,
    packages: [pkg],
    values: () => Object.keys(backend.arms),
    ...(pkg === 'vector-store-plugin' ? { defaultOnWorkers: true } : {}),
  })),
  {
    flag: 'dialect',
    packages: ['database-plugin'],
    values: () => Object.keys(DRIZZLE_DIALECTS),
    after: { flag: 'type', value: 'drizzle' },
    subject: 'Drizzle schema tooling',
  },
  ...(
    [
      ['broker', ['messaging-plugin']],
      ['queue', ['queue-plugin']],
      ['store', ['cache-plugin', 'idempotency-plugin']],
      ['lock', ['scheduler-plugin']],
      ['backplane', ['realtime-backplane-plugin']],
    ] as const
  ).map(([flag, packages]) => ({
    flag,
    packages,
    values: () => armFlagValues(flag),
    standaloneOnly: true,
  })),
  {
    // `--signed-values` is a plain flag the terminal asks as yes/no, and
    // `--yes` takes the documented default (no) without asking.
    flag: 'signed-values',
    packages: ['auth-plugin'],
    values: () => ['no', 'yes'],
    subject: 'signed password-reset and verification links',
    boolean: true,
  },
];

/**
 * The flags one package's request carries: package-specific flags only where they apply.
 * `--provider` belongs to mail and storage, whose values differ: in one batch the value
 * goes to the package that has it, and the other keeps its default.
 */
function flagsFor(
  flags: Readonly<Record<string, string | boolean | readonly string[]>>,
  bare: string,
  batch: readonly string[],
): Record<string, string | boolean | readonly string[]> {
  return Object.fromEntries(
    Object.entries(flags).filter(
      ([flag, value]) =>
        (ADD_FLAG_PACKAGES[flag] === undefined || ADD_FLAG_PACKAGES[flag]!.includes(bare)) &&
        (backendTakes(bare, flag, value) ||
          !batch.some((other) => other !== bare && backendTakes(other, flag, value))),
    ),
  );
}

/** Whether a backend flag's value names one of a package's own backends. */
function backendTakes(bare: string, flag: string, value: unknown): boolean {
  const backend = Object.hasOwn(BACKEND_PEERS, bare) ? BACKEND_PEERS[bare] : undefined;
  return backend?.flag === flag && typeof value === 'string' && Object.hasOwn(backend.arms, value);
}

/**
 * The values a choice can still take, given the flags already set.
 *
 * A given flag narrows the choice it depends on: `--dialect` leaves the type
 * arms that scaffold the dialect given (PostgreSQL: drizzle and prisma;
 * SQLite: drizzle alone), and `--redis-client` needs every transport backend
 * to be `redis`. Otherwise every value is offered.
 */
function offeredValues(
  choice: AddChoice,
  flags: Readonly<Record<string, string | boolean | readonly string[]>>,
): readonly string[] {
  const needs = ADD_CHOICES.find(
    (other) => other.after?.flag === choice.flag && flags[other.flag] !== undefined,
  );
  if (needs !== undefined) {
    const given = flags[needs.flag];
    if (needs.flag === 'dialect' && typeof given === 'string')
      return DIALECT_ARMS[given] ?? [needs.after!.value];
    return [needs.after!.value];
  }
  if (choice.standaloneOnly === true && flags['redis-client'] !== undefined)
    return choice.values().filter((value) => value === 'redis');
  return choice.values();
}

/**
 * The choices a terminal may ask, in order.
 *
 * A choice asked only after another (`--dialect` after `--type drizzle`) is
 * included when that value is already given or the earlier question offers it;
 * whether it is really asked is decided on the answer.
 */
function openChoices(
  flags: Readonly<Record<string, string | boolean | readonly string[]>>,
  packages: readonly string[],
  standalone: boolean,
  workers: boolean,
): { readonly choice: AddChoice; readonly listed: readonly string[] }[] {
  const open: { readonly choice: AddChoice; readonly listed: readonly string[] }[] = [];
  for (const choice of ADD_CHOICES) {
    if (flags[choice.flag] !== undefined) continue;
    const listed = packages.filter((pkg) => choice.packages.includes(pkg));
    if (listed.length === 0) continue;
    // One flag gives one answer: beside mail, storage keeps its default.
    if (open.some((earlier) => earlier.choice.flag === choice.flag)) continue;
    if (choice.standaloneOnly === true && !standalone) continue;
    if (choice.defaultOnWorkers === true && workers) continue;
    if (offeredValues(choice, flags).length === 0) continue;
    const after = choice.after;
    if (
      after !== undefined &&
      flags[after.flag] !== after.value &&
      !open.some(
        (earlier) =>
          earlier.choice.flag === after.flag &&
          offeredValues(earlier.choice, flags).includes(after.value),
      )
    )
      continue;
    open.push({ choice, listed });
  }
  return open;
}

/** The most answer combinations {@linkcode askOpenChoices} dry-runs; past it, only the first. */
const MAX_PREFLIGHT_COMBINATIONS = 32;

/**
 * Whether the project has a plugin another one needs: it is installed, is added by this
 * same batch, or is registered by the starter the config composes through, without the
 * package sitting in the manifest. A starter arm counts unless the options leave it off:
 * a gated one by not setting it, any other one by `false`.
 *
 * @param fs - The filesystem
 * @param dir - The project directory
 * @param config - The source of `setu.config.ts`, when the project has one
 * @param batch - The packages this command adds
 * @param needed - The package looked for
 * @returns `true` when the project has it, or gets it from this batch
 */
async function hasProvider(
  fs: AddCommandDependencies['fs'],
  dir: string,
  config: string | undefined,
  batch: readonly string[],
  needed: string,
): Promise<boolean> {
  if (batch.includes(needed)) return true;
  const arm = config === undefined ? undefined : composingStarter(config)?.arms.get(needed);
  if (config !== undefined && arm !== undefined) {
    if (GATED_STARTER_ARMS.has(needed)) {
      if (starterArmSet(config, arm) !== false) return true;
    } else return starterOptionValue(config, arm) !== 'false';
  }
  return (await detectPlugins(fs, dir)).has(needed);
}

/** The packages that must be registered below another one of the same command. */
const ADDED_AFTER: Readonly<Record<string, string>> = {
  'agent-runs-plugin': 'database-plugin',
  'audit-plugin': 'logger-plugin',
};

/** Moves a package in front of the one that needs it; every other place is kept. */
function inRegistrationOrder(packages: readonly string[]): string[] {
  const ordered = [...packages];
  for (const [bare, needed] of Object.entries(ADDED_AFTER)) {
    const from = ordered.indexOf(needed);
    const to = ordered.indexOf(bare);
    if (to >= 0 && from > to) ordered.splice(to, 0, ...ordered.splice(from, 1));
  }
  return ordered;
}

/**
 * The project as it will be once the planned files are written, so each package of a dry run
 * is planned over the ones before it, as the real run writes them.
 */
function withPlannedFiles(
  fs: AddCommandDependencies['fs'],
  planned: ReadonlyMap<string, string>,
): AddCommandDependencies['fs'] {
  const bytes = (path: string): Uint8Array | undefined => {
    const contents = planned.get(path);
    return contents === undefined ? undefined : new TextEncoder().encode(contents);
  };
  const { readRegularFile } = fs as ICliFileSystem;
  const overlay: Partial<ICliFileSystem> = {
    readFile: async (path) => bytes(path) ?? (await fs.readFile(path)),
    ...(readRegularFile === undefined
      ? {}
      : {
          readRegularFile: async (path, maxBytes) =>
            bytes(path) ?? (await readRegularFile.call(fs, path, maxBytes)),
        }),
    stat: async (path) => {
      const size = bytes(path)?.byteLength;
      if (size === undefined) return await fs.stat(path);
      return { isFile: true, isDirectory: false, size };
    },
  };
  return new Proxy(fs, {
    get(target, key) {
      if (Object.hasOwn(overlay, key)) return Reflect.get(overlay, key);
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * Asks, in a terminal, for every choice the selected packages leave open.
 *
 * Nothing is asked with `--yes`, without a prompter (no terminal), or for a flag
 * already given. A transport backend is not asked in a workspace member (members
 * take the workspace broker) or on Workers (no wiring), and the vector-store
 * adapter is not asked on Workers, which refuses all but `memory`. A flag several packages
 * share (`--store`) is asked once, naming each. When some combination dry-runs
 * cleanly, a choice whose values narrow to a single one is never asked: the
 * sole value is applied, whether it came from a given flag (`--dialect sqlite`
 * selects `--type drizzle`; `--redis-client` selects `redis` backends), from an
 * answer already given, or from the dry run below.
 *
 * Before asking, every combination of the offered values is dry-run silently,
 * up to {@linkcode MAX_PREFLIGHT_COMBINATIONS}. Nothing is asked when none of
 * them succeeds, so the real run reports the refusal and a question is never
 * followed by a refusal no answer could avoid. Each question offers only the
 * values a successful combination holds, given the answers already made. Past
 * the cap only the first combination (every first value, as Enter would pick)
 * is dry-run: nothing is asked when it fails, and the dry run narrows nothing.
 * `--backplane messaging` is never offered to a project with no message broker.
 * The schema tool the project already uses is offered first for `--type`.
 *
 * @param ownType - The database type the project already uses
 * @returns The flags with the answers added, or `undefined` when the user cancelled
 */
async function askOpenChoices(
  args: ParsedArgs,
  deps: AddCommandDependencies,
  packages: readonly string[],
  ownType?: string,
): Promise<Record<string, string | boolean | readonly string[]> | undefined> {
  const flags: Record<string, string | boolean | readonly string[]> = { ...args.flags };
  const ask = deps.ask;
  if (ask === undefined || args.flags.yes === true || args.flags.y === true) return flags;
  const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  let standalone: boolean;
  let workers: boolean;
  let messageBroker = true;
  try {
    workers = (await detectTargetRuntime(deps.fs, dir)) === 'cloudflare-workers';
    standalone = !workers && (await workspaceMemberOf(deps.fs, dir)) === undefined;
    if (standalone && packages.includes('realtime-backplane-plugin')) {
      // An unreadable config names no broker; the other questions still stand.
      const config = await readExistingText(deps.fs, joinPath(dir, CONFIG_MODULE)).catch(
        () => undefined,
      );
      messageBroker = await hasProvider(deps.fs, dir, config, packages, 'messaging-plugin');
    }
  } catch {
    // The command reports an unreadable project itself; asking first would only delay that.
    return flags;
  }
  const open = openChoices(flags, packages, standalone, workers);
  // Session's remember-me lifetime is a number rather than a value
  // from the table, so it is asked beside the table's own questions. Only
  // lifetimes the project's own `maxAge` allows are offered, so no answer is
  // followed by a refusal the answer could have avoided.
  const rememberValues =
    packages.includes('session-plugin') && flags.remember === undefined && !workers
      ? await rememberOfferings(deps, dir)
      : [];
  // Only the memory adapter takes a length; the adapter is known after the questions below.
  const askDimensions =
    packages.includes('vector-store-plugin') && flags.dimensions === undefined && !workers;
  // Nothing to ask: skip the dry run, which would plan every package twice.
  if (open.length === 0 && rememberValues.length === 0 && !askDimensions) return flags;
  // A plain flag is stored as the boolean the command reads, so the dry run
  // judges the answer the command would really see; a value list keeps the value.
  const stored = (choice: (typeof open)[number]['choice'], value: string): string | boolean =>
    choice.boolean === true ? value === 'yes' : value;
  // Dropped here rather than by the dry run, which narrows nothing past its cap.
  const offered = (choice: AddChoice, given: Parameters<typeof offeredValues>[1]) => {
    const values = offeredValues(choice, given).filter(
      (value) => messageBroker || choice.flag !== 'backplane' || value !== 'messaging',
    );
    return choice.flag === 'type' && ownType !== undefined && values.includes(ownType)
      ? [ownType, ...values.filter((value) => value !== ownType)]
      : values;
  };
  // Every combination of offered values, in offering order, so the first is the
  // one Enter would pick at every prompt. Past the cap only that first one is
  // dry-run (and it narrows nothing), so a wide batch still gets its questions.
  type Flags = Record<string, string | boolean | readonly string[]>;
  const combinations: Flags[] = [];
  let exceededLimit = false;
  const expand = (position: number, combination: Flags): void => {
    if (exceededLimit) return;
    if (position === open.length) {
      if (combinations.length === MAX_PREFLIGHT_COMBINATIONS) exceededLimit = true;
      else combinations.push(combination);
      return;
    }
    const { choice } = open[position]!;
    if (choice.after !== undefined && combination[choice.after.flag] !== choice.after.value) {
      expand(position + 1, combination);
      return;
    }
    for (const value of offered(choice, combination))
      expand(position + 1, { ...combination, [choice.flag]: stored(choice, value) });
  };
  expand(0, { ...flags });
  const tried = exceededLimit ? combinations.slice(0, 1) : combinations;
  const quiet: AddCommandDependencies = { ...deps, log: () => {}, error: () => {} };
  delete (quiet as { ask?: unknown }).ask;
  const clean: Flags[] = [];
  for (const combination of tried) {
    let succeeds = true;
    for (const bare of packages) {
      const preflight = await addOne(
        {
          positionals: [bare],
          flags: { ...flagsFor(combination, bare, packages), 'dry-run': true },
        },
        quiet,
        false,
        undefined,
        undefined,
        packages,
      );
      if (preflight !== EXIT_OK) {
        succeeds = false;
        break;
      }
    }
    if (succeeds) clean.push(combination);
  }
  if (clean.length === 0) return flags;
  const answered: string[] = [];
  for (const { choice, listed } of open) {
    // Judged again on the real answers: `--dialect` is asked only if drizzle was chosen.
    if (choice.after !== undefined && flags[choice.after.flag] !== choice.after.value) continue;
    // Only values some clean combination holds, given the answers already made.
    const reachable = clean.filter((combination) =>
      answered.every((flag) => combination[flag] === flags[flag]),
    );
    const values = offered(choice, flags).filter(
      (value) =>
        exceededLimit ||
        reachable.some((combination) => combination[choice.flag] === stored(choice, value)),
    );
    if (values.length === 0) continue;
    if (values.length === 1) {
      flags[choice.flag] = stored(choice, values[0]!);
      answered.push(choice.flag);
      continue;
    }
    const answer = await ask.select(
      `Choose the ${choice.flag} for ${listed.join(' and ')}`,
      values.map((value) => ({ value, label: value })),
    );
    if (answer.kind === 'cancelled') return undefined;
    if (answer.kind === 'answer') {
      flags[choice.flag] = stored(choice, answer.value);
      answered.push(choice.flag);
    }
  }
  if (rememberValues.length > 0) {
    const answer = await ask.select(
      'Choose the remember lifetime for session-plugin (seconds)',
      rememberValues.map((value) => ({
        value,
        label: value === 'unset' ? 'leave it unset' : `${value} (${rememberLabel(value)})`,
      })),
    );
    if (answer.kind === 'cancelled') return undefined;
    // `unset` leaves the flag off: `--yes` takes the same default.
    if (answer.kind === 'answer' && answer.value !== 'unset') flags.remember = answer.value;
  }
  if (askDimensions && (flags.adapter === undefined || flags.adapter === 'memory')) {
    const answer = await ask.select(
      "Choose the vector length for vector-store-plugin (your embedding model's length)",
      [
        { value: 'skip', label: 'skip (print the registration instead)' },
        { value: '384', label: '384' },
        { value: '768', label: '768' },
        { value: '1536', label: '1536' },
      ],
    );
    if (answer.kind === 'cancelled') return undefined;
    // `skip` leaves the flag off: the memory store is then printed, not wired.
    if (answer.kind === 'answer' && answer.value !== 'skip') flags.dimensions = answer.value;
  }
  return flags;
}

/** The remember-me lifetimes the terminal offers, the default (`unset`) first. */
const REMEMBER_PRESETS: readonly { readonly seconds: number; readonly label: string }[] = [
  { seconds: 86_400, label: '1 day' },
  { seconds: 604_800, label: '7 days' },
  { seconds: 2_592_000, label: '30 days' },
];

/** The words beside one offered lifetime. */
function rememberLabel(seconds: string): string {
  return REMEMBER_PRESETS.find((preset) => String(preset.seconds) === seconds)?.label ?? seconds;
}

/**
 * The remember-me lifetimes the terminal offers for `--remember`, `unset` first.
 *
 * The prompter answers one of a fixed list, so the list is the common
 * remember-me lifetimes at or above a `maxAge` the CLI can read from the
 * project's own configuration — the presets of 7200 or more when it cannot —;
 * `unset` keeps the plugin's behaviour, and the command line still takes any
 * positive whole number of seconds. A project whose `maxAge` outlasts every
 * offered lifetime is not asked at all — the flag is the way to set it there.
 *
 * @param deps - Filesystem and output sinks
 * @param dir - The project directory
 * @returns The offered values, empty when none applies
 */
async function rememberOfferings(
  deps: AddCommandDependencies,
  dir: string,
): Promise<readonly string[]> {
  let config: string | undefined;
  try {
    config = await readExistingText(deps.fs, joinPath(dir, CONFIG_MODULE));
  } catch {
    // A project whose configuration cannot be read keeps the plugin's default.
  }
  // When the parse finishes but cannot confirm `maxAge`, use the plugin's
  // default floor. The interactive list only narrows what `--remember`
  // accepts on the command line.
  const reading =
    config === undefined ? undefined : (await parseAddConfigAst(config)).sessionOptions.maxAge;
  const maxAge = reading?.kind === 'seconds' ? reading.seconds : SESSION_DEFAULT_MAX_AGE_SECONDS;
  const allowed = REMEMBER_PRESETS.filter((preset) => preset.seconds >= maxAge);
  return allowed.length === 0 ? [] : ['unset', ...allowed.map((preset) => String(preset.seconds))];
}

/**
 * The Qdrant client, pinned to the release of the Compose image
 * (`VECTOR_STORE_COMPOSE.qdrant`): the client warns on every start against a
 * server more than one minor version away, so an unpinned install drifts out
 * of range of the image.
 */
const QDRANT_CLIENT_SPEC = '@qdrant/js-client-rest@1.20.0';

function appBackendPackages(bare: string, arm: string, dialect = 'postgresql'): readonly string[] {
  if (bare === 'database-plugin' && arm === 'prisma')
    return [prismaSpec('@prisma/client'), prismaSpec('@prisma/adapter-pg'), 'pg'];
  if (bare === 'database-plugin' && arm === 'drizzle') return DRIZZLE_DIALECTS[dialect] ?? [];
  if (bare === 'vector-store-plugin' && arm === 'qdrant') return [QDRANT_CLIENT_SPEC];
  return bare === 'vector-store-plugin' && arm === 'pgvector' ? ['pg'] : [];
}

/**
 * Whether the code under `src/` names `DatabasePlugin`: a second registration of the same
 * name stops the application at startup.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project directory
 * @returns The answer, or `undefined` when a file could not be read and none of the others does
 */
async function databaseNamedUnderSrc(fs: IFileSystem, dir: string): Promise<boolean | undefined> {
  const { files, complete } = await readProjectSources(fs, dir);
  const named = [...files].some(
    ([path, source]) =>
      // Neither generated file registers the database: one builds its options, and the
      // user:add script opens it for itself.
      path !== DATABASE_CLIENT_PATH &&
      path !== ADD_USER_PATH &&
      /\bDatabasePlugin\b/.test(referenceMask(source) ?? source),
  );
  return named || (complete ? false : undefined);
}

/**
 * Whether `setu add database --type drizzle` can register the database itself:
 * the configuration exists and registers none yet, the writers below can edit it, and
 * no kept `drizzle.config.ts` names another schema. The preview runs the same writers
 * as the edit, so the two cannot disagree.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project directory
 * @param config - The configuration, when it exists
 * @returns Whether the files, the registration and the driver can be written together
 */
async function drizzleRegistrationWritable(
  fs: IFileSystem,
  dir: string,
  config: string | undefined,
): Promise<boolean> {
  if (config === undefined || databaseRegisteredIn(config)) return false;
  if (await frameworkImportsRetargeted(fs, dir)) return false;
  if (await namesOtherDrizzleSchema(fs, dir)) return false;
  const seam: AddSeam = {
    args: DRIZZLE_DATABASE_ARGS,
    imports: DATABASE_OPTIONS_IMPORT,
    files: [],
  };
  const edited =
    composingStarter(config)?.arms.has('database-plugin') === true
      ? withStarterWiring(config, 'database-plugin', seam, undefined, DRIZZLE_DATABASE_ARGS)
      : withPluginWiring(config, 'database-plugin', seam, DRIZZLE_DATABASE_ARGS);
  return edited !== undefined;
}

/** Package-specific flags are validated for the complete request before any write. */
const ADD_FLAG_PACKAGES: Readonly<Record<string, readonly string[]>> = {
  module: ['view-plugin'],
  'plugin-only': ['view-plugin'],
  broker: ['messaging-plugin'],
  queue: ['queue-plugin'],
  store: ['cache-plugin', 'idempotency-plugin'],
  lock: ['scheduler-plugin'],
  backplane: ['realtime-backplane-plugin'],
  'redis-client': [
    'messaging-plugin',
    'queue-plugin',
    'cache-plugin',
    'idempotency-plugin',
    'scheduler-plugin',
    'realtime-backplane-plugin',
  ],
  provider: ['mail-plugin', 'storage-plugin'],
  storage: ['audit-plugin'],
  type: ['database-plugin'],
  adapter: ['vector-store-plugin'],
  dialect: ['database-plugin'],
  // The two account-flow choices, one package each.
  'signed-values': ['auth-plugin'],
  remember: ['session-plugin'],
  dimensions: ['vector-store-plugin'],
  // The ready-made sign-in: one package, and one request.
  'sign-in': ['auth-plugin'],
};

/**
 * The refusal a flag earns beside a package it does not belong to.
 *
 * One wording for both readers of {@linkcode ADD_FLAG_PACKAGES}: the batch
 * dispatcher, which judges the complete request before any write, and `addOne`
 * itself, which a single-package request reaches without that pass.
 *
 * @param flag - The flag name, without dashes
 * @param applicable - The packages it applies to
 * @returns The message for the error sink
 */
function packageFlagRefusal(flag: string, applicable: readonly string[]): string {
  return `--${flag} applies only to setu add ${applicable.map((pkg) => pkg.replace(/-plugin$/, '')).join(' or ')}.`;
}

/**
 * The `maxAge` SessionPlugin falls back to when its call sets none, in seconds —
 * the same default `packages/session-plugin/src/options.ts` resolves.
 */
const SESSION_DEFAULT_MAX_AGE_SECONDS = 7200;

/**
 * The refusal `--remember` earns for a value that is not a positive whole number
 * of seconds, or `undefined` when it is one.
 *
 * The flag is valued, so a bare `--remember` reaches a writer as the boolean
 * `true` (the dispatcher's gate answers that one first) and names the flag rather
 * than guess a lifetime. A negative, fractional or zero value is the same
 * refusal: the plugin requires a positive number of seconds.
 *
 * @param value - The raw `--remember` flag value
 * @returns The message for the error sink, or `undefined`
 */
function rememberRefusal(value: string | boolean | readonly string[]): string | undefined {
  const text = typeof value === 'string' ? value : '';
  const seconds = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(seconds) || seconds <= 0)
    return `--remember needs a positive whole number of seconds; got ${text === '' ? '(nothing)' : escapeName(text)}.`;
  return undefined;
}

/** The longest vector `VectorStorePlugin` accepts, its own `MAX_DIMENSIONS`. */
const MAX_VECTOR_DIMENSIONS = 4096;

/**
 * Why `--dimensions` cannot apply, or `undefined` when it can.
 *
 * @param value - The raw `--dimensions` flag value
 * @param adapter - The vector-store adapter the run selects
 * @returns The message for the error sink, or `undefined`
 */
function dimensionsRefusal(
  value: string | boolean | readonly string[],
  adapter: string,
): string | undefined {
  const text = typeof value === 'string' ? value : '';
  if (!/^[1-9]\d*$/.test(text) || Number(text) > MAX_VECTOR_DIMENSIONS)
    return `--dimensions needs a whole number from 1 to ${MAX_VECTOR_DIMENSIONS}; got ${text === '' ? '(nothing)' : escapeName(text)}.`;
  return adapter === 'memory'
    ? undefined
    : `--dimensions applies only to the memory adapter: set the length of the ${adapter} collections in the registration, which \`setu add vector-store --adapter ${adapter}\` prints.`;
}

/**
 * Whether a starter composes the app and its `session` arm is set: the arm is
 * the developer's own session registration. An arm written as `undefined`,
 * `null` or `false` registers nothing and is not set.
 *
 * @param source - The configuration text, when it has one
 * @returns True when a composing starter's `session` arm is present
 */
function starterSessionArmSet(source: string | undefined): boolean {
  if (source === undefined) return false;
  const arm = composingStarter(source)?.arms.get('session-plugin');
  return arm !== undefined && starterArmSet(source, arm) === true;
}

/**
 * Names a `maxAge` the CLI could not read: the run refuses nothing on it, since
 * SessionPlugin checks the pair at boot.
 *
 * @param log - The line sink
 */
function printMaxAgeUnconfirmed(log: (line: string) => void): void {
  log(
    '  Could not confirm maxAge; rememberMaxAge must be at least maxAge, and SessionPlugin checks it at boot.',
  );
}

/**
 * The line `--remember` prints when the configuration's session registration
 * cannot be confirmed under the direct-only rule.
 *
 * @param rememberSeconds - The remember-me lifetime `--remember` chose
 * @param log - Where guidance goes
 */
function printSessionRememberUnconfirmed(
  rememberSeconds: number,
  log: (line: string) => void,
): void {
  log(
    `  Could not confirm rememberMaxAge in setu.config.ts; check the SessionPlugin registration, and if it does not set rememberMaxAge, add: rememberMaxAge: ${rememberSeconds}.`,
  );
}

/**
 * The line `--remember` prints beside an existing session registration — a
 * starter's `session` arm or a standalone `SessionPlugin` call — that keeps its
 * own options: the key to add inside it, never a whole-arm or whole-call value
 * that would drop the registration's other keys. A value equal to the requested
 * lifetime is left unmentioned; a different one is named and kept; a key written
 * with a value the CLI cannot read is named and kept too, never told to add a
 * duplicate key. A registration the direct-only rule cannot confirm gets the one
 * could-not-confirm line. Shared by the write path, the no-edit re-run and the
 * wiring note, so the lines cannot drift.
 *
 * @param options - The session options fact read from the configuration
 * @param rememberSeconds - The remember-me lifetime `--remember` chose
 * @param inStarterArm - Whether the registration is a starter's `session` arm
 * @param log - Where guidance goes
 */
function printSessionRememberGuidance(
  options: SessionOptionsFact,
  rememberSeconds: number,
  inStarterArm: boolean,
  log: (line: string) => void,
): void {
  if (options.source === 'unconfirmed') {
    printSessionRememberUnconfirmed(rememberSeconds, log);
    return;
  }
  const current = options.rememberMaxAge;
  if (current.kind === 'seconds' && current.seconds === rememberSeconds) return;
  if (current.kind === 'seconds') {
    log(
      `  rememberMaxAge is already ${current.seconds} in setu.config.ts; --remember ${rememberSeconds} was not applied. Change it there.`,
    );
    return;
  }
  if (current.kind === 'present') {
    log(
      `  rememberMaxAge is already set in setu.config.ts and the CLI could not read it; --remember ${rememberSeconds} was not applied. Change it there.`,
    );
    return;
  }
  log(
    inStarterArm
      ? `  Inside its existing session arm, add: rememberMaxAge: ${rememberSeconds}`
      : `  Add rememberMaxAge: ${rememberSeconds} to the existing SessionPlugin call's options in setu.config.ts.`,
  );
}

/**
 * Adds a framework package to the project's manifest. For zero-configuration
 * providers, it also activates the provider in a recognized emitted
 * scaffold, whose `DecoratorPlugin` already receives the ingress barrel.
 * Workspace members receive the selected transport's messaging, queue, cache,
 * scheduler lock and realtime backplane options and their optional clients.
 * Standalone messaging/queue flags select the same transport arms.
 * In npm/Bun Setu workspaces, optional peers are also recorded in the root's
 * dependencies so hoisted framework packages can load them (since 0.11.0).
 *
 * Reports the install command rather than spawning it. That is deliberate:
 * `deno install` refuses third-party packages under 24 hours old under the
 * minimum-dependency-age policy (D1); framework packages are exempt, so the
 * developer needs to SEE the command and its flags rather
 * than watch an opaque subprocess fail. It also keeps this command free of the
 * `run` permission.
 *
 * Several packages are validated first and added in order, stopping after the
 * first failed write. A cancelled question reports the cancellation and
 * exits before applying the planned edits.
 *
 * @since 0.14.1
 * @param args - The parsed arguments after the verb
 * @param deps - Filesystem, working directory, and output sinks
 * @returns `0` on success, `1` on a runtime error or a project refusal, `2` on a usage error, and `130` (SIGINT), `143` (SIGTERM) or `129` (SIGHUP) when interrupted
 */
export async function runAddCommand(
  args: ParsedArgs,
  deps: AddCommandDependencies,
): Promise<number> {
  if (args.flags.help === true || args.flags.h === true || args.positionals.length === 0)
    return addOne(args, deps);
  const packages: string[] = [];
  for (const name of args.positionals) {
    const bare = resolveAddablePackage(name);
    if (bare === undefined) {
      // Keep the dedicated diagnostics guidance from the single-package command.
      if (args.positionals.length === 1) return addOne(args, deps);
      // The same guidance a lone `setu add diagnostics` gives, wherever it is
      // listed: the single-package path checks the target and names its runtime.
      if (name === 'diagnostics' || name === '@setu-ts/diagnostics-plugin')
        return addOne(
          {
            positionals: [name],
            // Only the target: another package's flags would be judged against
            // diagnostics and refused with the wrong message.
            flags: args.flags.dir === undefined ? {} : { dir: args.flags.dir },
          },
          deps,
        );
      const meant = suggestName(name, addableNames());
      deps.error(
        `"${escapeName(name)}" is not a Setu-TS package this command can add.` +
          (meant === undefined ? '' : ` Did you mean \`${meant}\`?`),
      );
      deps.error(`  Available: ${addableNames().join(', ')}`);
      return EXIT_USAGE;
    }
    if (packages.includes(bare)) {
      deps.error(`Duplicate package: @setu-ts/${bare}.`);
      return EXIT_USAGE;
    }
    packages.push(bare);
  }
  packages.splice(0, packages.length, ...inRegistrationOrder(packages));
  for (const [flag, applicable] of Object.entries(ADD_FLAG_PACKAGES)) {
    if (args.flags[flag] !== undefined && !packages.some((pkg) => applicable.includes(pkg))) {
      if (flag === 'module') {
        deps.error('--module applies only to `setu add view`, which writes a controller.');
        return EXIT_USAGE;
      }
      deps.error(packageFlagRefusal(flag, applicable));
      return EXIT_USAGE;
    }
  }
  // `--sign-in` writes the whole ready-made sign-in of ONE project: with a
  // second package the request is a usage error, before anything is read.
  if (args.flags['sign-in'] !== undefined && packages.length > 1) {
    deps.error(packageFlagRefusal('sign-in', ADD_FLAG_PACKAGES['sign-in']!));
    return EXIT_USAGE;
  }
  // A member reached through a link refuses before the write lock is taken: the lock
  // itself is a directory written at the link's target (security audit F2). `--help`
  // has already returned above.
  const refusal = await refuseSymlinkedMember(
    deps.fs,
    deps.logicalCwd,
    stringFlag(args.flags, 'dir'),
    deps.cwd,
    'setu add',
    deps.warnAboutAncestorManifest,
  );
  if (refusal !== undefined) {
    deps.error(refusal);
    return EXIT_ERROR;
  }
  const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  return await runWithProjectLock(deps, dir, args.flags['dry-run'] !== true, 'add', async () => {
    const newer = await newerCliRefusal(deps.fs, [dir], 'add');
    if (newer !== undefined) {
      for (const line of newer) deps.error(line);
      return EXIT_ERROR;
    }
    // Read before any question, so the question lists the project's own tool
    // first, and applied before anything reads the type.
    const ownType =
      packages.includes('database-plugin') && args.flags.type === undefined
        ? await projectDatabaseType(deps.fs, dir)
        : undefined;
    if (ownType?.kind === 'both') {
      deps.error(ownType.refusal);
      return EXIT_ERROR;
    }
    const type = ownType?.kind === 'arm' ? ownType.arm : undefined;
    const selectedFlags = await askOpenChoices(args, deps, packages, type);
    if (selectedFlags === undefined) {
      deps.error('Cancelled; nothing was written.');
      return EXIT_INTERRUPTED;
    }
    if (type !== undefined && selectedFlags.type === undefined) selectedFlags.type = type;
    const requests = packages.map((bare) => ({
      positionals: [bare],
      flags: flagsFor(selectedFlags, bare, packages),
    }));
    return addRequests(args, deps, packages, requests);
  });
}

/**
 * The schema tool a project already uses, for `add database` without `--type`.
 * Nothing on Workers, whose database add prints the D1 guidance, and nothing for
 * a project that cannot be read: `addOne` reports that itself.
 */
async function projectDatabaseType(
  fs: IFileSystem,
  dir: string,
): Promise<ExistingSchemaTool | undefined> {
  try {
    if ((await detectTargetRuntime(fs, dir)) === 'cloudflare-workers') return undefined;
    return await existingSchemaTool(fs, dir);
  } catch {
    return undefined;
  }
}

/** One local Compose backing a batch request selected, as `brokerComposeFiles` reads it. */
type ComposeSelection = { readonly name: string; readonly compose?: ComposeBacking };

/**
 * The Compose backings every request in a batch selects: the transport arms the
 * Redis flags pick, plus the backings the flag paths plan beside them — Mailpit
 * for an smtp registration a Workers project never gets, the vector store's
 * durable adapters, and the PostgreSQL service the database arms' PostgreSQL
 * dialect plans — using the same objects those paths pass to Compose.
 *
 * Best-effort planning, not validation: the dry-run pass has already refused
 * every invalid flag, and each `addOne` validates its own again. The client
 * choice cannot change a backing: the Compose block comes from the broker spec
 * itself, identical on either Redis client. A database request's dialect is
 * the one a kept `drizzle.config.ts` names when it names one, as in `addOne`.
 *
 * @param requests - One parsed request per package, in order
 * @param packages - The bare package names, in order
 * @param runtime - The project's target runtime, when it could be detected
 * @param fs - The filesystem to read the kept config through
 * @param dir - The project directory
 * @returns The selected backings, in request order
 */
async function batchComposeBackings(
  requests: readonly ParsedArgs[],
  packages: readonly string[],
  runtime: TargetRuntime | undefined,
  fs: IFileSystem,
  dir: string,
): Promise<readonly ComposeSelection[]> {
  const specs: ComposeSelection[] = [];
  const select = (backing: ComposeSelection): void => {
    if (!specs.some((found) => found.name === backing.name)) specs.push(backing);
  };
  for (const [index, request] of requests.entries()) {
    const bare = packages[index]!;
    const plugin = ARM_PLUGINS[bare];
    if (plugin !== undefined) {
      for (const flag of ARM_FLAGS) {
        const arm = readArmFlag({ positionals: [], flags: request.flags }, flag, plugin, 'ioredis');
        const spec = arm.ok ? arm.spec : undefined;
        if (spec !== undefined) select(spec);
      }
    }
    if (
      bare === 'mail-plugin' &&
      request.flags['provider'] === 'smtp' &&
      runtime !== 'cloudflare-workers'
    )
      select(MAILPIT_BACKING);
    if (bare === 'vector-store-plugin') {
      const adapter = request.flags['adapter'];
      if (adapter === 'pgvector' || adapter === 'qdrant') select(VECTOR_STORE_COMPOSE[adapter]);
    }
    // Only the PostgreSQL dialect plans a Compose service, like the vector
    // store's durable adapters; a kept SQLite or other config plans none. A
    // kept drizzle.config.ts names the dialect the project runs, so it decides.
    if (bare === 'database-plugin' && runtime !== 'cloudflare-workers') {
      const type = request.flags['type'];
      if (type === 'drizzle' || type === 'prisma') {
        const given = request.flags['dialect'];
        const requested = typeof given === 'string' ? given : 'postgresql';
        const dialect =
          type === 'drizzle' ? ((await existingDrizzleDialect(fs, dir)) ?? requested) : requested;
        if (dialect === 'postgresql') select(POSTGRES_COMPOSE);
      }
    }
  }
  return specs;
}

/** Executes validated package requests beneath one project lock. */
async function addRequests(
  args: ParsedArgs,
  deps: AddCommandDependencies,
  packages: readonly string[],
  requests: readonly ParsedArgs[],
): Promise<number> {
  if (requests.length === 1) {
    deps.log(`@setu-ts/${packages[0]}:`);
    return addOne(requests[0]!, deps);
  }
  const warned = new Set<string>();
  const reportWorkspaceWarnings = (warnings: readonly string[]): void => {
    for (const warning of warnings) {
      if (warned.has(warning)) continue;
      warned.add(warning);
      deps.error(`warning: ${warning}`);
    }
  };
  // One Compose file for the whole batch — the first request that creates it
  // creates it from every selected backing, so a later request finds its
  // service present instead of printing a block to paste.
  const batchDir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  let batchRuntime: TargetRuntime | undefined;
  try {
    batchRuntime = await detectTargetRuntime(deps.fs, batchDir);
  } catch {
    // Each addOne reports an unreadable runtime marker in its own words.
  }
  const backings = await batchComposeBackings(requests, packages, batchRuntime, deps.fs, batchDir);
  const unhintedEnvFiles = new Set<string>();
  // The planning pass cannot note a missing `.env` that no config declares yet:
  // `config` declares it in the write pass, and another package may create it.
  const dotenv = await readExistingText(deps.fs, joinPath(batchDir, '.env')).catch(() => null);
  if (dotenv === undefined) unhintedEnvFiles.add('.env');
  const checked = new Map<string, string>();
  for (const request of requests) {
    const code = await addOne(
      { ...request, flags: { ...request.flags, 'dry-run': true } },
      {
        ...deps,
        fs: withPlannedFiles(deps.fs, checked),
        planned: checked,
        log: () => {},
        error: (line) => deps.error(`@setu-ts/${request.positionals[0]}: ${line}`),
      },
      false,
      () => {},
      backings,
      packages,
      unhintedEnvFiles,
    );
    if (code !== EXIT_OK) return code;
  }
  const added: string[] = [];
  const pinnedDrivers = new Set<string>();
  const shown = new Map<string, string>();
  const run =
    args.flags['dry-run'] === true
      ? { ...deps, fs: withPlannedFiles(deps.fs, shown), planned: shown }
      : deps;
  for (const [index, request] of requests.entries()) {
    deps.log(`@setu-ts/${packages[index]}:`);
    let timeout: ConfigParseTimeoutError | undefined;
    const code = await addOne(
      request,
      run,
      false,
      reportWorkspaceWarnings,
      backings,
      packages,
      unhintedEnvFiles,
      pinnedDrivers,
    ).catch((cause: unknown) => {
      if (!(cause instanceof ConfigParseTimeoutError)) throw cause;
      timeout = cause;
      return EXIT_ERROR;
    });
    if (code !== EXIT_OK) {
      deps.error(
        `added ${added.join(', ') || 'none'}; stopped at ${packages[index]}; ${packages.slice(index + 1).join(', ') || 'none'} not attempted`,
      );
      if (timeout !== undefined) deps.error(timeout.message);
      return code;
    }
    added.push(packages[index]!);
  }
  if (args.flags['dry-run'] !== true) {
    const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
    const runtime = await detectTargetRuntime(deps.fs, dir);
    // A kept drizzle.config.ts decides the driver, as it does for one package.
    const keptDialect =
      runtime === 'cloudflare-workers' ? undefined : await existingDrizzleDialect(deps.fs, dir);
    // A driver the manifest holds, from a request here or an earlier run, is not one to
    // install by hand.
    const section = runtime === 'deno' ? 'imports' : 'dependencies';
    const manifest = readDependencyManifest(
      (await readExistingText(
        deps.fs,
        joinPath(dir, runtime === 'deno' ? 'deno.json' : 'package.json'),
      )) ?? '{}',
      section,
    );
    const held = Object.keys(manifest[section] ?? {});
    const appPackages = [
      ...new Set(
        requests.flatMap((request, index) => {
          const bare = packages[index]!;
          const backend = BACKEND_PEERS[bare];
          const arm = backend === undefined ? '' : request.flags[backend.flag];
          const chosen =
            typeof arm === 'string' ? arm : (Object.keys(backend?.arms ?? {})[0] ?? '');
          const dialect = request.flags.dialect;
          return appBackendPackages(
            bare,
            chosen,
            (chosen === 'drizzle' ? keptDialect : undefined) ??
              (typeof dialect === 'string' ? dialect : undefined),
          );
        }),
      ),
    ].filter((name) => !pinnedDrivers.has(name) && !held.includes(name));
    const manager = await detectPackageManager(deps.fs, dir);
    deps.log('Next:');
    deps.log(`  ${installCommand(runtime, manager, appPackages)}`);
    await reportAgentsHint(deps, dir, runtime, dirArgument(stringFlag(args.flags, 'dir')));
  }
  return EXIT_OK;
}

async function addOne(
  args: ParsedArgs,
  deps: AddCommandDependencies,
  summary = true,
  reportWorkspaceWarnings = (warnings: readonly string[]): void => {
    for (const warning of warnings) deps.error(`warning: ${warning}`);
  },
  /** The Compose backings the whole batch selected; one request's file carries them all. */
  batchBackings?: readonly ComposeSelection[],
  /** Every bare package one batch adds, in order; a lone request carries only itself. */
  batchPackages?: readonly string[],
  /**
   * The dotenv files that get no untrack hint for the rest of a batch: one its
   * planning pass, which runs before any write, found missing, and one already hinted at.
   */
  unhintedEnvFiles?: Set<string>,
  /** Collects the drivers this request writes into the manifest, for the batch's install line. */
  pinnedDrivers?: Set<string>,
): Promise<number> {
  if (args.flags['help'] === true || args.flags['h'] === true) {
    printAddHelp(deps.log);
    return EXIT_OK;
  }

  const requested = args.positionals[0];
  if (requested === undefined || requested === '') {
    deps.error(`Usage: ${PROGRAM_NAME} add <plugin> [--dir <path>]`);
    deps.error(`Run \`${PROGRAM_NAME} add --help\` for the list.`);
    return EXIT_USAGE;
  }

  const diagnostics = requested === 'diagnostics' || requested === '@setu-ts/diagnostics-plugin';
  const bare = diagnostics ? 'diagnostics-plugin' : resolveAddablePackage(requested);
  if (bare === undefined) {
    const meant = suggestName(requested, addableNames());
    deps.error(
      `"${escapeName(requested)}" is not a Setu-TS package this command can add.` +
        (meant === undefined ? '' : ` Did you mean \`${meant}\`?`),
    );
    deps.error(`  Available: ${addableNames().join(', ')}`);
    return EXIT_USAGE;
  }

  const backend = BACKEND_PEERS[bare];
  const backendFlag = backend === undefined ? undefined : args.flags[backend.flag];
  const backendArm =
    typeof backendFlag === 'string' ? backendFlag : (Object.keys(backend?.arms ?? {})[0] ?? '');
  if (
    backend !== undefined &&
    backendFlag !== undefined &&
    (typeof backendFlag !== 'string' || !Object.hasOwn(backend.arms, backendFlag))
  ) {
    deps.error(
      `Unknown --${backend.flag}: ${String(backendFlag)}. Expected ${Object.keys(backend.arms).join(', ')}.`,
    );
    return EXIT_USAGE;
  }
  const dialectFlag = args.flags.dialect;
  const dialectProblem =
    dialectFlag === undefined ? undefined : dialectRefusal(backendArm, dialectFlag);
  if (dialectProblem !== undefined) {
    deps.error(dialectProblem);
    return EXIT_USAGE;
  }
  const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  const specifier = `@setu-ts/${bare}`;

  // A single-package request reaches this function without the batch
  // dispatcher's allowlist pass, so these flags are judged here
  // too — the same wording, and before any write.
  for (const flag of ['signed-values', 'sign-in', 'remember', 'dimensions'] as const) {
    const applicable = ADD_FLAG_PACKAGES[flag]!;
    if (args.flags[flag] !== undefined && !applicable.includes(bare)) {
      deps.error(packageFlagRefusal(flag, applicable));
      return EXIT_USAGE;
    }
  }
  // The ready-made sign-in is its own command: it reads the project and
  // writes the users table, the account module, the seven files of the guide
  // and the wiring, so it runs before any of the planning below.
  if (bare === 'auth-plugin' && args.flags['sign-in'] === true) {
    return runAddSignIn(args, deps);
  }
  // `--remember` is a number of seconds. The dispatcher's gate answers the flag
  // left bare; every other malformed value is refused here, naming the flag.
  const rememberProblem =
    args.flags.remember === undefined ? undefined : rememberRefusal(args.flags.remember);
  if (rememberProblem !== undefined) {
    deps.error(rememberProblem);
    return EXIT_USAGE;
  }
  const rememberSeconds =
    typeof args.flags.remember === 'string' ? Number(args.flags.remember) : undefined;
  const dimensionsProblem =
    args.flags.dimensions === undefined
      ? undefined
      : dimensionsRefusal(args.flags.dimensions, backendArm);
  if (dimensionsProblem !== undefined) {
    deps.error(dimensionsProblem);
    return EXIT_USAGE;
  }
  const dimensions =
    typeof args.flags.dimensions === 'string' ? Number(args.flags.dimensions) : undefined;

  const workspaceMarker = await findWorkspaceMarker(deps.fs, dir);
  if (workspaceMarker !== undefined) {
    deps.error(
      `${escapeName(dir)} is a workspace root (${escapeName(
        workspaceMarker,
      )}); framework packages are pinned in each ` +
        `member, because \`${PROGRAM_NAME} generate\` reads the member's manifest to decide what ` +
        `is installed.`,
    );
    deps.error(`  Run it against a member: ${PROGRAM_NAME} add ${bare} --dir <member directory>`);
    // The project refuses the package at its root: its layout, not the command
    // line, is what is wrong.
    return EXIT_ERROR;
  }

  const configPath = joinPath(dir, CONFIG_MODULE);
  const initialConfig = await readProjectText(deps, configPath, CONFIG_MODULE);
  if (initialConfig === null || configOverCap(initialConfig, configPath, deps)) return EXIT_ERROR;
  const initialAst =
    initialConfig === undefined ? undefined : await parseAddConfigAst(initialConfig);

  let runtime: TargetRuntime;
  try {
    runtime = await detectTargetRuntime(deps.fs, dir);
  } catch (cause) {
    if (!(cause instanceof RuntimeMarkerUnreadableError)) throw cause;
    deps.error(cause.message);
    return EXIT_ERROR;
  }
  if (diagnostics) {
    const runtimeRefusal = devtoolRuntimeRefusal(runtime, 'enable');
    deps.error(
      // Only a runtime the devtool supports gets a command; another is told why,
      // in the devtool's own refusal, rather than sent to one that refuses.
      runtimeRefusal ??
        `\`@setu-ts/diagnostics-plugin\` is installed and wired by \`${cliInvocation(runtime)} devtool enable\`.`,
    );
    // A runtime the devtool refuses is the project refusing the package; the
    // redirect for a runtime it supports is guidance, not a refusal.
    return runtimeRefusal === undefined ? EXIT_USAGE : EXIT_ERROR;
  }
  const moduleFlag = args.flags['module'];
  if (args.flags['plugin-only'] === true && moduleFlag !== undefined) {
    deps.error('--plugin-only cannot be combined with --module.');
    return EXIT_USAGE;
  }
  if (moduleFlag !== undefined && bare !== 'view-plugin') {
    deps.error('--module applies only to `setu add view`, which writes a controller.');
    return EXIT_USAGE;
  }
  if (
    moduleFlag !== undefined &&
    (typeof moduleFlag !== 'string' || !isKebabIdentifier(moduleFlag))
  ) {
    deps.error('Option --module requires a valid module name.');
    return EXIT_USAGE;
  }
  const restriction = RUNTIME_RESTRICTIONS.get(bare);
  if (restriction !== undefined && !restriction.runtimes.includes(runtime)) {
    deps.error(`Cannot add ${specifier} to a ${runtime} project: ${restriction.reason}.`);
    // The project's runtime refuses the package: its answer, not the command
    // line's.
    return EXIT_ERROR;
  }
  if (dimensions !== undefined && runtime === 'cloudflare-workers') {
    deps.error(
      '--dimensions cannot apply on Cloudflare Workers: it registers the memory store, which a Worker loses between requests. Register VectorizeVectorStore instead (setu add vector-store prints how).',
    );
    return EXIT_ERROR;
  }
  if (
    bare === 'vector-store-plugin' &&
    runtime === 'cloudflare-workers' &&
    (backendArm === 'qdrant' || backendArm === 'pgvector')
  ) {
    deps.error(
      `--adapter ${backendArm} cannot apply on Cloudflare Workers: the client module this command writes opens a socket connection. ` +
        "On Workers, pass a Vectorize binding: VectorStorePlugin({ adapter: new VectorizeVectorStore({ index: env.DOCUMENTS_INDEX }), collections: [...] }), with VectorizeVectorStore from '@setu-ts/cloudflare-plugin' (its README's Vectorize section).",
    );
    // The project's runtime refuses the adapter: its answer, not the command
    // line's.
    return EXIT_ERROR;
  }
  if (
    bare === 'agent-runs-plugin' &&
    !(await hasProvider(deps.fs, dir, initialConfig, batchPackages ?? [], 'database-plugin'))
  ) {
    deps.error(
      'Agent runs are stored in the database: run setu add database first, or add both in one call (setu add database agent-runs).',
    );
    return EXIT_ERROR;
  }
  if (
    bare === 'audit-plugin' &&
    backendArm === 'log' &&
    // An existing registration keeps its own storage until one is chosen.
    (args.flags.storage !== undefined ||
      initialConfig === undefined ||
      !factoryCallsProvider(initialConfig, 'audit-plugin', 'AuditPlugin')) &&
    !(await hasProvider(deps.fs, dir, initialConfig, batchPackages ?? [], 'logger-plugin'))
  ) {
    deps.error(
      "storage: 'log' needs LoggerPlugin: run setu add logger first, add both in one call (setu add logger audit), or choose --storage memory or file.",
    );
    return EXIT_ERROR;
  }
  if (bare === 'audit-plugin' && runtime === 'cloudflare-workers' && backendArm === 'file') {
    deps.error(
      '--storage file cannot apply on Cloudflare Workers: a Worker has no disk. Choose log, or a store of your own.',
    );
    return EXIT_ERROR;
  }
  // Every database driver but the memory one opens a socket connection, which
  // a Worker does not have: the database is served from a D1 binding instead.
  if (bare === 'database-plugin' && runtime === 'cloudflare-workers' && backendArm !== 'memory') {
    deps.error(
      `--type ${backendArm} cannot apply on Cloudflare Workers: its driver opens a socket connection. Serve the database from D1 instead (setu add database prints the registration).`,
    );
    return EXIT_ERROR;
  }

  // Update every manifest that exists. Workers projects carry package.json;
  // Deno projects gate plugins through deno.json imports, with package.json
  // also present when the template needs npm build tooling.
  const targets: readonly {
    readonly file: string;
    readonly section: string;
    readonly range: string;
  }[] = [
    { file: 'deno.json', section: 'imports', range: frameworkSpecifier(bare, 'deno') },
    { file: 'deno.jsonc', section: 'imports', range: frameworkSpecifier(bare, 'deno') },
    {
      file: 'package.json',
      section:
        [...ADDABLE.values()].find((entry) => entry.pkg === bare)?.section === 'dev'
          ? 'devDependencies'
          : 'dependencies',
      range: frameworkSpecifier(bare, 'npm'),
    },
  ];

  const edits: { readonly path: string; readonly contents: string; readonly secret?: boolean }[] =
    [];
  const createOnlyPaths = new Set<string>();
  let found = false;
  let alreadyPresent = false;
  const unknownRedisClient = await unknownWorkspaceRedisClient(deps.fs, dir);
  if (unknownRedisClient !== undefined) {
    deps.error(
      `Workspace names unknown redisClient "${escapeName(unknownRedisClient)}". Expected node-redis, or omit it for ioredis.`,
    );
    return EXIT_ERROR;
  }
  const searchDirs = await installSearchDirs(deps.fs, dir);
  if (
    bare === 'react-router-plugin' &&
    (initialConfig === undefined ||
      (composingStarter(initialConfig)?.symbol !== 'createFullStackAppFromConfig' &&
        !factoryCallsProvider(initialConfig, bare, 'ReactRouterPlugin')))
  ) {
    deps.error(
      `React Router requires a full-stack app. Run ${cliInvocation(runtime)} ` +
        (searchDirs.length > 1
          ? 'generate app <name> --template full-stack.'
          : 'new <name> --template full-stack.'),
    );
    return EXIT_ERROR;
  }
  // The decorator plugin is what makes a project class-based (`generatorMode`):
  // installing it into a functional scaffold switches every later `generate`
  // and `setu check` to class-based rules its functional services and
  // controllers fail, and nothing registers the DecoratorPlugin they expect.
  if (
    bare === 'decorator-plugin' &&
    initialConfig !== undefined &&
    /\bregister(?:GeneratedRoutes|Modules)\s*\(/.test(initialConfig) &&
    !new Set(await detectPlugins(deps.fs, dir)).has('decorator-plugin')
  ) {
    deps.error(
      'This project uses the functional style. Installing @setu-ts/decorator-plugin switches ' +
        '`generate` and `setu check` to class-based rules, which its functional services and ' +
        'controllers fail. Start a class-based project instead: ' +
        `${cliInvocation(runtime)} ` +
        (searchDirs.length > 1 ? 'generate app' : 'new') +
        ' <name> --template rest --style class-based (or --template microservice;' +
        ' full-stack has no class-based variant).',
    );
    return EXIT_ERROR;
  }
  let selected: BrokerSpec | undefined;
  let selectedArm: ArmSelector | undefined;
  if (args.flags['redis-client'] !== undefined && searchDirs.length > 1) {
    deps.error(
      '--redis-client cannot apply inside a workspace member: members share the workspace broker and redisClient.',
    );
    // The member's layout refuses the flag, not the command line.
    return EXIT_ERROR;
  }
  const redisRefusal = redisClientRefusal(args, runtime);
  if (redisRefusal !== undefined) {
    deps.error(redisRefusal);
    // An unknown value or a missing Redis arm is the command line's own error
    // (usage) on every runtime; a known value on Workers is the project refusing
    // a Redis client its runtime cannot apply. The value is checked first, so a
    // known value is what reaches the Workers message.
    const known = REDIS_CLIENTS.some((client) => client === args.flags['redis-client']);
    return runtime === 'cloudflare-workers' && known ? EXIT_ERROR : EXIT_USAGE;
  }
  // M131a X88-1: a standalone project's Redis client is inferred from what it
  // already uses — importing the generated nodeRedisClient helper means
  // node-redis, an `ioredis` dependency means ioredis. A project with neither
  // has not chosen yet: `--redis-client` chooses, and ioredis is the default.
  // An explicit `--redis-client` that disagrees with a choice already made is
  // refused, so a project never drifts to a second Redis driver.
  const usesNodeRedis = initialConfig !== undefined && importsNodeRedisHelper(initialConfig);
  const schedulerRedis = bare === 'scheduler-plugin' && args.flags['lock'] === 'redis';
  // These arms scope their Redis keys, or their topic, by the project's name.
  const namesKeys =
    schedulerRedis ||
    (bare === 'idempotency-plugin' && args.flags['store'] === 'redis') ||
    bare === 'realtime-backplane-plugin';
  const manifestSources =
    namesKeys && searchDirs.length === 1 ? new Map<string, string>() : undefined;
  const redisManifest =
    !usesNodeRedis || manifestSources !== undefined
      ? await redisProject(deps.fs, dir, manifestSources)
      : undefined;
  const memberRedis =
    schedulerRedis && searchDirs.length > 1 ? await workspaceMemberOf(deps.fs, dir) : undefined;
  const inferredClient: RedisClient | undefined = usesNodeRedis
    ? 'node-redis'
    : redisManifest?.ioredis
      ? 'ioredis'
      : undefined;
  const explicitClient = args.flags['redis-client'];
  if (
    explicitClient !== undefined &&
    inferredClient !== undefined &&
    explicitClient !== inferredClient
  ) {
    deps.error(
      `--redis-client ${String(explicitClient)} disagrees with the project's ${inferredClient} client.`,
    );
    // The project's own choice refuses the flag, not the command line.
    return EXIT_ERROR;
  }
  const client: RedisClient =
    memberRedis?.manifest.broker === 'redis'
      ? (memberRedis.manifest.redisClient ?? 'ioredis')
      : (inferredClient ?? (explicitClient === 'node-redis' ? 'node-redis' : 'ioredis'));
  // The project's database drivers, from the same manifests. The Prisma
  // mariadb adapter names no driver — its guidance says why.
  const telemetryDrivers =
    bare === 'telemetry-plugin' && runtime === 'node'
      ? await declaredDatabaseDrivers(deps.fs, dir)
      : [];
  const prismaMariadb = bare === 'telemetry-plugin' && (await declaresPrismaMariadb(deps.fs, dir));
  const flagPlugins: Readonly<Record<string, readonly string[]>> = {
    broker: ['messaging'],
    queue: ['queue'],
    store: ['cache', 'idempotency'],
    lock: ['scheduler'],
    backplane: ['realtime-backplane'],
  };
  // Two values the transport registry does not carry, handled here before the
  // loop reads them through `readArmFlag`: `--backplane messaging` selects the
  // backplane transport that runs on the project's message broker, and
  // `--broker custom` selects an application-owned broker instance. Neither is
  // a BrokerSpec, so `templates/broker.ts`, `workspace/transport.ts` and
  // `setu new` keep refusing them.
  let messagingBackplane = false;
  let customBroker = false;
  for (const flag of ARM_FLAGS) {
    if (args.flags[flag] === undefined) continue;
    const plugin = ARM_PLUGINS[bare];
    const applicable = flagPlugins[flag];
    if (plugin === undefined || !applicable.includes(plugin)) {
      deps.error(`--${flag} applies only to setu add ${applicable.join(' or ')}.`);
      return EXIT_USAGE;
    }
    if (searchDirs.length > 1 && !(flag === 'lock' && schedulerRedis)) {
      deps.error(
        `--${flag} cannot apply inside a workspace member: members share the workspace broker (setu workspace broker changes it).`,
      );
      // The member's layout refuses the flag, not the command line.
      return EXIT_ERROR;
    }
    if (runtime === 'cloudflare-workers') {
      deps.error(
        flag === 'broker' || flag === 'queue'
          ? standaloneOverlayRefusal(flag, runtime, resolveHost(MINIMAL_HOST, runtime))!
          : `--${flag} cannot apply on Cloudflare Workers: the Workers build has no Redis wiring for ${plugin}. Scaffold for deno, node or bun to select one.`,
      );
      // The project's runtime refuses the flag, not the command line.
      return EXIT_ERROR;
    }
    if (flag === 'backplane' && args.flags[flag] === 'messaging') {
      if (
        !(await hasProvider(deps.fs, dir, initialConfig, batchPackages ?? [], 'messaging-plugin'))
      ) {
        deps.error(
          '--backplane messaging needs a message broker: run setu add messaging first, or add both in one call (setu add messaging realtime-backplane --backplane messaging).',
        );
        return EXIT_ERROR;
      }
      messagingBackplane = true;
      continue;
    }
    if (flag === 'broker' && args.flags[flag] === 'custom') {
      // A custom broker is the application's own ICustomMessageBroker instance:
      // the registration is printed, never inserted.
      customBroker = true;
      continue;
    }
    const arm = readArmFlag(args, flag, plugin, client);
    if (!arm.ok) {
      deps.error(arm.message);
      return EXIT_USAGE;
    }
    selected = arm.spec;
    selectedArm =
      plugin === 'messaging'
        ? 'messagingArgs'
        : plugin === 'queue'
          ? 'queueArgs'
          : plugin === 'cache'
            ? 'cacheArgs'
            : plugin === 'idempotency'
              ? 'idempotencyArgs'
              : plugin === 'scheduler'
                ? 'schedulerArgs'
                : 'backplaneArgs';
  }
  // Inside a workspace member, gRPC is the member's RPC style: the same change as
  // `setu workspace rpc <member> grpc`, through the same planner (M138 §3.7). Placed
  // after every flag refusal above, so `--broker`, `--queue`, `--redis-client` and the
  // Redis arm flags are refused here as for any other plugin rather than ignored.
  if (bare === 'grpc-plugin' && searchDirs.length > 1) {
    const found = await workspaceMemberOf(deps.fs, dir);
    if (found !== undefined) {
      // `reconcile`: on a member already serving gRPC, adding the plugin still
      // restores its module, its packages and its toolchain files.
      return await applyTransportChange(
        {
          fs: deps.fs,
          cwd: deps.cwd,
          log: deps.log,
          error: deps.error,
          ...(deps.interrupt === undefined ? {} : { interrupt: deps.interrupt }),
        },
        found.root,
        { kind: 'rpc', member: found.member.name, rpc: 'grpc' },
        { dryRun: args.flags['dry-run'] === true, force: false, reconcile: true },
        reportWorkspaceWarnings,
      );
    }
  }
  const starter =
    initialConfig !== undefined &&
    composingStarter(initialConfig)?.symbol === 'createFullStackAppFromConfig';
  // Only an arm's options are written inside the starter's callback, where its
  // `config` is in scope. A package without an arm is registered after the
  // factory, so its options read the process environment.
  const starterArm = starter && composingStarter(initialConfig!)?.arms.has(bare) === true;
  const transport =
    searchDirs.length > 1 || selected === undefined
      ? await workspaceAddArgs(
          deps,
          searchDirs,
          bare,
          runtime,
          starterArm,
          selectedArm,
          selected,
          memberRedis,
        )
      : transportAddArgs(
          selected,
          bare,
          runtime,
          starterArm,
          undefined,
          selectedArm,
          redisManifest?.name,
        );
  const transportArgs = transport?.args;
  // The members of a workspace share one topic, named after the workspace.
  const topicProject =
    (bare === 'realtime-backplane-plugin' && searchDirs.length > 1
      ? (await workspaceMemberOf(deps.fs, dir))?.manifest.name
      : redisManifest?.name) ?? workspaceProjectSlugOf(dir);
  const bigtableTelemetry =
    bare === 'database-plugin' &&
    backendArm === 'bigtable' &&
    runtime !== 'deno' &&
    (await detectPlugins(deps.fs, dir)).has('telemetry-plugin');

  // A project already running the OTHER schema tool keeps it: two schema CLIs
  // over one database each own a migration history and pin a different CLI, so
  // a second one is refused before any edit is planned or logged, naming every
  // trace of the first. Workers plans no database config — its database add is
  // the D1 guidance — so the scan runs only where a schema tool can be kept.
  if (bare === 'database-plugin' && runtime !== 'cloudflare-workers') {
    const refusal = await otherSchemaToolRefusal(deps.fs, dir, backendArm);
    if (refusal !== undefined) {
      deps.error(refusal);
      return EXIT_ERROR;
    }
  }
  // A kept drizzle.config.ts names the dialect the project actually runs: the
  // schema tool's driver, so the pg type pin and the Compose service below
  // follow it, not the flag this run happens to carry. Workers refuses every
  // database --type but memory above, so a kept config is only read for a
  // socket target.
  const keptDialect =
    bare === 'database-plugin' && backendArm === 'drizzle'
      ? await existingDrizzleDialect(deps.fs, dir)
      : undefined;
  // A kept config whose dialect cannot be read gives the run nothing to plan
  // around: with no --dialect it would guess, and write a driver, a pin, a
  // DATABASE_URL and a Compose service a re-run cannot take back. Refuse
  // before any edit instead, and name the flag that decides.
  if (
    bare === 'database-plugin' &&
    backendArm === 'drizzle' &&
    keptDialect === undefined &&
    typeof dialectFlag !== 'string' &&
    (await readExistingText(deps.fs, joinPath(dir, 'drizzle.config.ts'))) !== undefined
  ) {
    deps.error(
      'drizzle.config.ts already exists, and the CLI cannot read its dialect: pass --dialect postgresql or --dialect sqlite to match it.',
    );
    // The project's own config refuses the run, not the command line.
    return EXIT_ERROR;
  }
  // A kept dialect the CLI does not scaffold has no driver, URL or Compose
  // service to plan, whatever the flag says: refuse it the same way.
  if (keptDialect !== undefined && !Object.hasOwn(DRIZZLE_DIALECTS, keptDialect)) {
    deps.error(
      `drizzle.config.ts runs dialect '${escapeName(keptDialect)}', which the CLI does not scaffold (${Object.keys(DRIZZLE_DIALECTS).join(' or ')} only), so nothing was added: install @setu-ts/database-plugin and register it by hand with that dialect's Drizzle instance, as DatabasePlugin({ type: 'drizzle', options: { drizzleInstance, drizzleTables } })` +
        (keptDialect === 'mysql'
          ? ` (${siteUrl('packages/database-plugin/#drizzle-on-mysql')}).`
          : '.'),
    );
    return EXIT_ERROR;
  }
  const schemaDialect =
    keptDialect ?? (typeof dialectFlag === 'string' ? dialectFlag : 'postgresql');

  // The database files `setu add database --type drizzle` writes, with the
  // registration beside them. A read that fails for any reason other than the
  // file being absent is not an absent file: the run refuses here, before
  // anything is planned or written, as it does for every other project file.
  const drizzleArm =
    bare === 'database-plugin' && backendArm === 'drizzle' && runtime !== 'cloudflare-workers';
  const drizzleSchemaText = drizzleArm
    ? await readProjectText(deps, joinPath(dir, DATABASE_SCHEMA_PATH), DATABASE_SCHEMA_PATH)
    : undefined;
  if (drizzleSchemaText === null) return EXIT_ERROR;
  const drizzleClientText = drizzleArm
    ? await readProjectText(deps, joinPath(dir, DATABASE_CLIENT_PATH), DATABASE_CLIENT_PATH)
    : undefined;
  if (drizzleClientText === null) return EXIT_ERROR;
  // Everything this run writes for those files — the files themselves, the
  // registration beside them and the dialect driver the client module imports —
  // stands or falls together: the decision reads the same conditions the
  // writers below apply, so the driver is pinned exactly when the module is
  // written, and the install lines name it exactly when it is not.
  const databaseUnderSrc = drizzleArm ? await databaseNamedUnderSrc(deps.fs, dir) : false;
  const drizzleFiles =
    drizzleArm &&
    databaseUnderSrc === false &&
    drizzleSchemaText === undefined &&
    drizzleClientText === undefined &&
    (await drizzleRegistrationWritable(deps.fs, dir, initialConfig));
  const drizzleDrivers: readonly string[] = drizzleFiles
    ? (DRIZZLE_DIALECTS[schemaDialect] ?? [])
    : [];
  for (const name of drizzleDrivers) pinnedDrivers?.add(name);

  const peerPackages = [
    ...peerPackagesFor(bare, runtime),
    ...(backend?.arms[backendArm] ?? []).map((name) => ({ name, range: CLIENT_RANGES[name]! })),
    // The dialect driver the generated client module imports joins the
    // framework's peers exactly when this run writes that module; otherwise it
    // stays an app-owned client on the install line.
    ...drizzleDrivers.map((name) => ({ name, range: CLIENT_RANGES[name]! })),
    ...telemetryPackagesFor(bare, runtime, inferredClient, telemetryDrivers),
    ...(bigtableTelemetry
      ? Object.entries(TELEMETRY_PEERS).map(([name, range]) => ({ name, range }))
      : []),
    ...(transport?.clients ?? []).map((name) => ({ name, range: CLIENT_RANGES[name]! })),
  ];
  const addedPeers: string[] = [];
  const movedPeers: { readonly name: string; readonly path: string }[] = [];

  for (const target of targets) {
    if (runtime === 'deno' && target.file === 'package.json') continue;
    const path = joinPath(dir, target.file);
    let source: string;
    try {
      source =
        manifestSources?.get(target.file) ?? new TextDecoder().decode(await deps.fs.readFile(path));
    } catch {
      continue;
    }
    found = true;

    let updated: string | undefined;
    if (pinnedInOtherNpmSection(source, target.file, target.section, specifier, target.range)) {
      alreadyPresent = true;
    } else {
      try {
        updated = withDependency(source, target.section, specifier, target.range);
      } catch {
        await reportManifestRefusal(deps, path, target.section, specifier, target.range);
        return EXIT_ERROR;
      }
      if (updated === undefined) alreadyPresent = true;
    }

    // Optional peers ride the SAME manifest rewrite — a second edit for one path
    // fails as a duplicate — and are applied even when the framework package is
    // already pinned, so re-running `setu add <name>` is how a project missing
    // a peer recovers (for example `ws` after `setu add websocket`, or `zod`
    // after `setu add validation`).
    {
      const merged = withPeerDependencies(
        updated ?? source,
        peerPackages,
        target.file === 'package.json' ? 'dependencies' : 'imports',
      );
      if (merged.added.length > 0 || merged.moved.length > 0) {
        updated = merged.contents;
        addedPeers.push(...merged.added);
        movedPeers.push(...merged.moved.map((name) => ({ name, path })));
      }
    }

    // Only the manifest the runtime runs scripts from: Workers uses
    // package.json for plugin gating and its npm scripts.
    if (bare === 'sdk' && (target.file === 'package.json') === (runtime !== 'deno')) {
      const withScripts = withClientScripts(updated ?? source, target.file, runtime, deps.log);
      if (withScripts !== undefined) {
        updated = withScripts;
        deps.log(
          '  The client script boots the app and writes its typed client to src/clientsdk/api.ts (createApi); client:check fails when that file is stale.',
        );
      }
    }
    if (bare === 'database-plugin' && (target.file === 'package.json') === (runtime !== 'deno')) {
      updated =
        withDatabaseScripts(
          updated ?? source,
          backendArm,
          schemaDialect,
          runtime,
          deps.log,
          await drizzleOutput(deps.fs, dir),
          args.flags['dry-run'] === true,
        ) ?? updated;
    }
    if (updated === undefined) continue;
    edits.push({ path, contents: updated });
  }

  let writeRoot = dir;
  if (found && peerPackages.length > 0 && searchDirs.length > 1) {
    const root = searchDirs[searchDirs.length - 1]!;
    try {
      const planned = await planWorkspacePeers(deps.fs, root, peerPackages, deps.log);
      if (planned !== undefined) {
        edits.push({ path: planned.path, contents: planned.contents });
        addedPeers.push(...planned.added);
        movedPeers.push(...planned.moved.map((name) => ({ name, path: planned.path })));
        writeRoot = root;
      }
    } catch {
      const peer = peerPackages[0]!;
      await reportManifestRefusal(
        deps,
        joinPath(root, 'package.json'),
        'dependencies',
        peer.name,
        peer.range,
      );
      return EXIT_ERROR;
    }
  }

  // Refused before anything is planned: a folder with no manifest is not a
  // project, and the secret, env and wiring planning below would otherwise
  // announce edits for a project that does not exist.
  if (!found) {
    deps.error(
      `No deno.json or package.json in ${escapeName(dir)} — this is not a Setu-TS project.`,
    );
    return EXIT_ERROR;
  }

  // The ingress barrel is already part of a class-based scaffold from project
  // creation. Installing a provider only in the manifest would make a later
  // decorated ingress class fail at startup because the capability was never
  // registered. Activate only the known generated shape; an application-owned
  // config can have arbitrary composition and is not ours to rewrite.
  const installedAfter = new Set(await detectPlugins(deps.fs, dir));
  installedAfter.add(bare);
  const configText = await readProjectText(deps, configPath, CONFIG_MODULE);
  if (configText === null) return EXIT_ERROR;
  if (configOverCap(configText, configPath, deps)) return EXIT_ERROR;
  const configAst =
    configText === initialConfig
      ? initialAst
      : configText === undefined
        ? undefined
        : await parseAddConfigAst(configText);
  let declaration: Promise<EnvFileDeclaration | undefined> | undefined;
  const readDeclaration = (): Promise<EnvFileDeclaration | undefined> =>
    (declaration ??=
      configText === undefined
        ? Promise.resolve(undefined)
        : envFileDeclaration(configText, CONFIG_MODULE));
  const envDestination = async (): Promise<string | undefined> =>
    runtime === 'cloudflare-workers'
      ? '.dev.vars'
      : dotenvDestination(runtime, await readDeclaration());
  // The first variable this run adds to the dotenv file, which the ignore notices name.
  let dotenvVariable: string | undefined;
  const planVariable = async (
    edits: GeneratedFile[],
    variable: EnvVariable,
    value: string | (() => string),
    keepLocal = false,
  ): ReturnType<typeof planEnvVariableAt> => {
    const plan = await planEnvVariableAt(
      deps,
      dir,
      await envDestination(),
      edits,
      variable,
      value,
      keepLocal,
    );
    if (plan.ok && plan.added) dotenvVariable ??= variable.name;
    return plan;
  };
  // The option facts this run's `--signed-values` and `--remember` decisions
  // read, parsed once from the configuration as it was read, before any edit.
  // Only a registration written directly — the starter's arm, a `plugins` list
  // element or an `app.register` argument — is read; anything else is
  // `unconfirmed`, and the configuration is left as it is; the could-not-confirm
  // line is printed unless an earlier refusal (an unusable signing secret) ends
  // the guidance first. The refusal below and every guidance line reuses these facts.
  const signedValuesRequested = bare === 'auth-plugin' && args.flags['signed-values'] === true;
  // Read for every auth and session run, flags or not: the wiring note below
  // asks the same facts whether the registration is a direct call.
  const optionFacts =
    (bare === 'auth-plugin' || bare === 'session-plugin') && configText !== undefined
      ? configAst
      : undefined;
  // Where the config AST found an auth or session registration: a direct call
  // or one it cannot read means the wiring note never names the starter's arm.
  const optionRegistration: FactSource | undefined =
    bare === 'session-plugin'
      ? optionFacts?.sessionOptions.source
      : bare === 'auth-plugin'
        ? optionFacts?.authSignedValuesSource
        : undefined;
  // Whether the parser saw an AuthPlugin or SessionPlugin factory call, renamed
  // imports included, or stopped before it could tell: a call may exist then.
  const optionCallWritten =
    optionFacts !== undefined &&
    (optionFacts.undecidable !== undefined ||
      optionFacts.factoryCalls.some((call) => call.pkg === bare));
  const sessionOptions: SessionOptionsFact | undefined =
    rememberSeconds !== undefined ? optionFacts?.sessionOptions : undefined;
  // A registration the config AST cannot confirm is never written to: a helper
  // or a binding may register the plugin already, and a second registration
  // fails at boot with a duplicate plugin name.
  const registrationUnconfirmed =
    (signedValuesRequested && optionFacts?.authSignedValuesSource === 'unconfirmed') ||
    (bare === 'session-plugin' && optionFacts?.sessionOptions.source === 'unconfirmed');
  // A remember-me lifetime shorter than the session's own `maxAge`
  // is refused by SessionPlugin at construction, so the command refuses it here
  // — before any write — naming both numbers. The project's own configuration
  // decides the floor, not the flag's default. A `maxAge` the CLI cannot read is
  // not a floor it can prove: the run is not refused, it records that the
  // relationship is unconfirmed and names that once the configuration is written.
  let maxAgeUnconfirmed = false;
  if (rememberSeconds !== undefined) {
    const reading = sessionOptions?.maxAge;
    if (reading?.kind === 'unknown' || reading?.kind === 'present') {
      maxAgeUnconfirmed = true;
    } else {
      const floor = reading?.kind === 'seconds' ? reading.seconds : SESSION_DEFAULT_MAX_AGE_SECONDS;
      if (rememberSeconds < floor) {
        deps.error(
          `--remember ${rememberSeconds} is shorter than the session maxAge ${floor}: ` +
            'SessionPlugin refuses rememberMaxAge below maxAge (both in seconds). ' +
            `Pass --remember of at least ${floor}, or lower maxAge.`,
        );
        return EXIT_ERROR;
      }
    }
  }
  // Beside agent-runs, a run definition with `transactionalTools` needs an
  // idempotency store that commits with the database, and that store lives in
  // database-plugin. With that package present the call is written ready for it;
  // without it, the plain call serves every other definition. A batch that adds
  // database-plugin before idempotency-plugin writes it first, so the dry-run
  // pass — which has written nothing — reads the batch's order.
  const agentRuns = installedAfter.has('agent-runs-plugin');
  const databaseInBatch = batchPackages?.indexOf('database-plugin') ?? -1;
  const idempotencyInBatch = batchPackages?.indexOf('idempotency-plugin') ?? -1;
  const databaseReady =
    installedAfter.has('database-plugin') ||
    (databaseInBatch >= 0 && databaseInBatch < idempotencyInBatch);
  const transactionalIdempotency =
    bare === 'idempotency-plugin' && runtime !== 'cloudflare-workers' && agentRuns && databaseReady;
  // A configured call that already carries a `transactional` value needs nothing
  // more: the developer's transactional configuration
  // is left alone, and no note asks to set it (the offline test override is
  // still printed with the option, since it replaces that call). A key holding `false`,
  // `undefined` or `null` does not meet it.
  const transactionalState: TransactionalState =
    transactionalIdempotency && configText !== undefined
      ? idempotencyTransactionalState(configText)
      : { kind: 'absent' };
  const transactionalSatisfied = transactionalState.kind === 'set';
  const transactionalWrite = transactionalIdempotency && !transactionalSatisfied;
  const extraConfigImports = transactionalWrite
    ? TRANSACTIONAL_STORE_IMPORT
    : dimensions !== undefined
      ? MEMORY_VECTOR_STORE_IMPORT
      : bare === 'agent-runs-plugin'
        ? AGENT_RUNS_IMPORT
        : undefined;
  // In a workspace the services to find are the other members, which the CLI keeps in one module.
  const artifactSeam =
    bare === 'service-discovery-plugin' && (await workspaceMemberOf(deps.fs, dir)) !== undefined
      ? {
          args: `${DISCOVERY_OPTIONS_EXPORT}()`,
          imports: [{ symbols: [DISCOVERY_OPTIONS_EXPORT], from: DISCOVERY_SPECIFIER }],
          files: [],
        }
      : addSeam(
          bare,
          installedAfter,
          await scannedSeamArtifacts(deps.fs, dir, bare, installedAfter),
        );
  // The drizzle registration rides its own seam: the call's options and the
  // client-module import they read, written whole beside the database files.
  const drizzleSeam: AddSeam | undefined = drizzleFiles
    ? { args: DRIZZLE_DATABASE_ARGS, imports: DATABASE_OPTIONS_IMPORT, files: [] }
    : undefined;
  const seam =
    transportArgs === undefined
      ? (drizzleSeam ?? artifactSeam)
      : {
          // Beside agent-runs the transactional option rides along with
          // whatever options the transport selected: one call, both keys.
          args: withTransactionalStoreOption(
            artifactSeam === undefined
              ? transportArgs
              : `{ ${objectBody(artifactSeam.args)}, ${objectBody(transportArgs)} }`,
            transactionalWrite,
          ),
          imports: artifactSeam?.imports ?? [],
          files: artifactSeam?.files ?? [],
        };
  // Taken before the wiring below pushes any edit: a manifest edit means a
  // real install.
  const installing = edits.length > 0;

  // The signing secret is planned before the wiring: AuthPlugin is written only
  // when this run leaves the dotenv file holding a usable value — one it
  // generated, or one the file already held. The ignore-file handling and the
  // workspace record follow the planning below, with the other env planning.
  let secretUsable = false;
  // `--signed-values` plans SIGNING_SECRET beside the package's own
  // signing secret, through the same planner and the same generator. The written
  // call carries `signedValues: {}` only when both secrets are usable and differ;
  // `signedValuesProblem` says why it does not, in the run's own words.
  let signedValuesUsable = false;
  let signedValuesProblem: string | undefined;
  // Whether the dotenv file holds SIGNING_SECRET once this run planned it: the
  // workspace record names it independently of JWT_SECRET.
  let signingInFile = false;
  if (bare === 'session-plugin' || bare === 'auth-plugin') {
    // A member whose manifest above cannot be read is not a standalone project.
    // Planning the secret there would write it into a custom dotenv file, record
    // nothing, and leave the root `.dockerignore` without the path — so an image
    // would copy the key. Refuse before anything is planned or written.
    const manifestRefusal = await workspaceManifestRefusal(deps.fs, dir);
    if (manifestRefusal !== undefined) {
      deps.error(manifestRefusal);
      return EXIT_ERROR;
    }
    const variableName = bare === 'auth-plugin' ? 'JWT_SECRET' : 'SESSION_SECRET';
    const refuses = bare === 'auth-plugin' ? 'AuthPlugin' : 'SessionPlugin';
    const variable: EnvVariable = {
      name: variableName,
      description: 'Use a random signing secret of at least 32 characters.',
      generated: 'secret',
    };
    const candidate = await envDestination();
    const existing =
      candidate === undefined
        ? undefined
        : await readProjectText(deps, joinPath(dir, candidate), candidate);
    if (existing === null) return EXIT_ERROR;
    const secret = dotenvSecret(existing ?? '', variableName, runtime);
    const secretBytes = secret.kind === 'value' ? new TextEncoder().encode(secret.value).length : 0;
    const existedBefore =
      existing !== undefined && (candidate === undefined || !unhintedEnvFiles?.has(candidate));
    // The write pass hints at a file once; the planning pass only notes a missing one.
    if (candidate !== undefined && (existing === undefined || args.flags['dry-run'] !== true))
      unhintedEnvFiles?.add(candidate);
    const guards =
      candidate === undefined
        ? undefined
        : await planSecretEnvFileGuards(
            deps,
            dir,
            edits,
            candidate,
            variableName,
            existedBefore,
            secretBytes >= 32,
          );
    if (guards?.ok === false) return EXIT_ERROR;
    const blockedBy = guards?.blockedBy;
    const keptExposedSecret = blockedBy !== undefined && secretBytes >= 32;
    const envEdits: GeneratedFile[] = [];
    // The signing secret must differ from the JWT secret this plan creates or keeps.
    let generatedJwt: string | undefined;
    const env =
      blockedBy !== undefined && !keptExposedSecret
        ? { ok: true, added: false }
        : await planVariable(
            envEdits,
            variable,
            () => {
              const value = (deps.secret ?? generateSecret)();
              generatedJwt = value;
              return value;
            },
            keptExposedSecret,
          );
    if (!env.ok) return EXIT_ERROR;
    const envFile = blockedBy === undefined || keptExposedSecret ? candidate : undefined;
    if (envFile !== undefined) {
      if (keptExposedSecret)
        deps.log(
          `${escapeName(blockedBy)} exposes ${escapeName(envFile)} to Git. The existing ${variableName} was kept.`,
        );
      // The registration is written only for a value the app can load: one this
      // run generated, or one the file already holds at the 32-byte floor the
      // signing plugins refuse below. A commented-out, inline-emptied or short
      // value is not that value, and the call is printed instead. So is one whose
      // length the CLI cannot know: a `$`, a repeated assignment, or a file the
      // runtimes would not read alike.
      const secretHeld = env.added || secretBytes >= 32;
      // A Deno start task without the read permission starts the app as if the
      // file were missing, so a call written beside it would stop at startup.
      const start = runtime === 'deno' ? await startTaskBlocks(deps, dir, envFile) : undefined;
      if (start === null) return EXIT_ERROR;
      secretUsable = secretHeld && start?.blocked !== true;
      if (!secretHeld) deps.log(secretAdvice(secret, variableName, envFile, refuses, secretBytes));
      else if (start?.blocked === true)
        deps.log(
          `The start task in ${start.file} cannot read ${escapeName(envFile)}: add --allow-read to it, then run this again.`,
        );
      else if (start !== undefined)
        deps.log(
          `Check that the start task in ${start.file} may read ${escapeName(envFile)}: without read access the app starts as if the file were missing.`,
        );
      if (signedValuesRequested) {
        const signingName = 'SIGNING_SECRET';
        // The JWT secret's effective value: the one this run generated and wrote,
        // else the one the file already holds when its length could be measured.
        const jwtValue = env.added
          ? generatedJwt
          : secret.kind === 'value'
            ? secret.value
            : undefined;
        let signingValue: string | undefined = '';
        if (
          !keptExposedSecret &&
          (assignedEnvValue(existing ?? '', signingName) === undefined ||
            withFilledSecret(existing ?? '', signingName, 'x') !== undefined)
        ) {
          signingValue = undefined;
          for (let draw = 0; draw < SIGNING_SECRET_DRAWS && signingValue === undefined; draw++) {
            const value = (deps.secret ?? generateSecret)();
            if (value !== jwtValue) signingValue = value;
          }
        }
        if (signingValue === undefined) {
          // A generator that answers the same value every time cannot produce a
          // distinct secret; nothing is written and the reason is said.
          signedValuesProblem =
            `SIGNING_SECRET could not be generated different from ${variableName}: ` +
            `${refuses} refuses a signing secret equal to the JWT secret. Set it by hand in ${escapeName(envFile)}.`;
        } else {
          // Planned into the SAME edit list as the JWT row: both rows land in one
          // file, and a second list for the same path would write over the first.
          const signing = await planVariable(
            envEdits,
            {
              name: signingName,
              description:
                'Use a random signing secret of at least 32 characters, different from JWT_SECRET.',
              generated: 'secret',
            },
            signingValue,
            keptExposedSecret,
          );
          if (!signing.ok) return EXIT_ERROR;
          signingInFile =
            signing.added || assignedEnvValue(existing ?? '', signingName) !== undefined;
          // Measured the same way as the JWT secret: the text this run leaves
          // behind when it wrote the row, else what the file already held.
          const text = signing.added
            ? (envEdits.find((edit) => edit.path === joinPath(dir, envFile))?.contents ??
              existing ??
              '')
            : (existing ?? '');
          const signingSecret = dotenvSecret(text, signingName, runtime);
          const signingEffective =
            signingSecret.kind === 'value'
              ? signingSecret.value
              : signing.added
                ? signingValue
                : undefined;
          // AuthPlugin splits the value on commas into a rotation list and
          // refuses the whole registration on one bad entry, so every entry is
          // measured; the line names the entry's position, never its value.
          const entries =
            signingEffective === undefined
              ? []
              : signingEffective
                  .split(',')
                  .map((part) => part.trim())
                  .filter((part) => part !== '');
          const bytesOf = (value: string): number => new TextEncoder().encode(value).length;
          const shortEntry = entries.findIndex((entry) => bytesOf(entry) < 32);
          // JWT_SECRET is a rotation list too, so a signing key may equal none of its keys.
          const jwtKeys = jwtValue?.split(',').map((part) => part.trim()) ?? [];
          const equalEntry = entries.findIndex((entry) => jwtKeys.includes(entry));
          const signingBytes = signingSecret.kind === 'value' ? bytesOf(signingSecret.value) : 0;
          const signingUsable = signing.added || signingBytes >= 32;
          if (shortEntry !== -1 || equalEntry !== -1)
            signedValuesProblem =
              shortEntry !== -1
                ? `SIGNING_SECRET entry ${shortEntry} in ${escapeName(envFile)} is shorter than 32 bytes: every entry of the rotation must be at least 32 bytes, so signedValues was not added. Change it, then run this again.`
                : `SIGNING_SECRET entry ${equalEntry} in ${escapeName(envFile)} equals ${variableName}: a signing secret must differ from it, so signedValues was not added. Change one of them, then run this again.`;
          else if (!signingUsable) {
            if (blockedBy !== undefined) deps.log(secretEnvIgnoreNotice(signingName, blockedBy));
            // Git can see an exposed file, so only what is wrong with a value already in it is said.
            if (
              blockedBy === undefined ||
              !(signingSecret.kind === 'absent' || signingSecret.kind === 'value')
            )
              deps.log(secretAdvice(signingSecret, signingName, envFile, refuses, signingBytes));
            signedValuesProblem =
              `SIGNING_SECRET in ${escapeName(envFile)} does not hold a secret ${refuses} can load, so signedValues was not added.` +
              (blockedBy === undefined
                ? ''
                : ` Once it is set, add signedValues: {} to ${refuses} yourself.`);
          } else if (start?.blocked === true)
            signedValuesProblem = `The start task in ${start.file} cannot read ${escapeName(envFile)}, so signedValues was not added.`;
          else if (!secretUsable)
            signedValuesProblem = `${variableName} in ${escapeName(envFile)} does not hold a secret ${refuses} can load, so signedValues was not added.`;
          else signedValuesUsable = true;
        }
      }
      if (args.flags['dry-run'] !== true)
        for (const notice of guards?.notices ?? []) deps.log(notice);
      edits.push(...envEdits);
      const cloneSecrets = [variableName, ...(signingInFile ? ['SIGNING_SECRET'] : [])];
      if (!(await planCloneReadme(deps, dir, edits, envFile, cloneSecrets))) return EXIT_ERROR;
      if (runtime === 'cloudflare-workers') {
        // `.dev.vars` stays on this machine, and a Worker without its secret answers 503.
        const commands = [variableName, ...(signedValuesRequested ? ['SIGNING_SECRET'] : [])].map(
          (name) => `npx wrangler secret put ${name}`,
        );
        if (!(await planDeployReadme(deps, dir, edits, commands))) return EXIT_ERROR;
        deps.log(`  Before the first deploy, run: ${commands.join(' && ')}`);
      }
    } else {
      const declaration =
        blockedBy !== undefined || configText === undefined ? undefined : await readDeclaration();
      deps.log(secretEnvironmentLine(declaration, variableName, blockedBy));
      if (signedValuesRequested) {
        deps.log(secretEnvironmentLine(declaration, 'SIGNING_SECRET', blockedBy));
        signedValuesProblem =
          blockedBy !== undefined
            ? `The nested ignore rule requires manual setup, so signedValues was not added.`
            : declaration?.kind === 'unreadable'
              ? `The CLI could not tell which dotenv file ${CONFIG_MODULE} loads, so signedValues was not added.`
              : "This project's config names no dotenv file for its secrets, so signedValues was not added.";
      }
    }
    if (signedValuesProblem !== undefined) deps.log(signedValuesProblem);
    // A clone has no dotenv file, so its tests take their secrets from a committed
    // one that no start script loads.
    if (
      (await planTestSecrets(deps, {
        dir,
        runtime,
        config: configText,
        envFile,
        names: [variableName, ...(signedValuesRequested ? ['SIGNING_SECRET'] : [])],
        secret: deps.secret ?? generateSecret,
        edits,
      })) === undefined
    )
      return EXIT_ERROR;
    const workspace = await workspaceMemberOf(deps.fs, dir);
    if (workspace !== undefined) {
      reportWorkspaceWarnings(workspace.warnings);
      const { root, manifest, member } = workspace;
      const secrets = member.generatedSecrets ?? [];
      // A custom dotenv name the generated `.env`/`.env.*` rules miss is
      // recorded on the member, so the managed root .dockerignore lists it and
      // keeps listing it across regenerations.
      const memberEnvFile =
        envFile !== undefined && !isCoveredDotenvName(envFile.split('/').at(-1) ?? '')
          ? envFile
          : undefined;
      // Every name this run put into the dotenv file is recorded, independently
      // of the others: `--signed-values` adds SIGNING_SECRET beside
      // JWT_SECRET, and a member that already carries one must still gain the
      // other rather than skip the record because one name is present.
      const recorded = [variableName, ...(signingInFile ? ['SIGNING_SECRET'] : [])];
      const missing = recorded.filter((name) => !secrets.includes(name));
      const next: WorkspaceManifest = {
        ...manifest,
        members: manifest.members.map((entry) =>
          entry.name === member.name
            ? { ...entry, generatedSecrets: [...new Set([...secrets, ...recorded])] }
            : entry,
        ),
      };
      // Refused before anything is written, for the reason `generate app`
      // refuses: the reader would refuse this manifest on its next read.
      const collision = findSecretCollision(next.members);
      if (collision !== undefined) {
        deps.error(`${variableName} cannot be added here. ${manifestProblemDetail(collision)}`);
        return EXIT_ERROR;
      }
      writeRoot = root;
      if (missing.length > 0) {
        try {
          const operator = await operatorSecretFiles(
            deps.fs,
            root,
            member.name,
            missing,
            deps.secret,
          );
          if (operator.files.length > 0) {
            edits.push(...operator.files);
            deps.log(
              `Operator secrets for ${member.name}: ${operator.appended.join(', ')} (k8s/secrets/${member.name}/.env).`,
            );
          }
        } catch (cause) {
          deps.error(
            `Cannot prepare operator secrets: ${escapeName(cause instanceof Error ? cause.message : String(cause))}`,
          );
          return EXIT_ERROR;
        }
      }
      // One planner records the custom dotenv path and regenerates the root
      // Compose and `.dockerignore` files, as `setu credentials init` does; it is
      // handed the manifest this run already extended, so its manifest edit
      // carries both the generated secrets and the path in a single write.
      const envPlan = await planMemberEnvFileRecord(deps, workspace, memberEnvFile, next);
      if (!envPlan.ok) return EXIT_ERROR;
      if (missing.length > 0 || envPlan.recorded)
        edits.push(
          envPlan.manifestEdit ?? {
            path: joinPath(root, WORKSPACE_MANIFEST),
            contents: renderWorkspaceManifest(envPlan.manifest),
          },
        );
      edits.push(...envPlan.files);
      const broker = brokerSpec(next.broker, next.redisClient);
      const profile = workspaceProfile(next.runtime);
      const path = joinPath(root, 'README.md');
      const readme = await readProjectText(deps, path, 'README.md');
      if (readme === null) return EXIT_ERROR;
      const section = renderTransportSection(
        broker,
        profile,
        next.brokerUrl,
        workspaceSecretVariables(next.members),
      );
      const result = replaceTransportSection(readme, section);
      if ('notice' in result) {
        deps.log(result.notice);
      } else if (result.contents !== readme) edits.push({ path, contents: result.contents });
    }
  }
  // The account directory is the application's user table, so the
  // recipe is printed and the `accounts` option is never generated.
  if (bare === 'auth-plugin') {
    printAccountFlowsRecipe(deps.log);
    await printGeneratedTestSignIn(deps, dir, installedAfter, configText);
  }

  // The complete registration this run can write for a backend it can build
  // whole: the call inserted into a non-starter config, the option value a
  // full-stack starter arm carries. On Workers the isolate has no threads, no
  // Redis and no socket, so most registrations stay printed; only
  // {@linkcode workersWritesRegistration} writes the whole call. AuthPlugin and
  // SessionPlugin wait for a secret the planning above left usable in a dotenv
  // file, on every runtime.
  // The run store asks for the database while the plugin registers, so the call is
  // written only below a DatabasePlugin registration; without one it is printed.
  const databaseRegistered = configText !== undefined && databaseRegisteredIn(configText);
  const writtenCall =
    (runtime === 'cloudflare-workers' &&
      !workersWritesRegistration(bare, backendArm, secretUsable)) ||
    ((bare === 'auth-plugin' || bare === 'session-plugin') && !secretUsable)
      ? undefined
      : messagingBackplane
        ? messagingBackplaneCall(topicProject)
        : transactionalWrite
          ? seam === undefined
            ? TRANSACTIONAL_IDEMPOTENCY_CALL
            : `IdempotencyPlugin(${seam.args})`
          : // `signedValues: {}` joins the call only when the dotenv
            // file holds both secrets usable and different; otherwise the call is
            // exactly the one this command has always written. `--remember` gives
            // SessionPlugin the lifetime it would otherwise not carry.
            bare === 'auth-plugin' && signedValuesUsable
            ? 'AuthPlugin({ jwt: {}, rbac: { roles: {} }, signedValues: {} })'
            : bare === 'session-plugin' && rememberSeconds !== undefined
              ? `SessionPlugin({ rememberMaxAge: ${rememberSeconds} })`
              : dimensions !== undefined
                ? memoryVectorStoreCall(dimensions)
                : bare === 'agent-runs-plugin' && databaseRegistered
                  ? AGENT_RUNS_CALL
                  : bare === 'openapi-plugin'
                    ? `OpenApiPlugin({ title: '${workspaceProjectSlugOf(dir)}'${runtime === 'cloudflare-workers' ? `, swagger: ${WORKERS_OPENAPI_SWAGGER}` : ''} })`
                    : drizzleFiles
                      ? DRIZZLE_DATABASE_CALL
                      : backendCallRegistration(bare, backendArm, runtime);
  const writtenArgs = writtenCall === undefined ? undefined : callArgumentText(writtenCall);
  // The option `signedValues: {}` merges into an existing
  // AuthPlugin call's object literal through the same merge a transport option
  // uses (M143e), so a configured call keeps the developer's own keys. A re-run
  // finds the key already there with the same value and the merge writes nothing.
  const signedValuesSeam: AddSeam | undefined =
    bare === 'auth-plugin' && signedValuesUsable
      ? { args: '{ signedValues: {} }', imports: [], files: [] }
      : undefined;
  // The starter arm value (§3.1, §3.21): only the providers whose arm exists
  // and whose registration is not bare.
  const armLiteral =
    writtenArgs !== undefined && ARM_WRITABLE.has(bare) ? writtenArgs || '{}' : undefined;
  // What a plain `setu add mail` writes: a later provider choice replaces it.
  const ownArgs =
    bare === 'mail-plugin'
      ? callArgumentText(mailRegistration('log', runtime))
      : bare === 'storage-plugin'
        ? callArgumentText(storageRegistration('memory', runtime))
        : bare === 'audit-plugin'
          ? callArgumentText(auditRegistration('log'))
          : undefined;
  // The one reader of the Workers messaging arm: whether the config's
  // CloudflarePlugin call already carries a `messaging` key, decided by the
  // config AST's fact and never by a separate text scan.
  const cloudflareMessaging =
    runtime === 'cloudflare-workers' &&
    bare === 'messaging-plugin' &&
    configAst?.cloudflareMessaging === true;

  let configSource: string | undefined;
  let openApiEdit: BearerOpenApiEdit | undefined;
  // Whether this run edited the package's own registration. The bearer options
  // merged into an OpenApiPlugin call are reported apart from it.
  let configWired = false;
  let configRetargeted = false;
  // Set when the run gave the CLI's own bare provider call the chosen options.
  let rewroteBareCall: string | undefined;
  // Set when `signedValues: {}` merged into a configured AuthPlugin call rather
  // than a whole new registration being written.
  let signedValuesMerged = false;
  try {
    if (configText !== undefined) {
      const config = configText;
      // An import map that points a framework name elsewhere makes the
      // configuration's imports mean something its text does not say: no
      // automatic wiring then.
      configRetargeted = await frameworkImportsRetargeted(deps.fs, dir);
      // A starter owns its auth arm, so the option rides the arm's literal
      // instead; every other configuration merges it into the call it has.
      // A starter owns its auth arm and a retargeted import map or an
      // unconfirmed registration withholds every edit, so the merge is only
      // attempted where this command may write the configuration at all.
      const existingOpenApi =
        bare === 'openapi-plugin' ? (configAst?.openApiSecurity ?? 'absent') : 'absent';
      const signedValuesEdit =
        signedValuesSeam === undefined ||
        configRetargeted ||
        registrationUnconfirmed ||
        composingStarter(config) !== undefined
          ? undefined
          : withCallImportsBefore(config, bare, signedValuesSeam, undefined, 'AuthPlugin');
      const wired =
        configRetargeted ||
        existingOpenApi !== 'absent' ||
        // An unconfirmed registration is not written to: the plugin may already
        // be registered somewhere the CLI cannot follow, and a second
        // registration fails at boot with a duplicate plugin name.
        registrationUnconfirmed ||
        // A custom broker is the application's own broker instance: the command
        // installs the package and prints the registration, never inserts one.
        (bare === 'messaging-plugin' && customBroker) ||
        // On Workers the isolate has no threads, no Redis and no long-lived
        // process: idempotency and messaging are served by the platform's own
        // Durable Objects and Queues, so this command installs the package and
        // prints what to register instead of inserting a call that cannot run.
        (runtime === 'cloudflare-workers' &&
          (bare === 'idempotency-plugin' || bare === 'messaging-plugin')) ||
        // A mail provider whose call the CLI cannot build (sendgrid: an empty
        // API key stops the app at startup) keeps today's printed registration —
        // and never a bare MailPlugin() beside it.
        // The same for a cloud storage provider, which needs its bucket.
        ((bare === 'mail-plugin' || bare === 'storage-plugin') &&
          backendArm !== 'log' &&
          writtenArgs === undefined)
          ? undefined
          : composingStarter(config)?.arms.has(bare) === true
            ? withStarterWiring(
                config,
                bare,
                drizzleSeam ?? artifactSeam,
                transportArgs,
                armLiteral,
                ownArgs,
              )
            : bare === 'cloudflare-plugin'
              ? withCloudflareWiring(config)
              : bare === 'exceptions'
                ? withErrorHandler(config)
                : (signedValuesEdit ??
                  (starter
                    ? withFactoryRegistration(
                        config,
                        bare,
                        transportArgs === undefined ? writtenArgs : seam?.args,
                        extraConfigImports,
                      )
                    : withPluginWiring(
                        config,
                        bare,
                        seam,
                        transportArgs === undefined ? writtenArgs : seam?.args,
                        extraConfigImports,
                      )) ??
                  (transportArgs === undefined
                    ? // §3.1: the bare MailPlugin() an earlier add wrote is upgraded to
                      // the chosen provider; any other existing call, bare or not, is
                      // reported under §3.20 instead. Beside agent-runs the
                      // transactional option merges into the configured call's
                      // literal; a spread or a computed key refuses, and the note
                      // below reports the option by hand.
                      // A bare ValidationPlugin() stays: giving it the option would
                      // change the error bodies the application already answers.
                      // OpenApiPlugin() keeps its title for the same reason.
                      // AuditPlugin() keeps its storage until one is chosen.
                      writtenArgs === undefined ||
                      KEEPS_BARE_CALL.has(bare) ||
                      (bare === 'audit-plugin' && args.flags.storage === undefined)
                      ? undefined
                      : (rewroteBareCall =
                          withUpgradedCall(
                            config,
                            bare,
                            writtenArgs,
                            extraConfigImports,
                            ownArgs,
                          ) ??
                          (transactionalWrite
                            ? withCallImportsBefore(
                                config,
                                bare,
                                { args: writtenArgs, imports: [], files: [] },
                                extraConfigImports,
                              )
                            : undefined))
                    : // §3.3: a transport merges into the existing call's object
                      // literal; the printed guidance is the fallback. The imports
                      // the merged text reads go in FIRST: a call rewritten to
                      // reference them would make a later import merge see an
                      // unimported reference and refuse.
                      (rewroteBareCall = keepsDefaultTopic(bare, config)
                        ? undefined
                        : withCallImportsBefore(config, bare, seam!, extraConfigImports))));
      // A member's options come from its transport module, which imports the
      // node-redis helper itself; the config only needs the module's export.
      const viaModule =
        wired === undefined || transport?.module === undefined
          ? wired
          : withTransportModuleImport(wired, transport.module.symbol);
      const imported =
        viaModule !== undefined &&
        transport?.module === undefined &&
        transport?.clients.includes('redis')
          ? withNodeRedisImport(config, viaModule)
          : viaModule;
      // Set only where the merged edit is the one kept: a branch of the chain
      // above that refuses the edit writes nothing, and must not be reported as
      // a merge.
      if (signedValuesEdit !== undefined && imported === signedValuesEdit)
        signedValuesMerged = true;
      const handlers =
        bare === 'messaging-plugin' && imported !== undefined && runtime !== 'cloudflare-workers'
          ? await messageHandlersWiring(deps, dir, imported, installedAfter)
          : undefined;
      configSource = handlers?.source ?? imported ?? config;
      openApiEdit = await bearerOpenApiEdit(
        configSource,
        bare,
        configRetargeted,
        bare === 'auth-plugin' && imported === undefined && installing,
      ).catch((cause: unknown): undefined => {
        if (cause instanceof ConfigParseTimeoutError) throw cause;
        return undefined;
      });
      const contents = openApiEdit?.source ?? handlers?.source ?? imported;
      if (handlers?.barrel !== undefined) edits.push(handlers.barrel);
      if (contents !== undefined) edits.push({ path: configPath, contents });
      configWired = imported !== undefined;
      configSource = contents ?? config;
    }
  } catch (cause) {
    if (cause instanceof ConfigParseTimeoutError) throw cause;
    // `setu add` remains useful for non-scaffolded projects: a wiring step that
    // throws leaves the text known, and the printed guidance takes over.
  }

  // The ConfigPlugin call this run wrote, or prints for the developer to add,
  // declares a dotenv file, and ConfigPlugin treats one it may not read like a
  // missing one. A call the project already has keeps the tasks it was written for.
  const readGrantNotes: string[] = [];
  if (
    bare === 'config-plugin' &&
    runtime === 'deno' &&
    (configText === undefined ||
      (composingStarter(configText) === undefined &&
        !factoryCallsProvider(configText, bare, 'ConfigPlugin')))
  ) {
    const manifest = await denoManifest(deps, dir);
    if (manifest === null) return EXIT_ERROR;
    if (manifest !== undefined) {
      const path = joinPath(dir, manifest.file);
      const planned = edits.findIndex((edit) => edit.path === path);
      const grant = withReadGrant(edits[planned]?.contents ?? manifest.source, CONFIG_ENV_FILE);
      if (grant.contents !== (edits[planned]?.contents ?? manifest.source)) {
        if (planned >= 0) edits.splice(planned, 1);
        edits.push({ path, contents: grant.contents });
      }
      if (grant.byHand.length > 0)
        readGrantNotes.push(
          `  Check that the ${grant.byHand.join(', ')} ${grant.byHand.length === 1 ? 'task' : 'tasks'} in ${manifest.file} may read ${CONFIG_ENV_FILE} (--allow-read): without read access ConfigPlugin treats the file as missing.`,
        );
    }
  }

  // The member's transport module, regenerated for the packages it now has, so the
  // export the config calls (or the printed guidance names) exists (M138 §3.7).
  if (transport?.module !== undefined) {
    const { root, manifest, member } = transport.module;
    const file = await memberTransportModule(deps.fs, root, manifest, member, installedAfter);
    edits.push({ path: joinPath(root, file.path), contents: file.contents });
  }

  // Whether the option reached the configuration this run wrote: the merge into
  // the developer's call, the whole call this run inserted, or a starter arm this
  // run wrote carrying it. Read off the text this run produced or left, never by
  // re-parsing the developer's configuration.
  const signedValuesLanded =
    signedValuesMerged ||
    (configWired && configSource !== undefined && configSource.includes('signedValues: {}'));
  // The fact is read from the text this run produced or left, after the edits.
  // It is parsed only when a refusal is still possible.
  const signedValuesAst =
    signedValuesRequested &&
    signedValuesUsable &&
    !signedValuesLanded &&
    !configRetargeted &&
    configSource !== undefined
      ? await parseAddConfigAst(configSource)
      : undefined;
  const signedValuesFact: AuthSignedValuesState = signedValuesAst?.authSignedValues ?? 'absent';
  const signedValuesSource: FactSource = signedValuesAst?.authSignedValuesSource ?? 'none';
  // A merge the CLI could not make leaves SIGNING_SECRET written and the option
  // nowhere: one line names why and the call to set, as the kept-argument paths
  // do. A retargeted import map withholds every edit by design, so it stays quiet.
  // The fact's source decides whether there is a registration to name: the
  // starter's arm, a direct call, or `unconfirmed`. With no registration there
  // is nothing to refuse.
  const signedValuesRefused =
    signedValuesRequested &&
    signedValuesUsable &&
    !signedValuesLanded &&
    !configRetargeted &&
    configSource !== undefined &&
    signedValuesFact !== 'set' &&
    signedValuesSource !== 'none';
  // The node-redis arm's call needs the project-local helper whether this run wired
  // it or prints it as guidance (as the barrels above are written for guidance that
  // names them); an existing file is the user's.
  if ((installing || configWired) && transport?.clients.includes('redis')) {
    const path = joinPath(dir, NODE_REDIS_MODULE_PATH);
    try {
      await deps.fs.readFile(path);
    } catch {
      const file = nodeRedisModuleFile();
      edits.push({ path, contents: file.contents });
    }
  }
  // The barrels exist whether or not the config could be rewritten: the printed
  // guidance names them, and an import of a missing module would not compile.
  // Written on a real install, AND whenever the config was just wired to read
  // them — re-adding an installed package to a config with no provider call
  // still wires it, and that import must resolve. A re-add that edits nothing
  // writes nothing.
  for (const file of installing || configWired ? (seam?.files ?? []) : []) {
    const path = joinPath(dir, file.path);
    try {
      await deps.fs.readFile(path);
    } catch {
      edits.push({ path, contents: file.contents });
    }
  }

  // Every template but the full-stack one has always had the file; a full-stack
  // project has it since its generated tests build the application through it.
  const testsBuildThroughSupport =
    !installedAfter.has('react-router-plugin') ||
    (await readExistingText(deps.fs, joinPath(dir, APP_SUPPORT_PATH))) !== undefined;

  if (selected?.connection !== undefined && memberRedis?.manifest.broker !== selected.name) {
    const { variable, localDefault } = selected.connection;
    // The dotenv pair `setu new --broker` writes, appended here only where the
    // variable is absent: an existing value (or a file the project removed) is the
    // developer's, and a re-add finds the row and writes nothing.
    // The file the app loads, read from its configuration (`localDotenvPath`). A
    // project with no configuration keeps the `.env` convention; a configuration
    // that loads no dotenv file but `.env.test`, or names it in a way the CLI
    // cannot read, gets no guess.
    const declaration = (await readDeclaration()) ?? ({ kind: 'paths', paths: ['.env'] } as const);
    const envFile = declaration.kind === 'paths' ? localDotenvPath(declaration.paths) : undefined;
    const updated: string[] = [];
    const lacking: string[] = [];
    const variables = brokerEnvVariables(selected);
    const addedVariables = new Set<string>();
    let localText: string | undefined;
    if (envFile !== undefined) {
      for (const [file, example] of [
        [envFile, false],
        [`${envFile}.example`, true],
      ] as const) {
        const path = joinPath(dir, file);
        const text = await readProjectText(deps, path, file);
        if (text === null) return EXIT_ERROR;
        if (text === undefined) {
          lacking.push(file);
          continue;
        }
        if (file === envFile) localText = text;
        let appended = text;
        for (const row of variables) {
          const next = withEnvVariable(appended, [row], example ? '' : (row.develop ?? ''));
          if (next !== undefined) {
            appended = next;
            addedVariables.add(row.name);
          }
        }
        if (appended === text) continue;
        edits.push({ path, contents: appended });
        updated.push(file);
      }
    }
    if (envFile !== undefined && localText !== undefined && lacksEnvValue(localText, variable))
      deps.log(lacksValueNotice(variable, envFile));
    deps.log(`Connection: ${variable} (local default ${localDefault}).`);
    for (const entry of selected.connection.emulator ?? [])
      deps.log(
        `  ${entry.variable} names the local emulator (${entry.localDefault}); leave it unset for the real service.`,
      );
    const names = variables.map((row) => row.name);
    if (selected.connection.note !== undefined) deps.log(selected.connection.note);
    // The tests read no other dotenv file, so without these they reach the real service.
    const testRows = variables.filter((row) => row.inTests === true);
    if (testRows.length > 0 && (installing || configWired)) {
      const planned = await planTestSecrets(deps, {
        dir,
        runtime,
        config: configText,
        envFile,
        names: [],
        values: Object.fromEntries(testRows.map((row) => [row.name, row.develop ?? ''])),
        secret: deps.secret ?? generateSecret,
        edits,
      });
      if (planned === undefined) return EXIT_ERROR;
    }
    if (updated.length > 0) {
      const verb = args.flags['dry-run'] === true ? 'Would add' : 'Added';
      deps.log(`  ${verb} ${[...addedVariables].join(', ')} to ${updated.join(' and ')}.`);
    }
    if (lacking.length > 0) {
      // With only the example file missing, the local file already names the variables.
      const advice = lacking[0] === envFile ? `; ${setWhereRead(names)}` : '';
      deps.log(`  No ${lacking.join(' or ')} here${advice}.`);
    }
    if (envFile === undefined) deps.log(unwrittenVariablesLine(declaration, names));
    const composePath = joinPath(dir, BROKER_COMPOSE_FILE);
    const existingCompose = await readProjectText(deps, composePath, BROKER_COMPOSE_FILE);
    if (existingCompose === null) return EXIT_ERROR;
    // An existing Compose file gains only the service it lacks. A
    // batch creates the one file from every selected backing (§3.15), so the
    // request that creates it also carries the later requests' services.
    const projectName = await projectComposeName(deps.fs, dir);
    for (const file of brokerComposeFiles([selected, ...(batchBackings ?? [])], projectName)) {
      const path = joinPath(dir, file.path);
      if ((await findExisting(deps.fs, [{ ...file, path }])).length > 0) continue;
      createOnlyPaths.add(path);
      edits.push({ path, contents: file.contents });
    }
    const missing =
      existingCompose === undefined ? undefined : missingComposeServices(existingCompose, selected);
    const extended =
      existingCompose === undefined ? undefined : withComposeServices(existingCompose, selected);
    const toPaste = extended === undefined ? missing : undefined;
    const nameLine =
      existingCompose === undefined ? undefined : missingComposeName(existingCompose, projectName);
    if (nameLine !== undefined) {
      deps.log(
        `  ${BROKER_COMPOSE_FILE} shows no top-level name: line; unless it names its project another way, add this near the top, and keep the rest:`,
      );
      deps.log(nameLine);
    }
    if (extended !== undefined) {
      edits.push({ path: composePath, contents: extended });
      deps.log(`  ${BROKER_COMPOSE_FILE} gains the ${selected.name} service.`);
    } else if (toPaste !== undefined) {
      deps.log(
        `  ${BROKER_COMPOSE_FILE} exists and has no ${selected.name} service; add this under services: and keep the rest:`,
      );
      // Unprefixed: the block is printed at the file's own indentation, ready to paste.
      for (const line of toPaste.split('\n')) deps.log(line);
    }
    // After the Compose plan: this run creates the file when it is absent, and an
    // existing one lacking the service has just been given the block to paste.
    // Every connected backend, not Redis alone: the app and its generated tests
    // connect during startup, so a run with the backend down fails on any of them.
    if (configWired && (searchDirs.length === 1 || memberRedis !== undefined)) {
      const label = BROKER_LABELS[selected.name];
      deps.log(
        `  The app and generated tests now connect to ${label} ${connectionTarget(selected.connection)} during startup.`,
      );
      const services = selected.compose?.dependsOn ?? [];
      if (services.length > 0) {
        if (!(await planLocalServicesReadme(deps, dir, edits))) return EXIT_ERROR;
        const start = `docker compose -f ${BROKER_COMPOSE_FILE} up -d ${services.join(' ')}`;
        deps.log(
          toPaste === undefined
            ? `  Start ${label}: ${start}`
            : `  After adding that service, start ${label}: ${start}`,
        );
      }
      if (memberRedis !== undefined) {
        // The workspace's own Compose file and manifests know only its broker.
        const member = memberRedis.member.name;
        deps.log(`  Run that command in ${MEMBERS_DIR}/${member}.`);
        deps.log(
          `  The workspace's ${BROKER_COMPOSE_FILE} and its cluster start no ${label}, and in a container 127.0.0.1 is the member itself. ` +
            `Provide one that ${member} can reach, and set ${variable} to it: for Compose in a second file passed with -f, for the cluster in k8s/secrets/${member}/.env.`,
        );
      }
      if (testsBuildThroughSupport) {
        const factory = ZERO_CONFIG_WIRINGS.get(bare)!.symbol;
        deps.log(
          `  To keep generated tests offline, edit the call in test/support/app.ts, the one place every generated in-process test builds the application:`,
        );
        deps.log(`  import { ${factory} } from '@setu-ts/${bare}';`);
        // Beside agent-runs the generated tests boot AgentRunsPlugin, where a definition
        // with `transactionalTools` refuses a plain idempotency store: the override
        // carries the transactional option and the import it reads — also when the
        // config's own call already meets it, since the override replaces that call.
        if (transactionalIdempotency) {
          deps.log("  import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';");
          deps.log(
            `  return createTestApp({ app: await createApp(), without: ['${bare}'], overrides: [${factory}({ ${TRANSACTIONAL_STORE_OPTION} })] });`,
          );
        } else {
          deps.log(
            `  return createTestApp({ app: await createApp(), without: ['${bare}'], overrides: [${factory}()] });`,
          );
        }
      }
    }
  }

  // The variables no dotenv file received: one line at the end names them.
  const unwritten: string[] = [];
  // The variables the printed mail options read, so the pasted call has values to read.
  if (bare === 'mail-plugin' && runtime !== 'cloudflare-workers') {
    for (const variable of MAIL_ENV[backendArm] ?? []) {
      const env = await planVariable(edits, variable, variable.develop ?? '');
      if (!env.ok) return EXIT_ERROR;
      if (env.envFile !== undefined && variable.develop === '' && env.lacksValue)
        deps.log(lacksValueNotice(variable.name, env.envFile));
      if (env.envFile === undefined) unwritten.push(variable.name);
    }
    if (backendArm === 'smtp') {
      // The README claims follow the registration (§3.2): the Mailpit section
      // and the /health sentence are written only when this run wrote the call
      // or the full-stack mail arm; otherwise the Compose service is still
      // created, and the sentence says what it does without claiming health.
      if (
        !(await planComposeService(
          deps,
          dir,
          edits,
          createOnlyPaths,
          MAILPIT_BACKING,
          configWired
            ? 'Local mail goes to Mailpit (inbox at http://localhost:8025); the mail health indicator and /health stay up only while it runs.'
            : configSource !== undefined &&
                starterArmSet(configSource, 'mail', true) === true &&
                composingStarter(configSource) !== undefined
              ? "Mailpit (inbox at http://localhost:8025) receives mail once the starter's existing mail option uses the smtp provider; the option was left as it is."
              : configSource !== undefined && factoryCallsProvider(configSource, bare, 'MailPlugin')
                ? 'Mailpit (inbox at http://localhost:8025) receives mail once the existing MailPlugin call uses the smtp provider; the existing call was left as it is.'
                : 'Mailpit (inbox at http://localhost:8025) receives mail once MailPlugin is registered with the smtp provider.',
          configWired,
          batchBackings,
        ))
      )
        return EXIT_ERROR;
    }
    if (configWired && backendArm === 'ses')
      deps.log(
        '  SES needs AWS credentials and a region where the app runs: AWS_REGION with AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, a profile, or a role, and MAIL_FROM verified in SES. Until it has them every send fails, and the mail health indicator and /health report down.',
      );
    if (
      testsBuildThroughSupport &&
      (backendArm === 'smtp' || (configWired && backendArm === 'ses'))
    ) {
      deps.log(
        '  To keep generated tests offline, replace the provider in test/support/app.ts, the one place every generated in-process test builds the application:',
      );
      deps.log("  import { MailPlugin } from '@setu-ts/mail-plugin';");
      deps.log(
        `  return createTestApp({ app: await createApp(), without: ['mail-plugin'], overrides: [MailPlugin({ defaults: { from: '${MAIL_FROM_PLACEHOLDER}' } })] });`,
      );
    }
  }
  if (bare === 'storage-plugin' || bare === 'audit-plugin') {
    const audit = bare === 'audit-plugin';
    for (const variable of audit ? [] : (STORAGE_ENV[backendArm] ?? [])) {
      const env = await planVariable(edits, variable, '');
      if (!env.ok) return EXIT_ERROR;
      if (env.envFile === undefined) unwritten.push(variable.name);
    }
    // The folder or file this registration writes to, if any.
    const written = audit
      ? backendArm === 'file'
        ? AUDIT_FILE
        : undefined
      : backendArm === 'local'
        ? LOCAL_STORAGE_FOLDER
        : undefined;
    const ignored = audit ? `${written}` : `${written}/`;
    const holds = audit ? 'it holds the audit trail' : 'it holds uploaded files';
    const elsewhere =
      written !== undefined && (audit ? auditsElsewhere : storesElsewhere)(configSource);
    if (written !== undefined && !elsewhere) {
      for (const file of ['.gitignore', '.dockerignore'] as const)
        if (
          !(await planIgnoreEntries(
            deps,
            dir,
            edits,
            file,
            [`/${ignored}`],
            holds,
            args.flags['dry-run'] === true,
          ))
        )
          return EXIT_ERROR;
      const workspace = await workspaceMemberOf(deps.fs, dir);
      if (workspace !== undefined) {
        writeRoot = workspace.root;
        const planned = await planMemberIgnores(
          deps,
          workspace,
          [ignored],
          holds,
          args.flags['dry-run'] === true,
          edits,
        );
        if (!planned) return EXIT_ERROR;
      }
      const manifest = runtime === 'deno' ? await denoManifest(deps, dir) : undefined;
      if (manifest === null) return EXIT_ERROR;
      if (manifest !== undefined) {
        const path = joinPath(dir, manifest.file);
        const planned = edits.findIndex((edit) => edit.path === path);
        const base = edits[planned]?.contents ?? manifest.source;
        const grant = withWriteGrant(base, `./${written}`);
        if (grant.contents !== base) {
          if (planned >= 0) edits.splice(planned, 1);
          edits.push({ path, contents: grant.contents });
        }
        if (grant.byHand.length > 0)
          readGrantNotes.push(
            `  Add --allow-read=./${written} and --allow-write=./${written} to the ${grant.byHand.join(', ')} ${grant.byHand.length === 1 ? 'task' : 'tasks'} in ${manifest.file}: without it ${audit ? 'an entry is refused' : 'the app does not start'}.`,
          );
      }
    }
    const note = (audit ? AUDIT_NOTES : STORAGE_NOTES)[backendArm];
    const chosen = args.flags[audit ? 'storage' : 'provider'] !== undefined;
    if (note !== undefined && !elsewhere && (configWired || chosen)) {
      deps.log(note);
      if (audit) deps.log(AUDIT_OWN_CODE);
      if (written !== undefined && (runtime === 'node' || runtime === 'bun' || runtime === 'deno'))
        deps.log(
          audit
            ? '  In a container, pass options: { path } on a volume its user can write' +
                `${runtime === 'deno' ? ', and add --allow-write for it to the CMD of the Dockerfile' : ''}: without it an entry is refused there.`
            : `  In a container, mount a volume its user can write at ./${written}` +
                `${runtime === 'deno' ? `, and add --allow-write=./${written} to the CMD of the Dockerfile` : ''}: without it the app does not start there.`,
        );
    }
  }
  if (bare === 'mail-plugin') {
    const existing = configSource === undefined ? undefined : mailOptions(configSource);
    const senderless = !configWired && existing !== undefined && lacksMailSender(existing);
    // An existing registration with a sender of its own needs no variable, unless
    // a provider was chosen: its printed call reads one.
    if (configWired || existing === undefined || senderless || args.flags.provider !== undefined) {
      const env =
        runtime === 'cloudflare-workers'
          ? undefined
          : await planVariable(edits, MAIL_FROM, MAIL_FROM_PLACEHOLDER);
      if (env?.ok === false) return EXIT_ERROR;
      if (env !== undefined && env.envFile === undefined) unwritten.push(MAIL_FROM.name);
      const place =
        runtime === 'cloudflare-workers' ? 'MAIL_FROM under [vars] in wrangler.toml' : 'MAIL_FROM';
      if (senderless)
        deps.log(
          `  The mail registration in setu.config.ts was left as it is and has no sender, so a message that names none is refused. Add to its options, and set ${place} to your own address before production: ${mailSenderOption(runtime)}`,
        );
      else if (configWired || existing === undefined)
        deps.log(
          `  A message that names no sender is sent from ${MAIL_FROM_PLACEHOLDER} until you set ${place}; set your own address before production.`,
        );
    }
  }

  // The adapters that need an application-owned client get it in a CLI-written
  // module, its connection in the dotenv pair, and a local Compose service, so
  // the printed registration runs as pasted and `setu check` can still read the
  // configuration (templates/vector-store-module.ts).
  // Workers takes only the memory adapter from this command, and an isolate's
  // memory does not outlive it: name the durable index the platform offers.
  if (bare === 'vector-store-plugin' && runtime === 'cloudflare-workers') {
    deps.log(
      "  MemoryVectorStore keeps vectors in one isolate's memory, lost between requests. For a durable index, pass a Vectorize binding: adapter: new VectorizeVectorStore({ index: env.DOCUMENTS_INDEX }), from '@setu-ts/cloudflare-plugin' (its README's Vectorize section).",
    );
  }
  if (bare === 'agent-runs-plugin') {
    const modulePath = joinPath(dir, AGENT_RUNS_MODULE_PATH);
    if ((await readExistingText(deps.fs, modulePath)) === undefined) {
      createOnlyPaths.add(modulePath);
      edits.push({ path: modulePath, contents: agentRunsModuleFile(runtime).contents });
      deps.log(
        `${AGENT_RUNS_MODULE_PATH} holds one example run. The app starts with it, but a run fails until you choose its model there.`,
      );
    } else {
      deps.log(`left ${AGENT_RUNS_MODULE_PATH} unchanged: already present.`);
    }
    if (!databaseRegistered)
      deps.log('  Register it after DatabasePlugin: the app does not start without one.');
    if ((await existingDrizzleDialect(deps.fs, dir)) === 'postgresql') {
      const ownSchema = await namesOtherDrizzleSchema(deps.fs, dir);
      const schemaPath = joinPath(dir, DRIZZLE_SCHEMA_PATH);
      const schema = await readProjectText(deps, schemaPath, DRIZZLE_SCHEMA_PATH);
      if (schema === null) return EXIT_ERROR;
      const tablesPath = joinPath(dir, AGENT_RUN_TABLES_PATH);
      if ((await readExistingText(deps.fs, tablesPath)) === undefined) {
        createOnlyPaths.add(tablesPath);
        edits.push({ path: tablesPath, contents: agentRunTablesFile().contents });
      } else {
        deps.log(`left ${AGENT_RUN_TABLES_PATH} unchanged: already present.`);
      }
      if (ownSchema) {
        deps.log(
          `  drizzle.config.ts names a schema of its own: export the tables from it too (export * from '…/agent-run-tables.ts').`,
        );
      } else if (schema === undefined) {
        createOnlyPaths.add(schemaPath);
        edits.push({ path: schemaPath, contents: `${AGENT_RUN_TABLES_EXPORT}\n` });
      } else if (!schema.includes('./agent-run-tables')) {
        edits.push({
          path: schemaPath,
          contents: `${schema}${schema === '' || schema.endsWith('\n') ? '' : '\n'}${AGENT_RUN_TABLES_EXPORT}\n`,
        });
      }
      // When the generated client module is there, its table map is built from
      // the schema's own exports, so the runs' tables join it by their names.
      // A module of the project's own at that path has no such map to name.
      const generatedClient =
        (await readExistingText(deps.fs, joinPath(dir, DATABASE_CLIENT_PATH)))?.includes(
          `function ${DATABASE_OPTIONS_FACTORY}(`,
        ) === true;
      deps.log(
        generatedClient
          ? `  Runs need four tables: add ...schema.${AGENT_RUN_TABLES} to drizzleTables in ${DATABASE_CLIENT_PATH}, then run db:generate and db:migrate.`
          : `  Runs need four tables: pass ...${AGENT_RUN_TABLES} from ${AGENT_RUN_TABLES_PATH} in DatabasePlugin's drizzleTables, then run db:generate and db:migrate.`,
      );
    } else {
      deps.log(
        `  On a database other than the memory one, runs need four tables: ${siteUrl('packages/agent-runs-plugin/#tables')}`,
      );
    }
  }
  if (bare === 'vector-store-plugin' && (backendArm === 'qdrant' || backendArm === 'pgvector')) {
    const modulePath = joinPath(dir, VECTOR_STORE_MODULE_PATH);
    if ((await readExistingText(deps.fs, modulePath)) === undefined) {
      createOnlyPaths.add(modulePath);
      edits.push({
        path: modulePath,
        contents: vectorStoreModuleFile(backendArm, runtime).contents,
      });
      deps.log(
        `${VECTOR_STORE_MODULE_PATH} builds the ${backendArm} adapter; pass ${VECTOR_STORE_FACTORY}() as the plugin's adapter.`,
      );
    } else {
      deps.log(`left ${VECTOR_STORE_MODULE_PATH} unchanged: already present.`);
    }
    const { variable, localDefault, testDefault } = VECTOR_STORE_CONNECTION[backendArm];
    const env = await planVariable(
      edits,
      {
        name: variable,
        develop: localDefault,
        description:
          backendArm === 'qdrant'
            ? `${variable} is the Qdrant URL the vector store connects to.`
            : `${variable} is the PostgreSQL connection URL the vector store connects to.`,
      },
      localDefault,
    );
    if (!env.ok) return EXIT_ERROR;
    // Without an address in `.env.test`, tests write to the development database.
    if (
      testDefault !== undefined &&
      runtime !== 'cloudflare-workers' &&
      (await planTestSecrets(deps, {
        dir,
        runtime,
        config: configText,
        envFile: env.envFile,
        names: [],
        values: { [variable]: testDefault },
        secret: deps.secret ?? generateSecret,
        edits,
      })) === undefined
    )
      return EXIT_ERROR;
    if (env.envFile !== undefined && env.lacksValue)
      deps.log(lacksValueNotice(variable, env.envFile));
    if (env.envFile === undefined) unwritten.push(variable);
    if (
      !(await planComposeService(
        deps,
        dir,
        edits,
        createOnlyPaths,
        VECTOR_STORE_COMPOSE[backendArm],
        `The app connects to ${backendArm === 'qdrant' ? 'Qdrant' : 'PostgreSQL with pgvector'} at ${variable} during startup.`,
        true,
        batchBackings,
      ))
    )
      return EXIT_ERROR;
  }

  if (unwritten.length > 0) {
    const declaration = await readDeclaration();
    if (declaration !== undefined) deps.log(unwrittenVariablesLine(declaration, unwritten));
  }

  let defaultedConfig: { readonly name: string; readonly path: string } | undefined;
  if (bare === 'database-plugin' && runtime !== 'cloudflare-workers') {
    // The unit tests of a full-stack module take their context from one file.
    const contextPath = joinPath(dir, MODULE_CONTEXT_PATH);
    const context = await readExistingText(deps.fs, contextPath);
    const withDatabase = renderModuleContextSupport(true);
    if (context !== undefined && !sameButFormatted(context, withDatabase)) {
      if (sameButFormatted(context, renderModuleContextSupport(false)))
        edits.push({ path: contextPath, contents: withDatabase });
      else if (!context.includes('DatabasePlugin'))
        deps.log(
          `  ${MODULE_CONTEXT_PATH} was edited, so it was left alone: start its test application with DatabasePlugin({ type: 'memory' }) for services that read the database.`,
        );
    }
    // The paths the configuration declares, `.env` when none is readable: the
    // rendered drizzle/prisma config reads exactly those files.
    const declared = configText === undefined ? undefined : await readDeclaration();
    const envPaths = declared?.kind === 'paths' ? declared.paths : ['.env'];
    const config = databaseConfig(
      backendArm,
      // The dialect the project actually runs: a kept config's dialect wins over
      // the flag, so the dotenv names the URL the app's server speaks.
      schemaDialect,
      envPaths,
      runtime,
      (await envDestination()) !== undefined,
    );
    if (config !== undefined) {
      const env = await planVariable(
        edits,
        {
          name: 'DATABASE_URL',
          develop: config.localUrl,
          description: config.localUrl.startsWith('file:')
            ? 'DATABASE_URL is a libsql file URL, for example file:./local.db.'
            : 'DATABASE_URL is a PostgreSQL connection URL: postgresql://user:password@host:port/database.',
        },
        config.localUrl,
      );
      if (!env.ok) return EXIT_ERROR;
      if (env.envFile !== undefined && env.lacksValue)
        deps.log(lacksValueNotice('DATABASE_URL', env.envFile));
      if (env.envFile === undefined)
        deps.log(
          `Set DATABASE_URL (local default ${config.localUrl}) in the environment that runs db:generate/db:migrate.`,
        );
      // A PostgreSQL database is a local service like every other backing: the
      // app's schema tools and the app itself reach it at DATABASE_URL, and
      // Compose is how a developer starts it. Only PostgreSQL gets one: the
      // dialect the project runs decides, and a kept SQLite or other config
      // keeps what it is.
      if (schemaDialect === 'postgresql') {
        if (
          !(await planComposeService(
            deps,
            dir,
            edits,
            createOnlyPaths,
            POSTGRES_COMPOSE,
            "The app's database tools connect to PostgreSQL at DATABASE_URL.",
            true,
            batchBackings,
          ))
        )
          return EXIT_ERROR;
      }
      const workspace = await workspaceMemberOf(deps.fs, dir);
      // Only for the address this command writes: one the developer chose names a server that the
      // local stack must not replace.
      if (workspace !== undefined && schemaDialect === 'postgresql' && env.envFile !== undefined) {
        const texts: (string | undefined)[] = [];
        for (const file of envPaths) {
          const path = joinPath(dir, file);
          const text =
            edits.find((edit) => edit.path === path)?.contents ??
            (await readProjectText(deps, path, file));
          if (text === null) return EXIT_ERROR;
          texts.push(text);
        }
        if (loadsEnvValue(texts, 'DATABASE_URL', config.localUrl)) {
          if (!(await planMemberPostgres(deps, workspace, edits))) return EXIT_ERROR;
          writeRoot = workspace.root;
          deps.log(
            `  The workspace's docker/compose.yaml gives ${workspace.member.name} a PostgreSQL server of its own, ${memberPostgresService(workspace.member.name)}.`,
          );
        } else {
          // Compose hands a member its `.env` only, so an address set elsewhere stays outside.
          const from = envPaths.find((_file, index) => assignsEnv(texts[index], 'DATABASE_URL'));
          if (from !== undefined && from !== '.env')
            deps.log(
              `  DATABASE_URL comes from ${escapeName(from)}. The workspace's docker/compose.yaml passes on only .env: ` +
                `give ${workspace.member.name} the address there under "environment".`,
            );
        }
      }
      // The tests write records, so they get a database of their own beside the developer's.
      const testUrl = testDatabaseUrl(config.localUrl, workspace?.member.name);
      const testValues = await planTestSecrets(deps, {
        dir,
        runtime,
        config: configText,
        envFile: env.envFile,
        names: [],
        values: { DATABASE_URL: testUrl },
        secret: deps.secret ?? generateSecret,
        edits,
      });
      if (testValues === undefined) return EXIT_ERROR;
      // Both files that start the application for tests check the address first.
      const checking: string[] = [];
      const supportParser = await loadConfigParser();
      const editedSupport = (file: string): void =>
        deps.log(
          `  ${file} was edited, so it was left alone. Check the address before createApp(): throw ` +
            'when .env.test names no DATABASE_URL, its address contains ${, or process.env.DATABASE_URL is another address. ' +
            'A PostgreSQL address also needs a database name.',
        );
      for (const [file, written, checked] of [
        [APP_SUPPORT_PATH, renderTestAppSupport(), renderTestAppSupport(true)],
        [TEST_SERVER_PATH, renderTestServerWithoutDatabaseCheck(), renderTestServer(runtime)],
      ] as const) {
        const path = joinPath(dir, file);
        const current = await readExistingText(deps.fs, path);
        if (current === undefined) continue;
        const support = parseFile(supportParser, current, false, file);
        if (support === undefined) {
          editedSupport(file);
          continue;
        }
        if (callsTestDatabaseCheck(support.program)) {
          checking.push(file);
          continue;
        }
        // A formatter adds brackets too, so the text as the project lays it out counts as well.
        const [laidOut] = await formatForTarget(
          [{ path, contents: written }],
          runtime,
          dir,
          () => {},
          undefined,
          deps,
        );
        if ([written, laidOut!.contents].some((text) => sameButFormatted(current, text))) {
          edits.push({ path, contents: checked });
          checking.push(file);
        } else editedSupport(file);
      }
      const migratePath = joinPath(dir, MIGRATE_TEST_PATH);
      if ((await readExistingText(deps.fs, migratePath)) === undefined) {
        createOnlyPaths.add(migratePath);
        edits.push({
          path: migratePath,
          contents: migrateTestScript(backendArm, schemaDialect, runtime),
        });
      }
      const testAddress = parseNodeEnv(testValues)['DATABASE_URL'];
      const noTestAddress = testAddress === undefined || testAddress.trim() === '';
      const stops =
        checking.length === 0 || !noTestAddress
          ? ''
          : `: those that use ${checking.join(' or ')} stop with an error`;
      if (noTestAddress)
        deps.log(
          configText !== undefined && configNamesEnvTest(configText)
            ? `  The tests have no database of their own while setu.config.ts names .env.test${stops}.`
            : `  The tests have no database of their own until .env.test names one as DATABASE_URL${stops}. Then run db:migrate:test before them, and again after every new migration.`,
        );
      else if (testAddress.includes('${')) deps.log(`  ${TEST_DATABASE_REFERENCE}`);
      else if (postgresAddressNeedsDatabase(testAddress))
        deps.log(`  ${TEST_DATABASE_NAME_REQUIRED}`);
      else
        deps.log(
          `  The tests have their own database, ${
            // A project's own address may hold a real password.
            testAddress === testUrl
              ? `${testUrl} (DATABASE_URL in .env.test; change it there if your server is another)`
              : 'the one .env.test names'
          }. Run db:migrate:test before them, and again after every new migration.`,
        );
      // A file database lives in the project: never committed, never copied into an image.
      // One path rule decides for every address this run knows: the local and test ones it
      // writes, the one .env.test names, and the one the project's dotenv file holds.
      const files = new Set<string>();
      const unspelled: string[] = [];
      const unresolved: string[] = [];
      const keepOut = (address: string, from: string) => {
        const file = databaseFilePath(address, dir);
        if (file.kind === 'inside') files.add(file.path);
        else if (file.kind === 'unwritable') unspelled.push(from);
        else if (file.kind === 'unresolved') unresolved.push(from);
      };
      const localFile = databaseFilePath(config.localUrl, dir);
      if (localFile.kind === 'inside') {
        files.add(localFile.path);
        // testUrl is a file: URL exactly when the local one is.
        const testFile = databaseFilePath(testUrl, dir);
        if (testFile.kind === 'inside') files.add(testFile.path);
        keepOut(testAddress ?? '', ENV_TEST_FILE);
        // The value a dotenv file already assigns counts, in every file the project
        // loads: an earlier one overrides the one this run writes to.
        const loaded = env.envFile === undefined ? [] : [...envPaths, env.envFile];
        for (const envFile of new Set(loaded.filter((path) => !isEnvTestPath(path)))) {
          const dotenvPath = joinPath(dir, envFile);
          // What the project loads is the text this run planned, else the file as it stands.
          const dotenvText =
            edits.find((edit) => edit.path === dotenvPath)?.contents ??
            (await readProjectText(deps, dotenvPath, envFile));
          if (dotenvText === null) return EXIT_ERROR;
          const held = dotenvSecret(dotenvText ?? '', 'DATABASE_URL', runtime);
          if (held.kind === 'value') keepOut(held.value, envFile);
          else if (held.kind !== 'absent') unresolved.push(envFile);
        }
      }
      // Where a name no ignore entry can spell belongs: in a member the member's own
      // .dockerignore is read by nothing, so there the record is the manifest's.
      const byHand =
        workspace === undefined
          ? '.gitignore and .dockerignore'
          : `.gitignore and deploy.dockerignore in ${WORKSPACE_MANIFEST}`;
      const afterwards =
        workspace === undefined ? '' : ', then run setu sync at the workspace root';
      for (const from of unspelled)
        deps.log(
          `  The file ${escapeName(from)} names was not added to ${byHand}: add it and its -* companions there${afterwards}.`,
        );
      for (const from of unresolved)
        deps.log(
          `  The CLI cannot tell which database DATABASE_URL in ${escapeName(from)} names. If it is a file in the project, add it and its -* companions to ${byHand}${afterwards}.`,
        );
      for (const file of files) {
        for (const ignore of ['.gitignore', '.dockerignore'] as const)
          if (
            !(await planIgnoreEntries(
              deps,
              dir,
              edits,
              ignore,
              [file, `${file}-*`],
              'it is the local SQLite database',
              args.flags['dry-run'] === true,
            ))
          )
            return EXIT_ERROR;
      }
      if (workspace !== undefined && files.size > 0) {
        // A member's own .dockerignore is read by nothing: the build context is the
        // workspace root, and the Bun and Deno images copy the member's folder whole.
        writeRoot = workspace.root;
        if (
          !(await planMemberIgnores(
            deps,
            workspace,
            [...files].flatMap((file) => [file, `${file}-*`]),
            'it is the local SQLite database',
            args.flags['dry-run'] === true,
            edits,
          ))
        )
          return EXIT_ERROR;
      }
      // drizzle-kit writes its snapshots with its own JSON layout, which the
      // project's format check would otherwise reject after the first db:generate.
      if (
        backendArm === 'drizzle' &&
        runtime !== 'deno' &&
        !(await planIgnoreEntries(
          deps,
          dir,
          edits,
          '.prettierignore',
          ['drizzle/'],
          'drizzle-kit writes the migrations there',
          args.flags['dry-run'] === true,
        ))
      )
        return EXIT_ERROR;
      if (databaseUnderSrc === true)
        deps.log(
          `A file under src/ already names DatabasePlugin, so this run wrote no registration and no src/database/ files. Register the database once, there or in setu.config.ts.`,
        );
      // A kept drizzle.config.ts may name a schema of its own.
      const ownSchema = backendArm === 'drizzle' && (await namesOtherDrizzleSchema(deps.fs, dir));
      const schemaReady =
        ownSchema ||
        drizzleFiles ||
        (await readExistingText(deps.fs, joinPath(dir, config.schema))) !== undefined;
      deps.log(
        `Schema migrations read ${ownSchema ? 'the schema drizzle.config.ts names' : config.schema}${schemaReady ? '' : `; create it using ${siteUrl(`packages/database-plugin/#${backendArm === 'drizzle' ? 'drizzle-pool-setup' : 'prisma-7-setup'}`)} (${backendArm === 'drizzle' ? 'Drizzle pool setup' : 'Prisma 7 setup'})`}. Data migrations use setu g migration and src/migrations/run.ts.`,
      );
      const path = joinPath(dir, config.path);
      const existingConfig = await readExistingText(deps.fs, path);
      if (existingConfig === undefined) {
        createOnlyPaths.add(path);
        edits.push({ path, contents: config.contents });
        if (declared?.kind === 'unreadable') defaultedConfig = { name: config.path, path };
      } else {
        // Create-only, so a re-add never rewrites it; say so, and say when it
        // disagrees with this run's dialect, since the install line follows the run.
        const requested = typeof dialectFlag === 'string' ? dialectFlag : 'postgresql';
        deps.log(
          backendArm === 'drizzle' &&
            keptDialect !== undefined &&
            typeof dialectFlag === 'string' &&
            keptDialect !== requested
            ? `left ${config.path} unchanged: it uses dialect '${keptDialect}', not '${requested}'. Edit it and DATABASE_URL to switch; until then the ${keptDialect} driver is the one the app needs.`
            : backendArm === 'drizzle' && keptDialect === undefined
              ? `left ${config.path} unchanged: already present; the CLI cannot read its dialect, so this run follows --dialect ${requested}.`
              : `left ${config.path} unchanged: already present.`,
        );
      }
      // The database files this run writes beside the registration it wired:
      // the schema the tables are exported from, and the client module the
      // registration calls. Create-only — they are the application's own from
      // here on, like the schema-tool config above them. The refusals above
      // guarantee the dialect is one this task scaffolds.
      if (drizzleFiles) {
        const dialect = schemaDialect as DatabaseDialect;
        createOnlyPaths.add(joinPath(dir, DATABASE_SCHEMA_PATH));
        edits.push({
          path: joinPath(dir, DATABASE_SCHEMA_PATH),
          contents: databaseSchemaFile(dialect).contents,
        });
        createOnlyPaths.add(joinPath(dir, DATABASE_CLIENT_PATH));
        edits.push({
          path: joinPath(dir, DATABASE_CLIENT_PATH),
          contents: databaseClientFile(dialect, runtime).contents,
        });
        deps.log(
          `${DATABASE_SCHEMA_PATH} holds the tables; ${DATABASE_CLIENT_PATH} builds the options DatabasePlugin registers.`,
        );
        if (schemaDialect === 'postgresql')
          deps.log('  Next: start the PostgreSQL service that DATABASE_URL names.');
        deps.log(
          `  Next: export a table from ${DATABASE_SCHEMA_PATH}, then run db:generate and db:migrate.`,
        );
      }
    }
  }
  let existingSources: string | undefined;
  try {
    existingSources = new TextDecoder().decode(
      await deps.fs.readFile(joinPath(dir, DEVTOOL_SOURCES_MODULE)),
    );
  } catch {
    // A project without this managed module has not opted into source wiring.
  }
  if (existingSources !== undefined) {
    const installed = installedAfter;
    const names = await readDevtoolSourceNames(deps.fs, dir, installed, configSource ?? '');
    const sources = renderDevtoolSources(installed, names);
    const sourcesPath = joinPath(dir, sources.path);
    if (existingSources !== sources.contents) {
      edits.push({ path: sourcesPath, contents: sources.contents });
    }
    if (configSource !== undefined) {
      const wiring = withDevtoolSourceWiring(
        configSource,
        installed,
        names.customBackplane === true,
      );
      for (const line of wiring.setup) deps.log(`  In setu.config.ts: ${escapeName(line)}`);
      for (const line of wiring.manual) {
        deps.log(`  Configure the development source: ${escapeName(line)}`);
      }
      if (wiring.source !== configSource) {
        const configEdit = edits.findIndex((edit) => edit.path === configPath);
        if (configEdit >= 0) edits.splice(configEdit, 1);
        edits.push({ path: configPath, contents: wiring.source });
        configSource = wiring.source;
      }
    }
  }

  if (bare === 'view-plugin') {
    const pluginOnly = args.flags['plugin-only'] === true || starter;
    if (starter && moduleFlag !== undefined) {
      deps.error(
        `--module ${escapeName(String(moduleFlag))} is not supported by full-stack add view; React Router owns pages.`,
      );
      // The template refuses the flag, not the command line.
      return EXIT_ERROR;
    }
    // The example page is a controller, so it follows the controller rule: a
    // flat project keeps it in src/controllers/, a modular one in a module.
    const diagnosis = await diagnoseProject(deps.fs, dir, await detectPlugins(deps.fs, dir));
    if (refuseParseTimeout(diagnosis, deps.error)) return EXIT_ERROR;
    const module = typeof moduleFlag === 'string' ? moduleFlag : undefined;
    if (module !== undefined && diagnosis.modules.length === 0) {
      deps.error(
        `This project has no modules; drop --module, or run \`${cliInvocation(runtime)} g module ${escapeName(module)}\` first.`,
      );
      return EXIT_ERROR;
    }
    if (!pluginOnly && module === undefined && diagnosis.layout !== 'flat') {
      deps.error(
        `This project uses modules; pass --module <name> to place the views controller (existing: ${diagnosis.modules.map(escapeName).join(', ')}).`,
      );
      // The project's layout refuses the omission, not the command line.
      return EXIT_ERROR;
    }
    if (module !== undefined && !diagnosis.modules.includes(module)) {
      deps.error(
        `Unknown module "${escapeName(module)}". Admitted modules: ${diagnosis.modules.map(escapeName).join(', ')}.`,
      );
      return EXIT_ERROR;
    }
    // A module whose recognition evidence is refused stays listed with its
    // activation unknown, so nothing is written into it and the refusal names
    // the refused paths in the words the check finding prints.
    if (module !== undefined && refuseHeldModule(diagnosis, module, deps.error)) return EXIT_ERROR;
    // The module's own index is rewritten through the same shared hold rule as
    // `setu sync` plans it: while a path under the module cannot be read, the
    // rewrite could drop a registrar sync keeps, so the registration edit is
    // left out and the hold prints. The views controller itself is still
    // written. Decided "unchanged" against the file on disk the way `setu
    // sync` compares managed files — by parsed statements, not bytes — so a
    // render that is the file on disk modulo formatting rewrites nothing and
    // can drop nothing: it is neither held nor printed, and it leaves the
    // write set entirely, since the only bytes a write would change are the
    // ones the structural comparison ignores — a developer comment, whose
    // silent loss is exactly what a hold prevents.
    let heldModuleIndex:
      { readonly path: string; readonly reasons: readonly BarrelHoldReason[] } | undefined;
    /** The module index whose render is structurally the file on disk. */
    let sameModuleIndex: string | undefined;
    const views = VIEWS_CONTROLLER.slice(0, -'.controller.ts'.length);
    const controllerDir = module === undefined ? HTTP_SEAM_DIR : `src/modules/${module}`;
    const registration =
      module === undefined
        ? {
            path: (diagnosis.mode === 'class-based'
              ? CONTROLLERS_SEAM
              : FUNCTIONAL_CONTROLLERS_SEAM
            ).barrel,
            contents: (diagnosis.mode === 'class-based'
              ? CONTROLLERS_SEAM
              : FUNCTIONAL_CONTROLLERS_SEAM
            ).renderBarrel(withControllerArtifact(diagnosis.artifacts, views, 'function')),
          }
        : {
            path: `${controllerDir}/index.ts`,
            contents: renderModuleIndex(
              diagnosis.mode,
              deriveNames(module),
              withControllerArtifact(diagnosis.moduleArtifacts.get(module), views, 'function'),
            ),
          };
    if (!pluginOnly && refuseLegacyRegistrations(diagnosis, [registration.path], deps.error))
      return EXIT_ERROR;
    if (module !== undefined) {
      const moduleIndexPath = `src/modules/${module}/index.ts`;
      const read = await readBarrel(deps.fs, dir, joinPath(dir, moduleIndexPath));
      const same =
        read.kind === 'source' &&
        (
          await compareManagedFiles(
            read.source,
            registration.contents,
            createConfigParseBudget(),
            moduleIndexPath,
          )
        ).kind === 'same';
      if (read.kind !== 'source' || !same) {
        const plan = await planBarrel(deps.fs, dir, barrelPlanInput(diagnosis), moduleIndexPath);
        if (plan.kind === 'hold')
          heldModuleIndex = { path: moduleIndexPath, reasons: plan.reasons };
      } else {
        sameModuleIndex = moduleIndexPath;
      }
    }
    const existing = new Map<string, string>();
    for (const path of [
      'package.json',
      'deno.json',
      'deno.jsonc',
      'tsconfig.json',
      'setu.config.ts',
      '.gitignore',
      'README.md',
      'src/views/styles.css',
      'src/views/layout.tsx',
      'src/views/home.tsx',
      `${controllerDir}/${VIEWS_CONTROLLER}`,
    ]) {
      const fullPath = joinPath(dir, path);
      const pending = edits.find((edit) => edit.path === fullPath);
      let text: string | undefined;
      try {
        text = pending?.contents ?? (await readExistingText(deps.fs, fullPath));
      } catch (cause) {
        // A linked or unreadable view file refuses the whole add, before any write.
        deps.error(
          `Failed to read the project for the view setup: ${escapeName(
            cause instanceof Error ? cause.message : String(cause),
          )}`,
        );
        return EXIT_ERROR;
      }
      if (text !== undefined) existing.set(path, text);
    }
    const plan = planViewSetup({
      runtime,
      pluginOnly,
      existing,
      // An earlier `setu add view` (0.10.0 wired only the plugin) or a hand
      // registration counts too, so re-running the command wires the example route.
      viewPluginRegistered:
        configWired ||
        (!configRetargeted &&
          configSource !== undefined &&
          factoryCallsProvider(configSource, 'view-plugin', 'ViewPlugin')),
      wireStatic: (source, args) =>
        configRetargeted ? undefined : withPluginWiring(source, 'static-plugin', undefined, args),
      controllerDir,
      registration,
    });
    for (const file of plan.files) createOnlyPaths.add(joinPath(dir, file.path));
    // The held index keeps its bytes: its registration edit is left out, and
    // one line names the barrel, each blocking path and its reason, that the
    // new view is not active yet, and the next step. An index whose render is
    // structurally the file on disk keeps its bytes too, with no hold and no
    // line — an unchanged index needs no write.
    const planEdits = [...plan.files, ...plan.manifestEdits, ...plan.configEdits].filter(
      (file) =>
        (heldModuleIndex === undefined || file.path !== heldModuleIndex.path) &&
        (sameModuleIndex === undefined || file.path !== sameModuleIndex),
    );
    if (heldModuleIndex !== undefined)
      renderHeldBarrel(
        heldModuleIndex.path,
        heldModuleIndex.reasons,
        { kind: 'view', name: views },
        deps.error,
      );
    for (const file of planEdits) {
      const path = joinPath(dir, file.path);
      const previous = edits.findIndex((edit) => edit.path === path);
      if (previous >= 0) edits.splice(previous, 1);
      edits.push({ path, contents: file.contents });
      if (file.path === 'setu.config.ts') configSource = file.contents;
    }
    for (const line of plan.notes) deps.log(escapeName(line));
    // The page reaches the router only through the barrel or module index, so the
    // config must import that registrar from it and call it in the factory.
    if (plan.files.some((file) => file.path.endsWith(VIEWS_CONTROLLER)))
      for (const line of viewRegistrationAdvice(configSource, module)) deps.log(line);
  }

  // Only a flag the developer gave selects a backend or a transport arm: the
  // CLI's own default is not their choice, and with no flag nothing is compared.
  const armFlagGiven =
    ARM_FLAGS.some((flag) => args.flags[flag] !== undefined) ||
    BACKEND_FLAGS.some((flag) => args.flags[flag] !== undefined) ||
    dimensions !== undefined;
  // The comparison target for a backend or memory arm: the written registration's
  // options, or the bare call for a `memory` transport arm. The transport arm's
  // own target is `transportArgs`, handled inside the note.
  // The backplane call the project already had, when it runs on the broker. Its
  // topic is the project's own, so a re-run compares the transport alone.
  const ownBackplane =
    bare === 'realtime-backplane-plugin' && !configWired && configSource !== undefined
      ? registeredOptions(configSource, bare, 'RealtimeBackplanePlugin')
      : undefined;
  const brokerBackplane =
    ownBackplane !== undefined && carriesStarterOptions(ownBackplane, MESSAGING_BACKPLANE_OPTIONS)
      ? starterLiteralEntries(ownBackplane)
      : undefined;
  const topicNote =
    brokerBackplane !== undefined &&
    configSource !== undefined &&
    // A run that names another transport moves the backplane off the broker.
    (args.flags.backplane === undefined || messagingBackplane) &&
    !brokerBackplane.some(([key]) => key === 'topic') &&
    (await messagingRunsOnNats(deps.fs, dir, configSource, args.flags.broker))
      ? `  On NATS the realtime backplane needs a topic under app.; add topic: '${realtimeTopic(topicProject)}' beside transport: 'messaging' in setu.config.ts. Its default topic is outside the generated stream.`
      : undefined;
  const armArgs =
    transportArgs !== undefined
      ? undefined
      : messagingBackplane && brokerBackplane !== undefined
        ? MESSAGING_BACKPLANE_OPTIONS
        : ARM_FLAGS.some((flag) => args.flags[flag] === 'memory')
          ? ''
          : armFlagGiven
            ? writtenArgs
            : undefined;

  // The registration to print for a chosen backend. The log arm is mail's default
  // rather than a choice: beside a registration that exists, there is none to print.
  const printedBackend = (): string | undefined =>
    configSource !== undefined &&
    ((bare === 'database-plugin' &&
      backendArm === 'drizzle' &&
      // The drizzle registration this command writes stands beside its files:
      // a second run names no registration to add for it.
      (databaseUnderSrc === true || drizzleRegistrationPresent(configSource))) ||
      (bare === 'mail-plugin' && backendArm === 'log' && mailOptions(configSource) !== undefined) ||
      // Storage in memory is the default too, whichever way it is registered.
      (bare === 'storage-plugin' && backendArm === 'memory') ||
      (bare === 'audit-plugin' && args.flags.storage === undefined))
      ? undefined
      : backendRegistration(bare, backendArm, runtime);

  // The dialect driver this run pinned itself (the database-files case) is not
  // also an app-owned client the developer installs by hand.
  const appOwnedClients = (): readonly string[] =>
    appBackendPackages(bare, backendArm, schemaDialect).filter(
      (name) => !drizzleDrivers.includes(name),
    );

  // `setu add telemetry` hooks the project's database drivers in the
  // preload. The file is CLI-owned while it is byte-identical to one the CLI
  // writes, so it is rewritten with the drivers' modules; anything else is the
  // developer's, and the modules it lacks are printed instead.
  let telemetryPreloadReplaced = false;
  if (telemetryDrivers.length > 0) {
    // The preload belongs to the PROJECT that loads it. Peer
    // recording can move `writeRoot` up to the workspace root, but the preload
    // is a member file: it goes where the member's other files go (`dir`, the
    // same base the member's manifest and config are edited against), so a
    // workspace member never gets a stray root `instrumentation.mjs`.
    const preloadPath = joinPath(dir, TELEMETRY_PRELOAD_PATH);
    let current: string | undefined;
    try {
      current = new TextDecoder().decode(await deps.fs.readFile(preloadPath));
    } catch {
      current = undefined;
    }
    const contents = telemetryPreloadContents(telemetryDrivers);
    if (current === undefined || isGeneratedTelemetryPreload(current)) {
      // A re-run over an already-current preload is a no-op (no edit, no report).
      if (current !== contents) {
        edits.push({ path: preloadPath, contents });
        if (current !== undefined) telemetryPreloadReplaced = true;
      }
    } else {
      const own = current;
      const lacking = telemetryHookModules(telemetryDrivers).filter(
        (name) =>
          !TELEMETRY_HOOK_MODULES.includes(name) &&
          !own.includes(`'${name}'`) &&
          !own.includes(`"${name}"`),
      );
      deps.log(
        `  ${escapeName(TELEMETRY_PRELOAD_PATH)} changed since the CLI wrote it, so it was left as it is.`,
      );
      if (lacking.length > 0) {
        deps.log("  Inside the hook's include list, add:");
        for (const name of lacking) deps.log(`          '${name}',`);
      }
    }
  }

  if (edits.length === 0 && alreadyPresent) {
    deps.log(`${specifier} is already installed in ${escapeName(dir)}.`);
    if (
      bare === 'cloudflare-plugin' &&
      (configSource === undefined || !factoryCallsProvider(configSource, bare, 'CloudflarePlugin'))
    ) {
      printWiringNote(configSource, bare, deps.log);
      printCloudflareGuidance(deps.log, true);
    }
    for (const line of seamGapLines(configSource, bare, seam)) deps.log(line);
    // A merge this run could not make is reported here as everywhere else: the
    // secrets are on disk and the option is nowhere.
    if (signedValuesRefused)
      printSignedValuesRefusal(configSource, signedValuesFact, signedValuesSource, deps.log);
    // A re-run of `--remember` against a session call the fact read directly —
    // a standalone call, or one beside a starter whose gated arm is unset —
    // makes no edit, so the key to add inside it is named here as on the write
    // path; the call's own value decides between silence, the add line and the
    // kept-value line. A registration the direct-only rule cannot confirm prints
    // the one could-not-confirm line. A starter's `session` arm (source `arm`) is
    // guided by the wiring note below, for every starter that composes the app.
    if (
      bare === 'session-plugin' &&
      rememberSeconds !== undefined &&
      sessionOptions !== undefined &&
      configSource !== undefined &&
      (sessionOptions.source === 'call' || sessionOptions.source === 'unconfirmed')
    )
      printSessionRememberGuidance(sessionOptions, rememberSeconds, false, deps.log);
    if (bare === 'session-plugin' && rememberSeconds !== undefined && maxAgeUnconfirmed)
      printMaxAgeUnconfirmed(deps.log);
    // A backend chosen for an installed plugin still needs its registration.
    const backendLine = printedBackend();
    if (backendLine !== undefined)
      for (const guidance of backendGuidance(backendLine, configSource, bare, backendArm))
        deps.log(guidance);
    // A different backend on re-run is reported — the comparison speaks for a
    // package the developer gave an arm flag for, when the printed registration
    // does not already carry it. Nothing is written; exit 0.
    const armGiven =
      transportArgs !== undefined ||
      // The messaging backplane is an arm choice too: a re-run against a call
      // the project already has compares the selection instead of passing it.
      messagingBackplane ||
      ARM_FLAGS.some((flag) => args.flags[flag] === 'memory') ||
      (BACKEND_PEERS[bare] !== undefined && armFlagGiven);
    // Beside agent-runs, a configuration whose idempotency call this run could
    // not merge is told the option by hand — here as everywhere else. A merge
    // that lands is an edit, so it never reaches this branch.
    const transactionalNote =
      transactionalWrite &&
      configSource !== undefined &&
      factoryCallsProvider(configSource, 'idempotency-plugin', 'IdempotencyPlugin');
    // The wiring note names the starter's arm. For the two options the config
    // AST pins to a registration, the fact's source decides whether the arm is
    // it: a direct call (`call`) is the registration and the guidance above
    // already spoke for it, so the note's arm wording would name a second one;
    // a call the CLI cannot read is not one the arm wording may name either.
    // Those two get their line from the later printWiringNote call, on the first
    // run only. An unconfirmed reading with no call is the starter's own arm,
    // which keeps the arm guidance.
    const wiringFactSource: FactSource | undefined =
      bare === 'session-plugin'
        ? optionFacts?.sessionOptions.source
        : bare === 'auth-plugin'
          ? optionFacts?.authSignedValuesSource
          : undefined;
    const wiringArmRead =
      wiringFactSource !== 'call' && !(wiringFactSource === 'unconfirmed' && optionCallWritten);
    if (
      transactionalNote ||
      bare === 'messaging-plugin' ||
      bare === 'queue-plugin' ||
      (bare === 'idempotency-plugin' && runtime === 'cloudflare-workers') ||
      (configSource !== undefined &&
        composingStarter(configSource)?.symbol === 'createFullStackAppFromConfig' &&
        composingStarter(configSource)?.arms.has(bare) === true &&
        wiringArmRead) ||
      // A session run against a starter's set `session` arm is guided by the
      // wiring note here too, not only for full-stack: the arm is the
      // developer's, and the note names the key to add inside it when
      // `--remember` chose a lifetime. A direct call, readable or not, means the
      // arm is not the registration; its line comes from the later
      // printWiringNote call on the first run, and a re-run prints none.
      (bare === 'session-plugin' && starterSessionArmSet(configSource) && wiringArmRead) ||
      // A `--signed-values` run against a starter whose auth arm is unset and has
      // no direct call (source `none`) registers nothing, so every run names the
      // arm to set — the re-run repeats it the way `--remember` repeats the
      // session arm. A source of `call` or a set arm is guided above instead.
      (configSource !== undefined &&
        bare === 'auth-plugin' &&
        signedValuesRequested &&
        wiringFactSource === 'none' &&
        composingStarter(configSource) !== undefined) ||
      (bare === 'openapi-plugin' && runtime === 'cloudflare-workers') ||
      (backendLine === undefined && armGiven)
    ) {
      if (transactionalNote) {
        printTransactionalNote(transactionalState, deps.log);
        // The note replaces the call, not the whole guidance: the store this run
        // selected is still reported beside the option the call must carry.
        printWiringNote(
          configSource,
          bare,
          deps.log,
          seam,
          transportArgs,
          armArgs,
          writtenCall,
          signedValuesUsable,
          rememberSeconds,
          sessionOptions,
          optionRegistration,
          optionCallWritten,
          runtime,
        );
      } else if (customBroker) printMessagingCustomNote(configSource, deps.log);
      else if (bare === 'messaging-plugin' && runtime === 'cloudflare-workers')
        printWorkersMessagingNote(cloudflareMessaging, deps.log);
      else if (bare === 'idempotency-plugin' && runtime === 'cloudflare-workers')
        printWorkersIdempotencyNote(deps.log);
      else if (bare === 'database-plugin' && runtime === 'cloudflare-workers')
        for (const line of WORKERS_DATABASE_GUIDANCE) deps.log(line);
      else
        printWiringNote(
          configSource,
          bare,
          deps.log,
          seam,
          transportArgs,
          armArgs,
          transactionalWrite || dimensions !== undefined ? writtenCall : undefined,
          signedValuesUsable,
          rememberSeconds,
          sessionOptions,
          optionRegistration,
          optionCallWritten,
          runtime,
        );
      printNodeRedisImportNote(configSource, transport?.clients ?? [], deps.log);
    }
    printBearerOpenApiGuidance(deps.log, openApiEdit, args.flags['dry-run'] === true);
    if (topicNote !== undefined) deps.log(topicNote);
    for (const line of readGrantNotes) deps.log(line);
    if (bare === 'exceptions') printErrorHandlerNote(configSource, deps.log);
    if (summary && args.flags['dry-run'] !== true)
      await reportAgentsHint(deps, dir, runtime, dirArgument(stringFlag(args.flags, 'dir')));
    return EXIT_OK;
  }

  /**
   * Prints the guidance a run gives after it writes — or, under `--dry-run`,
   * after it plans the same writes.
   *
   * One implementation for both paths. The plan and the write compute the same
   * classification values (the starter arm, the registration, the backend line),
   * so the branches below stay in one place: a hand-copied chain drifted, and a
   * backend arm told the reader to register the memory backend. A plan states a
   * write in the future tense where the real run states it in the past.
   *
   * @param dryRun - Whether the run only planned the writes
   */
  const reportAddGuidance = (dryRun: boolean): void => {
    const say = (now: string, would: string): string => (dryRun ? would : now);

    // When this run wrote the transport into setu.config.ts, the guidance would ask
    // for the very option it just wrote (PR #519 review). Any other config edit —
    // a bare plugin insertion — still needs its note.
    // Any transport plugin whose options this run wrote (scheduler, cache,
    // idempotency and backplane as well as messaging and queue): its note would
    // otherwise read the just-written call back as "already passes these options".
    const transportWritten = configWired && transportArgs !== undefined;
    const wiredArm =
      configWired && configSource !== undefined
        ? composingStarter(configSource)?.arms.get(bare)
        : undefined;
    if (wiredArm !== undefined)
      deps.log(
        say(`wired ${wiredArm} in setu.config.ts`, `would wire ${wiredArm} in setu.config.ts`),
      );
    // The full-stack password sign-in recipe follows the arm it configures (X89-3).
    // The arm carries `signedValues: {}` when this run was given `--signed-values`.
    if (
      wiredArm === 'auth' &&
      configSource !== undefined &&
      composingStarter(configSource)?.pkg === 'full-stack-starter'
    )
      printAuthSignInRecipe(deps.log, runtime, signedValuesUsable);
    const backendLine = printedBackend();
    // Whether the configuration already calls the provider: an existing call turns
    // the §3.20 comparison into the report, and the printed registration is not
    // also needed for it.
    const printedRegistration = registrationLine(
      bare,
      signedValuesUsable,
      rememberSeconds,
      runtime,
    );
    const printedFactory = printedRegistration?.slice(0, printedRegistration.indexOf('('));
    const existingCall =
      configSource !== undefined &&
      printedFactory !== undefined &&
      factoryCallsProvider(configSource, bare, printedFactory);
    if (signedValuesMerged) {
      // The option merged into a call the developer owns, so the line
      // names the option added — the call's own keys stay exactly as they were.
      deps.log(
        say(
          '  setu.config.ts: AuthPlugin now passes signedValues: {}.',
          '  setu.config.ts: AuthPlugin would pass signedValues: {}.',
        ),
      );
    } else if (signedValuesRefused) {
      // SIGNING_SECRET is written but the option could not merge: one line names
      // why and the call to set, as the kept-argument paths do.
      printSignedValuesRefusal(configSource, signedValuesFact, signedValuesSource, deps.log);
    } else if (
      bare === 'session-plugin' &&
      rememberSeconds !== undefined &&
      // The call THIS run did not write: `configSource` already carries the edit,
      // so the question is asked of the configuration as it was read. A
      // registration the direct-only rule cannot confirm prints its one line.
      configText !== undefined &&
      sessionOptions !== undefined &&
      (sessionOptions.source === 'call' || sessionOptions.source === 'unconfirmed')
    ) {
      // An existing SessionPlugin call keeps the app's own
      // rememberMaxAge; the key to add inside it is printed, never a whole-call
      // replacement that would drop the call's other keys. A value already equal
      // to `--remember` is left unmentioned; a different one is named and kept.
      printSessionRememberGuidance(sessionOptions, rememberSeconds, false, deps.log);
    } else if (writtenCall !== undefined && configWired && wiredArm === undefined) {
      // The §3.1 registration this run wrote: named once, never printed as
      // guidance it would repeat. A merge into a configured call names the
      // option added, not the whole call: the developer's own keys stay in it.
      if (
        transactionalWrite &&
        transportArgs === undefined &&
        rewroteBareCall !== undefined &&
        configText !== undefined &&
        !idempotencyCallIsBare(configText)
      ) {
        deps.log(
          say(
            `  setu.config.ts: IdempotencyPlugin now passes ${TRANSACTIONAL_STORE_OPTION}.`,
            `  setu.config.ts: IdempotencyPlugin would pass ${TRANSACTIONAL_STORE_OPTION}.`,
          ),
        );
      } else {
        deps.log(
          say(
            `  setu.config.ts now registers ${writtenCall}.`,
            `would register ${writtenCall} in setu.config.ts`,
          ),
        );
      }
      if (transactionalWrite) deps.log(TRANSACTIONAL_STORE_ENTITY_NOTE);
    } else if (
      backendLine !== undefined &&
      wiredArm === undefined &&
      existingCall &&
      (transportArgs !== undefined || armArgs !== undefined)
    )
      printWiringNote(
        configSource,
        bare,
        deps.log,
        seam,
        transportArgs,
        armArgs,
        undefined,
        signedValuesUsable,
        rememberSeconds,
        sessionOptions,
        optionRegistration,
        optionCallWritten,
        runtime,
      );
    else if (backendLine !== undefined && wiredArm === undefined)
      for (const guidance of backendGuidance(backendLine, configSource, bare, backendArm))
        deps.log(guidance);
    else if (rewroteBareCall !== undefined && configWired)
      deps.log(
        say(
          `  The ${ZERO_CONFIG_WIRINGS.get(bare)!.symbol} call in setu.config.ts now takes the selected options.`,
          `  The ${ZERO_CONFIG_WIRINGS.get(bare)!.symbol} call in setu.config.ts would take the selected options.`,
        ),
      );
    // A run that wrote the configuration has nothing left to explain: the note
    // would read the call it just wrote back as guidance.
    else if (!transportWritten && wiredArm === undefined && !configWired) {
      // Beside agent-runs, a call this run could not merge — a spread, a
      // computed key, a falsy `transactional` value — is told what to set by
      // hand: the option and the import it reads.
      if (transactionalWrite && existingCall) {
        printTransactionalNote(transactionalState, deps.log);
        // The note replaces the call, not the whole guidance: the store this run
        // selected is still reported beside the option the call must carry.
        printWiringNote(
          configSource,
          bare,
          deps.log,
          seam,
          transportArgs,
          armArgs,
          writtenCall,
          signedValuesUsable,
          rememberSeconds,
          sessionOptions,
          optionRegistration,
          optionCallWritten,
          runtime,
        );
      } else if (customBroker) printMessagingCustomNote(configSource, deps.log);
      else if (bare === 'messaging-plugin' && runtime === 'cloudflare-workers')
        printWorkersMessagingNote(cloudflareMessaging, deps.log);
      else if (bare === 'idempotency-plugin' && runtime === 'cloudflare-workers')
        printWorkersIdempotencyNote(deps.log);
      else if (bare === 'database-plugin' && runtime === 'cloudflare-workers')
        for (const line of WORKERS_DATABASE_GUIDANCE) deps.log(line);
      else
        printWiringNote(
          configSource,
          bare,
          deps.log,
          seam,
          transportArgs,
          armArgs,
          transactionalWrite || dimensions !== undefined ? writtenCall : undefined,
          signedValuesUsable,
          rememberSeconds,
          sessionOptions,
          optionRegistration,
          optionCallWritten,
          runtime,
        );
    }
    if (topicNote !== undefined) deps.log(topicNote);
    for (const line of readGrantNotes) deps.log(line);
    if (bare === 'exceptions') {
      if (configWired)
        deps.log(
          say(
            '  setu.config.ts now adds the errorHandler middleware.',
            '  setu.config.ts would add the errorHandler middleware.',
          ),
        );
      else printErrorHandlerNote(configSource, deps.log);
    }
    // A `maxAge` the CLI could not read is not a floor it can prove: the run wrote
    // as usual and names the unconfirmed relationship once, so the developer knows
    // SessionPlugin still checks it at boot.
    if (bare === 'session-plugin' && rememberSeconds !== undefined && maxAgeUnconfirmed)
      printMaxAgeUnconfirmed(deps.log);
    // The bounds this run wrote for a realtime server: why the idle timeout
    // exists, said only when the registration was actually written.
    if (bare === 'websocket-plugin' && writtenCall !== undefined && configWired)
      deps.log(
        runtime === 'cloudflare-workers'
          ? '  The idle timeout closes a connection that is gone. On Workers the check is the text "ping": the client must send a message back, as createRealtimeClient in @setu-ts/sdk does.'
          : '  The idle timeout closes a connection that is gone; a connected browser answers the check by itself.',
      );
    // Asked of the configuration as it was read: a call this run wrote is a first one.
    const registeredBefore =
      configText !== undefined &&
      printedFactory !== undefined &&
      factoryCallsProvider(configText, bare, printedFactory);
    if (!registeredBefore && wiredArm === undefined)
      for (const line of FIRST_OPTIONS_NOTES.get(bare) ?? []) deps.log(line);
    // Rooms on Workers need the Durable Object backplane, the same arm the
    // realtime-backplane restriction names; the note repeats it beside the
    // registration, because single-socket routes work without it.
    if (bare === 'websocket-plugin' && runtime === 'cloudflare-workers')
      deps.log(
        "  On Workers, a room needs the realtime backplane: register CloudflarePlugin({ env, durableObject: { binding: 'REALTIME', topic: '<topic>' } }) and export RealtimeBackplaneObject; without it ws.room() throws WebSocketRoomsUnavailableError, while single-socket routes keep working (cloudflare-plugin README, Durable Objects — realtime backplane).",
      );
    // The pool registers on Workers like anywhere, but a Worker has no threads
    // for it to run on: the note names what the registration cannot do there.
    if (bare === 'worker-pool-plugin' && runtime === 'cloudflare-workers')
      deps.log(
        '  On Cloudflare Workers, WorkerPoolPlugin registers but every run() rejects: a Worker has no threads. The same config still deploys to Node, Deno and Bun.',
      );
    const appPackages = appOwnedClients();
    if (appPackages.length > 0)
      deps.log(`  App-owned clients (install them yourself): ${appPackages.join(' ')}`);
    printNodeRedisImportNote(configSource, transport?.clients ?? [], deps.log);
    if (bare === 'telemetry-plugin' && runtime === 'node' && inferredClient !== undefined) {
      deps.log(
        `  To trace ${inferredClient}, pass instrumentations: { ${REDIS_INSTRUMENTATION[inferredClient].option}: true }` +
          " with exporter: 'otlp' and the collector's endpoint.",
      );
      deps.log(
        '  The start scripts run ./instrumentation.mjs first, which is what lets those spans record.',
      );
    }
    if (telemetryDrivers.length > 0) {
      const options = telemetryDrivers.map(
        (driver) => `${DRIVER_INSTRUMENTATION[driver].option}: true`,
      );
      deps.log(
        `  To trace ${telemetryDrivers.join(', ')}, pass instrumentations: { ${options.join(', ')} }` +
          " with exporter: 'otlp' and the collector's endpoint. mysql2 masks the statement by default; pg passes values as parameters.",
      );
      deps.log(
        telemetryPreloadReplaced
          ? `  The hook list in ./${TELEMETRY_PRELOAD_PATH} now includes ${telemetryDrivers.join(', ')}.`
          : `  The start scripts run ./${TELEMETRY_PRELOAD_PATH} first, which is what lets those spans record.`,
      );
    }
    if (bare === 'telemetry-plugin' && prismaMariadb) {
      deps.log(
        '  Prisma on MySQL runs through the mariadb adapter, which has no OpenTelemetry instrumentation, so it stays uninstrumented.',
      );
    }
    if (bare === 'telemetry-plugin')
      deps.log(
        "  It records nothing until you pass an exporter, for example exporter: 'otlp' with the OpenTelemetry SDK packages.",
      );
    if (bare === 'cloudflare-plugin') {
      if (configWired) {
        deps.log(
          say(
            '  Registered CloudflarePlugin in setu.config.ts.',
            '  Would register CloudflarePlugin in setu.config.ts.',
          ),
        );
      }
      printCloudflareGuidance(deps.log, !configWired && !existingCall);
    }
    printBearerOpenApiGuidance(deps.log, openApiEdit, dryRun);
    // Both notes concern a Deno start task's permission flags; on another target
    // they describe nothing the developer can act on.
    if (runtime === 'deno') printPermissionNote(specifier, deps.log);
  };

  // Whatever put a variable in a custom dotenv file, Git and the image must not take that file.
  const envFile = await envDestination();
  const dotenvNotices: string[] = [];
  let exposedNotice: string | undefined;
  if (
    envFile !== undefined &&
    dotenvVariable !== undefined &&
    !isCoveredDotenvName(envFile.split('/').at(-1) ?? '')
  ) {
    // The auth and session arms planned these before they wrote their secret.
    if (bare !== 'auth-plugin' && bare !== 'session-plugin') {
      const found =
        (await findExisting(deps.fs, [{ path: joinPath(dir, envFile), contents: '' }])).length > 0;
      const existedBefore = found && !unhintedEnvFiles?.has(envFile);
      if (!found || args.flags['dry-run'] !== true) unhintedEnvFiles?.add(envFile);
      const guards = await planSecretEnvFileGuards(
        deps,
        dir,
        edits,
        envFile,
        dotenvVariable,
        existedBefore,
        true,
      );
      if (!guards.ok) return EXIT_ERROR;
      dotenvNotices.push(...guards.notices);
      if (guards.blockedBy !== undefined)
        exposedNotice = `${escapeName(guards.blockedBy)} exposes ${escapeName(envFile)} to Git: change that rule, or set ${dotenvVariable} in the environment.`;
    }
    const workspace = await workspaceMemberOf(deps.fs, dir);
    if (workspace !== undefined) {
      if (!(await planMemberEnvFile(deps, workspace, envFile, edits))) return EXIT_ERROR;
      writeRoot = workspace.root;
    }
  }

  // The configuration is the developer's file, so an edit leaves its layout alone
  // unless it already matched the project's formatter.
  const originalConfig = edits.some((edit) => edit.path === configPath)
    ? await readExistingText(deps.fs, configPath).catch(() => undefined)
    : undefined;
  const writtenEdits = edits.map((edit) => ({
    ...edit,
    managed: !createOnlyPaths.has(edit.path),
    ...(edit.path === configPath && originalConfig !== undefined
      ? { original: originalConfig }
      : {}),
  }));
  const printDefaultedDotenvNote = (path: string, dryRun: boolean): void => {
    deps.log(
      `  The CLI cannot tell which dotenv file ${CONFIG_MODULE} loads. ${path} ${dryRun ? 'would load' : 'loads'} .env. Change it if the application loads another file.`,
    );
  };
  if (args.flags['dry-run'] === true) {
    // The plan names what the real run would do, classified by the same
    // classifier the real write reports through (`reportDryRunPlan`), from the
    // FORMATTED bytes the real run writes. A byte-identical file is `unchanged`,
    // and a collision is refused exactly as the real run refuses it.
    const planned = await withRefreshedBriefs(
      deps.fs,
      dir,
      await formatForTarget(writtenEdits, runtime, dir, deps.error, undefined, deps),
    );
    const code = await reportDryRunPlan(deps, planned, writeRoot);
    // A refused plan prints no guidance, like the refused write below.
    if (code !== EXIT_OK) return code;
    for (const file of planned) deps.planned?.set(file.path, file.contents);
    deps.log('');
    if (summary) {
      const manager = await detectPackageManager(deps.fs, dir);
      deps.log('Next:');
      deps.log(`  ${installCommand(runtime, manager, appOwnedClients())}`);
    }
    // The guidance comes from the same function the real run calls, with the
    // same options: the plan states each write it planned in the future tense.
    if (defaultedConfig !== undefined) printDefaultedDotenvNote(defaultedConfig.name, true);
    if (exposedNotice !== undefined) deps.log(exposedNotice);
    reportAddGuidance(true);
    return EXIT_OK;
  }

  let outcomes: Awaited<ReturnType<typeof writeFiles>>;
  try {
    const planned = await withRefreshedBriefs(
      deps.fs,
      dir,
      await formatForTarget(writtenEdits, runtime, dir, deps.error, undefined, deps),
    );
    // New view files remain developer-owned, even if one appeared while formatting.
    const appeared = new Set(await findExisting(deps.fs, planned));
    for (const path of appeared)
      deps.log(`left ${escapeName(path)} unchanged: appeared after planning.`);
    outcomes = await writeFiles(
      deps.fs,
      planned.filter((file) => !appeared.has(file.path)),
      deps.interrupt === undefined
        ? { root: writeRoot }
        : { root: writeRoot, signal: deps.interrupt },
    );
  } catch (cause) {
    const interrupted = interruptionMessage(cause);
    if (interrupted !== undefined) {
      deps.error(interrupted);
      return EXIT_INTERRUPTED;
    }
    deps.error(`Failed to update the project files: ${failureText(cause)}`);
    return EXIT_ERROR;
  }
  for (const outcome of outcomes) {
    deps.log(`${outcome.outcome} ${escapeName(outcome.path)}`);
    for (const line of keptFileLines(outcome)) deps.log(line);
    if (outcome.path === defaultedConfig?.path && outcome.outcome === 'created')
      printDefaultedDotenvNote(defaultedConfig.name, false);
  }
  if (
    bigtableTelemetry &&
    [...addedPeers, ...movedPeers.map(({ name }) => name)].some((name) =>
      Object.hasOwn(TELEMETRY_PEERS, name),
    )
  ) {
    deps.log(
      'Added the OpenTelemetry peers telemetry-plugin needs: Bigtable pulls @opentelemetry/resources 1, which npm would otherwise hoist in their place.',
    );
  }
  for (const { name, path } of movedPeers) {
    deps.log(
      `moved ${name} from devDependencies to dependencies in ${escapeName(path)}: ` +
        `it is loaded at runtime, and an install with --omit=dev would drop it.`,
    );
  }
  if (addedPeers.includes('ws')) {
    deps.log('added ws (the Node WebSocket server, an optional peer of @setu-ts/runtime)');
  }
  deps.log('');
  if (summary) {
    const manager = await detectPackageManager(deps.fs, dir);
    deps.log('Next:');
    deps.log(`  ${installCommand(runtime, manager, appOwnedClients())}`);
  }
  for (const notice of dotenvNotices) deps.log(notice);
  if (exposedNotice !== undefined) deps.log(exposedNotice);
  reportAddGuidance(false);
  if (summary)
    await reportAgentsHint(deps, dir, runtime, dirArgument(stringFlag(args.flags, 'dir')));
  return EXIT_OK;
}

/** What a dotenv file holds for a signing secret, and whether its length can be known. */
export type DotenvSecret =
  /** No uncommented line assigns the variable. */
  | { readonly kind: 'absent' }
  /**
   * The runtimes would not read the file alike: `@setu-ts/common`'s `parseEnv`
   * refuses it, or a line ends in a bare carriage return. `error` names the
   * line, never a value.
   */
  | { readonly kind: 'unparsable'; readonly error: string }
  /** More than one line assigns it, and the runtimes disagree on which one wins. */
  | { readonly kind: 'repeated' }
  /** The value holds a `$` the project's loader may expand, so its length is unknown. */
  | { readonly kind: 'reference' }
  /** The value, as the shorter of the two parsers reads it. */
  | { readonly kind: 'value'; readonly value: string };

/**
 * The signing secret a dotenv file assigns, measured with parsers rather than
 * a reading of the text: `@setu-ts/common`'s `parseEnv` (the ConfigPlugin's)
 * and Node's `util.parseEnv` (what `--env-file` uses). Where they read
 * different values, the shorter one counts.
 *
 * Whatever those two parsers cannot answer for every runtime is reported, never
 * guessed, so the call is printed rather than written:
 * - a line ending in a bare carriage return, which Bun ends a line at and
 *   Node's and the ConfigPlugin's parsers do not;
 * - a variable assigned on more than one line, because Deno's `--env-file`
 *   keeps the first assignment where the others keep the last;
 * - a `${` on any runtime, which the ConfigPlugin expands;
 * - any `$` on a runtime other than Node: Bun and Deno each expand `$` forms
 *   and `\$` escapes their own way, and the CLI does not model either. On Node
 *   a `$` with no `{` after it is literal and counts in full.
 *
 * Distinct from `assignedEnvValue` in `utils/env-planning.ts`, whose raw
 * first-match scan is what `withEnvVariable` decides "already assigned" with and
 * stays exactly as it is.
 *
 * @param text - The current file contents
 * @param name - The variable to look for
 * @param runtime - The project's runtime, which decides whether a `$` is literal
 * @returns What the file holds for the variable
 */
export function dotenvSecret(text: string, name: string, runtime: TargetRuntime): DotenvSecret {
  const content = text.replace(/^\uFEFF/, '');
  // Bun and dotenv end a line at a bare carriage return, the other parsers do
  // not: the runtimes would read different lines, so none is measured.
  const bareReturn = /\r(?!\n)/.exec(content);
  if (bareReturn !== null) {
    const line = content.slice(0, bareReturn.index).split('\n').length;
    return {
      kind: 'unparsable',
      error: `line ${line} ends in a carriage return without a line feed`,
    };
  }
  let own: string | undefined;
  try {
    own = parseEnv(content)[name];
  } catch (error) {
    return { kind: 'unparsable', error: (error as Error).message.replace(/\.$/, '') };
  }
  // Every line Node's parser assigns from, the ConfigPlugin's parser reads or
  // refuses above, so an absent value here is absent for both.
  if (own === undefined) return { kind: 'absent' };
  const assignment = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
  const assignments = content.split(/\r?\n/).filter((line) => assignment.test(line));
  if (assignments.length > 1) return { kind: 'repeated' };
  if (own.includes('${') || (runtime !== 'node' && own.includes('$'))) return { kind: 'reference' };
  const bytes = (value: string): number => new TextEncoder().encode(value).length;
  const readings = [own, parseNodeEnv(content)[name]].filter(
    (reading): reading is string => reading !== undefined,
  );
  return {
    kind: 'value',
    value: readings.reduce((shortest, reading) =>
      bytes(reading) < bytes(shortest) ? reading : shortest,
    ),
  };
}

/**
 * The line a run prints when a dotenv file does not hold a secret the signing
 * plugin can load: the variable, the file, and what the plugin refuses.
 *
 * One wording for every signing secret — `JWT_SECRET`, `SESSION_SECRET` and
 * `SIGNING_SECRET` alike — because the developer's question is the same each
 * time: which value, in which file, and why the call was not written.
 *
 * @param secret - What the file holds for the variable
 * @param variableName - The variable the line names
 * @param envFile - The dotenv file, relative to the project directory
 * @param refuses - The plugin that refuses the value at startup
 * @param bytes - The value's length in UTF-8 bytes, when it could be measured
 * @returns The message for the log sink
 */
function secretAdvice(
  secret: DotenvSecret,
  variableName: string,
  envFile: string,
  refuses: string,
  bytes: number,
): string {
  const file = escapeName(envFile);
  const byHand = `or register ${refuses} by hand.`;
  return secret.kind === 'reference'
    ? `${variableName} in ${file} holds a $ the CLI cannot measure on this runtime: set the secret without one, ${byHand}`
    : secret.kind === 'repeated'
      ? `${variableName} is assigned more than once in ${file}, and runtimes disagree on which one wins: keep one, ${byHand}`
      : secret.kind === 'unparsable'
        ? `The CLI cannot measure ${variableName} in ${file} (${secret.error}): fix the file, ${byHand}`
        : secret.kind === 'absent'
          ? `Set ${variableName} in ${file}: no uncommented line assigns it.`
          : bytes > 0
            ? `Set ${variableName} in ${file} to at least 32 characters: ${refuses} refuses a shorter secret at startup.`
            : `Set ${variableName} in ${file}: the file declares it with no value.`;
}

/**
 * A Deno project's manifest, for its tasks.
 *
 * @param deps - The filesystem and error sink
 * @param dir - The project directory
 * @returns The first manifest's name and text, `undefined` without one, or
 *   `null` after reporting one that cannot be read
 */
async function denoManifest(
  deps: Pick<AddCommandDependencies, 'fs' | 'log' | 'error'>,
  dir: string,
): Promise<{ readonly file: string; readonly source: string } | undefined | null> {
  for (const file of ['deno.json', 'deno.jsonc']) {
    const source = await readProjectText(deps, joinPath(dir, file), file);
    if (source === null) return null;
    if (source !== undefined) return { file, source };
  }
  return undefined;
}

/**
 * The manifest whose `start` task may keep a dotenv file from the application.
 *
 * @param deps - The filesystem and error sink
 * @param dir - The project directory
 * @param envFile - The dotenv file, relative to the project
 * @returns The manifest's name and whether its task is known to block the file,
 *   `undefined` when nothing keeps the file from the app, or `null` after
 *   reporting a manifest that cannot be read
 */
async function startTaskBlocks(
  deps: Pick<AddCommandDependencies, 'fs' | 'log' | 'error'>,
  dir: string,
  envFile: string,
): Promise<{ readonly file: string; readonly blocked: boolean } | undefined | null> {
  const manifest = await denoManifest(deps, dir);
  if (manifest === null) return null;
  const access = manifest === undefined ? 'reads' : startTaskAccess(manifest.source, envFile);
  return manifest === undefined || access === 'reads'
    ? undefined
    : { file: manifest.file, blocked: access === 'blocked' };
}

/** Finds a database guard before the code that builds the application. */
function callsTestDatabaseCheck(program: AstNode): boolean {
  const body = nodeList(program.body);
  const functions = new Set<AstNode>();
  const scope = indexConfigBindings(program, true);
  for (const statement of body) {
    if (statement.exportKind === 'type' || statement.source != null) continue;
    if (
      statement.type !== 'ExportNamedDeclaration' &&
      statement.type !== 'ExportDefaultDeclaration'
    )
      continue;
    const declaration = isNode(statement.declaration)
      ? unwrapValue(statement.declaration)
      : undefined;
    if (declaration !== undefined && isFunctionNode(declaration)) functions.add(declaration);
    const local =
      declaration === undefined ? undefined : localFunction(scope.bindings.get(declaration));
    if (local !== undefined) functions.add(local);
    for (const entry of nodeList(declaration?.declarations)) {
      const fn = isNode(entry.init) ? unwrapValue(entry.init) : undefined;
      if (fn !== undefined && isFunctionNode(fn)) functions.add(fn);
    }
    for (const specifier of nodeList(statement.specifiers)) {
      if (specifier.exportKind === 'type') continue;
      const name = identifierName(specifier.local);
      if (name === undefined) continue;
      const fn = localFunction(scope.top.get(name));
      if (fn !== undefined) functions.add(fn);
    }
  }
  const supports = new Map<AstNode, TestSupportBody>([[program, testSupportBody(body, scope)]]);
  for (const fn of scope.returns.keys()) {
    if (!isNode(fn.body)) continue;
    const statements = fn.body.type === 'BlockStatement' ? nodeList(fn.body.body) : [fn.body];
    // A parameter's default value runs before the body.
    supports.set(fn, testSupportBody([...nodeList(fn.params), ...statements], scope));
  }
  const top = supports.get(program)!;
  const unguarded = testSupportBuilders(supports, true);
  if (unguarded.has(program)) return false;
  if (top.guarded) return true;
  if ([...functions].some((fn) => unguarded.has(fn))) return false;
  const builders = testSupportBuilders(supports, false);
  return builders.has(program) || [...functions].some((fn) => builders.has(fn));
}

const TEST_APP_BUILDERS: ReadonlySet<string | undefined> = new Set([
  'createApp',
  'createTestHarness',
]);

interface TestSupportBody {
  readonly builds: boolean;
  readonly unguarded: boolean;
  readonly guarded: boolean;
  readonly calls: ReadonlyMap<AstNode, boolean>;
}

/** Whether a declaration or a `const` holds the function, so its references show each use. */
function namedFunction(fn: AstNode, scope: ReturnType<typeof indexConfigBindings>): boolean {
  if (fn.type === 'FunctionDeclaration')
    return localFunction(scope.functionBindings.get(fn)) === fn;
  const holder = scope.positions.get(fn)?.parent;
  return (
    holder?.type === 'VariableDeclarator' &&
    isNode(holder.id) &&
    localFunction(scope.bindings.get(holder.id)) === fn
  );
}

/** The member a static access reads, as in `config.createApp` or `config?.['createApp']`. */
function accessedMember(node: AstNode): string | undefined {
  if (node.type !== 'MemberExpression' && node.type !== 'OptionalMemberExpression')
    return undefined;
  return node.computed === true ? stringValue(node.property) : identifierName(node.property);
}

/** Whether the project's configuration module is the source of an import or export. */
function namesConfigModule(specifier: string | undefined): boolean {
  return /(?:^|\/)setu\.config(?:\.[cm]?[jt]s)?$/.test(specifier ?? '');
}

/**
 * Whether the node hands on a builder: its name, a member of that name, a
 * destructured property given another name, or the configuration module's default
 * or whole export.
 * A destructured `createApp` that keeps its name only declares it, unless the
 * declaration is exported.
 */
function handsOnBuilder(node: AstNode, scope: ReturnType<typeof indexConfigBindings>): boolean {
  if (
    node.type === 'ExportAllDeclaration' ||
    nodeList(node.specifiers).some((specifier) => specifier.type === 'ExportNamespaceSpecifier')
  )
    return namesConfigModule(stringValue(node.source));
  const position = scope.positions.get(node);
  const parent = position?.parent;
  const pattern = (owner: AstNode | undefined): boolean =>
    owner !== undefined && scope.positions.get(owner)?.parent.type === 'ObjectPattern';
  if (node.type === 'ObjectProperty' && pattern(node)) {
    const target =
      isNode(node.value) && node.value.type === 'AssignmentPattern' ? node.value.left : node.value;
    const key = node.computed === true ? stringValue(node.key) : identifierName(node.key);
    if (!TEST_APP_BUILDERS.has(key)) return false;
    // Property, pattern, declarator, declaration, export.
    let holder = parent;
    for (let step = 0; step < 3 && holder !== undefined; step++)
      holder = scope.positions.get(holder)?.parent;
    return identifierName(target) !== key || holder?.type === 'ExportNamedDeclaration';
  }
  const declares =
    position?.key === 'params' ||
    (parent?.type === 'ObjectProperty' && position?.key === 'value' && pattern(parent)) ||
    (parent?.type === 'AssignmentPattern' && position?.key === 'left');
  if (declares) return false;
  const imported = scope.bindings.get(node)?.imported;
  if (
    namesConfigModule(imported?.specifier) &&
    (imported?.imported === undefined || imported.imported === 'default')
  ) {
    // Reading named members of the module is judged by their names. A rest
    // element takes the others too, and `call`, `apply` and `bind` use a default
    // export as the function it is.
    const use = outsideValueWrappers(node, scope);
    if (use?.key === 'object') {
      const member = accessedMember(use.parent);
      return member === undefined || ['call', 'apply', 'bind'].includes(member);
    }
    const target = use?.key === 'init' ? use.parent.id : undefined;
    return !(
      isNode(target) &&
      target.type === 'ObjectPattern' &&
      nodeList(target.properties).every((property) => property.type === 'ObjectProperty')
    );
  }
  return [accessedMember(node), identifierName(node), imported?.imported].some((name) =>
    TEST_APP_BUILDERS.has(name),
  );
}

/** Whether the child only declares or spells a name, and so reads no value. */
function namesOnly(node: AstNode, key: string): boolean {
  return (
    key === 'exported' ||
    (key === 'id' && identifierName(node.id) !== undefined) ||
    ((key === 'property' || key === 'key') && node.computed !== true)
  );
}

/** Finds all functions that can reach a builder, optionally before a guard. */
function testSupportBuilders(
  supports: ReadonlyMap<AstNode, TestSupportBody>,
  beforeGuard: boolean,
): ReadonlySet<AstNode> {
  const callers = new Map<AstNode, AstNode[]>();
  const pending: AstNode[] = [];
  for (const [fn, support] of supports) {
    if (beforeGuard ? support.unguarded : support.builds) pending.push(fn);
    for (const [callee, guarded] of support.calls) {
      if (beforeGuard && guarded) continue;
      const uses = callers.get(callee);
      if (uses === undefined) callers.set(callee, [fn]);
      else uses.push(fn);
    }
  }
  const reached = new Set(pending);
  while (pending.length > 0)
    for (const caller of callers.get(pending.pop()!) ?? []) {
      if (reached.has(caller)) continue;
      reached.add(caller);
      pending.push(caller);
    }
  return reached;
}

/**
 * Reads the statements in execution order. Every reference to a builder or to a
 * local function counts as a call there, because whatever receives it may call
 * it. A function that no name holds counts where it is written.
 */
function testSupportBody(
  body: readonly AstNode[],
  scope: ReturnType<typeof indexConfigBindings>,
): TestSupportBody {
  const calls = new Map<AstNode, boolean>();
  let builds = false;
  let unguarded = false;
  let guarded = false;
  let canReturn = false;
  const call = (fn: AstNode): void => {
    calls.set(fn, guarded && (calls.get(fn) ?? true));
  };
  for (const statement of body) {
    if (statement.type === 'ImportDeclaration' || statement.exportKind === 'type') continue;
    if (!canReturn && statement.type === 'ExpressionStatement' && isNode(statement.expression)) {
      const expression = unwrapValue(statement.expression);
      const check =
        expression?.type === 'AwaitExpression' && isNode(expression.argument)
          ? unwrapValue(expression.argument)
          : expression;
      if (
        check?.type === 'CallExpression' &&
        isNode(check.callee) &&
        identifierName(unwrapValue(check.callee)) === 'assertTestDatabase'
      )
        guarded = true;
    }
    const pending = [statement];
    while (pending.length > 0) {
      const node = pending.pop()!;
      if (isTypeOnlyNode(node) || node.exportKind === 'type') continue;
      if (isFunctionNode(node) || node.type.endsWith('Method')) {
        if (!namedFunction(node, scope)) call(node);
        continue;
      }
      if (node.type === 'ReturnStatement') canReturn = true;
      const local = localFunction(scope.bindings.get(node));
      if (local !== undefined) call(local);
      if (handsOnBuilder(node, scope)) {
        builds = true;
        if (!guarded) unguarded = true;
      }
      for (const [key, child] of Object.entries(node)) {
        if (AST_METADATA.has(key) || namesOnly(node, key)) continue;
        if (isNode(child)) pending.push(child);
        else for (const entry of nodeList(child)) pending.push(entry);
      }
    }
  }
  return { builds, unguarded, guarded, calls };
}

/**
 * The line a run prints for a signing secret when the project loads no dotenv
 * file the CLI may write it in: where to set it instead, and why the CLI could not write it.
 *
 * @param declaration - What the configuration declares, when it could be read
 * @param variableName - The variable the line names
 * @param blockedBy - A nested ignore file that exposes the dotenv file
 * @returns The message for the log sink
 */
function secretEnvironmentLine(
  declaration: EnvFileDeclaration | undefined,
  variableName: string,
  blockedBy: string | undefined,
): string {
  if (blockedBy !== undefined) return secretEnvIgnoreNotice(variableName, blockedBy);
  return declaration?.kind === 'absent'
    ? `Set ${variableName} in the environment: this project's config declares no dotenv file, ` +
        "and its Deno start task loads none (ConfigPlugin({ envFilePath: '.env', envFileOptional: true }) adds one)."
    : declaration?.kind === 'paths'
      ? `Set ${variableName} in the environment: ${CONFIG_MODULE} loads no dotenv file but .env.test, which is for tests.`
      : `Set ${variableName} where the app reads configuration; its dotenv path could not be determined.`;
}

/**
 * How many times a generated `SIGNING_SECRET` is drawn while it still equals the
 * JWT secret. AuthPlugin refuses a signing secret equal to the JWT one, so a
 * draw that matches is drawn again; the bound is for a generator that answers the
 * same value every time, which no distinct secret can satisfy.
 */
const SIGNING_SECRET_DRAWS = 8;

/**
 * Reports why a directory is a workspace root, or `undefined` when it is not.
 *
 * `setu add` at a root used to write the pin into the root manifest and exit 0.
 * Nothing reads it there: plugin gating reads the MEMBER's manifest, so the
 * package looked installed while every member's `generate` still refused the
 * schematics it unlocks. Three markers, because a root is recognisable three
 * ways — the CLI's own workspace manifest, a Deno `workspace` key, and an npm
 * or Bun `workspaces` key — and a hand-built workspace may carry only one.
 *
 * @param fs - The filesystem to read through
 * @param dir - The target directory
 * @returns The marker found, for the refusal to name
 */
/**
 * Extra permissions a package needs that the generated `start` task does not
 * already request, keyed by specifier.
 *
 * A NOTE rather than an automatic edit to `denoPermissions`: `--allow-write` is
 * needed only by the storage plugin's `local` provider, and granting filesystem
 * write to every project that installs an S3-backed capability would be a
 * security regression traded for an ergonomics one. The generated task's
 * contract is that it stays least-privilege.
 */
const PERMISSION_NOTES: ReadonlyMap<string, readonly string[]> = new Map([
  [
    // The built-in `self` indicator reads the host name. Measured on a bare Deno
    // scaffold: without the flag `/health` answers `down`, so `/ready` fails too.
    '@setu-ts/health-plugin',
    [
      "  The built-in 'self' check reads the host name, so a Deno project needs",
      '  --allow-sys in its start task, or /health reports down.',
    ],
  ],
]);

/**
 * Prints the permission note for a package that needs one.
 *
 * X8-9: with `STORAGE_PROVIDER=local` an otherwise untouched scaffolded project
 * answered every upload with a parse failure and reported `storage: up`,
 * because the generated task requests `--allow-read` but not `--allow-write`.
 * The provider now refuses to connect with the flag named; this says so before
 * the developer ever runs it.
 *
 * @param specifier - The package that was added
 * @param log - Output sink
 */
function printPermissionNote(specifier: string, log: (message: string) => void): void {
  const note = PERMISSION_NOTES.get(specifier);
  if (note === undefined) {
    return;
  }
  log('');
  log('Note:');
  for (const line of note) {
    log(line);
  }
}

/**
 * Prints the `add` usage text.
 *
 * @param log - Output sink
 */
function printAddHelp(log: (message: string) => void): void {
  log(
    `Usage: ${PROGRAM_NAME} add <plugin> [plugins...] [--dir <path>] [--dry-run] [--module <name>]`,
  );
  log(
    '--plugin-only installs view without examples (the full-stack default); incompatible with --module.',
  );
  // Generated from the table the prompt reads, so the two cannot list different values.
  for (const choice of ADD_CHOICES) {
    const targets =
      choice.subject ?? choice.packages.map((pkg) => pkg.replace(/-plugin$/, '')).join(' and ');
    const after =
      choice.after === undefined ? '' : ` (with --${choice.after.flag} ${choice.after.value})`;
    // A plain flag shows no value list: it takes no value on the command line.
    log(
      choice.boolean === true
        ? `--${choice.flag} selects ${targets}${after}.`
        : `--${choice.flag} ${choice.values().join('|')} selects ${targets}${after}.`,
    );
  }
  log('--remember <seconds> gives SessionPlugin a remember-me lifetime: any positive whole');
  log('number of seconds, at least the session maxAge (7200 unless the call sets one). The');
  log('prompt offers unset, 1 day, 7 days and 30 days; --yes leaves it unset.');
  log('--dimensions <n> registers the memory vector store for vectors of that length, your');
  log("embedding model's; without it the call is printed. Another adapter refuses it.");
  log('--sign-in (with add auth only) writes the ready-made sign-in of the full-stack');
  log('template: the users table, the account module, the pages and guards, and the');
  log('auth and pagePolicies wiring. It needs add database --type drizzle first.');
  log('In a terminal, each of these that is left out is asked, default first; a workspace member');
  log('and a Workers project are not asked for a transport backend, nor Workers for the');
  log('vector-store adapter (only memory applies there). A given --dialect sqlite offers only');
  log('--type drizzle, and a given --redis-client only redis backends. Nothing is asked when no');
  log('answer would let the command succeed. --yes, -y takes every default without prompting.');
  log('');
  log('Adds a Setu-TS package to this project, pinned to the version of the CLI');
  log("that added it — so a project's framework packages stay on one version.");
  log('');
  log('Standalone: add messaging --broker <name> or add queue --queue <name>.');
  log('Redis arms: add cache --store redis, add idempotency --store redis,');
  log('add scheduler --lock redis, add realtime-backplane --backplane redis.');
  log('The client is inferred from the project (node-redis when it imports the');
  log('generated helper, otherwise ioredis); --redis-client <ioredis|node-redis> is');
  log('accepted only with a Redis arm and must agree with the inference.');
  log('Workspace members use their workspace broker; existing configuration is preserved.');
  log('add view writes its page controller to src/controllers/, or with --module <name> into');
  log('that module; a project with modules requires --module.');
  log('');
  log('Available:');
  for (const name of addableNames()) {
    log(`  ${name}`);
  }
  log('');
  log('The full specifier works too, so `add auth` and `add @setu-ts/auth-plugin`');
  log('are the same command. This writes the manifest and does not install for');
  log("you; it prints the project's install command (deno, npm or bun) to run.");
}

/**
 * The lines `setu add view` prints when the config may not register the views
 * controller: it must import the registrar from the barrel or module index the
 * controller joined, and call it inside the generated factory.
 *
 * @param config - The current `setu.config.ts`, or undefined when the project has none
 * @param module - The module the controller joined, or undefined for a flat project
 * @returns Nothing when the registration is in place, otherwise the guidance
 */
export function viewRegistrationAdvice(
  config: string | undefined,
  module: string | undefined,
): string[] {
  const registrar = module === undefined ? 'registerGeneratedRoutes' : 'registerModules';
  const specifier = `./${module === undefined ? 'src/controllers' : 'src/modules'}/index.ts`;
  const call = `  ${registrar}(app.router, app.services);`;
  const importLine = `  import { ${registrar} } from '${specifier}';`;
  if (config === undefined)
    return [
      'No setu.config.ts: where the application is composed, register /ui with:',
      importLine,
      call,
    ];
  const visible = maskComments(config);
  const factory = factoryScope(config);
  // undefined when the config cannot be classified: the call cannot be verified.
  const body =
    factory === undefined ? maskSourceCode(config) : factory.code.slice(factory.start, factory.end);
  // Every import of the registrar, with the local name it is bound to. The lexer
  // skips comments itself, so it reads the raw config; a file it cannot classify
  // has no readable bindings, as the empty match over '' gave before.
  const lexed = lexImportSpecifiers(config);
  const bindings =
    lexed.kind === 'ok'
      ? lexed.spans.flatMap((span) =>
          span.kind === 'static' &&
          span.declarationKind === 'import' &&
          span.declaration !== undefined &&
          !span.typeOnly
            ? span.declaration.valuePairs
                .filter(([name]) => name === registrar)
                .map(([, local]) => ({ source: span.value, local }))
            : [],
        )
      : [];
  const sources = bindings.map((binding) => binding.source);
  const imported = sources.includes(specifier);
  // An aliased import is called by its local name.
  const local = bindings.find((binding) => binding.source === specifier)?.local ?? registrar;
  if (visible === undefined || body === undefined)
    return [
      `Cannot verify that setu.config.ts calls ${registrar}, which registers /ui; it needs:`,
      importLine,
      call,
    ];
  const elsewhere = sources.find((source) => source !== specifier);
  if (!imported && elsewhere !== undefined)
    return [
      `setu.config.ts imports ${registrar} from ${escapeName(elsewhere)}, but /ui is registered through ${specifier}; import it from there:`,
      importLine,
      ...(callsIdentifier(body, local) ? [] : [call]),
    ];
  if (callsIdentifier(body, local)) return [];
  return [
    `setu.config.ts does not call ${registrar}, so /ui is not registered; add:`,
    ...(imported ? [] : [importLine]),
    call,
  ];
}

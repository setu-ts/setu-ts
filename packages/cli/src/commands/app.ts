/**
 * The `setu generate app` command — adds a member to a workspace.
 *
 * Not a schematic. `Schematic` is a PURE `(names, options) => GeneratedFile[]`
 * that performs no I/O, and this command reads the workspace manifest,
 * allocates a port from it, and regenerates every existing member's discovery
 * module. Hoisting all of that into `SchematicOptions` would put workspace state
 * on a published interface no other schematic reads. It is dispatched from
 * `generate` the way `custom` already is, so both verbs share one `--dir`, one
 * `--dry-run`, and one help surface.
 *
 * @module
 */

import { newerCliRefusal } from '../utils/project-version.ts';
import { failureText } from '../utils/filesystem-errors.ts';
import type { CommandRunner } from '../utils/run-command.ts';
import { posix } from 'node:path';
import { nodeDevtoolEnvFileFlag, planNodeDevtool } from '../devtool/npm-manifest.ts';
import { reportAgentsHint, withRefreshedBriefs } from '../agents/refresh.ts';
import { formatForWriter } from '../devtool/dev-entry.ts';
import type { IFileSystem } from '@setu-ts/common';

import type { ParsedArgs } from '../args.ts';
import { stringFlag, stringFlags } from '../args.ts';
import {
  APP_VERB,
  EXIT_ERROR,
  EXIT_INTERRUPTED,
  EXIT_OK,
  EXIT_USAGE,
  isTargetRuntime,
  PROGRAM_NAME,
  TARGET_RUNTIMES,
  TEMPLATES,
} from '../constants.ts';
import {
  devtoolDevRunner,
  devtoolRunnerRefusal,
  devtoolRuntimeRefusal,
  devtoolStarterRefusal,
  withDevtool,
} from '../devtool/planner.ts';
import { MINIMAL_HOST } from '../templates/minimal.ts';
import { TELEMETRY_PEERS } from '../templates/client-dependencies.ts';
import { TELEMETRY_PRELOAD_PATH } from '../templates/telemetry-preload.ts';
import {
  cliInvocation,
  projectFiles,
  resolveHost,
  withEnvFile,
} from '../templates/project-files.ts';
import { resolveTemplateChoice, type TemplateChoice } from '../templates/choice.ts';
import { resolveLoggerChoice, withLogger } from '../templates/logger.ts';
import { isCoveredDotenvName, readDotenvFlag } from '../templates/env-file.ts';
import { planWorkspacePeers } from '../utils/peer-dependencies.ts';
import { listTemplates } from '../templates/registry.ts';
import { asciiNameHint, deriveNames, escapeName, IDENTIFIER_NAME_RULE } from '../utils/names.ts';
import {
  findExisting,
  readExistingText,
  reportDryRunPlan,
  firstDuplicatePath,
  type GeneratedFile,
  interruptedRunRetryHint,
  joinPath,
  writeFiles,
} from '../utils/file-writer.ts';
import {
  DISCOVERY_MODULE,
  DISCOVERY_SPECIFIER,
  renderDiscoveryModule,
  SERVICE_PORT_EXPORT,
} from '../workspace/discovery-module.ts';
import { imagesLeaveOutSecretFile } from '../utils/env-planning.ts';
import { logContainerOutcomes, workspaceContainerFiles } from '../workspace/compose.ts';
import { renderTransportSection, replaceTransportSection } from '../workspace/root-files.ts';
import { workspaceK8sFiles } from '../workspace/k8s.ts';
import {
  isWorkspaceRuntime,
  workspaceProfile,
  type WorkspaceRuntimeProfile,
} from '../workspace/runtime-profile.ts';
import type { PortProbe } from '../workspace/port-probe.ts';
import { withWorkspaceMember } from '../workspace/member-host.ts';
import { planRootNodeModulesDir, ROOT_MANIFEST } from '../workspace/root-manifest.ts';
import {
  BROKERS,
  type BrokerSpec,
  brokerSpec,
  memberServiceClash,
} from '../workspace/transport.ts';
import {
  RPC_ALIASES,
  RPC_STYLES,
  getRpc,
  grpcTargets,
  rpcSpec,
  type RpcStyle,
} from '../workspace/rpc.ts';
import { memberTransportModule } from '../workspace/rewire.ts';
import {
  allocateDevtoolPort,
  allocateDevPort,
  allocatePort,
  devtoolRangeStart,
  MAX_PORT,
  MEMBERS_DIR,
  MEMBER_NAME_RULE,
  MIN_PORT,
  isMemberName,
  readPortFlag,
  readWorkspaceManifest,
  renderWorkspaceManifest,
  WORKSPACE_MANIFEST,
  WORKSPACE_VERSION,
  type WorkspaceManifest,
  type WorkspaceManifestProblem,
  findSecretCollision,
  manifestProblemDetail,
  workspaceSecretVariables,
} from '../workspace/manifest.ts';
import { describeReconcileFailure, reconcileMembers } from '../workspace/reconcile.ts';
import { interruptionMessage } from '../utils/interruption.ts';
import { operatorSecretFiles } from '../workspace/operator-secrets.ts';

/**
 * Everything `runAppCommand` reaches the outside world through.
 */
export interface AppDependencies {
  /** Runs external tools; formatting a Deno project's files runs `deno fmt`. */
  readonly runCommand?: CommandRunner;
  /** Creates secrets for ignored member configuration. */
  readonly secret?: () => string;
  /** The filesystem to read the workspace through and write the member with. */
  readonly fs: IFileSystem;
  /** The workspace root to operate on (absolute, already `--dir`-resolved). */
  readonly dir: string;
  /** The ` --dir=…` an advised command needs to reach this workspace, or nothing. @since 0.15.0 */
  readonly at?: string;
  /** Working directory for next-step paths; defaults to the workspace root. @since 0.14.0 */
  readonly cwd?: string;
  /** Writes a line of normal output. */
  readonly log: (message: string) => void;
  /** Writes a line of error output. */
  readonly error: (message: string) => void;
  /** Checks whether a candidate port is currently bindable. */
  readonly portAvailable?: PortProbe;
  /** Cooperative interruption signal checked at write boundaries. */
  readonly interrupt?: AbortSignal;
}

/**
 * Renders a scaffold's destination as a path relative to the caller, for the
 * next-step `cd` line.
 *
 * Shell metacharacters are backslash-escaped and a leading `-` is prefixed
 * with `./`, so the result is normally one working shell word. Characters
 * that could move the cursor, break the line, or reorder the display are left
 * to {@linkcode escapeName}, which prints them as `\uXXXX` rather than quoting
 * them for a shell: the line is display-safe, but the result is not always a
 * word a shell can run.
 * @param cwd - The caller's working directory
 * @param root - The scaffold destination
 * @returns The relative path for the next-step cd command
 * @since 0.14.1
 */
export function scaffoldCdPath(cwd: string, root: string): string {
  const path = posix.relative(cwd, root) || '.';
  const word = path.startsWith('-') ? `./${path}` : path;
  return escapeName(word.replace(/[^\w./\p{L}\p{N}\p{Cc}\p{Cf}\p{Zl}\p{Zp}-]/gu, '\\$&'));
}

/**
 * Reads and validates `--rpc`.
 *
 * `tcp` is refused by name rather than accepted as a synonym for `http`: this
 * framework has no raw-TCP transport, and quietly handing back HTTP under another
 * name would leave the user believing they chose something.
 *
 * @param flags - The parsed flags
 * @returns The style (`http` when the flag is absent), or the refusal to print
 */
function readRpcFlag(
  flags: Readonly<Record<string, string | boolean | readonly string[]>>,
):
  | { readonly ok: true; readonly style: RpcStyle }
  | { readonly ok: false; readonly message: string } {
  const raw = flags['rpc'];
  if (raw === undefined) return { ok: true, style: 'http' };
  if (typeof raw !== 'string') {
    return { ok: false, message: `--rpc needs a value: ${RPC_STYLES.join(' | ')}.` };
  }
  const spec = getRpc(raw);
  if (spec !== undefined) return { ok: true, style: spec.name };
  const alias = Object.hasOwn(RPC_ALIASES, raw) ? RPC_ALIASES[raw] : undefined;
  return {
    ok: false,
    message:
      alias === undefined
        ? `Unknown --rpc "${escapeName(raw)}". Expected one of: ${RPC_STYLES.join(', ')}.`
        : `There is no raw ${raw} transport: every inter-service path here is HTTP over ` +
          `${raw} or a broker client over ${raw}. Use --rpc ${alias} for direct calls ` +
          `through the discovery map, or the workspace broker for messages.`,
  };
}

/**
 * Prints the command's usage.
 *
 * @param log - Output sink
 */
function printUsage(log: (message: string) => void, at = ''): void {
  log(
    `Usage: ${PROGRAM_NAME} generate ${APP_VERB} <name> [--template <name>] ` +
      `[--port <n>] [--dir <path>]`,
  );
  log('');
  log(`Adds a service to a Setu workspace: creates ${MEMBERS_DIR}/<name>/, allocates it a`);
  log(`port, and registers it in every other member's static discovery map.`);
  log('');
  log('Options:');
  // From the constant, not a hand-written list: this said
  // an incomplete hand-written list while `full-stack` was refused, and would have
  // gone on saying it after the refusal was lifted.
  log(`  --template <name>   ${TEMPLATES.join(' | ')}`);
  // The alias is annotated here as it is in `new --help` (plan §3.2): read from
  // the registry, so a later alias cannot be listed as a bare peer.
  for (const template of listTemplates()) {
    if (template.aliasOf !== undefined) {
      log(`                      ${template.name} is an alias of ${template.aliasOf}`);
    }
  }
  log('  --style <name>      Code style for a styleable template: functional | class-based');
  log('  --logger <name>     console | pino (default pino)');
  log('  --port <n>          Bind this port instead of the next one the CLI would allocate');
  log(
    '  --devtool           Enable the local diagnostics connector for this member (Deno or Node)',
  );
  log('  --devtool-port <n>  The loopback port the connector binds (allocated by default)');
  log('  --dotenv <path>     Store local configuration in this ignored relative path');
  log("  --depends-on <name> Wait for this sibling's /ready endpoint before starting this member");
  log(
    `  --rpc <style>       ${RPC_STYLES.join(' | ')} (default http): grpc co-serves Connect/gRPC`,
  );
  log('  --dir <path>        The workspace root, instead of the working directory');
  log('  --dry-run           Print what would be created, write nothing');
  log('  --yes, -y           Accepted for scripts; generate never prompts');
  log('');
  log(`The broker is the workspace's, recorded in ${WORKSPACE_MANIFEST}, and every member`);
  log('inherits it — services can only talk over a bus they share. Change it for every');
  log(`member with \`${PROGRAM_NAME} workspace broker <name>${at}\`.`);
}

/**
 * Reports why the target directory is not a usable workspace.
 *
 * @param dir - The directory that was probed
 * @param error - Error sink
 * @returns The exit code to return
 */
function reportNoWorkspace(
  dir: string,
  problem: WorkspaceManifestProblem,
  error: (message: string) => void,
): number {
  if (problem.kind === 'absent') {
    error(`No ${WORKSPACE_MANIFEST} in ${escapeName(dir)}, so this is not a Setu workspace.`);
    error(`Create one with \`${PROGRAM_NAME} new <name> --workspace\`, then run this inside it.`);
    return EXIT_ERROR;
  }
  if (problem.kind === 'unsupported-version') {
    error(
      `${escapeName(joinPath(dir, WORKSPACE_MANIFEST))} declares version ${escapeName(
        String(problem.version),
      )}, ` + `and this CLI understands version ${WORKSPACE_VERSION}.`,
    );
    error(
      manifestProblemDetail(problem) ??
        'Upgrade the CLI, or check the file into version control and roll it back.',
    );
    return EXIT_ERROR;
  }
  if (problem.kind === 'invalid-port') {
    error(
      `${escapeName(joinPath(dir, WORKSPACE_MANIFEST))} gives ${escapeName(
        problem.field,
      )} the port ${escapeName(String(problem.port))}, ` +
        `which no service can bind: it must be an integer between ${MIN_PORT} and ${MAX_PORT}.`,
    );
    error(
      "Every port here is written into a member's own entry point and into every sibling's " +
        'discovery map, so this would break the whole workspace.',
    );
    return EXIT_ERROR;
  }
  if (problem.kind === 'unknown-redis-client') {
    error(
      `${escapeName(joinPath(dir, WORKSPACE_MANIFEST))} names unknown redisClient "${escapeName(problem.redisClient)}". Expected node-redis, or omit it for ioredis.`,
    );
    return EXIT_ERROR;
  }
  if (problem.kind === 'unknown-broker') {
    error(
      `${escapeName(joinPath(dir, WORKSPACE_MANIFEST))} names the broker "${escapeName(
        String(problem.broker),
      )}", ` + `which this CLI does not know. Expected one of: ${BROKERS.join(', ')}.`,
    );
    error(
      'Refused rather than defaulted: quietly moving every member off the bus this workspace ' +
        'asked for would leave services that cannot reach each other and nothing saying why.',
    );
    return EXIT_ERROR;
  }
  if (problem.kind === 'unreadable') {
    error(problem.message);
    return EXIT_ERROR;
  }
  const detail = manifestProblemDetail(problem);
  if (detail !== undefined) {
    error(`${escapeName(joinPath(dir, WORKSPACE_MANIFEST))} cannot be used. ${detail}`);
    return EXIT_ERROR;
  }
  error(`${escapeName(joinPath(dir, WORKSPACE_MANIFEST))} is not a readable workspace manifest.`);
  error(`It must be JSON carrying \`version\`, \`basePort\`, and a \`members\` array.`);
  return EXIT_ERROR;
}

/**
 * Builds the whole plan: the member's project, every member's discovery module,
 * and the rewritten manifest.
 *
 * The new member's discovery module comes from the regeneration pass ONLY,
 * never also from its host's files — `findExisting` probes the filesystem and
 * cannot see one path planned twice, so both would be written with the last
 * silently winning.
 *
 * @param name - The member's kebab-case name
 * @param next - The manifest as it will be after this member is added
 * @param args - The parsed environment and logger options
 * @param choice - The already resolved template and style choice
 * @returns The planned files, or the usage refusal to print
 */
function planMember(
  name: string,
  next: WorkspaceManifest,
  args: ParsedArgs,
  choice: Extract<TemplateChoice, { readonly ok: true }>,
  broker: BrokerSpec,
  profile: WorkspaceRuntimeProfile,
  rootManifest: string,
  rootGitignore: string,
  secret: (() => string) | undefined,
  devtoolPort?: number,
):
  | {
      readonly ok: true;
      readonly files: readonly GeneratedFile[];
      readonly notice?: string;
      readonly logger?: string;
    }
  | {
      readonly ok: false;
      readonly message: string;
      /** Whether the workspace is what refuses, rather than the command line. */
      readonly workspace?: true;
    } {
  const envFile = readDotenvFlag(args.flags['dotenv']);
  if (!envFile.ok) return { ok: false, message: envFile.message };

  const extra: GeneratedFile[] = [];

  // A template with a frontend build needs `node_modules`, which only the root
  // may enable. Measured: a real `react-router build` and an SSR 200 both work
  // inside a member once the root declares it.
  if (choice.template?.manifest?.npmBuild !== undefined) {
    // Deno only. `nodeModulesDir` is a Deno setting that turns on the real
    // `node_modules` directory npm and Bun have BY CONSTRUCTION — so on an npm
    // workspace there is nothing to enable, and asking for the field would mean
    // reading a `deno.json` that does not exist there. Left ungated, the absent
    // file lands in the unparseable-root branch and the member is refused with
    // advice that would change nothing if followed.
    if (profile.manifestKind === 'deno') {
      const plan = planRootNodeModulesDir(rootManifest, name, rootGitignore);
      if (plan.kind === 'refused') return { ok: false, message: plan.message, workspace: true };
      if (plan.kind === 'update') extra.push(plan.file, ...(plan.extra ?? []));
    }
  }

  // The WORKSPACE's runtime, never a per-member flag: members share one root
  // manifest and one lockfile, so a member built with a different toolchain than
  // the root that installs it is not a member at all. A runtime swap can still
  // apply — the template data decides that, per target, exactly as it does for a
  // standalone project.
  // The HOST, not the template: `--style class-based` resolves to the
  // template's precomputed variant, and the member inherits it exactly as a
  // standalone project does.
  const initial = resolveHost(choice.host ?? MINIMAL_HOST, profile.runtime);
  const loggerChoice = resolveLoggerChoice(args, profile.runtime, initial);
  if (!loggerChoice.ok) return loggerChoice;
  const resolved =
    loggerChoice.logger === undefined ? initial : withLogger(initial, loggerChoice.logger);
  const envHost = envFile.path === undefined ? resolved : withEnvFile(resolved, envFile.path);
  if (envHost === undefined) {
    return {
      ok: false,
      // No Workers arm here, deliberately, unlike the standalone `new` path: a
      // workspace refuses `--runtime cloudflare-workers` at creation and
      // `readWorkspaceManifest` refuses a manifest naming it, so a Workers
      // member cannot exist and a branch for one would be unreachable.
      message:
        '--dotenv requires a template that registers ConfigPlugin ' +
        '(rest, microservice, class-based, or full-stack).',
    };
  }
  const host = withWorkspaceMember(
    envHost,
    broker,
    rpcSpec(next.members.find((member) => member.name === name)?.rpc),
    name,
    profile,
    next.brokerUrl,
    grpcTargets(next.members, name),
    (next.members.find((member) => member.name === name)?.dependsOn ?? []).length > 0,
  );
  // A starter factory owns its construction, and kernel diagnostics reach the
  // constructor only — refused here, before anything is planned, because the
  // connector would refuse to activate at start with nothing saying why.
  const starterRefusal = devtoolStarterRefusal(envHost);
  if (devtoolPort !== undefined && starterRefusal !== undefined) {
    return { ok: false, message: starterRefusal };
  }

  const memberRoot = joinPath(MEMBERS_DIR, name);

  const devHost =
    devtoolPort === undefined
      ? host
      : withDevtool(host, devtoolPort, profile.runtime, {
          symbol: SERVICE_PORT_EXPORT,
          from: DISCOVERY_SPECIFIER,
        });

  const files: GeneratedFile[] = projectFiles(
    name,
    profile.runtime,
    devHost,
    {
      symbol: SERVICE_PORT_EXPORT,
      from: DISCOVERY_SPECIFIER,
      ...(next.members.find((member) => member.name === name)?.inspectPort === undefined
        ? {}
        : { inspectPort: next.members.find((member) => member.name === name)!.inspectPort! }),
    },
    secret === undefined ? undefined : { secret },
  )
    // The preload belongs to workspaceContainerFiles, which emits it as
    // createOnly — a duplicate path would refuse the batch, so the copy from
    // the project template is dropped here.
    .filter((file) => file.path !== TELEMETRY_PRELOAD_PATH)
    .map((file) => ({ ...file, path: joinPath(memberRoot, file.path) }));

  if (devtoolPort !== undefined && profile.runtime === 'node') {
    const index = files.findIndex((file) => file.path === joinPath(memberRoot, 'package.json'));
    const manifest = files[index]!;
    const plan = planNodeDevtool(
      manifest.contents,
      manifest.path,
      nodeDevtoolEnvFileFlag([devHost.manifest?.envFilePath ?? '.env']),
    );
    if (!plan.ok) return plan;
    if (plan.contents !== undefined) files[index] = { ...manifest, contents: plan.contents };
  }

  // Every member, not only the new one: adding a service registers it with its
  // callers, which is the whole point — a sibling that never learns the new name
  // resolves it to `[]`.
  for (const member of next.members) {
    files.push({
      path: joinPath(MEMBERS_DIR, member.name, DISCOVERY_MODULE),
      contents: renderDiscoveryModule(member, next.members, profile),
      managed: true,
    });
  }

  files.push({
    path: WORKSPACE_MANIFEST,
    contents: renderWorkspaceManifest(next),
    managed: true,
  });

  // Regenerated for the whole workspace on every member, exactly as the discovery
  // modules are: a stack that names two of three members is worse than none, and
  // the ports it publishes come from the same manifest the maps do.
  for (const file of workspaceContainerFiles(next, broker, profile)) files.push(file);
  for (const file of workspaceK8sFiles(next, broker)) files.push(file);

  for (const file of extra) files.push(file);

  return {
    ok: true,
    files,
    ...(choice.notice === undefined ? {} : { notice: choice.notice }),
    ...(loggerChoice.logger === undefined ? {} : { logger: loggerChoice.logger }),
  };
}

/**
 * Runs `setu generate app`.
 *
 * Refuses outside a workspace, refuses a duplicate member, and checks every
 * planned path for an existing file BEFORE the first write. The regenerated
 * discovery modules and the manifest are {@linkcode GeneratedFile.managed}, so
 * rewriting them is not an overwrite; the member's own source is not, so a name
 * that already has files on disk is still refused. The next-step path is
 * relative to the directory the command was invoked from.
 *
 * @param args - Arguments after the `generate` verb, already parsed
 * @since 0.14.1
 * @param deps - Filesystem, workspace root, and output sinks
 * @returns `0` on success, `1` on a runtime error, `2` on a usage error
 */
export async function runAppCommand(args: ParsedArgs, deps: AppDependencies): Promise<number> {
  if (args.flags['help'] === true || args.flags['h'] === true) {
    printUsage(deps.log, deps.at);
    return EXIT_OK;
  }

  const rawName = args.positionals[1];
  if (rawName === undefined) {
    printUsage(deps.error, deps.at);
    return EXIT_USAGE;
  }

  // Read through the same helper `setu new --workspace --port` uses, so the two
  // flag sites cannot disagree about what a bindable port is.
  const requested = readPortFlag(args.flags);
  if (!requested.ok) {
    deps.error(requested.message);
    return EXIT_USAGE;
  }

  const at = deps.at ?? '';

  // The broker belongs to the WORKSPACE: members can only meet on a bus they
  // share, so a per-member choice would make a workspace whose services cannot
  // reach each other expressible in one flag. The standalone broker flags get
  // the same refusal with their own reason — they configure ONE project, and a
  // member inherits whatever the workspace already recorded. `--transport` is
  // the pre-M138 name, refused with the two flags that replaced it.
  for (const flag of [
    'transport',
    'transport-url',
    'broker',
    'broker-url',
    'queue',
    'redis-client',
  ] as const) {
    if (args.flags[flag] !== undefined) {
      if (flag === 'transport' || flag === 'transport-url') {
        deps.error(
          `--${flag} no longer exists. A member chooses how it is called with --rpc ` +
            `(${RPC_STYLES.join(' | ')}); the broker is the workspace's.`,
        );
        deps.error(
          `This workspace records its broker in ${WORKSPACE_MANIFEST}; change it for every ` +
            `member with \`${PROGRAM_NAME} workspace broker <name>${at}\`.`,
        );
      } else if (flag === 'broker' || flag === 'queue') {
        deps.error(
          `--${flag} selects a STANDALONE project's own backend; a workspace member inherits ` +
            `the workspace's broker instead.`,
        );
        deps.error(
          `This workspace already records its broker in ${WORKSPACE_MANIFEST}. Change it for ` +
            `every member with \`${PROGRAM_NAME} workspace broker <name>${at}\`, or scaffold this ` +
            `service outside the workspace with ` +
            `\`${PROGRAM_NAME} new <name> --template microservice --${flag} <value>\`.`,
        );
      } else if (flag === 'redis-client') {
        // Its own text: the generic suggestion has no Redis broker, and a
        // --redis-client with no Redis arm is refused.
        deps.error(
          '--redis-client is a workspace-wide choice, not a per-member one: members share the ' +
            'Redis client the workspace records.',
        );
        deps.error(
          `Change it with \`${PROGRAM_NAME} workspace broker redis --redis-client <value>${at}\`. ` +
            `This workspace already records its own in ${WORKSPACE_MANIFEST}.`,
        );
      } else {
        deps.error(
          `--${flag} is a workspace-wide choice, not a per-member one: members can only talk ` +
            `over a broker they share.`,
        );
        deps.error(
          `Change it for every member with ` +
            `\`${PROGRAM_NAME} workspace broker <name> --${flag} <value>${at}\`. ` +
            `This workspace already records its own in ${WORKSPACE_MANIFEST}.`,
        );
      }
      return EXIT_USAGE;
    }
  }

  const rpc = readRpcFlag(args.flags);
  if (!rpc.ok) {
    deps.error(rpc.message);
    return EXIT_USAGE;
  }

  const names = deriveNames(rawName);
  if (!isMemberName(names.kebab)) {
    // Quoting the name back as typed, so through `escapeName`: a control
    // character here would forge a standalone line in the rendered message.
    deps.error(
      `Invalid name "${escapeName(rawName)}": ${IDENTIFIER_NAME_RULE} ${MEMBER_NAME_RULE}${asciiNameHint(rawName, (n) => isMemberName(n.kebab))}`,
    );
    return EXIT_USAGE;
  }

  const read = await readWorkspaceManifest(deps.fs, deps.dir);
  if (!read.ok) return reportNoWorkspace(deps.dir, read.problem, deps.error);
  for (const warning of read.warnings) deps.error(`warning: ${warning}`);
  const reconciliation = await reconcileMembers(deps.fs, deps.dir, read.manifest);
  if (!reconciliation.ok) {
    deps.error(describeReconcileFailure(reconciliation));
    return EXIT_ERROR;
  }

  const newer = await newerCliRefusal(
    deps.fs,
    read.manifest.members.map((member) => joinPath(deps.dir, MEMBERS_DIR, member.name)),
    `generate ${APP_VERB}`,
  );
  if (newer !== undefined) {
    for (const line of newer) deps.error(line);
    return EXIT_ERROR;
  }

  // A member's runtime is the WORKSPACE's. The flag is accepted when it agrees
  // and refused when it does not, rather than silently scaffolding a member the
  // root's toolchain cannot install: members share one root manifest and one
  // lockfile, so a Node member inside a Deno workspace is not a member at all.
  const runtimeFlag = stringFlag(args.flags, 'runtime');
  if (runtimeFlag !== undefined && runtimeFlag !== read.manifest.runtime) {
    // The value is quoted through `escapeName` and suggested back only when it
    // names a real runtime: an unvalidated value copied into a command the
    // developer is told to run would carry whatever else the argument held.
    deps.error(
      `This is a ${read.manifest.runtime} workspace, so --runtime ${escapeName(
        runtimeFlag,
      )} cannot apply to one of its members: they share a root manifest and a lockfile, and ` +
        `the root is what installs them.`,
    );
    const suggested = isTargetRuntime(runtimeFlag) ? runtimeFlag : `<${TARGET_RUNTIMES.join('|')}>`;
    // A runtime no workspace can host (Cloudflare Workers) is suggested as its
    // own project: `new … --workspace --runtime cloudflare-workers` would refuse
    // again, and a Worker is its own deployment, not a member of one.
    deps.error(
      isTargetRuntime(runtimeFlag) && !isWorkspaceRuntime(runtimeFlag)
        ? `Create it as its own project: ` +
            `\`${cliInvocation(read.manifest.runtime)} new <name> --runtime ${suggested}\`. ` +
            `A Worker is its own deployment, not a workspace member.`
        : `Create a separate workspace for it: ` +
            `\`${cliInvocation(read.manifest.runtime)} new <name> --workspace --runtime ${suggested}\`.`,
    );
    return isTargetRuntime(runtimeFlag) ? EXIT_ERROR : EXIT_USAGE;
  }

  const name = names.kebab;
  if (read.manifest.members.some((member) => member.name === name)) {
    deps.error(`Workspace member "${name}" already exists in ${joinPath(MEMBERS_DIR, name)}.`);
    deps.error('Choose a different name, or remove that member from the workspace first.');
    return EXIT_ERROR;
  }
  const clash = memberServiceClash(
    name,
    brokerSpec(read.manifest.broker, read.manifest.redisClient),
    read.manifest.members,
  );
  if (clash !== undefined) {
    deps.error(`${clash} Choose another one.`);
    return EXIT_ERROR;
  }

  const dependencies = stringFlags(args.flags, 'depends-on');
  if (args.flags['depends-on'] !== undefined && dependencies === undefined) {
    deps.error('--depends-on needs a member name. Repeat the flag for each prerequisite.');
    return EXIT_USAGE;
  }
  const dependsOn = dependencies ?? [];
  if (new Set(dependsOn).size !== dependsOn.length) {
    deps.error('Each --depends-on member may be named only once.');
    return EXIT_USAGE;
  }
  if (dependsOn.includes(name)) {
    deps.error(`Member "${name}" cannot depend on itself.`);
    return EXIT_USAGE;
  }
  const existingNames = new Set(read.manifest.members.map((member) => member.name));
  const missing = dependsOn.find((dependency) => !existingNames.has(dependency));
  if (missing !== undefined) {
    deps.error(`--depends-on "${escapeName(missing)}" is not an existing workspace member.`);
    return EXIT_ERROR;
  }

  // `--devtool-port` requires `--devtool`, and its value is read through the
  // same helper as `--port`, so the two flag sites cannot disagree about what
  // a bindable port is.
  const devtoolRequested = args.flags['devtool'] !== undefined;
  const devtoolPortFlag = readPortFlag(args.flags, 'devtool-port');
  if (!devtoolPortFlag.ok) {
    deps.error(devtoolPortFlag.message);
    return EXIT_USAGE;
  }
  if (args.flags['devtool-port'] !== undefined && !devtoolRequested) {
    deps.error('--devtool-port requires --devtool.');
    return EXIT_USAGE;
  }

  // An explicit `--port` wins over allocation, but never over another member: two
  // services on one port means the second fails to bind, while every sibling's
  // map still names both — so one name silently resolves to the OTHER service.
  // Refusing here is the only place that can see it, since the collision is
  // between a flag and a file. The collision space widened with the devtool:
  // a member's devtool port is published exactly as its application port is,
  // so `--port` colliding with one fails the same way.
  // Guarded on the flag being present: an absent flag reads as `undefined`,
  // and `undefined === undefined` would match every member carrying no
  // devtool port at all.
  const taken = read.manifest.members.find(
    (member) =>
      member.port === requested.port ||
      (requested.port !== undefined &&
        [member.devtoolPort, member.inspectPort, member.vitePort].includes(requested.port)),
  );
  if (taken !== undefined) {
    const devtoolHeld = taken.devtoolPort === requested.port && taken.port !== requested.port;
    deps.error(
      `Port ${requested.port} is already ${devtoolHeld ? 'the devtool port of' : 'bound by'} ` +
        `the member "${escapeName(taken.name)}" in this workspace.`,
    );
    deps.error(
      `Two listeners on one port cannot both bind, and the launcher or a sibling would ` +
        `connect to whichever process won. Choose another port, or omit --port and ` +
        `let the CLI allocate one.`,
    );
    return EXIT_ERROR;
  }

  let port = requested.port ?? allocatePort(read.manifest);
  if (deps.portAvailable !== undefined && requested.port === undefined) {
    while (port !== undefined && !(await deps.portAvailable(port))) {
      const occupied: WorkspaceManifest = {
        ...read.manifest,
        members: [...read.manifest.members, { name: '__occupied__', port }],
      };
      port = allocatePort(occupied);
    }
  }
  if (port === undefined) {
    deps.error(
      `This workspace has no port left to allocate: every number from its base up to ` +
        `${MAX_PORT} is taken.`,
    );
    deps.error(
      `Lower \`basePort\` in ${WORKSPACE_MANIFEST}, or pass --port to choose one directly.`,
    );
    return EXIT_ERROR;
  }

  // The devtool port is resolved from the manifest AS IT WILL BE — the pending
  // member's own application port included — so allocating it can never hand
  // back the port this very member is about to bind, and an explicit flag can
  // never collide with it.
  let devtoolPort: number | undefined;
  // The workspace runner is written once, at workspace creation, and nothing
  // regenerates it — so a workspace created before the devtool carries a runner
  // that spawns every member's `start` task and passes no per-child
  // environment. Adding a devtool member to it would report success and leave
  // the connector unreachable, so it is refused here, before anything is
  // planned, and created when it is simply absent.
  let devtoolRunnerFile: GeneratedFile | undefined;
  if (devtoolRequested) {
    const runtimeRefusal = devtoolRuntimeRefusal(read.manifest.runtime, 'scaffold');
    if (runtimeRefusal !== undefined) {
      deps.error(runtimeRefusal);
      return EXIT_ERROR;
    }
    const runner = devtoolDevRunner(read.manifest.runtime);
    let existingRunner: string | undefined;
    try {
      existingRunner = new TextDecoder().decode(
        await deps.fs.readFile(joinPath(deps.dir, runner.path)),
      );
    } catch {
      existingRunner = undefined;
    }
    const runnerRefusal = devtoolRunnerRefusal(existingRunner, runner.path);
    if (runnerRefusal !== undefined) {
      deps.error(runnerRefusal);
      return EXIT_ERROR;
    }
    if (existingRunner === undefined) devtoolRunnerFile = runner;
    if (devtoolPortFlag.port !== undefined) {
      const devtoolTaken = read.manifest.members.find(
        (member) =>
          member.port === devtoolPortFlag.port ||
          (devtoolPortFlag.port !== undefined &&
            [member.devtoolPort, member.inspectPort, member.vitePort].includes(
              devtoolPortFlag.port,
            )),
      );
      if (devtoolTaken !== undefined) {
        const devtoolHeld =
          devtoolTaken.devtoolPort === devtoolPortFlag.port &&
          devtoolTaken.port !== devtoolPortFlag.port;
        deps.error(
          `Port ${devtoolPortFlag.port} is already ` +
            `${devtoolHeld ? 'the devtool port of' : 'bound by'} the member ` +
            `"${escapeName(devtoolTaken.name)}" in this workspace.`,
        );
        deps.error(
          'Two listeners on one port cannot both bind, and the launcher would connect to ' +
            'whichever process won.',
        );
        return EXIT_ERROR;
      }
      if (devtoolPortFlag.port === port) {
        deps.error(`--devtool-port ${port} is the port this member itself binds.`);
        return EXIT_ERROR;
      }
      if (deps.portAvailable !== undefined && !(await deps.portAvailable(devtoolPortFlag.port))) {
        deps.error(`Port ${devtoolPortFlag.port} is already in use outside this workspace.`);
        deps.error('Choose another --devtool-port.');
        return EXIT_ERROR;
      }
      devtoolPort = devtoolPortFlag.port;
    } else {
      let candidate = allocateDevtoolPort({
        ...read.manifest,
        members: [...read.manifest.members, { name, port }],
      });
      if (deps.portAvailable !== undefined) {
        while (candidate !== undefined && !(await deps.portAvailable(candidate))) {
          candidate = allocateDevtoolPort({
            ...read.manifest,
            members: [
              ...read.manifest.members,
              { name, port },
              { name: '__occupied__', port: candidate, devtoolPort: candidate },
            ],
          });
        }
      }
      if (candidate === undefined) {
        deps.error(
          `This workspace has no port left to allocate: every number from its base up to ` +
            `${MAX_PORT} is taken.`,
        );
        return EXIT_ERROR;
      }
      devtoolPort = candidate;
    }
  }
  if (deps.portAvailable !== undefined && !(await deps.portAvailable(port))) {
    deps.error(`Port ${port} is already in use outside this workspace.`);
    deps.error('Choose another --port, or omit it and let the CLI find the next bindable port.');
    return EXIT_ERROR;
  }

  const choice = resolveTemplateChoice(args);
  if (!choice.ok) {
    deps.error(choice.message);
    return EXIT_USAGE;
  }
  const portHost = resolveHost(choice.host ?? MINIMAL_HOST, read.manifest.runtime);
  const envVariables = portHost.manifest?.envVariables ?? [];
  const generatedSecrets = envVariables
    .filter((variable) => variable.generated === 'secret')
    .map((variable) => variable.name);
  // Template-declared keys whose development value is empty: written to the
  // operator file beside the secrets, so the member deploys without a hand edit.
  const declaredEmpty = envVariables.filter(
    (variable) => variable.generated !== 'secret' && variable.develop === '',
  );
  // A custom dotenv name the generated `.env`/`.env.*` rules miss is recorded,
  // so the managed root .dockerignore lists it on every regeneration.
  const envFlag = readDotenvFlag(args.flags['dotenv']);
  const envFilePath =
    envFlag.ok &&
    envFlag.path !== undefined &&
    !isCoveredDotenvName(envFlag.path.split('/').at(-1) ?? '')
      ? envFlag.path
      : undefined;

  let next: WorkspaceManifest = {
    ...read.manifest,
    ...(devtoolPort === undefined
      ? {}
      : {
          devtoolBasePort:
            read.manifest.devtoolBasePort ??
            devtoolPortFlag.port ??
            devtoolRangeStart(read.manifest),
        }),
    members: [
      ...read.manifest.members,
      {
        name,
        port,
        ...(generatedSecrets.length === 0 ? {} : { generatedSecrets }),
        ...(envFilePath === undefined ? {} : { envFilePaths: [envFilePath] }),
        ...(devtoolPort === undefined ? {} : { devtoolPort }),
        ...(dependsOn.length === 0 ? {} : { dependsOn }),
        // Read from the FLAG rather than the resolved template, because the
        // manifest is built before `planMember` resolves one — and every named
        // template reaches HealthPlugin, so its mere presence is the answer. An
        // unknown name is refused by `planMember` before anything is written, so
        // a wrong value cannot reach disk (X2-7).
        healthProbes: typeof args.flags['template'] === 'string',
        // Same question about a different capability (X10-6): every named
        // template also reaches MetricsPlugin, and the k8s renderer needs this
        // to decide whether Prometheus annotations would point at a real
        // `/metrics` or at a 404.
        metricsEndpoint: typeof args.flags['template'] === 'string',
        ...(rpc.style === 'grpc' ? { rpc: rpc.style } : {}),
      },
    ],
  };
  // Refused before anything is written: the reader would refuse the manifest
  // this would write, and the member would share a signing key with another.
  const collision = findSecretCollision(next.members);
  if (collision !== undefined) {
    deps.error(`${escapeName(name)} cannot be added. ${manifestProblemDetail(collision)}`);
    return EXIT_ERROR;
  }

  if (
    generatedSecrets.length > 0 &&
    envFilePath !== undefined &&
    !(await imagesLeaveOutSecretFile(deps, deps.dir, name, envFilePath))
  )
    return EXIT_ERROR;

  for (const field of (portHost.manifest?.npmBuild?.devEntry !== undefined
    ? ['inspectPort', 'vitePort']
    : ['inspectPort']) as readonly ('inspectPort' | 'vitePort')[]) {
    let candidate = allocateDevPort(next);
    while (
      candidate !== undefined &&
      deps.portAvailable !== undefined &&
      !(await deps.portAvailable(candidate))
    )
      candidate = allocateDevPort({
        ...next,
        members: [
          ...next.members,
          { name: '__occupied__', port: candidate, inspectPort: candidate },
        ],
      });
    if (candidate === undefined) {
      deps.error(
        'No development ports remain in this workspace; set devBasePort in setu.workspace.json.',
      );
      return EXIT_ERROR;
    }
    const assigned = candidate;
    next = {
      ...next,
      members: next.members.map((member) =>
        member.name === name ? { ...member, [field]: assigned } : member,
      ),
    };
  }

  // Read unconditionally, because whether it is NEEDED depends on the template,
  // which `planMember` resolves. An unreadable root is not an error by itself —
  // only a frontend member has to edit it — so the failure is carried as an empty
  // string and turned into a refusal there, naming the member that needed it.
  let rootManifest = '';
  try {
    rootManifest = new TextDecoder().decode(
      await deps.fs.readFile(joinPath(deps.dir, ROOT_MANIFEST)),
    );
  } catch {
    // Left empty: `planRootNodeModulesDir` refuses an unparseable root.
  }

  let rootGitignore = '';
  try {
    rootGitignore = new TextDecoder().decode(
      await deps.fs.readFile(joinPath(deps.dir, '.gitignore')),
    );
  } catch {
    // An absent ignore file is created along with the frontend member.
  }

  // Total: the manifest reader refuses a broker it does not know, so this
  // resolves without a "cannot happen" branch.
  const profile = workspaceProfile(next.runtime);
  const plan = planMember(
    name,
    next,
    args,
    choice,
    brokerSpec(next.broker, next.redisClient),
    profile,
    rootManifest,
    rootGitignore,
    deps.secret,
    ...(devtoolPort === undefined ? ([] as const) : ([devtoolPort] as const)),
  );
  if (!plan.ok) {
    deps.error(plan.message);
    return plan.workspace === true ? EXIT_ERROR : EXIT_USAGE;
  }
  // The alias notice, logged once, before the file list — informational, never
  // an error: the alias is byte-identical and stays.
  if (plan.notice !== undefined) deps.log(plan.notice);

  const duplicate = firstDuplicatePath(plan.files);
  if (duplicate !== undefined) {
    deps.error(
      `Refusing to plan ${escapeName(duplicate)} twice; it would be written and then overwritten.`,
    );
    return EXIT_ERROR;
  }

  // Every OTHER member's transport module too (M138 §3.7): it is CLI-owned and
  // derived from the manifest, so a member made before the module existed gains
  // it and none drifts. This never refuses — a config that does not read the
  // module yet is migrated by `setu workspace broker|rpc`, which names the lines.
  const modules = await Promise.all(
    next.members
      .filter((member) => member.name !== name)
      .map((member) => memberTransportModule(deps.fs, deps.dir, next, member)),
  );
  const section = renderTransportSection(
    brokerSpec(next.broker, next.redisClient),
    profile,
    next.brokerUrl,
    workspaceSecretVariables(next.members),
  );
  const readme = await readExistingText(deps.fs, joinPath(deps.dir, 'README.md'));
  const result = replaceTransportSection(readme, section);
  if ('contents' in result) {
    modules.push({ path: 'README.md', contents: result.contents, managed: true });
  } else {
    deps.log(result.notice);
  }
  const files = [
    ...plan.files,
    ...modules,
    ...(devtoolRunnerFile === undefined ? [] : [devtoolRunnerFile]),
  ].map((file) => ({ ...file, path: joinPath(deps.dir, file.path) }));

  if (profile.manifestKind === 'npm') {
    try {
      const peers = Object.entries(portHost.manifest?.npmDependencies ?? {})
        .filter(([name]) => Object.hasOwn(TELEMETRY_PEERS, name))
        .map(([name, range]) => ({ name, range }));
      const root = await planWorkspacePeers(deps.fs, deps.dir, peers, deps.log);
      if (root !== undefined)
        files.push({ path: root.path, contents: root.contents, managed: true });
    } catch (cause) {
      deps.error(
        `Cannot record template peers in ${escapeName(joinPath(deps.dir, 'package.json'))}: ${failureText(cause)}`,
      );
      return EXIT_ERROR;
    }
  }

  if (generatedSecrets.length > 0 || declaredEmpty.length > 0) {
    try {
      const operator = await operatorSecretFiles(
        deps.fs,
        deps.dir,
        name,
        generatedSecrets,
        deps.secret,
        envVariables,
      );
      if (operator.files.length > 0) {
        files.push(...operator.files);
        deps.log(
          `Operator secrets for ${name}: ${operator.appended.join(', ')} (k8s/secrets/${name}/.env).`,
        );
      }
    } catch (cause) {
      deps.error(`Cannot prepare operator secrets: ${failureText(cause)}`);
      return EXIT_ERROR;
    }
  }

  if (args.flags['dry-run'] === true) {
    if (plan.logger !== undefined) deps.log(`Logger: ${plan.logger}`);
    // Classified from the FORMATTED bytes, because formatting is what the real
    // run writes: the unformatted render can differ from every file on disk
    // while the written one is byte-identical, and the plan must not promise a
    // write the real run does not perform.
    return reportDryRunPlan(
      deps,
      await withRefreshedBriefs(
        deps.fs,
        deps.dir,
        await formatForWriter(files, profile.runtime, deps.dir, deps.error, undefined, deps),
        joinPath(deps.dir, MEMBERS_DIR, name),
      ),
      deps.dir,
    );
  }

  const existing = await findExisting(deps.fs, files);
  if (existing.length > 0) {
    deps.error('Refusing to overwrite existing files:');
    for (const path of existing) deps.error(`  ${escapeName(path)}`);
    const retryHint = interruptedRunRetryHint(existing, joinPath(deps.dir, MEMBERS_DIR, name));
    if (retryHint !== undefined) deps.error(retryHint);
    return EXIT_ERROR;
  }

  try {
    const outcomes = await writeFiles(
      deps.fs,
      await withRefreshedBriefs(
        deps.fs,
        deps.dir,
        await formatForWriter(files, profile.runtime, deps.dir, deps.error, undefined, deps),
        joinPath(deps.dir, MEMBERS_DIR, name),
      ),
      deps.interrupt === undefined
        ? { root: deps.dir }
        : { root: deps.dir, signal: deps.interrupt },
    );
    for (const outcome of outcomes) deps.log(`${outcome.outcome} ${escapeName(outcome.path)}`);
    logContainerOutcomes(deps.log, outcomes, deps.dir);
  } catch (cause) {
    const interrupted = interruptionMessage(cause);
    if (interrupted !== undefined) {
      deps.error(interrupted);
      return EXIT_INTERRUPTED;
    }
    deps.error(`Failed to write: ${failureText(cause)}`);
    return EXIT_ERROR;
  }

  deps.log('');
  deps.log(`Added ${name} on port ${port}. Next:`);
  // From the profile, and from `runScript` rather than `manifestKind`: a Node
  // member has no `deno task`, and a Bun one — which shares npm's manifest shape
  // and none of its commands — would otherwise be told to run `npm start` right
  // after being told to run `bun install`.
  const cwd = deps.cwd ?? deps.dir;
  const workspacePath = posix.relative(cwd, deps.dir);
  const memberPath = scaffoldCdPath(cwd, joinPath(deps.dir, MEMBERS_DIR, name));
  if (workspacePath !== '') {
    deps.log(`  Run \`${profile.install}\` in ${escapeName(workspacePath)} first.`);
  }
  const install = workspacePath === '' ? `${profile.install} && ` : '';
  deps.log(`  ${install}cd ${memberPath} && ${profile.runScript('start:dev')}`);
  // The member's `dev` entry exits without the launcher's session pair, so the
  // devtool instruction runs the workspace root's runner, as `devtool enable` prints.
  if (devtoolRequested) {
    deps.log(
      `  With the devtool, from the workspace root: SETU_DEVTOOL_MEMBER=${name} ` +
        `${profile.runScript('dev')} (the launcher supplies the session credentials)`,
    );
  }
  await reportAgentsHint(deps, deps.dir, profile.runtime, deps.at);
  return EXIT_OK;
}

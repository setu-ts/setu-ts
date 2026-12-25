/**
 * The `setu new` command — project and workspace scaffolding.
 *
 * The rendering lives in `templates/project-files.ts` and
 * `workspace/root-files.ts`; this module owns flag parsing, the refusals, and
 * the check-everything-then-write-everything pipeline.
 *
 * @module
 */

import type { CommandRunner } from '../utils/run-command.ts';
import { nodeDevtoolEnvFileFlag, planNodeDevtool } from '../devtool/npm-manifest.ts';
import { formatForTarget } from '../utils/prettier-format.ts';
import type { IFileSystem } from '@setu-ts/common';
import type { ParsedArgs } from '../args.ts';
import { stringFlag } from '../args.ts';
import type { Prompter } from '../prompt.ts';
import { scaffoldCdPath } from './app.ts';
import { resolveNewChoices } from './new-interactive.ts';
import type { ScaffoldLogger } from '../templates/logger.ts';
import {
  readArmFlag,
  redisClientRefusal,
  brokerComposeFiles,
  brokerEnvVariables,
  standaloneOverlayRefusal,
  withBrokerArgs,
  withQueueArgs,
} from '../templates/broker.ts';
import type { ResolvedHost } from '../templates/project-files.ts';
import type { RedisClient } from '../workspace/transport.ts';
import {
  DEFAULT_DEVTOOL_PORT,
  devtoolRuntimeRefusal,
  devtoolStarterRefusal,
  standaloneDevtoolPort,
  withDevtool,
} from '../devtool/planner.ts';
import {
  APP_VERB,
  EXIT_ERROR,
  EXIT_INTERRUPTED,
  EXIT_OK,
  EXIT_USAGE,
  isTargetRuntime,
  PROGRAM_NAME,
  TARGET_RUNTIMES,
  type TargetRuntime,
  TEMPLATES,
} from '../constants.ts';
import { getTemplate, listTemplates } from '../templates/registry.ts';
import { resolveTemplateChoice } from '../templates/choice.ts';
import { resolveLoggerChoice, withLogger } from '../templates/logger.ts';
import { MINIMAL_HOST } from '../templates/minimal.ts';
import {
  cliInvocation,
  projectFiles,
  resolveHost,
  withEnvFile,
  workersQueueProjectNameLimit,
} from '../templates/project-files.ts';
import { readDotenvFlag } from '../templates/env-file.ts';
import { DEFAULT_BASE_PORT, readPortFlag, workspaceProjectSlug } from '../workspace/manifest.ts';
import {
  BROKERS,
  brokerSpec,
  DEFAULT_BROKER,
  getBroker,
  listBrokers,
  listQueues,
  type BrokerSpec,
} from '../workspace/transport.ts';
import { getRpc, RPC_STYLES } from '../workspace/rpc.ts';
import {
  isWorkspaceRuntime,
  WORKSPACE_RUNTIMES,
  workspaceProfile,
} from '../workspace/runtime-profile.ts';
import { workspaceRootFiles } from '../workspace/root-files.ts';
import type { PortProbe } from '../workspace/port-probe.ts';
import {
  deriveNames,
  escapeName,
  isPathSegmentSafe,
  isWorkerNameSafe,
  PROJECT_NAME_RULE,
  asciiNameHint,
  WORKER_NAME_RULE,
} from '../utils/names.ts';
import {
  findExisting,
  reportDryRunPlan,
  firstDuplicatePath,
  type GeneratedFile,
  interruptedRunRetryHint,
  joinPath,
  resolveDir,
  writeFiles,
} from '../utils/file-writer.ts';
import { interruptionMessage } from '../utils/interruption.ts';
import { writeAgentBriefs } from './agents.ts';
import type { IProjectLockDependencies } from '../utils/project-lock.ts';
import { runExampleNew } from '../examples/new.ts';
import {
  newTargetRefusal,
  type NewTargetOptions,
  type PlannedFile,
  withNewTarget,
} from '../utils/new-target.ts';
import type { AncestorManifestWarning } from '../utils/symlinked-member.ts';

/**
 * Everything `runNewCommand` reaches the outside world through.
 */
export interface NewDependencies extends IProjectLockDependencies {
  /** Runs external tools; formatting a Deno project's files runs `deno fmt`. */
  readonly runCommand?: CommandRunner;
  /** Reports skipped ancestor manifests through the current command. */
  readonly warnAboutAncestorManifest: AncestorManifestWarning;
  /** Creates a fresh secret for ignored local configuration. */
  readonly secret: () => string;
  /** The filesystem to write the project through. */
  readonly fs: IFileSystem;
  /** The directory new projects are created under (absolute). */
  readonly cwd: string;
  /** Writes a line of normal output. */
  readonly log: (message: string) => void;
  /** Writes a line of error output. */
  readonly error: (message: string) => void;
  /** Checks whether a workspace base port is currently bindable. */
  readonly portAvailable?: PortProbe;
  /**
   * Asks the questions `setu new` already accepts as flags.
   *
   * OPTIONAL, and that optionality is the primary non-interactive guarantee:
   * when it is absent — every gate in this repository reaches the CLI through
   * an in-process `runCli` that passes none — no prompt is ever attempted and
   * each absent flag takes its documented default. The terminal implementation
   * is supplied by `src/main.ts` when stdin is a terminal and CI allows prompting.
   */
  readonly ask?: Prompter & {
    /** Reads the project name when the positional argument is absent. @since 0.14.0 */
    readonly readName?: () => Promise<string | null>;
  };
  /** Cooperative interruption signal checked at prompts and writes. */
  readonly interrupt?: AbortSignal;
  /** Downloads example files; defaults to globalThis.fetch. */
  readonly fetch?: typeof globalThis.fetch;
}

/** Reads the workspace options the renderer consumes. */
function readWorkspaceOptions(
  name: string,
  runtime: TargetRuntime,
  args: ParsedArgs,
):
  | { readonly ok: true; readonly port: number; readonly spec: BrokerSpec; readonly url?: string }
  | { readonly ok: false; readonly message: string } {
  // Deno, Node and Bun all host a workspace; Cloudflare Workers does not, and
  // that is a topology difference rather than a missing profile — each Worker is
  // its own deploy unit with its own `wrangler.toml`, so several in one repository
  // are several deployments, not members sharing a root manifest and a lockfile.
  if (!isWorkspaceRuntime(runtime)) {
    return {
      ok: false,
      message:
        `--runtime ${runtime} cannot host a workspace: each Worker is its own deploy ` +
        `unit with its own wrangler.toml, so several of them are several deployments rather ` +
        `than members of one. Workspaces target ${WORKSPACE_RUNTIMES.join(', ')}; scaffold a ` +
        `standalone project instead with \`${cliInvocation(runtime)} new ${name} --runtime ${runtime}\`.`,
    };
  }

  const templateFlag = stringFlag(args.flags, 'template');
  if (templateFlag !== undefined) {
    // Echoed escaped, and into the suggested command only when it names a real
    // template: a CI job building argv from untrusted data must not be able to
    // put a payload into a command the developer is told to copy.
    const suggested = getTemplate(templateFlag) === undefined ? '<name>' : templateFlag;
    return {
      ok: false,
      message:
        `A workspace root registers no plugins, so --template ${escapeName(templateFlag)} ` +
        `has nothing to configure. Create the workspace, then add a service with ` +
        `\`${cliInvocation(runtime)} generate ${APP_VERB} <name> --template ${suggested}\`.`,
    };
  }

  // The style is the template's own axis, so it is refused beside --template:
  // a root registers nothing for either to apply to. The fix names the command
  // that honours the flag, with the style it would have carried.
  const styleFlag = stringFlag(args.flags, 'style');
  if (styleFlag !== undefined) {
    // The same rule as --template above: escaped when quoted, and suggested
    // only when it is one of the two styles the axis has.
    const suggested =
      styleFlag === 'functional' || styleFlag === 'class-based'
        ? styleFlag
        : '<functional|class-based>';
    return {
      ok: false,
      message:
        `A workspace root registers no plugins, so --style ${escapeName(styleFlag)} has ` +
        `nothing to configure. Create the workspace, then add a service with ` +
        `\`${cliInvocation(runtime)} generate ${APP_VERB} <name> --template rest --style ${suggested}\`.`,
    };
  }

  // The independent DI flag is no longer a valid composition choice. Refuse it
  // here too because a workspace root never reaches template resolution.
  if (args.flags['di'] !== undefined) {
    return {
      ok: false,
      message:
        '`--di` is no longer supported. Use `--style class-based` (with `--template rest` or ' +
        '`--template microservice`) for decorators and DI together.',
    };
  }

  if (args.flags['dotenv'] !== undefined) {
    return {
      ok: false,
      message: '--dotenv applies to a generated application, not a workspace root.',
    };
  }

  if (args.flags['logger'] !== undefined) {
    return {
      ok: false,
      message:
        '--logger applies to an application, not a workspace root. Use setu generate app <name> --template rest --logger <name>.',
    };
  }

  if (args.flags['depends-on'] !== undefined) {
    return { ok: false, message: dependsOnRefusal() };
  }

  // The devtool belongs to a PROJECT: a root registers no plugins, starts no
  // server, and offers no connector. Pointed at the command that can.
  if (args.flags['devtool'] !== undefined || args.flags['devtool-port'] !== undefined) {
    return {
      ok: false,
      message:
        `A workspace root registers no plugins, so there is nothing for the devtool to` +
        ` enable. Create the workspace, add a member, then run` +
        ` \`${cliInvocation(runtime)} devtool enable <member>\`.`,
    };
  }

  // The queue follows the broker in a workspace (X2-3): a separate choice would
  // let a workspace pointed at RabbitMQ keep its jobs in one process's memory.
  if (args.flags['queue'] !== undefined) {
    return {
      ok: false,
      message:
        `--queue selects one standalone project's own job backend; a workspace's queue ` +
        `follows its broker. Create the workspace with --broker <name> — the queue uses the ` +
        `same backend wherever the queue supports it (${listQueues().join(', ')}).`,
    };
  }
  // M138 split the one transport into a workspace broker and a per-member RPC style.
  if (args.flags['transport'] !== undefined || args.flags['transport-url'] !== undefined) {
    const flag = args.flags['transport'] !== undefined ? 'transport' : 'transport-url';
    return {
      ok: false,
      message:
        `--${flag} no longer exists. Choose the workspace's broker with --broker <name>` +
        `${flag === 'transport-url' ? ' and its endpoint with --broker-url <url>' : ''}, ` +
        `and gRPC per member with \`${PROGRAM_NAME} generate ${APP_VERB} <name> --rpc grpc\`.`,
    };
  }
  if (args.flags['rpc'] !== undefined) {
    return {
      ok: false,
      message:
        `--rpc is chosen per member, not for a workspace root: add each service with ` +
        `\`${PROGRAM_NAME} generate ${APP_VERB} <name> --rpc <${RPC_STYLES.join('|')}>\`.`,
    };
  }

  const basePort = readPortFlag(args.flags);
  if (!basePort.ok) return { ok: false, message: basePort.message };

  const transport = readWorkspaceBroker(args);
  if (!transport.ok) return { ok: false, message: transport.message };

  return { ...transport, port: basePort.port ?? DEFAULT_BASE_PORT };
}

/**
 * Reads and validates a workspace's `--broker` and `--broker-url`.
 *
 * `http` and `grpc` were `--transport` values before M138. They say how a
 * service is called, which is now each member's own `--rpc`, so naming one here
 * is refused with that pointer rather than read as an unknown broker.
 *
 * @param args - The parsed arguments
 * @returns The broker spec and endpoint, or the refusal to print
 */
function readWorkspaceBroker(args: ParsedArgs):
  | { readonly ok: true; readonly spec: BrokerSpec; readonly url?: string }
  | {
      readonly ok: false;
      readonly message: string;
    } {
  const raw = args.flags['broker'];
  const named = raw === undefined ? DEFAULT_BROKER : raw;
  if (typeof named !== 'string') {
    return {
      ok: false,
      message: `--broker needs a value: ${BROKERS.join(' | ')}.`,
    };
  }

  const spec = getBroker(
    named,
    args.flags['redis-client'] === 'node-redis' ? 'node-redis' : 'ioredis',
  );
  if (spec === undefined) {
    return {
      ok: false,
      message:
        getRpc(named) === undefined
          ? `Unknown broker "${escapeName(named)}". Expected one of: ${BROKERS.join(', ')}.`
          : `"${named}" is how a service is called, not a broker. Choose it per member with ` +
            `\`${PROGRAM_NAME} generate ${APP_VERB} <name> --rpc ${named}\`; the workspace ` +
            `broker is one of: ${BROKERS.join(', ')}.`,
    };
  }

  const rawUrl = args.flags['broker-url'];
  if (rawUrl === undefined) return { ok: true, spec };
  if (typeof rawUrl !== 'string') {
    return { ok: false, message: `--broker-url needs a value.` };
  }
  // Refused rather than stored, for two different reasons — and they are told
  // apart, because "this broker has no endpoint" is wrong advice for a cloud arm
  // that plainly does.
  if (spec.connection?.urlOverridable !== true) {
    const applies = BROKERS.map((name) => brokerSpec(name))
      .filter((broker) => broker.connection?.urlOverridable === true)
      .map((broker) => broker.name)
      .join(', ');

    if (spec.connection !== undefined) {
      return {
        ok: false,
        message:
          `--broker ${spec.name} is not configured by URL: its connection value is ` +
          `read from ${spec.connection.variable} at run time, because it is a project id or a ` +
          `secret and a generated file is the wrong place for either. Leave it unset to use the ` +
          `local emulator. --broker-url applies to ${applies}.`,
      };
    }

    return {
      ok: false,
      message:
        `--broker ${spec.name} runs inside each member, so --broker-url has nothing to ` +
        `address. It applies to ${applies}.`,
    };
  }
  return { ok: true, spec, url: rawUrl };
}

/**
 * Names where `--depends-on` is actually read.
 *
 * Shared by the workspace-root and standalone refusals, so both name the one
 * command that honours the flag rather than only rejecting it.
 *
 * @returns The refusal message
 */
function dependsOnRefusal(): string {
  return (
    `--depends-on applies to \`${PROGRAM_NAME} generate ${APP_VERB} <name>\`: it names an ` +
    `existing workspace member this service waits for, and only a workspace has members.`
  );
}

/**
 * Applies the standalone broker overlay to a resolved host.
 *
 * Composes the SAME wiring rewrites the workspace transport uses with the two
 * things only the standalone path needs — the connection variable in the
 * generated dotenv pair, and the Compose file starting what was selected. With
 * neither flag selected this is the identity, so a default scaffold's output is
 * byte-identical to before the flags existed.
 *
 * @param host - The resolved host, after its env-file adjustment
 * @param selection - The selected transports, each undefined when its flag is absent
 * @param profile - How the target runtime reads the environment
 * @param name - The project directory name, which the Compose file's `name:` slugs
 * @returns The overlaid host
 */
function applyBrokerOverlay(
  host: ResolvedHost,
  selection: { readonly broker?: BrokerSpec; readonly queue?: BrokerSpec },
  profile: ReturnType<typeof workspaceProfile>,
  name: string,
): ResolvedHost {
  let next = host;
  const specs: BrokerSpec[] = [];
  if (selection.broker !== undefined) {
    next = withBrokerArgs(next, selection.broker, profile);
    specs.push(selection.broker);
  }
  if (selection.queue !== undefined) {
    next = withQueueArgs(next, selection.queue, profile);
    if (!specs.includes(selection.queue)) specs.push(selection.queue);
  }
  if (specs.length === 0) return next;

  // One arm can serve both flags; its variable must appear once in the dotenv
  // pair, deduplicated by name across the selection.
  const seen = new Set<string>();
  const variables = specs.flatMap(brokerEnvVariables).filter((variable) => {
    if (seen.has(variable.name)) return false;
    seen.add(variable.name);
    return true;
  });

  const manifest = next.manifest;
  if (manifest !== undefined && variables.length > 0) {
    next = {
      ...next,
      manifest: {
        ...manifest,
        envVariables: [...(manifest.envVariables ?? []), ...variables],
      },
    };
  }
  return {
    ...next,
    files: [...next.files, ...brokerComposeFiles(specs, workspaceProjectSlug(name))],
  };
}

/**
 * Reads and validates the options a standalone project is planned from.
 *
 * Refuses the flags a standalone project cannot honor (`--port`,
 * `--depends-on`, `--transport`, `--transport-url`, `--broker-url`, `--rpc`),
 * reads the broker and queue arms, the template — an absent `--template`
 * resolves to the minimal host — the dotenv path, the logger and the devtool
 * request, and resolves the host the renderer consumes, runtime swap included.
 * It plans no files: {@linkcode planProject} renders these validated options.
 *
 * @param name - The normalized project name
 * @param runtime - The selected runtime target
 * @param args - The parsed arguments
 * @returns The resolved host, backend specs, logger, alias notice and devtool
 *   settings, or the refusal to print
 */
function readProjectOptions(
  name: string,
  runtime: TargetRuntime,
  args: ParsedArgs,
):
  | {
      readonly ok: true;
      readonly host: ResolvedHost;
      readonly broker: BrokerSpec | undefined;
      readonly queue: BrokerSpec | undefined;
      readonly logger: ScaffoldLogger | undefined;
      readonly notice: string | undefined;
      readonly devtoolRequested: boolean;
      readonly devtoolPort: number | undefined;
    }
  | { readonly ok: false; readonly message: string } {
  // `--port` sets a workspace's base port and means nothing to a standalone
  // project, whose entry binds 3000. Accepting it silently would report success
  // for a project that ignores the number the user chose.
  if (args.flags['port'] !== undefined) {
    return {
      ok: false,
      message:
        `--port applies to \`${PROGRAM_NAME} new <name> --workspace\`, which allocates ` +
        `member ports from it. A standalone project binds the port its \`main.ts\` names.`,
    };
  }

  // Same class again: a startup dependency names a sibling, and a standalone
  // project has no siblings. Nothing reads the flag here, so accepting it would
  // report success for a project with no ordering of any kind.
  if (args.flags['depends-on'] !== undefined) {
    return { ok: false, message: dependsOnRefusal() };
  }

  // `--transport` is the pre-M138 workspace flag, and `--broker-url`/`--rpc` are
  // workspace-only: a standalone project has no members to share a broker
  // endpoint with, and `--rpc` records a member's style in the workspace manifest.
  // Accepting any of them would report success for a project that registers
  // nothing of the kind.
  for (const flag of ['transport', 'transport-url', 'broker-url', 'rpc']) {
    if (args.flags[flag] !== undefined) {
      return {
        ok: false,
        message:
          flag === 'rpc'
            ? `--rpc applies to \`${PROGRAM_NAME} generate ${APP_VERB} <name>\` inside a ` +
              `workspace. For a standalone project, \`${PROGRAM_NAME} add grpc\` installs the ` +
              `gRPC plugin.`
            : flag === 'broker-url'
              ? `--broker-url applies to \`${PROGRAM_NAME} new <name> --workspace\`, where ` +
                `members share one endpoint. A standalone project reads its broker's variable ` +
                `from the environment; set it in .env.`
              : `--${flag} no longer exists. To configure THIS project's own backends, use ` +
                `--broker <name> and --queue <name>; a workspace takes --broker at creation.`,
      };
    }
  }

  const client: RedisClient =
    args.flags['redis-client'] === 'node-redis' ? 'node-redis' : 'ioredis';
  const broker = readArmFlag(args, 'broker', 'messaging', client, { command: 'new' });
  if (!broker.ok) return { ok: false, message: broker.message };
  const queue = readArmFlag(args, 'queue', 'queue', client, { command: 'new' });
  if (!queue.ok) return { ok: false, message: queue.message };

  const choice = resolveTemplateChoice(args);
  if (!choice.ok) return { ok: false, message: choice.message };

  const envFile = readDotenvFlag(args.flags['dotenv']);
  if (!envFile.ok) return { ok: false, message: envFile.message };

  // The no-template path is a HOST like any other — that is what gives a bare
  // project the seams needing no plugin, so `setu generate route` lands wired.
  // The runtime swap runs INSIDE resolveHost, before any overlay: on Workers it
  // has already removed the messaging and queue wirings, which is exactly why a
  // broker flag is refused there rather than silently rewriting nothing.
  //
  // The HOST, not the template: `--style class-based` resolves to the
  // template's precomputed variant, and the alias resolves to itself.
  const resolved = resolveHost(choice.host ?? MINIMAL_HOST, runtime);
  if (runtime === 'cloudflare-workers' && choice.template?.name === 'microservice') {
    const limit = workersQueueProjectNameLimit(resolved);
    if (name.length > limit) {
      return {
        ok: false,
        message: `Workers microservice project names can have at most ${limit} characters to fit the generated queue suffixes.`,
      };
    }
  }
  const loggerChoice = resolveLoggerChoice(args, runtime, resolved);
  if (!loggerChoice.ok) return loggerChoice;
  const host =
    loggerChoice.logger === undefined ? resolved : withLogger(resolved, loggerChoice.logger);
  const configured = envFile.path === undefined ? host : withEnvFile(host, envFile.path);
  if (configured === undefined) {
    return {
      ok: false,
      message:
        runtime === 'cloudflare-workers'
          ? '--dotenv is unavailable on Cloudflare Workers; use Worker bindings for configuration.'
          : '--dotenv requires a template that registers ConfigPlugin (rest, microservice, class-based, or full-stack).',
    };
  }

  // Refused wherever the flag would be a silent no-op — Workers, a
  // starter-composed template, or a template registering no matching wiring.
  // `memory` passes these checks everywhere the flag itself is accepted and
  // rewrites nothing below.
  for (const [flag, selected] of [
    ['broker', broker.spec],
    ['queue', queue.spec],
  ] as const) {
    if (selected === undefined) continue;
    const refusal = standaloneOverlayRefusal(flag, runtime, configured);
    if (refusal !== undefined) return { ok: false, message: refusal };
  }

  const devtoolRequested = args.flags['devtool'] !== undefined;
  const devtoolPortFlag = readPortFlag(args.flags, 'devtool-port');
  if (!devtoolPortFlag.ok) return { ok: false, message: devtoolPortFlag.message };
  if (args.flags['devtool-port'] !== undefined && !devtoolRequested) {
    return { ok: false, message: '--devtool-port requires --devtool.' };
  }
  if (devtoolRequested) {
    // Refuse unsupported listener runtimes before any files are planned.
    const runtimeRefusal = devtoolRuntimeRefusal(runtime, 'scaffold');
    if (runtimeRefusal !== undefined) return { ok: false, message: runtimeRefusal };
    // A starter factory owns its construction, and kernel diagnostics reach
    // the constructor only — refused where it can be named, not at run.
    const starterRefusal = devtoolStarterRefusal(configured);
    if (starterRefusal !== undefined) return { ok: false, message: starterRefusal };
  }

  return {
    ok: true,
    host: configured,
    broker: broker.spec,
    queue: queue.spec,
    logger: loggerChoice.logger,
    notice: choice.notice,
    devtoolRequested,
    devtoolPort: devtoolPortFlag.port,
  };
}

/** Renders the validated standalone options and allocates the connector port when requested. */
async function planProject(
  name: string,
  runtime: TargetRuntime,
  args: ParsedArgs,
  secret: () => string,
  probe?: PortProbe,
): Promise<
  | {
      readonly ok: true;
      readonly files: readonly GeneratedFile[];
      readonly notice?: string;
      readonly logger?: string;
    }
  | {
      readonly ok: false;
      readonly message: string;
    }
> {
  const options = readProjectOptions(name, runtime, args);
  if (!options.ok) return options;
  const { host, broker, queue, logger, notice, devtoolRequested } = options;
  const overlaid = applyBrokerOverlay(
    host,
    {
      ...(broker === undefined ? {} : { broker: broker }),
      ...(queue === undefined ? {} : { queue: queue }),
    },
    workspaceProfile(runtime),
    name,
  );

  if (!devtoolRequested) {
    return {
      ok: true,
      files: projectFiles(name, runtime, overlaid, undefined, { secret }),
      ...(logger === undefined ? {} : { logger: logger }),
      ...(notice === undefined ? {} : { notice }),
    };
  }
  // Absent, the port is the documented standalone default, overridable with
  // --devtool-port and range-checked by the shared port-flag reader.
  const devtoolPort = options.devtoolPort ?? (await standaloneDevtoolPort(probe));
  if (devtoolPort === undefined) {
    return {
      ok: false,
      message: 'No bindable standalone devtool port remains between 4919 and 5019.',
    };
  }
  const devHost = withDevtool(overlaid, devtoolPort, runtime);
  const files = [...projectFiles(name, runtime, devHost, undefined, { secret })];
  if (runtime === 'node') {
    const index = files.findIndex((file) => file.path === 'package.json');
    const manifest = files[index]!;
    const plan = planNodeDevtool(
      manifest.contents,
      manifest.path,
      nodeDevtoolEnvFileFlag([devHost.manifest?.envFilePath ?? '.env']),
    );
    if (!plan.ok) return plan;
    if (plan.contents !== undefined) files[index] = { ...manifest, contents: plan.contents };
  }
  return {
    ok: true,
    files,
    ...(logger === undefined ? {} : { logger: logger }),
    ...(notice === undefined ? {} : { notice }),
  };
}

/**
 * Plans the files one run writes — a workspace root or a standalone project —
 * from the arguments it was given. The one planning path the write-time check
 * and the early target check both go through, so each compares the target
 * against the bytes a run with those arguments would write.
 *
 * @param name - The project or workspace directory name
 * @param runtime - The selected runtime target
 * @param args - The parsed arguments the run takes
 * @param workspace - Whether the run creates a workspace root
 * @param deps - The secret source and port probe the plan reads
 * @returns The planned files with the alias notice and logger line, or the
 *   refusal to print
 */
async function planRunFiles(
  name: string,
  runtime: TargetRuntime,
  args: ParsedArgs,
  workspace: boolean,
  deps: NewDependencies,
): Promise<
  | {
      readonly ok: true;
      readonly files: readonly GeneratedFile[];
      readonly notice?: string;
      readonly logger?: string;
    }
  | {
      readonly ok: false;
      readonly message: string;
    }
> {
  if (workspace) {
    const options = readWorkspaceOptions(name, runtime, args);
    if (!options.ok) return options;
    return {
      ok: true,
      files: workspaceRootFiles(
        name,
        options.port,
        options.spec,
        workspaceProfile(runtime),
        ...(options.url === undefined ? [] : [options.url]),
      ),
    };
  }
  return await planProject(name, runtime, args, deps.secret, deps.portAvailable);
}

/** Applies the same name rules to argv and to a terminal answer. */
function readProjectName(
  rawName: string,
  runtime: TargetRuntime,
): { readonly ok: true; readonly name: string } | { readonly ok: false; readonly message: string } {
  // Checked on the name as TYPED: `deriveNames` folds whitespace, so a bare CR,
  // LF or TAB would otherwise become `-` and scaffold silently, although the
  // rule says no control character (M119h audit F3; create-cloudflare refuses
  // such a name rather than converting it).
  if (/\p{Cc}/u.test(rawName)) {
    return {
      ok: false,
      message: `Invalid project name: "${escapeName(rawName)}". ${PROJECT_NAME_RULE}`,
    };
  }
  const names = deriveNames(rawName);
  // The project name becomes a filesystem path (`joinPath(dir, kebab)`) and never
  // an identifier, so it passes the PATH rules every name-taking verb shares — a
  // separator (`../sibling`), `.`/`..`, a control character or an over-long name
  // would write outside the intended directory or fail mid-write — and not the
  // identifier rules: `setu new 3d-shop` scaffolded before M99e and still does.
  if (!isPathSegmentSafe(names)) {
    // The name is quoted back as typed, so it goes through `escapeName`: a
    // control character in the refusal would forge a standalone line in the
    // rendered message.
    return {
      ok: false,
      message: `Invalid project name: "${escapeName(rawName)}". ${PROJECT_NAME_RULE}${asciiNameHint(
        rawName,
        (suggestion) =>
          isPathSegmentSafe(suggestion) &&
          (runtime !== 'cloudflare-workers' || isWorkerNameSafe(suggestion.kebab)),
      )}`,
    };
  }
  // `wrangler.toml` carries the kebab as the Worker's `name`, and wrangler
  // refuses a name outside `[a-z0-9-]` — a narrower rule than the portable path
  // one above, which admits `.`. Checked after it so a
  // Workers project gets the reason that actually applies.
  if (runtime === 'cloudflare-workers' && !isWorkerNameSafe(names.kebab)) {
    return {
      ok: false,
      message: `Invalid Workers project name: "${escapeName(rawName)}". ${WORKER_NAME_RULE}`,
    };
  }
  return { ok: true, name: names.kebab };
}

/** Reads the target and refuses incompatible Redis client flags. */
function readTarget(
  args: ParsedArgs,
):
  | { readonly ok: true; readonly runtime: TargetRuntime }
  | { readonly ok: false; readonly message: string } {
  const runtimeFlag = stringFlag(args.flags, 'runtime');
  if (runtimeFlag !== undefined && !isTargetRuntime(runtimeFlag)) {
    return {
      ok: false,
      message: `Unknown runtime "${escapeName(runtimeFlag)}". Expected one of: ${TARGET_RUNTIMES.join(', ')}.`,
    };
  }
  const runtime = runtimeFlag ?? 'node';
  const refusal = redisClientRefusal(
    args,
    runtime,
    ['broker', 'queue'].some((flag) => args.flags[flag] === 'redis'),
  );
  return refusal === undefined ? { ok: true, runtime } : { ok: false, message: refusal };
}

/**
 * Checks the options against choices the user can still make. Node is the
 * default and admits every template and backend; an explicit or answered
 * runtime, including Workers, goes through its own restrictions.
 */
function newOptionsRefusal(
  args: ParsedArgs,
  name: string,
  settled: ReadonlySet<string>,
): string | undefined {
  const workspace = args.flags['workspace'] === true;
  const templates =
    !workspace && args.flags['template'] === undefined && !settled.has('template')
      ? [
          undefined,
          ...listTemplates()
            .filter((template) => template.aliasOf === undefined)
            .map((template) => template.name),
        ]
      : [undefined];
  const pending = (flag: string): boolean => args.flags[flag] === undefined && !settled.has(flag);
  const transports: Readonly<Record<string, string>>[] = [{}];
  if (args.flags['redis-client'] !== undefined) {
    if (pending('broker')) transports.push({ broker: 'redis' });
    if (!workspace && pending('queue')) transports.push({ queue: 'redis' });
  }
  if (workspace && args.flags['broker-url'] !== undefined && pending('broker')) {
    for (const broker of listBrokers()) transports.push({ broker });
  }
  let message: string | undefined;
  for (const template of templates) {
    for (const transport of transports) {
      const candidate = {
        positionals: args.positionals,
        flags: { ...args.flags, ...transport, ...(template === undefined ? {} : { template }) },
      };
      const target = readTarget(candidate);
      const options = target.ok
        ? workspace
          ? readWorkspaceOptions(name, target.runtime, candidate)
          : readProjectOptions(name, target.runtime, candidate)
        : target;
      if (options.ok) return undefined;
      message ??= options.message;
    }
  }
  return message;
}

/** Inspects a target, printing the same refusal in a terminal run and in a script. */
async function targetAvailable(
  deps: NewDependencies,
  root: string,
  dry: boolean,
  planned?: NewTargetOptions['planned'],
): Promise<boolean> {
  try {
    const refusal = await newTargetRefusal(deps.fs, root, {
      ...(planned === undefined ? {} : { planned }),
      ...(deps.isProcessAlive === undefined ? {} : { isProcessAlive: deps.isProcessAlive }),
    });
    for (const message of refusal) deps.error(`${dry ? 'WOULD REFUSE: ' : ''}${message}`);
    return refusal.length === 0;
  } catch (cause) {
    deps.error(
      `Cannot inspect ${escapeName(root)}: ${escapeName(cause instanceof Error ? cause.message : String(cause))}`,
    );
    return false;
  }
}

/**
 * The files a `--yes` run with these flags would write, exactly as written:
 * the plan {@linkcode planRunFiles} renders, formatted the way the write
 * formats it. The early target check resolves this lazily and only for a
 * non-empty target, so a healthy one never plans.
 *
 * A plan the run would refuse resolves to no files — the target check then
 * withholds the interrupted-run hint instead of judging ownership against
 * bytes no write would produce.
 */
async function yesRunPlannedFiles(
  name: string,
  runtime: TargetRuntime,
  args: ParsedArgs,
  workspace: boolean,
  target: string,
  deps: NewDependencies,
): Promise<readonly PlannedFile[]> {
  const plan = await planRunFiles(name, runtime, args, workspace, deps);
  if (!plan.ok) return [];
  return formatForTarget(plan.files, runtime, undefined, () => {}, undefined, {
    ...deps,
    target,
  });
}

/**
 * The brief `--agents` writes after the scaffold, as the dry-run plan names it.
 *
 * A project gets its own brief, and a workspace root its root brief: the root
 * has no member when `setu new` creates it. The real write splices the brief
 * into whatever is at the path, so the plan entry is managed like the brief
 * writer's own and an existing file is an update, never a collision. Its bytes
 * are rendered from the scaffold, which a dry run never writes, so the plan
 * carries none.
 *
 * @param root - The absolute project directory
 * @param args - The parsed arguments the run takes
 * @returns The planned brief, or nothing without `--agents`
 */
function plannedBrief(root: string, args: ParsedArgs): readonly GeneratedFile[] {
  if (args.flags['agents'] !== true) return [];
  return [{ path: joinPath(root, 'AGENTS.md'), contents: '', managed: true }];
}

/**
 * Runs `setu new`.
 *
 * Creates the project (or the workspace root) under `<dir>/<name>`, checking
 * every planned path for an existing file BEFORE the first write, and writing
 * nothing at all under `--dry-run`.
 *
 * @param args - Arguments after the `new` verb, already parsed
 * @param deps - Filesystem and output sinks
 * @returns `0` on success, `1` on a runtime error, `2` on a usage error, or `130` on cancellation
 * @since 0.14.1
 */
export async function runNewCommand(args: ParsedArgs, deps: NewDependencies): Promise<number> {
  const usage =
    `Usage: ${PROGRAM_NAME} new <project-name> [--template <name>] ` +
    `[--runtime <target>] [--dotenv <path>] [--workspace] [--dir <path>]`;

  // `--help` is never an error.
  if (args.flags['help'] === true || args.flags['h'] === true) {
    deps.log(usage);
    deps.log('');
    deps.log('Templates:');
    deps.log('  (none)              Minimal — the runtime plugin alone');
    for (const template of listTemplates()) {
      // The alias is annotated, not hidden: it is public surface, but the
      // canonical spelling is what the style axis names.
      const suffix = template.aliasOf === undefined ? '' : ` (alias of ${template.aliasOf})`;
      deps.log(`  ${template.name.padEnd(18)}${template.description}${suffix}`);
    }
    deps.log('');
    deps.log('Options:');
    deps.log(`  --template <name>   ${TEMPLATES.join(' | ')}`);
    deps.log('  --example <app>     Start a standalone Node project from a runnable example');
    deps.log('  --style <name>      Code style for a styleable template: functional | class-based');
    deps.log('  --dotenv <path>     Dotenv path for a ConfigPlugin-backed template (default .env)');
    deps.log(`  --runtime <target>  ${TARGET_RUNTIMES.join(' | ')} (default node)`);
    deps.log(
      `  --workspace         Create a monorepo root; add services with ` +
        `\`${PROGRAM_NAME} generate ${APP_VERB} <name>\``,
    );
    deps.log(
      `  --port <n>          Base port for workspace members (default ${DEFAULT_BASE_PORT})`,
    );
    deps.log('  --broker-url <url>  With --workspace: the broker endpoint, for networked brokers');
    deps.log('  --redis-client <name>  ioredis | node-redis (default ioredis; Redis arms only)');
    deps.log(
      `  --broker <name>     Message broker: this project's, or with --workspace every member's: ` +
        `${listBrokers().join(' | ')} (default ${DEFAULT_BROKER})`,
    );
    deps.log(
      `  --queue <name>      Job queue backend for a standalone project: ` +
        `${listQueues().join(' | ')} (default memory)`,
    );
    deps.log('  --logger <name>     console | pino (default pino; console on Cloudflare Workers)');
    deps.log(
      '  --devtool           Emit the development entry for the local diagnostics connector ' +
        '(Deno or Node)',
    );
    deps.log(
      `  --devtool-port <n>  The loopback port the connector binds (default ${DEFAULT_DEVTOOL_PORT})`,
    );
    deps.log('  --yes, -y           Take every default and ask nothing');
    deps.log('  --dir <path>        Create the project under this directory');
    deps.log('  --dry-run           Print what would be created, write nothing');
    deps.log('  --agents            Write an AGENTS.md brief after scaffolding');
    return EXIT_OK;
  }

  let rawName = args.positionals[0];
  const yes = args.flags['yes'] === true || args.flags['y'] === true;
  const ask = yes ? undefined : deps.ask;
  if (
    rawName === undefined &&
    (ask?.readName === undefined || args.flags['example'] !== undefined)
  ) {
    deps.error(usage);
    return EXIT_USAGE;
  }
  if (rawName !== undefined && args.flags['example'] !== undefined) {
    return runExampleNew(rawName, args, deps);
  }

  const workspace = args.flags['workspace'] === true;
  const dry = args.flags['dry-run'] === true;
  let chosen = args;
  if (ask !== undefined) {
    const runtimeFlag = stringFlag(args.flags, 'runtime');
    const runtime =
      runtimeFlag !== undefined && isTargetRuntime(runtimeFlag) ? runtimeFlag : 'node';
    const validate = (current: ParsedArgs, settled: ReadonlySet<string>): boolean => {
      const rawRuntime = stringFlag(current.flags, 'runtime');
      const target = rawRuntime === undefined ? 'node' : rawRuntime;
      const name =
        rawName === undefined
          ? undefined
          : readProjectName(rawName, isTargetRuntime(target) ? target : 'node');
      if (name?.ok === false) {
        deps.error(name.message);
        return false;
      }
      const refusal = newOptionsRefusal(current, name?.name ?? '<name>', settled);
      if (refusal === undefined) return true;
      deps.error(refusal);
      return false;
    };
    if (!validate(args, new Set())) return EXIT_USAGE;

    if (rawName === undefined) {
      for (;;) {
        const answer = await ask.readName!();
        if (answer === null || deps.interrupt?.aborted === true) {
          deps.error('Cancelled; nothing was written.');
          return EXIT_INTERRUPTED;
        }
        const name = readProjectName(answer, runtime);
        if (name.ok) {
          rawName = answer;
          break;
        }
        deps.error(name.message);
      }
    }
    const name = deriveNames(rawName).kebab;
    const directory = joinPath(resolveDir(deps.cwd, stringFlag(args.flags, 'dir')), name);
    // The interrupted-run hint judges the target against the bytes a `--yes`
    // run with the supplied flags would write; the answers can change those
    // bytes, so the write-time check judges the target again.
    if (
      !(await targetAvailable(deps, directory, dry, () =>
        yesRunPlannedFiles(name, runtime, args, workspace, directory, deps),
      ))
    )
      return EXIT_ERROR;
    const selection = await resolveNewChoices(args, ask, deps.log, validate);
    if (selection.kind === 'cancelled') {
      deps.error('Cancelled; nothing was written.');
      return EXIT_INTERRUPTED;
    }
    if (selection.kind === 'refused') return EXIT_USAGE;
    chosen = selection.args;
  }

  const target = readTarget(chosen);
  if (!target.ok) {
    deps.error(target.message);
    return EXIT_USAGE;
  }
  const { runtime } = target;
  const name = readProjectName(rawName!, runtime);
  if (!name.ok) {
    deps.error(name.message);
    return EXIT_USAGE;
  }
  const projectName = name.name;
  const root = joinPath(resolveDir(deps.cwd, stringFlag(chosen.flags, 'dir')), projectName);

  // The alias notice, logged once, before anything else — informational, never
  // an error: the alias is byte-identical and stays. Only the standalone plan
  // carries one: a workspace root refuses --template, so it can never be an alias.
  const plan = await planRunFiles(projectName, runtime, chosen, workspace, deps);
  if (!plan.ok) {
    deps.error(plan.message);
    return EXIT_USAGE;
  }
  if (plan.notice !== undefined) deps.log(plan.notice);

  if (workspace && deps.portAvailable !== undefined) {
    const requested = readPortFlag(args.flags);
    if (!requested.ok) {
      deps.error(requested.message);
      return EXIT_USAGE;
    }
    const basePort = requested.port ?? DEFAULT_BASE_PORT;
    if (!(await deps.portAvailable(basePort))) {
      deps.error(`Port ${basePort} is already in use, so it cannot be this workspace's base port.`);
      deps.error('Choose another --port, or stop the process currently listening on it.');
      return EXIT_ERROR;
    }
  }

  // A template file whose path collides with the fixed set would otherwise be
  // written twice, last one winning, with nothing reported — the overwrite
  // check probes the filesystem and cannot see a duplicate inside one plan.
  const duplicate = firstDuplicatePath(plan.files);
  if (duplicate !== undefined) {
    deps.error(
      `Template "${stringFlag(chosen.flags, 'template') ?? 'none'}" emits ${duplicate} twice; ` +
        `it collides with the generated project file of the same name.`,
    );
    return EXIT_ERROR;
  }

  if (
    !(await targetAvailable(deps, root, dry, () =>
      // Ownership is judged against the formatted bytes the write produces.
      formatForTarget(plan.files, runtime, undefined, () => {}, undefined, {
        ...deps,
        target: root,
      }),
    ))
  )
    return EXIT_ERROR;

  const files = plan.files.map((file) => ({
    path: joinPath(root, file.path),
    contents: file.contents,
    // A file holding a generated secret is created owner-only (M140c audit F2).
    ...(file.secret === true ? { secret: true } : {}),
  }));

  if (args.flags['dry-run'] === true) {
    if (plan.logger !== undefined) deps.log(`Logger: ${plan.logger}`);
    try {
      // The plan names every file the real run writes, the brief `--agents` adds included.
      return await reportDryRunPlan(deps, [...files, ...plannedBrief(root, chosen)], root);
    } catch (cause) {
      deps.error(
        `Cannot inspect ${escapeName(root)}: ${escapeName(cause instanceof Error ? cause.message : String(cause))}`,
      );
      return EXIT_ERROR;
    }
  }

  let existing: readonly string[];
  try {
    existing = await findExisting(deps.fs, files);
  } catch (cause) {
    deps.error(
      `Cannot inspect ${escapeName(root)}: ${escapeName(cause instanceof Error ? cause.message : String(cause))}`,
    );
    return EXIT_ERROR;
  }
  if (existing.length > 0) {
    deps.error('Refusing to overwrite existing files:');
    for (const path of existing) deps.error(`  ${escapeName(path)}`);
    const retryHint = interruptedRunRetryHint(existing, root);
    if (retryHint !== undefined) deps.error(retryHint);
    return EXIT_ERROR;
  }

  // The brief goes in under the same claim, so no other run sees the project half made.
  const written = await withNewTarget(deps, root, async () => {
    try {
      const formatted = await formatForTarget(files, runtime, undefined, deps.error, undefined, {
        ...deps,
        target: root,
      });
      const outcomes = await writeFiles(
        deps.fs,
        formatted,
        deps.interrupt === undefined ? { root: root } : { root: root, signal: deps.interrupt },
      );
      for (const outcome of outcomes) deps.log(`${outcome.outcome} ${escapeName(outcome.path)}`);
      if (chosen.flags['agents'] === true) {
        const code = await writeAgentBriefs(
          { positionals: [], flags: {} },
          { ...deps, cwd: root, installPending: true },
        );
        if (code !== EXIT_OK) return code;
      }
    } catch (cause) {
      const interrupted = interruptionMessage(cause);
      if (interrupted !== undefined) {
        deps.error(interrupted);
        return EXIT_INTERRUPTED;
      }
      deps.error(
        `Failed to write: ${escapeName(cause instanceof Error ? cause.message : String(cause))}`,
      );
      return EXIT_ERROR;
    }
    return EXIT_OK;
  });
  if (written !== EXIT_OK) return written;
  deps.log('');

  if (workspace) {
    deps.log(`Created workspace ${projectName}. Next:`);
    deps.log(`  cd ${scaffoldCdPath(deps.cwd, root)}`);
    deps.log(`  ${cliInvocation(runtime)} generate ${APP_VERB} orders --template microservice`);
    return EXIT_OK;
  }

  deps.log(`Created ${projectName} (${runtime}). Next:`);
  deps.log(`  cd ${scaffoldCdPath(deps.cwd, root)}`);
  deps.log(
    runtime === 'deno'
      ? '  deno task start:dev'
      : runtime === 'cloudflare-workers'
        ? '  npm install && npx wrangler dev'
        : runtime === 'bun'
          ? '  bun install && bun run start:dev'
          : '  npm install && npm run start:dev',
  );
  // `dev` runs main.dev.ts, which exits without the launcher's session pair, so
  // it is named as the launcher's command rather than printed as a next step.
  if (chosen.flags['devtool'] !== undefined) {
    deps.log(
      `  With the devtool, the launcher runs ${runtime === 'deno' ? '`deno task dev`' : '`npm run dev`'} and supplies the session credentials`,
    );
  }
  return EXIT_OK;
}

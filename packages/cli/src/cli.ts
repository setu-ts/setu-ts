/**
 * The `setu` dispatcher: argument parsing, command routing, and exit codes.
 *
 * @module
 */

import type { IFileSystem } from '@setu-ts/common';
import { ConfigParseTimeoutError, withConfigParseTimeBudget } from './diagnostics/config-ast.ts';
import { DuplicateArtifactNameError } from './utils/artifact-scanner.ts';
import { parseArgs, stringFlag, type ParsedArgs } from './args.ts';
import { escapeName, escapeTerminalControls, hasControlCharacter } from './utils/names.ts';
import { BUILT_IN_COMMANDS, builtInFlagRefusal, builtInPositionalRefusal } from './flags.ts';
import {
  APP_VERB,
  CONFIG_MODULE,
  EXIT_ERROR,
  EXIT_INTERRUPTED,
  EXIT_OK,
  EXIT_USAGE,
  PROGRAM_NAME,
  TARGET_RUNTIMES,
  VERSION,
  VALUE_FLAGS,
} from './constants.ts';
import { runBuildCommand } from './commands/build.ts';
import { runCheckCommand } from './commands/check.ts';
import { runClientCommand } from './commands/client.ts';
import { runTypesCommand } from './commands/types.ts';
import { runCredentialsCommand } from './commands/credentials.ts';
import { runSyncCommand } from './commands/sync.ts';
import { runGenerateCommand } from './commands/generate.ts';
import { runAddCommand } from './commands/add.ts';
import { generateSecret } from './templates/secret.ts';
import { runAgentsCommand } from './commands/agents.ts';
import { runDevtoolCommand } from './commands/devtool.ts';
import { runAdoptCommand } from './commands/adopt.ts';
import { runNewCommand } from './commands/new.ts';
import { runWorkspaceCommand } from './commands/workspace.ts';
import type { Prompter } from './prompt.ts';
import { listSchematics } from './schematics/registry.ts';
import type { ModuleLoader } from './schematics/custom.ts';
import type { AppLoader } from './app-loader.ts';
import type { PortProbe } from './workspace/port-probe.ts';
import type { CommandRunner } from './utils/run-command.ts';
import { WorkspaceManifestReadError } from './workspace/manifest.ts';
import { resolveDir } from './utils/file-writer.ts';
import { projectDirectoryRefusal } from './utils/project-detector.ts';
import { memberPath } from './utils/member-path.ts';
import type { AncestorManifestWarning } from './utils/symlinked-member.ts';
import {
  dispatchPluginCommand,
  type PluginCommandDependencies,
  runCommandsListing,
} from './commands/plugin-commands.ts';
import { InterruptedError, withInterruptClaim } from './utils/interruption.ts';

/**
 * Everything the CLI reaches the outside world through.
 *
 * There is deliberately no default: the process-level values (`process.cwd()`,
 * `console.log`, the host filesystem) belong to `src/main.ts`, the one module
 * that owns the process boundary. A defaulted `fs` here would let a
 * misconfigured call silently degrade to "no filesystem" at runtime.
 */
export interface CliDependencies {
  /**
   * Whether a process is still running, read only to choose between the two
   * refusal messages for a held `.setu-ts/write.lock`; unset, its owner is
   * treated as running. The pid recorded for this run's own lock is
   * `fs.invokingPid` when the filesystem supplies one.
   * @since 0.14.0
   */
  readonly isProcessAlive?: (pid: number) => boolean;
  /**
   * Creates secrets written only to ignored local configuration.
   * @since 0.13.0
   */
  readonly secret?: () => string;
  /**
   * The filesystem all reads and writes go through. `setu credentials init` also needs
   * `createNewFile` (an exclusive create, which the `setu` command's own file system has) and
   * refuses without it.
   */
  readonly fs: IFileSystem;
  /** The working directory commands resolve relative paths against (absolute). */
  readonly cwd: string;
  /**
   * The shell's logical working directory, when it is absolute and its real path
   * equals the real path of {@linkcode cwd} — the shell's `pwd -L` rule.
   *
   * `cwd` is physical, so from inside a symlinked workspace member it names the
   * link target and the workspace is invisible. This lets a command notice that
   * the logical path is a listed member and REFUSE to write through the link; it
   * never authorizes a write. Omit it when the shell supplies no such path
   * (Windows, a forged or stale `PWD`, or a programmatic caller).
   */
  readonly logicalCwd?: string;
  /** Wall-clock milliseconds, for timestamped output. */
  readonly now: () => number;
  /** Writes a line of normal output. */
  readonly log: (message: string) => void;
  /** Writes a line of error output. */
  readonly error: (message: string) => void;
  /** Loads a custom schematic module; defaults to a real dynamic `import()`. */
  readonly load?: ModuleLoader;
  /**
   * Loads the target project's `setu.config.ts`; defaults to a real dynamic
   * `import()`. Only the plugin-command paths use it.
   */
  readonly loadApp?: AppLoader;
  /** Checks whether a workspace port can bind before the CLI assigns it. */
  readonly portAvailable?: PortProbe;
  /** Runs `docker`, `kind`, `kubectl` and `git` for `setu workspace build|deploy` (M122). */
  readonly runCommand?: CommandRunner;
  /**
   * Asks the questions `setu new` already accepts as flags.
   *
   * OPTIONAL by construction: when absent — as in every gate, which reaches the
   * CLI through an in-process `runCli` — no prompt is ever attempted and each
   * absent flag takes its documented default. `src/main.ts` supplies the
   * terminal implementation only when stdin is a terminal and `CI` is unset,
   * empty, or `0`/`false` in any letter case.
   */
  readonly ask?: Prompter;
  /**
   * Reads one secret without showing it, for `setu credentials set`: hidden in a terminal,
   * from standard input otherwise. Absent, that command refuses.
   * @since 0.15.0
   */
  readonly readSecret?: (message: string, signal?: AbortSignal) => Promise<string | null>;
  /** Cooperative interruption signal supplied by the process boundary. */
  readonly interrupt?: AbortSignal;
  /** Downloads version-tagged example files; defaults to globalThis.fetch. */
  readonly fetch?: typeof globalThis.fetch;
}

/**
 * The dispatcher's own name for the one route no built-in command covers: any
 * other first positional is a command the application's plugins registered.
 *
 * @internal Beside the dispatch, for the claim table's coverage test; not part
 * of the package's public surface.
 */
export const PLUGIN_COMMAND_ROUTE = 'plugin';

/**
 * Whether each command the dispatcher routes holds the run's interrupt for its
 * WHOLE run, from start to return.
 *
 * A command that reads the interrupt — directly, or through `writeFiles`, the
 * file transaction, the prompts or the plugin handler wait — rolls back and
 * reports its interrupted status when a signal aborts it, so the dispatcher
 * keeps the signal on the cooperative path for the entire run. A command whose
 * code never reads the interrupt has nothing to roll back: it takes no claim,
 * so the process boundary ends the process at once with 128 + the signal
 * number instead of letting it run to completion after `kill`.
 *
 * The set is decided from the code: `build` never reads `interrupt`, `check`
 * declares the dependency but never reads it, and `help` only prints. Every
 * other built-in passes the signal into its work, and a plugin command's
 * handler is awaited through `awaitInterruptibly`, so all claim.
 *
 * @internal Beside the dispatch; not exported from the package barrel.
 */
export const COMMAND_INTERRUPT_CLAIMS: Readonly<Record<string, boolean>> = {
  new: true,
  n: true,
  generate: true,
  g: true,
  add: true,
  build: false,
  check: false,
  client: true,
  types: true,
  credentials: true,
  sync: true,
  agents: true,
  devtool: true,
  adopt: true,
  workspace: true,
  commands: true,
  help: false,
  [PLUGIN_COMMAND_ROUTE]: true,
};

/**
 * Whether `command` holds the interrupt for its whole run.
 *
 * @param command - The dispatched command name
 * @returns Whether the dispatcher claims the interrupt around it
 */
function claimsInterrupt(command: string): boolean {
  const entry = Object.hasOwn(COMMAND_INTERRUPT_CLAIMS, command)
    ? COMMAND_INTERRUPT_CLAIMS[command]
    : COMMAND_INTERRUPT_CLAIMS[PLUGIN_COMMAND_ROUTE];
  return entry === true;
}

/**
 * Prints the top-level usage text.
 *
 * The schematic list comes from the registry, so it can never drift from the
 * schematics that actually exist.
 *
 * @param log - Output sink
 */
function printHelp(log: (message: string) => void): void {
  log(`${PROGRAM_NAME} — Setu-TS project scaffolding and code generation`);
  log('');
  log(`Usage: ${PROGRAM_NAME} <command> [options]`);
  log('');
  log('Commands:');
  log(`  new, n <project-name>          Scaffold a new project`);
  log(`  new, n <name> --workspace      Scaffold a monorepo root`);
  log(`  generate, g <schematic> <name> Generate code from a schematic`);
  log(`  generate, g ${APP_VERB} <name>          Add a service to a workspace`);
  log(`  add <plugin>                   Install a Setu-TS package into this project`);
  log(`  build                          Bundle a Node service for production`);
  log(`  check                          Check CLI-owned wiring (read-only)`);
  log(`  client                         Generate or check the typed API client`);
  log(`  types                          Generate or check the route names urlFor accepts`);
  log(`  credentials init               Create an encrypted credentials file and its key`);
  log(`  credentials set <NAME>         Store one value in the encrypted credentials file`);
  log(`  sync                           Regenerate CLI-managed project and workspace files`);
  log(`  agents                         Write or check this project's AGENTS.md brief`);
  log(`  adopt                          Convert this project into a workspace`);
  log(`  devtool enable [member]        Enable the local diagnostics connector`);
  log(`  workspace ports --reallocate    Reassign workspace ports that are currently bindable`);
  log(`  workspace build                 Build every member's container image`);
  log(`  workspace deploy                Build, ship and roll out every member to Kubernetes`);
  log(`  workspace broker <name>         Change the broker every member shares`);
  log(`  workspace rpc <member> <style>  Change how one member is called: http | grpc`);
  log(`  commands                       List commands this app's plugins provide`);
  log('');
  log('Options:');
  log('  -h, --help          Show this help');
  log('  -v, --version       Show the version');
  log('  --dry-run           Print what would be created, write nothing');
  log('  --dir <path>        Operate on this directory instead of the CWD');
  log(`  --config <path>     Load the app from this module instead of ./${CONFIG_MODULE}`);
  log(`  --runtime <target>  ${TARGET_RUNTIMES.join(' | ')} (new; default node)`);
  log('  --yes, -y           Take every `new` and `add` default and ask nothing');
  log('');
  log('Schematics:');
  log(
    `  ${listSchematics()
      .map((s) => s.name)
      .join(', ')}, custom`,
  );
  log('');
  log(`Run \`${PROGRAM_NAME} generate --help\` inside a project to see which are available.`);
  log(
    `Any other command is looked up among the plugin commands your ${CONFIG_MODULE} registers ` +
      `(\`${PROGRAM_NAME} commands\` lists them).`,
  );
}

/**
 * Parses `argv`, runs the requested command, and returns its exit code.
 *
 * Never terminates the process — `src/bin.ts` sets the exit code, so
 * every path here is testable.
 *
 * @param argv - The raw arguments (e.g. `process.argv.slice(2)`)
 * @param deps - Filesystem, working directory, clock, and output sinks
 * @returns `0` on success, `1` on a runtime error, `2` on a usage error
 */
export async function runCli(argv: readonly string[], rawDeps: CliDependencies): Promise<number> {
  // Every line the CLI writes goes through one escape, so a value reaching
  // output by a path no call site escaped still cannot redraw the terminal or
  // hide text behind a carriage return. Plugin command handlers write their
  // own output and never see these sinks; the interactive prompter prints
  // through a sink of its own and escapes it the same way (`prompt.ts`).
  const deps: CliDependencies = {
    ...rawDeps,
    log: (message) => rawDeps.log(escapeTerminalControls(message)),
    error: (message) => rawDeps.error(escapeTerminalControls(message)),
  };
  const args = parseArgs(argv);
  const command = args.positionals[0];

  if (args.flags['version'] === true || args.flags['v'] === true) {
    deps.log(`${PROGRAM_NAME} ${VERSION}`);
    return EXIT_OK;
  }

  if (command === undefined) {
    printHelp(deps.log);
    // A bare `setu` with no command is a usage error; `setu --help` is not.
    return args.flags['help'] === true || args.flags['h'] === true ? EXIT_OK : EXIT_USAGE;
  }

  // A flag no part of this command reads used to be silently ignored, so a
  // typo (`--templat rest`) scaffolded a DIFFERENT project with exit 0. The
  // dispatcher refuses it before any command body runs, so nothing is written.
  // `version`/`v` never reach this — consumed above — and a plugin command's
  // flags are checked in its dispatcher, after the config module is confirmed
  // and before the application boots.
  // No option takes a control character: every value is a name, a path, a
  // port or a URL. The sink escape above keeps the line feed — the CLI's own
  // output needs it — so a line feed in a value is refused here, once, rather
  // than trusted to every message that might quote the value back.
  const controlFlag = Object.entries(args.flags)
    .flatMap(([flag, value]) =>
      (typeof value === 'boolean' ? [] : typeof value === 'string' ? [value] : value).map(
        (each) => [flag, each] as const,
      ),
    )
    .find(([, value]) => hasControlCharacter(value));
  if (controlFlag !== undefined) {
    const [flag, value] = controlFlag;
    deps.error(
      `Option --${escapeName(flag)} has a control character in its value ` +
        `("${escapeName(value)}"); no ${PROGRAM_NAME} option takes one.`,
    );
    return EXIT_USAGE;
  }

  if (Object.hasOwn(args.flags, 'env-file')) {
    deps.error(
      "--env-file is Node's own option and never reaches setu under Node; use --dotenv <path>.",
    );
    return EXIT_USAGE;
  }
  if (BUILT_IN_COMMANDS.has(command)) {
    const missing = Object.entries(args.flags).find(
      ([flag, value]) => VALUE_FLAGS.has(flag) && value === true,
    );
    if (missing !== undefined) {
      const flag = escapeName(missing[0]);
      deps.error(
        `Option --${flag} needs a value (write --${flag}=<value> when the value begins with "-").`,
      );
      return EXIT_USAGE;
    }
  }

  const flagRefusal = builtInFlagRefusal(command, args.positionals[1], args.flags, deps.error);
  if (flagRefusal !== undefined) return flagRefusal;

  // The positional twin: `new` read one name and `generate` read at most a
  // schematic and a name, silently dropping the rest, so `setu new app extra
  // junk` scaffolded `app` and reported success with exit 0. Refused by the
  // same dispatcher gate — exit 2, the error sink, nothing written — before
  // any command body runs. `add` refuses its own extras (X18-1) and a plugin
  // command's positionals are its handler's input, so neither is checked here.
  const positionalRefusal = builtInPositionalRefusal(command, args.positionals, deps.error);
  if (positionalRefusal !== undefined) return positionalRefusal;

  // `commands` has no command-specific help text, so its documented global
  // help flags print the top-level usage without requiring a project config.
  // This follows both dispatcher refusals: `commands --help --templat` must
  // not turn an unsupported flag into a successful no-op.
  if (command === 'commands' && (args.flags['help'] === true || args.flags['h'] === true)) {
    printHelp(deps.log);
    return EXIT_OK;
  }

  const warnedManifests = new Set<string>();
  const warnAboutAncestorManifest: AncestorManifestWarning = (path, message) => {
    const key = memberPath(path);
    if (warnedManifests.has(key)) return;
    warnedManifests.add(key);
    deps.error(message);
  };
  const rest = {
    positionals: args.positionals.slice(1),
    flags: args.flags,
  };

  try {
    // The claim is taken HERE, for the whole run: every command that reads the
    // interrupt rolls back and reports 130/143/129 from inside it. A second
    // signal ends the run at once with the first signal's status, except while
    // files are being written or restored (the journaled phases hold the
    // write-phase claim), where it does nothing so the rollback completes — and
    // a repeat of the same signal within 100 ms counts as one delivery. A
    // command that never reads the interrupt takes no claim; the process
    // boundary ends the process at once for those.
    const run = (): Promise<number> =>
      withConfigParseTimeBudget(() =>
        dispatchCommand(command, rest, { ...deps, warnAboutAncestorManifest }),
      );
    return claimsInterrupt(command) ? await withInterruptClaim(deps.interrupt, run) : await run();
  } catch (cause) {
    if (
      cause instanceof ConfigParseTimeoutError ||
      cause instanceof DuplicateArtifactNameError ||
      cause instanceof WorkspaceManifestReadError
    ) {
      deps.error(cause.message);
      return EXIT_ERROR;
    }
    if (cause instanceof InterruptedError) {
      deps.error('Interrupted; the files this run wrote were removed.');
      return EXIT_INTERRUPTED;
    }
    throw cause;
  }
}

/**
 * Routes one parsed command to the runner that implements it.
 *
 * @param command - The first positional: a built-in command name, or any other
 * name, which is a command one of the application's plugins registered
 * @param rest - The arguments after the command name
 * @param deps - The dependency bundle
 * @returns The command's exit code
 */
async function dispatchCommand(
  command: string,
  rest: ParsedArgs,
  deps: CliDependencies & { readonly warnAboutAncestorManifest: AncestorManifestWarning },
): Promise<number> {
  // Directory validation touches the filesystem, so it runs inside the same
  // interrupt claim as the command it precedes.
  const dir = stringFlag(rest.flags, 'dir');
  if (
    dir !== undefined &&
    rest.flags['help'] !== true &&
    rest.flags['h'] !== true &&
    BUILT_IN_COMMANDS.has(command)
  ) {
    const refusal = await projectDirectoryRefusal(deps.fs, resolveDir(deps.cwd, dir));
    if (deps.interrupt?.aborted === true) {
      deps.error('Interrupted; nothing was written.');
      return EXIT_INTERRUPTED;
    }
    if (refusal !== undefined) {
      deps.error(refusal);
      return EXIT_ERROR;
    }
  }

  switch (command) {
    case 'new':
    case 'n':
      return await runNewCommand(rest, {
        ...(deps.isProcessAlive === undefined ? {} : { isProcessAlive: deps.isProcessAlive }),
        warnAboutAncestorManifest: deps.warnAboutAncestorManifest,
        secret: deps.secret ?? generateSecret,
        fs: deps.fs,
        cwd: deps.cwd,
        log: deps.log,
        error: deps.error,
        ...(deps.portAvailable === undefined ? {} : { portAvailable: deps.portAvailable }),
        ...(deps.ask === undefined ? {} : { ask: deps.ask }),
        ...(deps.interrupt === undefined ? {} : { interrupt: deps.interrupt }),
        ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
        ...(deps.runCommand === undefined ? {} : { runCommand: deps.runCommand }),
      });

    case 'generate':
    case 'g':
      return await runGenerateCommand(rest, {
        warnAboutAncestorManifest: deps.warnAboutAncestorManifest,
        ...(deps.isProcessAlive === undefined ? {} : { isProcessAlive: deps.isProcessAlive }),
        ...(deps.secret === undefined ? {} : { secret: deps.secret }),
        fs: deps.fs,
        ...(deps.runCommand === undefined ? {} : { runCommand: deps.runCommand }),
        cwd: deps.cwd,
        ...(deps.logicalCwd === undefined ? {} : { logicalCwd: deps.logicalCwd }),
        now: deps.now,
        log: deps.log,
        error: deps.error,
        ...(deps.interrupt === undefined ? {} : { interrupt: deps.interrupt }),
        ...(deps.load === undefined ? {} : { load: deps.load }),
        ...(deps.portAvailable === undefined ? {} : { portAvailable: deps.portAvailable }),
      });

    case 'add':
      return await runAddCommand(rest, deps);

    case 'build':
      return await runBuildCommand(rest, deps);

    case 'check':
      return await runCheckCommand(rest, deps);

    case 'client':
      return await runClientCommand(rest, deps);

    case 'types':
      return await runTypesCommand(rest, deps);

    case 'credentials':
      return await runCredentialsCommand(rest, deps);

    case 'sync':
      return await runSyncCommand(rest, deps);

    case 'agents':
      return await runAgentsCommand(rest, deps);

    case 'devtool':
      return await runDevtoolCommand(rest, {
        ...(deps.isProcessAlive === undefined ? {} : { isProcessAlive: deps.isProcessAlive }),
        warnAboutAncestorManifest: deps.warnAboutAncestorManifest,
        fs: deps.fs,
        cwd: deps.cwd,
        ...(deps.logicalCwd === undefined ? {} : { logicalCwd: deps.logicalCwd }),
        log: deps.log,
        error: deps.error,
        ...(deps.portAvailable === undefined ? {} : { portAvailable: deps.portAvailable }),
        ...(deps.interrupt === undefined ? {} : { interrupt: deps.interrupt }),
      });

    case 'adopt':
      return await runAdoptCommand(rest, {
        ...(deps.isProcessAlive === undefined ? {} : { isProcessAlive: deps.isProcessAlive }),
        ...(deps.runCommand === undefined ? {} : { runCommand: deps.runCommand }),
        fs: deps.fs,
        cwd: deps.cwd,
        log: deps.log,
        error: deps.error,
        ...(deps.portAvailable === undefined ? {} : { portAvailable: deps.portAvailable }),
        ...(deps.interrupt === undefined ? {} : { interrupt: deps.interrupt }),
      });

    case 'workspace':
      return await runWorkspaceCommand(rest, {
        ...(deps.isProcessAlive === undefined ? {} : { isProcessAlive: deps.isProcessAlive }),
        fs: deps.fs,
        cwd: deps.cwd,
        log: deps.log,
        error: deps.error,
        ...(deps.portAvailable === undefined ? {} : { portAvailable: deps.portAvailable }),
        ...(deps.interrupt === undefined ? {} : { interrupt: deps.interrupt }),
        ...(deps.runCommand === undefined ? {} : { runCommand: deps.runCommand }),
        now: deps.now,
      });

    case 'commands':
      return await runCommandsListing(rest, pluginCommandDeps(deps));

    case 'help':
      printHelp(deps.log);
      return EXIT_OK;

    default:
      // Not a built-in: the only remaining possibility is a command one of the
      // application's plugins registered. Built-ins are matched first and
      // always win, so a plugin can never shadow `new` or `generate`, and the
      // common path never boots the user's application.
      return await dispatchPluginCommand(command, rest, pluginCommandDeps(deps));
  }
}

/**
 * Narrows the CLI dependency bundle to what the plugin-command paths need.
 *
 * @param deps - The full dependency bundle
 * @returns The subset those paths consume
 */
function pluginCommandDeps(deps: CliDependencies): PluginCommandDependencies {
  return {
    fs: deps.fs,
    cwd: deps.cwd,
    log: deps.log,
    error: deps.error,
    ...(deps.loadApp === undefined ? {} : { loadApp: deps.loadApp }),
    ...(deps.interrupt === undefined ? {} : { interrupt: deps.interrupt }),
  };
}

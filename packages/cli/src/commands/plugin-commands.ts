/**
 * Discovery and dispatch of plugin-contributed CLI commands.
 *
 * Plugins publish commands through the committed `ICliApi`; the kernel stores
 * each as `{ name, handler }` under `CAPABILITIES.CLI_COMMAND` with
 * `{ multi: true }`. Reading them means booting the user's application, so
 * every path here loads the project's dotenv files first, then the config
 * module, starts WITHOUT a port, and tears down in a `finally`.
 *
 * @module
 */

import type { CliCommandHandler, IApplication, IFileSystem } from '@setu-ts/common';
import { applyWorkersVariables, readWorkersEnv } from '../utils/workers-env.ts';
import { CAPABILITIES } from '@setu-ts/common';
import type { ParsedArgs } from '../args.ts';
import { stringFlag } from '../args.ts';
import {
  BUILT_IN_COMMANDS,
  firstUnknownFlag,
  PLUGIN_COMMAND_FLAGS,
  suggestName,
  unknownOptionMessage,
} from '../flags.ts';
import {
  CONFIG_EXPORT,
  CONFIG_MODULE,
  EXIT_ERROR,
  EXIT_INTERRUPTED,
  EXIT_OK,
  EXIT_USAGE,
  PROGRAM_NAME,
} from '../constants.ts';
import { resolveDir } from '../utils/file-writer.ts';
import {
  awaitInterruptibly,
  InterruptedError,
  isStartCancelled,
  throwIfInterrupted,
} from '../utils/interruption.ts';
import { escapeName } from '../utils/names.ts';
import {
  type AppLoader,
  type AppLoadPurpose,
  configModuleExists,
  configModulePath,
  denoInstallRefusal,
  loadApp,
} from '../app-loader.ts';

import { loadProjectDotenv } from '../utils/project-dotenv.ts';
import { detectTargetRuntime } from '../utils/runtime-detector.ts';
import { cliInvocation } from '../templates/project-files.ts';

/**
 * The registration shape the kernel stores under `CAPABILITIES.CLI_COMMAND`.
 *
 * Re-declared structurally at the consumption site, matching the
 * decorator-plugin precedent — `common` exports no shared registration type.
 */
interface RegisteredCommand {
  /** The command name, by convention `plugin:command`. */
  readonly name: string;
  /** The implementation. */
  readonly handler: CliCommandHandler;
}

/**
 * Everything the plugin-command paths reach the outside world through.
 */
export interface PluginCommandDependencies {
  /** The filesystem used to test for the config module. */
  readonly fs: IFileSystem;
  /** The CLI's working directory (absolute). */
  readonly cwd: string;
  /** Writes a line of normal output. */
  readonly log: (message: string) => void;
  /** Writes a line of error output. */
  readonly error: (message: string) => void;
  /** Loads the config module; defaults to `importProjectModule`. */
  readonly loadApp?: AppLoader;
  /**
   * The environment record the project's dotenv values are assigned into;
   * defaults to `process.env`. A key is assigned only when the record does
   * not already hold it, so a shell value wins and an earlier declared file
   * overrides a later one, on every runtime.
   */
  readonly env?: Record<string, string | undefined>;
  /**
   * Interrupts dispatch and runs application teardown before returning the
   * interrupted status: 130 (SIGINT), 143 (SIGTERM) or 129 (SIGHUP).
   */
  readonly interrupt?: AbortSignal;
}

/**
 * Boots the project's application, hands it to `use`, and always
 * tears down.
 *
 * The project's dotenv files are loaded before the config module is imported
 * through `loadProjectDotenv`: a value kept in the project's dotenv file
 * reaches the configuration and every plugin, and a variable already set in
 * the shell wins over every file. On Bun only the declared files or `.env`
 * load — not `.env.local`/`.env.<NODE_ENV>` or `${VAR}` expansion Bun's own
 * `start` applies.
 *
 * `start()` is called with NO port: the kernel skips `listen` when none is
 * given, so discovery binds no socket. It does still run every plugin's init
 * and bootstrap hooks — a database plugin WILL connect — which is why the
 * teardown is unconditional.
 *
 * The config-module import and `start()` both run user code, and either can
 * hang (a top-level await, a bootstrap hook awaiting an unreachable
 * dependency), so both are raced against the interrupt: an abort rejects the
 * await, the teardown below runs `stop()` — which the kernel turns into a
 * cancelled start — and the command reports the interrupted status. A
 * cancelled start that surfaces directly is the interrupted path too.
 *
 * @param deps - Filesystem, working directory, and the loader seam
 * @param dir - The project root (absolute)
 * @param config - The `--config` override, when supplied
 * @param purpose - The caller whose boot failure is explained
 * @param use - Receives the started application
 * @returns Whatever `use` returns
 */
export async function withStartedApp<T>(
  deps: PluginCommandDependencies,
  dir: string,
  config: string | undefined,
  purpose: AppLoadPurpose,
  use: (app: IApplication) => Promise<T> | T,
): Promise<T> {
  throwIfInterrupted(deps.interrupt);
  const refusal = await denoInstallRefusal(deps.fs, dir);
  if (refusal !== undefined) throw new Error(refusal);
  // The generated start scripts load the project's dotenv file before the app
  // boots; this boot does not run them, so `loadProjectDotenv` loads the same
  // files here — before the config module is imported. On Bun it reads only
  // the declared files or `.env`, not `.env.local`/`.env.<NODE_ENV>` or
  // `${VAR}` expansion. A shell value wins.
  await loadProjectDotenv(deps, dir, config);
  const env = await readWorkersEnv(deps.fs, dir, deps.error);
  // This boot runs on Node, where `RuntimePlugin` reads the process environment
  // and ignores the `env` option, so the declared variables are assigned there:
  // what `wrangler dev` would hand the Worker is what a plugin that resolves a
  // secret from the environment reads here. The shell wins.
  applyWorkersVariables(env.variables);
  const app = await awaitInterruptibly(
    () => loadApp(dir, config, deps.loadApp, purpose, env),
    deps.interrupt,
  );
  try {
    throwIfInterrupted(deps.interrupt);
    await awaitInterruptibly(() => app.start(), deps.interrupt);
    throwIfInterrupted(deps.interrupt);
    return await use(app);
  } finally {
    // Teardown is attempted on every path: stop() no-ops when start() never
    // completed, and is idempotent. Without it, a bootstrap hook's timer or
    // pool keeps the process alive after the command finishes — and after an
    // interrupted start it is what cancels the pending start.
    //
    // A FAILING teardown is reported but must NOT change the outcome: masking
    // a successful `db:migrate` as exit 1 would invite the user to re-run a
    // non-idempotent command. When the body already threw, that error wins and
    // this one is reported alongside it.
    try {
      await app.stop();
    } catch (cause) {
      deps.error(
        `Warning: the application did not shut down cleanly: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      );
    }
  }
}

/** Shares application boot while keeping command-registration checks in the dispatcher. */
async function withPluginCommands(
  deps: PluginCommandDependencies,
  dir: string,
  config: string | undefined,
  use: (commands: readonly RegisteredCommand[]) => Promise<number> | number,
): Promise<number> {
  return await withStartedApp(deps, dir, config, 'plugin commands', async (app) => {
    const commands = app.services.getAll<RegisteredCommand>(CAPABILITIES.CLI_COMMAND);
    // Detected here rather than in each caller: both refuse identically, and
    // neither should have to remember to.
    const duplicates = duplicateCounts(commands);
    if (duplicates.size > 0) {
      reportDuplicates(duplicates, deps.error);
      return EXIT_ERROR;
    }
    return await use(commands);
  });
}

/**
 * Counts how many times each command name was registered, keeping only the
 * names registered more than once.
 *
 * @param commands - The discovered commands
 * @returns Duplicated name → registration count
 */
function duplicateCounts(commands: readonly RegisteredCommand[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const command of commands) {
    counts.set(command.name, (counts.get(command.name) ?? 0) + 1);
  }
  for (const [name, count] of counts) {
    if (count < 2) counts.delete(name);
  }
  return counts;
}

/**
 * Reports a duplicate registration and refuses to run anything.
 *
 * The kernel registers CLI commands with `{ multi: true }`, so it accepts
 * duplicates silently and `getAll` returns both. Running the first would make
 * the winner depend on dependency-resolution order — unpredictable, so this is
 * a refusal rather than a race.
 *
 * @param duplicates - Duplicated name → registration count
 * @param error - Error sink
 */
function reportDuplicates(
  duplicates: ReadonlyMap<string, number>,
  error: (message: string) => void,
): void {
  for (const [name, count] of duplicates) {
    error(`Command "${name}" is registered ${count} times by different plugins.`);
  }
  error('Refusing to run: which registration wins would depend on plugin load order.');
}

/**
 * Explains that the project has no config module, and how to get one.
 *
 * @param dir - The project root
 * @param config - The `--config` override, when supplied
 * @param error - Error sink
 */
function reportMissingConfig(
  dir: string,
  config: string | undefined,
  error: (message: string) => void,
): void {
  error(`No ${CONFIG_MODULE} found at ${escapeName(configModulePath(dir, config))}.`);
  error(
    `Plugin commands are read from your application, which \`${PROGRAM_NAME}\` loads through a ` +
      `${CONFIG_MODULE} exporting \`${CONFIG_EXPORT}()\`. Scaffold one with \`${PROGRAM_NAME} new\`, ` +
      `or point at an existing module with --config <path>.`,
  );
}

/**
 * Runs `setu commands` — boots the project and lists what its plugins provide.
 *
 * @param args - Arguments after the `commands` verb, already parsed
 * @param deps - Filesystem, working directory, and output sinks
 * @returns `0` on success (including an empty list), `1` on a boot failure or
 * a duplicate registration, `2` when no config module exists
 */
export async function runCommandsListing(
  args: ParsedArgs,
  deps: PluginCommandDependencies,
): Promise<number> {
  const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  const config = stringFlag(args.flags, 'config');

  if (!(await configModuleExists(deps.fs, dir, config))) {
    reportMissingConfig(dir, config, deps.error);
    return EXIT_ERROR;
  }

  try {
    const runtime = await detectTargetRuntime(deps.fs, dir);
    return await withPluginCommands(deps, dir, config, (commands) => {
      const visible = commands.filter((command) => !BUILT_IN_COMMANDS.has(command.name));
      for (const command of commands)
        if (BUILT_IN_COMMANDS.has(command.name))
          deps.error(
            `plugin command '${command.name}' is shadowed by the built-in \`setu ${command.name}\`; rename it`,
          );
      if (visible.length === 0 && commands.length > 0) {
        deps.log('No plugin commands are available: every registered name is a built-in.');
        return EXIT_OK;
      }
      if (visible.length === 0) {
        deps.log('No plugin commands are registered by this application.');
        deps.log(`Plugins publish them with \`ctx.cli.register('plugin:command', handler)\`.`);
        return EXIT_OK;
      }

      deps.log(`Commands provided by this application's plugins:`);
      for (const command of [...visible].sort((a, b) => a.name.localeCompare(b.name))) {
        deps.log(`  ${cliInvocation(runtime)} ${command.name}`);
      }
      return EXIT_OK;
    });
  } catch (cause) {
    if (
      cause instanceof InterruptedError ||
      // A cancelled start is the interrupted path only when OUR signal caused
      // it: the kernel also cancels a start for a stop() no signal delivered
      // (a plugin's register() stopping the application), and that is a boot
      // failure, not an interrupt.
      (isStartCancelled(cause) && deps.interrupt?.aborted === true)
    ) {
      deps.error('Interrupted; plugin command stopped.');
      return EXIT_INTERRUPTED;
    }
    // Printed as written: CLI-built messages escape their own interpolations (and
    // keep their intended line breaks); anything else comes from the project's
    // own plugin code, which can already print whatever it likes.
    deps.error(cause instanceof Error ? cause.message : String(cause));
    return EXIT_ERROR;
  }
}

/**
 * Dispatches a first positional that matched no built-in verb.
 *
 * Built-ins are matched by the caller BEFORE this runs, so a plugin can never
 * shadow `new` or `generate`, and the common path never boots the application.
 *
 * @param name - The command name the user typed
 * @param args - Arguments after the command name, already parsed
 * @param deps - Filesystem, working directory, and output sinks
 * @returns `0` when the handler returns, `1` when it throws or the app fails to
 * boot, `2` when no config module exists, an unknown flag is refused before the
 * app boots, or no such command is registered
 */
export async function dispatchPluginCommand(
  name: string,
  args: ParsedArgs,
  deps: PluginCommandDependencies,
): Promise<number> {
  const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  const config = stringFlag(args.flags, 'config');
  // Only a BUILT-IN command is ever suggested: a plugin command's name is the
  // project's own, and the nearest built-in is the one typo this can repair.
  const suggestion = suggestName(name, [...BUILT_IN_COMMANDS]);
  const didYouMean =
    suggestion === undefined ? '' : ` Did you mean \`${PROGRAM_NAME} ${suggestion}\`?`;

  if (!(await configModuleExists(deps.fs, dir, config))) {
    deps.error(`Unknown command: ${escapeName(name)}.${didYouMean}`);
    reportMissingConfig(dir, config, deps.error);
    return EXIT_USAGE;
  }

  // A plugin command cannot read any flag — the handler receives positionals
  // only — so anything beyond what THIS dispatcher consumes is a typo. Checked
  // HERE, before `withPluginCommands` boots the application: loading and
  // starting the project runs every plugin's init/bootstrap hooks (a database
  // plugin WILL connect), and a typo'd flag must not cost that boot. The
  // missing-config messages above keep their precedence — only once the config
  // module exists does the flag check run, so nothing is written either way.
  const unknown = firstUnknownFlag(args.flags, PLUGIN_COMMAND_FLAGS);
  if (unknown !== undefined) {
    // The flag check runs here, before the application boots (see above), so
    // whether a plugin registers this command is not known yet. A first word near
    // a built-in as a WHOLE (`setu chek --json`) gets that command suggested; one
    // that only shares a `-` segment (`setu db-check`) reads as a plugin command.
    const typo = suggestName(name, [...BUILT_IN_COMMANDS], false);
    deps.error(unknownOptionMessage(escapeName(name), unknown, PLUGIN_COMMAND_FLAGS, typo));
    return EXIT_USAGE;
  }

  let started = false;
  try {
    return await withPluginCommands(deps, dir, config, async (commands) => {
      started = true;
      const match = commands.find((command) => command.name === name);
      if (match === undefined) {
        deps.error(`Unknown command: ${escapeName(name)}.${didYouMean}`);
        if (commands.length === 0) {
          deps.error('This application registers no plugin commands.');
        } else {
          deps.error('Available plugin commands:');
          for (const command of commands) deps.error(`  ${command.name}`);
        }
        return EXIT_USAGE;
      }

      await awaitInterruptibly(() => match.handler(args.positionals), deps.interrupt);
      return EXIT_OK;
    });
  } catch (cause) {
    if (
      cause instanceof InterruptedError ||
      // A cancelled start is the interrupted path only when OUR signal caused
      // it: the kernel also cancels a start for a stop() no signal delivered
      // (a plugin's register() stopping the application), and that is a boot
      // failure, not an interrupt.
      (isStartCancelled(cause) && deps.interrupt?.aborted === true)
    ) {
      deps.error('Interrupted; plugin command stopped.');
      return EXIT_INTERRUPTED;
    }
    // Only the started application knows its commands, so a mistyped name meets
    // the application's own failure: say which of the two this line is about.
    if (!started)
      deps.error(
        `${escapeName(name)} is not a \`${PROGRAM_NAME}\` command, and the application that could provide it did not start.${didYouMean}`,
      );
    // Printed as written: CLI-built messages escape their own interpolations (and
    // keep their intended line breaks); anything else comes from the project's
    // own plugin code, which can already print whatever it likes.
    deps.error(cause instanceof Error ? cause.message : String(cause));
    return EXIT_ERROR;
  }
}

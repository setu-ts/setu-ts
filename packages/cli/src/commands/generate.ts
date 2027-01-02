/**
 * The `setu generate` command — plugin-aware code generation.
 *
 * @module
 */

import { runWithProjectLock, type IProjectLockDependencies } from '../utils/project-lock.ts';
import { reportAgentsHint, withRefreshedBriefs } from '../agents/refresh.ts';
import { dirArgument } from '../utils/dir-argument.ts';
import { formatForTarget } from '../utils/prettier-format.ts';
import { moduleRouteBase } from '../schematics/module-route-base.ts';
import { API_REQUIRES_PAGE } from '../schematics/module-full-stack.ts';
import type { IFileSystem } from '@setu-ts/common';
import {
  diagnoseProject,
  barrelPlanInput,
  type ProjectDiagnosis,
} from '../diagnostics/diagnose.ts';
import {
  AGGREGATE_MODULE_BARREL,
  moduleActivationImports,
  planBarrel,
  type BarrelPlan,
} from '../diagnostics/barrel-hold.ts';
import { HTTP_SEAM_BARREL } from '../seams/http.ts';
import { MESSAGING_BARREL, MESSAGING_BARREL_MARKER } from '../seams/messaging.ts';
import { MODULE_INDEX_MARKER } from '../seams/modules.ts';
import { detectMessagingHost, type MessagingHost } from '../diagnostics/messaging-host.ts';
import { brokerSetupNote } from '../schematics/messaging-files.ts';
import { generatorMode, type GeneratorMode } from '../utils/generator-mode.ts';
import { serviceIdentity } from '../utils/service-name.ts';
import { createConfigParseBudget } from '../diagnostics/config-ast.ts';
import { compareManagedFiles } from '../diagnostics/managed-files.ts';
import {
  refuseDuplicateNames,
  refuseParseTimeout,
  refuseHeldModule,
  renderEditWarnings,
  renderGenerateFindings,
  refuseLegacyRegistrations,
  renderHeldBarrel,
} from '../diagnostics/render.ts';
import type { ParsedArgs } from '../args.ts';
import { stringFlag } from '../args.ts';
import { refuseSymlinkedMember, type AncestorManifestWarning } from '../utils/symlinked-member.ts';
import {
  APP_VERB,
  EXIT_ERROR,
  EXIT_INTERRUPTED,
  EXIT_OK,
  EXIT_USAGE,
  isTargetRuntime,
  LIBRARY_VERB,
  PROGRAM_NAME,
  TARGET_RUNTIMES,
  type TargetRuntime,
} from '../constants.ts';
import { runAppCommand } from './app.ts';
import { RUNTIME_RESTRICTIONS } from './add.ts';
import { BUILTIN_PLUGIN_NAMES } from '../framework-packages.ts';
import type { PortProbe } from '../workspace/port-probe.ts';
import { runLibraryCommand } from './library.ts';
import {
  deriveNames,
  escapeName,
  IDENTIFIER_NAME_RULE,
  asciiNameHint,
  isIdentifierSafe,
  overlongComponent,
} from '../utils/names.ts';
import { parseFields, type Field } from '../utils/fields.ts';
import { detectPlugins } from '../utils/plugin-detector.ts';
import { detectTargetRuntime, RuntimeMarkerUnreadableError } from '../utils/runtime-detector.ts';
import { readJsonManifest } from '../utils/manifest-reader.ts';
import { detectProject } from '../utils/project-detector.ts';
import {
  findExisting,
  reportDryRunPlan,
  type GeneratedFile,
  joinPath,
  resolveDir,
  withFileTransaction,
  writeFiles,
} from '../utils/file-writer.ts';
import {
  CUSTOM_SCHEMATIC,
  getSchematic,
  listSchematics,
  type DerivedNames,
  type Schematic,
  type SchematicOptions,
} from '../schematics/registry.ts';
import { readBarrel } from '../diagnostics/barrel-drift.ts';
import {
  planModuleSwitch,
  type IModuleSwitch,
  type IModuleSwitchMove,
} from '../utils/module-switch.ts';
import { pruneAdoptedDirectories } from '../workspace/adopt.ts';
import {
  withModuleDeclarationEntry,
  type ModuleDeclarationProperty,
} from '../utils/module-declaration.ts';
import {
  CUSTOM_SCHEMATIC_DIR,
  isCustomSchematicName,
  loadCustomSchematic,
  type ModuleLoader,
} from '../schematics/custom.ts';
import { serviceSeamToken } from '../seams/services.ts';
import type { AdoptedArtifact } from '../utils/artifact-scanner.ts';
import { findNameConflict } from '../utils/name-conflicts.ts';
import { siteUrl } from '../utils/repository-links.ts';
import { detectPackageManager, installCommand } from '../utils/package-manager.ts';
import { MIGRATIONS_DIR, readMigrationNames } from '../utils/migration-scanner.ts';
import { shadowsModuleShapes } from '../schematics/schema.ts';
import { suggestName } from '../flags.ts';
import {
  awaitInterruptibly,
  interruptionMessage,
  InterruptedError,
} from '../utils/interruption.ts';

import { createCommandRunner, type CommandRunner } from '../utils/run-command.ts';
import {
  kernelShadows,
  modulePageAddresses,
  pageOccupies,
  readPagePaths,
} from '../utils/react-router-routes.ts';
import { isMissingPath, failureText, withFailedPath } from '../utils/filesystem-errors.ts';
import { cliInvocation } from '../templates/project-files.ts';

/**
 * Everything `runGenerateCommand` reaches the outside world through.
 */
export interface GenerateDependencies extends IProjectLockDependencies {
  /** Reports skipped ancestor manifests through the current command. */
  readonly warnAboutAncestorManifest: AncestorManifestWarning;
  /** Creates a fresh secret for a new workspace member. */
  readonly secret?: () => string;
  /** The filesystem to detect plugins on and write generated files through. */
  readonly fs: IFileSystem;
  /** Runs the installed React Router route-tree command. */
  readonly runCommand?: CommandRunner;
  /** The project directory to operate on (absolute). */
  readonly cwd: string;
  /**
   * The shell's logical working directory, when it is absolute and resolves to
   * the same place as the physical `cwd`. Used ONLY to refuse a write through a
   * symlinked workspace member; it never authorizes one.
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
  /** Checks whether a workspace port can bind before an app is assigned one. */
  readonly portAvailable?: PortProbe;
  /** Cooperative interruption signal checked at write boundaries. */
  readonly interrupt?: AbortSignal;
}

/**
 * Selects the schematic metadata available to this installed plugin set.
 *
 * @param installed - The `@setu-ts` packages detected in the project
 * @param messaging - Whether the project has messaging, and who owns its barrel
 * @returns The available schematics, in registry order
 */
export function availableSchematics(
  installed: ReadonlySet<string>,
  messaging: MessagingHost,
): ReturnType<typeof listSchematics> {
  return listSchematics().filter(
    ({ name, requiresPlugin: fixed, requiresPluginWhen, requiresMessaging }) => {
      if (requiresMessaging === true)
        return (
          messaging.state === 'served' &&
          (generatorMode(installed) === 'class-based' || messaging.ownsBarrel) &&
          (name !== 'responder' || messaging.workersRpc !== 'absent')
        );
      const required = fixed ?? requiresPluginWhen?.(installed);
      return required === undefined || installed.has(required);
    },
  );
}

/**
 * Why a subscription or responder cannot be generated here, or undefined when it can.
 *
 * @param schematic - `subscription` or `responder`
 * @param kebab - The handler's kebab-case name
 * @param host - The project's messaging facts
 * @param project - The project's mode, runtime and command spelling
 * @returns The refusal's lines
 */
function messagingRefusal(
  schematic: string,
  kebab: string,
  host: MessagingHost,
  project: {
    readonly mode: GeneratorMode;
    readonly runtime: TargetRuntime;
    readonly cli: string;
    readonly at: string;
  },
): readonly string[] | undefined {
  if (schematic === 'subscription' && kebab === 'dead')
    return [
      'Cannot generate subscription "dead": its queue name would end in `.dead`, which RabbitMQ keeps for messages it could not deliver. Choose a different name.',
    ];
  if (host.state === 'unreadable')
    return [
      `Cannot tell whether this project has messaging: setu.config.ts cannot be read, and only it says so here. Nothing was written.`,
      `Run \`${project.cli} check${project.at}\` for the reason.`,
    ];
  const workers = project.runtime === 'cloudflare-workers';
  // An installed messaging-plugin registers no broker on Workers.
  if (host.state === 'absent' || (workers && host.workersRpc === undefined && !host.starter))
    return [
      `The "${schematic}" schematic needs messaging, which this project does not have.`,
      `Run \`${project.cli} add messaging${project.at}\`${workers ? ' for the registration to add' : ''}, then this command again.`,
    ];
  if (schematic === 'responder' && host.workersRpc === 'absent')
    return [
      "Cannot generate a responder: the CloudflarePlugin messaging option has no `rpc`, so its broker refuses to register one and the application would not start. Set messaging.rpc: { binding: '<Durable Object binding>' } first (cloudflare-plugin README, Messaging).",
    ];
  if (project.mode === 'functional' && !host.ownsBarrel)
    return [
      `Refusing to write ${MESSAGING_BARREL}: it is this project's own file, not one setu wrote (its first line is not \`${MESSAGING_BARREL_MARKER}\`).`,
      'Move your code to another file in src/messaging/ and run the command again, or write the handler by hand.',
    ];
  return undefined;
}

/** What a developer types for scheduled work, which no schematic writes. */
const SCHEDULED_WORK_NAMES: ReadonlySet<string> = new Set([
  'schedule',
  'scheduler',
  'scheduled-task',
  'scheduled-job',
  'task',
  'cron',
  'cron-job',
]);

/** The sentence after `g middleware` writes: its middleware runs on every request. */
const MIDDLEWARE_SEAM_NOTE =
  'The middleware barrel (src/middleware/index.ts) adds this middleware to every request once setu.config.ts walks GENERATED_MIDDLEWARE.';

function printSchematics(
  installed: ReadonlySet<string>,
  messaging: MessagingHost,
  log: (message: string) => void,
  at: string,
): void {
  log(`Usage: ${PROGRAM_NAME} generate <schematic> <name> [options]`);
  log('');
  log('Schematics:');
  const available = new Set(availableSchematics(installed, messaging).map((entry) => entry.name));
  for (const { name, requiresPlugin: fixed, requiresPluginWhen } of listSchematics()) {
    const requiresPlugin = fixed ?? requiresPluginWhen?.(installed);
    if (available.has(name)) {
      log(`  ${name}`);
    } else if (requiresPlugin === undefined) {
      log(
        messaging.state === 'absent'
          ? `  ${name}  (unavailable — run \`${PROGRAM_NAME} add messaging${at}\`)`
          : `  ${name}  (unavailable — run the command for the reason)`,
      );
    } else {
      log(
        `  ${name}  (unavailable — run \`${PROGRAM_NAME} add ` +
          `${requiresPlugin.replace(/-plugin$/, '')}${at}\`)`,
      );
    }
  }
  log(`  ${CUSTOM_SCHEMATIC} <schematic-name>  (from .setu-ts/schematics/)`);
  log(`  ${APP_VERB} <name>  (adds a service to a workspace)`);
  log(`  ${LIBRARY_VERB} <name>  (adds shared code to a workspace)`);
  log('');
  log('middleware runs on every request; policy is for one route or page (pagePolicies).');
  log('');
  log('Options:');
  log('  --dry-run          Print what would be created, write nothing');
  log('  --yes, -y          Accepted for scripts; generate never prompts');
  log('  --dir <path>       Generate into this directory instead of the CWD');
  log(
    `  --runtime <target>  ${TARGET_RUNTIMES.join(' | ')} (detected from the project by default)`,
  );
  log(
    '  --module <name>     Place a controller, route, service, sse or schema inside a feature module;',
  );
  log('                      required for the first four once the project has modules');
  log('  --adopt-controllers The first module only: move src/controllers/ and src/services/');
  log('                      into it, rewriting imports and keeping their URLs');
  log(
    '  --page             g module in a full-stack project: list, record and edit pages; add --api',
  );
  log('  --api              With --page, also write /api routes for callers outside the app');
  log(
    '  --fields <list>    g module, g job, g event-handler: name:type[,name:type…] (string|number|boolean, ? optional)',
  );
}

/**
 * Runs `setu generate`.
 *
 * Resolves the schematic (built-in or custom), refuses a gated schematic whose
 * plugin is not installed, checks every planned path for an existing file
 * BEFORE the first write, and writes nothing at all under `--dry-run`.
 *
 * @param args - Arguments after the `generate` verb, already parsed
 * @param deps - Filesystem, clock, and output sinks
 * @returns `0` on success or explicit help, `1` on a runtime error,
 *   or `2` on a usage error, including a missing schematic
 * @since 0.14.1
 */
export async function runGenerateCommand(
  args: ParsedArgs,
  deps: GenerateDependencies,
): Promise<number> {
  const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  const kind = args.positionals[0];
  const known =
    kind === APP_VERB ||
    kind === LIBRARY_VERB ||
    kind === CUSTOM_SCHEMATIC ||
    getSchematic(kind ?? '') !== undefined;
  const complete = args.positionals.length >= (kind === CUSTOM_SCHEMATIC ? 3 : 2);
  // A schematic's invalid `--runtime` is a usage error, reported unlocked so a held
  // lock cannot turn it into a contention refusal; `app` and `library` own theirs.
  const runtimeValue = args.flags['runtime'];
  const usableRuntime =
    kind === APP_VERB ||
    kind === LIBRARY_VERB ||
    runtimeValue === undefined ||
    (typeof runtimeValue === 'string' && isTargetRuntime(runtimeValue));
  // A member reached through a link refuses before the write lock is taken: the lock
  // itself is a directory written at the link's target (security audit F2).
  if (args.flags.help !== true && args.flags.h !== true) {
    const refusal = await refuseSymlinkedMember(
      deps.fs,
      deps.logicalCwd,
      stringFlag(args.flags, 'dir'),
      deps.cwd,
      'setu generate',
      deps.warnAboutAncestorManifest,
    );
    if (refusal !== undefined) {
      deps.error(refusal);
      return EXIT_ERROR;
    }
  }
  return await runWithProjectLock(
    deps,
    dir,
    args.flags['dry-run'] !== true &&
      args.flags.help !== true &&
      args.flags.h !== true &&
      known &&
      complete &&
      usableRuntime,
    'generate',
    () => generateUnlocked(args, deps),
  );
}

/** Generates with exactly one acquisition owned by its caller. */
async function generateUnlocked(args: ParsedArgs, deps: GenerateDependencies): Promise<number> {
  const dirFlag = stringFlag(args.flags, 'dir');
  const dir = resolveDir(deps.cwd, dirFlag);
  const at = dirArgument(dirFlag);

  // Dispatched FIRST, before `--help` and before the plugin scan: `app` adds a
  // workspace member rather than generating a file into a project, so it has its
  // own usage text, and the detected plugin set of a workspace ROOT (which
  // installs nothing) would say nothing about the member being created.
  if (args.positionals[0] === APP_VERB) {
    return await runAppCommand(args, {
      ...(deps.runCommand === undefined ? {} : { runCommand: deps.runCommand }),
      ...(deps.secret === undefined ? {} : { secret: deps.secret }),
      fs: deps.fs,
      cwd: deps.cwd,
      dir,
      at,
      log: deps.log,
      error: deps.error,
      ...(deps.portAvailable === undefined ? {} : { portAvailable: deps.portAvailable }),
      ...(deps.interrupt === undefined ? {} : { interrupt: deps.interrupt }),
    });
  }

  // Dispatched beside `app`, and for the same reasons: it is not a schematic, and
  // the detected plugin set of a workspace ROOT — which installs nothing — would
  // say nothing about a library that depends on no plugin at all.
  if (args.positionals[0] === LIBRARY_VERB) {
    return await runLibraryCommand(args, {
      ...(deps.runCommand === undefined ? {} : { runCommand: deps.runCommand }),
      fs: deps.fs,
      dir,
      at,
      log: deps.log,
      error: deps.error,
      ...(deps.interrupt === undefined ? {} : { interrupt: deps.interrupt }),
    });
  }

  // `--help` is never an error, with or without a schematic named.
  if (args.flags['help'] === true || args.flags['h'] === true) {
    const installed = await detectPlugins(deps.fs, dir);
    printSchematics(installed, await detectMessagingHost(deps.fs, dir, installed), deps.log, at);
    return EXIT_OK;
  }

  // Validated ABOVE the bare-arm listing so the informational listing cannot
  // silently swallow an invalid `--runtime` (exiting 0 over a typo read as
  // success). Rejected rather than defaulted: a custom schematic branches on
  // `options.runtime`, so silently swallowing a typo would change the
  // generated output with no diagnostic. `new` rejects it the same way.
  const runtimeValue = args.flags['runtime'];
  if (runtimeValue !== undefined && typeof runtimeValue !== 'string') {
    deps.error(
      `Option --runtime requires a value. Expected one of: ${TARGET_RUNTIMES.join(', ')}.`,
    );
    return EXIT_USAGE;
  }
  if (typeof runtimeValue === 'string' && !isTargetRuntime(runtimeValue)) {
    deps.error(
      `Unknown runtime "${escapeName(runtimeValue)}". Expected one of: ${TARGET_RUNTIMES.join(
        ', ',
      )}.`,
    );
    return EXIT_USAGE;
  }
  const runtimeFlag = runtimeValue;
  const moduleFlag = args.flags['module'];
  if (
    moduleFlag !== undefined &&
    (typeof moduleFlag !== 'string' ||
      moduleFlag.includes('/') ||
      moduleFlag.includes('\\') ||
      !isIdentifierSafe(deriveNames(moduleFlag)))
  ) {
    deps.error('Option --module requires a valid module name.');
    return EXIT_USAGE;
  }

  const schematicName = args.positionals[0];
  const adoptControllers = args.flags['adopt-controllers'] === true;
  const page = args.flags['page'] === true;
  const api = args.flags['api'] === true;
  if (api && !page) {
    deps.error(API_REQUIRES_PAGE);
    return EXIT_USAGE;
  }
  if (page && schematicName !== 'module') {
    deps.error('--page applies only to `g module` in a full-stack project, which adds its page.');
    return EXIT_USAGE;
  }
  if (adoptControllers && schematicName !== 'module') {
    deps.error(
      '--adopt-controllers applies only to `g module`, which moves the flat controllers and services into the new module.',
    );
    return EXIT_USAGE;
  }
  // `--fields` becomes generated source, so it is parsed and refused here —
  // before any file is planned, dry run included — and only on the schematics
  // that render it. The first bad entry is the one message a run reports.
  const fieldsFlag = args.flags['fields'];
  let fields: readonly Field[] | undefined;
  if (fieldsFlag !== undefined) {
    if (
      schematicName !== 'module' &&
      schematicName !== 'job' &&
      schematicName !== 'event-handler'
    ) {
      deps.error('--fields applies only to `g module`, `g job` and `g event-handler`.');
      return EXIT_USAGE;
    }
    if (typeof fieldsFlag !== 'string') {
      deps.error('Option --fields requires a value: name:type[,name:type…].');
      return EXIT_USAGE;
    }
    const parsed = parseFields(fieldsFlag);
    if ('message' in parsed) {
      deps.error(parsed.message);
      return EXIT_USAGE;
    }
    fields = parsed.fields;
  }
  if (schematicName === undefined) {
    // A missing schematic is a usage error. Explicit help prints the same
    // listing on stdout and succeeds.
    const installed = await detectPlugins(deps.fs, dir);
    printSchematics(installed, await detectMessagingHost(deps.fs, dir, installed), deps.error, at);
    return EXIT_USAGE;
  }

  let schematic: Schematic | undefined;
  let name: string | undefined;
  let customName: string | undefined;
  let requiredPlugin: string | undefined;

  if (schematicName === CUSTOM_SCHEMATIC) {
    customName = args.positionals[1];
    name = args.positionals[2];
    if (customName === undefined || name === undefined) {
      deps.error(`Usage: ${PROGRAM_NAME} generate custom <schematic-name> <name>`);
      return EXIT_USAGE;
    }
    if (!isCustomSchematicName(customName)) {
      deps.error(
        `Invalid custom schematic name "${escapeName(
          customName,
        )}": use letters, digits, "-" and "_" — it names a file in ${CUSTOM_SCHEMATIC_DIR}/`,
      );
      return EXIT_USAGE;
    }
  } else {
    const metadata = getSchematic(schematicName);
    if (metadata === undefined) {
      const suggestion = suggestName(
        schematicName,
        listSchematics().map(({ name }) => name),
      );
      deps.error(
        `Unknown schematic: ${escapeName(schematicName)}.` +
          (suggestion === undefined ? '' : ` Did you mean \`${suggestion}\`?`),
      );
      if (SCHEDULED_WORK_NAMES.has(schematicName))
        deps.error(
          `Scheduled work has no schematic: run \`${PROGRAM_NAME} add scheduler${at}\`, then list the jobs in SchedulerPlugin({ jobs: [...] }). For background jobs, generate a \`job\`.`,
        );
      // The listing follows the bare form's stderr path: a usage error prints
      // its guidance where the exit code sends it.
      const installed = await detectPlugins(deps.fs, dir);
      printSchematics(
        installed,
        await detectMessagingHost(deps.fs, dir, installed),
        deps.error,
        at,
      );
      return EXIT_USAGE;
    }

    name = args.positionals[1];
    if (name === undefined) {
      deps.error(`Usage: ${PROGRAM_NAME} generate ${escapeName(schematicName)} <name>`);
      return EXIT_USAGE;
    }

    schematic = metadata.factory;
    requiredPlugin = metadata.requiresPlugin;
  }

  const names = deriveNames(name);
  if (!isIdentifierSafe(names)) {
    // Schematics interpolate these forms into declarations, so a name that
    // cannot begin an identifier would emit source that does not parse.
    // Quoting the name back as typed, so through `escapeName`: a control
    // character here would forge a standalone line in the rendered message.
    deps.error(
      `Invalid name "${escapeName(name)}": ${IDENTIFIER_NAME_RULE}${asciiNameHint(name, isIdentifierSafe)}`,
    );
    return EXIT_USAGE;
  }
  // A generated plugin named after a built-in one shadows it: the project
  // then registers two plugins for one capability and does not start.
  if (schematicName === 'plugin' && BUILTIN_PLUGIN_NAMES.has(names.kebab)) {
    deps.error(
      `"${escapeName(names.kebab)}" is a built-in plugin: generate a plugin under another name, or use \`setu add ${escapeName(names.kebab)}${at}\`.`,
    );
    return EXIT_USAGE;
  }

  const project = await detectProject(deps.fs, dir);
  if (project.kind === 'none') {
    deps.error(
      `${escapeName(
        dir,
      )} holds no deno.json, deno.jsonc or package.json — run this inside a project, or pass --dir.`,
    );
    return EXIT_ERROR;
  }
  if (project.kind === 'workspace-root') {
    deps.error(
      `${escapeName(dir)} is a workspace root (${escapeName(
        project.marker,
      )}); generate inside a member instead.`,
    );
    deps.error(
      dirFlag === undefined
        ? '  Pass --dir apps/<member>.'
        : `  Pass${dirArgument(dirFlag.replace(/\/+$/, ''))}/apps/<member>.`,
    );
    return EXIT_ERROR;
  }
  if (project.kind === 'unreadable') {
    deps.error(`Cannot read ${escapeName(project.path)}: ${escapeName(project.reason)}`);
    return EXIT_ERROR;
  }

  const installed = await detectPlugins(deps.fs, dir);
  requiredPlugin ??= getSchematic(schematicName)?.requiresPluginWhen?.(installed);

  // Detected from the project rather than defaulted, because the project already
  // knows: `setu new svc --runtime bun` records the choice once and nobody
  // repeats it on every `generate`. An explicit flag still wins, so a custom
  // schematic can be driven for another target deliberately.
  let runtime: TargetRuntime;
  try {
    runtime = runtimeFlag ?? (await detectTargetRuntime(deps.fs, dir));
  } catch (cause) {
    if (!(cause instanceof RuntimeMarkerUnreadableError)) throw cause;
    deps.error(cause.message);
    return EXIT_ERROR;
  }
  // D1 tables are managed by wrangler, and the generated runner boots the
  // application in a standalone process that has no Workers bindings. Refused
  // before the schematic runs, so nothing is written and the wrangler commands
  // are the whole answer.
  if (schematicName === 'migration' && runtime === 'cloudflare-workers') {
    deps.error(
      `${PROGRAM_NAME} g migration is not available on a cloudflare-workers project: D1 tables are managed by wrangler. Run wrangler d1 migrations create <database> <name>, then wrangler d1 migrations apply <database>.`,
    );
    return EXIT_ERROR;
  }
  const module = typeof moduleFlag === 'string' ? deriveNames(moduleFlag).kebab : undefined;
  if (
    module !== undefined &&
    !['service', 'route', 'controller', 'sse', 'schema'].includes(schematicName)
  ) {
    const artifact = getSchematic(schematicName)
      ?.factory(names, { runtime, plugins: installed, now: deps.now })
      .find((file) => file.managed !== true)?.path;
    const directory = artifact === undefined ? 'src' : artifact.slice(0, artifact.lastIndexOf('/'));
    deps.error(
      `--module places a feature file; ${schematicName} is app-wide and lives in ${directory}.`,
    );
    return EXIT_USAGE;
  }

  // Read unconditionally, like `detectPlugins` above: the `module` schematic
  // needs it to render its aggregate barrel, and branching on the schematic name
  // here would put a second dispatch beside the registry.
  const diagnosis = await diagnoseProject(
    deps.fs,
    dir,
    installed,
    module === undefined ? undefined : { module },
  );
  if (refuseDuplicateNames(diagnosis, deps.error)) return EXIT_ERROR;
  if (refuseParseTimeout(diagnosis, deps.error)) return EXIT_ERROR;

  if (schematicName === 'job' && diagnosis.starter?.arms.has('queue-plugin') === true) {
    requiredPlugin = 'queue-plugin';
  }
  if (getSchematic(schematicName)?.requiresMessaging === true) {
    const refusal = messagingRefusal(schematicName, names.kebab, diagnosis.messaging, {
      mode: diagnosis.mode,
      runtime,
      cli: cliInvocation(runtime),
      at,
    });
    if (refusal !== undefined) {
      for (const line of refusal) deps.error(line);
      return EXIT_ERROR;
    }
  }

  // Resolve project-owned code and plugin gates only after the target has been
  // established as a readable project. Otherwise a missing plugin or custom
  // module can mask the more fundamental wrong-directory refusal.
  if (customName !== undefined) {
    try {
      // The schematic is user code: its import is raced against the interrupt
      // so a hanging top-level await ends the run instead of pinning it.
      schematic = await awaitInterruptibly(
        () => loadCustomSchematic(dir, customName, deps.load),
        deps.interrupt,
      );
    } catch (cause) {
      if (cause instanceof InterruptedError) {
        // Nothing has been written yet at this point, so the rollback line
        // ("files were removed") would claim writes that never happened.
        deps.error('Interrupted; nothing was written.');
        return EXIT_INTERRUPTED;
      }
      deps.error(failureText(cause));
      return EXIT_ERROR;
    }
  } else if (requiredPlugin !== undefined && !installed.has(requiredPlugin)) {
    deps.error(
      `The "${schematicName}" schematic requires @setu-ts/${requiredPlugin}, ` +
        `which is not installed in ${escapeName(dir)}.`,
    );
    // A package `add` refuses on this runtime (M140b: queue-plugin on Workers)
    // gets the refusal's reason, not an `add` command that would then refuse.
    const restriction = RUNTIME_RESTRICTIONS.get(requiredPlugin);
    if (restriction !== undefined && !restriction.runtimes.includes(runtime)) {
      deps.error(
        `@setu-ts/${requiredPlugin} is not available on a ${runtime} project: ${restriction.reason}.`,
      );
      return EXIT_ERROR;
    }
    if (diagnosis.starter?.arms.has(requiredPlugin) === true) {
      deps.error(
        `${diagnosis.starter.symbol} already runs ${requiredPlugin}; add installs its package and wires the generated handlers into setu.config.ts.`,
      );
    }
    deps.error(
      `Run \`${cliInvocation(runtime)} add ${requiredPlugin.replace(
        /-plugin$/,
        '',
      )}${at}\`, then this command again.`,
    );
    return EXIT_ERROR;
  }

  if (schematic === undefined) {
    deps.error(`Could not resolve schematic: ${escapeName(schematicName)}`);
    return EXIT_ERROR;
  }
  const { mode, modules, legacyModules } = diagnosis;
  const scan = diagnosis;
  // One home for routes and services (§4.8): a flat project has none in
  // modules, and a modular one has none outside them.
  if (PLACED_SCHEMATICS.includes(schematicName)) {
    if (module !== undefined && modules.length === 0) {
      deps.error(
        `This project has no modules; run \`${cliInvocation(runtime)} g module ${escapeName(module)}${at}\` first, or drop --module.`,
      );
      return EXIT_ERROR;
    }
    if (module === undefined && diagnosis.layout !== 'flat') {
      deps.error(
        `This project uses modules; pass --module <name> (existing: ${modules.map(escapeName).join(', ')}).`,
      );
      return EXIT_ERROR;
    }
  }
  if (module !== undefined) {
    if (!modules.includes(module)) {
      deps.error(
        `Unknown module "${escapeName(module)}". Admitted modules: ${
          modules.map(escapeName).join(', ') || '(none)'
        }.`,
      );
      return EXIT_ERROR;
    }
    // A module whose recognition evidence is refused stays listed with its
    // activation unknown, so nothing is written into it and the refusal names
    // the refused paths in the words the check finding prints.
    if (refuseHeldModule(diagnosis, module, deps.error)) return EXIT_ERROR;
  }
  // The aggregate barrel a `g module` run plans is decided by the one shared
  // hold rule (see planBarrel): the schematic renders it from the planner's
  // entries — every module `setu sync` would keep, plus this one — so it can
  // neither drop a listed module nor import an activation this run does not
  // write. A hold filters the barrel out below and prints why; the new
  // module's own files are still written. The first module's flat-to-modular
  // switch plans through here too: its barrel is the schematic's, passed
  // through the switch unchanged.
  const aggregatePlan: BarrelPlan | undefined =
    schematicName === 'module'
      ? await planBarrel(deps.fs, dir, barrelPlanInput(diagnosis), AGGREGATE_MODULE_BARREL, {
          planned: new Set(moduleActivationImports(mode, names.kebab)),
          addModules: [names.kebab],
        })
      : undefined;
  const migrations = await readMigrationNames(deps.fs, dir);
  renderGenerateFindings(diagnosis, deps.error);

  // Refused BEFORE the schematic runs, and before `--dry-run` prints: a plan whose
  // output cannot work is not a plan worth printing. Both collisions this catches were
  // observed as real failures against a booted application — see `name-conflicts.ts`.
  const conflict = findNameConflict(
    schematicName,
    names.kebab,
    installed,
    schematicName === 'module' && modules.length === 0 && adoptControllers
      ? // Only the flat file that becomes the module's own is exempt: a nested
        // controller of the same name still collides with the generated one.
        Object.fromEntries(
          Object.entries(scan.artifacts).map(([family, paths]) => [
            family,
            ['controller', 'controller-functions', 'service'].includes(family)
              ? paths.filter((path) => path !== names.kebab)
              : paths,
          ]),
        )
      : scan.artifacts,
    module === undefined ? modules : [],
    module,
    page,
  );
  if (conflict !== undefined) {
    deps.error(
      `Cannot generate ${escapeName(schematicName)} "${names.kebab}": ${escapeName(
        conflict.resource,
      )} is already ` + `claimed by ${escapeName(conflict.claimedBy)}.`,
    );
    deps.error(`If both existed, ${escapeName(conflict.consequence)}.`);
    deps.error(`Choose a different name, or ${escapeName(conflict.remedy)}.`);
    return EXIT_ERROR;
  }

  if (page && !installed.has('react-router-plugin')) {
    deps.error(
      '--page needs the full-stack template (react-router-plugin): this project has no React Router pages.',
    );
    return EXIT_ERROR;
  }
  // A class-based project generates the class module shape, which has no page
  // (`generateModule` writes the full-stack shape only in functional mode).
  if (page && mode === 'class-based') {
    deps.error(
      '--page needs functional generation: decorator-plugin makes this project class-based, and the class-based module has no page.',
    );
    return EXIT_ERROR;
  }

  if (
    installed.has('react-router-plugin') &&
    ['route', 'controller', 'module'].includes(schematicName)
  ) {
    // A full-stack module mounts its routes under /api (M130 §3.6), so a module
    // and its page of the same name never collide.
    const base =
      schematicName === 'module'
        ? moduleRouteBase(names.kebab, installed)
        : `${module === undefined ? '' : moduleRouteBase(module, installed)}/${names.kebab}`;
    // An adopted same-named controller keeps its own routes, which this
    // command cannot read, and a kernel route outranks a React Router page:
    // refuse rather than write a page its controller may shadow.
    if (schematicName === 'module' && page && adoptControllers) {
      const adopting = await deps.fs
        .stat(joinPath(dir, `src/controllers/${names.kebab}.controller.ts`))
        .then(
          (stat) => stat.isFile,
          (cause: unknown) => {
            if (isMissingPath(cause)) return false;
            throw cause;
          },
        );
      if (adopting) {
        deps.error(
          `Cannot generate module "${names.kebab}" with --page while adopting src/controllers/${names.kebab}.controller.ts: that controller keeps its own routes, and one at /${names.kebab} would take precedence over the page.`,
        );
        deps.error(
          'Generate the module without --page, or adopt the controller under another module name.',
        );
        return EXIT_ERROR;
      }
    }
    const pages = await readPagePaths(dir, deps.runCommand ?? createCommandRunner(), deps.fs);
    // A page-only module writes no kernel route, so it has nothing to shadow.
    const writesController = schematicName !== 'module' || !page || api;
    if (!pages.ok) {
      const addresses = [
        ...(writesController ? [base, `${base}/:id`] : []),
        ...(page ? modulePageAddresses(names.kebab) : []),
      ];
      deps.error(
        `Notice: cannot check React Router pages (${escapeName(pages.reason)}); check ${addresses.join(', ')} against app/routes.ts and app/routes/ by hand.`,
      );
    } else {
      const shadowed = writesController
        ? pages.paths.find((path) => kernelShadows(base, path))
        : undefined;
      if (shadowed !== undefined) {
        deps.error(
          `Cannot generate ${schematicName} "${names.kebab}": its kernel routes ${base} and ${base}/:id would take precedence over the React Router page ${escapeName(shadowed)} (${escapeName(pages.files.get(shadowed)!)}).`,
        );
        deps.error(
          schematicName === 'module'
            ? `Choose another module name: this project's module routes are mounted at ${moduleRouteBase('<module name>', installed)}.`
            : `Choose another name, or place the ${schematicName} in a module: setu g module orders${at} (with --adopt-controllers if the project has controllers), then setu g ${schematicName} ${names.kebab} --module orders${at} (which yields ${moduleRouteBase('orders', installed)}/${names.kebab}).`,
        );
        return EXIT_ERROR;
      }
      // `--page` adds three pages: /<name>, /<name>/:id and /<name>/:id/edit.
      // An existing page at any of those addresses would shadow the new route
      // file or be shadowed by it, so refuse before anything is planned. Only
      // the segment shapes compare: any parameter name takes /<name>/:id, and a
      // fixed page such as /orders/new does not.
      const addresses = page ? modulePageAddresses(names.kebab) : [];
      const occupied = addresses
        .map((shape) => {
          const found = pages.paths.find((path) => pageOccupies(path, shape));
          return found === undefined ? undefined : { shape, found };
        })
        .find((entry) => entry !== undefined);
      if (occupied !== undefined) {
        deps.error(
          `Cannot generate module "${names.kebab}" with --page: the page ${escapeName(occupied.found)} already exists (${escapeName(pages.files.get(occupied.found)!)}).`,
        );
        deps.error('Choose another module name, or generate the module without --page.');
        return EXIT_ERROR;
      }
    }
  }

  // Two migrations with one name differ only by timestamp, and the runner keys
  // them by the whole filename: the second would silently re-run a name the
  // first already applied. Refused before any file is planned, dry run included.
  if (schematicName === 'migration') {
    const duplicate = migrations.find(
      (existing) => existing.slice(existing.indexOf('-') + 1) === names.kebab,
    );
    if (duplicate !== undefined) {
      deps.error(
        `Another migration is already named ${escapeName(names.kebab)}: ${MIGRATIONS_DIR}/${escapeName(duplicate)}.ts. Choose another name.`,
      );
      return EXIT_ERROR;
    }
  }
  // The module's own shapes already live in `<m>.schemas.ts`; a schema of the
  // same name (or its singular/plural pair) would write a second file for one
  // concept beside it.
  if (
    schematicName === 'schema' &&
    module !== undefined &&
    shadowsModuleShapes(names.kebab, module)
  ) {
    deps.error(
      `${escapeName(module)}'s shapes live in src/modules/${escapeName(module)}/${escapeName(module)}.schemas.ts; add ${escapeName(names.pascal)} there, or choose a name that is not ${escapeName(module)} or its singular or plural.`,
    );
    return EXIT_ERROR;
  }

  const service =
    schematicName === 'subscription' || schematicName === 'responder'
      ? await serviceIdentity(deps.fs, dir, project.manifests)
      : undefined;
  const options: SchematicOptions = {
    runtime,
    plugins: installed,
    now: deps.now,
    modules: aggregatePlan?.kind === 'rewrite-aggregate' ? aggregatePlan.modules : modules,
    legacyModules:
      aggregatePlan?.kind === 'rewrite-aggregate' ? aggregatePlan.legacyModules : legacyModules,
    migrations,
    artifacts: scan.artifacts,
    ...(module === undefined ? {} : { targetModule: module, moduleArtifacts: scan.artifacts }),
    ...(page ? { page: true } : {}),
    ...(api ? { api: true } : {}),
    ...(fields === undefined ? {} : { fields }),
    ...(service === undefined ? {} : { service: service.name }),
  };

  let generated: readonly GeneratedFile[];
  try {
    generated = schematic(names, options);
  } catch (cause) {
    deps.error(`Schematic "${escapeName(schematicName)}" failed: ${failureText(cause)}`);
    return EXIT_ERROR;
  }

  // The first module also removes the flat controllers barrel.
  if (
    refuseLegacyRegistrations(
      diagnosis,
      [
        ...generated.map((file) => file.path),
        ...(schematicName === 'module' && modules.length === 0 ? [HTTP_SEAM_BARREL] : []),
      ],
      deps.error,
    )
  )
    return EXIT_ERROR;

  // A class controller or service generated into a class-based module joins the
  // module's own `@Module` declaration. A declaration the
  // editor cannot read exactly is left alone and the line to add is printed.
  let declarationAdvice: string | undefined;
  const declaration =
    module !== undefined && mode === 'class-based'
      ? moduleDeclarationTarget(schematicName, names)
      : undefined;
  if (module !== undefined && declaration !== undefined) {
    const path = `src/modules/${module}/${module}.module.ts`;
    const read = await readBarrel(deps.fs, dir, joinPath(dir, path));
    const edit =
      read.kind === 'source'
        ? withModuleDeclarationEntry(
            read.source,
            declaration.property,
            declaration.symbol,
            declaration.specifier,
          )
        : ({ kind: 'unreadable' } as const);
    if (edit.kind === 'edited')
      generated = [...generated, { path, contents: edit.source, managed: true }];
    else if (edit.kind === 'unreadable')
      declarationAdvice = `Add ${declaration.symbol} to @Module({ ${declaration.property} }) in ${path}; the CLI edits only a plain array literal there.`;
  }

  // A module's own index is rewritten through the same shared hold rule: while
  // a path under the module cannot be read, the rewrite could drop a registrar
  // `setu sync` keeps, so the index is left byte-for-byte unchanged and the
  // hold prints. The new controller file itself is still written. Decided
  // "unchanged" against the file on disk the way `setu sync` compares managed
  // files — by parsed statements, not bytes: a class-based controller or sse
  // joins the module's `@Module` declaration, so its re-rendered index —
  // which lists only function controllers — can be the file on disk modulo
  // formatting, and formatting is not an edit (Prettier wraps the registrar
  // signature of a long module name on disk). Then the rewrite changes
  // nothing structural and can drop nothing a hold would name, and the new
  // artifact IS active, so neither a hold nor the "not active yet" line is
  // warranted — and the index leaves the write set entirely, since the only
  // bytes a write would change are the ones the structural comparison
  // ignores: a developer comment, whose silent loss is exactly what a hold
  // prevents. The file on disk keeps its bytes, as a hold keeps them.
  const moduleIndexPath = module === undefined ? undefined : `src/modules/${module}/index.ts`;
  const renderedIndex = generated.find((file) => file.path === moduleIndexPath);
  if (moduleIndexPath !== undefined && renderedIndex !== undefined) {
    const read = await readBarrel(deps.fs, dir, joinPath(dir, moduleIndexPath));
    const same =
      read.kind === 'source' &&
      (
        await compareManagedFiles(
          read.source,
          renderedIndex.contents,
          createConfigParseBudget(),
          moduleIndexPath,
        )
      ).kind === 'same';
    if (read.kind !== 'source' || !same) {
      const plan = await planBarrel(deps.fs, dir, barrelPlanInput(diagnosis), moduleIndexPath);
      if (plan.kind === 'hold') {
        generated = generated.filter((file) => file.path !== moduleIndexPath);
        renderHeldBarrel(
          moduleIndexPath,
          plan.reasons,
          { kind: schematicName, name: names.kebab },
          deps.error,
          at,
        );
      }
    }
    if (same) generated = generated.filter((file) => file.path !== moduleIndexPath);
  }

  // The first module switches the project from flat to modular (§4.7): it takes
  // the flat controllers and services with it, or refuses.
  let moduleSwitch: IModuleSwitch | undefined;
  if (schematicName === 'module' && modules.length === 0) {
    let planned: Awaited<ReturnType<typeof planModuleSwitch>>;
    try {
      planned = await planModuleSwitch({
        fs: deps.fs,
        dir,
        module: names.kebab,
        mode,
        adopt: adoptControllers,
        fullStack: mode === 'functional' && installed.has('react-router-plugin'),
        artifacts: scan.artifacts,
        generated,
        cli: cliInvocation(runtime),
        at,
      });
    } catch (cause) {
      // A linked directory under src/ or an unreadable file: nothing was written.
      deps.error(`Cannot plan the switch to modules: ${failureText(cause)}. Nothing was changed.`);
      return EXIT_ERROR;
    }
    if (planned.kind === 'refused') {
      for (const line of planned.lines) deps.error(line);
      return EXIT_ERROR;
    }
    moduleSwitch = planned.plan;
    generated = moduleSwitch.writes;
  } else if (adoptControllers) {
    deps.error(
      '--adopt-controllers applies only to the first module, which switches a flat project to modules.',
    );
    return EXIT_ERROR;
  }

  // The aggregate barrel this run planned is the planner's: a hold filters it
  // out — the new module's own files are still written — and one line names
  // the barrel, each blocking path and its reason, that the new module is not
  // active yet, and the next step. Also printed by `--dry-run`.
  if (aggregatePlan?.kind === 'hold') {
    generated = generated.filter((file) => file.path !== AGGREGATE_MODULE_BARREL);
    renderHeldBarrel(
      AGGREGATE_MODULE_BARREL,
      aggregatePlan.reasons,
      { kind: schematicName, name: names.kebab },
      deps.error,
      at,
    );
  }

  // Root every path at the target directory before touching the filesystem, so
  // the overwrite check and the write agree on exactly the same paths.
  // Spread the file rather than rebuilding it from two known fields: dropping a
  // member here silently discards whatever the schematic declared about it, and
  // losing `managed` makes the aggregate module barrel refuse on every run after
  // the first.
  const files: readonly GeneratedFile[] = generated.map((file) => ({
    ...file,
    path: joinPath(dir, file.path),
  }));

  if (files.length === 0) {
    deps.error(`Schematic "${escapeName(schematicName)}" produced no files.`);
    return EXIT_ERROR;
  }

  // The name guard bounds the kebab, but a schematic APPENDS to it
  // (`<kebab>.controller.ts`), so a name within the bound can still plan a file
  // name the filesystem refuses — an uncaught `File name too long` from the
  // overwrite probe below. Checked against the schematic's own relative paths,
  // so a long `--dir` is not mistaken for the name, and before `--dry-run`, so
  // the dry run never prints a plan the real run could not carry out.
  const overlong = overlongComponent(generated.map((file) => file.path));
  if (overlong !== undefined) {
    deps.error(
      `Cannot generate "${escapeName(name)}": the file name ${overlong} is over 255 bytes, ` +
        `the limit for one path component. Use a shorter name.`,
    );
    return EXIT_USAGE;
  }

  // X4-4/F2: adoption happens only when a barrel this command WRITES claims a file
  // the CLI did not write. A claim into any other barrel is not an adoption — that
  // barrel does not change — so the scan's candidates are filtered by the plan. A
  // custom schematic is excluded outright: a matching path says nothing about what
  // it wrote there, so the CLI cannot vouch that its barrel registers the file.
  const planned = new Set(generated.map((file) => file.path));
  const adoptions =
    customName === undefined ? scan.adopted.filter((claim) => planned.has(claim.barrel)) : [];

  const dryRun = args.flags['dry-run'] === true;
  if (!dryRun) {
    const existing = await findExisting(deps.fs, [
      ...files,
      ...(moduleSwitch?.moves ?? []).map((move) => ({
        path: joinPath(dir, move.to),
        contents: '',
      })),
    ]);
    if (existing.length > 0) {
      deps.error('Refusing to overwrite existing files:');
      for (const path of existing) deps.error(`  ${escapeName(path)}`);
      // A file setu regenerates, found without its marker: the project's own file.
      const owned = files.filter(
        (file) => file.ownedMarker !== undefined && existing.includes(file.path),
      );
      if (owned.some((file) => file.ownedMarker === MODULE_INDEX_MARKER))
        deps.error(
          "  A module index there is the project's own: it does not start with setu's CLI-owned marker line. Restore the marker line and run the command again, or write the file by hand and register it in that index yourself.",
        );
      if (owned.some((file) => file.ownedMarker === MESSAGING_BARREL_MARKER))
        deps.error(
          `  ${MESSAGING_BARREL} there is the project's own: it does not start with setu's marker line. Move your code to another file in src/messaging/ and run the command again.`,
        );
      if (
        owned.some(
          (file) =>
            file.ownedMarker !== MODULE_INDEX_MARKER &&
            file.ownedMarker !== MESSAGING_BARREL_MARKER,
        )
      )
        deps.error(
          '  A test support file there is the project\'s own: not a plain text file starting with setu\'s "Regenerated by setu" line. Rename or remove it to let setu write its helper.',
        );
      return EXIT_ERROR;
    }
  }

  try {
    const formatted = await withRefreshedBriefs(
      deps.fs,
      dir,
      await formatForTarget(files, runtime, dir, deps.error, undefined, deps),
    );
    renderEditWarnings(
      diagnosis.rewriteLosses,
      dir,
      formatted.map((file) => file.path),
      deps.error,
    );
    if (dryRun) {
      // A move onto an existing file is refused by the real run, so the dry run says so.
      const blocked = new Set(
        await findExisting(
          deps.fs,
          (moduleSwitch?.moves ?? []).map((move) => ({
            path: joinPath(dir, move.to),
            contents: '',
          })),
        ),
      );
      for (const move of moduleSwitch?.moves ?? [])
        if (!blocked.has(joinPath(dir, move.to)))
          deps.log(`would move ${escapeName(move.from)} -> ${escapeName(move.to)}`);
      for (const path of moduleSwitch?.removes ?? []) deps.log(`would remove ${escapeName(path)}`);
      for (const path of blocked) deps.error(`WOULD REFUSE: ${escapeName(path)} already exists`);
      const planned = await reportDryRunPlan(deps, formatted, dir);
      const code = blocked.size > 0 ? EXIT_ERROR : planned;
      reportAdoptions(adoptions, 'Would adopt', deps.error);
      renderGenerateFindings(
        moduleSwitch?.writes.some((file) => file.path === 'setu.config.ts') === true
          ? withoutRegistrationWiring(diagnosis)
          : diagnosis,
        deps.error,
        {
          dryRun: true,
          generated: generated.map((file) => file.path),
          ...(module === undefined ? {} : { module }),
        },
      );
      return code;
    }
    const write = (fs: IFileSystem): ReturnType<typeof writeFiles> =>
      writeFiles(
        fs,
        formatted,
        deps.interrupt === undefined ? { root: dir } : { root: dir, signal: deps.interrupt },
      );
    const outcomes =
      moduleSwitch === undefined
        ? await write(deps.fs)
        : await applyModuleSwitch(
            deps,
            dir,
            {
              ...moduleSwitch,
              moves: await formattedMoves(moduleSwitch.moves, runtime, dir, deps),
            },
            write,
          );
    for (const outcome of outcomes) deps.log(`${outcome.outcome} ${escapeName(outcome.path)}`);
    if (schematicName === 'schema') {
      const file = generated.find((entry) => entry.path.endsWith('.schemas.ts'))!;
      deps.log(
        `Bind ${file.path}: ${mode === 'class-based' ? `@ValidateBody(${names.pascal})` : `const body = validateBody(${names.pascal}); use body as route middleware and read body.value(ctx)`}.`,
      );
    }
    if (schematicName === 'middleware')
      deps.log(
        `${MIDDLEWARE_SEAM_NOTE} For one route or page (pagePolicies), run ${cliInvocation(runtime)} generate policy${at} <name>.`,
      );
    if (service?.broker !== undefined && runtime !== 'cloudflare-workers')
      deps.log(
        brokerSetupNote(
          service.broker,
          schematicName === 'responder' ? 'responder' : 'subscription',
          names.kebab,
          service.name,
        ),
      );
    if (schematicName === 'job' && !installed.has('queue-plugin')) {
      // The same runtime restriction `add queue` would refuse with: a hint that
      // names a command the project's runtime cannot run is a dead end.
      const restriction = RUNTIME_RESTRICTIONS.get('queue-plugin');
      deps.log(
        restriction !== undefined && !restriction.runtimes.includes(runtime)
          ? `@setu-ts/queue-plugin is not available on a ${runtime} project: ${restriction.reason}.`
          : `Install the queue: ${cliInvocation(runtime)} add queue${at}`,
      );
    }
    if (!installed.has('testing') && (await importsTestHelpers(deps.fs, dir, files, outcomes))) {
      deps.log(
        `Install the test helpers the generated tests import: ${cliInvocation(runtime)} add testing${at}`,
      );
    }
    if (schematicName === 'module' && args.flags['page'] === true)
      deps.log(
        `Add { to: '/${names.kebab}', label: '${names.pascal}' } to APP_NAV in app/lib/nav-utils.ts to link the page.`,
      );
    await reportAgentsHint(deps, dir, runtime, at);
    if (schematicName === 'migration' && customName === undefined) {
      deps.log(
        `Add readiness: { migrations: MIGRATION_NAMES } from ./src/migrations/index.ts to DatabasePlugin(...) and create the setu_migrations table: ${siteUrl('docs/database-errors-health/#migrations-and-readiness')}`,
      );
    }
    if (installed.has('validation-plugin') && ['module', 'schema'].includes(schematicName)) {
      let hasZod = false;
      for (const manifest of project.manifests) {
        const read = await readJsonManifest(deps.fs, manifest.path);
        if (read.kind !== 'ok' || typeof read.value !== 'object' || read.value === null) continue;
        for (const field of ['imports', 'dependencies', 'devDependencies']) {
          const entries = (read.value as Record<string, unknown>)[field];
          if (typeof entries === 'object' && entries !== null && Object.hasOwn(entries, 'zod'))
            hasZod = true;
        }
      }
      if (!hasZod) {
        const manager = await detectPackageManager(deps.fs, dir);
        const where = dirFlag === undefined ? '' : ` in ${escapeName(dirFlag)}`;
        deps.log(`Install Zod${where}: ${installCommand(runtime, manager, ['zod@^4.6.6'])}`);
      }
    }
    // After the write, so a refused or failed run never reports a claim it did not
    // make. Reported once — the next scan finds the file in the barrel — because the
    // alternative, a provenance marker in the artifact, would un-wire every artifact
    // in every project generated before this release.
    reportAdoptions(adoptions, 'Adopted', deps.error);
    // The barrel is managed and now lists the artifact, but the developer's config
    // may never have consumed it — an inline project generated before the seam
    // existed, or a starter-composed one whose decorators arm was never filled in.
    // The CLI cannot edit that config (M101g), so it prints the exact line instead
    // of letting the file appear wired when nothing registers it.
    // The switch rewrote the config's registration lines, so the wiring read
    // before the write is stale: read the project again.
    const currentDiagnosis =
      moduleSwitch === undefined ? diagnosis : await diagnoseProject(deps.fs, dir, installed);
    if (refuseParseTimeout(currentDiagnosis, deps.error)) return EXIT_ERROR;
    renderGenerateFindings(currentDiagnosis, deps.error, {
      generated: generated.map((file) => file.path),
      ...(module === undefined ? {} : { module }),
    });
    // Only a `--module` run asks whether the module is active; a run that wrote
    // the activation barrel is covered by the wiring projection above, so the two
    // never print for the same run.
    if (declarationAdvice !== undefined) deps.log(declarationAdvice);
    if (module !== undefined && mode === 'class-based' && schematicName === 'service') {
      deps.log(`Inject it with @Inject('${serviceSeamToken(`${module}.${names.kebab}`)}').`);
    }
  } catch (cause) {
    const interrupted = interruptionMessage(cause);
    if (interrupted !== undefined) {
      deps.error(interrupted);
      return EXIT_INTERRUPTED;
    }
    deps.error(`${dryRun ? 'Cannot plan' : 'Failed to write'}: ${failureText(cause)}`);
    return EXIT_ERROR;
  }

  return EXIT_OK;
}

/**
 * Whether a file this run leaves on disk imports `@setu-ts/testing`. A file the
 * run kept as it was (an application-owned `test/support/app.ts`) is judged by
 * what is on disk, not by the text the schematic planned for it.
 */
async function importsTestHelpers(
  fs: IFileSystem,
  dir: string,
  files: readonly GeneratedFile[],
  outcomes: Awaited<ReturnType<typeof writeFiles>>,
): Promise<boolean> {
  const kept = new Set(
    outcomes.filter((entry) => entry.outcome === 'unchanged').map((entry) => entry.path),
  );
  for (const file of files) {
    if (!file.contents.includes('@setu-ts/testing')) continue;
    if (!kept.has(file.path)) return true;
    const read = await readBarrel(fs, dir, file.path);
    if (read.kind === 'source' && read.source.includes('@setu-ts/testing')) return true;
  }
  return false;
}

/**
 * Reports each file a generated barrel claimed that the CLI did not write.
 *
 * @param adoptions - The claims into barrels this command writes
 * @param verb - `Adopted`, or `Would adopt` for a dry run
 * @param error - The command's error channel
 */
function reportAdoptions(
  adoptions: readonly AdoptedArtifact[],
  verb: 'Adopted' | 'Would adopt',
  error: (message: string) => void,
): void {
  for (const claim of adoptions) {
    error(
      `${verb} ${escapeName(claim.path)} into ${escapeName(claim.barrel)}: it matches this ` +
        `family's naming convention, so the generated barrel registers it.`,
    );
    error(`  Remove any manual registration of it, or rename the file.`);
  }
}

/**
 * The declaration array a class generated into a class-based module joins.
 *
 * `g route` writes a function controller, which the module's managed index
 * registers instead, so it has no declaration entry.
 *
 * @param schematicName - The schematic being run
 * @param names - The artifact's derived names
 * @returns The property, class and import specifier, or undefined
 */
function moduleDeclarationTarget(
  schematicName: string,
  names: DerivedNames,
): { property: ModuleDeclarationProperty; symbol: string; specifier: string } | undefined {
  if (schematicName === 'service')
    return {
      property: 'providers',
      symbol: `${names.pascal}Service`,
      specifier: `./${names.kebab}.service.ts`,
    };
  if (schematicName === 'controller' || schematicName === 'sse')
    return {
      property: 'controllers',
      symbol: `${names.pascal}Controller`,
      specifier: `./${names.kebab}.controller.ts`,
    };
  return undefined;
}

/** Schematics whose artifact lives in `src/controllers`/`src/services` or in a module. */
const PLACED_SCHEMATICS: readonly string[] = ['controller', 'route', 'service', 'sse'];

/**
 * Formats each moved file whose imports were rewritten, when it matched the
 * project's formatter before the move. A longer specifier can pass the line width.
 *
 * @param moves - The planned moves
 * @param runtime - The project's runtime target
 * @param dir - The project root
 * @param deps - The command's dependencies
 * @returns The moves, in order
 */
async function formattedMoves(
  moves: readonly IModuleSwitchMove[],
  runtime: TargetRuntime,
  dir: string,
  deps: GenerateDependencies,
): Promise<readonly IModuleSwitchMove[]> {
  const rewritten = moves.filter(
    (move): move is IModuleSwitchMove & { readonly contents: string } =>
      typeof move.contents === 'string' && move.original !== undefined,
  );
  const formatted = await formatForTarget(
    rewritten.map((move) => ({
      path: joinPath(dir, move.to),
      contents: move.contents,
      original: move.original!,
    })),
    runtime,
    dir,
    deps.error,
    undefined,
    deps,
  );
  const contents = new Map(formatted.map((file) => [file.path, file.contents]));
  return moves.map((move) => ({
    ...move,
    contents: contents.get(joinPath(dir, move.to)) ?? move.contents,
  }));
}

/**
 * Applies the flat-to-modular switch and the module's files as one transaction:
 * a failure anywhere restores every moved, removed and written file.
 *
 * @param deps - The command's filesystem, interrupt and log
 * @param dir - The project root
 * @param plan - The planned switch
 * @param write - Writes the module's files through the journaled filesystem
 * @returns The write outcomes
 */
async function applyModuleSwitch(
  deps: GenerateDependencies,
  dir: string,
  plan: IModuleSwitch,
  write: (fs: IFileSystem) => ReturnType<typeof writeFiles>,
): ReturnType<typeof writeFiles> {
  const encoder = new TextEncoder();
  // Reported only once everything is written: a failure restores every move.
  const done: string[] = [];
  const outcomes = await withFileTransaction(
    deps.fs,
    async (fs) => {
      for (const move of plan.moves) {
        const to = joinPath(dir, move.to);
        await fs.mkdir(to.slice(0, to.lastIndexOf('/')), { recursive: true });
        try {
          await fs.writeFile(
            to,
            typeof move.contents === 'string' ? encoder.encode(move.contents) : move.contents,
          );
        } catch (cause) {
          // A full disk reports no path of its own: name the file being moved.
          throw withFailedPath(cause, to);
        }
        await fs.rm(joinPath(dir, move.from));
        done.push(`moved ${escapeName(move.from)} -> ${escapeName(move.to)}`);
      }
      for (const path of plan.removes) {
        await fs.rm(joinPath(dir, path));
        done.push(`removed ${escapeName(path)}`);
      }
      await pruneAdoptedDirectories(fs, dir, plan.prune);
      if (plan.exampleAdopted)
        done.push(
          "moved the scaffold's untouched greeting example into the module; its routes keep their URLs",
        );
      return await write(fs);
    },
    deps.interrupt,
  );
  for (const line of done) deps.log(line);
  return outcomes;
}

/**
 * Drops the registration-line wiring findings a planned config switch resolves,
 * so a dry run does not report lines the real run would write.
 *
 * @param diagnosis - The diagnosis read before the switch
 * @returns The diagnosis without those findings
 */
function withoutRegistrationWiring(diagnosis: ProjectDiagnosis): ProjectDiagnosis {
  const switched = (finding: ProjectDiagnosis['findings'][number]): boolean =>
    finding.kind === 'unwired' &&
    ['src/modules/index.ts', 'src/controllers/index.ts', 'src/services/index.ts'].includes(
      finding.barrel,
    );
  return {
    ...diagnosis,
    findings: diagnosis.findings.filter((finding) => !switched(finding)),
    generateWiring: diagnosis.generateWiring.filter((finding) => !switched(finding)),
    moduleWiring: diagnosis.moduleWiring.filter((finding) => !switched(finding)),
  };
}

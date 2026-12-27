/** Creates the encrypted credentials file `setu credentials init` writes. @module */
import { failureMessage } from '../utils/filesystem-errors.ts';
import type { IFileSystem } from '@setu-ts/common';
import { generateCredentialsKey, sealCredentials } from '@setu-ts/secrets-plugin';
import type { ParsedArgs } from '../args.ts';
import { isAbsolute } from 'node:path';
import { stringFlag } from '../args.ts';
import { CONFIG_MODULE, EXIT_ERROR, EXIT_INTERRUPTED, EXIT_OK, EXIT_USAGE } from '../constants.ts';
import { detectProject } from '../utils/project-detector.ts';
import { runWithProjectLock, type IProjectLockDependencies } from '../utils/project-lock.ts';
import {
  assertInsideProject,
  type GeneratedFile,
  joinPath,
  preflightWrites,
  readExistingText,
  reportDryRunPlan,
  resolveDir,
  withFileTransaction,
  writeFiles,
  type ICliFileSystem,
} from '../utils/file-writer.ts';
import { interruptionMessage, throwIfInterrupted } from '../utils/interruption.ts';
import { escapeName } from '../utils/names.ts';
import { detectTargetRuntime } from '../utils/runtime-detector.ts';
import {
  planAddEnvVariable,
  planMemberEnvFileRecord,
  planSecretEnvFileGuards,
  readProjectText,
  resolveEnvFile,
} from '../utils/env-planning.ts';
import { assignedEnvValue } from '../utils/env-assignment.ts';
import { isCoveredDotenvName } from '../templates/env-file.ts';
import { workspaceManifestRefusal, workspaceMemberOf } from '../app-loader.ts';
import type { EnvVariable } from '../templates/registry.ts';

/** The credentials file `--file` defaults to, relative to the project directory. */
const DEFAULT_FILE = 'config/credentials.json';

/** The environment variable the key is stored as unless `--key-name` says otherwise. */
const DEFAULT_KEY_NAME = 'SETU_CREDENTIALS_KEY';

/** The grammar an environment-variable name must match: `^[A-Z_][A-Z0-9_]*$`. */
const KEY_NAME = /^[A-Z_][A-Z0-9_]*$/;

/** The dotenv row's description, written above the key in the local and example files. */
const KEY_DESCRIPTION =
  'The key that opens the encrypted credentials file; never commit it and never copy it into an image.';

/** The usage line `--help` and every subcommand refusal print. */
const USAGE =
  'Usage: setu credentials init [--file <path>] [--key-name <name>] [--dir <path>] [--dry-run]';

/**
 * The dotenv row the key lands in, built once for the real run and the plan
 * alike so the two cannot describe different rows.
 *
 * @param keyName - The environment variable the key is stored as
 * @returns The variable's row
 */
function keyVariable(keyName: string): EnvVariable {
  return { name: keyName, description: KEY_DESCRIPTION, generated: 'secret' };
}

/**
 * The refusal an existing target gets, from the early check and from the
 * writer's outcome alike: never overwritten, its values changed with the
 * secrets-plugin README's editing script, or the file deleted and recreated
 * when its key is lost.
 *
 * @param file - The target as the invocation names it
 * @returns The message for the error sink
 */
function alreadyExists(file: string): string {
  return (
    `${escapeName(file)} already exists; \`setu credentials init\` never overwrites it. ` +
    'Change its values with the editing script in the secrets-plugin README, or, if you no ' +
    'longer have its key, delete the file and run this again (its values cannot be recovered ' +
    'without the key).'
  );
}

/**
 * The `SecretsPlugin` registration line printed with the key. It names the
 * `credentials-file` provider (the plugin's default is `env`, which ignores
 * `credentialsFile`); the key's variable names itself only when it is not the
 * default `SETU_CREDENTIALS_KEY`.
 *
 * @param file - The target as the invocation names it
 * @param keyName - The environment variable the key is stored as
 * @returns The message for the log sink
 */
function registrationLine(file: string, keyName: string): string {
  // JSON string literals are valid TypeScript string literals, so a quote or a
  // backslash in the path cannot end the literal or change what it names.
  const path = escapeName(JSON.stringify(file));
  const options =
    keyName === DEFAULT_KEY_NAME
      ? `path: ${path}`
      : `path: ${path}, keyName: ${JSON.stringify(keyName)}`;
  return (
    `Register it with SecretsPlugin({ provider: 'credentials-file', ` +
    `options: { credentialsFile: { ${options} } } }).`
  );
}

/**
 * External effects and the output sinks `setu credentials init` writes through,
 * plus the project lock's liveness probe.
 */
export interface ICredentialsCommandDependencies extends IProjectLockDependencies {
  /** The filesystem every read and write goes through. */
  readonly fs: IFileSystem;
  /** The working directory relative paths resolve against (absolute). */
  readonly cwd: string;
  /** Writes a line of normal output. */
  readonly log: (line: string) => void;
  /** Writes a line of error output. */
  readonly error: (line: string) => void;
  /** Cooperative interruption signal supplied by the process boundary. */
  readonly interrupt?: AbortSignal;
}

/**
 * Runs `setu credentials init`: creates one encrypted credentials file for
 * `SecretsPlugin({ provider: 'credentials-file' })` under the project lock,
 * through the same write chokepoint every command uses. The key is generated in
 * this process. When the project loads a dotenv file it is written there — a
 * file this command creates is owner-only (0600), an existing one keeps its
 * mode — listed in `.gitignore`, and never printed — beside the empty row its
 * committed example carries. That file is never `.env.test`, which is committed; a
 * project that loads no other (a Deno one whose configuration declares no
 * `envFilePath`, or one that lists only `.env.test`), or whose
 * `envFilePath` the reader cannot prove (a computed value, for example), gets the
 * key printed exactly once, only when this run created the file. The
 * declaration is read from the parsed syntax tree by `envFileDeclaration`, and
 * a form it cannot prove is never guessed at — the key is printed instead of
 * written where the application may not load it. In a workspace member whose
 * dotenv file is a custom name the generated `.env`/`.env.*` rules miss, the path is
 * recorded in `setu.workspace.json` so the root `.dockerignore` lists it. An
 * existing target is refused, never overwritten, so values change only through
 * the editing script in the secrets-plugin README — or, when the key is lost, by
 * deleting the file and running this again.
 *
 * @param args - Parsed arguments after the verb
 * @param deps - Filesystem, output sinks and the lock's liveness probe
 * @returns 0 for success, 1 for a refusal or failure, 2 for usage, and 130 (SIGINT), 143 (SIGTERM) or 129 (SIGHUP) for interruption
 */
export async function runCredentialsCommand(
  args: ParsedArgs,
  deps: ICredentialsCommandDependencies,
): Promise<number> {
  if (args.flags.help === true || args.flags.h === true) {
    deps.log(USAGE);
    deps.log('  --file <path>      Credentials file to create (default config/credentials.json)');
    deps.log(
      '  --key-name <name>  Environment variable the key is stored as (default SETU_CREDENTIALS_KEY)',
    );
    deps.log('  --dir <path>       Target project instead of the CWD');
    deps.log('  --dry-run          Print the write plan, write nothing');
    return EXIT_OK;
  }
  if (args.positionals[0] !== 'init') {
    deps.error(USAGE);
    return EXIT_USAGE;
  }
  for (const name of ['file', 'key-name', 'dir']) {
    if (
      args.flags[name] !== undefined &&
      (typeof args.flags[name] !== 'string' || args.flags[name] === '')
    ) {
      deps.error(`Option --${name} requires a value.`);
      return EXIT_USAGE;
    }
  }
  const keyName = stringFlag(args.flags, 'key-name') ?? DEFAULT_KEY_NAME;
  if (!KEY_NAME.test(keyName)) {
    deps.error(
      'Option --key-name must be an environment-variable name: upper-case letters, digits and underscores, starting with a letter or an underscore.',
    );
    return EXIT_USAGE;
  }
  const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  const file = stringFlag(args.flags, 'file') ?? DEFAULT_FILE;
  const target = resolveDir(dir, file);
  try {
    await assertInsideProject(deps.fs, dir, target);
  } catch (cause) {
    deps.error(cause instanceof Error ? cause.message : String(cause));
    return EXIT_USAGE;
  }
  // The dry run stays outside the lock, as `sync` and `generate` keep theirs out
  // of it; every usage refusal above has already returned, so a held lock cannot
  // turn one into a contention refusal.
  return await runWithProjectLock(deps, dir, args.flags['dry-run'] !== true, 'credentials', () =>
    credentialsUnlocked(args, deps),
  );
}

/**
 * Detects the project, checks the target and writes, inside the caller's single
 * lock acquisition.
 *
 * @param args - Parsed arguments after the verb
 * @param deps - Filesystem and output sinks
 * @returns The exit code
 */
async function credentialsUnlocked(
  args: ParsedArgs,
  deps: ICredentialsCommandDependencies,
): Promise<number> {
  const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  const file = stringFlag(args.flags, 'file') ?? DEFAULT_FILE;
  const target = resolveDir(dir, file);
  const keyName = stringFlag(args.flags, 'key-name') ?? DEFAULT_KEY_NAME;
  try {
    throwIfInterrupted(deps.interrupt);
    const project = await detectProject(deps.fs, dir);
    if (project.kind === 'none') {
      deps.error(
        `${escapeName(dir)} holds no deno.json, deno.jsonc or package.json — run this inside a project, or pass --dir.`,
      );
      return EXIT_ERROR;
    }
    if (project.kind === 'unreadable') {
      deps.error(`Cannot read ${escapeName(project.path)}: ${escapeName(project.reason)}`);
      return EXIT_ERROR;
    }
    if (project.kind === 'workspace-root') {
      deps.error('Run `setu credentials init` in a member, or pass `--dir <member>`.');
      return EXIT_ERROR;
    }
    // A member whose manifest above cannot be read is not a standalone project.
    // Writing the key there would record nothing and leave the root
    // `.dockerignore` without the custom path, so an image would copy the key.
    const manifestRefusal = await workspaceManifestRefusal(deps.fs, dir);
    if (manifestRefusal !== undefined) {
      deps.error(manifestRefusal);
      return EXIT_ERROR;
    }
    const existing = await readExistingText(deps.fs, target);
    if (existing !== undefined) {
      deps.error(alreadyExists(file));
      return EXIT_ERROR;
    }
    if ((deps.fs as ICliFileSystem).createNewFile === undefined) {
      // Without an exclusive create the write would check, then replace: a file
      // another program created in between would be lost to a key nobody holds.
      // Checked before the dry run, so the plan never promises a write.
      deps.error(
        '`setu credentials init` needs a file system with `createNewFile` (the `setu` command ' +
          'provides one); this one cannot create a file exclusively.',
      );
      return EXIT_ERROR;
    }
    // The key belongs in the dotenv file `setu add auth` writes
    // JWT_SECRET into, when the project loads one. The resolution is the one
    // that planner uses, so the two commands never disagree about where a
    // generated secret goes — and a project that loads none keeps printing it.
    const runtime = await detectTargetRuntime(deps.fs, dir);
    const config = await readProjectText(deps, joinPath(dir, CONFIG_MODULE), CONFIG_MODULE);
    if (config === null) return EXIT_ERROR;
    const envFile = await resolveEnvFile(runtime, config ?? undefined);
    // A workspace member with a custom dotenv name needs that name in the
    // manifest: the root `.dockerignore` is rendered from it, and the generated
    // `.env`/`.env.*` rules cannot cover a name they do not match.
    const workspace = await workspaceMemberOf(deps.fs, dir);
    const memberEnvFile =
      workspace !== undefined &&
      envFile !== undefined &&
      !isCoveredDotenvName(envFile.split('/').at(-1) ?? '')
        ? envFile
        : undefined;
    // Whether the dotenv file was already there: a file Git may already track
    // gets the untrack hint beside the entry added for it.
    let envExisted = false;
    if (envFile !== undefined) {
      const text = await readProjectText(deps, joinPath(dir, envFile), envFile);
      if (text === null) return EXIT_ERROR;
      envExisted = text !== undefined;
      // A file that already assigns the variable — commented out included —
      // keeps the value it holds: this command writes a NEW key, and a key that
      // opens nothing is worse than no key at all.
      if (assignedEnvValue(text ?? '', keyName) !== undefined) {
        deps.error(
          `${escapeName(keyName)} is already assigned in ${escapeName(envFile)}; ` +
            '`setu credentials init` never overwrites it. Remove that line, or run ' +
            'this again with --key-name <name>.',
        );
        return EXIT_ERROR;
      }
    }
    if (args.flags['dry-run'] === true) {
      // The plan prints paths only: the key and the sealed file belong to the
      // real run, which is the only run that generates them. The dotenv pair is
      // planned with an empty value through the same planner the real run uses,
      // so a file the real run leaves untouched — an example that already
      // assigns the key — is never listed.
      const planned: GeneratedFile[] = [{ path: target, contents: '', createOnly: true }];
      let workspaceRows: readonly GeneratedFile[] = [];
      if (envFile !== undefined) {
        const rows: GeneratedFile[] = [];
        const dotenv = await planAddEnvVariable(
          deps,
          dir,
          runtime,
          config ?? undefined,
          rows,
          keyVariable(keyName),
          '',
        );
        if (!dotenv.ok) return EXIT_ERROR;
        planned.push(...rows);
        const guards = await planSecretEnvFileGuards(
          deps,
          dir,
          planned,
          envFile,
          keyName,
          envExisted,
        );
        if (!guards.ok) return EXIT_ERROR;
        if (memberEnvFile !== undefined && workspace !== undefined) {
          // The manifest and the root container files are updates of existing
          // files, reported like the other rows; the plan writes none of them.
          const record = await planMemberEnvFileRecord(deps, workspace, memberEnvFile);
          if (!record.ok) return EXIT_ERROR;
          workspaceRows = [
            ...(record.manifestEdit === undefined ? [] : [record.manifestEdit]),
            ...record.files,
          ];
        }
      }
      // Every row but the sealed file edits a file the project may already
      // have, as the real run does: managed, so an existing `.env` or
      // `.gitignore` is an update to report, not a collision to refuse. The
      // guards' "Added" lines belong to a real write, so none is printed here.
      // The writer's own containment check runs first, so a plan the real run
      // refuses (a dotenv path through a symbolic link) is refused here too;
      // the workspace rows live above the member, under the workspace root.
      const rows = planned.map((row) => (row.path === target ? row : { ...row, managed: true }));
      await preflightWrites(deps.fs, rows, dir);
      if (workspaceRows.length > 0)
        await preflightWrites(deps.fs, workspaceRows, workspace?.root ?? dir);
      return await reportDryRunPlan(deps, [
        ...rows,
        ...workspaceRows.map((row) => ({ ...row, managed: true })),
      ]);
    }
    const randomBytes = (length: number): Uint8Array =>
      crypto.getRandomValues(new Uint8Array(length));
    const key = generateCredentialsKey({ randomBytes });
    const contents = await sealCredentials(crypto.subtle, key, {}, randomBytes);
    throwIfInterrupted(deps.interrupt);
    const edits: GeneratedFile[] = [];
    let notices: readonly string[] = [];
    let workspaceEdits: readonly GeneratedFile[] = [];
    if (envFile !== undefined) {
      const planned = await planAddEnvVariable(
        deps,
        dir,
        runtime,
        config ?? undefined,
        edits,
        keyVariable(keyName),
        key,
      );
      if (!planned.ok) return EXIT_ERROR;
      // The dotenv file holds a secret, so it gets the safeguards `setu add auth`
      // gives the file its signing secrets live in: the .gitignore entry with its
      // line and untrack hint, and the .dockerignore row. Their lines are printed
      // only once the write below has succeeded.
      const guards = await planSecretEnvFileGuards(deps, dir, edits, envFile, keyName, envExisted);
      if (!guards.ok) return EXIT_ERROR;
      notices = guards.notices;
      // A custom name in a workspace member is recorded so the managed root
      // `.dockerignore` lists it: the generated `.env`/`.env.*` rules miss it,
      // and the image would otherwise copy the key beside the sealed file.
      if (memberEnvFile !== undefined && workspace !== undefined) {
        const record = await planMemberEnvFileRecord(deps, workspace, memberEnvFile);
        if (!record.ok) return EXIT_ERROR;
        workspaceEdits = [
          ...(record.manifestEdit === undefined ? [] : [record.manifestEdit]),
          ...record.files,
        ];
      }
    }
    // The write is an exclusive create, not a check-then-write: the kernel
    // publishes the file only where nothing exists, so a file that appears at
    // any point — before the check above or between the check and the write —
    // is kept and refused, never replaced. Other setu commands are kept out by
    // the project lock. The sealed file, the dotenv rows and every workspace
    // edit are ONE transaction: a failure between them leaves none behind. The
    // workspace files live above the member directory, so they are written
    // under the workspace root's containment check.
    const writeOptions =
      deps.interrupt === undefined ? { root: dir } : { root: dir, signal: deps.interrupt };
    const workspaceRoot = workspace?.root ?? dir;
    const workspaceWriteOptions =
      deps.interrupt === undefined
        ? { root: workspaceRoot }
        : { root: workspaceRoot, signal: deps.interrupt };
    const created = await withFileTransaction(
      deps.fs,
      async (fs) => {
        const [sealed] = await writeFiles(
          fs,
          [{ path: target, contents, createOnly: true }],
          writeOptions,
        );
        // The key is written only once the sealed file exists: a target another
        // program created in between is kept and refused, and a key in the
        // dotenv file would open nothing.
        if (sealed.outcome !== 'created') return false;
        if (edits.length > 0) await writeFiles(fs, edits, writeOptions);
        if (workspaceEdits.length > 0) await writeFiles(fs, workspaceEdits, workspaceWriteOptions);
        return true;
      },
      deps.interrupt,
    );
    if (!created) {
      deps.error(alreadyExists(file));
      return EXIT_ERROR;
    }
    for (const notice of notices) deps.log(notice);
    if (envFile !== undefined) {
      // The key is in the ignored dotenv file the app already loads,
      // so it is never printed: production still sets it in its own secret store.
      deps.log(
        `Wrote ${escapeName(keyName)} to ${escapeName(envFile)}; set it in your production ` +
          'secret store too.',
      );
    } else {
      deps.log(key);
      deps.log(
        `Store this key as ${escapeName(keyName)} in your secret store and export it before ` +
          `starting the app; it is the only way to open ${escapeName(file)}. It was not written anywhere.`,
      );
    }
    deps.log(registrationLine(file, keyName));
    if (stringFlag(args.flags, 'dir') !== undefined && !isAbsolute(file)) {
      // The provider resolves the path against the process's working directory.
      deps.log(`The path is relative to ${escapeName(dir)}: start the application from there.`);
    }
    return EXIT_OK;
  } catch (cause) {
    const interrupted = interruptionMessage(cause);
    deps.error(interrupted ?? failureMessage(cause));
    return interrupted === undefined ? EXIT_ERROR : EXIT_INTERRUPTED;
  }
}

/** Stores one value in the encrypted credentials file: `setu credentials set`. @module */
import { parseEnv } from 'node:util';
import { openCredentials, sealCredentials } from '@setu-ts/secrets-plugin';
import type { ParsedArgs } from '../args.ts';
import { stringFlag } from '../args.ts';
import { EXIT_ERROR, EXIT_INTERRUPTED, EXIT_OK, EXIT_USAGE } from '../constants.ts';
import {
  joinPath,
  preflightWrites,
  readExistingText,
  reportDryRunPlan,
  resolveDir,
  writeFiles,
} from '../utils/file-writer.ts';
import { failureMessage } from '../utils/filesystem-errors.ts';
import { interruptionMessage, throwIfInterrupted } from '../utils/interruption.ts';
import { escapeName } from '../utils/names.ts';
import { loadProjectDotenv } from '../utils/project-dotenv.ts';
import { runWithProjectLock } from '../utils/project-lock.ts';
import { detectTargetRuntime } from '../utils/runtime-detector.ts';
import type { ICredentialsCommandDependencies } from './credentials.ts';

/** The usage line of `setu credentials set`. */
export const SET_USAGE =
  'Usage: setu credentials set <NAME> [--file <path>] [--key-name <name>] [--dir <path>] [--dry-run]';

/** Where one run reads and writes, resolved by `runCredentialsCommand`. */
interface ICredentialsSetTarget {
  /** The project directory (absolute). */
  readonly dir: string;
  /** The credentials file as the invocation names it. */
  readonly file: string;
  /** The credentials file (absolute). */
  readonly target: string;
  /** The environment variable that holds the key. */
  readonly keyName: string;
}

/**
 * Reads the file's key: the shell first, then the dotenv files the project loads, or
 * `.dev.vars` on Workers.
 *
 * The values are read into a copy, so this process's environment never gains them.
 *
 * @param deps - Filesystem, environment and output sinks
 * @param at - The resolved target
 * @returns The key, or `undefined` when neither place holds one
 */
async function readKey(
  deps: ICredentialsCommandDependencies,
  at: ICredentialsSetTarget,
): Promise<string | undefined> {
  const env: Record<string, string | undefined> = { ...(deps.env ?? process.env) };
  if (env[at.keyName]) return env[at.keyName];
  if ((await detectTargetRuntime(deps.fs, at.dir)) === 'cloudflare-workers') {
    const text = await readExistingText(deps.fs, joinPath(at.dir, '.dev.vars'));
    return text === undefined ? undefined : parseEnv(text)[at.keyName] || undefined;
  }
  // An empty shell variable is no key, so the file may still supply one.
  delete env[at.keyName];
  await loadProjectDotenv({ fs: deps.fs, error: deps.error, env }, at.dir, undefined);
  return env[at.keyName] || undefined;
}

/**
 * Runs `setu credentials set <NAME>`: opens the credentials file with its key, stores one
 * value under the name and seals the file again under the project lock.
 *
 * The value is asked for without echo in a terminal and read from standard input otherwise.
 * It is never an argument, because a shell keeps those in its history, and it is never
 * printed or written unencrypted.
 *
 * @param args - Parsed arguments after the verb, `set` first
 * @param deps - Filesystem, environment, the hidden question and output sinks
 * @param at - The resolved target
 * @returns 0 for success, 1 for a refusal or failure, 2 for usage, 130 when interrupted
 */
export async function runCredentialsSet(
  args: ParsedArgs,
  deps: ICredentialsCommandDependencies,
  at: ICredentialsSetTarget,
): Promise<number> {
  const name = args.positionals[1];
  if (args.positionals.length > 2 || name?.includes('=') === true) {
    // The arguments are not repeated: one of them is probably the value.
    deps.error(
      'Give only the name. The value is asked for, or read from standard input, so it does not stay in your shell history.',
    );
    deps.error(SET_USAGE);
    return EXIT_USAGE;
  }
  if (name === undefined || name.trim() === '') {
    deps.error(SET_USAGE);
    return EXIT_USAGE;
  }
  const load = async (): Promise<
    | { readonly key: string; readonly text: string; readonly values: Record<string, string> }
    | undefined
  > => {
    const text = await readExistingText(deps.fs, at.target);
    if (text === undefined) {
      deps.error(
        `${escapeName(at.file)} does not exist. Create it with \`setu credentials init\` first.`,
      );
      return undefined;
    }
    const key = await readKey(deps, at);
    if (key === undefined) {
      deps.error(
        `${at.keyName} is not set in the shell or the project's dotenv file, so ${escapeName(at.file)} cannot be opened.`,
      );
      return undefined;
    }
    return { key, text, values: { ...(await openCredentials(crypto.subtle, key, text)) } };
  };
  const dryRun = args.flags['dry-run'] === true;
  try {
    // Opened before the question, so a wrong key is reported before a value is typed.
    if ((await load()) === undefined) return EXIT_ERROR;
    if (dryRun) {
      const rows = [{ path: at.target, contents: '', managed: true }];
      await preflightWrites(deps.fs, rows, at.dir);
      return await reportDryRunPlan(deps, rows);
    }
    if (deps.readSecret === undefined) {
      deps.error('No value was given: run this in a terminal, or pipe the value to it.');
      return EXIT_ERROR;
    }
    const value = await deps.readSecret(`Value for ${escapeName(name)} (hidden): `, deps.interrupt);
    throwIfInterrupted(deps.interrupt);
    if (value === null || value === '') {
      deps.error('No value was given, so nothing was changed.');
      return EXIT_ERROR;
    }
    return await runWithProjectLock(deps, at.dir, true, 'credentials', async () => {
      // Read again under the lock: another run may have stored a value meanwhile.
      const opened = await load();
      if (opened === undefined) return EXIT_ERROR;
      const replaced = Object.hasOwn(opened.values, name);
      const next = Object.fromEntries([...Object.entries(opened.values), [name, value]]);
      const contents = await sealCredentials(crypto.subtle, opened.key, next, (length) =>
        crypto.getRandomValues(new Uint8Array(length)),
      );
      await writeFiles(
        deps.fs,
        [{ path: at.target, contents, managed: true }],
        deps.interrupt === undefined ? { root: at.dir } : { root: at.dir, signal: deps.interrupt },
      );
      deps.log(
        `${replaced ? 'Replaced' : 'Added'} ${escapeName(name)} in ${escapeName(at.file)}. A running application reads it after a restart.`,
      );
      return EXIT_OK;
    });
  } catch (cause) {
    const interrupted = interruptionMessage(cause);
    deps.error(interrupted ?? failureMessage(cause));
    return interrupted === undefined ? EXIT_ERROR : EXIT_INTERRUPTED;
  }
}

/**
 * Resolves the key-name and file options `init` and `set` share.
 *
 * @param args - Parsed arguments after the verb
 * @param cwd - The working directory
 * @param defaults - The option defaults
 * @returns The resolved target
 */
export function credentialsTarget(
  args: ParsedArgs,
  cwd: string,
  defaults: { readonly file: string; readonly keyName: string },
): ICredentialsSetTarget {
  const dir = resolveDir(cwd, stringFlag(args.flags, 'dir'));
  const file = stringFlag(args.flags, 'file') ?? defaults.file;
  return {
    dir,
    file,
    target: resolveDir(dir, file),
    keyName: stringFlag(args.flags, 'key-name') ?? defaults.keyName,
  };
}

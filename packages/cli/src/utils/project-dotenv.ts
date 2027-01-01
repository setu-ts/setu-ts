/**
 * Loading the project's dotenv files before a plugin command, `setu client` or `setu types`
 * boots the application.
 *
 * The generated start scripts load the project's dotenv file alongside the app
 * (`--env-file-if-exists=<path>` from the configuration's `envFilePath`), but
 * plugin commands boot the application through `withStartedApp` without those
 * scripts, so a value kept in `.env` — the credentials-file key
 * `setu credentials init` writes there, for one — was missing from every
 * plugin command. This module reads those files before the config module is
 * imported, so the configuration and every plugin read the values from the
 * environment. On Node it uses the same parser and precedence as the start
 * scripts. On Bun it reads only the declared files or `.env`, and does not
 * apply the `.env.local`/`.env.<NODE_ENV>` loading or `${VAR}` expansion that
 * Bun's own start does.
 *
 * Which files are read is the configuration's own declaration, read from the
 * parsed syntax tree by `envFileDeclaration` — the same reader the scaffolding
 * uses, never a second parser:
 *
 * - a Cloudflare Workers project reads none: Wrangler owns `.dev.vars`, and
 *   the generated Workers start script carries no dotenv flag;
 * - a declared `envFilePath` reads every declared path, in the declared order;
 * - on Node, `.env` alone also reads `.env.local`, whose values win;
 * - a confirmed absence or no configuration text reads `.env` on Node
 *   and Bun and nothing on Deno, matching `resolveEnvFile`;
 * - a configuration the CLI's bounded reader cannot read as text (a symbolic
 *   link, a file over 1 MiB, bytes that are not UTF-8), or a declaration the
 *   reader cannot resolve (`unreadable`), reads nothing and
 *   says so once on stderr, naming the configuration's `envFilePath` — never a
 *   refusal of the command, which imports the configuration as before.
 *
 * The precedence rule is decided HERE, one rule on every runtime: each file is
 * parsed with `util.parseEnv` and a key is assigned only when the environment
 * does not already hold it, so the shell wins and, among the files, the first
 * to assign a key holds it — matching ConfigPlugin's "an earlier file
 * overrides a later one". The rule is never delegated to
 * `process.loadEnvFile`, which overwrites set variables and lets the last
 * file win on Deno while keeping them on Node and Bun.
 *
 * A declared file the project has not created is skipped, not refused: the
 * generated dotenv file is gitignored, so a fresh clone has none. A file the
 * bounded reader refuses as text — a symbolic link, a file over 1 MiB, bytes
 * that are not UTF-8 — is that file's refusal alone: one line names it, the
 * values it holds are not loaded, and the remaining declared files still
 * load, because `loadApp` imports the project as before. A declared path
 * whose real resolution leaves the project — through a linked directory, for
 * one — is refused before it is read, the same one line naming only the
 * declared path. A filesystem-level failure (an errno code — a permission
 * error, for one) is the environment's, and propagates, as it does everywhere
 * else.
 *
 * NOT exported from `src/index.ts`: internal command machinery, read by
 * [`commands/plugin-commands.ts`](../commands/plugin-commands.ts).
 *
 * @module
 */

import { parseEnv } from 'node:util';
import type { IFileSystem } from '@setu-ts/common';

import { configModulePath } from '../app-loader.ts';
import { envFileDeclaration } from '../diagnostics/env-declaration.ts';
import { isFileSystemFailure } from './filesystem-errors.ts';
import { escapeName } from './names.ts';
import {
  assertRealPathInside,
  joinPath,
  PathEscapesProjectError,
  readExistingText,
} from './file-writer.ts';
import { nodeDotenvFiles } from '../templates/env-file.ts';
import { detectTargetRuntime } from './runtime-detector.ts';

/** The seams the dotenv loader reads the project and writes the environment through. */
interface IProjectDotenvDependencies {
  /** The filesystem the configuration and the dotenv files are read through. */
  readonly fs: IFileSystem;
  /** Writes the one line an unreadable dotenv declaration produces. */
  readonly error: (message: string) => void;
  /**
   * The environment record the parsed values are assigned into. Defaults to
   * `process.env`; a test passes a plain object and asserts against it.
   */
  readonly env?: Record<string, string | undefined>;
}

/**
 * The one line a dotenv declaration the CLI cannot read produces — a
 * configuration text the bounded reader refuses, or a declaration that is not
 * literal paths. It names the declaration and the outcome, never a file's
 * contents.
 *
 * @param configPath - The configuration module's absolute path
 * @returns The line for stderr
 */
function cannotReadDeclaration(configPath: string): string {
  return (
    `Cannot read the envFilePath declaration from ${escapeName(configPath)}; ` +
    'no dotenv file was loaded.'
  );
}

/**
 * The one line a dotenv file the CLI cannot read produces — a symbolic link,
 * a file over 1 MiB, bytes that are not UTF-8. It names the file and the
 * outcome: never the file's contents, and never the reader's own refusal
 * text, which names the link's target.
 *
 * @param path - The dotenv file's absolute path
 * @returns The line for stderr
 */
function cannotReadDotenvFile(path: string): string {
  return `Cannot read the dotenv file ${escapeName(path)}; it was not loaded.`;
}

/**
 * Reads the project's dotenv files into the process environment.
 *
 * Called before the config module is imported, so the declaration read from
 * the configuration text and every value assigned reach the application. On
 * Node this is the same `parseEnv` grammar and precedence as the generated
 * start scripts; on Bun it reads only the declared files or `.env` and does
 * not apply `.env.local`/`.env.<NODE_ENV>` loading or `${VAR}` expansion. A
 * variable already set in the environment is never overwritten: the shell
 * wins, on every runtime.
 *
 * @param deps - Filesystem, error sink, and the environment the values land in
 * @param dir - The project root (absolute)
 * @param config - The `--config` override, when supplied
 * @returns Nothing: the values land in the environment record
 * @throws {RuntimeMarkerUnreadableError} When a runtime marker's metadata
 *   cannot be inspected, so the runtime — and with it which files are read —
 *   is unknown
 * @throws {Error} When a dotenv file cannot be read because the filesystem
 *   fails — an errno code, a permission error for one. A filesystem failure
 *   reading the configuration file (`--config`, or the project's own
 *   `setu.config.ts`) propagates the same way and refuses the command. A read
 *   the bounded reader refuses (a symbolic link, over 1 MiB, not UTF-8), or a
 *   declared path whose real resolution leaves the project, is reported once
 *   and that file is skipped, without refusing the command
 * @since 0.14.1
 */
export async function loadProjectDotenv(
  deps: IProjectDotenvDependencies,
  dir: string,
  config: string | undefined,
): Promise<void> {
  const runtime = await detectTargetRuntime(deps.fs, dir);
  // Wrangler owns `.dev.vars`, and the generated Workers start script carries
  // no dotenv flag, so a Workers project reads nothing here.
  if (runtime === 'cloudflare-workers') return;

  const configPath = configModulePath(dir, config);
  // `undefined` when the project has no configuration text at all: the same
  // fallback `resolveEnvFile` gives a configuration that declares none. A read
  // the bounded reader refuses (a symbolic link, over 1 MiB, not UTF-8) is NOT
  // a refusal of the command — `loadApp` imports the configuration as before —
  // so the declaration is reported unknown once and nothing is read. A
  // filesystem-level failure (an errno code, matched by code and never by
  // message text) is the environment's and propagates, as every other
  // filesystem failure does.
  let configText: string | undefined;
  try {
    configText = await readExistingText(deps.fs, configPath);
  } catch (cause) {
    if (isFileSystemFailure(cause)) throw cause;
    deps.error(cannotReadDeclaration(configPath));
    return;
  }
  const declared = configText === undefined ? undefined : await envFileDeclaration(configText);
  if (declared?.kind === 'unreadable') {
    deps.error(cannotReadDeclaration(configPath));
    return;
  }
  // The declared files in the declared order; otherwise `.env` on Node and
  // Bun, and nothing on Deno, whose generated projects declare no dotenv file
  // to fall back on. On Bun this reads only that file, not the `.env.local` or
  // `.env.<NODE_ENV>` files or `${VAR}` expansion Bun applies.
  const listed = declared?.kind === 'paths' ? declared.paths : runtime === 'deno' ? [] : ['.env'];
  // On Node `.env` alone brings `.env.local` with it, as in the start scripts.
  const files = runtime === 'node' ? nodeDotenvFiles(listed) : listed;

  const env = deps.env ?? process.env;
  for (const file of files) {
    const path = joinPath(dir, file);
    // A declared file the project has not created is skipped, not refused
    // (`readExistingText` answers `undefined` for absence): the dotenv file is
    // gitignored, so a fresh clone has none. A read the bounded reader refuses
    // (a symbolic link, over 1 MiB, not UTF-8) is that file's refusal alone —
    // one line names it, and the declared order continues with the next file —
    // because `loadApp` imports the project as before. Only the read itself is
    // classified this way: a filesystem-level failure (an errno code, matched
    // by code and never by message text) is the environment's and propagates,
    // as every other filesystem failure does.
    let text: string | undefined;
    try {
      // A declared path is contained BEFORE it is read: the bounded
      // regular-file reader refuses a link at the file itself, but a linked
      // DIRECTORY is the caller's containment check (`assertRealPathInside`,
      // the same real-path containment every other project read applies), so
      // a declared path whose real resolution leaves the project is refused
      // here rather than read from outside it. The refusal is that file's
      // alone — one line names the declared path, and the real path it
      // resolved to is never printed.
      await assertRealPathInside(deps.fs, dir, path);
      text = await readExistingText(deps.fs, path);
    } catch (cause) {
      // A filesystem failure while RESOLVING the declared path rides through
      // the containment refusal as its `cause` (`canonicalPath` wraps a
      // non-missing `realPath` failure — a directory without search
      // permission, EACCES for one — in a refusal carrying no errno code of
      // its own). That failure is the environment's: the original errno error
      // propagates, as every other filesystem failure does. The bounded
      // reader's own refusals also carry an errno `cause` (ELOOP behind the
      // link refusal), but those are plain errors, not containment refusals —
      // they stay that file's skip, one line naming it. A looping link fails
      // `realPath` with ELOOP before the reader is reached; it is the same
      // link refusal the reader gives, so it stays a skip too.
      if (
        cause instanceof PathEscapesProjectError &&
        isFileSystemFailure(cause.cause) &&
        !(cause.cause instanceof Error && 'code' in cause.cause && cause.cause.code === 'ELOOP')
      ) {
        throw cause.cause;
      }
      if (isFileSystemFailure(cause)) throw cause;
      deps.error(cannotReadDotenvFile(path));
      continue;
    }
    if (text === undefined) continue;
    // Assign only keys the environment does not already hold. Precedence is
    // decided here rather than delegated to `process.loadEnvFile`, whose
    // behaviour differs by runtime — Deno's overwrites a variable the shell
    // already set and lets the LAST file win — so the shell wins and an
    // earlier declared file overrides a later one on Node, Bun and Deno alike.
    for (const [key, value] of Object.entries(parseEnv(text))) {
      if (env[key] === undefined) env[key] = value;
    }
  }
}

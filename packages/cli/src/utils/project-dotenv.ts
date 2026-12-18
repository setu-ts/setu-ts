/**
 * Loading the project's dotenv files before a plugin command or `setu client`
 * boots the application.
 *
 * The generated start scripts load the project's dotenv file alongside the app
 * (`--env-file-if-exists=<path>` from the configuration's `envFilePath`), but
 * plugin commands boot the application through `withStartedApp` without those
 * scripts, so a value kept in `.env` — the credentials-file key
 * `setu credentials init` writes there, for one — was missing from every
 * plugin command. This module reads those files before the config module is
 * imported, so the configuration and every plugin read the values from the
 * environment as they do at startup.
 *
 * Which files are read is the configuration's own declaration, read with the
 * parser the scaffolding already uses (`envFileDeclaration`) — never a second
 * parser:
 *
 * - a Cloudflare Workers project reads none: Wrangler owns `.dev.vars`, and
 *   the generated Workers start script carries no dotenv flag;
 * - a declared `envFilePath` reads every declared path, in the declared order;
 * - no declaration — or no configuration text at all — reads `.env` on Node
 *   and Bun and nothing on Deno, matching `resolveEnvFile`;
 * - a configuration the CLI's bounded reader cannot read as text (a symbolic
 *   link, a file over 1 MiB, bytes that are not UTF-8), or a declaration it
 *   cannot read as literal paths, reads nothing and says so once on stderr,
 *   naming the configuration's `envFilePath` — never a refusal of the
 *   command, which imports the configuration as before.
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
 * generated dotenv file is gitignored, so a fresh clone has none. Any other
 * filesystem failure propagates, as it does everywhere else.
 *
 * NOT exported from `src/index.ts`: internal command machinery, read by
 * [`commands/plugin-commands.ts`](../commands/plugin-commands.ts).
 *
 * @module
 */

import { parseEnv } from 'node:util';
import type { IFileSystem } from '@setu-ts/common';

import { configModulePath } from '../app-loader.ts';
import { envFileDeclaration } from '../templates/env-file.ts';
import { escapeName } from './names.ts';
import { joinPath, readExistingText } from './file-writer.ts';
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
 * Reads the project's dotenv files into the process environment.
 *
 * Called before the config module is imported, so the declaration read from
 * the configuration text and every value assigned reach the application as
 * they do when the generated start scripts run. A variable already set in the
 * environment is never overwritten: the shell wins, on every runtime.
 *
 * @param deps - Filesystem, error sink, and the environment the values land in
 * @param dir - The project root (absolute)
 * @param config - The `--config` override, when supplied
 * @returns Nothing: the values land in the environment record
 * @throws {RuntimeMarkerUnreadableError} When a runtime marker's metadata
 *   cannot be inspected, so the runtime — and with it which files are read —
 *   is unknown
 * @throws {Error} When a declared dotenv file cannot be read for a reason
 *   other than absence
 * @since 0.14.0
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
  // so the declaration is reported unknown once and nothing is read.
  let configText: string | undefined;
  try {
    configText = await readExistingText(deps.fs, configPath);
  } catch {
    deps.error(cannotReadDeclaration(configPath));
    return;
  }
  const declared = configText === undefined ? undefined : envFileDeclaration(configText);
  if (declared?.kind === 'unreadable') {
    deps.error(cannotReadDeclaration(configPath));
    return;
  }
  // The declared files in the declared order; otherwise the convention the
  // generated start scripts use — `.env` on Node and Bun, and nothing on Deno,
  // whose generated projects declare no dotenv file to fall back on.
  const files = declared?.kind === 'paths' ? declared.paths : runtime === 'deno' ? [] : ['.env'];

  const env = deps.env ?? process.env;
  for (const file of files) {
    const path = joinPath(dir, file);
    // A declared file the project has not created is skipped, not refused
    // (`readExistingText` answers `undefined` for absence): the dotenv file is
    // gitignored, so a fresh clone has none. Any other read failure
    // propagates, as every other filesystem failure does.
    const text = await readExistingText(deps.fs, path);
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

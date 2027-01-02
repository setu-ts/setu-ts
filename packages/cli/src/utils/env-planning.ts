/**
 * The dotenv planning `setu add` and `setu credentials init` share.
 *
 * Both commands write a generated secret into the project's dotenv file, and
 * they must agree on WHICH file that is: the one the configuration declares,
 * `.dev.vars` on Cloudflare Workers, `.env` everywhere else that loads one, and
 * no file at all for a Deno project whose configuration declares none. They
 * also agree on the rules for appending to it — never touch an assignment the
 * file already holds, write the committed example beside the local file, and
 * list the local file in `.gitignore` — and on what "already assigned" means,
 * so a commented-out line counts as an assignment and is never overwritten.
 *
 * One module rather than a copy per command: the two commands answer to the
 * same developer question ("where did my key go?"), and a second resolution
 * that drifts would put one command's secret somewhere the other never reads.
 *
 * NOT exported from `src/index.ts`: this is internal command machinery, read by
 * [`commands/add.ts`](../commands/add.ts) and
 * [`commands/credentials.ts`](../commands/credentials.ts).
 *
 * @module
 */

import { posix, win32 } from 'node:path';

import { parseEnv } from '@setu-ts/common';
import type { IFileSystem } from '@setu-ts/common';

import type { TargetRuntime } from '../constants.ts';
import { envFileDeclaration, type EnvFileDeclaration } from '../diagnostics/env-declaration.ts';
import { localDotenvPath } from '../templates/env-file.ts';
import { ENV_TEST_IGNORE_LINE, isEnvTestPath } from '../templates/env-test-file.ts';
import type { EnvVariable } from '../templates/registry.ts';
import { COMPOSE_FILE, DOCKERIGNORE, workspaceContainerFiles } from '../workspace/compose.ts';
import {
  dockerignoreLineProblem,
  MEMBERS_DIR,
  renderWorkspaceManifest,
  WORKSPACE_MANIFEST,
  type WorkspaceManifest,
  type WorkspaceMember,
} from '../workspace/manifest.ts';
import { workspaceProfile } from '../workspace/runtime-profile.ts';
import { brokerSpec, memberPostgresService } from '../workspace/transport.ts';
import {
  assertInsideProject,
  type GeneratedFile,
  joinPath,
  readExistingText,
} from './file-writer.ts';
import { isEditedFile } from './edited-file.ts';
import { assignedEnvValue } from './env-assignment.ts';
import { escapeName } from './names.ts';
import { decidingRule, ignoreRulesOf, ruleHidingFolder } from './git-ignore.ts';

/** The effects the dotenv planners read and write through. */
export interface IEnvPlanningDependencies {
  /** The filesystem every read goes through. */
  readonly fs: IFileSystem;
  /** Writes a line of normal output. */
  readonly log: (message: string) => void;
  /** Writes a line of error output. */
  readonly error: (message: string) => void;
}

/**
 * An existing project file's text, `undefined` when it is absent, or `null` after
 * reporting why it cannot be used (unreadable, not UTF-8, over 1 MiB), so the
 * command fails with its error code before anything is written.
 *
 * @param deps - The filesystem and error sink
 * @param path - The absolute path to read
 * @param name - The file's name as a message should spell it
 * @returns The text, absence, or `null` after reporting
 */
export async function readProjectText(
  deps: IEnvPlanningDependencies,
  path: string,
  name: string,
): Promise<string | undefined | null> {
  try {
    return await readExistingText(deps.fs, path);
  } catch (cause) {
    deps.error(`Cannot read ${escapeName(name)}: ${escapeName(String(cause))}`);
    return null;
  }
}

/**
 * Appends a connection variable's dotenv row to an existing file, unless the file
 * already assigns it.
 *
 * Mirrors what `setu new --broker` writes (the description comment, then
 * `NAME=value`) and never touches an existing assignment, commented or not — so a
 * value the developer changed survives and a re-add writes nothing.
 *
 * @param text - The current file contents
 * @param variables - The connection variable row (empty for an arm without one)
 * @param value - The value to write: the local default, or empty for the example
 * @returns The new contents, or undefined when there is nothing to add
 */
export function withEnvVariable(
  text: string,
  variables: readonly EnvVariable[],
  value: string,
): string | undefined {
  const variable = variables[0];
  if (variable === undefined) return undefined;
  if (assignedEnvValue(text, variable.name) !== undefined) return undefined;
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const separator = text === '' || text.endsWith('\n') ? '' : newline;
  return `${text}${separator}${newline}# ${variable.description}${newline}${variable.name}=${value}${newline}`;
}

/** A line that assigns the variable nothing: `NAME=`, `NAME=""` or `export NAME=''`. */
function emptyAssignment(name: string): RegExp {
  return new RegExp(`^([ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=)[ \\t]*(?:""|'')?[ \\t]*$`);
}

/**
 * The dotenv text with a secret written into its one empty assignment, as a
 * copied `.env.example` has it.
 *
 * @param text - The dotenv file's contents
 * @param name - The variable
 * @param value - The secret to write
 * @returns The filled text, or `undefined` when no line assigns the variable
 *   nothing, or another line assigns it too
 * @since 0.15.0
 */
export function withFilledSecret(text: string, name: string, value: string): string | undefined {
  const lines = text.split('\n');
  const assigning = lines.filter(
    (line) => !line.trimStart().startsWith('#') && assignedEnvValue(line, name) !== undefined,
  );
  const at = lines.findIndex((line) => emptyAssignment(name).test(line.replace(/\r$/, '')));
  if (at < 0 || assigning.length !== 1) return undefined;
  const line = lines[at]!;
  lines[at] = `${line.slice(0, line.indexOf('=') + 1)}${value}${line.endsWith('\r') ? '\r' : ''}`;
  const filled = lines.join('\n');
  try {
    // A line inside another variable's quoted value assigns nothing.
    return parseEnv(filled)[name] === value ? filled : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a dotenv file names a variable without giving it a value.
 *
 * True when a line assigns the variable, commented out or not, and the strict
 * dotenv parser reads `undefined` or an empty string for it. A file the parser
 * refuses answers `false`, because no value can be confirmed either way.
 *
 * @param text - The dotenv file's contents
 * @param name - The variable to look for
 * @returns Whether the file names the variable without a usable value
 * @since 0.15.0
 */
export function lacksEnvValue(text: string, name: string): boolean {
  if (assignedEnvValue(text, name) === undefined) return false;
  let value: string | undefined;
  try {
    value = parseEnv(text)[name];
  } catch {
    return false;
  }
  return value === undefined || value === '';
}

/**
 * The dotenv file a project's secrets belong in, or `undefined` when the project
 * loads none or the declaration is uncertain.
 *
 * The same resolution every secret-writing command follows: Cloudflare Workers
 * keep theirs in `.dev.vars`; a configuration that declares `envFilePath` —
 * read from the parsed syntax tree by {@linkcode envFileDeclaration} — names
 * the file ({@linkcode localDotenvPath}, so never `.env.test`); a project with
 * no configuration keeps the `.env` convention. A confirmed absence in an
 * existing configuration uses `.env` on Node and Bun. An uncertain declaration
 * has no dotenv destination.
 *
 * @param runtime - The project's target runtime
 * @param config - The project's `setu.config.ts` text, when it has one
 * @param pathOnTimeout - The config path when the caller needs a distinct timeout result
 * @returns The dotenv file relative to the project directory, or `undefined`
 */
export async function resolveEnvFile(
  runtime: TargetRuntime,
  config: string | undefined,
  pathOnTimeout?: string,
): Promise<string | undefined> {
  if (runtime === 'cloudflare-workers') return '.dev.vars';
  return dotenvDestination(
    runtime,
    config === undefined ? undefined : await envFileDeclaration(config, pathOnTimeout),
  );
}

/** Chooses a writable dotenv destination from a previously read declaration. */
export function dotenvDestination(
  runtime: TargetRuntime,
  declaration: EnvFileDeclaration | undefined,
): string | undefined {
  return declaration?.kind === 'paths'
    ? localDotenvPath(declaration.paths)
    : declaration === undefined || (declaration.kind === 'absent' && runtime !== 'deno')
      ? '.env'
      : undefined;
}

/**
 * Whether a dotenv file has a line that sets a variable.
 *
 * @param text - The file's contents, or `undefined` when it is absent
 * @param name - The variable
 * @returns Whether a line assigns it, to any value
 */
export function assignsEnv(text: string | undefined, name: string): boolean {
  return text !== undefined && new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`, 'm').test(text);
}

/**
 * Whether an application that loads these dotenv files reads one given value.
 *
 * The first file that assigns the variable wins, and in one file its last line does, as in
 * `ConfigPlugin`.
 *
 * @param texts - The files' contents in the order they are loaded; `undefined` for an absent one
 * @param name - The variable
 * @param value - The value to look for
 * @returns `false` too when the deciding file cannot be parsed
 */
export function loadsEnvValue(
  texts: readonly (string | undefined)[],
  name: string,
  value: string,
): boolean {
  const deciding = texts.find((text) => assignsEnv(text, name));
  try {
    return deciding !== undefined && parseEnv(deciding)[name] === value;
  } catch {
    return false;
  }
}

type EnvVariablePlan =
  | {
      readonly ok: true;
      readonly envFile?: string;
      readonly added: boolean;
      readonly lacksValue: boolean;
    }
  | { readonly ok: false };

/**
 * Plans a variable's row in the dotenv file and its example.
 *
 * @param deps - The filesystem and error sink
 * @param dir - The project directory
 * @param envFile - The resolved dotenv file, or `undefined` when the project
 *   loads none or the CLI cannot tell which
 * @param edits - The planned files, extended in place so a second variable in the
 *   same run extends the first one's text instead of replacing it
 * @param variable - The variable to write
 * @param value - Its local value, or the generator that makes one
 * @param keepLocal - Whether to leave the local file alone and plan only the example
 * @returns `ok` with the dotenv file (`undefined` when there is none to write),
 *   whether the local file gained the row, and whether the local file names the
 *   variable without a value when no row was added, or `false` after reporting
 *   an unreadable file
 */
export async function planEnvVariableAt(
  deps: IEnvPlanningDependencies,
  dir: string,
  envFile: string | undefined,
  edits: GeneratedFile[],
  variable: EnvVariable,
  value: string | (() => string),
  keepLocal = false,
): Promise<EnvVariablePlan> {
  if (envFile === undefined) return { ok: true, added: false, lacksValue: false };
  let added = false;
  let localText: string | undefined;
  for (const file of [envFile, `${envFile}.example`]) {
    if (file === envFile && keepLocal) continue;
    const localValue = file === envFile ? (typeof value === 'function' ? value() : value) : '';
    const path = joinPath(dir, file);
    const text = await readProjectText(deps, path, file);
    if (text === null) return { ok: false };
    // An edit this run already planned for the file is the text to extend, so a
    // second variable (SMTP_PORT after SMTP_HOST) does not replace the first.
    const pending = edits.findIndex((edit) => edit.path === path);
    const base = pending >= 0 ? edits[pending]!.contents : (text ?? '');
    if (file === envFile) localText = base;
    const contents =
      withEnvVariable(base, [variable], localValue) ??
      (file === envFile && variable.generated === 'secret'
        ? withFilledSecret(base, variable.name, localValue)
        : undefined);
    // The local file holds the value, so it is created owner-only (M140c); the
    // committed example is not.
    if (contents !== undefined) {
      const edit = { path, contents, ...(file === envFile ? { secret: true } : {}) };
      if (pending >= 0) edits.splice(pending, 1, edit);
      else edits.push(edit);
      if (file === envFile) added = true;
    }
  }
  return {
    ok: true,
    envFile,
    added,
    lacksValue: !added && localText !== undefined && lacksEnvValue(localText, variable.name),
  };
}

/**
 * Whether an ignore file (`.gitignore`, `.prettierignore` or `.dockerignore`)
 * already lists a file so that it wins. The first two are read the way Git
 * reads them ({@linkcode ignoreRulesOf}), so a leading space or a trailing tab
 * is part of the pattern. Prettier itself drops a trailing tab, so there a line
 * may be repeated; Docker trims both ends of a `.dockerignore` line,
 * so that file keeps the trimmed reading. All apply the LAST matching rule, so
 * the file is listed when one of its exact entries appears after the last
 * negation that could match it. No pattern is evaluated: any `!` line counts as
 * possibly matching, except one ending in the literal `.example`, which can
 * only match a `.example` file and so never the env file (`readEnvFilePath`
 * refuses an env path ending in `.example`), and the anchored `!/.env.test` the
 * CLI writes, which matches that one file. When this is false, an exact entry
 * appended at the end ignores the file whatever precedes it.
 *
 * @param text - The ignore file's current contents
 * @param entries - The exact entries that would list the file
 * @param file - Which ignore file the text belongs to, choosing its reader
 * @returns Whether one of them wins
 */
export function listedLast(
  text: string,
  entries: readonly string[],
  file: '.gitignore' | '.dockerignore' | '.prettierignore',
): boolean {
  const lines =
    file === '.dockerignore' ? text.split('\n').map((line) => line.trim()) : ignoreRulesOf(text);
  let entry = -1;
  let negation = -1;
  lines.forEach((line, index) => {
    if (entries.includes(line)) entry = index;
    else if (
      line.startsWith('!') &&
      !/\.example$/i.test(line) &&
      (line !== ENV_TEST_IGNORE_LINE || entries.some(isEnvTestPath))
    )
      negation = index;
  });
  return entry > negation;
}

/**
 * Appends entries to one of the project's ignore files, unless each is already listed.
 *
 * Exact entries only, as for the signing-secret file above: no pattern is
 * evaluated. A file the project does not have is left absent rather than
 * created, except `.gitignore`. An edit already planned for the file this run
 * is the text extended.
 *
 * @param deps - The filesystem, error sink and log sink
 * @param dir - The project directory
 * @param edits - The planned files, extended in place
 * @param file - The ignore file to list the entries in
 * @param entries - Every entry the run wants listed
 * @param reason - Why the file is listed, for the line printed
 * @param dryRun - Whether this is a plan only, so nothing may say it "Added" anything
 * @returns `false` after reporting an unreadable file, otherwise `true`
 */
export async function planIgnoreEntries(
  deps: IEnvPlanningDependencies,
  dir: string,
  edits: GeneratedFile[],
  file: '.gitignore' | '.dockerignore' | '.prettierignore',
  entries: readonly string[],
  reason: string,
  dryRun = false,
): Promise<boolean> {
  const path = joinPath(dir, file);
  const read = await readProjectText(deps, path, file);
  if (read === null) return false;
  const pending = edits.find((edit) => edit.path === path);
  const current = pending?.contents ?? read;
  if (current === undefined && file !== '.gitignore') return true;
  const missing = entries.filter((entry) => !listedLast(current ?? '', [entry, `/${entry}`], file));
  if (missing.length === 0) return true;
  const base =
    current === undefined || current === '' || current.endsWith('\n')
      ? (current ?? '')
      : `${current}\n`;
  const contents = `${base}${missing.join('\n')}\n`;
  if (pending === undefined) edits.push({ path, contents });
  else edits.splice(edits.indexOf(pending), 1, { path, contents });
  if (!dryRun) deps.log(`Added ${missing.join(', ')} to ${file}: ${reason}.`);
  return true;
}

/** What planning a secret dotenv file's safeguards produced. */
export interface ISecretEnvFileGuards {
  /** `false` after reporting an unreadable ignore file, so the run must stop. */
  readonly ok: boolean;
  /** The nested ignore file that re-includes the dotenv file, when setup is manual. */
  readonly blockedBy?: string;
  /**
   * The lines saying what the planned edits do, and the untrack hint, in order.
   * The caller prints them when it chooses: `setu add` at once, `setu credentials
   * init` only after its write succeeded.
   */
  readonly notices: readonly string[];
}

/** Explains why the secret belongs in the environment instead of the dotenv file. */
export function secretEnvIgnoreNotice(variableName: string, ignoreFile: string): string {
  return `Set ${variableName} in the environment: ${escapeName(ignoreFile)} re-includes the dotenv file.`;
}

/** Reads nested rules in the order Git enters the folders. */
async function nestedDotenvException(
  deps: IEnvPlanningDependencies,
  dir: string,
  edits: readonly GeneratedFile[],
  envFile: string,
  rootText: string,
): Promise<string | undefined | null> {
  const parts = envFile.split('/');
  const ancestors: { readonly depth: number; readonly rules: readonly string[] }[] = [
    { depth: 0, rules: ignoreRulesOf(rootText) },
  ];
  let blockedBy: string | undefined;
  for (let depth = 1; depth < parts.length; depth++) {
    for (let index = ancestors.length - 1; index >= 0; index--) {
      const { depth: base, rules } = ancestors[index]!;
      const folder = parts.slice(base, depth).join('/');
      const rule = decidingRule(rules, folder, true);
      if (rule === undefined) continue;
      // Ancestor folders already passed this check. Apply the deepest rule for this folder.
      if (ruleHidingFolder([rule], folder) !== undefined) return undefined;
      break;
    }
    const file = `${parts.slice(0, depth).join('/')}/.gitignore`;
    const path = joinPath(dir, file);
    try {
      await assertInsideProject(deps.fs, dir, path);
    } catch (cause) {
      deps.error(`Cannot read ${escapeName(file)}: ${escapeName(String(cause))}`);
      return null;
    }
    const text = await readProjectText(deps, path, file);
    if (text === null) return null;
    const current = edits.find((edit) => edit.path === path)?.contents ?? text;
    if (current === undefined) continue;
    const rules = ignoreRulesOf(current);
    ancestors.push({ depth, rules });
    const rule = decidingRule(rules, parts.slice(depth).join('/'));
    if (rule !== undefined) blockedBy = rule.startsWith('!') ? file : undefined;
  }
  return blockedBy;
}

/**
 * Lists the project's dotenv file in `.gitignore`, the one entry both secret
 * writers need and no pattern can stand in for.
 *
 * The dotenv file is where the generated secrets live, so it is listed exactly
 * as `config/master.key` is for an encrypted-credentials setup: an exact entry,
 * appended when absent. For a nested dotenv file, the rules on its path must
 * leave the file ignored. The caller warns about existing files because the
 * planner does not check whether Git tracks them.
 *
 * The caller reports the planned entry or the need for manual setup.
 *
 * @param deps - The filesystem and error sink
 * @param dir - The project directory
 * @param edits - The planned files, extended in place
 * @param envFile - The dotenv file to list, relative to the project directory
 * @returns Whether the plan landed, appended an entry, or needs manual setup
 */
async function planDotenvIgnore(
  deps: IEnvPlanningDependencies,
  dir: string,
  edits: GeneratedFile[],
  envFile: string,
): Promise<{ readonly ok: boolean; readonly added: boolean; readonly blockedBy?: string }> {
  const ignorePath = joinPath(dir, '.gitignore');
  const read = await readProjectText(deps, ignorePath, '.gitignore');
  if (read === null) return { ok: false, added: false };
  const pending = edits.find((edit) => edit.path === ignorePath);
  const current = pending?.contents ?? read;
  const alreadyListed = listedLast(current ?? '', [envFile, `/${envFile}`], '.gitignore');
  const base =
    current === undefined || current === '' || current.endsWith('\n')
      ? (current ?? '')
      : `${current}\n`;
  const contents = alreadyListed ? base : `${base}${envFile}\n`;
  if (envFile.includes('/')) {
    const blockedBy = await nestedDotenvException(deps, dir, edits, envFile, contents);
    if (blockedBy === null) return { ok: false, added: false };
    if (blockedBy !== undefined) return { ok: true, added: false, blockedBy };
  }
  if (alreadyListed) return { ok: true, added: false };
  if (pending === undefined) edits.push({ path: ignorePath, contents });
  else edits.splice(edits.indexOf(pending), 1, { path: ignorePath, contents });
  return { ok: true, added: true };
}

/**
 * The safeguards `setu add` and `setu credentials init` owe a dotenv file they
 * write a secret or a custom path's value into: the `.gitignore` entry, the line saying it was added,
 * the `git rm --cached` hint when the file existed before the run (listed in
 * `.gitignore` or not, and not when a nested rule blocks it), and the
 * `.dockerignore` row keeping an image from copying it. Recording a custom
 * dotenv path in a workspace manifest is {@linkcode planMemberEnvFileRecord}'s
 * job, which both commands also call.
 *
 * A nested Git exception leaves the Git rules alone and blocks writes to the
 * dotenv file. When a usable value is already present, the image exclusion
 * can still be planned.
 *
 * @param deps - The filesystem and error sink
 * @param dir - The project directory
 * @param edits - The planned files, extended in place
 * @param envFile - The dotenv file holding the secret, relative to the project
 * @param variableName - The variable the logged lines name
 * @param existed - Whether the dotenv file was already there, so Git may track it
 * @param keepLocal - Whether the existing secret is usable without a dotenv edit
 * @returns The planned notices, a blocking nested rule, or a read failure
 */
export async function planSecretEnvFileGuards(
  deps: IEnvPlanningDependencies,
  dir: string,
  edits: GeneratedFile[],
  envFile: string,
  variableName: string,
  existed: boolean,
  keepLocal = false,
): Promise<ISecretEnvFileGuards> {
  const notices: string[] = [];
  const ignore = await planDotenvIgnore(deps, dir, edits, envFile);
  if (!ignore.ok) return { ok: false, notices };
  if (ignore.blockedBy !== undefined && !keepLocal)
    return { ok: true, notices, blockedBy: ignore.blockedBy };
  if (ignore.added)
    notices.push(`Added ${escapeName(envFile)} to .gitignore: it holds ${variableName}.`);
  if (existed && ignore.blockedBy === undefined)
    notices.push(
      `If Git already tracks ${escapeName(envFile)}, run \`git rm --cached ${escapeName(envFile)}\`: an ignore ` +
        'rule does not untrack a file.',
    );
  // A Bun or Deno image copies the source tree, so the project's own
  // .dockerignore (when it has one) must list the file too. The generated
  // one already excludes `.env` and `.env.*` through its `**/` rules.
  const dockerPath = joinPath(dir, '.dockerignore');
  const dockerRead = await readProjectText(deps, dockerPath, '.dockerignore');
  if (dockerRead === null) return { ok: false, notices };
  const pending = edits.find((edit) => edit.path === dockerPath);
  const docker = pending?.contents ?? dockerRead;
  const covering =
    envFile === '.env' ? ['**/.env'] : envFile.startsWith('.env.') ? ['**/.env.*'] : [];
  if (
    docker !== undefined &&
    !listedLast(docker, [envFile, `/${envFile}`, ...covering], '.dockerignore')
  ) {
    const base = docker === '' || docker.endsWith('\n') ? docker : `${docker}\n`;
    const edit = { path: dockerPath, contents: `${base}${envFile}\n` };
    if (pending === undefined) edits.push(edit);
    else edits.splice(edits.indexOf(pending), 1, edit);
    notices.push(`Added ${escapeName(envFile)} to .dockerignore: images must not copy it.`);
  }
  return {
    ok: true,
    notices,
    ...(ignore.blockedBy === undefined ? {} : { blockedBy: ignore.blockedBy }),
  };
}

/** The workspace member a command is recording a custom dotenv path on. */
export interface IWorkspaceEnvFileMember {
  /** The workspace root. */
  readonly root: string;
  /** The manifest as it was read, for the caller that has not built a newer one. */
  readonly manifest: WorkspaceManifest;
  /** The member whose dotenv path is being recorded. */
  readonly member: WorkspaceMember;
}

/** What recording a custom dotenv path on a workspace member produced. */
export interface IWorkspaceEnvFilePlan {
  /** `false` after reporting an unreadable container file, so the run must stop. */
  readonly ok: boolean;
  /** The manifest with the path recorded; the caller's own object when it already was. */
  readonly manifest: WorkspaceManifest;
  /** Whether `envFilePaths` actually gained the path. */
  readonly recorded: boolean;
  /**
   * One edit for `setu.workspace.json`, present only when the path was recorded.
   * A caller that also changed the manifest (an `add` recording generated
   * secrets) passes that manifest in, so this edit carries both changes and the
   * file is never written twice.
   */
  readonly manifestEdit?: GeneratedFile;
  /** The root Compose and `.dockerignore` edits that differ from what is on disk. */
  readonly files: readonly GeneratedFile[];
}

/**
 * Plans the root Compose and `.dockerignore` files a manifest renders, keeping
 * one edit per path.
 *
 * Shared by the two workspace planners: both record something on a member and
 * then regenerate the same root artifacts, and a second copy of the loop could
 * disagree about when a regeneration is a no-op. An edit the run already holds
 * for a rendered file is both the text compared against and the one replaced —
 * the plan must never hold two edits for one path, and a regeneration must
 * never write an older rendering over the pending one.
 *
 * @param deps - The filesystem and error sink
 * @param root - The workspace root
 * @param manifest - The manifest as it will be after this run
 * @param edits - The run's planned files, extended or replaced in place
 * @returns `false` after reporting a container file that cannot be read, so the
 *   run must stop before anything is written
 */
async function planRenderedContainerFiles(
  deps: IEnvPlanningDependencies,
  root: string,
  manifest: WorkspaceManifest,
  edits: GeneratedFile[],
): Promise<boolean> {
  const broker = brokerSpec(manifest.broker, manifest.redisClient);
  const profile = workspaceProfile(manifest.runtime);
  for (const file of workspaceContainerFiles(manifest, broker, profile)) {
    if (file.path !== COMPOSE_FILE && file.path !== DOCKERIGNORE) continue;
    const path = joinPath(root, file.path);
    const pending = edits.find((edit) => edit.path === path);
    const current = pending?.contents ?? (await readProjectText(deps, path, file.path));
    if (current === null) return false;
    if (current === file.contents) continue;
    const edit = {
      path,
      contents: file.contents,
      ...(file.keepEdited === true ? { keepEdited: true } : {}),
    };
    if (pending === undefined) edits.push(edit);
    else edits.splice(edits.indexOf(pending), 1, edit);
  }
  return true;
}

/**
 * Whether the workspace's `.dockerignore` keeps a member's dotenv file out of images, or will once
 * this run regenerates it. An edited file is not regenerated, so it has to list the path already.
 *
 * @param deps - The filesystem and error sink
 * @param root - The workspace root
 * @param member - The member's name
 * @param envFile - The dotenv path relative to the member, which the generated rules do not cover
 * @returns `false` after reporting the line to add, or a file that cannot be read
 */
export async function imagesLeaveOutSecretFile(
  deps: IEnvPlanningDependencies,
  root: string,
  member: string,
  envFile: string,
): Promise<boolean> {
  const name = `the workspace's ${DOCKERIGNORE}`;
  const text = await readProjectText(deps, joinPath(root, DOCKERIGNORE), name);
  if (text === null) return false;
  const line = `${MEMBERS_DIR}/${member}/${envFile}`;
  if (
    text === undefined ||
    !isEditedFile(text) ||
    listedLast(text, [line, `/${line}`], '.dockerignore')
  )
    return true;
  deps.error(
    `Add ${escapeName(line)} as the last line of ${name}, then run this again: ` +
      'you edited that file, so setu leaves it alone, and images must not copy the secret. Nothing was written.',
  );
  return false;
}

/**
 * Records a custom dotenv path on a workspace member and regenerates the root
 * container artifacts that read it.
 *
 * The generated `.env`/`.env.*` rules and the member's own `.gitignore` cannot
 * keep a custom name out of an image: the root `.dockerignore` lists the exact
 * member path, and that file is rendered from the manifest. A project whose
 * `envFilePath` is `secrets.env` would otherwise have the key copied into the
 * image beside `config/credentials.json`.
 *
 * `add` passes a manifest it has already extended (generated secrets included),
 * so the returned edit is the one write both changes share. Only files whose
 * contents differ from disk are returned, mirroring what `add` wrote before
 * this planner existed.
 *
 * @param deps - The filesystem and error sink
 * @param workspace - The workspace root, its manifest and the member
 * @param envFile - The custom dotenv path relative to the member, or `undefined`
 *   when the generated rules already cover the file (the container files are
 *   still regenerated)
 * @param manifest - The manifest to record into; defaults to the one in `workspace`
 * @returns The plan, or `ok: false` after reporting an unreadable container file or an edited
 *   `.dockerignore` that does not list `envFile`
 */
export async function planMemberEnvFileRecord(
  deps: IEnvPlanningDependencies,
  workspace: IWorkspaceEnvFileMember,
  envFile: string | undefined,
  manifest: WorkspaceManifest = workspace.manifest,
): Promise<IWorkspaceEnvFilePlan> {
  const member = manifest.members.find((entry) => entry.name === workspace.member.name);
  const recorded =
    envFile !== undefined && member !== undefined && !(member.envFilePaths ?? []).includes(envFile);
  const next: WorkspaceManifest = recorded
    ? {
        ...manifest,
        members: manifest.members.map((entry) =>
          entry.name === workspace.member.name
            ? { ...entry, envFilePaths: [...new Set([...(entry.envFilePaths ?? []), envFile])] }
            : entry,
        ),
      }
    : manifest;
  const manifestEdit = recorded
    ? {
        path: joinPath(workspace.root, WORKSPACE_MANIFEST),
        contents: renderWorkspaceManifest(next),
      }
    : undefined;
  const refused = { ok: false, manifest: next, recorded, files: [] };
  if (
    envFile !== undefined &&
    !(await imagesLeaveOutSecretFile(deps, workspace.root, workspace.member.name, envFile))
  )
    return refused;
  const files: GeneratedFile[] = [];
  if (!(await planRenderedContainerFiles(deps, workspace.root, next, files))) return refused;
  return {
    ok: true,
    manifest: next,
    recorded,
    ...(manifestEdit === undefined ? {} : { manifestEdit }),
    files,
  };
}

/**
 * How a database address reads for the ignore files that keep its file out.
 *
 * @since 0.15.0
 */
export type DatabaseFilePath =
  /** A path inside the project an ignore entry can spell, normalized. */
  | { readonly kind: 'inside'; readonly path: string }
  /** A file inside the project whose name no ignore entry may hold. */
  | { readonly kind: 'unwritable' }
  /** An address holding `${`: it may name a project file once expanded. */
  | { readonly kind: 'unresolved' }
  /** No file in the project: in memory, another server, or outside the project. */
  | { readonly kind: 'outside' };

/**
 * The path rule every database address goes through before its file is listed
 * in an ignore file.
 *
 * One function for every source of an address — the local and test URLs a run
 * writes, the one the project's dotenv file holds, and the one its own
 * `.env.test` names — because a second copy of the rule could let one source
 * list a file the other refuses. A `file:` URL counts when its path, without
 * its query, resolves inside the project and an ignore entry can spell it: ASCII
 * letters, digits and `_`, `.`, `/`, `-` only. Anything else either names no
 * file to keep out (`:memory:`, another server, a path outside the project) or
 * is reported for the developer to add by hand: a name no entry can spell, and
 * an address holding `${`, which is expanded before any driver reads it. Paths
 * with percent escapes require manual setup.
 *
 * @param address - A database address as a dotenv value holds it
 * @param projectDir - The absolute directory of the project or member that owns it
 * @returns What the address means for the ignore files
 * @since 0.15.0
 */
export function databaseFilePath(address: string, projectDir: string): DatabaseFilePath {
  if (address.includes('${')) return { kind: 'unresolved' };
  if (!/^file:/i.test(address)) return { kind: 'outside' };
  let file = address.slice('file:'.length).split('?')[0]!;
  if (file.startsWith('//')) {
    const slash = file.indexOf('/', 2);
    const host = slash === -1 ? file.slice(2) : file.slice(2, slash);
    if (host !== '' && host.toLowerCase() !== 'localhost') return { kind: 'outside' };
    file = slash === -1 ? '' : file.slice(slash);
  }
  if (file === '' || posix.normalize(file) === ':memory:') return { kind: 'outside' };
  if (file.includes('%')) return { kind: 'unwritable' };
  const windows = /^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(projectDir);
  const paths = windows ? win32 : posix;
  // A Windows file URL spells an absolute drive path as /C:/path.
  if (windows && /^\/[a-z]:[\\/]/i.test(file)) file = file.slice(1);
  const relative = paths.relative(projectDir, paths.resolve(projectDir, file));
  const own = windows ? relative.replaceAll('\\', '/') : relative;
  if (own === '' || paths.isAbsolute(relative) || /^\.\.(?:\/|$)/.test(own))
    return { kind: 'outside' };
  // The manifest's own rule check too: a rule it refuses would make the manifest unreadable.
  if (/^[\w./-]+$/.test(own) && dockerignoreLineProblem(`${own}-*`) === undefined)
    return { kind: 'inside', path: own };
  return { kind: 'unwritable' };
}

/** Whether parsed manifest text is the record the member planners read. */
function isManifestRecord(value: unknown): value is WorkspaceManifest {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Array.isArray((value as { members?: unknown }).members)
  );
}

/**
 * The workspace manifest this run will leave: the one it already plans to write, else the one on
 * disk.
 *
 * @returns The manifest, or `undefined` after reporting planned text that is not one
 */
function plannedManifest(
  deps: IEnvPlanningDependencies,
  workspace: IWorkspaceEnvFileMember,
  edits: readonly GeneratedFile[],
): WorkspaceManifest | undefined {
  const pending = edits.find((edit) => edit.path === joinPath(workspace.root, WORKSPACE_MANIFEST));
  if (pending === undefined) return workspace.manifest;
  let parsed: unknown;
  try {
    parsed = JSON.parse(pending.contents);
  } catch {
    deps.error(
      `Cannot record the ignored files: the planned ${escapeName(WORKSPACE_MANIFEST)} is not valid JSON.`,
    );
    return undefined;
  }
  if (isManifestRecord(parsed)) return parsed;
  deps.error(
    `Cannot record the ignored files: the planned ${escapeName(WORKSPACE_MANIFEST)} is not a workspace manifest.`,
  );
  return undefined;
}

/** Plans the workspace manifest, replacing an edit this run already holds for it. */
function planManifest(
  workspace: IWorkspaceEnvFileMember,
  manifest: WorkspaceManifest,
  edits: GeneratedFile[],
): void {
  const path = joinPath(workspace.root, WORKSPACE_MANIFEST);
  const pending = edits.find((edit) => edit.path === path);
  const edit = { path, contents: renderWorkspaceManifest(manifest) };
  if (pending === undefined) edits.push(edit);
  else edits.splice(edits.indexOf(pending), 1, edit);
}

/**
 * Keeps a member's custom dotenv file out of its image, among the edits a run already holds.
 *
 * @param deps - The filesystem and error sink
 * @param workspace - The workspace root, its manifest and the member
 * @param envFile - The dotenv path relative to the member, which the generated rules do not cover
 * @param edits - The run's planned files
 * @returns `false` after reporting why it cannot, so the run must stop before anything is written
 */
export async function planMemberEnvFile(
  deps: IEnvPlanningDependencies,
  workspace: IWorkspaceEnvFileMember,
  envFile: string,
  edits: GeneratedFile[],
): Promise<boolean> {
  const { name } = workspace.member;
  if (!(await imagesLeaveOutSecretFile(deps, workspace.root, name, envFile))) return false;
  const manifest = plannedManifest(deps, workspace, edits);
  if (manifest === undefined) return false;
  const paths = manifest.members.find((member) => member.name === name)?.envFilePaths ?? [];
  if (paths.includes(envFile)) return true;
  const next: WorkspaceManifest = {
    ...manifest,
    members: manifest.members.map((member) =>
      member.name === name ? { ...member, envFilePaths: [...paths, envFile] } : member,
    ),
  };
  planManifest(workspace, next, edits);
  return await planRenderedContainerFiles(deps, workspace.root, next, edits);
}

/**
 * Gives a member a PostgreSQL server in the workspace's local stack, and records it so every later
 * render keeps it.
 *
 * @param deps - The filesystem and error sink
 * @param workspace - The workspace root, its manifest and the member
 * @param edits - The run's planned files
 * @returns `false` after reporting why it cannot, so the run must stop before anything is written
 */
export async function planMemberPostgres(
  deps: IEnvPlanningDependencies,
  workspace: IWorkspaceEnvFileMember,
  edits: GeneratedFile[],
): Promise<boolean> {
  const manifest = plannedManifest(deps, workspace, edits);
  if (manifest === undefined) return false;
  const { name } = workspace.member;
  const service = memberPostgresService(name);
  if (manifest.members.some((member) => member.name === service)) {
    deps.error(
      `The database of ${name} would run as the Compose service "${service}", which is already a member's name. Nothing was written.`,
    );
    return false;
  }
  const next: WorkspaceManifest = {
    ...manifest,
    members: manifest.members.map((member) =>
      member.name === name ? { ...member, postgres: true } : member,
    ),
  };
  if (manifest.members.some((member) => member.name === name && member.postgres !== true))
    planManifest(workspace, next, edits);
  return await planRenderedContainerFiles(deps, workspace.root, next, edits);
}

/**
 * Records a member's database files in its `deploy.dockerignore` and regenerates
 * the root container artifacts that read it.
 *
 * A member's own `.dockerignore` is read by nothing: the build context is the
 * workspace root, and the Bun and Deno images copy the member's folder whole, so
 * a file database listed only beside the member's source would ship in the image
 * anyway. The entries go into the same `deploy.dockerignore` list the renderer
 * spells into the root file — appended after what is already recorded, keeping
 * that order and every other `deploy` setting, and never dropped.
 *
 * A manifest the run already plans an edit for is the one extended: its rendered
 * text is what this run writes, so the rules are recorded there and the edit is
 * replaced — one edit per path, as {@linkcode planIgnoreEntries} keeps for the
 * member's own ignore files.
 *
 * @param deps - The filesystem and error sink
 * @param workspace - The workspace root, its manifest and the member
 * @param entries - The ignore patterns, relative to the member's directory
 * @param reason - Why they are left out, for the printed line
 * @param dryRun - Whether this is a plan only, so nothing may say it "Added" anything
 * @param edits - The run's planned files; a pending manifest or container-file
 *   edit is the base extended and the one replaced
 * @returns `false` after reporting a manifest or container file that cannot be
 *   used, so the run must stop before anything is written
 * @since 0.15.0
 */
export async function planMemberIgnores(
  deps: IEnvPlanningDependencies,
  workspace: IWorkspaceEnvFileMember,
  entries: readonly string[],
  reason: string,
  dryRun: boolean,
  edits: GeneratedFile[],
): Promise<boolean> {
  const manifest = plannedManifest(deps, workspace, edits);
  if (manifest === undefined) return false;
  const member = manifest.members.find((entry) => entry.name === workspace.member.name);
  const existing = member?.deploy?.dockerignore ?? [];
  const missing = [...new Set(entries)].filter((entry) => !existing.includes(entry));
  const recorded = member !== undefined && missing.length > 0;
  const next: WorkspaceManifest = recorded
    ? {
        ...manifest,
        members: manifest.members.map((entry) =>
          entry.name === workspace.member.name
            ? { ...entry, deploy: { ...entry.deploy, dockerignore: [...existing, ...missing] } }
            : entry,
        ),
      }
    : manifest;
  if (recorded) {
    planManifest(workspace, next, edits);
    if (!dryRun)
      deps.log(
        `Added ${missing.join(', ')} to deploy.dockerignore in ${WORKSPACE_MANIFEST}: ${reason}.`,
      );
  }
  return await planRenderedContainerFiles(deps, workspace.root, next, edits);
}

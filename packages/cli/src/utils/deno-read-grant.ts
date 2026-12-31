/**
 * The read permission a Deno project's start tasks need for a dotenv file.
 *
 * ConfigPlugin treats a file it is not allowed to read like a missing one, so a
 * start task without the permission starts the app and silently ignores `.env`.
 * `setu add config` grants the permission beside the call it writes, and the
 * signing-secret commands ask here whether `start` can read the file at all.
 *
 * NOT exported from `src/index.ts`: internal command machinery.
 *
 * @module
 */
import { sectionEntries } from '../workspace/legacy-pins.ts';

/** The tasks that start the application, in the order a message names them. */
const START_TASKS: readonly string[] = ['start', 'start:dev', 'start:debug', 'dev'];

/**
 * A start task exactly as the CLI writes it without a dotenv file: the only text
 * this module edits. The first group ends where the read flag belongs.
 */
const GENERATED_START =
  /^((?:NODE_ENV=production )?deno run (?:--watch |--inspect(?:=127\.0\.0\.1:\d+)? )?--allow-net --allow-env)( main(?:\.dev)?\.ts)$/;

/** The whitespace-separated words of a task. */
function words(task: string): readonly string[] {
  return task.split(/\s+/).filter((word) => word !== '');
}

/** A relative path without its leading `./`. */
function plain(path: string): string {
  return path.replace(/^(?:\.\/)+/, '');
}

/**
 * Whether a task names a way to read a file: every permission, an unscoped read, a read
 * scoped to the file or the project folder, or an env-file flag that loads it.
 *
 * A `false` proves nothing about a task the CLI did not write: another task's name,
 * `-RN`, `-P` and a script of the project's own can all read the file.
 */
function reads(task: string, file: string): boolean {
  return words(task).some((word) => {
    if (word === '-A' || word === '--allow-all' || word === '--allow-read' || word === '-R')
      return true;
    const scoped = /^(?:--allow-read|-R)=(.*)$/.exec(word)?.[1];
    if (scoped !== undefined)
      return scoped
        .split(',')
        .some((path) => ['.', './'].includes(path) || plain(path) === plain(file));
    const envFile = /^--env-file(?:=(.*))?$/.exec(word);
    return envFile !== null && plain(envFile[1] ?? '.env') === plain(file);
  });
}

/**
 * Whether the `start` task of a Deno manifest keeps a dotenv file from the application.
 *
 * @param source - The `deno.json` or `deno.jsonc` text
 * @param file - The dotenv file, relative to the project
 * @returns `blocked` for the CLI's own task without the read permission, `unknown` for
 *   another task that names no way to read the file, else `reads`; a manifest without a
 *   `start` answers `reads`, because nothing there says how the app starts
 */
export function startTaskAccess(source: string, file: string): 'reads' | 'blocked' | 'unknown' {
  const start = sectionEntries(source, ['tasks']).find((entry) => entry.name === 'start');
  if (start === undefined || reads(start.value, file)) return 'reads';
  return GENERATED_START.test(start.value) ? 'blocked' : 'unknown';
}

/** A manifest whose start tasks were given the read permission. */
interface ReadGrant {
  /** The manifest text; the source itself when no task changed. */
  readonly contents: string;
  /** Tasks changed by hand that name no way to read the file, so were left alone. */
  readonly byHand: readonly string[];
}

/** Whether a task may write a folder: everything, or a listed path that holds it. */
function writes(task: string, folder: string): boolean {
  return words(task).some((word) => {
    if (['-A', '--allow-all', '--allow-write', '-W'].includes(word)) return true;
    const scoped = /^(?:--allow-write|-W)=(.*)$/.exec(word)?.[1];
    return (
      scoped
        ?.split(',')
        .some(
          (path) => ['.', './'].includes(path) || plain(path).replace(/\/$/, '') === plain(folder),
        ) === true
    );
  });
}

/** The start tasks written as an object that cannot be shown to grant the write. */
function objectTasks(source: string): readonly string[] {
  return START_TASKS.filter((name) =>
    new RegExp(`"${name}"\\s*:\\s*\\{(?![^}]*(?:-A\\b|--allow-all|--allow-write))`).test(source),
  );
}

/**
 * Adds `--allow-write=<folder>` to each start task that has no write permission, and
 * `--allow-read` to one the CLI wrote without it: the app reads its files back.
 *
 * @param source - The `deno.json` or `deno.jsonc` text
 * @param folder - The folder the app writes, relative to the project
 * @returns The edited manifest and the tasks left for the developer
 * @since 0.15.0
 */
export function withWriteGrant(source: string, folder: string): ReadGrant {
  let contents = source;
  const byHand: string[] = [];
  const entries = sectionEntries(source, ['tasks'])
    .filter((entry) => START_TASKS.includes(entry.name) && !writes(entry.value, folder))
    .sort((left, right) => right.start - left.start);
  // `sectionEntries` lists text values only; Deno also takes `{ "command": "…" }`.
  const known = new Set(sectionEntries(source, ['tasks']).map((entry) => entry.name));
  for (const name of objectTasks(source)) if (!known.has(name)) byHand.push(name);
  for (const entry of entries) {
    if (/(?:^|\s)(?:--allow-write|-W)=/.test(entry.value)) {
      byHand.push(entry.name);
      continue;
    }
    const granted = entry.value
      .replace(GENERATED_START, '$1 --allow-read$2')
      .replace(/ --allow-read(?=\s)/, (flag) => `${flag} --allow-write=${folder}`);
    if (granted === entry.value) byHand.push(entry.name);
    else
      contents =
        contents.slice(0, entry.start) + JSON.stringify(granted) + contents.slice(entry.end);
  }
  return { contents, byHand: START_TASKS.filter((name) => byHand.includes(name)) };
}

/**
 * Adds `--allow-read` to each start task the CLI wrote without it.
 *
 * @param source - The `deno.json` or `deno.jsonc` text
 * @param file - The dotenv file the tasks must read, relative to the project
 * @returns The edited manifest and the tasks left for the developer
 */
export function withReadGrant(source: string, file: string): ReadGrant {
  let contents = source;
  const byHand: string[] = [];
  const entries = sectionEntries(source, ['tasks'])
    .filter((entry) => START_TASKS.includes(entry.name) && !reads(entry.value, file))
    .sort((left, right) => right.start - left.start);
  for (const entry of entries) {
    const generated = GENERATED_START.exec(entry.value);
    if (generated === null) byHand.push(entry.name);
    else
      contents =
        contents.slice(0, entry.start) +
        JSON.stringify(`${generated[1]} --allow-read${generated[2]}`) +
        contents.slice(entry.end);
  }
  return {
    contents,
    byHand: START_TASKS.filter((name) => byHand.includes(name)),
  };
}

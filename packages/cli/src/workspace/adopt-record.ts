/**
 * What lets `setu adopt` finish after it was killed.
 *
 * A signal rolls the conversion back in the process itself. SIGKILL and power loss cannot, so the
 * conversion first writes down what it will move, create and rewrite. The next run finds that
 * record without a `setu.workspace.json`, which is written last, and puts the project back before
 * it starts again.
 *
 * @module
 */

import { createHash } from 'node:crypto';
import {
  assertInsideProject,
  type ICliFileSystem,
  joinPath,
  MAX_EXISTING_FILE_BYTES,
  readExistingText,
} from '../utils/file-writer.ts';
import { failureText, isMissingPath } from '../utils/filesystem-errors.ts';
import { escapeName } from '../utils/names.ts';
import { DEVTOOL_ENTRY_MODULE } from '../templates/project-files.ts';
import { type AdoptedFile, moveFile } from './adopt.ts';
import { conversionPaths } from './adopt-files.ts';
import { BUNFIG_FILE } from './library.ts';
import { isMemberName, MEMBERS_DIR } from './manifest.ts';

/** Where the record is while a conversion runs, relative to the project. */
export const ADOPT_RECORD = '.setu-ts/adopt.json';

/** The files a conversion rewrites after it moved them, or replaces where they are. */
export const REWRITTEN_FILES: readonly string[] = [
  'main.ts',
  'dev.ts',
  DEVTOOL_ENTRY_MODULE,
  'package.json',
  'deno.json',
  'deno.jsonc',
  BUNFIG_FILE,
];

/** What a conversion does to a project, every path relative to it. */
export interface AdoptRecord {
  /** The files it moves into the member. */
  readonly moves: readonly AdoptedFile[];
  /** The paths it creates, where the project had nothing or had a file that moved. */
  readonly creates: readonly string[];
  /** The text of the files it moves and then rewrites, or replaces. */
  readonly originals: Readonly<Record<string, string>>;
  /** The checksums of what it wrote to each path, so an edit made after it stopped is seen. */
  readonly written: Readonly<Record<string, readonly string[]>>;
}

const checksum = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

/**
 * Whether a path segment is Git's own folder on any filesystem: some ignore letter case, trailing
 * dots and spaces, invisible characters or what follows a colon, and Windows adds a short name.
 */
function isGitFolder(segment: string): boolean {
  const name = segment
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .replace(/:.*$/su, '')
    .replace(/[. ]+$/, '')
    .toLowerCase();
  return name === '.git' || /^git~\d+$/.test(name);
}

/** Whether a value is a path that stays below the project and out of Git's own folder. */
function isProjectPath(value: unknown): value is string {
  if (typeof value !== 'string' || value === '' || value.startsWith('/')) return false;
  return !value.split(/[\\/]/).some((segment) => segment === '..' || isGitFolder(segment));
}

/**
 * The member a record's files move into, or `undefined` when they do not move as a conversion moves
 * them: each once, to its own path below that one member.
 */
function memberOf(moves: readonly unknown[]): string | undefined {
  const members = new Set<string>();
  const seen = new Set<string>();
  for (const move of moves) {
    const { from, to } = (move ?? {}) as Partial<AdoptedFile>;
    if (!isProjectPath(from) || !isProjectPath(to) || seen.has(from)) return undefined;
    if (!to.startsWith(`${MEMBERS_DIR}/`) || !to.endsWith(`/${from}`)) return undefined;
    seen.add(from);
    members.add(to.slice(MEMBERS_DIR.length + 1, -from.length - 1));
  }
  const [member] = members;
  return members.size === 1 && isMemberName(member!) ? member : undefined;
}

/** Whether a value is the checksums of what was written to one path. */
function isChecksums(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every((sum) => typeof sum === 'string' && /^[0-9a-f]{64}$/.test(sum))
  );
}

/** Reads a record's text, or `undefined` when it is not one a conversion of this project wrote. */
async function parseRecord(
  fs: ICliFileSystem,
  project: string,
  text: string,
): Promise<AdoptRecord | undefined> {
  let value: Partial<Record<keyof AdoptRecord, unknown>> | null;
  try {
    value = JSON.parse(text) as typeof value;
  } catch {
    return undefined;
  }
  const { moves, creates, originals, written } = value ?? {};
  if (!Array.isArray(moves) || !Array.isArray(creates)) return undefined;
  if (typeof originals !== 'object' || originals === null) return undefined;
  if (typeof written !== 'object' || written === null) return undefined;
  const member = memberOf(moves);
  if (member === undefined) return undefined;
  const files = moves as readonly AdoptedFile[];
  const paths = await conversionPaths(fs, project, member);
  if (new Set(creates).size !== creates.length || !creates.every((path) => paths.has(path))) {
    return undefined;
  }
  if (
    !Object.entries(originals).every(
      ([path, contents]) => REWRITTEN_FILES.includes(path) && typeof contents === 'string',
    )
  ) {
    return undefined;
  }
  // A file already in the member's folder does not move, and is rewritten where it is.
  const inMember = REWRITTEN_FILES.map((path) => joinPath(MEMBERS_DIR, member, path));
  const writes = new Set([
    ...paths,
    ...REWRITTEN_FILES,
    ...inMember,
    ...files.map((file) => file.to),
  ]);
  if (!Object.entries(written).every(([path, sums]) => writes.has(path) && isChecksums(sums))) {
    return undefined;
  }
  return {
    moves: files,
    creates,
    originals: originals as Record<string, string>,
    written: written as Record<string, readonly string[]>,
  };
}

/**
 * Whether something is at a path. Only a missing path is absent; any other failure is thrown.
 */
async function exists(fs: ICliFileSystem, path: string): Promise<boolean> {
  try {
    await fs.stat(path);
    return true;
  } catch (cause) {
    if (isMissingPath(cause)) return false;
    throw cause;
  }
}

/**
 * Reads what a killed conversion left written down.
 *
 * @param fs - The filesystem
 * @param project - The project directory (absolute)
 * @returns The record, or `undefined` when no conversion was cut off
 * @throws Error When the record exists and cannot be used
 */
export async function readAdoptRecord(
  fs: ICliFileSystem,
  project: string,
): Promise<AdoptRecord | undefined> {
  const path = joinPath(project, ADOPT_RECORD);
  if (!(await exists(fs, path))) return undefined;
  await assertInsideProject(fs, project, path);
  const record = await parseRecord(fs, project, (await readExistingText(fs, path)) ?? '');
  if (record === undefined) {
    throw new Error(
      `${escapeName(path)} is not a record this version of setu adopt can read. Restore the ` +
        `project from Git, delete that file, then run setu adopt again.`,
    );
  }
  return record;
}

/**
 * Writes down a conversion before its first move.
 *
 * @param fs - The filesystem
 * @param project - The project directory (absolute)
 * @param record - What the conversion is about to do
 */
export async function writeAdoptRecord(
  fs: ICliFileSystem,
  project: string,
  record: AdoptRecord,
): Promise<void> {
  const path = joinPath(project, ADOPT_RECORD);
  await assertInsideProject(fs, project, path);
  await fs.mkdir(joinPath(project, '.setu-ts'), { recursive: true });
  try {
    const bytes = new TextEncoder().encode(`${JSON.stringify(record)}\n`);
    // Replaced whole where the filesystem can, so a run stopped here leaves a record to read.
    if (fs.writeRegularFile !== undefined && bytes.length <= MAX_EXISTING_FILE_BYTES)
      await fs.writeRegularFile(path, bytes, MAX_EXISTING_FILE_BYTES);
    else await fs.writeFile(path, bytes);
  } catch (cause) {
    // Node reports a full disk without the path.
    throw new Error(`${ADOPT_RECORD}: ${failureText(cause)}`, { cause });
  }
}

/**
 * A filesystem that writes down the checksum of each file before it writes the file.
 *
 * @param fs - The filesystem
 * @param project - The project directory (absolute)
 * @param record - The record already on disk
 * @returns The filesystem the conversion writes through
 */
export function recordWrites(
  fs: ICliFileSystem,
  project: string,
  record: AdoptRecord,
): ICliFileSystem {
  const written: Record<string, readonly string[]> = {};
  const note = async (path: string, data: Uint8Array): Promise<void> => {
    const relative = path.slice(project.length + 1);
    written[relative] = [...(written[relative] ?? []), checksum(data)];
    await writeAdoptRecord(fs, project, { ...record, written });
  };
  const create = fs.createNewFile?.bind(fs);
  const replace = fs.writeRegularFile?.bind(fs);
  return {
    ...fs,
    async writeFile(path, data) {
      await note(path, data);
      await fs.writeFile(path, data);
    },
    ...(replace === undefined
      ? {}
      : {
          async writeRegularFile(...args: Parameters<typeof replace>) {
            await note(args[0], args[1]);
            return await replace(...args);
          },
        }),
    ...(create === undefined
      ? {}
      : {
          async createNewFile(...args: Parameters<typeof create>) {
            await note(args[0], args[1]);
            return await create(...args);
          },
        }),
  };
}

/** How much of one of the project's files another holds: all, only its start, or something else. */
async function copyOf(
  fs: ICliFileSystem,
  project: string,
  whole: string,
  copy: string,
): Promise<'whole' | 'start' | 'other'> {
  const read = async (path: string): Promise<Uint8Array> => {
    const target = joinPath(project, path);
    await assertInsideProject(fs, project, target);
    return await fs.readFile(target);
  };
  const bytes = await read(whole);
  const held = await read(copy);
  if (!held.every((byte, index) => byte === bytes[index])) return 'other';
  return held.length === bytes.length ? 'whole' : 'start';
}

/**
 * Finds a file the developer changed after a conversion was cut off, which undoing would overwrite
 * or remove.
 *
 * A stopped conversion leaves a moved file at one place; only the one it was copying is at both.
 * More are at both after files were restored from Git, which leaves the record and the member's
 * folder behind. A text that is neither the old one nor one the conversion wrote is an edit.
 *
 * @param fs - The filesystem
 * @param project - The project directory (absolute)
 * @param record - What that conversion was doing
 * @returns The changed file, relative to the project, or `undefined`
 */
export async function changedSinceCutOff(
  fs: ICliFileSystem,
  project: string,
  record: AdoptRecord,
): Promise<string | undefined> {
  const edited = async (
    path: string,
    original: string | undefined,
    sums = record.written[path],
  ): Promise<boolean> => {
    const target = joinPath(project, path);
    await assertInsideProject(fs, project, target);
    const data = await fs.readFile(target);
    return (
      new TextDecoder('utf-8', { ignoreBOM: true }).decode(data) !== original &&
      sums?.includes(checksum(data)) !== true
    );
  };
  // The run was copying one file at most, so a second shortened copy is an edit.
  let halfCopied = false;
  const isCopy = async (from: string, to: string): Promise<boolean> => {
    const held = await copyOf(fs, project, from, to);
    if (held !== 'start') return held === 'whole';
    if (halfCopied) return false;
    halfCopied = true;
    return true;
  };
  const waiting = new Set<string>();
  const copied = new Map<string, string>();
  for (const { from, to } of record.moves) {
    const here = await exists(fs, joinPath(project, from));
    const there = await exists(fs, joinPath(project, to));
    if (!there) waiting.add(from);
    copied.set(from, to);
    const original = record.originals[from];
    if (here && there && !record.creates.includes(from)) {
      // Undoing removes the copy, so it may hold nothing the old place or the conversion lacks.
      if ((original === undefined || (await edited(to, original))) && !(await isCopy(from, to)))
        return to;
      if (original !== undefined && (await edited(from, original, record.written[to]))) return from;
      continue;
    }
    // Without an old text the file only moves back, edits included.
    if (original === undefined) continue;
    if (there && (await edited(to, original))) return to;
    // Undoing moves a file back before it restores the old text.
    if (here && !there && (await edited(from, original, record.written[to]))) return from;
  }
  const moved = new Set(record.moves.map((move) => move.from));
  const inPlace = Object.keys(record.originals).filter((path) => !moved.has(path));
  for (const path of new Set([...record.creates, ...inPlace])) {
    if (waiting.has(path) || !(await exists(fs, joinPath(project, path)))) continue;
    if (!(await edited(path, record.originals[path]))) continue;
    // The file it was copying is still at its old place, and the copy is whole.
    const copy = copied.get(path);
    if (copy !== undefined && (await isCopy(copy, path))) continue;
    return path;
  }
  return undefined;
}

/**
 * Drops the record of a conversion that finished: `setu.workspace.json` is written last.
 *
 * @param fs - The filesystem
 * @param project - The workspace root (absolute)
 */
export async function dropAdoptRecord(fs: ICliFileSystem, project: string): Promise<void> {
  const path = joinPath(project, ADOPT_RECORD);
  if (!(await exists(fs, path))) return;
  await assertInsideProject(fs, project, path);
  await fs.rm(path);
}

/**
 * Puts a project back as it was before a conversion that was cut off, then drops the record.
 *
 * Every step checks what is on disk, so a run that is itself cut off can be repeated.
 *
 * @param fs - The filesystem
 * @param project - The project directory (absolute)
 * @param record - What that conversion was doing
 * @throws Error When a file cannot be put back; the record stays for the next run
 */
export async function undoCutOffAdoption(
  fs: ICliFileSystem,
  project: string,
  record: AdoptRecord,
): Promise<void> {
  const moved: AdoptedFile[] = [];
  for (const move of record.moves) {
    if (await exists(fs, joinPath(project, move.to))) moved.push(move);
  }
  // A path the conversion writes after a file left it holds the project's own file until that move
  // is done, so it is removed only when the file is at its new place.
  const waiting = new Set(record.moves.filter((move) => !moved.includes(move)).map((m) => m.from));
  for (const path of record.creates) {
    const target = joinPath(project, path);
    if (waiting.has(path) || !(await exists(fs, target))) continue;
    await assertInsideProject(fs, project, target);
    await fs.rm(target);
  }
  for (const move of moved) {
    // A copy across devices keeps the original until the copy is checked.
    if (await exists(fs, joinPath(project, move.from))) {
      await assertInsideProject(fs, project, joinPath(project, move.to));
      await fs.rm(joinPath(project, move.to));
      continue;
    }
    const back = await moveFile(fs, project, { from: move.to, to: move.from });
    if (!back.ok) throw new Error(back.message);
  }
  for (const [path, contents] of Object.entries(record.originals)) {
    const target = joinPath(project, path);
    await assertInsideProject(fs, project, target);
    await fs.writeFile(target, new TextEncoder().encode(contents));
  }
  await fs.rm(joinPath(project, ADOPT_RECORD));
}

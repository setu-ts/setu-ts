/**
 * Path joining and the ordered, overwrite-safe write of generated files.
 *
 * @module
 */

import type { IFileSystem, StatResult } from '@setu-ts/common';
import { EXIT_ERROR, EXIT_OK } from '../constants.ts';
import { isMissingPath, failureMessage, withFailedPath } from './filesystem-errors.ts';
import { InterruptedError, throwIfInterrupted, withWritePhaseClaim } from './interruption.ts';
import { isEditedFile, missingGeneratedLines } from './edited-file.ts';
import { escapeName } from './names.ts';

/** Optional CLI-only handle-based I/O, supplied by the executable's process boundary. */
export interface ICliFileSystem extends IFileSystem {
  /** Opens non-blocking, checks the opened handle is regular, and reads at most maxBytes + 1. */
  readRegularFile?(path: string, maxBytes: number): Promise<Uint8Array>;
  /**
   * Snapshots without following the leaf link, then replaces using a fresh inode and rename.
   * Failures after temp creation starts carry RegularFileWriteError; only those whose
   * `mayHaveChanged` is true (the rename was attempted) are rolled back. Snapshot failures
   * (including close) precede any mutation and need no undo.
   */
  writeRegularFile?(
    path: string,
    bytes: Uint8Array,
    maxExistingBytes: number,
    options?: { readonly secret?: boolean },
  ): Promise<{ before: Uint8Array | undefined }>;
  /**
   * Creates `path` with `bytes` only if nothing exists there, atomically: a temp file beside it is
   * written and closed, then hard-linked into place, which fails rather than replace anything
   * (POSIX link(2) EEXIST). Without hard links it falls back to an O_EXCL create in place, which
   * still never replaces anything but is not atomic: a reader may see the file before its last
   * byte, and a failed write removes it. Returns false,
   * leaving the existing entry untouched, when the path exists (a file, a directory or a link).
   * `secret` creates it owner-only (0600).
   */
  createNewFile?(
    path: string,
    bytes: Uint8Array,
    options?: { readonly secret?: boolean },
  ): Promise<boolean>;
  /** POSIX identity; absent on platforms without getuid and on legacy test filesystems. */
  readonly invokingUid?: number;
  /**
   * Whether the invoking user may write this path: `access(path, W_OK)` for an
   * existing file, else `access` on its directory. Advisory only — the writer's
   * own mapped refusal covers a permission change after the probe. Absent on
   * fakes, where the preflight is skipped.
   */
  canWrite?(path: string): Promise<boolean>;
  /** lstat metadata for agents workspace directory-chain trust checks; never follows the leaf. */
  directoryOwnership?(path: string): Promise<{
    readonly uid: number;
    readonly isSymbolicLink: boolean;
    readonly isDirectory: boolean;
  }>;
  /**
   * Moves a regular file by rename. Metadata only, nothing is opened: `lstat`
   * refuses anything that is not a regular file at `from`, so a link there is
   * never followed and a FIFO is never opened, and `lstat` refuses with EEXIST
   * when anything — file, directory or link — already sits at `to`, so an
   * existing entry is never replaced. The checks are metadata reads, not a lock:
   * between them and the rename another process can still create `to`, which
   * POSIX rename then replaces, remove the source, which the rename then
   * reports, or replace the source, whose replacement the rename then moves. A
   * move across devices surfaces the filesystem's EXDEV for the caller's copy
   * fallback. Absent on fakes and other filesystems without the
   * capability, which keep the copy path.
   */
  renameFile?(from: string, to: string): Promise<void>;
  /**
   * Refuses anything whose own metadata is not a regular file's, read from the
   * leaf without following a link at `path` and without opening it; a missing
   * path refuses with its ENOENT. Installed exactly where {@linkcode renameFile}
   * is: it is that rule, for checks that must run before the first move.
   */
  lstatRegularFile?(path: string): Promise<void>;
}

/** Carries undo bytes when a handle-based write or close fails after the snapshot. */
export class RegularFileWriteError extends Error {
  readonly before: Uint8Array | undefined;
  /** False when the failure provably left the target untouched, so no rollback is due. */
  readonly mayHaveChanged: boolean;

  /** @param before - Previous bytes, or undefined for a file created by this attempt.
   * @param cause - The write or close failure.
   * @param mayHaveChanged - Whether the target may have been altered; defaults to true.
   */
  constructor(before: Uint8Array | undefined, cause: unknown, mayHaveChanged = true) {
    super(failureMessage(cause), { cause });
    this.before = before;
    this.mayHaveChanged = mayHaveChanged;
    this.name = 'RegularFileWriteError';
  }
}

/**
 * One file a schematic asks the command layer to create.
 */
export interface GeneratedFile {
  /** Path to write, relative to the command's target directory. */
  readonly path: string;
  /** The file contents. */
  readonly contents: string;
  /** Exact binary contents, when present; used instead of the text contents. */
  readonly bytes?: Uint8Array;
  /**
   * Marks a file the CLI owns outright and regenerates, exempting it from the
   * overwrite refusal in {@linkcode findExisting}.
   *
   * Used by generated seam barrels and workspace manifests, deployment files,
   * and discovery maps. A failed batch restores their previous bytes.
   *
   * Declared per FILE rather than as a `--force` flag on the command,
   * deliberately: a flag would lift the check for all fourteen schematics, so a
   * mistyped `setu g service user` could clobber hand-written work. A schematic
   * naming the files it owns keeps the exemption to paths the CLI wrote in the
   * first place, and {@linkcode findExisting} is the single chokepoint every
   * write passes through, so it cannot be bypassed elsewhere.
   *
   * Omitted or `false` → current behavior, byte-identical.
   */
  readonly managed?: boolean;
  /**
   * Writes this file only when it does not exist. An existing file belongs to
   * the developer and is left byte-for-byte untouched, without refusal or overwrite.
   * Mutually exclusive with `managed` in meaning; do not combine them.
   */
  readonly createOnly?: boolean;
  /**
   * With {@linkcode managed}: the contents carry the checksum line of
   * `withEditMark`. A file on disk that no longer matches its own line is the
   * developer's: the writer leaves it as it is and reports `kept` with the
   * generated lines it lacks.
   */
  readonly keepEdited?: boolean;
  /**
   * With {@linkcode managed}: the first line the CLI writes into this file.
   * The file is rewritten only while it is absent or its contents on disk still
   * start with this line; a file at the path without it is the developer's, so
   * {@linkcode findExisting} reports it as a collision and the write is refused.
   * A file that cannot be read as UTF-8 text is treated as the developer's.
   */
  readonly ownedMarker?: string;
  /**
   * The file holds, or is a local env file that will hold, a generated secret, so a file this
   * write CREATES is owner-only (`0600`).
   * An existing file keeps the mode it has: the operator's choice. Honoured by the
   * regular-file writer the CLI binary installs; a filesystem without it writes as before.
   */
  readonly secret?: boolean;
  /**
   * The developer's own text this file was edited from. The edit is formatted
   * only when that text already matched the project's formatter, so an edit
   * never reformats lines it did not touch.
   */
  readonly original?: string;
}

/**
 * Joins path segments with `/`, collapsing repeated and trailing separators.
 *
 * Generated paths are always relative and always `/`-separated, so this is
 * sufficient and keeps the package free of a `node:path` import (which would
 * be a runtime-specific API outside `packages/runtime`).
 *
 * @param segments - Path segments; empty segments are ignored
 * @returns The joined path
 */
export function joinPath(...segments: readonly string[]): string {
  const parts: string[] = [];
  for (const segment of segments) {
    for (const part of segment.split('/')) {
      if (part !== '') parts.push(part);
    }
  }
  const joined = parts.join('/');
  return segments[0]?.startsWith('/') ? `/${joined}` : joined;
}

/**
 * Resolves a command's target directory to an absolute path.
 *
 * A relative `--dir` must be anchored to the CLI's working directory here, at
 * the command boundary, so that EVERY downstream consumer agrees on the same
 * location. Filesystem calls would resolve a relative path against the process
 * CWD on their own, but `import()` of a custom schematic would not: prefixing
 * `/` to a relative path resolves it against the filesystem ROOT, which made
 * `--dir some/project` look for schematics in `/some/project`.
 *
 * @param cwd - The CLI's working directory (absolute)
 * @param dir - The `--dir` value, when supplied
 * @returns An absolute, separator-normalized directory
 */
export function resolveDir(cwd: string, dir?: string): string {
  if (dir === undefined || dir === '') return normalizeDots(joinPath(cwd));
  return normalizeDots(dir.startsWith('/') ? joinPath(dir) : joinPath(cwd, dir));
}

/**
 * Resolves `.` and `..` segments in an already-joined absolute path.
 *
 * {@linkcode joinPath} drops empty segments and keeps everything else verbatim,
 * which is right for the generated relative paths it mostly builds — but a
 * `--dir` value comes from a person, and `--dir .` is the obvious way to name the
 * current directory. Left unresolved it produced `/work/svc/.`, which every
 * filesystem call still honours (so nothing failed loudly) while every path
 * PRINTED carried a stray `/./` and, in `setu adopt`, the member name derived from
 * the last segment was literally `.`.
 *
 * A `..` that would climb above the root is dropped rather than escaping it,
 * matching what every filesystem does with `/..`.
 *
 * @param path - An absolute path, already separator-normalized
 * @returns The same path with `.` and `..` segments resolved
 */
function normalizeDots(path: string): string {
  const resolved: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      resolved.pop();
      continue;
    }
    resolved.push(part);
  }
  return path.startsWith('/') ? `/${resolved.join('/')}` : resolved.join('/');
}

/**
 * Converts a filesystem path to an absolute `file:` URL suitable for `import()`.
 *
 * Callers must pass an already-absolute path — {@linkcode resolveDir} is what
 * guarantees that. A relative path would be resolved against the filesystem
 * root, which is the M34 defect this helper centralizes so it cannot recur in
 * two places.
 *
 * @param path - An absolute filesystem path
 * @returns The `file:` URL
 */
export function toFileUrl(path: string): string {
  return new URL(path.startsWith('/') ? path : `/${path}`, 'file://').href;
}

/**
 * Returns the parent directory of a path, or `''` when it has no parent.
 *
 * @param path - The path to inspect
 * @returns The parent directory
 */
export function dirName(path: string): string {
  const index = path.lastIndexOf('/');
  if (index <= 0) return index === 0 ? '/' : '';
  return path.slice(0, index);
}

/** Raised when a path the CLI would touch resolves outside the project through a link. */
export class PathEscapesProjectError extends Error {
  /** The refused path itself, absolute — never the link target the message names. */
  readonly path: string;
  /**
   * @param message - The single-line, escaped explanation
   * @param path - The path the refusal is about, absolute
   * @param options - Standard error options; a wrapped filesystem failure
   *   rides as `cause`, so a caller can rethrow the environment's errno error
   */
  constructor(message: string, path: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PathEscapesProjectError';
    this.path = path;
  }
}

/**
 * `/`-separated, with `.` and `..` resolved lexically, so prefix comparison is sound.
 *
 * @param path - An absolute path in any separator form
 * @returns The path in the CLI's comparison form
 */
export function normalizeAbsolute(path: string): string {
  const parts: string[] = [];
  for (const part of path.replaceAll('\\', '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

/**
 * A path as the filesystem resolves it: `realPath` of its deepest existing
 * ancestor, with the not-yet-existing remainder appended. A missing component
 * that its parent nevertheless LISTS is a dangling link — writing through it
 * would create its target — so it is reported, never treated as absent.
 *
 * Exported for the shared symlinked-member refusal (`utils/symlinked-member.ts`),
 * which checks a member's real path the same way this function does.
 *
 * @param fs - The filesystem to resolve through
 * @param path - The path to resolve (absolute)
 * @returns The path as the filesystem would resolve it
 * @throws {PathEscapesProjectError} When the path cannot be verified
 */
export async function canonicalPath(fs: IFileSystem, path: string): Promise<string> {
  if (fs.realPath === undefined) {
    throw new PathEscapesProjectError(
      `Cannot verify that ${escapeName(path)} stays inside the project: this filesystem ` +
        'cannot resolve links, so nothing is written.',
      path,
    );
  }
  const suffix: string[] = [];
  let probe = normalizeAbsolute(path);
  for (;;) {
    try {
      const real = normalizeAbsolute(await fs.realPath(probe));
      return suffix.length === 0 ? real : normalizeAbsolute(`${real}/${suffix.join('/')}`);
    } catch (cause) {
      if (!isMissingPath(cause)) {
        // The errno failure rides as `cause`: the refusal itself names only
        // the path, while a caller that must propagate the environment's
        // failure (an unreadable directory, EACCES for one) reads it there —
        // matched by code, never by message text.
        throw new PathEscapesProjectError(
          `Cannot resolve ${escapeName(probe)}: ${escapeName(failureMessage(cause))}.`,
          probe,
          { cause },
        );
      }
      const parent = dirName(probe);
      if (parent === probe || parent === '') {
        return normalizeAbsolute(`${probe}/${suffix.join('/')}`);
      }
      const name = probe.slice(parent === '/' ? 1 : parent.length + 1);
      try {
        if ((await fs.readdir(parent)).includes(name)) {
          throw new PathEscapesProjectError(
            `${escapeName(probe)} is a link to something that does not exist; Setu will not ` +
              'write through it. Remove the link, then run this again.',
            probe,
          );
        }
      } catch (listing) {
        if (listing instanceof PathEscapesProjectError) throw listing;
        // An unlistable parent resolves on the next step or fails there.
      }
      suffix.unshift(name);
      probe = parent;
    }
  }
}

/**
 * Refuses a path that does not resolve to exactly its place under `root` — one
 * reached through a symbolic link, whether the link points outside the project or
 * merely elsewhere inside it. A project reached through a linked PARENT directory
 * is fine: the root is resolved the same way, so only links INSIDE it are refused.
 *
 * @param fs - The filesystem to resolve through
 * @param root - The project or workspace root (absolute)
 * @param target - The path about to be read for a move or written (absolute)
 * @throws {PathEscapesProjectError} When the target leaves `root` or cannot be verified
 */
export async function assertInsideProject(
  fs: IFileSystem,
  root: string,
  target: string,
): Promise<void> {
  // `\\` is an ordinary filename character on POSIX, so rewriting it into a
  // separator would check a different path from the one then written. The CLI
  // never plans one below a root, so any there is project-supplied: refused.
  const below = target.startsWith(root) ? target.slice(root.length) : target;
  if (below.includes('\\')) {
    throw new PathEscapesProjectError(
      `${escapeName(target)} contains a backslash below ${escapeName(root)}; Setu refuses ` +
        'such paths because they name a different file on each platform.',
      target,
    );
  }
  const lexicalRoot = normalizeAbsolute(root);
  const lexicalTarget = normalizeAbsolute(target);
  const prefix = lexicalRoot === '/' ? '/' : `${lexicalRoot}/`;
  if (!lexicalTarget.startsWith(prefix)) {
    throw new PathEscapesProjectError(
      `${escapeName(target)} is outside ${escapeName(root)}; nothing is written.`,
      target,
    );
  }
  const relative = lexicalTarget.slice(prefix.length);
  const realRoot = await canonicalPath(fs, lexicalRoot);
  const realTarget = await canonicalPath(fs, lexicalTarget);
  if (realTarget !== normalizeAbsolute(`${realRoot}/${relative}`)) {
    throw new PathEscapesProjectError(
      `${escapeName(target)} resolves to ${escapeName(realTarget)} through a symbolic link; ` +
        'Setu will not read or write through links inside a project. Replace the link with ' +
        'the files it points at, or remove it, then run this again.',
      target,
    );
  }
}

/**
 * Resolves `target` and refuses when its real path leaves `root`, without
 * requiring the path to be reached by its own name. A read through a link to
 * another file INSIDE the project stays inside the project, so — unlike
 * {@linkcode assertInsideProject}, whose identity check ends the directory
 * cycles a traversal would follow — a read, which enters nothing, needs only
 * containment. A link whose target cannot be resolved is a refusal, not an
 * absence: the caller answers as for an unreadable path.
 *
 * @param fs - The filesystem to resolve through
 * @param root - The project root the read must stay inside (absolute)
 * @param target - The path about to be read (absolute)
 * @returns The target's real path, inside `root`
 * @throws {PathEscapesProjectError} When the real path leaves `root`, or when
 *   either path cannot be resolved (a dangling link included)
 */
export async function assertRealPathInside(
  fs: IFileSystem,
  root: string,
  target: string,
): Promise<string> {
  // `\\` is an ordinary filename character on POSIX, so rewriting it into a
  // separator would read a different path from the one named — the same name
  // rule {@linkcode assertInsideProject} applies before it writes. The CLI
  // never reads one below a root, so any there is project-supplied: refused
  // before any path is resolved, so what it would resolve to cannot matter.
  const below = target.startsWith(root) ? target.slice(root.length) : target;
  if (below.includes('\\')) {
    throw new PathEscapesProjectError(
      `${escapeName(target)} contains a backslash below ${escapeName(root)}; Setu refuses ` +
        'such paths because they name a different file on each platform.',
      target,
    );
  }
  const realRoot = await canonicalPath(fs, root);
  const realTarget = await canonicalPath(fs, target);
  const prefix = realRoot === '/' ? '/' : `${realRoot}/`;
  if (realTarget !== realRoot && !realTarget.startsWith(prefix)) {
    throw new PathEscapesProjectError(
      `${escapeName(target)} resolves to ${escapeName(realTarget)} outside ${escapeName(root)}; ` +
        'Setu does not read files outside the project. Replace the link with the file it points at.',
      target,
    );
  }
  return realTarget;
}

/**
 * Returns the first path planned more than once, if any.
 *
 * The overwrite check probes the filesystem, so it cannot see two entries with
 * the same path inside a single plan; those would both be written, the last
 * silently winning. A template emitting `deno.json` would overwrite the
 * framework's, and a workspace member's discovery module emitted by both its
 * host and the regeneration pass would overwrite itself.
 *
 * @param files - The planned files, in write order
 * @returns The duplicated path, or undefined when every path is distinct
 */
export function firstDuplicatePath(files: readonly GeneratedFile[]): string | undefined {
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file.path)) return file.path;
    seen.add(file.path);
  }
  return undefined;
}

/**
 * Returns the paths in `files` that already exist on `fs` and would be
 * overwritten.
 *
 * A file marked {@linkcode GeneratedFile.managed} is skipped: the CLI generated
 * it and regenerates it, so rewriting it destroys nothing the developer authored.
 * One that also names an {@linkcode GeneratedFile.ownedMarker} is reported when
 * the file on disk does not start with that marker.
 * A create-only file is never a collision: an existing path is kept untouched.
 *
 * @param fs - The filesystem to probe
 * @param files - The planned files
 * @returns The subset of unmanaged paths that already exist, in plan order
 */
export async function findExisting(
  fs: IFileSystem,
  files: readonly GeneratedFile[],
): Promise<readonly string[]> {
  const existing: string[] = [];
  for (const file of files) {
    if (file.managed === true) {
      if (file.ownedMarker !== undefined && !(await stillOwned(fs, file.path, file.ownedMarker)))
        existing.push(file.path);
      continue;
    }
    try {
      await fs.stat(file.path);
      if (file.createOnly !== true) existing.push(file.path);
    } catch (cause) {
      // Only a positive missing-path response is safe to treat as absent. An
      // access or I/O error must stop before the writer can touch this path.
      if (!isMissingPath(cause)) throw cause;
    }
  }
  return existing;
}

/**
 * Reports whether a managed path is absent or still starts with the CLI's marker.
 *
 * @param fs - The filesystem to read through
 * @param path - The managed path
 * @param marker - The first line the CLI writes into it
 * @returns `false` when a file there was written by someone else, or cannot be read as text
 */
async function stillOwned(fs: IFileSystem, path: string, marker: string): Promise<boolean> {
  let text: string | undefined;
  try {
    text = await readExistingText(fs, path);
  } catch {
    return false;
  }
  return text === undefined || text.startsWith(marker);
}

/**
 * Builds recovery guidance when every collision is debris beneath one directory
 * the current command intended to create.
 *
 * The caller supplies that directory explicitly: deriving it from a common
 * path prefix could recommend deleting an established source directory.
 */
export function interruptedRunRetryHint(
  existing: readonly string[],
  wouldCreateDirectory: string,
): string | undefined {
  if (existing.length === 0) return undefined;
  const directory = wouldCreateDirectory.replace(/\/+$/, '');
  const prefix = `${directory}/`;
  if (!existing.every((path) => path.startsWith(prefix))) return undefined;
  return `If an earlier run was interrupted before this change, delete ${escapeName(
    directory,
  )} and run this again.`;
}

/** One attempted write, recorded before the filesystem can partially modify it. */
interface FileUndo {
  readonly path: string;
  readonly before: Uint8Array | undefined;
}

/**
 * One journaled mutation, in the order it happened: a snapshotted write or
 * remove, or a rename whose undo is the reverse rename.
 */
type JournalUndo =
  | ({ readonly kind: 'bytes' } & FileUndo)
  | { readonly kind: 'rename'; readonly from: string; readonly to: string };

/** The observable result of one planned file write. */
export interface WriteOutcome {
  readonly path: string;
  readonly outcome: 'created' | 'updated' | 'unchanged' | 'kept';
  /** With `kept`: the generated lines the edited file does not have. */
  readonly missing?: readonly string[];
}

/**
 * The lines to print about an edited file the CLI left alone.
 *
 * @param outcome - The file's outcome
 * @returns The lines, or none for a file that was not kept or lacks nothing
 */
export function keptFileLines(outcome: WriteOutcome): readonly string[] {
  if (outcome.missing === undefined || outcome.missing.length === 0) return [];
  return [
    `You edited ${escapeName(outcome.path)}, so it was left as it is. Add these lines if you need them:`,
    ...outcome.missing.map((line) => `  ${escapeName(line)}`),
  ];
}

/**
 * The one dry-run line for a classified outcome: a write in the plan's future
 * tense, a byte-identical file as the no-op it is.
 *
 * @param outcome - The classification of one planned file
 * @returns The line to print
 */
export function formatDryRunOutcome(outcome: WriteOutcome): string {
  return outcome.outcome === 'unchanged'
    ? `unchanged ${escapeName(outcome.path)}`
    : outcome.outcome === 'kept'
      ? [`would keep ${escapeName(outcome.path)}`, ...keptFileLines(outcome)].join('\n')
      : `would ${outcome.outcome === 'created' ? 'create' : 'update'} ${escapeName(outcome.path)}`;
}

function outcomeFor(path: string, before: Uint8Array | undefined, after: Uint8Array): WriteOutcome {
  return {
    path,
    outcome:
      before === undefined
        ? 'created'
        : before.length === after.length && before.every((byte, index) => byte === after[index])
          ? 'unchanged'
          : 'updated',
  };
}

/** Creates missing parents individually so only directories we created are removed. */
async function ensureDirectory(
  fs: IFileSystem,
  path: string,
  created: string[],
  known: Set<string>,
  signal?: AbortSignal,
): Promise<void> {
  throwIfInterrupted(signal);
  if (path === '' || path === '/' || known.has(path)) return;
  try {
    await fs.stat(path);
    known.add(path);
    return;
  } catch (cause) {
    if (!isMissingPath(cause)) throw cause;
  }
  await ensureDirectory(fs, dirName(path), created, known, signal);
  throwIfInterrupted(signal);
  await fs.mkdir(path);
  created.push(path);
  known.add(path);
}

/**
 * The largest existing file the CLI reads before classifying or overwriting a
 * file it generates; generated files are far smaller.
 */
export const MAX_EXISTING_FILE_BYTES: number = 1024 * 1024;

/**
 * Reads a file's text, reporting absence as an empty string.
 *
 * A barrel that does not exist yet names nothing, and a project with no
 * `setu.config.ts` registers nothing by hand — both are ordinary states rather than
 * errors, and both mean "no evidence", which an empty source expresses exactly.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root directory (absolute), which the read must stay inside
 * @param path - The absolute path to read
 * @returns The text, or `''` when it cannot be read or is not a regular file under the cap
 */
export async function readTextOrEmpty(fs: IFileSystem, dir: string, path: string): Promise<string> {
  try {
    // A committed link at a CLI-owned path must not move the read outside the
    // project, whose content `check` would then quote: when links can be
    // resolved, a file whose real path leaves the project counts as no
    // evidence without being opened. A link to another file inside the project
    // is ordinary evidence. Without `realPath` there is nothing to resolve, so
    // the read stays as before.
    if (fs.realPath !== undefined) await assertRealPathInside(fs, dir, path);
    // A committed link or special file at a CLI-owned path (a link to
    // `/dev/zero`) would otherwise read forever; only a regular file under the
    // cap counts as evidence. The writer refuses the same path by name.
    const stat = await fs.stat(path);
    if (!stat.isFile || stat.size > MAX_EXISTING_FILE_BYTES) return '';
    return new TextDecoder().decode(await fs.readFile(path));
  } catch {
    return '';
  }
}

/**
 * Captures bytes at the write boundary, never interpreting unreadability as
 * absence.
 *
 * Checked before it is read: a CLI-owned path is predictable, so a repository
 * can commit a link or a special file there — a link to `/dev/zero` reads
 * forever and a FIFO never returns. `stat` (which follows links) runs first,
 * and only a regular file under {@linkcode MAX_EXISTING_FILE_BYTES} is opened
 * at all. A missing path still means "not there yet".
 */
async function previousBytes(fs: IFileSystem, path: string): Promise<Uint8Array | undefined> {
  let stat: StatResult;
  try {
    stat = await fs.stat(path);
  } catch (cause) {
    if (!isMissingPath(cause)) throw cause;
    return undefined;
  }
  if (!stat.isFile) {
    throw new Error(
      `${escapeName(path)} is not a regular file; the CLI will not read or replace it.`,
    );
  }
  if (stat.size > MAX_EXISTING_FILE_BYTES) {
    throw new Error(
      `${escapeName(path)} is ${stat.size} bytes, larger than the 1 MiB the CLI will read ` +
        'for a file it generates.',
    );
  }
  try {
    return (await fs.readFile(path)).slice();
  } catch (cause) {
    if (!isMissingPath(cause)) throw cause;
    return undefined;
  }
}

/**
 * Refuses a file a conversion could not move, before anything moves.
 *
 * The rule is the move's own. Where the filesystem renames
 * ({@linkcode ICliFileSystem.renameFile}), the move and the journal's undo never
 * read the source, so a source only has to be an existing regular file:
 * {@linkcode ICliFileSystem.lstatRegularFile} checks that from the leaf's own
 * metadata, without following a link at the path and without opening it — a
 * FIFO, whose open blocks until a writer appears, is never opened — and size no
 * longer matters. Without the capability the move is a copy inside the journaled
 * transaction, whose `rm` snapshots the source through {@linkcode previousBytes}:
 * an existing regular file of at most {@linkcode MAX_EXISTING_FILE_BYTES},
 * readable. Either way, applying the rule up front turns a failure that would
 * otherwise surface only after earlier files have moved — and be rolled back —
 * into a refusal before the first move.
 *
 * @param fs - The filesystem the move will run through
 * @param path - The file about to be moved
 * @throws {Error} When the path is missing, is not a regular file, or — where
 *   the move is a copy — is larger than {@linkcode MAX_EXISTING_FILE_BYTES} or
 *   cannot be read
 */
export async function assertMovableSource(fs: ICliFileSystem, path: string): Promise<void> {
  const leaf = fs.renameFile === undefined ? undefined : fs.lstatRegularFile;
  try {
    if (leaf !== undefined) {
      // `.call` because an adapter may implement the capability on a prototype
      // and rely on `this`.
      await leaf.call(fs, path);
      return;
    }
    if ((await previousBytes(fs, path)) !== undefined) return;
  } catch (cause) {
    if (!isMissingPath(cause)) throw cause;
  }
  throw new Error(`${escapeName(path)} is no longer there; run setu adopt again.`);
}

/**
 * Reads a developer-owned text file the CLI only inspects. The executable checks
 * the opened handle and bounds the read; filesystems without that optional CLI
 * capability retain the stat-then-read fallback.
 *
 * @param fs - The filesystem to read through
 * @param path - The file to read
 * @returns The decoded text, or `undefined` when the path does not exist
 * @throws {Error} When the path is not a regular file, is larger than 1 MiB, or
 *   is not valid UTF-8
 */
export async function readExistingText(
  fs: ICliFileSystem,
  path: string,
): Promise<string | undefined> {
  if (fs.readRegularFile !== undefined) {
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        await fs.readRegularFile(path, MAX_EXISTING_FILE_BYTES),
      );
    } catch (cause) {
      if (!isMissingPath(cause)) throw cause;
      return undefined;
    }
  }
  let stat: StatResult;
  try {
    stat = await fs.stat(path);
  } catch (cause) {
    if (!isMissingPath(cause)) throw cause;
    return undefined;
  }
  if (!stat.isFile || stat.size > MAX_EXISTING_FILE_BYTES)
    throw new Error(`${path}: expected a regular file at most 1 MiB`);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      await fs.readFile(path),
    );
  } catch (cause) {
    if (!isMissingPath(cause)) throw cause;
    return undefined;
  }
}

/** Classifies a write plan without mutating the filesystem. */
export async function classifyFiles(
  fs: IFileSystem,
  files: readonly GeneratedFile[],
): Promise<readonly WriteOutcome[]> {
  const encoder = new TextEncoder();
  const outcomes: WriteOutcome[] = [];
  for (const file of files) {
    if (await keepCreateOnly(fs, file)) {
      outcomes.push({ path: file.path, outcome: 'unchanged' });
      continue;
    }
    const kept = await keptEdited(fs, file);
    if (kept !== undefined) {
      outcomes.push(kept);
      continue;
    }
    outcomes.push(
      outcomeFor(
        file.path,
        await previousBytes(fs, file.path),
        file.bytes ?? encoder.encode(await withDiskLineEnds(fs, file)),
      ),
    );
  }
  return outcomes;
}

/**
 * A text file's contents with the line ends its copy on disk uses, so a project
 * checked out with Windows line ends keeps them.
 *
 * @param fs - The filesystem
 * @param file - The planned file
 * @returns The contents, with `\r\n` when every line on disk ends that way
 */
async function withDiskLineEnds(fs: IFileSystem, file: GeneratedFile): Promise<string> {
  let disk: string;
  try {
    disk = new TextDecoder().decode(await previousBytes(fs, file.path));
  } catch {
    // The write itself reports a target it may not read or replace.
    return file.contents;
  }
  return withLineEndsOf(disk, file.contents);
}

/**
 * Generated text as the writer puts it over a file that exists.
 *
 * @param disk - The file's current text
 * @param contents - The generated text
 * @returns The contents, with `\r\n` when every line on disk ends that way
 */
export function withLineEndsOf(disk: string, contents: string): string {
  return disk.includes('\r\n') && !/(?<!\r)\n/.test(disk)
    ? contents.replace(/\r?\n/g, '\r\n')
    : contents;
}

/** The outcome of a file the developer edited, or `undefined` when the CLI may write it. */
async function keptEdited(
  fs: ICliFileSystem,
  file: GeneratedFile,
): Promise<WriteOutcome | undefined> {
  if (file.keepEdited !== true) return undefined;
  const text = await readExistingText(fs, file.path);
  if (text === undefined || !isEditedFile(text)) return undefined;
  return {
    path: file.path,
    outcome: 'kept',
    missing: missingGeneratedLines(text, file.contents),
  };
}

/** Probes existence without reading or normalizing an application-owned file. */
async function keepCreateOnly(fs: IFileSystem, file: GeneratedFile): Promise<boolean> {
  if (file.createOnly !== true) return false;
  try {
    await fs.stat(file.path);
    return true;
  } catch (cause) {
    if (!isMissingPath(cause)) throw cause;
    return false;
  }
}

/**
 * Runs the writer's containment check for a dry run, printing the real run's
 * refusal as a `WOULD REFUSE:` line: a target a link takes out of the project is
 * refused by the plan exactly as by the write.
 *
 * @param deps - The filesystem and the error sink
 * @param files - The planned files
 * @param root - The root the real run writes under
 * @returns Whether the plan is refused
 */
export async function refusedDryRunContainment(
  deps: { readonly fs: IFileSystem; readonly error: (line: string) => void },
  files: readonly GeneratedFile[],
  root: string,
): Promise<boolean> {
  try {
    await preflightWrites(deps.fs, files, root);
    return false;
  } catch (cause) {
    if (!(cause instanceof PathEscapesProjectError)) throw cause;
    deps.error(`WOULD REFUSE: ${cause.message}`);
    return true;
  }
}

/**
 * Reports the same refusals and file outcomes as a real write, without writing.
 *
 * A plan with any collision refuses the WHOLE batch before its first write, so
 * the dry run prints only the refusal lines — no `would create` for a file a
 * refused run never writes — and exits with the error code. Given the write
 * root, it runs the writer's own containment check first, so a target the real
 * run refuses (one beneath a link) is refused here too. Otherwise every file is
 * classified from the bytes the real run would write.
 *
 * @param deps - The filesystem and output sinks
 * @param files - The planned files
 * @param root - The root the real run writes under; omitted only by a caller
 *   that runs {@linkcode preflightWrites} itself
 * @param drift - Set to `found` when the real run would create or change a file
 * @returns The error exit code for a refusal, otherwise the success exit code
 */
export async function reportDryRunPlan(
  deps: {
    readonly fs: IFileSystem;
    readonly log: (line: string) => void;
    readonly error: (line: string) => void;
  },
  files: readonly GeneratedFile[],
  root?: string,
  drift?: { found: boolean },
): Promise<number> {
  if (root !== undefined && (await refusedDryRunContainment(deps, files, root))) return EXIT_ERROR;
  const existing = await findExisting(deps.fs, files);
  if (existing.length > 0) {
    // A refused run writes nothing at all, so the plan prints only the refusal
    // lines — no `would create` for a file it would never write.
    for (const path of existing) deps.error(`WOULD REFUSE: ${escapeName(path)} already exists`);
    return EXIT_ERROR;
  }
  for (const outcome of await classifyFiles(deps.fs, files)) {
    deps.log(formatDryRunOutcome(outcome));
    if (drift !== undefined && outcome.outcome !== 'unchanged' && outcome.outcome !== 'kept')
      drift.found = true;
  }
  return EXIT_OK;
}

/** Restores even a write that rejected after truncating its target. */
async function restoreFile(fs: ICliFileSystem, undo: FileUndo): Promise<void> {
  const { before } = undo;
  if (before === undefined) {
    try {
      await fs.rm(undo.path);
    } catch (cause) {
      if (!isMissingPath(cause)) throw cause;
    }
    return;
  }
  // A write refused before any mutation leaves the target exactly as it was.
  // Rewriting it would fail on a read-only file and report a rollback failure
  // for a rollback with nothing left to do — the "rollback incomplete: …/.dockerignore:
  // not writable" a refused credentials run used to print.
  const current = await previousBytes(fs, undo.path);
  if (current?.length === before.length && current.every((byte, index) => byte === before[index]))
    return;
  if (fs.writeRegularFile !== undefined) {
    await fs.writeRegularFile(undo.path, before, MAX_EXISTING_FILE_BYTES);
    return;
  }
  await fs.writeFile(undo.path, before);
}

/**
 * The containment check {@link writeFiles} runs on a batch before its first
 * write, for a dry run that must refuse exactly what the real run refuses: every
 * target except an existing create-only file (kept, link or not) must resolve
 * inside `root`.
 *
 * @param fs - The filesystem to resolve through
 * @param files - The batch the real run would write
 * @param root - The project root every target must stay inside
 * @throws {PathEscapesProjectError} When a target resolves outside the root or through a link
 */
export async function preflightWrites(
  fs: IFileSystem,
  files: readonly GeneratedFile[],
  root: string,
): Promise<void> {
  for (const file of files) {
    if (!(await keepCreateOnly(fs, file))) await assertInsideProject(fs, root, file.path);
  }
}

/**
 * Writes every file in order and compensates for a caught filesystem failure.
 *
 * The caller owns the overwrite preflight. Each attempted write captures its
 * prior bytes; failure restores them, removes new files, and removes only this
 * batch's empty directories. This is not crash-atomic storage or a lock against
 * concurrent editors. A handled interruption signal reaches the same rollback;
 * SIGKILL, power loss, and other unhandled termination cannot execute it.
 *
 * @param fs - The filesystem to write through
 * @param files - The files to create
 * @param options - Cooperative interruption signal checked between writes
 * @throws The original failure, or an AggregateError naming incomplete recovery
 */
export function writeFiles(
  fs: ICliFileSystem,
  files: readonly GeneratedFile[],
  options: { readonly root: string; readonly signal?: AbortSignal },
): Promise<readonly WriteOutcome[]> {
  // No command-level claim here: the dispatched command holds the interrupt for
  // its whole run (src/cli.ts), and the batch below takes the write-phase claim
  // itself — a second signal during a write or the rollback does nothing, so
  // the tree ends restored.
  return writeBatch(fs, files, options);
}

async function writeBatch(
  fs: ICliFileSystem,
  files: readonly GeneratedFile[],
  options: { readonly root: string; readonly signal?: AbortSignal },
): Promise<readonly WriteOutcome[]> {
  // Every target we may write is checked BEFORE the first write, so a link at
  // a write target refuses the whole batch. Existing create-only paths are kept
  // without opening them, including when the application uses a link there.
  // assertInsideProject checks the parents; the Node writer replaces the leaf
  // via rename. Agents workspace writes also check directory ownership:
  // a chain owned by the invoking user cannot be rearranged by another user.
  // Other writes still resolve parents by name.
  await preflightWrites(fs, files, options.root);
  // The whole journaled phase — every write below and the rollback a failure
  // triggers — runs under the write-phase claim: one Ctrl-C can arrive twice
  // (npm forwards it and the terminal sends it, milliseconds apart), and the
  // second copy must do nothing while a write is in flight, so the rollback the
  // first one starts completes with the tree restored.
  return await withWritePhaseClaim(options.signal, async (): Promise<readonly WriteOutcome[]> => {
    const encoder = new TextEncoder();
    const directories: string[] = [];
    const known = new Set<string>();
    const attempted: FileUndo[] = [];
    const outcomes: WriteOutcome[] = [];
    let writing: string | undefined;
    try {
      for (const file of files) {
        writing = file.path;
        throwIfInterrupted(options.signal);
        if (await keepCreateOnly(fs, file)) {
          outcomes.push({ path: file.path, outcome: 'unchanged' });
          continue;
        }
        const kept = await keptEdited(fs, file);
        if (kept !== undefined) {
          outcomes.push(kept);
          continue;
        }
        // A create-only target kept during preflight may have disappeared since.
        if (file.createOnly === true) await assertInsideProject(fs, options.root, file.path);
        await ensureDirectory(fs, dirName(file.path), directories, known, options.signal);
        const bytes = file.bytes ?? encoder.encode(await withDiskLineEnds(fs, file));
        let before: Uint8Array | undefined;
        if (file.createOnly === true && fs.createNewFile !== undefined) {
          // An exclusive create, not a check-then-write: the kernel publishes the
          // bytes only where nothing exists, so a file that appeared since the
          // keepCreateOnly check above is kept, never replaced. `false` leaves
          // nothing of ours to roll back.
          const created = await fs.createNewFile(
            file.path,
            bytes,
            file.secret === true ? { secret: true } : undefined,
          );
          if (!created) {
            outcomes.push({ path: file.path, outcome: 'unchanged' });
            continue;
          }
          // A later failure in the batch removes this file: its undo bytes are absent.
          attempted.push({ path: file.path, before: undefined });
        } else if (fs.writeRegularFile !== undefined) {
          try {
            ({ before } =
              file.secret === true
                ? await fs.writeRegularFile(file.path, bytes, MAX_EXISTING_FILE_BYTES, {
                    secret: true,
                  })
                : await fs.writeRegularFile(file.path, bytes, MAX_EXISTING_FILE_BYTES));
          } catch (cause) {
            // A failure before the rename left the target untouched: undoing it would only
            // risk reporting a spurious incomplete rollback, or removing a file another
            // process created at an absent target meanwhile.
            if (cause instanceof RegularFileWriteError && cause.mayHaveChanged)
              attempted.push({ path: file.path, before: cause.before });
            throw cause;
          }
          attempted.push({ path: file.path, before });
        } else {
          before = await previousBytes(fs, file.path);
          attempted.push({ path: file.path, before });
          await fs.writeFile(file.path, bytes);
        }
        throwIfInterrupted(options.signal);
        outcomes.push(outcomeFor(file.path, before, bytes));
      }
      // A kept create-only file skips the per-file check above, so a signal
      // that arrived during its last check still rolls the batch back here.
      throwIfInterrupted(options.signal);
      return outcomes;
    } catch (error) {
      const cause =
        error instanceof InterruptedError || writing === undefined
          ? error
          : withFailedPath(error, writing);
      // Already under the phase claim taken above: a signal during the
      // rollback does nothing, so it completes and the tree is back before
      // the run ends.
      const failures: Error[] = [];
      const recover = async (path: string, action: () => Promise<void>): Promise<void> => {
        try {
          await action();
        } catch (error) {
          failures.push(new Error(`${path}: ${failureMessage(error)}`, { cause: error }));
        }
      };
      for (const undo of attempted.reverse()) {
        await recover(undo.path, () => restoreFile(fs, undo));
      }
      for (const path of directories.reverse()) {
        await recover(path, () => fs.rm(path));
      }
      if (failures.length > 0) {
        throw new AggregateError(
          [cause, ...failures],
          `${failureMessage(cause)}; rollback incomplete: ${failures.map(failureMessage).join('; ')}`,
          { cause: error },
        );
      }
      throw cause;
    }
  });
}

/**
 * Journals a relocation and its write batches as one interruption recovery unit.
 *
 * Only paths mutated by the operation are restored. Directory removal is limited
 * to empty directories: callers must never recursively delete populated trees.
 * Ordinary returned refusals retain the caller's existing recovery policy.
 *
 * @param fs - The underlying filesystem
 * @param operation - Performs relocation and writes through the journaled filesystem
 * @param signal - Interruption observed before and after each mutation
 * @returns The operation's result after its final interruption check
 */
export async function withFileTransaction<T>(
  fs: ICliFileSystem,
  operation: (journaled: ICliFileSystem) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const undos: JournalUndo[] = [];
  const recordedBytes = new Set<string>();
  const created: string[] = [];
  const removed: string[] = [];
  const known = new Set<string>();
  // Bound once: the journaled method closes over it, and an adapter may
  // implement the capability on a prototype and rely on `this`.
  const createNewFile = fs.createNewFile?.bind(fs);
  const writeRegularFile = fs.writeRegularFile?.bind(fs);
  const renameFile = fs.renameFile?.bind(fs);
  const remember = async (path: string): Promise<void> => {
    if (recordedBytes.has(path)) return;
    recordedBytes.add(path);
    undos.push({ kind: 'bytes', path, before: await previousBytes(fs, path) });
  };
  const journaled: ICliFileSystem = {
    // Adapters may implement their methods on a prototype and rely on `this`.
    readFile: fs.readFile.bind(fs),
    stat: fs.stat.bind(fs),
    readdir: fs.readdir.bind(fs),
    ...(fs.realPath === undefined ? {} : { realPath: fs.realPath.bind(fs) }),
    ...(fs.readStream === undefined ? {} : { readStream: fs.readStream.bind(fs) }),
    async writeFile(path, data) {
      throwIfInterrupted(signal);
      await remember(path);
      await fs.writeFile(path, data);
      throwIfInterrupted(signal);
    },
    // Without this the writer's batch would fall back to plain `writeFile`
    // inside the transaction and drop the `secret` option: the dotenv file a
    // transaction writes would keep the process umask instead of 0600. The
    // undo is journalled exactly as `writeFile`'s is.
    ...(writeRegularFile === undefined
      ? {}
      : {
          async writeRegularFile(
            path: string,
            bytes: Uint8Array,
            maxExistingBytes: number,
            options?: { readonly secret?: boolean },
          ): Promise<{ before: Uint8Array | undefined }> {
            throwIfInterrupted(signal);
            await remember(path);
            const written = await writeRegularFile(path, bytes, maxExistingBytes, options);
            throwIfInterrupted(signal);
            return written;
          },
        }),
    ...(createNewFile === undefined
      ? {}
      : {
          async createNewFile(
            path: string,
            bytes: Uint8Array,
            options?: { readonly secret?: boolean },
          ): Promise<boolean> {
            throwIfInterrupted(signal);
            const made = await createNewFile(path, bytes, options);
            // A file this call created rolls back by removal: its undo bytes
            // are absent, exactly as `remember` records a brand-new file. On
            // `false` the entry at the path is someone else's: record nothing.
            if (made && !recordedBytes.has(path)) {
              recordedBytes.add(path);
              undos.push({ kind: 'bytes', path, before: undefined });
            }
            throwIfInterrupted(signal);
            return made;
          },
        }),
    async mkdir(path, options) {
      throwIfInterrupted(signal);
      if (options?.recursive === true) {
        await ensureDirectory(fs, path, created, known, signal);
      } else {
        await fs.mkdir(path, options);
        created.push(path);
      }
      throwIfInterrupted(signal);
    },
    ...(renameFile === undefined
      ? {}
      : {
          // Defined only where the underlying filesystem renames, so a caller
          // checking the journaled capability sees the same answer as it would
          // on the underlying one. The undo is the reverse rename: the moved
          // bytes are never read.
          async renameFile(from: string, to: string): Promise<void> {
            throwIfInterrupted(signal);
            await renameFile(from, to);
            // Both paths can be written again after the rename, and such a
            // write must record a fresh undo: a byte undo recorded before the
            // rename ran describes bytes that have since moved or been
            // replaced, and the rename-back would collide with it.
            recordedBytes.delete(from);
            recordedBytes.delete(to);
            undos.push({ kind: 'rename', from, to });
            throwIfInterrupted(signal);
          },
        }),
    async rm(path, options) {
      throwIfInterrupted(signal);
      const stat = await fs.stat(path);
      if (stat.isDirectory) {
        // Never let the journal remove unrecorded file contents.
        const directories: string[] = [];
        const collect = async (directory: string): Promise<void> => {
          for (const name of await fs.readdir(directory)) {
            const child = joinPath(directory, name);
            if (!(await fs.stat(child)).isDirectory) {
              throw new Error(`Refusing to remove unrecorded file ${child}`);
            }
            await collect(child);
          }
          directories.push(directory);
        };
        await collect(path);
        await fs.rm(path, options);
        // One push per directory: a spread of more than ~125,000 overflows the stack.
        for (const directory of directories) removed.push(directory);
        known.delete(path);
      } else {
        await remember(path);
        await fs.rm(path, options);
      }
      throwIfInterrupted(signal);
    },
  };
  // The whole journaled phase — the operation (moves, writes, formatter loads)
  // and the rollback a failure triggers — runs under the write-phase claim: one
  // Ctrl-C can arrive twice (npm forwards it and the terminal sends it,
  // milliseconds apart), and the second copy must do nothing while a write or a
  // move is in flight, so the rollback the first one starts completes with the
  // tree restored.
  return await withWritePhaseClaim(signal, async (): Promise<T> => {
    try {
      throwIfInterrupted(signal);
      const result = await operation(journaled);
      throwIfInterrupted(signal);
      return result;
    } catch (cause) {
      // Already under the phase claim taken above: a signal during the restore
      // does nothing, so it completes and the tree is back before the run ends.
      const failures: Error[] = [];
      const recover = async (path: string, action: () => Promise<void>): Promise<void> => {
        try {
          await action();
        } catch (error) {
          failures.push(new Error(`${path}: ${failureMessage(error)}`, { cause: error }));
        }
      };
      for (const path of [...removed].reverse()) {
        await recover(path, () => fs.mkdir(path, { recursive: true }));
      }
      // Exactly reverse chronological order: a write onto a renamed-away source
      // path (the root manifest moves, then the root's own is written) undoes
      // before the rename-back that would otherwise be deleted by it.
      for (const undo of [...undos].reverse()) {
        await recover(undo.kind === 'rename' ? undo.to : undo.path, () =>
          undo.kind === 'rename'
            ? // A rename undo exists only where the rename succeeded, so the
              // bound capability is present.
              renameFile!(undo.to, undo.from)
            : restoreFile(fs, undo),
        );
      }
      for (const path of [...created].reverse()) {
        await recover(path, async () => {
          try {
            await fs.rm(path);
          } catch (error) {
            if (!isMissingPath(error)) throw error;
          }
        });
      }
      // A nested write batch rolls back through this abort-aware journal, so its
      // aggregate can wrap the interruption even when outer recovery also fails.
      const originalCause =
        cause instanceof AggregateError && cause.cause instanceof InterruptedError
          ? cause.cause
          : cause;
      if (failures.length > 0) {
        throw new AggregateError(
          [cause, ...failures],
          `${failureMessage(cause)}; rollback incomplete: ${failures.map(failureMessage).join('; ')}`,
          // eslint-disable-next-line preserve-caught-error -- the interruption, unwrapped, is the cause
          { cause: originalCause },
        );
      }
      throw originalCause;
    }
  });
}

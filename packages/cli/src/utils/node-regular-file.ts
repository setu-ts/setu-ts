/** Node-only handle-based I/O, installed at the CLI executable's process boundary. */
import { constants } from 'node:fs';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { access, link, lstat, open, rename, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { IFileSystem } from '@setu-ts/common';
import { type ICliFileSystem, RegularFileWriteError } from './file-writer.ts';

/** Uses only the open flags available on the host platform. */
export function regularFileFlags(flags: {
  O_RDONLY: number;
  O_NONBLOCK?: number;
  O_NOCTTY?: number;
}): number {
  return flags.O_RDONLY | (flags.O_NONBLOCK ?? 0) | (flags.O_NOCTTY ?? 0);
}

/**
 * Reads only the regular file actually opened, never allocating beyond the byte bound.
 *
 * Opened with `O_NOFOLLOW`, like the writer below: a link as the file itself is
 * refused rather than followed (M120 audit F1 — a pull request linking a
 * manifest to a host file made the CLI read it and echo part of it in a parse
 * error). Linked DIRECTORIES above it are the callers' `assertInsideProject`.
 * A non-blocking open also lets the handle check refuse a FIFO without a writer.
 * When a special file fails to open, a no-follow metadata check distinguishes
 * a file-type refusal from an errno on a regular file.
 *
 * @param path - The file to open
 * @param maxBytes - The maximum number of bytes to accept
 * @param io - Open and metadata operations, defaulting to the Node filesystem
 * @returns The bytes read through the regular file handle
 */
export async function readRegularFile(
  path: string,
  maxBytes: number,
  io: {
    readonly open: (path: string, flags: number) => Promise<FileHandle>;
    readonly lstat: (path: string) => Promise<{ isFile(): boolean }>;
  } = { open, lstat },
): Promise<Uint8Array> {
  const regularFileRefusal = `${path}: expected a regular file at most 1 MiB`;
  const handle = await io
    .open(path, regularFileFlags(constants) | (constants.O_NOFOLLOW ?? 0))
    .catch(async (cause: unknown) => {
      if (cause instanceof Error && 'code' in cause) {
        if (cause.code === 'ELOOP') {
          throw new Error(`${path}: is a symbolic link; Setu does not read through links`, {
            cause,
          });
        }
        if (cause.code === 'ENXIO' || cause.code === 'EOPNOTSUPP') {
          // Some filesystems also reject regular files with these codes.
          const stat = await io.lstat(path).catch(() => undefined);
          if (stat !== undefined && !stat.isFile()) throw new Error(regularFileRefusal, { cause });
        }
      }
      throw cause;
    });
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(regularFileRefusal);
    const bytes = new Uint8Array(maxBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxBytes) throw new Error(regularFileRefusal);
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}

/** Uses only the write/open safety flags defined by the host platform. */
export function regularFileWriteFlags(flags: {
  O_WRONLY: number;
  O_CREAT: number;
  O_EXCL: number;
  O_NOFOLLOW?: number;
  O_NOCTTY?: number;
}): number {
  return (
    flags.O_WRONLY | flags.O_CREAT | flags.O_EXCL | (flags.O_NOFOLLOW ?? 0) | (flags.O_NOCTTY ?? 0)
  );
}

/** The most UTF-8 bytes of the target's name a temp name keeps. */
const TEMP_STEM_BYTES = 64;

/**
 * The temp name a same-directory write uses: hidden, prefixed with (at most the
 * first 64 bytes of) the target's name and uniquely suffixed, so a stray temp is
 * recognisable, two temps cannot collide, and the name stays within the 255-byte
 * limit of common filesystems for any target name that fits itself.
 *
 * @param path - The target the temp sits beside
 * @returns The temp's path
 */
export function tempNameFor(path: string): string {
  return join(
    dirname(path),
    `.${utf8Prefix(basename(path), TEMP_STEM_BYTES)}.setu-${randomBytes(16).toString('hex')}.tmp`,
  );
}

/**
 * The longest prefix of `text` that fits in `maxBytes` of UTF-8, cut only
 * between code points.
 *
 * @param text - The text
 * @param maxBytes - The byte budget
 * @returns The prefix
 */
function utf8Prefix(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  return text.slice(0, end);
}

/**
 * Opens the temp exclusively (the O_CREAT|O_EXCL write flags), mapping a
 * directory refusal onto the target's name.
 *
 * @param temp - The temp path
 * @param path - The target the temp serves, the one named in any refusal
 * @param mode - The temp's permission bits
 * @returns The open handle
 * @throws The mapped permission refusal, or the original error
 */
function openTempExclusive(temp: string, path: string, mode: number): Promise<FileHandle> {
  return open(temp, regularFileWriteFlags(constants), mode).catch((cause: unknown) => {
    // The temp name is ours, not the developer's: naming it in a refusal is
    // noise, and it must never be mistaken for the target. The raw errno is
    // kept as the cause for anyone diagnosing it.
    if (
      cause instanceof Error &&
      'code' in cause &&
      (cause.code === 'EACCES' || cause.code === 'EPERM')
    )
      throw new Error(`${path}: permission denied creating a file in ${dirname(path)}`, {
        cause,
      });
    throw cause;
  });
}

/**
 * Writes every byte, or fails: a write that makes no progress is a failure.
 *
 * @param handle - The open temp
 * @param path - The target named in a no-progress failure
 * @param bytes - The bytes to write
 * @throws The no-progress error
 */
async function writeEveryByte(handle: FileHandle, path: string, bytes: Uint8Array): Promise<void> {
  let written = 0;
  while (written < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, written);
    if (bytesWritten === 0) throw new Error(`${path}: write made no progress`);
    written += bytesWritten;
  }
}

/**
 * Snapshots read-only, then replaces the directory entry with a fresh same-directory inode.
 * An existing target's temp is created owner-only (0o600), so its private bytes are never
 * readable by others mid-write; after writing it receives the target's owner and group and
 * only its 0o777 permission bits, never setuid, setgid or sticky. A target the invoking user
 * cannot write is refused, as is one whose owner or group cannot be kept. ACLs and extended
 * attributes are not carried over. A new target's temp uses 0o666 minus the umask, or 0o600
 * when `options.secret` marks it as holding a generated secret.
 * Cleanup covers handled failures only: a process killed between temp creation and rename
 * can leave a .<name>.setu-<hex>.tmp file in the target directory, where <name> is at most
 * the first 64 bytes of the target's name.
 * @param path - Target whose parent chain the caller has checked.
 * @param bytes - Replacement bytes.
 * @param maxExistingBytes - Maximum prior content to retain for undo.
 * @param options - `secret` creates a NEW target owner-only; an existing one keeps its mode.
 * @returns Prior bytes, or undefined when the snapshot found no target.
 * @throws Snapshot errors (including close) before any mutation; no undo is needed.
 * @throws RegularFileWriteError with undo bytes if temp creation, writing, close or rename fails;
 *   `mayHaveChanged` is true only when the rename was attempted.
 */
export async function writeRegularFile(
  path: string,
  bytes: Uint8Array,
  maxExistingBytes: number,
  options?: { readonly secret?: boolean },
): Promise<{ before: Uint8Array | undefined }> {
  const refusal = `${path}: expected a regular file at most 1 MiB`;
  const handle = await open(path, regularFileFlags(constants) | (constants.O_NOFOLLOW ?? 0)).catch(
    (cause: unknown) => {
      if (cause instanceof Error && 'code' in cause) {
        if (cause.code === 'ENOENT') return undefined;
        if (cause.code === 'ELOOP') throw new Error(refusal, { cause });
      }
      throw cause;
    },
  );
  let before: Uint8Array | undefined;
  let existing: { mode: number; uid: number; gid: number } | undefined;
  if (handle !== undefined) {
    try {
      const stat = await handle.stat();
      // Keep a clear refusal for static hard links. Security does not depend on
      // nlink staying stable: we never write into this existing inode.
      if (!stat.isFile() || stat.nlink > 1 || stat.size > maxExistingBytes) {
        throw new Error(refusal);
      }
      existing = { mode: stat.mode & 0o777, uid: stat.uid, gid: stat.gid };
      const previous = new Uint8Array(maxExistingBytes);
      let length = 0;
      while (length < previous.length) {
        const { bytesRead } = await handle.read(previous, length, previous.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length === maxExistingBytes) {
        const { bytesRead } = await handle.read(new Uint8Array(1), 0, 1, null);
        if (bytesRead !== 0) throw new Error(refusal);
      }
      before = previous.slice(0, length);
    } finally {
      // Finish all read-only I/O before creating a temp. A snapshot close failure
      // therefore leaves the target untouched and needs no RegularFileWriteError undo.
      await handle.close();
    }
    // The old in-place writer could not open a read-only target; renaming over it
    // would silently replace it, so keep refusing. This is a usability guard, not
    // the security boundary (no existing inode is ever written through).
    await access(path, constants.W_OK).catch((cause: unknown) => {
      // The name vanished after the snapshot: the rename recreates it.
      if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return;
      throw new Error(`${path}: not writable`, { cause });
    });
  }
  const temp = tempNameFor(path);
  let created = false;
  // rename is the only step that can alter the target; earlier failures leave it untouched.
  let renameStarted = false;
  // Thrown before rename, so the target is untouched: no undo is attempted.
  let ownerRefusal: Error | undefined;
  try {
    const output = await openTempExclusive(
      temp,
      path,
      existing === undefined && options?.secret !== true ? 0o666 : 0o600,
    );
    created = true;
    try {
      await writeEveryByte(output, path, bytes);
      if (existing !== undefined) {
        const tempStat = await output.stat();
        if (tempStat.uid !== existing.uid || tempStat.gid !== existing.gid) {
          const { uid, gid } = existing;
          await output.chown(uid, gid).catch((cause: unknown) => {
            ownerRefusal = new Error(`${path}: cannot keep the file's owner or group`, { cause });
            throw ownerRefusal;
          });
        }
        // After chown, which may clear permission bits.
        await output.chmod(existing.mode);
      }
    } finally {
      await output.close();
    }
    renameStarted = true;
    await rename(temp, path);
    return { before };
  } catch (cause) {
    if (created)
      await unlink(temp).catch(() => {
        /* Best-effort cleanup; preserve the write failure. */
      });
    if (cause === ownerRefusal) throw cause;
    throw new RegularFileWriteError(before, cause, renameStarted);
  }
}

/**
 * Creates `path` with `bytes` only if nothing exists there, atomically: the
 * temp is written and closed, then hard-linked into place. link(2) fails with
 * EEXIST rather than replace anything, so a file, a directory or a link at the
 * path keeps its place, untouched, and `false` is the answer. On a filesystem
 * without hard links (link answers EPERM, ENOTSUP, EOPNOTSUPP or ENOSYS) the
 * target is instead created in place with O_EXCL, which still never replaces
 * anything. The temp is removed afterwards, with one immediate retry; a temp
 * that still cannot be removed is left: a second link to the file after a
 * successful link, an orphan otherwise. Any other failure propagates.
 *
 * @param path - Target whose parent chain the caller has checked.
 * @param bytes - Contents of the file this call creates.
 * @param options - `secret` creates the file owner-only (0o600).
 * @returns Whether this call created `path`.
 * @throws Any failure other than the existing target's EEXIST.
 */
export async function createNewFile(
  path: string,
  bytes: Uint8Array,
  options?: { readonly secret?: boolean },
): Promise<boolean> {
  const mode = options?.secret === true ? 0o600 : 0o666;
  const temp = tempNameFor(path);
  let linked: LinkOutcome;
  let opened = false;
  try {
    const output = await openTempExclusive(temp, path, mode);
    opened = true;
    try {
      await writeEveryByte(output, path, bytes);
    } finally {
      await output.close();
    }
    linked = await linkNoReplace(temp, path);
  } catch (cause) {
    // Only a temp this call created is removed: an open refused with EEXIST
    // means the name belongs to someone else.
    if (opened) await removeTemp(temp).catch(() => undefined);
    throw cause;
  }
  // Once the link has answered, the target's state is decided: a temp a scanner
  // still holds must not turn a created file into a failure nothing rolls back.
  // One immediate retry; a temp still left after it is a second link to a
  // created file, or an orphan nothing points at after EEXIST or without hard links.
  await removeTemp(temp).catch(() => removeTemp(temp).catch(() => undefined));
  if (linked === 'unsupported') return await createExclusiveInPlace(path, bytes, mode);
  return linked === 'linked';
}

/** What link(2) answered: placed, the path already exists, or no hard links on this filesystem. */
type LinkOutcome = 'linked' | 'exists' | 'unsupported';

/** link(2) error codes that mean the filesystem makes no hard links (vfat, some network mounts). */
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

/**
 * Hard-links the temp into place.
 *
 * @param temp - The written, closed temp
 * @param path - The target
 * @returns The outcome
 * @throws Any other link failure
 */
async function linkNoReplace(temp: string, path: string): Promise<LinkOutcome> {
  try {
    await link(temp, path);
    return 'linked';
  } catch (cause) {
    const code = cause instanceof Error && 'code' in cause ? cause.code : undefined;
    if (code === 'EEXIST') return 'exists';
    if (typeof code === 'string' && NO_HARD_LINKS.has(code)) return 'unsupported';
    throw cause;
  }
}

/**
 * The fallback where hard links are unavailable: the target itself opened with
 * O_CREAT|O_EXCL|O_NOFOLLOW, which still never replaces anything, though a
 * reader may see the file before its last byte. A failed write removes it.
 *
 * @param path - The target
 * @param bytes - Its contents
 * @param mode - Its permission bits
 * @returns Whether this call created `path`
 */
async function createExclusiveInPlace(
  path: string,
  bytes: Uint8Array,
  mode: number,
): Promise<boolean> {
  let output: FileHandle;
  try {
    output = await openTempExclusive(path, path, mode);
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'EEXIST') return false;
    throw cause;
  }
  try {
    try {
      await writeEveryByte(output, path, bytes);
    } finally {
      await output.close();
    }
  } catch (cause) {
    // removeTemp treats an already-missing file as removed.
    await removeTemp(path).catch((cleanup: unknown) => {
      // A partial file left behind would read as "already exists" next time.
      throw new Error(
        `${path}: the write failed and the partial file could not be removed; delete it and run the command again`,
        { cause: new AggregateError([cause, cleanup]) },
      );
    });
    throw cause;
  }
  return true;
}

/**
 * Removes a temp; its absence (it was never created) is the expected no-op.
 *
 * @param temp - The temp path
 */
async function removeTemp(temp: string): Promise<void> {
  await unlink(temp).catch((cleanup: unknown) => {
    if (cleanup instanceof Error && 'code' in cleanup && cleanup.code === 'ENOENT') return;
    throw cleanup;
  });
}

/**
 * Moves a regular file by rename.
 *
 * Rules, from metadata only — nothing is opened: `lstat` on the source refuses
 * anything that is not a regular file, so a link at the source is never followed
 * and a FIFO is never opened, and `lstat` on the destination refuses with EEXIST
 * when anything is already there, so an existing entry is never replaced. Race
 * limits, honestly: both checks are plain metadata reads, and between them and
 * the rename another process can still create the destination, which POSIX
 * rename then replaces, remove the source, which the rename then reports with
 * its ENOENT, or replace the source, whose replacement the rename then moves.
 * The journal's undo is this same checked reverse rename, so it puts a moved
 * regular file back when the original path is still free, and otherwise refuses
 * and reports the failure; its checks have the same race as the move's. Nothing
 * here locks.
 *
 * @param from - The file to move
 * @param to - The destination that must not exist
 * @param io - Metadata and rename operations, defaulting to the Node filesystem
 * @throws {Error} With errno EEXIST when the destination exists, and a plain
 *   refusal when the source is not a regular file; the filesystem's own EXDEV is
 *   surfaced for the caller's copy fallback.
 */
export async function renameFile(
  from: string,
  to: string,
  io: {
    readonly lstat: (path: string) => Promise<{ isFile(): boolean }>;
    readonly rename: (from: string, to: string) => Promise<void>;
  } = { lstat, rename },
): Promise<void> {
  const source = await io.lstat(from);
  if (!source.isFile()) {
    throw new Error(`${from}: expected a regular file to move; Setu does not move anything else`);
  }
  const destination = await io.lstat(to).catch((cause: unknown) => {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
    throw cause;
  });
  if (destination !== undefined) {
    throw Object.assign(new Error(`${to}: destination exists; Setu does not replace it`), {
      code: 'EEXIST',
    });
  }
  await io.rename(from, to);
}

/**
 * Refuses anything whose own metadata is not a regular file's.
 *
 * The leaf's `lstat`, never a link's target and never an open, so a FIFO is
 * refused without the open that would block on a writer, and a link at the path
 * is refused rather than followed. A missing path surfaces its ENOENT.
 *
 * @param path - The path to check
 * @param io - Metadata operations, defaulting to the Node filesystem
 * @throws The ENOENT of a missing path, or the not-a-regular-file refusal
 */
export async function lstatRegularFile(
  path: string,
  io: { readonly lstat: (path: string) => Promise<{ isFile(): boolean }> } = { lstat },
): Promise<void> {
  const stat = await io.lstat(path);
  if (!stat.isFile()) throw new Error(`${path}: expected a regular file`);
}

/** Keeps adapter methods bound to their original receiver when adding the CLI capability. */
export function withRegularFileReads(fs: IFileSystem): ICliFileSystem {
  return {
    ...fs,
    readFile: fs.readFile.bind(fs),
    writeFile: fs.writeFile.bind(fs),
    stat: fs.stat.bind(fs),
    readdir: fs.readdir.bind(fs),
    mkdir: fs.mkdir.bind(fs),
    rm: fs.rm.bind(fs),
    ...(fs.realPath === undefined ? {} : { realPath: fs.realPath.bind(fs) }),
    ...(fs.readStream === undefined ? {} : { readStream: fs.readStream.bind(fs) }),
    readRegularFile,
    writeRegularFile,
    createNewFile,
    renameFile,
    lstatRegularFile,
    canWrite: async (path: string) => {
      // The writer always creates a temp file beside the target and renames it
      // over, so the directory must be writable even when the target is.
      try {
        await access(dirname(path), constants.W_OK);
      } catch {
        return false;
      }
      try {
        await access(path, constants.W_OK);
        return true;
      } catch (cause) {
        // A missing target is created; any other error on it is a refusal.
        return cause instanceof Error && 'code' in cause && cause.code === 'ENOENT';
      }
    },
    ...(typeof process.getuid !== 'function'
      ? {}
      : {
          invokingUid: process.getuid(),
          directoryOwnership: async (path: string) => {
            const stat = await lstat(path);
            return {
              uid: stat.uid,
              isSymbolicLink: stat.isSymbolicLink(),
              isDirectory: stat.isDirectory(),
            };
          },
        }),
  };
}

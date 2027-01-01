/**
 * LocalStorageProvider — file-system backed storage over `IRuntimeServices.fs`.
 *
 * @module
 */
import type {
  ByteRange,
  IFileSystem,
  ListObjectsOptions,
  ListObjectsResult,
  PutObjectOptions,
  StatResult,
  StorageObjectDetails,
  StorageObjectSummary,
} from '@setu-ts/common';
import type { LocalStorageProviderOptions, StorageProvider } from '../interfaces/index.ts';
import {
  contentTypeFor,
  isMissingFileError,
  optionChecks,
  storageKeyRefusal,
  StorageOperationUnsupportedError,
  withHttpStatusHint,
} from '@setu-ts/common';
import { assertStorableContentType, assertStreamOptions } from './upload-options.ts';
import { assertListPrefix, resolveListLimit } from '../services/storage-list.ts';
import { assertByteRange, resolveRangeEnd } from '../services/storage-range.ts';

const checks = optionChecks('storage-plugin');

/** The longest single name a local filesystem stores: 255 bytes (NAME_MAX). */
const MAX_LOCAL_PART_BYTES = 255;

/** Reads the local provider's root directory. @since 0.15.0 */
export function readLocalRoot(options?: LocalStorageProviderOptions): string {
  const config = checks.object('options', options);
  return checks.text('rootDir', config?.rootDir) ?? '.';
}

/**
 * Local file-system storage provider.
 *
 * Paths are contained under `runtime.fs` root — `..` escape is prevented by
 * joining through `runtime.fs.realPath` (when available) or lexical normalization.
 *
 * Every key is refused when the shared service rule rejects it, when it has
 * an empty path part (`a/`, `/a`, `a//b`), when it contains a NUL character,
 * or when a part of it is longer than 255 bytes: none of these names a file a
 * local filesystem can store at the key the caller wrote.
 *
 * Downloads stream through `runtime.fs.readStream` when it exists, and
 * degrade to one buffered read when it does not. A path that is missing, is a
 * directory, or runs through a file is no stored file: reads answer `null`,
 * and `exists`/`delete` answer `false`.
 *
 * `getSignedUrl` throws with a documented message (conflict C3).
 *
 * @since 0.1.0
 */
export class LocalStorageProvider implements StorageProvider {
  /** @since 0.14.0 */
  readonly providerType = 'local' as const;
  readonly #fs: IFileSystem | null;
  readonly #root: string;
  /**
   * Reports the runtime platform, so the write-probe failure can name the flag
   * that fixes it on the runtime where it bites. Optional: injected by the
   * plugin, absent when the provider is constructed directly.
   */
  readonly #platform: (() => string) | undefined;
  /**
   * Whether the root proved writable at `connect()`. Read by
   * {@linkcode isHealthy}; the probe itself only `stat`s the root, so a root
   * that loses write permission after `connect()` still reads healthy.
   */
  #writable = false;

  /**
   * @param runtimeFs - The optional file-system service from runtime
   * @param options - Provider options
   */
  constructor(
    runtimeFs: IFileSystem | undefined,
    options?: LocalStorageProviderOptions,
    platform?: () => string,
  ) {
    this.#fs = runtimeFs ?? null;
    this.#root = readLocalRoot(options);
    this.#platform = checks.func('platform', platform);
  }

  /**
   * Connects, and PROVES the root is writable rather than assuming it.
   *
   * The probe exists because of X8-9: a scaffolded Deno project's `start` task
   * requests `--allow-net --allow-env --allow-read --allow-sys` and no
   * `--allow-write`, so every upload failed while `/health` reported `up` —
   * the M70c liveness probe calls `stat`, a READ, which the granted
   * `--allow-read` satisfies. Three defects had to be understood before the
   * one-flag cause was visible. Failing here instead, with the flag named,
   * follows this repo's rule of failing at registration with a name rather than
   * at the first request with a bare error.
   *
   * A startup probe rather than a per-check write: writability changes almost
   * never, and a write on every health-probe interval is recurring I/O for a
   * fact that does not move.
   *
   * @throws {Error} If the file system is not available, or the root cannot be
   * created or written to
   */
  async connect(): Promise<void> {
    const fs = this.#fs;
    if (fs === null) {
      throw new Error(
        'LocalStorageProvider requires runtime.fs which is not available on this runtime',
      );
    }
    // A UNIQUE probe name, and a best-effort cleanup: two replicas sharing one
    // root (a ReadWriteMany volume is the ordinary way this provider is
    // deployed) would otherwise race on a fixed path, and whichever `rm` ran
    // second would fail with ENOENT and refuse to boot a process whose root was
    // perfectly writable. The WRITE is what proves writability; failing to tidy
    // up afterwards is not a reason to refuse to start.
    const probe = `${this.#root}/.setu-write-probe-${crypto.randomUUID()}`;
    try {
      await fs.mkdir(this.#root, { recursive: true });
      await fs.writeFile(probe, new Uint8Array());
      this.#writable = true;
    } catch (error) {
      throw new Error(
        `LocalStorageProvider cannot write to '${this.#root}': ${
          error instanceof Error ? error.message : String(error)
        }${this.#permissionHint()}`,
        { cause: error },
      );
    }
    try {
      await fs.rm(probe);
    } catch {
      // Best effort; see above.
    }
  }

  /**
   * Names the Deno permission flag when that is the likely cause, and says
   * nothing on runtimes where it is not — a Node process denied by real file
   * permissions is not helped by being told about `--allow-write`.
   *
   * @returns The hint to append to the failure message, or an empty string
   */
  #permissionHint(): string {
    return this.#platform?.() === 'deno'
      ? ". On Deno this usually means the process was started without '--allow-write'."
      : '';
  }

  /** Disconnect is a no-op for local storage. */
  disconnect(): Promise<void> {
    return Promise.resolve();
  }

  /** Reports readiness (true when fs is present and connected). */
  isReady(): boolean {
    return this.#fs !== null;
  }

  /**
   * M70c: `runtime.fs.stat(root)` succeeds — a disk that vanished is a real,
   * common failure. A permission change on the root itself after `connect()`
   * is not detected; for a non-root process, losing search permission on a
   * parent directory fails the `stat`.
   *
   * Also reports `false` when the root never proved WRITABLE at `connect()`.
   * A stat-only probe answered `up` for a root the process could read and not
   * write, which is exactly the state X8-9 found: uploads failing while health
   * said everything was fine.
   *
   * @returns `true` when the root directory is reachable and proved writable
   *   at `connect()`
   * @since 0.1.0
   */
  async isHealthy(): Promise<boolean> {
    const fs = this.#fs;
    if (fs === null || !this.#writable) {
      return false;
    }
    try {
      await fs.stat(this.#root);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The refusal for a key no local operation may use, or `undefined`. The
   * shared service rule ({@linkcode storageKeyRefusal}) runs first, so this
   * provider used directly refuses the same keys the service refuses for
   * every provider. On top of it, a key with an empty path part is refused:
   * `/` names the root directory itself, and in `a/` or `a//b` the join would
   * silently drop the empty part, so the stored location would not be the key
   * the caller wrote. A key with a NUL character, or with a part past the
   * filesystem's 255-byte name limit, is refused for the same reason: no
   * local operation can store it. The message does not quote the key: it is
   * caller input, and a refusal is logged.
   *
   * @param path - The object key
   * @returns An `Error` with a `400` status hint, or `undefined`
   */
  #keyRefusal(path: string): Error | undefined {
    const shared = storageKeyRefusal(path);
    if (shared !== undefined) return shared;
    if (path.includes('\0')) {
      return withHttpStatusHint(new Error('storage-plugin: a local key contains a NUL character'), {
        status: 400,
        title: 'Bad Request',
        detail: 'A key in local storage may not contain a NUL character.',
      });
    }
    const tooLong = path
      .split('/')
      .some((part) => new TextEncoder().encode(part).length > MAX_LOCAL_PART_BYTES);
    if (tooLong) {
      return withHttpStatusHint(
        new Error('storage-plugin: a local key has a part longer than 255 bytes'),
        {
          status: 400,
          title: 'Bad Request',
          detail: 'A part of a key in local storage may not exceed 255 bytes.',
        },
      );
    }
    if (!/^\/|\/$|\/\//.test(path)) return undefined;
    return withHttpStatusHint(
      new Error('storage-plugin: a local key names a path with an empty part'),
      {
        status: 400,
        title: 'Bad Request',
        detail: "A key in local storage may not start or end with '/' or contain '//'.",
      },
    );
  }

  /**
   * Reports whether a failed read names no stored file: the path is missing,
   * is a directory, or runs through a file (`doc/none` when `doc` is a file).
   * {@linkcode isMissingFileError} answers the missing case and the
   * through-a-file case; a directory's read fails with a different error, so
   * one `stat` — taken only after the read already failed, so the success
   * path pays none — tells it. A stat that itself fails with a missing-file
   * error means the path vanished, or its parent stopped being a directory,
   * between the two calls. Any other stat failure leaves the caller holding
   * the READ error, which is the failure to report.
   *
   * @param resolved - The resolved path that failed to read
   * @param error - The read's rejection
   * @returns `true` when no stored file is there
   */
  async #namesNoFile(resolved: string, error: unknown): Promise<boolean> {
    if (isMissingFileError(error)) return true;
    try {
      // Non-null: the caller resolved the path first, and #resolvePath
      // refuses when fs is null.
      return (await this.#fs!.stat(resolved)).isDirectory;
    } catch (statError) {
      return isMissingFileError(statError);
    }
  }

  /**
   * Resolves a key to its file path and refuses one that lands outside the
   * root. The deepest folder that exists decides: a symlinked folder inside
   * the root can point outside it even when the leaf, or the folders below
   * it, do not exist yet, and nothing here creates a folder.
   */
  async #resolvePath(path: string): Promise<string> {
    if (this.#fs === null) {
      throw new Error('LocalStorageProvider is not connected');
    }
    return this.#resolveUnder(await this.#realRoot(this.#fs), path);
  }

  /** The root's real path, or `undefined` when it cannot be resolved. */
  async #realRoot(fs: IFileSystem): Promise<string | undefined> {
    try {
      return await fs.realPath?.(this.#root);
    } catch {
      return undefined;
    }
  }

  /** {@linkcode #resolvePath} with the root already resolved, for a walk. */
  async #resolveUnder(realRoot: string | undefined, path: string): Promise<string> {
    const joined = this.#joinPath(this.#root, path);
    const fs = this.#fs!;
    // Without a resolved root there is only the lexical join.
    if (!fs.realPath || realRoot === undefined) return joined;
    let existing = joined;
    let rest = '';
    let real: string | undefined;
    while (real === undefined) {
      try {
        real = await fs.realPath(existing);
      } catch {
        if (existing.length <= this.#root.length) return joined;
        const slash = existing.lastIndexOf('/');
        rest = existing.slice(slash) + rest;
        existing = existing.slice(0, slash);
      }
    }
    // Containment check OUTSIDE the try/catch so traversal throws are not swallowed.
    // The message names no key: a refused key is caller input and never repeated.
    if (real !== realRoot && !real.startsWith(realRoot + '/')) {
      throw new Error('Path traversal attempt blocked: the key resolves outside the storage root');
    }
    return real + rest;
  }

  /** Whether a file that was there a moment ago has been removed since. */
  async #isGone(resolved: string): Promise<boolean> {
    try {
      await this.#fs!.stat(resolved);
      return false;
    } catch (error) {
      return isMissingFileError(error);
    }
  }

  /**
   * The path a stored object is renamed onto: its folder resolved, its own name
   * as it is, so a link already there is replaced and what it names is kept.
   * The key itself is resolved first, which refuses a link out of the root. A
   * link to a folder is refused before anything is written.
   */
  async #resolveTarget(path: string): Promise<string> {
    const resolved = await this.#resolvePath(path);
    const joined = this.#joinPath('', path);
    const slash = joined.lastIndexOf('/');
    const target = `${await this.#resolvePath(joined.slice(1, slash))}${joined.slice(slash)}`;
    // Only a key that is itself a link resolves elsewhere.
    if (target === resolved) return target;
    let folder = false;
    try {
      folder = (await this.#fs!.stat(resolved)).isDirectory;
    } catch {
      // Unreadable or gone: the write reports what is wrong.
    }
    if (folder) throw new Error('storage-plugin: the key names a folder in local storage');
    return target;
  }

  #joinPath(base: string, relative: string): string {
    // Normalize and join, preventing .. escape.
    const parts = relative.split('/');
    let current = base;
    for (const part of parts) {
      if (part === '' || part === '.') continue;
      if (part === '..') {
        // Prevent escape — just skip (lexical containment).
        continue;
      }
      current = `${current}/${part}`;
    }
    return current;
  }

  /**
   * Stores an object on disk.
   *
   * Writes a sibling temporary file and renames it into place, as
   * `putStream` does: a failed write leaves the destination unchanged, and a
   * link to a file already at the object's own path is replaced by the rename
   * rather than followed. A link to a folder, and a link that leads out of the
   * root, are refused.
   * A file system without `rename` is refused with
   * `StorageOperationUnsupportedError` before anything is written.
   *
   * Object attributes are ACCEPTED AND NOT PERSISTED: a file system stores
   * bytes and has nowhere to record a content type, and this provider's
   * `getSignedUrl` throws, so nothing could ever read one back. Documented per
   * provider in the package README rather than silently dropped.
   *
   * @param path - Object path/key
   * @param data - Object bytes
   * @param options - Upload attributes. The content type is validated before writing.
   * @throws {Error} When the key is not usable (a `400` status hint)
   * @throws {StorageOperationUnsupportedError} When the file system has no
   *   `rename`
   */
  async put(path: string, data: Uint8Array, options?: PutObjectOptions): Promise<void> {
    assertStorableContentType(options?.contentType);
    const refusal = this.#keyRefusal(path);
    if (refusal !== undefined) throw refusal;
    const target = await this.#resolvePath(path);
    const fs = this.#fs!;
    if (!fs.rename) throw new StorageOperationUnsupportedError('local', 'put');
    // Ensure parent directory exists for nested keys (e.g. "a/b/c.txt").
    try {
      await fs.mkdir(target.slice(0, target.lastIndexOf('/')), { recursive: true });
    } catch {
      // mkdir with recursive=true can fail if parent is root or doesn't exist — ignore.
    }
    // Resolved again once the folders exist, as `putStream` does, so a folder
    // that became a symlink in between is still checked.
    const resolved = await this.#resolveTarget(path);
    const slash = resolved.lastIndexOf('/');
    const temp = `${resolved.slice(0, slash)}/.setu-upload-${crypto.randomUUID()}`;
    try {
      await fs.writeFile(temp, data);
      await fs.rename(temp, resolved);
    } catch (error) {
      try {
        await fs.rm(temp);
      } catch {
        // Preserve the write or rename error if cleanup also fails.
      }
      throw error;
    }
  }

  /**
   * Streams to a sibling temporary file and renames it once the write ends.
   * A failed write leaves the destination unchanged. Attributes are ignored.
   *
   * A refused key rejects before anything reads the body: the bytes are left
   * for the caller.
   *
   * @param path - Object path/key
   * @param body - The object bytes
   * @param options - Accepted; see {@linkcode put}
   * @throws {Error} When the key is not usable (a `400` status hint)
   * @throws {StorageOperationUnsupportedError} When the file system has no
   *   `writeStream` or `rename`
   * @since 0.14.0
   */
  async putStream(
    path: string,
    body: ReadableStream<Uint8Array>,
    options?: PutObjectOptions,
  ): Promise<void> {
    const refusal = this.#keyRefusal(path);
    if (refusal !== undefined) throw refusal;
    assertStreamOptions(options);
    const fs = this.#fs;
    if (!fs || !fs.writeStream || !fs.rename) {
      throw new StorageOperationUnsupportedError('local', 'putStream');
    }
    // Containment is checked before any folder is created, and again once
    // the folders exist, through the same resolver `put` and `get` use. A
    // refusal leaves the body untouched; a failure once writing starts (a
    // folder or the file cannot be created) cancels it.
    const target = await this.#resolvePath(path);
    try {
      await fs.mkdir(target.slice(0, target.lastIndexOf('/')), { recursive: true });
    } catch (error) {
      // Not awaited: an application's cancel hook need not settle.
      void body.cancel(error).catch(() => {});
      throw error;
    }
    const resolved = await this.#resolveTarget(path);
    const slash = resolved.lastIndexOf('/');
    const parent = resolved.slice(0, slash);
    const leaf = resolved.slice(slash + 1);
    const temp = `${parent}/.setu-upload-${crypto.randomUUID()}`;
    try {
      await fs.writeStream(temp, body);
      await fs.rename(temp, `${parent}/${leaf}`);
    } catch (error) {
      // The runtime cancels the body on its own failures; this covers a
      // filesystem that does not. A cancel of a body the write still holds
      // or already finished is a no-op.
      // Not awaited: an application's cancel hook need not settle.
      void body.cancel(error).catch(() => {});
      try {
        await fs.rm(temp);
      } catch {
        // Preserve the write or rename error if cleanup also fails.
      }
      throw error;
    }
  }

  /**
   * Retrieves an object from disk; `null` when no stored file is there — the
   * path is missing, is a directory, or runs through a file. A permission or
   * I/O failure still rejects. The success path pays no `stat`: the file
   * system is asked what the path is only after a read already failed.
   *
   * @param path - Object path/key
   * @returns The object bytes, or `null`
   * @throws {Error} When the key is not usable (a `400` status hint), or the
   *   read fails for a reason other than "no stored file"
   */
  async get(path: string): Promise<Uint8Array | null> {
    const refusal = this.#keyRefusal(path);
    if (refusal !== undefined) throw refusal;
    const resolved = await this.#resolvePath(path);
    try {
      return plainBytes(await this.#fs!.readFile(resolved));
    } catch (error) {
      if (await this.#namesNoFile(resolved, error)) return null;
      throw error;
    }
  }

  /**
   * Deletes an object from disk: `false` when no stored file is there — the
   * path is missing, is a directory, or runs through a file. The `stat`
   * comes first, so a key naming a directory never removes the directory
   * (Deno's `remove` deletes an EMPTY one); `rm` runs for a file only. A
   * permission or I/O failure still rejects.
   *
   * @param path - Object path/key
   * @returns `true` if an object was deleted
   * @throws {Error} When the key is not usable (a `400` status hint), or the
   *   removal fails for a reason other than "no stored file"
   */
  async delete(path: string): Promise<boolean> {
    const refusal = this.#keyRefusal(path);
    if (refusal !== undefined) throw refusal;
    const resolved = await this.#resolvePath(path);
    const fs = this.#fs!;
    try {
      const found = await fs.stat(resolved);
      if (!found.isFile) return false;
    } catch (error) {
      if (isMissingFileError(error)) return false;
      throw error;
    }
    try {
      await fs.rm(resolved);
      return true;
    } catch (error) {
      // The file was removed between the stat and the rm: nothing to delete.
      if (isMissingFileError(error)) return false;
      throw error;
    }
  }

  /**
   * Reports whether a stored file exists on disk: `false` when the path is
   * missing, is a directory, or runs through a file. A permission or I/O
   * failure still rejects.
   *
   * @param path - Object path/key
   * @returns `true` if a stored file is present
   * @throws {Error} When the key is not usable (a `400` status hint), or the
   *   check fails for a reason other than "no stored file"
   */
  async exists(path: string): Promise<boolean> {
    const refusal = this.#keyRefusal(path);
    if (refusal !== undefined) throw refusal;
    const resolved = await this.#resolvePath(path);
    try {
      return (await this.#fs!.stat(resolved)).isFile;
    } catch (error) {
      if (isMissingFileError(error)) return false;
      throw error;
    }
  }

  /**
   * Streams an object from disk; `null` when no stored file is there — the
   * path is missing, is a directory, or runs through a file. A `stat` answers
   * that before the stream is opened, so the refusal happens before any body
   * is handed out; a permission or I/O failure still rejects.
   *
   * The bytes stream through `runtime.fs.readStream` when the file system has
   * it. A file system without it degrades to one read: the whole file is read
   * and handed over as a single chunk.
   *
   * @param path - Object path/key
   * @returns A `ReadableStream` of the object's bytes, or `null`
   * @throws {Error} When the key is not usable (a `400` status hint), or the
   *   read fails for a reason other than "no stored file"
   * @since 0.15.0
   */
  async getStream(path: string): Promise<ReadableStream<Uint8Array> | null> {
    const refusal = this.#keyRefusal(path);
    if (refusal !== undefined) throw refusal;
    const resolved = await this.#resolvePath(path);
    // Non-null: #resolvePath refuses when fs is null.
    const fs = this.#fs!;
    let found: StatResult;
    try {
      found = await fs.stat(resolved);
    } catch (error) {
      if (isMissingFileError(error)) return null;
      throw error;
    }
    if (!found.isFile) return null;
    if (fs.readStream !== undefined) {
      return await fs.readStream(resolved);
    }
    // No native streaming on this file system: read once, one chunk.
    const data = await fs.readFile(resolved);
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(data);
        controller.close();
      },
    });
  }

  /**
   * Reports an object's details, or `null` when no stored file is there —
   * the path is missing, is a directory, or runs through a file. The
   * content type is a GUESS from the file name ({@linkcode contentTypeFor}),
   * and `metadata` is always `{}`: a file system stores bytes and has
   * nowhere to record attributes.
   *
   * @param path - Object path/key
   * @returns The object's details, or `null`
   * @throws {Error} When the key is not usable (a `400` status hint), or the
   *   check fails for a reason other than "no stored file"
   * @since 0.15.0
   */
  async stat(path: string): Promise<StorageObjectDetails | null> {
    const refusal = this.#keyRefusal(path);
    if (refusal !== undefined) throw refusal;
    const resolved = await this.#resolvePath(path);
    let found: StatResult;
    try {
      found = await this.#fs!.stat(resolved);
    } catch (error) {
      if (isMissingFileError(error)) return null;
      throw error;
    }
    if (!found.isFile) return null;
    return {
      key: path,
      size: found.size,
      ...(found.mtime === undefined ? {} : { lastModified: found.mtime }),
      contentType: contentTypeFor(path),
      metadata: {},
    };
  }

  /**
   * Lists one page of objects in UTF-8 byte order of the whole key, so `a/b`
   * comes before `a1` (`/` is below `1`) and `a-b` before `a/b`. The walk ends
   * once the page is full, and never enters a folder that the prefix or the
   * cursor rules out.
   *
   * Hidden temporary files (`.setu-upload-*`, `.setu-write-probe-*`) are
   * not objects and are never listed. A link that resolves outside the
   * root or to itself is skipped, and so is a link back to a folder the walk
   * is inside of, so the walk cannot loop. Entries that vanish between the folder
   * listing and the `stat` are ignored. A folder the walk reaches but
   * the process may not read rejects the call with the system's error.
   *
   * The provider's own cursor names the last key of the previous page,
   * encoded with a `local:` marker; a malformed one rejects with a `400`
   * hint. A file system without `readdir` is refused with
   * `StorageOperationUnsupportedError` before anything is read.
   *
   * @param options - Prefix, page size and the provider's own cursor
   * @returns One page, with the provider's own cursor when more follow
   * @throws {StorageOperationUnsupportedError} When the file system has no
   *   `readdir`
   * @since 0.15.0
   */
  async list(options?: ListObjectsOptions): Promise<ListObjectsResult> {
    const fs = this.#fs;
    if (!fs || !fs.readdir) {
      throw new StorageOperationUnsupportedError('local', 'list');
    }
    assertListPrefix(options?.prefix);
    const prefix = options?.prefix;
    if (prefix !== undefined && prefix.startsWith('/')) {
      throw withHttpStatusHint(new Error('storage-plugin: a list prefix may not start with /'), {
        status: 400,
        title: 'Bad Request',
        detail: "A list prefix in local storage may not start with '/'.",
      });
    }
    const limit = resolveListLimit(options?.limit);
    const after = options?.cursor === undefined ? undefined : decodeLocalCursor(options.cursor);
    const page: StorageObjectSummary[] = [];
    const walk: LocalWalk = { fs, realRoot: await this.#realRoot(fs), prefix, after };
    for await (const object of this.#walkDirectory(walk, this.#root, '', new Set<string>())) {
      // One more than the page exists: the page ends here, with a cursor.
      if (page.length === limit) {
        return { objects: page, cursor: encodeLocalCursor(page[page.length - 1]!.key) };
      }
      page.push(object);
    }
    return { objects: page };
  }

  /**
   * Walks one folder in key order, yielding the files whose key starts with the
   * prefix and comes after the cursor. The caller stops reading once its page is
   * full, so a page looks only at the files it returns, the folders above
   * them and one object past them. `dirKey` is the folder's key prefix (`''` for the root, `'a/'` below
   * it).
   *
   * A name is a file until its `stat` says otherwise: it waits at its own key,
   * and a folder is put back at `key/`, where its files belong — after `key-b`
   * and before `key0`.
   *
   * @param walk - What stays the same for the whole listing
   * @param dirPath - The folder's resolved path
   * @param dirKey - The folder's key prefix
   * @param ancestors - Canonical paths of the folders this one is inside of.
   *   Not every folder seen: a linked folder must not hide the real one
   */
  async *#walkDirectory(
    walk: LocalWalk,
    dirPath: string,
    dirKey: string,
    ancestors: ReadonlySet<string>,
  ): AsyncGenerator<StorageObjectSummary> {
    const { fs, realRoot, prefix, after } = walk;
    let identity = dirPath;
    if (fs.realPath !== undefined) {
      try {
        identity = await fs.realPath(dirPath);
      } catch {
        // Unresolvable: fall back to the lexical path for loop detection.
      }
    }
    if (ancestors.has(identity)) return;
    const inside = new Set(ancestors).add(identity);
    let names: readonly string[];
    try {
      names = await fs.readdir!(dirPath);
    } catch (error) {
      if (isMissingFileError(error)) return;
      throw error;
    }
    /** Whether a key below `folder` can still be on this page or a later one. */
    const mayHold = (folder: string): boolean =>
      (prefix === undefined || prefix.startsWith(folder) || folder.startsWith(prefix)) &&
      (after === undefined || after.startsWith(folder) || compareUtf8Bytes(folder, after) > 0);
    const files = names
      .filter((name) => !name.startsWith('.setu-upload-') && !name.startsWith('.setu-write-probe-'))
      .map((name) => dirKey + name)
      .sort(compareUtf8Bytes);
    // Folders found so far, in key order. Each waits for the names that sort
    // before its `key/`, and those are read after it was found.
    const folders: { readonly key: string; readonly path: string }[] = [];
    let next = 0;
    while (next < files.length || folders.length > 0) {
      const folder = folders[0];
      if (
        folder !== undefined &&
        (next === files.length || compareUtf8Bytes(folder.key, files[next]!) < 0)
      ) {
        folders.shift();
        yield* this.#walkDirectory(walk, folder.path, folder.key, inside);
        continue;
      }
      const key = files[next]!;
      next += 1;
      const listed =
        (prefix === undefined || key.startsWith(prefix)) &&
        (after === undefined || compareUtf8Bytes(key, after) > 0);
      if (!listed && !mayHold(`${key}/`)) continue;
      let resolved: string;
      let found: StatResult;
      try {
        resolved = await this.#resolveUnder(realRoot, key);
        found = await fs.stat(resolved);
      } catch (error) {
        // A link out of the root, a link that leads back to itself, or an entry
        // removed since the folder was read: not an object here.
        if (
          isMissingFileError(error) ||
          (error as { code?: unknown }).code === 'ELOOP' ||
          (error instanceof Error && error.message.startsWith('Path traversal attempt blocked'))
        ) {
          continue;
        }
        throw error;
      }
      if (found.isDirectory) {
        const childKey = `${key}/`;
        if (mayHold(childKey)) {
          const at = folders.findIndex((entry) => compareUtf8Bytes(childKey, entry.key) < 0);
          folders.splice(at === -1 ? folders.length : at, 0, { key: childKey, path: resolved });
        }
      } else if (found.isFile && listed) {
        yield {
          key,
          size: found.size,
          ...(found.mtime === undefined ? {} : { lastModified: found.mtime }),
        };
      }
    }
  }

  /**
   * Streams the given byte range, or `null` when no stored file is there.
   * The `stat` comes first, so the refusal happens before any stream is
   * opened; an `end` past the object is cut, and a `start` at or past the
   * size rejects with a `416` hint. Through `runtime.fs.readStream` when
   * the file system has it (the stream is handed over untouched, so
   * abandoning it releases the file); otherwise the file is read once
   * and the slice handed over as a single chunk.
   *
   * @param path - Object path/key
   * @param range - Inclusive byte range
   * @returns A stream of the ranged bytes, or `null`
   * @throws {Error} When the key is not usable (a `400` status hint), the
   *   range is unsatisfiable (`416`), or the read fails
   * @since 0.15.0
   */
  async getRange(path: string, range: ByteRange): Promise<ReadableStream<Uint8Array> | null> {
    const refusal = this.#keyRefusal(path);
    if (refusal !== undefined) throw refusal;
    const resolved = await this.#resolvePath(path);
    const fs = this.#fs!;
    let found: StatResult;
    try {
      found = await fs.stat(resolved);
    } catch (error) {
      if (isMissingFileError(error)) return null;
      throw error;
    }
    if (!found.isFile) return null;
    const checked = assertByteRange(range);
    const end = resolveRangeEnd(checked, found.size);
    if (fs.readStream !== undefined) {
      return await fs.readStream(resolved, { start: checked.start, end });
    }
    const data = plainBytes(await fs.readFile(resolved));
    const slice = data.slice(checked.start, end + 1);
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(slice);
        controller.close();
      },
    });
  }

  /**
   * Copies an object through a sibling temporary file and renames it
   * into place, as `putStream` does: a failed copy leaves the target
   * unchanged, and a link to a file already at the target's path is replaced
   * rather than followed; a link to a folder is refused. Returns `false` when the source is no stored
   * file — missing, a folder, or through a file; copying onto itself
   * returns whether it exists and changes nothing. Attributes are not
   * persisted on a file system; `stat` guesses the content type from
   * the target's name. A file system without `rename` is refused with
   * `StorageOperationUnsupportedError` before anything is read or
   * written.
   *
   * @param from - Source object path/key
   * @param to - Target object path/key
   * @returns `false` when the source is absent
   * @throws {Error} When either key is not usable (a `400` status hint)
   * @throws {StorageOperationUnsupportedError} When the file system has
   *   no `rename`
   * @since 0.15.0
   */
  async copy(from: string, to: string): Promise<boolean> {
    const fs = this.#fs;
    if (!fs || !fs.rename) throw new StorageOperationUnsupportedError('local', 'copy');
    const fromRefusal = this.#keyRefusal(from);
    if (fromRefusal !== undefined) throw fromRefusal;
    const toRefusal = this.#keyRefusal(to);
    if (toRefusal !== undefined) throw toRefusal;
    if (from === to) return this.exists(from);
    const source = await this.#resolvePath(from);
    try {
      if (!(await fs.stat(source)).isFile) return false;
    } catch (error) {
      if (isMissingFileError(error)) return false;
      throw error;
    }
    const target = await this.#resolvePath(to);
    try {
      await fs.mkdir(target.slice(0, target.lastIndexOf('/')), { recursive: true });
    } catch {
      // The write below reports a parent that cannot be created.
    }
    const resolvedTarget = await this.#resolveTarget(to);
    const slash = resolvedTarget.lastIndexOf('/');
    const temp = `${resolvedTarget.slice(0, slash)}/.setu-upload-${crypto.randomUUID()}`;
    try {
      if (fs.readStream !== undefined && fs.writeStream !== undefined) {
        await fs.writeStream(temp, await fs.readStream(source));
      } else {
        await fs.writeFile(temp, await fs.readFile(source));
      }
      await fs.rename(temp, resolvedTarget);
    } catch (error) {
      try {
        await fs.rm(temp);
      } catch {
        // Preserve the copy error if cleanup also fails.
      }
      if (await this.#isGone(source)) return false;
      throw error;
    }
    return true;
  }

  /**
   * Moves an object by renaming it, creating the target folder first.
   * Returns `false` when the source is no stored file — a folder is not
   * an object. Moving onto itself returns whether it exists and never
   * deletes it. A source that is a link stands for the file
   * it leads to, as in `delete`: that file is moved. This needs the
   * file system's `realPath`; without it, keep no links in the root. A link to a
   * file at the target is replaced; a link to a folder is refused. A file system without `rename` is refused with
   * `StorageOperationUnsupportedError` before anything is touched.
   *
   * @param from - Source object path/key
   * @param to - Target object path/key
   * @returns `false` when the source is absent
   * @throws {Error} When either key is not usable (a `400` status hint)
   * @throws {StorageOperationUnsupportedError} When the file system has
   *   no `rename`
   * @since 0.15.0
   */
  async move(from: string, to: string): Promise<boolean> {
    const fs = this.#fs;
    if (!fs || !fs.rename) throw new StorageOperationUnsupportedError('local', 'move');
    const fromRefusal = this.#keyRefusal(from);
    if (fromRefusal !== undefined) throw fromRefusal;
    const toRefusal = this.#keyRefusal(to);
    if (toRefusal !== undefined) throw toRefusal;
    if (from === to) return this.exists(from);
    const source = await this.#resolvePath(from);
    try {
      if (!(await fs.stat(source)).isFile) return false;
    } catch (error) {
      if (isMissingFileError(error)) return false;
      throw error;
    }
    const target = await this.#resolvePath(to);
    try {
      await fs.mkdir(target.slice(0, target.lastIndexOf('/')), { recursive: true });
    } catch {
      // The rename below reports a parent that cannot be created.
    }
    const resolvedTarget = await this.#resolveTarget(to);
    // Already the file the target names: nothing to move.
    if (source === resolvedTarget) return true;
    try {
      await fs.rename(source, resolvedTarget);
    } catch (error) {
      if (await this.#isGone(source)) return false;
      throw error;
    }
    return true;
  }

  /**
   * Refuses — local storage cannot produce signed URLs.
   *
   * The refusal is a REJECTION, never a synchronous throw: this method is
   * typed `Promise<string>`, so a throw escaping before the promise exists is
   * invisible to a caller using `.catch()`. Every other `IStorage.getSignedUrl`
   * in the repo answers the same way — the S3/GCS/Azure providers reject, and
   * `cloudflare-plugin`'s `R2Storage` returns `Promise.reject` for this exact
   * cannot-presign reason.
   *
   * @param _path - Object path/key
   * @param _options - Expiry options
   * @throws {Error} Always, as a rejection — signed URLs unsupported on
   *          LocalStorageProvider
   */
  // eslint-disable-next-line require-await -- the unsupported refusal must REJECT, not throw synchronously
  async getSignedUrl(_path: string, _options: { expiresIn: number }): Promise<string> {
    throw new Error(
      'LocalStorageProvider does not support signed URLs; use the s3, gcs, or azure provider',
    );
  }
}

/** The same bytes without the Node `Buffer` subclass a runtime may return. */
function plainBytes(data: Uint8Array): Uint8Array {
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/** What stays the same for one whole listing. */
interface LocalWalk {
  readonly fs: IFileSystem;
  readonly realRoot: string | undefined;
  readonly prefix: string | undefined;
  readonly after: string | undefined;
}

/**
 * Compares two keys in UTF-8 byte order, which is code point order. Only the
 * first difference decides, so no key is encoded.
 */
function compareUtf8Bytes(left: string, right: string): number {
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const a = left.charCodeAt(index);
    const b = right.charCodeAt(index);
    if (a === b) continue;
    // A surrogate stands for a code point above every single unit.
    const aHigh = a >= 0xd800 && a <= 0xdfff;
    const bHigh = b >= 0xd800 && b <= 0xdfff;
    return aHigh === bHigh ? a - b : aHigh ? 1 : -1;
  }
  return left.length - right.length;
}

/** Encodes the last key of a page as this provider's own cursor. */
function encodeLocalCursor(lastKey: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(lastKey)) binary += String.fromCharCode(byte);
  return `local:${btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')}`;
}

/** Decodes a cursor {@linkcode encodeLocalCursor} made, or refuses it. */
function decodeLocalCursor(cursor: string): string {
  const refuse = (): Error =>
    withHttpStatusHint(new Error('storage-plugin: the list cursor is not valid'), {
      status: 400,
      title: 'Bad Request',
      detail: 'The pagination cursor is not valid for this query.',
    });
  if (!cursor.startsWith('local:')) throw refuse();
  const encoded = cursor.slice('local:'.length);
  if (encoded === '' || !/^[A-Za-z0-9_-]+$/.test(encoded)) throw refuse();
  try {
    const padded = encoded.replaceAll('-', '+').replaceAll('_', '/');
    const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    const key = new TextDecoder('utf-8', { ignoreBOM: true }).decode(
      Uint8Array.from(binary, (character) => character.charCodeAt(0)),
    );
    if (key === '') throw refuse();
    return key;
  } catch (error) {
    // The refusal above is already the right error; anything else from the
    // decode (a bad base64 tail, undecodable bytes) is the same refusal.
    if (error instanceof Error && error.message.startsWith('storage-plugin:')) throw error;
    throw refuse();
  }
}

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
import { assertStreamOptions } from './upload-options.ts';
import { assertListPrefix, resolveListLimit } from '../services/storage-list.ts';
import { assertByteRange, resolveRangeEnd } from '../services/storage-range.ts';

const checks = optionChecks('storage-plugin');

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
 * Every key is refused when the shared service rule rejects it, or when it has
 * an empty path part (`a/`, `/a`, `a//b`): the join would silently drop the
 * empty part, so the stored location would not be the key the caller wrote.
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
   * the caller wrote. The message does not quote the key: it is caller input,
   * and a refusal is logged.
   *
   * @param path - The object key
   * @returns An `Error` with a `400` status hint, or `undefined`
   */
  #keyRefusal(path: string): Error | undefined {
    const shared = storageKeyRefusal(path);
    if (shared !== undefined) return shared;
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
    const joined = this.#joinPath(this.#root, path);
    const fs = this.#fs;
    if (!fs.realPath) return joined;
    let realRoot: string;
    try {
      realRoot = await fs.realPath(this.#root);
    } catch {
      // The root itself cannot be resolved: fall back to the lexical join.
      return joined;
    }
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
   * symlink already at the object's own path is replaced by the rename rather
   * than followed, so a dangling link cannot carry the write outside the root.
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
   * @param _options - Accepted for interface parity; see above
   * @throws {Error} When the key is not usable (a `400` status hint)
   * @throws {StorageOperationUnsupportedError} When the file system has no
   *   `rename`
   */
  async put(path: string, data: Uint8Array, _options?: PutObjectOptions): Promise<void> {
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
    const resolved = await this.#resolvePath(path);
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
    if (path.includes('\\')) throw new Error('Local storage keys must use forward slashes');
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
    const resolved = await this.#resolvePath(path);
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
   * Lists one page of objects in UTF-8 byte order of the whole key. The
   * walk collects every matching key first and sorts once, so `a/b` comes
   * before `a1` (`/` is below `1`) and `a-b` before `a/b`; folders the
   * prefix rules out are never descended into.
   *
   * Hidden temporary files (`.setu-upload-*`, `.setu-write-probe-*`) are
   * not objects and are never listed. A link that resolves outside the
   * root is skipped, and so is a link back to a folder the walk is inside
   * of, so the walk cannot loop. Entries that vanish between the folder
   * listing and the `stat` are ignored.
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
    const collected: StorageObjectSummary[] = [];
    await this.#walkDirectory(fs, this.#root, '', prefix, new Set<string>(), collected);
    collected.sort((left, right) => compareUtf8Bytes(left.key, right.key));
    const remaining =
      after === undefined
        ? collected
        : collected.filter((object) => compareUtf8Bytes(object.key, after) > 0);
    const page = remaining.slice(0, limit);
    if (remaining.length > page.length) {
      return { objects: page, cursor: encodeLocalCursor(page[page.length - 1]!.key) };
    }
    return { objects: page };
  }

  /**
   * Walks one folder, collecting the files whose key starts with the
   * prefix. `dirKey` is the folder's key prefix (`''` for the root,
   * `'a/'` below it). A folder is descended into only when the prefix can
   * still match inside it: the prefix starts with the folder's key, or
   * the folder's key starts with the prefix.
   *
   * @param fs - The file system
   * @param dirPath - The folder's resolved path
   * @param dirKey - The folder's key prefix
   * @param prefix - The asked prefix, when any
   * @param ancestors - Canonical paths of the folders this one is inside of.
   *   Not every folder seen: a linked folder must not hide the real one
   * @param collected - Receives each matching file
   */
  async #walkDirectory(
    fs: IFileSystem,
    dirPath: string,
    dirKey: string,
    prefix: string | undefined,
    ancestors: ReadonlySet<string>,
    collected: StorageObjectSummary[],
  ): Promise<void> {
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
      names = await fs.readdir(dirPath);
    } catch (error) {
      if (isMissingFileError(error)) return;
      throw error;
    }
    for (const name of names) {
      if (name.startsWith('.setu-upload-') || name.startsWith('.setu-write-probe-')) continue;
      const key = dirKey + name;
      let resolved: string;
      try {
        resolved = await this.#resolvePath(key);
      } catch (error) {
        // A link resolving outside the root is not an object here.
        if (error instanceof Error && error.message.startsWith('Path traversal attempt blocked'))
          continue;
        throw error;
      }
      let found: StatResult;
      try {
        found = await fs.stat(resolved);
      } catch (error) {
        // Vanished between the listing and the stat: not an object.
        if (isMissingFileError(error)) continue;
        throw error;
      }
      if (found.isDirectory) {
        const childKey = `${key}/`;
        if (prefix === undefined || prefix.startsWith(childKey) || childKey.startsWith(prefix)) {
          await this.#walkDirectory(fs, resolved, childKey, prefix, inside, collected);
        }
        continue;
      }
      if (!found.isFile) continue;
      if (prefix !== undefined && !key.startsWith(prefix)) continue;
      collected.push({
        key,
        size: found.size,
        ...(found.mtime === undefined ? {} : { lastModified: found.mtime }),
      });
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
   * unchanged, and a symlink already at the target's path is replaced
   * rather than followed. Returns `false` when the source is no stored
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
    const resolvedTarget = await this.#resolvePath(to);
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
      throw error;
    }
    return true;
  }

  /**
   * Moves an object by renaming it, creating the target folder first.
   * Returns `false` when the source is no stored file — a folder is not
   * an object. Moving onto itself returns whether it exists and never
   * deletes it. A file system without `rename` is refused with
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
    await fs.rename(await this.#resolvePath(from), await this.#resolvePath(to));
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

/** Compares two keys in UTF-8 byte order. */
function compareUtf8Bytes(left: string, right: string): number {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  const shared = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < shared; index += 1) {
    if (leftBytes[index] !== rightBytes[index]) return leftBytes[index]! - rightBytes[index]!;
  }
  return leftBytes.length - rightBytes.length;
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
    const key = new TextDecoder().decode(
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

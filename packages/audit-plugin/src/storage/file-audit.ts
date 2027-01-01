/**
 * FileAuditStorage — persists audit entries as JSONL via `runtime.fs`.
 *
 * Node/Deno/Bun only; throws at construction when `fs` is absent (Workers/edge).
 *
 * @module
 */
import { isMissingFileError } from '@setu-ts/common';
import { checks, readAuditQuery, readAuditPath } from '../options.ts';
import type { IFileSystem } from '@setu-ts/common';
import type { AuditQuery, IAuditStorage, StoredAuditEntry } from '../interfaces/index.ts';
import {
  freezeAuditRecord,
  isUnreadableEntry,
  matchAuditQuery,
  orderAndLimit,
  unreadableEntry,
} from './audit-record.ts';

/**
 * Lexical parent directory of a path, or `undefined` when the path has no
 * directory component (a bare filename) or resolves to a filesystem root.
 * `IFileSystem` exposes no `dirname`, so this is computed here; it handles both
 * `/` and `\` separators for cross-runtime paths.
 */
function parentDir(path: string): string | undefined {
  const idx = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  if (idx <= 0) return undefined;
  return path.slice(0, idx);
}

/** What every store in this process that writes the same file shares. */
interface FileWriteState {
  tail: Promise<void>;
  /** Whether the next native append looks at the last byte of the file first. */
  checkEnd: boolean;
}

const fileStates = new WeakMap<IFileSystem, Map<string, FileWriteState>>();

function stateFor(fs: IFileSystem, path: string): FileWriteState {
  let paths = fileStates.get(fs);
  if (paths === undefined) {
    paths = new Map();
    fileStates.set(fs, paths);
  }
  let state = paths.get(path);
  if (state === undefined) {
    state = { tail: Promise.resolve(), checkEnd: true };
    paths.set(path, state);
  }
  return state;
}

/**
 * File-backed audit storage. Writes JSONL to `path` via `runtime.fs`. Use one
 * writing process per file: the store puts its own appends in order, not those
 * of another process.
 *
 * At construction, when `fs` is absent, throws the documented error.
 */
export class FileAuditStorage implements IAuditStorage {
  private readonly fs: IFileSystem;
  private readonly path: string;
  private readonly file: FileWriteState;
  private _dirEnsured = false;
  /**
   * Whether the MOST RECENT append failed. Read by {@linkcode isHealthy}, and
   * cleared by the next append that succeeds, so it reports the sink's current
   * state rather than latching on one transient error.
   *
   * This is the truest signal this backend has and it costs nothing: the write
   * this reports is the write the audit trail depends on, where a probe is
   * only ever a proxy for it.
   */
  private _lastAppendFailed = false;

  /**
   * @param options.fs - The `IFileSystem` from runtime (required, throws absent).
   * @param options.path - JSONL file path; defaults to `'./audit.log'`.
   */
  constructor(options: { fs: IFileSystem; path?: string }) {
    if (!options?.fs) {
      throw new Error('FileAuditStorage requires runtime.fs which is absent on edge platforms');
    }
    options = checks.required.object('options', options);
    this.fs = options.fs;
    this.path = readAuditPath(options.path) ?? './audit.log';
    this.file = stateFor(this.fs, this.path);
  }

  /**
   * Serializes in-process appends through the file write queue.
   */
  async append(entry: StoredAuditEntry): Promise<void> {
    // A field a read does not know would make the line unreadable, so it is not written.
    const entryCopy = Object.fromEntries(
      Object.entries(structuredClone(entry)).filter(([name]) => RECORD_FIELDS.has(name)),
    ) as unknown as StoredAuditEntry;
    const next = this.file.tail.then(() => this.writeEntry(entryCopy));
    // The chain always resets to fulfilled so a single failure never bricks future writes,
    // and records the outcome on the way through so `isHealthy` can report it:
    this.file.tail = next.then(
      () => {
        this._lastAppendFailed = false;
      },
      () => {
        this._lastAppendFailed = true;
        this.file.checkEnd = true;
      },
    );
    await next; // still propagates THIS append's error to its caller
  }

  /**
   * Creates the target file's parent directory (recursively) on first write, so
   * a configured `path` in a not-yet-existing directory does not fail with
   * ENOENT. Idempotent: runs once per instance (guarded by `_dirEnsured`), and
   * is serialized by the file write queue so there is no race on the flag.
   */
  private async ensureDir(): Promise<void> {
    if (this._dirEnsured) return;
    const dir = parentDir(this.path);
    if (dir !== undefined) {
      await this.fs.mkdir(dir, { recursive: true });
    }
    this._dirEnsured = true;
  }

  private async writeEntry(entry: StoredAuditEntry): Promise<void> {
    const line = JSON.stringify(entry) + '\n';
    if (this.fs.appendFile !== undefined) {
      await this.ensureDir();
      const prefix = this.file.checkEnd ? await this.nativeAppendPrefix() : '';
      await this.fs.appendFile(this.path, new TextEncoder().encode(prefix + line));
      this.file.checkEnd = false;
    } else {
      const content = await this.readContent();
      await this.ensureDir();
      const separator = content.length === 0 || content.endsWith('\n') ? '' : '\n';
      await this.fs.writeFile(this.path, new TextEncoder().encode(content + separator + line));
    }
  }

  private async nativeAppendPrefix(): Promise<string> {
    try {
      const bytes = await this.fs.readFile(this.path);
      return bytes.length === 0 || bytes[bytes.length - 1] === 10 ? '' : '\n';
    } catch (error) {
      return isMissingFileError(error) ? '' : '\n';
    }
  }

  private async readContent(): Promise<string> {
    try {
      return new TextDecoder().decode(await this.fs.readFile(this.path));
    } catch (error) {
      if (isMissingFileError(error)) return '';
      throw error;
    }
  }

  /** Reads and filters lines via {@linkcode matchAuditQuery}. */
  async query(criteria?: AuditQuery): Promise<StoredAuditEntry[]> {
    criteria = readAuditQuery(criteria);
    const content = await this.readContent();
    const lines = content.split('\n').filter((l) => l.trim().length > 0);
    // A damaged line is an entry of the answer: skipping it would hide that a
    // record was lost, also from `verifyAuditEntries`.
    const entries: StoredAuditEntry[] = [];
    for (const line of lines) {
      entries.push(readLine(line) ?? unreadableEntry(entries.at(-1)?.timestamp ?? 0));
    }

    // A damaged line is an entry of the answer: skipping it would hide that a
    // record was lost, also from `verifyAuditEntries`. So no filter drops it.
    const filtered = entries.filter(
      (e) => isUnreadableEntry(e) || !criteria || matchAuditQuery(e, criteria),
    );
    return orderAndLimit(filtered, criteria?.limit);
  }

  /**
   * Reports whether the audit file's sink is reachable.
   *
   * Two signals, cheapest first. A most-recent append that FAILED is
   * conclusive — the trail is demonstrably not being written, whatever the
   * filesystem says now. Otherwise the target directory is `stat`ed, which is
   * what catches the failure that has no write to observe yet: a volume
   * unmounted, a path deleted, a network mount gone away.
   *
   * It deliberately does NOT write a probe file. The M70k `LocalStorageProvider`
   * precedent proves a root writable at `connect()`, but this backend has no
   * connect phase, and probing by writing on a health interval would either
   * append junk to the audit trail itself or litter its directory — for a
   * capability whose whole value is that its file contains exactly what was
   * logged. A root that is readable but not writable is therefore reported
   * `true` until the first append proves otherwise, which is the one gap here
   * and is the reason the append outcome is tracked at all.
   *
   * @returns `true` when the sink looks writable, `false` when the last append
   * failed, or the parent cannot be reached, or it is not a directory
   * @since 0.6.0
   */
  async isHealthy(): Promise<boolean> {
    if (this._lastAppendFailed) {
      return false;
    }
    const dir = parentDir(this.path);
    if (dir === undefined) {
      // A bare filename resolves against the process's own working directory,
      // which is not a sink that can go away independently of the process.
      return true;
    }
    try {
      // `isDirectory`, not merely "the stat resolved". A regular file at the
      // configured parent — `/var/audit` when the sink is
      // `/var/audit/trail.log` — stats perfectly well and then makes
      // `ensureDir()` and every append fail, so treating a successful stat as
      // the answer publishes a sink that cannot be written to as healthy.
      const stat = await this.fs.stat(dir);
      return stat.isDirectory;
    } catch {
      return false;
    }
  }

  /** File storage is always ready once constructed (we don't probe the FS). */
  isReady(): boolean {
    return true;
  }

  /** Awaits the serialized write chain so no in-flight append is lost on close. */
  close(): Promise<void> {
    return this.file.tail;
  }
}

/** The fields a stored record has. */
const RECORD_FIELDS: ReadonlySet<string> = new Set([
  'action',
  'resource',
  'resourceId',
  'userId',
  'result',
  'before',
  'after',
  'metadata',
  'integrity',
  'id',
  'timestamp',
]);

/** The fields whose value is a body object. */
const BODY_FIELDS = ['before', 'after', 'metadata'] as const;

/** The entry a line holds, or `undefined` when the line is damaged. */
function readLine(line: string): StoredAuditEntry | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    // Parsing keeps only the last of two fields with one name, so a line that
    // repeats a field is not the same text when it is written again.
    if (JSON.stringify(parsed) !== line.trim()) return undefined;
    const record = parsed as Record<string, unknown>;
    if (Object.keys(record).some((name) => !RECORD_FIELDS.has(name))) return undefined;
    for (const field of BODY_FIELDS) {
      if (!Object.hasOwn(record, field)) continue;
      const body = record[field];
      if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
    }
    return freezeAuditRecord(parsed as StoredAuditEntry);
  } catch {
    return undefined;
  }
}

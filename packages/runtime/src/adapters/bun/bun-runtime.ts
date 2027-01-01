/**
 * Bun runtime adapter — provides {@linkcode IRuntimeServices} on Bun.
 *
 * Uses dependency injection: a {@linkcode BunHost} interface exposes only the
 * Bun-specific operations needed, so unit tests can pass a fake host.
 *
 * The default host is built by {@linkcode buildBunHost} from static `node:`
 * built-ins (`node:fs`, `node:os`, `node:process`), which Bun implements — NOT
 * from members of the `Bun` global. Bun's own file API is `Bun.file()` /
 * `Bun.write()`; it has no `Bun.readFile`, `Bun.stat`, `Bun.readdir`,
 * `Bun.mkdir`, `Bun.rm`, `Bun.realPath`, `Bun.hostname`, or `Bun.exit`, so the
 * previous `globalThis.Bun as BunHost` cast produced a host whose file-system,
 * hostname, and exit members were all `undefined` at runtime. Only
 * `Bun.version` is read from the global (when present).
 *
 * @module
 */

import { createNodeServerDnsResolver } from '../shared/node-server-dns-resolver.ts';
import { createGuardedFetch as createSharedGuardedFetch } from '../shared/guarded-fetch.ts';
import type {
  DnsResolverOptions,
  GuardedFetch,
  GuardedFetchOptions,
  IDnsResolver,
  IFileSystem,
  IRuntimeServices,
  IWorkerHost,
  RuntimeSignal,
} from '@setu-ts/common';
import {
  createReadStream,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { hostname as osHostname } from 'node:os';
import process from 'node:process';
// Named in the public types below, so that a build of them alone also loads Node's types.
import type { Readable } from 'node:stream';
import { mergeRuntimeServices } from '../../services/cross-runtime.ts';
import { createAsyncContext } from '../../services/async-context.ts';
import { createBunFatalErrorObserver, processFatalErrors } from '../shared/fatal-error-observer.ts';
import type { FatalErrorHandler } from '../shared/fatal-error-observer.ts';
import { createWebWorkerHost, readWebWorkerGlobals } from '../shared/web-worker-host.ts';
import { createNodeDnsResolver } from '../shared/node-dns-resolver.ts';

/**
 * Minimal interface covering the Bun-specific operations used by this adapter.
 * Inject this interface to test the adapter without real Bun.
 */
export interface BunHost {
  /** Bun version string. */
  version: string;
  /** Returns the host name. */
  hostname: string;
  /** Environment variable map. */
  env: { [key: string]: string | undefined };
  /** Exit the process. */
  exit: (code?: number) => never;
  /**
   * Registers a process-termination signal listener.
   *
   * Sourced from `node:process`, not the `Bun` global — see this module's own
   * header for why the global cannot be trusted to carry these members.
   */
  onSignal: (signal: RuntimeSignal, handler: () => void) => void;
  /**
   * Observes an error about to end the process (see
   * `IRuntimeServices.onFatalError`). Absent when the process object cannot
   * remove a listener or count them.
   */
  onFatalError?: (handler: FatalErrorHandler) => () => void;
  /**
   * Read file as bytes. The default host throws the filesystem's own error; an
   * injected host may still answer `null` for a missing file.
   */
  readFile: (path: string) => Uint8Array | null;
  /** Resolve a canonical path; an injected host may answer `null` for a missing one. */
  realPath: (path: string) => string | null;
  /** Write bytes to a file. */
  writeFile: (path: string, data: Uint8Array) => void;
  /** Streams to a file. @since 0.14.0 */
  writeStream?: NonNullable<IFileSystem['writeStream']>;
  /** Renames a file. @since 0.14.0 */
  rename?: NonNullable<IFileSystem['rename']>;
  /** Appends bytes to a file. @since 0.15.0 */
  appendFile?: NonNullable<IFileSystem['appendFile']>;
  /** Get file/directory info. */
  stat: (path: string) => BunFileInfo | null;
  /** List directory entries. */
  readdir: (path: string) => readonly string[] | null;
  /** Create a directory. */
  mkdir: (path: string, options?: { recursive?: boolean }) => boolean;
  /** Remove a file or directory. */
  rm: (path: string, options?: { recursive?: boolean }) => boolean;
  /**
   * Create a read stream for a file. The default host throws the filesystem's
   * own error; an injected host may answer `null`.
   */
  createReadStream?: (
    path: string,
    options?: { start?: number; end?: number },
  ) => Readable | NodeJS.ReadableStream | null;
}

/** File info returned by BunHost.stat(). */
export interface BunFileInfo {
  isFile: boolean;
  isDirectory: boolean;
  size: number;
  mtime: Date;
}

/**
 * Creates {@linkcode IRuntimeServices} backed by Bun APIs.
 *
 * @param host - Injected Bun host (defaults to {@linkcode buildBunHost}, which
 * is backed by `node:` built-ins — NOT by members of the `Bun` global)
 * @param workers - Injected worker host (defaults to the web `Worker` host)
 * @param dns - Injected DNS resolver (defaults to the shared `node:dns/promises`
 * resolver, which Bun implements)
 * @param createDnsResolver - Injected creator for resolvers with chosen name servers
 * @param createGuardedFetch - Injected creator for guarded outbound fetches
 * @returns Complete runtime services for Bun
 */
export function createBunRuntimeServices(
  host: BunHost = buildBunHost(),
  // Bun emits a non-standard `'close'` event on a `Worker` when the thread
  // ends, so worker-death detection is available here and the pool no longer
  // depends on a task timeout to notice one.
  workers: IWorkerHost = createWebWorkerHost(readWebWorkerGlobals(), { exitEventName: 'close' }),
  dns: IDnsResolver = createNodeDnsResolver(),
  createDnsResolver: (options: DnsResolverOptions) => IDnsResolver = createNodeServerDnsResolver,
  createGuardedFetch: (options?: GuardedFetchOptions) => GuardedFetch = createSharedGuardedFetch,
): IRuntimeServices {
  // Every method rejects with the host's own error, so its `code` (`ENOENT`,
  // `EACCES`) survives; a `null`/`false` from an injected host becomes an
  // error with a code too. A synchronous throw becomes a rejection.
  const fs: IFileSystem = {
    readFile: (path: string) =>
      Promise.resolve().then(() => {
        const data = host.readFile(path);
        if (data === null) throw missingPath('read', path);
        return data;
      }),
    realPath: (path: string) =>
      Promise.resolve().then(() => {
        const resolved = host.realPath(path);
        if (resolved === null) throw missingPath('realpath', path);
        return resolved;
      }),
    writeFile: (path: string, data: Uint8Array) =>
      Promise.resolve().then(() => host.writeFile(path, data)),
    ...(host.writeStream && { writeStream: host.writeStream.bind(host) }),
    ...(host.rename && { rename: host.rename.bind(host) }),
    ...(host.appendFile && { appendFile: host.appendFile.bind(host) }),
    stat: (path: string) =>
      Promise.resolve().then(() => {
        const info = host.stat(path);
        if (info === null) throw missingPath('stat', path);
        return {
          isFile: info.isFile,
          isDirectory: info.isDirectory,
          size: info.size,
          mtime: info.mtime,
        };
      }),
    readdir: (path: string) =>
      Promise.resolve().then(() => {
        const entries = host.readdir(path);
        if (entries === null) throw missingPath('readdir', path);
        return entries;
      }),
    mkdir: (path: string, options?: { readonly recursive?: boolean }) =>
      Promise.resolve().then(() => {
        if (!host.mkdir(path, options)) throw new Error(`mkdir failed for '${path}'`);
      }),
    rm: (path: string, options?: { readonly recursive?: boolean }) =>
      Promise.resolve().then(() => {
        if (!host.rm(path, options)) throw new Error(`rm failed for '${path}'`);
      }),
    readStream: async (
      path: string,
      options?: { readonly start?: number; readonly end?: number },
    ): Promise<ReadableStream<Uint8Array>> => {
      if (!host.createReadStream) {
        throw new Error('readStream not supported on this Bun version');
      }
      const stream = host.createReadStream!(path, options);
      if (stream === null) {
        throw new Error('Failed to create read stream');
      }
      const { Readable } = await import('node:stream');
      const web = Readable.toWeb(stream as never);
      return web as ReadableStream<Uint8Array>;
    },
  };

  return mergeRuntimeServices({
    platform: () => 'bun',
    reportError: (record) => {
      try {
        process.stderr.write(`${JSON.stringify(record)}\n`);
      } catch {
        // Last-resort reporting must never replace the request failure.
      }
    },
    version: () => host.version,
    hostname: () => host.hostname,
    env: host.env as Readonly<Record<string, string | undefined>>,
    exit: (code?: number) => host.exit(code),
    onSignal: (signal: RuntimeSignal, handler: () => void) => host.onSignal(signal, handler),
    ...(host.onFatalError === undefined ? {} : { onFatalError: host.onFatalError }),
    fs,
    workers,
    dns,
    createDnsResolver,
    createGuardedFetch,
    createAsyncContext,
  });
}

/**
 * The built-ins {@linkcode buildBunHost} needs, injectable so every wrapper is
 * unit-testable without real file-system access. Shapes match `node:fs` (sync),
 * `node:os`, and `node:process`, all of which Bun implements.
 */
export interface BunModules {
  /** Synchronous file-system operations (compatible with `node:fs`). */
  fs: {
    readFileSync(path: string): Uint8Array;
    realpathSync(path: string): string;
    writeFileSync(path: string, data: Uint8Array): void;
    /** Renames a file. @since 0.14.0 */
    renameSync?(from: string, to: string): void;
    /** Appends bytes to a file. @since 0.15.0 */
    appendFile?: NonNullable<IFileSystem['appendFile']>;
    statSync(path: string): {
      isFile(): boolean;
      isDirectory(): boolean;
      size: number;
      mtime: Date;
    };
    readdirSync(path: string): string[];
    mkdirSync(path: string, options?: { recursive?: boolean }): string | undefined;
    rmSync(path: string, options?: { recursive?: boolean }): void;
    createReadStream?: (
      path: string,
      options?: { start?: number; end?: number },
    ) => NodeJS.ReadableStream | null;
  };
  /** Process object (version, env, exit, signal listening). */
  proc: {
    version: string;
    versions: Record<string, string | undefined>;
    env: Record<string, string | undefined>;
    exit: (code?: number) => never;
    on: (event: RuntimeSignal, listener: () => void) => void;
  };
  /** Hostname function (from `node:os`). */
  hostname: () => string;
  /**
   * The `Bun` global when running on Bun, `undefined` elsewhere — supplies
   * the version and native incremental writer. Required so callers and tests
   * state it explicitly and every version-resolution arm stays reachable.
   */
  bunGlobal: { version?: string; file?(path: string): { writer(): IBunWriteSink } } | undefined;
}

interface IBunWriteSink {
  write(chunk: Uint8Array): number | Promise<number>;
  flush(): number | Promise<number>;
  end(): number | Promise<number>;
}

/**
 * Builds the default {@linkcode BunHost} from `node:` built-ins, which Bun
 * implements.
 *
 * Filesystem errors propagate unchanged, `code` included, so
 * {@linkcode createBunRuntimeServices} rejects with the same error and a caller
 * can tell a missing file (`ENOENT`) from a refused one (`EACCES`).
 *
 * @param mods - Injectable built-ins (defaults to the real `node:` modules)
 * @returns A fully-wired BunHost
 */
export function buildBunHost(
  mods: BunModules = {
    fs: {
      readFileSync,
      realpathSync,
      renameSync,
      appendFile,
      writeFileSync,
      statSync,
      readdirSync,
      mkdirSync,
      rmSync,
      createReadStream,
    },
    proc: process,
    hostname: osHostname,
    bunGlobal: (globalThis as { Bun?: BunModules['bunGlobal'] }).Bun,
  },
): BunHost {
  const openFile = mods.bunGlobal?.file?.bind(mods.bunGlobal);
  const move = mods.fs.renameSync?.bind(mods.fs);
  return {
    version: mods.bunGlobal?.version ?? mods.proc.versions.bun ?? mods.proc.version,
    hostname: mods.hostname(),
    env: mods.proc.env,
    exit: (code?: number) => mods.proc.exit(code),
    onSignal: (signal: RuntimeSignal, handler: () => void) => mods.proc.on(signal, handler),
    ...processFatalErrors(mods.proc, createBunFatalErrorObserver),
    readFile: (path: string) => mods.fs.readFileSync(path),
    ...(mods.fs.appendFile && { appendFile: mods.fs.appendFile.bind(mods.fs) }),
    realPath: (path: string) => mods.fs.realpathSync(path),
    writeFile: (path: string, data: Uint8Array) => {
      mods.fs.writeFileSync(path, data);
    },
    ...(openFile && {
      writeStream: async (path: string, body: ReadableStream<Uint8Array>): Promise<void> => {
        let sink: IBunWriteSink;
        try {
          // `writer()` opens without truncating: empty an existing file first,
          // as Node's `'w'` and Deno's `truncate` do. Both throw synchronously.
          mods.fs.writeFileSync(path, new Uint8Array(0));
          sink = openFile(path).writer();
        } catch (error) {
          // Never opened, so nothing reads the body: release it here.
          // Not awaited: an application's cancel hook need not settle.
          void body.cancel(error).catch(() => {});
          throw error;
        }
        await writeBunStream(sink, body);
      },
    }),
    ...(move && {
      rename: async (from: string, to: string): Promise<void> => {
        await Promise.resolve().then(() => move(from, to));
      },
    }),
    stat: (path: string) => {
      const st = mods.fs.statSync(path);
      return { isFile: st.isFile(), isDirectory: st.isDirectory(), size: st.size, mtime: st.mtime };
    },
    readdir: (path: string) => mods.fs.readdirSync(path),
    mkdir: (path: string, options?: { recursive?: boolean }) => {
      mods.fs.mkdirSync(path, options);
      return true;
    },
    rm: (path: string, options?: { recursive?: boolean }) => {
      mods.fs.rmSync(path, options);
      return true;
    },
    // Returned through the host seam rather than imported inside `readStream`,
    // so the adapter's stream branches are unit-testable with a fake host.
    createReadStream: (path: string, options?: { start?: number; end?: number }) =>
      mods.fs.createReadStream?.(path, options) ?? null,
  };
}

async function writeBunStream(
  sink: IBunWriteSink,
  body: ReadableStream<Uint8Array>,
): Promise<void> {
  try {
    for await (const chunk of body) {
      await sink.write(chunk);
      await sink.flush();
    }
  } catch (error) {
    await Promise.resolve()
      .then(() => sink.end())
      .catch(() => {});
    throw error;
  }
  await sink.end();
}

/** The error for a `null` from an injected host: a missing path, with `code: 'ENOENT'`. */
function missingPath(operation: string, path: string): Error {
  return Object.assign(new Error(`ENOENT: no such file or directory, ${operation} '${path}'`), {
    code: 'ENOENT',
  });
}

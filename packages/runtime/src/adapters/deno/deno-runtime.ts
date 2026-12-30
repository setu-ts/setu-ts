/**
 * Deno runtime adapter — provides {@linkcode IRuntimeServices} using Deno APIs.
 *
 * Uses dependency injection: a {@linkcode DenoHost} interface exposes only the
 * Deno-specific operations needed, defaulting to the real `Deno` global via a
 * single boundary cast. This allows unit testing on any runtime by passing a
 * fake host.
 *
 * @module
 */

import { createDenoServerDnsResolver } from './deno-server-dns-resolver.ts';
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
import { mergeRuntimeServices } from '../../services/cross-runtime.ts';
import { createAsyncContext } from '../../services/async-context.ts';
import { createDenoFatalErrorObserver } from '../shared/fatal-error-observer.ts';
import type { GlobalEventHost } from '../shared/fatal-error-observer.ts';
import { createWebWorkerHost } from '../shared/web-worker-host.ts';
import { createDenoDnsResolver } from './deno-dns-resolver.ts';
import type { DenoSrvRecord } from './deno-dns-resolver.ts';

/**
 * Minimal interface covering the Deno-specific operations used by this adapter.
 * Inject this interface to test the adapter without real Deno.
 */
export interface DenoHost {
  /** Standard error writer; optional for legacy injected hosts. */
  stderr?: { writeSync(data: Uint8Array): number };
  /** Current runtime version string. */
  version: { deno: string };
  /** Returns the host name. */
  hostname(): string;
  /** Environment variable map. */
  env: { toObject(): Record<string, string> };
  /** Exit the process. */
  exit(code?: number): never;
  /**
   * Build metadata. Read for `os` alone, to decide whether signal listening is
   * available — see {@linkcode createDenoRuntimeServices}.
   */
  build: { os: string };
  /**
   * Registers a signal listener.
   *
   * **Throws on Windows**, which is why the adapter guards on
   * {@linkcode DenoHost.build} rather than calling this unconditionally.
   */
  addSignalListener(signal: RuntimeSignal, handler: () => void): void;
  /** Removes a signal listener; optional for legacy injected hosts. @since 0.15.0 */
  removeSignalListener?(signal: RuntimeSignal, handler: () => void): void;
  /** This process's id; optional for legacy injected hosts. @since 0.15.0 */
  pid?: number;
  /** Sends a signal to a process; optional for legacy injected hosts. @since 0.15.0 */
  kill?(pid: number, signal: RuntimeSignal): void;
  /** Reads a permission without asking; optional for legacy injected hosts. @since 0.15.0 */
  permissions?: { querySync(descriptor: { name: 'run' }): { readonly state: string } };
  /** Read file as bytes. */
  readFile(path: string): Promise<Uint8Array>;
  /** Resolve a path to its canonical absolute form, following symlinks. */
  realPath(path: string): Promise<string>;
  /** Write bytes to a file. */
  writeFile(path: string, data: Uint8Array, options?: { append?: boolean }): Promise<void>;
  /** Renames a file. @since 0.14.0 */
  rename?(from: string, to: string): Promise<void>;
  /** Get file/directory info. */
  stat(path: string): Promise<DenoFileInfo>;
  /**
   * Lists directory entries. Named and shaped after the real API this host
   * defaults to: `Deno.readDir` (capital `D`) returns an **async** iterable,
   * so it must be consumed with `for await`.
   */
  readDir(path: string): AsyncIterable<DenoDirEntry>;
  /** Create a directory. */
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  /** Remove a file or directory. */
  remove(path: string, options?: { recursive?: boolean }): Promise<void>;
  /** Resolves SRV records. */
  resolveDns(
    query: string,
    recordType: 'SRV',
    options?: { nameServer?: { ipAddr: string; port: number }; signal?: AbortSignal },
  ): Promise<DenoSrvRecord[]>;
  /** Resolves address records. */
  resolveDns(
    query: string,
    recordType: 'A' | 'AAAA',
    options?: { nameServer?: { ipAddr: string; port: number }; signal?: AbortSignal },
  ): Promise<string[]>;
  /** Opens a file for reading or writing. */
  open(
    path: string,
    options?: { create?: boolean; truncate?: boolean; write?: boolean },
  ): Promise<DenoFile>;
}

/** The members of an open Deno file that this adapter uses. @since 0.15.0 */
export interface DenoFile {
  /** Reads the file as a stream. */
  readonly readable: ReadableStream<Uint8Array>;
  /** Writes the file as a stream. */
  readonly writable: WritableStream<Uint8Array>;
  /** Reads into `buffer`; `null` at the end of the file. */
  read(buffer: Uint8Array): Promise<number | null>;
  /** Moves the file position; `whence` is `0` for the start. */
  seek(offset: number, whence: number): Promise<number>;
  /** Closes the file. */
  close(): void;
}

/** File info returned by DenoHost.stat(). */
export interface DenoFileInfo {
  isFile: boolean;
  isDirectory: boolean;
  size: number;
  mtime: Date | null;
}

/** Directory entry returned by DenoHost.readdir(). */
export interface DenoDirEntry {
  name: string;
}

/** How long an exit after SIGHUP waits for the signal to end the process. */
const HANG_UP_WAIT_MS = 250;

/**
 * Whether a process may signal itself without Deno asking the user first. Before
 * Deno 2.9 that needed `--allow-run`, and the question would hold up the exit.
 */
function signalsItself(host: DenoHost): boolean {
  const [major = 0, minor = 0] = host.version.deno.split('.').map(Number);
  if (major > 2 || (major === 2 && minor >= 9)) return true;
  return host.permissions?.querySync({ name: 'run' }).state === 'granted';
}

/**
 * Creates {@linkcode IRuntimeServices} backed by Deno APIs.
 *
 * @param host - Injected Deno host (defaults to real Deno global)
 * @param workers - Injected worker host (defaults to the web `Worker` host)
 * @param dns - Injected DNS resolver (defaults to one over the host's `resolveDns`)
 * @param globalEvents - Where uncaught errors are announced (defaults to the global scope; `null` for none)
 * @param createDnsResolver - Injected creator for resolvers with chosen name servers
 * @param createGuardedFetch - Injected creator for guarded outbound fetches
 * @returns Complete runtime services for Deno
 */
export function createDenoRuntimeServices(
  host: DenoHost = Deno as unknown as DenoHost,
  // No `exitEventName`: Deno's web `Worker` emits NOTHING to the host when a
  // worker ends itself — not `close`, `exit`, `error` or `messageerror` — and
  // a later `postMessage` still resolves, so a dead worker is undetectable
  // here. The handles therefore omit `onExit` and `reportsExit()` is `false`,
  // which is what lets the WorkerPoolPlugin say so instead of appearing to
  // have detection it does not have. Do not pass an event name speculatively.
  workers: IWorkerHost = createWebWorkerHost(),
  dns: IDnsResolver = createDenoDnsResolver(host),
  // Deno reports an uncaught error or rejection through the global `error`
  // and `unhandledrejection` events, not through the `Deno` namespace.
  // `null` (not `undefined`, which would take this default) means none.
  globalEvents: GlobalEventHost | null = globalThis as unknown as GlobalEventHost,
  createDnsResolver: (options: DnsResolverOptions) => IDnsResolver = (options) =>
    createDenoServerDnsResolver(options, host),
  createGuardedFetch: (options?: GuardedFetchOptions) => GuardedFetch = createSharedGuardedFetch,
): IRuntimeServices {
  const fs: IFileSystem = {
    readFile: (path: string) => host.readFile(path),
    realPath: (path: string) => host.realPath(path),
    writeFile: (path: string, data: Uint8Array) => host.writeFile(path, data),
    appendFile: (path: string, data: Uint8Array) => host.writeFile(path, data, { append: true }),
    writeStream: async (path: string, body: ReadableStream<Uint8Array>): Promise<void> => {
      let opened: Awaited<ReturnType<typeof host.open>>;
      try {
        opened = await host.open(path, { create: true, truncate: true, write: true });
      } catch (error) {
        // Never opened, so nothing reads the body: release it here.
        // Not awaited: an application's cancel hook need not settle.
        void body.cancel(error).catch(() => {});
        throw error;
      }
      // Disposal closes the file unless the finished stream already did; the
      // symbol stays out of `DenoFile`, whose type must compile with any `lib`.
      using file = opened as DenoFile & Disposable;
      // Disposal covers failures before pipeTo has acquired the writable.
      await body.pipeTo(file.writable);
    },
    ...(host.rename && { rename: host.rename.bind(host) }),
    stat: (path: string) =>
      host.stat(path).then((info) => ({
        isFile: info.isFile,
        isDirectory: info.isDirectory,
        size: info.size,
        ...(info.mtime !== null ? { mtime: info.mtime } : {}),
      })),
    readdir: async (path: string) => {
      const entries: string[] = [];
      for await (const entry of host.readDir(path)) {
        entries.push(entry.name);
      }
      return entries as readonly string[];
    },
    mkdir: (path: string, options?: { readonly recursive?: boolean }) => host.mkdir(path, options),
    rm: (path: string, options?: { readonly recursive?: boolean }) => host.remove(path, options),
    readStream: async (
      path: string,
      options?: { readonly start?: number; readonly end?: number },
    ): Promise<ReadableStream<Uint8Array>> => {
      const file = await host.open(path);
      let cancelled = false;
      let closed = false;
      let bytesWritten = 0;
      let bytesRemaining = Infinity;

      // Deno FsFile.readable has no range parameter — when a range is
      // requested we seek to start and enforce an explicit byte limit so the
      // stream closes after exactly end - start + 1 bytes.
      if (options?.start !== undefined) {
        await file.seek(options.start, Deno.SeekMode.Start);
        if (options.end !== undefined) {
          bytesRemaining = options.end - options.start + 1;
        }
      }

      const closeFile = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        try {
          await file.close();
        } catch {
          // Ignore close errors — the stream is already terminating.
        }
      };

      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (cancelled) {
            await closeFile();
            controller.close();
            return;
          }

          if (bytesWritten >= bytesRemaining) {
            await closeFile();
            controller.close();
            return;
          }

          const chunkSize = Math.min(64 * 1024, bytesRemaining - bytesWritten);
          const buffer = new Uint8Array(chunkSize);
          let totalRead = 0;

          try {
            while (totalRead < chunkSize) {
              const bytesRead = await file.read(buffer.subarray(totalRead));
              if (bytesRead === 0 || bytesRead === null) {
                break;
              }
              totalRead += bytesRead;
            }
          } catch (error) {
            await closeFile();
            controller.error(error);
            return;
          }

          if (totalRead === 0) {
            await closeFile();
            controller.close();
            return;
          }

          bytesWritten += totalRead;
          controller.enqueue(buffer.subarray(0, totalRead));

          if (bytesWritten >= bytesRemaining) {
            await closeFile();
          }
        },
        cancel: async () => {
          cancelled = true;
          await closeFile();
        },
      });

      return stream;
    },
  };

  // Windows has no POSIX signals, and `Deno.addSignalListener('SIGTERM')`
  // THROWS there rather than no-opping. The member is therefore omitted
  // entirely on Windows — the same shape as `dns` on Workers — so a caller
  // reading `runtime.onSignal?.(…)` degrades instead of crashing at startup.
  // Callers must not read the presence of this key as "signals are supported":
  // read it as "this runtime can register one".
  const hangUpListeners: (() => void)[] = [];
  let hungUp = false;
  const signals =
    host.build.os === 'windows'
      ? {}
      : {
          onSignal: (signal: RuntimeSignal, handler: () => void): void => {
            if (signal === 'SIGHUP') {
              if (hangUpListeners.length === 0) {
                const markHungUp = (): void => {
                  hungUp = true;
                };
                host.addSignalListener(signal, markHungUp);
                hangUpListeners.push(markHungUp);
              }
              hangUpListeners.push(handler);
            }
            host.addSignalListener(signal, handler);
          },
        };

  // `deno run --watch` runs the program in the watcher's own process, and an
  // exit there only means "wait for the next edit": after the terminal closed,
  // the watcher stayed behind. With no listener left, SIGHUP ends the process
  // itself. SIGTERM cannot be passed on the same way, because the watcher sends
  // SIGTERM before each restart, so the first edit would end it.
  const exit = (code?: number): never => {
    if (hungUp && host.kill !== undefined && host.pid !== undefined) {
      try {
        if (signalsItself(host)) {
          for (const listener of hangUpListeners.splice(0)) {
            host.removeSignalListener?.('SIGHUP', listener);
          }
          host.kill(host.pid, 'SIGHUP');
          // The signal reaches another thread first. Without this wait the exit below
          // sometimes won, and the exit status differed from run to run.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HANG_UP_WAIT_MS);
        }
      } catch {
        // The plain exit below still ends a program that is not watched.
      }
    }
    return host.exit(code);
  };

  const fatal =
    globalEvents !== null && typeof globalEvents.addEventListener === 'function'
      ? { onFatalError: createDenoFatalErrorObserver(globalEvents) }
      : {};

  return mergeRuntimeServices({
    ...fatal,
    platform: () => 'deno',
    reportError: (record) => {
      try {
        host.stderr?.writeSync(new TextEncoder().encode(`${JSON.stringify(record)}\n`));
      } catch {
        // Last-resort reporting must never replace the request failure.
      }
    },
    version: () => host.version.deno,
    hostname: () => host.hostname(),
    env: host.env.toObject() as Readonly<Record<string, string | undefined>>,
    exit,
    fs,
    workers,
    dns,
    createDnsResolver,
    createGuardedFetch,
    createAsyncContext,
    ...signals,
  });
}

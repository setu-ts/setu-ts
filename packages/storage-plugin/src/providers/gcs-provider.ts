/**
 * GcsProvider — Google Cloud Storage via lazy `@google-cloud/storage`.
 *
 * Follows the M25 inject-or-lazy pattern: accept an injected
 * {@linkcode IGcsClient} facade, or lazily import and adapt the SDK.
 *
 * @module
 */
import type {
  ByteRange,
  IRuntimeServices,
  ListObjectsOptions,
  ListObjectsResult,
  PutObjectOptions,
  SignedUpload,
  SignedUploadUrlOptions,
  StorageObjectDetails,
} from '@setu-ts/common';
import type { IGcsClient, StorageProvider } from '../interfaces/index.ts';
import {
  createEagerEventStream,
  looksLikeAsyncIterable,
  looksLikeEventStream,
} from './provider-stream.ts';
import { hasMethods } from './shape.ts';
import type { StorageDeadline, StorageOperation } from './fault.ts';
import {
  answeredBelow500,
  answeredStatus,
  resolveRequestTimeout,
  runBounded,
  removeMovedSource,
  toStorageError,
} from './fault.ts';
import {
  BackendUnavailableError,
  describeValueKind,
  InvalidCursorError,
  OptionalDependencyUnavailableError,
  optionChecks,
  storageKeyRefusal,
  StorageOperationUnsupportedError,
} from '@setu-ts/common';
import { signedUploadKeyRefusal } from '../services/storage-key.ts';
import { assertDownloadName, contentDispositionHeader } from '../services/download-name.ts';
import { assertListPrefix, resolveListLimit } from '../services/storage-list.ts';
import { assertByteRange, rangeNotSatisfiableError } from '../services/storage-range.ts';
import { createUploadWatchdog, idleUploadBody, uploadFailure } from './upload-stream.ts';
import {
  assertStorableContentType,
  assertStorableMetadata,
  assertStreamOptions,
  assertUploadSigningOptions,
  readSignedExpiry,
  signedExpiryDate,
} from './upload-options.ts';
import type {
  CreateReadStreamOptions,
  CreateWriteStreamOptions,
  File,
  GenerateSignedPostPolicyV4Options,
  GenerateSignedPostPolicyV4Response,
  GetSignedUrlConfig,
} from '@google-cloud/storage';

type GcsWriteStream = ReturnType<File['createWriteStream']>;

// ── SDK module shapes ─────────────────────────────────────────────────────

/** Shape of the GCS SDK module. */
export interface GcsSdkModule {
  Storage: new (config: Record<string, unknown>) => {
    bucket(name: string): GcsBucket;
  };
}

/** Query for {@linkcode GcsBucket.getFiles} (the SDK's `GetFilesOptions` subset used here). */
export interface GcsGetFilesQuery {
  prefix?: string;
  maxResults?: number;
  pageToken?: string;
  autoPaginate?: boolean;
}

/** The next-page query {@linkcode GcsBucket.getFiles} hands back, when one follows. */
export interface GcsNextQuery {
  pageToken?: string;
}

/** Shape of a GCS bucket handle. */
export interface GcsBucket {
  file(name: string): GcsFile;
  exists(): Promise<[boolean]>;
  getFiles(query: GcsGetFilesQuery): Promise<[GcsFile[], GcsNextQuery | null]>;
}

/**
 * Promise-style file shape exposed by the {@linkcode adaptGcsModule} facade
 * (the raw SDK {@linkcode GcsFile} is callback-style; the facade wraps it).
 * This is what {@linkcode GcsProvider} operates against.
 */
export interface GcsFacadeFile {
  /** The object's key. */
  readonly name: string;
  getMetadata(): Promise<[Record<string, unknown>]>;
  download(signal?: AbortSignal): Promise<{ body: Uint8Array | ArrayLike<number> }>;
  /**
   * Uploads the bytes. `signal`, when given, cancels the request that opens a
   * resumable upload session if it aborts (`@since 0.14.0`); a single-request
   * upload (`resumable: false`) is not changed by it.
   */
  save(
    data: Uint8Array,
    options: Record<string, unknown>,
    cb: (error: Error | null) => void,
    signal?: AbortSignal,
  ): void;
  delete(): Promise<boolean>;
  getSignedUrl(config: GetSignedUrlConfig): Promise<[string]>;
  /**
   * Copies this object onto `destination`, keeping content type and metadata
   * and replacing the target. Rejects with a `404` answer when the source is
   * absent. @since 0.15.0
   */
  copy(destination: GcsFacadeFile): Promise<unknown>;
  /** Creates a signed form policy when available. @since 0.14.0 */
  generateSignedPostPolicyV4?(
    options: GenerateSignedPostPolicyV4Options,
  ): Promise<GenerateSignedPostPolicyV4Response>;
  /**
   * Opens a resumable write stream when available. `signal`, when given,
   * cancels the request that opens the upload session if it aborts: the
   * stream's own `destroy()` does not end that request.
   *
   * @since 0.14.0
   */
  createWriteStream?(options: CreateWriteStreamOptions, signal?: AbortSignal): GcsWriteStream;
  /**
   * The object's bytes as a stream. Cancelling a `getStream` result destroys
   * it, then awaits its async iterator's `return()`. A Node `Readable`'s
   * iterator ends a pending read when the stream is destroyed (unless the
   * stream never emits `'close'`), so the cancel settles. An async
   * generator's `return()` queues behind a pending read, so a source built
   * that way, or one with no `destroy()`, holds the cancel until that read
   * settles: ending it is the source's job.
   */
  createReadStream(options?: CreateReadStreamOptions): NodeJS.ReadableStream;
}

/** One listed object, as {@linkcode GcsFacadeBucket.getFiles} hands it back. */
export interface GcsListedFile {
  /** The object's key. */
  readonly name: string;
  /** The object's resource metadata (`size` as a string, `updated`, …), when the server sent it. */
  readonly metadata?: Record<string, unknown>;
}

/** Bucket handle exposed by the facade (its `file()` returns a promisified file). */
export interface GcsFacadeBucket {
  file(name: string): GcsFacadeFile;
  /**
   * Lists one page of objects in key order, without auto-pagination. The
   * second element carries the `pageToken` for the next page, or is `null`
   * when this page is the last. @since 0.15.0
   */
  getFiles(
    query: GcsGetFilesQuery,
  ): Promise<[readonly GcsListedFile[], GcsNextQuery | null | undefined]>;
}

/** Shape of a GCS file handle. */
/**
 * Pinned @google-cloud/storage@7.x is dual-mode: every op supports both a Promise-returning
 * overload (no trailing callback) and a callback-style overload `(err, result) => void`.
 * Evidence from `@google-cloud/storage@7.21.0` type declarations (`file.d.ts`):
 *   - `download(): Promise<DownloadResponse>` / `download(cb)` / `download(opts, cb)`
 *   - `save(data): Promise<void>` / `save(data, cb)` / `save(data, opts, cb)`
 *   - `delete(): Promise<[Response]>` / `delete(opts, cb)` / `delete(cb)`
 *   - `getMetadata(): Promise<MetadataResponse<K>>` / `getMetadata(opts, cb)` / `getMetadata(cb)`
 *   - `getSignedUrl(cfg): Promise<GetSignedUrlResponse>` / `getSignedUrl(cfg, cb)`
 * The callback→Promise bridges below are safe (and the callback-style is what the provider
 * methods use for `put`).
 */
export interface GcsFile {
  /** The object's key. */
  readonly name: string;
  /** The object's resource metadata, populated by `getFiles`. */
  readonly metadata?: Record<string, unknown>;
  getMetadata(): Promise<[Record<string, unknown>]>;
  download(): Promise<{ body: Uint8Array | NodeJS.ReadableStream }>;
  save(
    data: Uint8Array,
    options: Record<string, unknown>,
    callback: (error: Error | null) => void,
  ): void;
  delete(callback: (error: Error | null) => void): void;
  getSignedUrl(config: GetSignedUrlConfig): Promise<[string]>;
  /** Copies onto a file of the destination, through a callback. @since 0.15.0 */
  copy(destination: GcsFile, callback: (error: Error | null) => void): void;
  /** Creates a signed form policy when available. @since 0.14.0 */
  generateSignedPostPolicyV4?: NonNullable<GcsFacadeFile['generateSignedPostPolicyV4']>;
  /** Opens a resumable write stream when available. @since 0.14.0 */
  createWriteStream?: NonNullable<GcsFacadeFile['createWriteStream']>;
  /**
   * The object's bytes as a stream. Cancelling a `getStream` result destroys
   * it, then awaits its async iterator's `return()`. A Node `Readable`'s
   * iterator ends a pending read when the stream is destroyed (unless the
   * stream never emits `'close'`), so the cancel settles. An async
   * generator's `return()` queues behind a pending read, so a source built
   * that way, or one with no `destroy()`, holds the cancel until that read
   * settles: ending it is the source's job.
   */
  createReadStream(options?: CreateReadStreamOptions): NodeJS.ReadableStream;
}

// ── Options ───────────────────────────────────────────────────────────────

/**
 * Options for {@linkcode GcsProvider}.
 *
 * @since 0.1.0
 */
export interface GcsProviderOptions {
  /** GCP project ID. */
  projectId?: string | undefined;
  /** Bucket name. */
  bucket: string;
  /**
   * API endpoint, such as a private endpoint or an emulator
   * (`http://127.0.0.1:4443`). Passed to the SDK as `apiEndpoint`; the SDK adds
   * `/storage/v1` itself. Setting it while `STORAGE_EMULATOR_HOST` is set is
   * refused with `RangeError` (the SDK would send JSON requests to the variable
   * and uploads here); an injected `client` is not checked. Set
   * `endpointAuth: false` with an emulator.
   *
   * @since 0.14.0
   */
  endpoint?: string | undefined;
  /**
   * Whether credentials are sent to a custom `endpoint`. The SDK sends none to
   * a custom endpoint unless told to, so this defaults to `true`; set `false`
   * only for an emulator that checks no credential.
   *
   * @default true
   * @since 0.14.0
   */
  endpointAuth?: boolean | undefined;
  /**
   * Bound on each backend call, in milliseconds. A read that does not settle
   * in time rejects with `BackendUnavailableError` (`503`), a write with
   * `BackendOutcomeUnknownError` (`504`). `0` disables the bound; anything
   * outside `0`–`2147483647` throws `RangeError` at construction. For
   * `putStream`, it is a no-progress bound, not a bound on the whole call:
   * it restarts on each chunk read from the producer, each chunk the SDK
   * write stream accepts and each `progress` event it emits. A demanded
   * chunk the producer holds for the bound fails as a source stall
   * (`408`), not a backend fault. For `getStream`, it bounds each wait for the
   * next chunk; the time the consumer takes between reads does not count. A
   * stream of an injected client that only emits events is not bounded.
   *
   * @default 30000
   * @since 0.14.0
   */
  requestTimeoutMs?: number | undefined;
  /** Injected client facade; bypasses the lazy SDK import. */
  client?: IGcsClient | undefined;
}

const checks = optionChecks('storage-plugin');

/**
 * Reads the GCS provider's options once.
 *
 * @param options - The options as given
 * @returns The checked options
 * @throws {TypeError | RangeError} When an option is not usable
 * @since 0.15.0
 * @internal
 */
export function readGcsProviderOptions(options: GcsProviderOptions): GcsProviderOptions {
  const config = checks.required.object('options', options);

  return {
    bucket: checks.required.text('bucket', config.bucket),
    projectId: checks.text('projectId', config.projectId),
    endpoint: checks.text('endpoint', config.endpoint),
    endpointAuth: checks.boolean('endpointAuth', config.endpointAuth),
    requestTimeoutMs: resolveRequestTimeout(config.requestTimeoutMs),
    client: checks.object('client', config.client),
  };
}

// ── Validation ────────────────────────────────────────────────────────────

const REQUIRED_GCS_METHODS = ['bucket'] as const;

/**
 * Validates that an injected object matches {@linkcode IGcsClient}.
 *
 * @param client - The candidate client
 * @returns `true` when the shape is valid
 * @since 0.1.0
 */
export function validateGcsClient(client: unknown): boolean {
  return hasMethods(client, REQUIRED_GCS_METHODS);
}

// ── NotFound detector ─────────────────────────────────────────────────────

/**
 * Reports whether an error is GCS's not-found answer (`code` 404). A message
 * test is not used: a 401 or 403 body can quote "Not Found" too.
 */
export function isGcsNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return code === 404;
}

// ── Adapt / Load seams ────────────────────────────────────────────────────

/**
 * Adapts the GCS SDK module to the structural {@linkcode IGcsClient} facade. Pure — unit-tested with a fake
 * module; the real module is supplied on the lazy path by {@linkcode loadGcsModule}.
 *
 * @param mod - The GCS SDK module (real or fake)
 * @param options - GCS connection options
 * @returns The facade wrapping a `Storage` client
 */
export function adaptGcsModule(
  mod: GcsSdkModule,
  options: GcsProviderOptions,
  deadline: StorageDeadline = { timeoutMs: resolveRequestTimeout(options.requestTimeoutMs) },
): IGcsClient {
  const storage = new mod.Storage(buildGcsConfig(options));
  const bucketName = options.bucket;

  return {
    // Readiness: the bucket answered. A refused credential or a missing bucket
    // is an answer (status < 500); a network failure, the bound or a 5xx is not.
    async isHealthy(): Promise<boolean> {
      try {
        await runBounded(deadline, 'gcs', 'probe', () => storage.bucket(bucketName).exists());
        return true;
      } catch (error) {
        return answeredBelow500(error);
      }
    },
    bucket(_name?: string): unknown {
      const b = storage.bucket(_name ?? bucketName);
      return {
        file(name: string) {
          const file = b.file(name);
          const { createWriteStream, generateSignedPostPolicyV4 } = file;
          return {
            name,
            getMetadata() {
              return new Promise<[Record<string, unknown>]>((resolve, reject) => {
                const fileHandle = file;
                (
                  fileHandle as {
                    getMetadata: (
                      cb: (err: Error | null, metadata: Record<string, unknown>) => void,
                    ) => void;
                  }
                ).getMetadata((err: Error | null, metadata: Record<string, unknown>) => {
                  if (err) reject(err);
                  else resolve([metadata]);
                });
              });
            },
            async download(signal?: AbortSignal) {
              readRequestTimeout(file, deadline);
              const readable = file.createReadStream();
              // Listening from before the first read, so an answer that is
              // already attached when the bound expires is known.
              const release = releaseWhenAttached(readable);
              if (signal !== undefined) {
                if (signal.aborted) release();
                else signal.addEventListener('abort', release, { once: true });
              }
              const chunks: Uint8Array[] = [];
              let size = 0;
              for await (const chunk of readable as AsyncIterable<unknown>) {
                const bytes = toBytes(chunk);
                chunks.push(bytes);
                size += bytes.length;
              }
              const body = new Uint8Array(size);
              let offset = 0;
              for (const chunk of chunks) {
                body.set(chunk, offset);
                offset += chunk.length;
              }
              return { body };
            },
            save(
              data: Uint8Array,
              options: Record<string, unknown>,
              cb: (error: Error | null) => void,
              signal?: AbortSignal,
            ) {
              // The SDK (7.22) takes no signal for an upload, and destroying
              // its write stream was measured to leave the request open.
              // `save` opens its resumable session through `createWriteStream`
              // and `startResumableUpload_`, which build that request from the
              // file's interceptors, so the bound's signal cancels it as it
              // does for `putStream`. A single-request upload is left as it
              // was: a `put` past its bound answers `504` while that request
              // may still finish.
              if (signal !== undefined && options['resumable'] !== false) {
                sessionRequestSignal(file, signal);
              }
              const fileHandle = file;
              (
                fileHandle as {
                  save: (
                    data: Uint8Array,
                    options: Record<string, unknown>,
                    cb: (error: Error | null) => void,
                  ) => void;
                }
              ).save(data, options, cb);
            },
            delete() {
              return new Promise<boolean>((resolve, reject) => {
                const fileHandle = file;
                (fileHandle as { delete: (cb: (err: Error | null) => void) => void }).delete(
                  (err: Error | null) => {
                    if (err) reject(err);
                    else resolve(true);
                  },
                );
              });
            },
            getSignedUrl(config: GetSignedUrlConfig) {
              return new Promise<[string]>((resolve, reject) => {
                const fileHandle = file;
                (
                  fileHandle as {
                    getSignedUrl: (
                      config: GetSignedUrlConfig,
                      cb: (err: Error | null, url: string) => void,
                    ) => void;
                  }
                ).getSignedUrl(config, (err: Error | null, url: string) => {
                  if (err) reject(err);
                  else resolve([url]);
                });
              });
            },
            copy(destination: GcsFacadeFile) {
              // The SDK reads a text destination as an address when it starts
              // with `gs://`, so the target is handed over as a file of this
              // bucket; the facade's destination carries its key as `name`.
              const destinationName = (destination as { name?: unknown }).name;
              if (typeof destinationName !== 'string') {
                return Promise.reject(
                  new Error('GcsProvider: a copy destination has no object name'),
                );
              }
              return new Promise<unknown>((resolve, reject) => {
                const fileHandle = file;
                (
                  fileHandle as {
                    copy: (dest: GcsFile, cb: (err: Error | null) => void) => void;
                  }
                ).copy(b.file(destinationName), (err: Error | null) => {
                  if (err) reject(err);
                  else resolve(undefined);
                });
              });
            },
            ...(typeof generateSignedPostPolicyV4 === 'function' && {
              generateSignedPostPolicyV4: generateSignedPostPolicyV4.bind(file),
            }),
            ...(typeof createWriteStream === 'function' && {
              createWriteStream(
                streamOptions: CreateWriteStreamOptions,
                signal?: AbortSignal,
              ): GcsWriteStream {
                if (signal !== undefined) sessionRequestSignal(file, signal);
                return createWriteStream.call(file, streamOptions);
              },
            }),
            createReadStream(options?: CreateReadStreamOptions) {
              readRequestTimeout(file, deadline);
              return (
                file as {
                  createReadStream: (options?: CreateReadStreamOptions) => NodeJS.ReadableStream;
                }
              ).createReadStream(options);
            },
          };
        },
        async getFiles(
          query: GcsGetFilesQuery,
        ): Promise<[readonly GcsListedFile[], GcsNextQuery | null | undefined]> {
          const [files, nextQuery] = await (
            b as {
              getFiles: (query: GcsGetFilesQuery) => Promise<[GcsFile[], GcsNextQuery | null]>;
            }
          ).getFiles(query);
          return [
            files.map((listed) => ({
              name: listed.name,
              ...(listed.metadata === undefined ? {} : { metadata: listed.metadata }),
            })),
            nextQuery,
          ];
        },
      };
    },
  } as IGcsClient;
}

/**
 * Builds the `Storage` constructor config.
 *
 * `retryOptions.autoRetry` is always `false`: on `@google-cloud/storage` 7.x
 * and 8.x a download whose retried request gets a `502` or `503` ends the
 * process with an unhandled `ERR_STREAM_UNABLE_TO_PIPE` (measured on Node
 * 24.22.1 with 7.22.0 and 8.4.0); with the SDK's retry off the same answer
 * rejects at once. A custom endpoint keeps authentication on unless
 * `endpointAuth` is `false`, because the SDK otherwise sends no credential to
 * it.
 *
 * @param options - GCS connection options
 * @returns The config record
 */
export function buildGcsConfig(options: GcsProviderOptions): Record<string, unknown> {
  const config: Record<string, unknown> = { retryOptions: { autoRetry: false } };
  if (options.projectId !== undefined) config.projectId = options.projectId;
  if (options.endpoint !== undefined) {
    config.apiEndpoint = options.endpoint;
    config.useAuthWithCustomEndpoint = options.endpointAuth ?? true;
  }
  return config;
}

/**
 * Lazily imports the GCS SDK. Only exercised on the lazy path.
 *
 * @returns The SDK module
 * @throws {Error} If the package cannot be resolved
 */
export async function loadGcsModule(): Promise<GcsSdkModule> {
  try {
    return (await import('@google-cloud/storage')) as unknown as GcsSdkModule;
  } catch (error) {
    throw new OptionalDependencyUnavailableError('@google-cloud/storage', {
      requiredBy: '@setu-ts/storage-plugin',
      cause: error,
    });
  }
}

/**
 * Google Cloud Storage provider.
 *
 * Downloads give up their SDK stream when the request deadline expires: at
 * once when the answer has arrived, otherwise as soon as it does, and an
 * unanswered request ends about a second after the bound. A `put` past its bound rejects with `BackendOutcomeUnknownError`
 * and cancels the request that opens its resumable session; an upload
 * already streaming its data, or a single-request upload
 * (`resumable: false`), is not cancelled and may still finish. Every
 * failure other than GCS's not-found answer is classified by `toStorageError`. `getStream` waits for the first
 * chunk before it answers, so an absent object, a refused credential or an
 * outage surfaces before a response is sent; the stream after that is pulled,
 * not drained eagerly, and errors with `BackendUnavailableError` when the next
 * chunk does not arrive within the bound or the connection is lost.
 *
 * @since 0.1.0
 */
export class GcsProvider implements StorageProvider {
  #client: IGcsClient | null = null;
  readonly #options: GcsProviderOptions;
  readonly #now: (() => number) | undefined;
  readonly #deadline: StorageDeadline;
  readonly #env: IRuntimeServices['env'] | undefined;
  /**
   * Delegates to the client's optional `isHealthy?()` — the lazily adapted
   * client's probe calls `bucket.exists()`. Assigned in `connect()` only when
   * the client provides the member; a client that omits it is *unknown*, and
   * the indicator reads absence (not `false`) as that.
   *
   * @since 0.1.0
   */
  isHealthy?: () => Promise<boolean>;

  /**
   * @param options - GCS connection/injection options
   * @param now - Wall-clock source (epoch ms) for signed-URL expiry. Injected by
   *   `createProvider` as `runtime.now()` (the only sanctioned clock outside
   *   `packages/runtime`). Without one, `getSignedUrl` rejects by name.
   * @param timing - The runtime timer surface for the bound (ambient timers
   *   when absent)
   * @param env - Runtime environment for checking `STORAGE_EMULATOR_HOST`
   * @throws {RangeError} When `requestTimeoutMs` is out of range, or an
   *   `endpoint` is given (and no `client` is injected) either without `env`
   *   or while `env.STORAGE_EMULATOR_HOST` is set
   */
  constructor(
    options?: GcsProviderOptions,
    now?: () => number,
    timing?: StorageDeadline['timing'],
    env?: IRuntimeServices['env'],
  ) {
    this.#options = options === undefined ? { bucket: '' } : readGcsProviderOptions(options);
    this.#now = checks.func('now', now);
    this.#env = env;
    this.#checkEndpoint();
    this.#deadline = {
      timeoutMs: resolveRequestTimeout(this.#options.requestTimeoutMs),
      ...(timing !== undefined && { timing }),
    };
  }

  /**
   * Establishes the GCS client — injects the SDK lazily or uses injected client.
   */
  async connect(): Promise<void> {
    if (this.#client !== null) return;
    this.#checkEndpoint();
    const injected = this.#options.client;
    if (injected !== undefined) {
      if (!validateGcsClient(injected)) {
        throw new Error('Injected GCS client is missing required method (bucket)');
      }
      this.#client = injected;
    } else {
      this.#client = adaptGcsModule(await loadGcsModule(), this.#options, this.#deadline);
    }
    this.#installProbe();
  }

  /**
   * Refuses `endpoint` beside `STORAGE_EMULATOR_HOST` for the SDK this provider
   * builds: the SDK sends JSON API calls to the variable's raw value (no
   * `/storage/v1`, no scheme added) and uploads to `endpoint`, so the two
   * settings would split one object's reads and writes. An injected client is
   * the caller's to configure, so it is not checked; without `env` the check
   * cannot run, so the endpoint is refused.
   */
  #checkEndpoint(): void {
    if (this.#options.client !== undefined || this.#options.endpoint === undefined) return;
    // Without the environment the SDK reads, the split cannot be ruled out, so
    // a direct caller that sets `endpoint` must pass it (the plugin always does).
    if (this.#env === undefined) {
      throw new RangeError(
        'GcsProvider: endpoint needs the runtime environment (the fourth constructor argument) ' +
          'to check STORAGE_EMULATOR_HOST, which the SDK reads itself',
      );
    }
    const emulator = this.#env.STORAGE_EMULATOR_HOST;
    if (emulator !== undefined && emulator !== '') {
      throw new RangeError(
        'GcsProvider: set either endpoint or STORAGE_EMULATOR_HOST, not both: the SDK sends ' +
          'JSON requests to STORAGE_EMULATOR_HOST and uploads to endpoint',
      );
    }
  }

  /**
   * Installs `isHealthy` when the client exposes the optional member; leaves it
   * absent (unknown) otherwise.
   */
  #installProbe(): void {
    const client = this.#client;
    if (client !== null && typeof client.isHealthy === 'function') {
      const probe = client.isHealthy;
      this.isHealthy = (): Promise<boolean> => probe.call(client);
    } else {
      delete this.isHealthy;
    }
  }

  /** Disconnect is a no-op for GCS (connectionless HTTP client). */
  disconnect(): Promise<void> {
    this.#client = null;
    delete this.isHealthy;
    return Promise.resolve();
  }

  /** Reports readiness. */
  isReady(): boolean {
    return this.#client !== null;
  }

  #assertConnected(): void {
    if (this.#client === null) {
      throw new Error('GcsProvider is not connected. Call connect() first.');
    }
  }

  #getFile(path: string): GcsFacadeFile {
    // bucket() returns unknown from the facade; narrow through the promisified facade shape.
    return (this.#client!.bucket() as GcsFacadeBucket).file(path);
  }

  #uploadFile(path: string, operation: string): GcsFacadeFile {
    const bucket = this.#client!.bucket(this.#options.bucket);
    if (!hasMethods(bucket, ['file'])) {
      throw new StorageOperationUnsupportedError('gcs', operation);
    }
    const file = (bucket as GcsFacadeBucket).file(path);
    if (typeof file !== 'object' || file === null) {
      throw new StorageOperationUnsupportedError('gcs', operation);
    }
    return file;
  }

  /**
   * Runs one call under the bound and classifies its rejection. `notFound`
   * names the value a not-found answer stands for; without it, not-found is a
   * failure like any other.
   */
  async #call<T>(
    operation: StorageOperation,
    run: (signal: AbortSignal) => Promise<T>,
    notFound?: { readonly value: T },
  ): Promise<T> {
    this.#assertConnected();
    try {
      return await runBounded(this.#deadline, 'gcs', operation, run);
    } catch (error) {
      if (notFound !== undefined && isGcsNotFound(error)) return notFound.value;
      if (operation === 'get') throw toGcsReadError(error, operation);
      throw toStorageError(error, 'gcs', operation, this.#options.client === undefined);
    }
  }

  /**
   * Stores an object in GCS, recording any content type and user metadata on
   * the object itself so a signed URL serves it under the right type.
   *
   * @param path - Object key
   * @param data - Object bytes
   * @param options - Object attributes to record with the bytes
   */
  put(path: string, data: Uint8Array, options?: PutObjectOptions): Promise<void> {
    // Checked here too: the provider is exported and can be used directly.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) return Promise.reject(refusal);
    // A Promise-typed method rejects rather than throws synchronously, so a
    // caller using `.catch()` reaches the refusal (the key refusal above does
    // the same).
    try {
      assertStorableContentType(options?.contentType);
      assertStorableMetadata(options?.metadata);
    } catch (error) {
      return Promise.reject(error);
    }

    // `save(data, opts, cb)` is the SDK's three-argument overload; the bag is
    // always passed (empty when the caller supplied nothing) so this package
    // has ONE call shape rather than two that can drift.
    //
    // The nesting is NOT redundant, and reading the shipped types rather than
    // the field name is what showed it: `SaveOptions.metadata` is typed
    // `ConfigMetadata` — the GCS object RESOURCE, whose own `metadata` sub-key
    // holds user key/value pairs. Passing the custom map at the top level would
    // overwrite the resource instead of setting custom metadata on it.
    // `contentType` is different: it is a first-class member of
    // `CreateWriteStreamOptions`, so it stays where the SDK declares it.
    const saveOptions: Record<string, unknown> = {
      ...(options?.contentType === undefined ? {} : { contentType: options.contentType }),
      ...(options?.metadata === undefined ? {} : { metadata: { metadata: options.metadata } }),
      // An authenticated custom endpoint uploads in one multipart request: the
      // SDK's resumable path (`File#startResumableUpload_`) never passes
      // `useAuthWithCustomEndpoint`, so it drops the credential for a host
      // outside Google's domain (measured on 7.22.0). The object is already in
      // memory, so one request costs nothing.
      ...(this.#options.endpoint !== undefined && this.#options.endpointAuth !== false
        ? { resumable: false }
        : {}),
    };
    return this.#call(
      'put',
      (signal) =>
        new Promise<void>((resolve, reject) => {
          this.#getFile(path).save(
            data,
            saveOptions,
            (err: Error | null) => {
              if (err) reject(err);
              else resolve();
            },
            signal,
          );
        }),
    );
  }

  /**
   * Retrieves an object from GCS; `null` when absent.
   *
   * @param path - Object key
   * @returns The object bytes, or `null`
   */
  get(path: string): Promise<Uint8Array | null> {
    // Checked here too: the provider is exported and can be used directly.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) return Promise.reject(refusal);

    return this.#call<Uint8Array | null>(
      'get',
      async (signal) => {
        const { body } = await this.#getFile(path).download(signal);
        // The facade body is normally a Uint8Array, but a Buffer-like ArrayLike
        // is converted defensively.
        return body instanceof Uint8Array ? body : new Uint8Array(body);
      },
      { value: null },
    );
  }

  /**
   * Deletes an object from GCS: `false` when GCS answers not-found; an outage
   * or a refused credential rejects.
   *
   * @param path - Object key
   * @returns `true` if deleted
   */
  delete(path: string): Promise<boolean> {
    // Checked here too: the provider is exported and can be used directly.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) return Promise.reject(refusal);

    return this.#call(
      'delete',
      async () => {
        await this.#getFile(path).delete();
        return true;
      },
      { value: false },
    );
  }

  /**
   * Reports whether an object exists in GCS: `false` only when GCS answers
   * not-found; an outage or a refused credential rejects.
   *
   * @param path - Object key
   * @returns `true` if present
   */
  exists(path: string): Promise<boolean> {
    // Checked here too: the provider is exported and can be used directly.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) return Promise.reject(refusal);

    return this.#call(
      'exists',
      async () => {
        await this.#getFile(path).getMetadata();
        return true;
      },
      { value: false },
    );
  }

  /**
   * Creates a signed GET URL for a GCS object. A `downloadName` rides as
   * `responseDisposition`, so the signed URL itself makes the browser save
   * the object under that name.
   *
   * @param path - Object key
   * @param options - Expiry in seconds, and the download name when any
   * @returns The signed URL
   * @throws {Error} (as a rejection) When the provider has no clock — construct
   *   it with `now`, or register it through `StoragePlugin`
   * @throws {RangeError} (as a rejection) When `expiresIn` is not a whole number of at least 1
   */
  async getSignedUrl(
    path: string,
    options: { expiresIn: number; downloadName?: string },
  ): Promise<string> {
    // Checked here too: the provider is exported and can be used directly.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) throw refusal;
    if (options.downloadName !== undefined) assertDownloadName(options.downloadName);
    const expiresIn = readSignedExpiry(options);

    if (this.#client === null) {
      throw new Error('GcsProvider is not connected. Call connect() first.');
    }
    const now = this.#now;
    if (now === undefined) {
      throw new Error(
        'GcsProvider.getSignedUrl needs a clock: pass now to the constructor, or register ' +
          'the provider through StoragePlugin',
      );
    }
    // The SDK reads a numeric `expires` as epoch MILLISECONDS.
    const expires = signedExpiryDate(now(), expiresIn).getTime();
    return await this.#call('getSignedUrl', async () => {
      const [url] = await this.#getFile(path).getSignedUrl({
        action: 'read',
        expires,
        ...(options.downloadName === undefined
          ? {}
          : { responseDisposition: contentDispositionHeader(options.downloadName) }),
      });
      return url;
    });
  }

  /**
   * Native stream download.
   *
   * A real SDK read stream is async-iterable: the provider waits for its first
   * chunk (or its end, or its error) under the bound before answering, so a
   * not-found answer is `null` and a refused credential or an outage rejects,
   * instead of a response that has already begun. The stream it returns pulls
   * the rest on demand and destroys the source when cancelled. A value that is
   * only an event emitter (an injected client) is drained eagerly as before; a
   * value that is neither is refused by name, as a rejection.
   *
   * @param path - Object key
   * @returns A `ReadableStream`, `null` if absent, or a rejection
   */
  // eslint-disable-next-line require-await -- the not-connected refusal and the shape refusal must REJECT, not throw synchronously
  async getStream(path: string): Promise<ReadableStream<Uint8Array> | null> {
    // Checked here too: the provider is exported and can be used directly.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) throw refusal;
    return this.#readStream(path, 'getStream');
  }

  /**
   * Opens a read stream for `operation` and hands it back in the same
   * bounded, pull-driven shape {@linkcode getStream} has always used.
   * A `404` from opening it stands for a missing object (`null`); for
   * `getRange`, a `416` from opening it is the shared range error.
   *
   * @param path - Object key
   * @param operation - The call being served (`getStream` or `getRange`)
   * @param options - The byte range, for `getRange` only
   * @returns A `ReadableStream`, or `null` when absent
   */
  // eslint-disable-next-line require-await -- the not-connected refusal and the shape refusal must REJECT, not throw synchronously
  async #readStream(
    path: string,
    operation: 'getStream' | 'getRange',
    options?: CreateReadStreamOptions,
  ): Promise<ReadableStream<Uint8Array> | null> {
    this.#assertConnected();
    let file: GcsFacadeFile;
    try {
      file = this.#getFile(path);
    } catch (error) {
      if (isGcsNotFound(error)) return null;
      throw toStorageError(error, 'gcs', operation);
    }
    if (typeof file.createReadStream !== 'function') {
      throw new StorageOperationUnsupportedError('gcs', operation);
    }
    let readable: unknown;
    try {
      readable = file.createReadStream(options);
    } catch (error) {
      if (isGcsNotFound(error)) return null;
      if (operation === 'getRange' && answeredStatus(error) === 416) {
        throw rangeNotSatisfiableError();
      }
      throw toStorageError(error, 'gcs', operation);
    }
    // Shape-checked, never cast: `IGcsClient.bucket()` returns `unknown`, so an
    // injected client's stream is guaranteed nothing by the type system.
    if (looksLikeAsyncIterable(readable)) {
      return this.#peekedStream(readable, operation);
    }
    if (looksLikeEventStream(readable)) {
      return createEagerEventStream(readable);
    }
    throw new Error(
      `GcsProvider: createReadStream() for '${path}' returned a value that is neither ` +
        `async-iterable nor an event emitter, so it cannot be streamed. A real GCS read ` +
        `stream is a node Readable; an injected client must return one, or a value that ` +
        `emits 'data', 'end' and 'error'.`,
    );
  }

  /**
   * Reports an object's details, or `null` when absent. An injected client
   * without a `getMetadata` member is refused before any call.
   *
   * @param path - Object key
   * @returns The object's details, or `null`
   * @since 0.15.0
   */
  async stat(path: string): Promise<StorageObjectDetails | null> {
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) throw refusal;
    this.#assertConnected();
    const file = this.#getFile(path);
    if (typeof file.getMetadata !== 'function') {
      throw new StorageOperationUnsupportedError('gcs', 'stat');
    }
    return await this.#call(
      'stat',
      async () => {
        const [metadata] = await file.getMetadata();
        return gcsObjectDetails(path, metadata);
      },
      { value: null },
    );
  }

  /**
   * Lists one page of objects in key order. An injected client without a
   * `getFiles` member is refused before any call.
   *
   * @param options - Prefix, page size and the backend's own cursor
   * @returns One page, with the backend's own cursor when more follow
   * @since 0.15.0
   */
  async list(options?: ListObjectsOptions): Promise<ListObjectsResult> {
    assertListPrefix(options?.prefix);
    const limit = resolveListLimit(options?.limit);
    if (
      options?.cursor !== undefined &&
      (typeof options.cursor !== 'string' || options.cursor === '')
    ) {
      throw new InvalidCursorError('storage-plugin: the list cursor is not valid for this query');
    }
    this.#assertConnected();
    const bucket = this.#client!.bucket() as unknown;
    if (!hasMethods(bucket, ['getFiles'])) {
      throw new StorageOperationUnsupportedError('gcs', 'list');
    }
    const validated: ListObjectsOptions = {
      limit,
      ...(options?.prefix === undefined ? {} : { prefix: options.prefix }),
      ...(options?.cursor === undefined ? {} : { cursor: options.cursor }),
    };
    try {
      return await this.#call('list', async () => {
        const [files, nextQuery] = await (bucket as GcsFacadeBucket).getFiles({
          ...(validated.prefix === undefined ? {} : { prefix: validated.prefix }),
          maxResults: limit,
          ...(validated.cursor === undefined ? {} : { pageToken: validated.cursor }),
          autoPaginate: false,
        });
        const objects = files.map((entry) => gcsListEntry(entry));
        const pageToken = nextQuery?.pageToken;
        if (typeof pageToken === 'string' && pageToken !== '') {
          return { objects, cursor: pageToken };
        }
        return { objects };
      });
    } catch (error) {
      // `#call` masks the backend's answer, so a 400 to a call carrying a
      // cursor is read here from the cause: it refuses the cursor, not the
      // query, and the caller gets the 400 cursor error (the service does
      // the same for providers that surface the status).
      if (
        options?.cursor !== undefined &&
        (answeredStatus(error) === 400 ||
          (error instanceof Error && answeredStatus(error.cause) === 400))
      ) {
        throw new InvalidCursorError(
          'storage-plugin: the list cursor is not valid for this query',
          { cause: error },
        );
      }
      throw error;
    }
  }

  /**
   * Streams only the given byte range, or `null` when absent. The server
   * cuts an `end` past the object and answers `416` for a `start` at or
   * past the size; an injected client without a `createReadStream` member
   * is refused before any call.
   *
   * @param path - Object key
   * @param range - Inclusive byte range
   * @returns A stream of the ranged bytes, or `null`
   * @since 0.15.0
   */
  // eslint-disable-next-line require-await -- a refused range must REJECT, not throw synchronously
  async getRange(path: string, range: ByteRange): Promise<ReadableStream<Uint8Array> | null> {
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) throw refusal;
    assertByteRange(range);
    return this.#readStream(path, 'getRange', {
      start: range.start,
      ...(range.end === undefined ? {} : { end: range.end }),
    });
  }

  /**
   * Copies an object, keeping content type and metadata and replacing the
   * target. Copying onto itself checks that the object exists and changes
   * nothing. An injected client
   * without a `copy` member is refused before any call.
   *
   * @param from - Source object key
   * @param to - Target object key
   * @returns `false` when the source is absent
   * @since 0.15.0
   */
  async copy(from: string, to: string): Promise<boolean> {
    const fromRefusal = storageKeyRefusal(from);
    if (fromRefusal !== undefined) throw fromRefusal;
    const toRefusal = storageKeyRefusal(to);
    if (toRefusal !== undefined) throw toRefusal;
    this.#assertConnected();
    const file = this.#getFile(from);
    if (typeof file.copy !== 'function') {
      throw new StorageOperationUnsupportedError('gcs', 'copy');
    }
    if (from === to) return await this.exists(from);
    return await this.#call(
      'copy',
      async () => {
        await file.copy(this.#getFile(to));
        return true;
      },
      { value: false },
    );
  }

  /**
   * Moves an object: copies it, then deletes the source, under one bound.
   * Moving onto itself checks that the object exists and never deletes it. If the delete fails, this
   * rejects and both objects exist: with that error, or with
   * `BackendOutcomeUnknownError` for an outage. An injected client without a
   * `copy` member is refused before any call.
   *
   * @param from - Source object key
   * @param to - Target object key
   * @returns `false` when the source is absent
   * @since 0.15.0
   */
  async move(from: string, to: string): Promise<boolean> {
    const fromRefusal = storageKeyRefusal(from);
    if (fromRefusal !== undefined) throw fromRefusal;
    const toRefusal = storageKeyRefusal(to);
    if (toRefusal !== undefined) throw toRefusal;
    this.#assertConnected();
    const file = this.#getFile(from);
    if (typeof file.copy !== 'function') {
      throw new StorageOperationUnsupportedError('gcs', 'move');
    }
    if (from === to) return await this.exists(from);
    return await this.#call('move', async (signal) => {
      try {
        await file.copy(this.#getFile(to));
      } catch (error) {
        // Only the copy's own not-found stands for a missing source; a
        // delete failure below must reject with its error instead.
        if (isGcsNotFound(error)) return false;
        throw error;
      }
      await removeMovedSource(signal, 'gcs', () => this.#getFile(from).delete());
      return true;
    });
  }

  /** Creates a V4 signed upload URL or policy. @since 0.14.0 */
  async getSignedUploadUrl(path: string, options: SignedUploadUrlOptions): Promise<SignedUpload> {
    const refusal = signedUploadKeyRefusal(path);
    if (refusal !== undefined) throw refusal;
    assertUploadSigningOptions(options);
    if (
      options.maxBytes !== undefined &&
      (!Number.isInteger(options.maxBytes) || options.maxBytes < 1)
    ) {
      throw new RangeError(
        `maxBytes must be a whole number of at least 1; received ${describeValueKind(options.maxBytes)}`,
      );
    }
    this.#assertConnected();
    const now = this.#now;
    if (now === undefined) {
      throw new StorageOperationUnsupportedError('gcs', 'getSignedUploadUrl');
    }
    const file = this.#uploadFile(path, 'getSignedUploadUrl');
    const expires = now() + options.expiresIn * 1000;
    if (options.maxBytes === undefined) {
      if (typeof file.getSignedUrl !== 'function') {
        throw new StorageOperationUnsupportedError('gcs', 'getSignedUploadUrl');
      }
      const [url] = await this.#call('getSignedUrl', () =>
        file.getSignedUrl({
          action: 'write',
          version: 'v4',
          expires,
          ...(options.contentType === undefined ? {} : { contentType: options.contentType }),
        }),
      );
      return {
        url,
        method: 'PUT',
        headers: options.contentType === undefined ? {} : { 'content-type': options.contentType },
      };
    }
    const signPolicy = file.generateSignedPostPolicyV4;
    if (typeof signPolicy !== 'function') {
      throw new StorageOperationUnsupportedError('gcs', 'getSignedUploadUrl maxBytes');
    }
    const [post] = await this.#call('getSignedUrl', () =>
      signPolicy.call(file, {
        expires,
        conditions: [
          ['content-length-range', 0, options.maxBytes],
          ...(options.contentType === undefined
            ? []
            : [['eq', '$Content-Type', options.contentType]]),
        ],
        ...(options.contentType === undefined
          ? {}
          : { fields: { 'Content-Type': options.contentType } }),
      }),
    );
    return { url: post.url, method: 'POST', headers: {}, fields: post.fields };
  }

  /** Uploads a stream through the GCS provider. @since 0.14.0 */
  async putStream(
    path: string,
    body: ReadableStream<Uint8Array>,
    options?: PutObjectOptions,
  ): Promise<void> {
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) throw refusal;
    assertStreamOptions(options);
    assertStorableMetadata(options?.metadata);
    this.#assertConnected();
    const file = this.#uploadFile(path, 'putStream');
    if (typeof file.createWriteStream !== 'function') {
      throw new StorageOperationUnsupportedError('gcs', 'putStream');
    }
    if (
      this.#options.client === undefined &&
      this.#options.endpoint !== undefined &&
      this.#options.endpointAuth !== false
    ) {
      throw new StorageOperationUnsupportedError('gcs', 'putStream authenticated custom endpoint');
    }
    const singleAttempt = this.#options.client === undefined;
    // Aborted when the upload fails: it also cancels the session request.
    const abort = new AbortController();
    let sink: GcsWriteStream;
    try {
      sink = file.createWriteStream(
        {
          resumable: true,
          ...(options?.contentType === undefined ? {} : { contentType: options.contentType }),
          ...(options?.metadata === undefined ? {} : { metadata: { metadata: options.metadata } }),
        },
        abort.signal,
      );
    } catch (error) {
      // Nothing will read the body: release it. Not awaited: an
      // application's cancel hook need not settle.
      void body.cancel(error).catch(() => {});
      throw toStorageError(error, 'gcs', 'put', singleAttempt);
    }
    await writeGcsUpload(body, sink, this.#deadline, singleAttempt, abort);
  }

  /** Waits for the first chunk, then hands back a pull stream over the rest. */
  async #peekedStream(
    readable: AsyncIterable<unknown>,
    operation: 'getStream' | 'getRange',
  ): Promise<ReadableStream<Uint8Array> | null> {
    const deadline = this.#deadline;
    const release = releaseWhenAttached(readable);
    const iterator = readable[Symbol.asyncIterator]();
    // Lets go of a source whose read failed. Never awaited, and never in place
    // of the read's own error, whether `return()` throws or rejects.
    const abandon = (): void => {
      release();
      if (typeof (readable as { destroy?: unknown }).destroy === 'function') return;
      void Promise.resolve()
        .then(() => iterator.return?.())
        .catch(() => {});
    };
    let first: IteratorResult<unknown>;
    try {
      first = await runBounded(deadline, 'gcs', operation, () => iterator.next());
    } catch (error) {
      abandon();
      if (isGcsNotFound(error)) return null;
      if (operation === 'getRange' && answeredStatus(error) === 416) {
        throw rangeNotSatisfiableError();
      }
      throw toGcsReadError(error, operation);
    }
    const source: UnderlyingDefaultSource<Uint8Array> = {
      start(controller): void {
        if (first.done === true) controller.close();
        else controller.enqueue(toBytes(first.value));
      },
      async pull(controller): Promise<void> {
        try {
          // The SDK reports nothing when a body with a `Content-Length` is cut
          // short, so each wait for a chunk is bounded. The time the consumer
          // takes between reads is not part of any wait.
          const next = await runBounded(deadline, 'gcs', operation, () => iterator.next());
          if (next.done === true) controller.close();
          else controller.enqueue(toBytes(next.value));
        } catch (error) {
          abandon();
          controller.error(
            operation === 'getRange' && answeredStatus(error) === 416
              ? rangeNotSatisfiableError()
              : toGcsReadError(error, operation),
          );
        }
      },
      async cancel(): Promise<void> {
        release();
        // Waits for the source, as the kernel's cancel contract asks. The SDK
        // stream's destroy ends a pending read, so `return()` settles; a
        // source whose `return()` queues behind a pending read (an async
        // generator, or a stream with no `destroy()`) holds this cancel until
        // that read settles, as `createReadStream()` documents.
        await iterator.return?.();
      },
    };
    // No read ahead: a chunk is asked for, and its bound starts, only when the
    // consumer reads.
    return new ReadableStream<Uint8Array>(source, { highWaterMark: 0 });
  }
}

/** Reads a GCS size field (`size` is a string on the wire, a number in fakes). */
function gcsSize(value: unknown): number {
  const size = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : 0;
  return Number.isFinite(size) && size >= 0 ? size : 0;
}

/** Reads a GCS `updated` field as a `Date`, or `undefined` when it is not a date. */
function gcsUpdated(value: unknown): Date | undefined {
  if (typeof value !== 'string') return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Lower-cases the names of a GCS `metadata` map, keeping string values only. */
function gcsMetadata(value: unknown): Readonly<Record<string, string>> {
  if (typeof value !== 'object' || value === null) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
      .map(([name, entryValue]) => [name.toLowerCase(), entryValue]),
  );
}

/**
 * Maps a `getMetadata()` answer to the shared details shape: `size` is a
 * string on the wire, `updated` is an ISO string, and metadata names are
 * lower-cased.
 *
 * @param path - Object key
 * @param metadata - The `getMetadata()` resource
 * @returns The object's details
 */
function gcsObjectDetails(path: string, metadata: Record<string, unknown>): StorageObjectDetails {
  const lastModified = gcsUpdated(metadata['updated']);
  return {
    key: path,
    size: gcsSize(metadata['size']),
    ...(lastModified === undefined ? {} : { lastModified }),
    ...(typeof metadata['contentType'] === 'string'
      ? { contentType: metadata['contentType'] }
      : {}),
    metadata: gcsMetadata(metadata['metadata']),
  };
}

/**
 * Maps one `getFiles` entry to a summary: the key is the entry's `name`,
 * and size and time come from its resource `metadata`.
 *
 * @param entry - One listed object
 * @returns Its summary
 */
function gcsListEntry(entry: GcsListedFile): ListObjectsResult['objects'][number] {
  const metadata = entry.metadata;
  const lastModified = metadata === undefined ? undefined : gcsUpdated(metadata['updated']);
  return {
    key: entry.name,
    size: metadata === undefined ? 0 : gcsSize(metadata['size']),
    ...(lastModified === undefined ? {} : { lastModified }),
  };
}

/**
 * Makes one SDK file's resumable-session request abortable. The SDK sends
 * that request with no signal and no timeout, and `destroy()` on the upload
 * stream does not end it. Each upload builds its own `File`, and the SDK
 * spreads the file's request interceptors into the session request's gaxios
 * options (`customRequestOptions`), so a `signal` added here reaches that
 * request alone: each data request sets its own signal over it.
 *
 * @param file - The SDK file handle this upload writes through
 * @param signal - Aborted when the upload fails
 */
export function sessionRequestSignal(file: unknown, signal: AbortSignal): void {
  const interceptors = (file as { interceptors?: unknown }).interceptors;
  if (!Array.isArray(interceptors)) return;
  interceptors.push({
    request: (requestOptions: Record<string, unknown>) => ({ ...requestOptions, signal }),
  });
}

/** How much later than the provider's bound a read request ends on its own. */
const READ_REQUEST_GRACE_MS = 1000;

/**
 * Ends an unanswered download request a little after the provider's bound. A
 * read stream given up before its answer cannot be destroyed yet
 * ({@linkcode releaseWhenAttached}), and the SDK would otherwise hold the
 * request for its own 60 seconds. Like {@linkcode sessionRequestSignal}, it goes
 * through the interceptors of a `File` built for this one call. The SDK's timer
 * covers the wait for the answer only, so a slow body is not cut.
 *
 * @param file - The SDK file handle this download reads through
 * @param deadline - The provider's bound
 */
function readRequestTimeout(file: unknown, deadline: StorageDeadline): void {
  const interceptors = (file as { interceptors?: unknown }).interceptors;
  if (deadline.timeoutMs === 0 || !Array.isArray(interceptors)) return;
  const timeout = Math.min(deadline.timeoutMs + READ_REQUEST_GRACE_MS, MAX_TIMER_MS);
  interceptors.push({
    request: (requestOptions: Record<string, unknown>) => ({ ...requestOptions, timeout }),
  });
}

/** The largest delay a timer accepts. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Builds the function that gives up a download stream.
 *
 * The SDK hands back a duplex stream and pipes the answer into it when the
 * answer arrives. Destroying it earlier makes that pipe throw
 * `ERR_STREAM_UNABLE_TO_PIPE` where nothing can catch it, which ends the
 * process. So a duplex nothing has reached yet is only marked: it is destroyed
 * at its `pipe` event, and an error until then is swallowed. Any other source
 * is destroyed at once.
 *
 * @param source - The stream the client returned, before its first read
 * @returns Gives the stream up; calls after the first do nothing
 */
function releaseWhenAttached(source: unknown): () => void {
  let released = false;
  const stream = source as {
    write?: unknown;
    once?: (event: string, listener: () => void) => unknown;
    on?: (event: string, listener: () => void) => unknown;
    readableDidRead?: unknown;
    readableLength?: unknown;
  };
  let attached = typeof stream.write !== 'function' || typeof stream.once !== 'function';
  if (!attached) {
    stream.once?.('pipe', () => {
      attached = true;
      if (released) destroySource(source);
    });
  }
  return () => {
    if (released) return;
    released = true;
    if (attached || stream.readableDidRead === true || Number(stream.readableLength) > 0) {
      destroySource(source);
      return;
    }
    stream.on?.('error', () => {});
  };
}

/**
 * Classifies a failed download. A chunked body cut short ends the SDK's stream
 * with `ERR_STREAM_PREMATURE_CLOSE`, which is a lost connection here and is not
 * in the shared fault table, because elsewhere it can also mean the reader left.
 *
 * @param error - The rejection
 * @param operation - The call that failed
 * @returns The error to throw
 */
function toGcsReadError(error: unknown, operation: 'get' | 'getStream' | 'getRange'): Error {
  if ((error as { code?: unknown } | null | undefined)?.code === 'ERR_STREAM_PREMATURE_CLOSE') {
    return new BackendUnavailableError(`storage-plugin (gcs): ${operation}`, { cause: error });
  }
  return toStorageError(error, 'gcs', operation);
}

/** Converts a stream chunk to bytes (a node `Buffer` already is one). */
function toBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk);
  return new Uint8Array(chunk as ArrayLike<number>);
}

/**
 * Adapts the SDK writable with one write in flight and a finish/error race.
 * A producer failure is rethrown unchanged; a backend failure is classified.
 */
async function writeGcsUpload(
  body: ReadableStream<Uint8Array>,
  sink: GcsWriteStream,
  deadline: StorageDeadline,
  singleAttempt: boolean,
  abort: AbortController,
): Promise<void> {
  // No progress for the bound, neither a chunk read nor bytes accepted or
  // sent by the SDK, destroys the stream: a stalled backend never ends it.
  const watchdog = createUploadWatchdog(deadline, 'gcs');
  const source = idleUploadBody(body, deadline, 'gcs', watchdog);
  const failure = Promise.withResolvers<never>();
  const fail = (error: unknown): void => {
    failure.reject(error);
    abort.abort(error);
  };
  const progress = (): void => watchdog.progress();
  sink.on('error', fail);
  sink.on('progress', progress);
  try {
    await Promise.race([
      failure.promise,
      watchdog.expired,
      source.stream.pipeTo(
        new WritableStream<Uint8Array>({
          write: (chunk) =>
            new Promise<void>((resolve, reject) => {
              sink.write(chunk, (error) => {
                if (error) return reject(error);
                progress();
                resolve();
              });
            }),
          close: () =>
            new Promise<void>((resolve, reject) => {
              sink.end((error?: Error) => (error ? reject(error) : resolve()));
            }),
        }),
        { signal: abort.signal },
      ),
    ]);
  } catch (error) {
    abort.abort(error);
    source.stop(error);
    sink.destroy();
    throw uploadFailure(error, source, 'gcs', singleAttempt);
  } finally {
    watchdog.stop();
    source.stop();
    sink.removeListener('error', fail);
    sink.removeListener('progress', progress);
  }
}

/** Destroys a node stream when it exposes `destroy`; a no-op otherwise. */
function destroySource(source: unknown): void {
  const destroy = (source as { destroy?: unknown }).destroy;
  if (typeof destroy !== 'function') return;
  try {
    (destroy as () => void).call(source);
  } catch {
    // A source whose teardown throws must not replace the error (or the
    // absence) the read itself reported.
  }
}

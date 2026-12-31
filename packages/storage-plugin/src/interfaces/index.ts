/**
 * Internal types and structural facades for the StoragePlugin.
 *
 * The `StorageProvider` port is the internal adapter interface — NOT exported
 * from `src/index.ts`.
 *
 * The exported client types are NOT uniform, and the difference is worth
 * knowing before injecting one: `IGcsClient` and `IAzureBlobClient` mirror
 * their SDKs, so a real `@google-cloud/storage` `Storage` or
 * `@azure/storage-blob` client fits structurally. {@linkcode IS3Backend} does
 * not — it is this package's own backend surface, so supplying it means
 * implementing the backend rather than handing over an SDK client (X8-10).
 *
 * @module
 */

import type {
  ByteRange,
  ListObjectsOptions,
  ListObjectsResult,
  PutObjectOptions,
  SignedUpload,
  SignedUploadUrlOptions,
  StorageObjectDetails,
} from '@setu-ts/common';

// ── Provider type discriminant ────────────────────────────────────────────

/** Supported storage back-ends. */
export type StorageProviderType = 'memory' | 'local' | 's3' | 'gcs' | 'azure' | 'b2';

// ── Plugin / provider options ─────────────────────────────────────────────

/**
 * Top-level options passed to {@linkcode StoragePlugin}: a union discriminated
 * on `provider`, so each backend's `options` are checked against that backend's
 * own shape.
 *
 * The memory arm keeps `provider` OPTIONAL, so an omitted provider still means
 * `'memory'` and `StoragePlugin()` is unchanged.
 *
 * Before this was discriminated, one unknown key made the compiler report EVERY
 * property of the literal as `not assignable to type 'never'` and never named
 * the offending one — the union's first member was `Record<string, never>`,
 * which accepts any object shape while requiring every property to be `never`,
 * so a literal matching no other member bound to it. Discriminating also makes
 * a missing `bucket` or `containerName` a compile error under the arm that
 * requires it, rather than something only the running backend notices.
 *
 * @since 0.1.0
 */
export type StoragePluginOptions =
  | MemoryStorageOptions
  | LocalStorageOptions
  | S3StorageOptions
  | GcsStorageOptions
  | AzureStorageOptions;

/**
 * The default arm: in-memory storage, which takes no configuration.
 *
 * It deliberately declares NO `options` member. The previous
 * `MemoryProviderOptions = Record<string, never>` is what produced X8-11's
 * symptom, and discriminating the outer union alone did NOT remove it —
 * measured: with that member present, one unknown key inside an `'s3'` literal
 * still reported `bucket` and `region` as `not assignable to type 'never'`,
 * because the compiler keeps every arm's `options` type as a candidate for the
 * nested literal once the direct match fails. Without it there is exactly one
 * error, and it names the offending key.
 */
export interface MemoryStorageOptions {
  /** Selects the memory backend. Optional — an omitted provider means memory. */
  readonly provider?: 'memory';
  /** Opt-in storage operation observations; see {@linkcode StorageDiagnosticsOptions}. */
  readonly diagnostics?: StorageDiagnosticsOptions;
}

/** The local-filesystem arm. */
export interface LocalStorageOptions {
  /** Selects the local-filesystem backend. */
  readonly provider: 'local';
  /** Root directory configuration. */
  readonly options?: LocalStorageProviderOptions;
  /** Opt-in storage operation observations; see {@linkcode StorageDiagnosticsOptions}. */
  readonly diagnostics?: StorageDiagnosticsOptions;
}

/**
 * The S3 arm, shared by `'s3'` and the `'b2'` (Backblaze) preset, which reaches
 * the same provider over B2's S3-compatible endpoint.
 */
export interface S3StorageOptions {
  /** Selects the S3 backend, or the Backblaze B2 preset over it. */
  readonly provider: 's3' | 'b2';
  /** Bucket and credentials; `bucket` is required. */
  readonly options: S3ProviderOptions;
  /** Opt-in storage operation observations; see {@linkcode StorageDiagnosticsOptions}. */
  readonly diagnostics?: StorageDiagnosticsOptions;
}

/** The Google Cloud Storage arm. */
export interface GcsStorageOptions {
  /** Selects the GCS backend. */
  readonly provider: 'gcs';
  /** Bucket and project; `bucket` is required. */
  readonly options: GcsProviderOptions;
  /** Opt-in storage operation observations; see {@linkcode StorageDiagnosticsOptions}. */
  readonly diagnostics?: StorageDiagnosticsOptions;
}

/** The Azure Blob Storage arm. */
export interface AzureStorageOptions {
  /** Selects the Azure Blob backend. */
  readonly provider: 'azure';
  /** Container and credentials; `containerName` is required. */
  readonly options: AzureBlobProviderOptions;
  /** Opt-in storage operation observations; see {@linkcode StorageDiagnosticsOptions}. */
  readonly diagnostics?: StorageDiagnosticsOptions;
}

/**
 * The opt-in storage-observation policy (M98m).
 *
 * Only settlements through THIS plugin instance's own `StorageService` are
 * counted, per fixed operation, under the one approved alias. Paths, bytes,
 * metadata, content types, signed URLs, credentials and errors are never
 * captured, and no per-object label exists. "Safe" is a SHAPE, not secret
 * detection: the alias is a string of `1`–`64` UTF-8 bytes containing no
 * control character, and approving it IS authorizing its disclosure — never
 * derive it from a path.
 *
 * @since 0.8.0
 */
export interface StorageDiagnosticsOptions {
  /**
   * The explicit opt-in, deliberately the LITERAL `true`: `enabled: false`
   * (or any other value) is refused; omit `diagnostics` instead.
   */
  readonly enabled: true;
  /**
   * The display alias for this storage instance; unique across storage
   * diagnostics sources.
   */
  readonly alias: string;
}

/**
 * Union of per-provider option shapes.
 *
 * Retained as a named type because it is the parameter type of the internal
 * provider factory and appears in the package's documented surface; the arm a
 * configuration takes is selected by {@linkcode StoragePluginOptions}, never by
 * matching against this union.
 *
 * @since 0.1.0
 */
export type StorageProviderOptions =
  LocalStorageProviderOptions | S3ProviderOptions | GcsProviderOptions | AzureBlobProviderOptions;

/** Options for {@linkcode LocalStorageProvider}. */
export interface LocalStorageProviderOptions {
  /** Root directory for stored objects. */
  rootDir?: string;
}

/** Options for {@linkcode S3Provider} (and `'b2'` preset). */
export interface S3ProviderOptions {
  /** AWS region. */
  region?: string | undefined;
  /** Bucket name. */
  bucket: string;
  /** AWS access key ID. */
  accessKeyId?: string | undefined;
  /** AWS secret access key. */
  secretAccessKey?: string | undefined;
  /**
   * Custom S3-compatible endpoint (R2, MinIO, B2). For `'b2'`, `region`,
   * `endpoint` or an injected `client` is required.
   */
  endpoint?: string | undefined;
  /**
   * Bound on each backend call, in milliseconds, including the SDK's own
   * retries: a read that does not settle in time rejects with
   * `BackendUnavailableError` (`503`), a write with `BackendOutcomeUnknownError`
   * (`504`). `0` disables the bound; anything outside `0`–`2147483647` throws
   * `RangeError` at construction. For `putStream`, it is a no-progress
   * bound, not a bound on the whole call: it restarts on each chunk read
   * from the producer and each part the SDK finishes sending. Node reports
   * no progress within a part, so with four 5 MiB parts in flight while the
   * producer waits on backpressure the bound must cover sending about
   * 20 MiB. A demanded chunk the producer holds for the bound fails as a
   * source stall (`408`), not a backend fault. An injected backend's
   * `putStream` is bounded from its last read of the body. For `getStream`,
   * it bounds each wait for the next chunk; the time the consumer takes
   * between reads does not count. An injected S3 backend bounds its own streams.
   *
   * @default 30000
   * @since 0.14.0
   */
  requestTimeoutMs?: number | undefined;
  /**
   * An implementation of the S3 backend, bypassing the lazy SDK import.
   *
   * This is NOT a place to put an `@aws-sdk/client-s3` `S3Client`; see
   * {@linkcode IS3Backend}. Injecting a real SDK client is refused at
   * `connect()` with the methods it lacks.
   */
  client?: IS3Backend | undefined;
}

/** Options for {@linkcode GcsProvider}. */
export interface GcsProviderOptions {
  /** GCP project ID. */
  projectId?: string | undefined;
  /** Bucket name. */
  bucket: string;
  /**
   * API endpoint, such as a private endpoint or an emulator
   * (`http://127.0.0.1:4443`), passed to the SDK as `apiEndpoint`.
   * Refused with `RangeError` while `STORAGE_EMULATOR_HOST` is set: the SDK
   * sends JSON requests to the variable and uploads here. An injected `client`
   * is not checked. Set `endpointAuth: false` with an emulator.
   *
   * @since 0.14.0
   */
  endpoint?: string | undefined;
  /**
   * Whether credentials are sent to a custom `endpoint` (the SDK sends none
   * unless told to). Set `false` only for an emulator that checks none.
   *
   * @default true
   * @since 0.14.0
   */
  endpointAuth?: boolean | undefined;
  /**
   * Bound on each backend call, in milliseconds: a read that does not settle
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
  /** Injected structural client (bypasses lazy import). */
  client?: IGcsClient | undefined;
}

/** Options for {@linkcode AzureBlobProvider}. */
export interface AzureBlobProviderOptions {
  /** Azure connection string (alternative to accountName + accountKey). */
  connectionString?: string | undefined;
  /** Azure storage account name. */
  accountName?: string | undefined;
  /** Azure storage account key (required for SAS signing). */
  accountKey?: string | undefined;
  /**
   * Blob service URL for the `accountName` + `accountKey` form (a sovereign
   * cloud, a private endpoint, Azurite).
   *
   * @default `https://<accountName>.blob.core.windows.net`
   * @since 0.14.0
   */
  endpoint?: string | undefined;
  /**
   * Bound on each backend call, in milliseconds: a read that does not settle
   * in time rejects with `BackendUnavailableError` (`503`), a write with
   * `BackendOutcomeUnknownError` (`504`). `0` disables the bound; anything
   * outside `0`–`2147483647` throws `RangeError` at construction. For
   * `getStream`, it bounds each wait for the next chunk; the time the
   * consumer takes between reads does not count.
   *
   * @default 30000
   * @since 0.14.0
   */
  requestTimeoutMs?: number | undefined;
  /** Container name. */
  containerName: string;
  /**
   * Injected client — an SDK `BlobServiceClient` works as is (bypasses lazy
   * import).
   */
  client?: IAzureBlobClient | undefined;
}

// ── Structural client facades (exported for injection) ────────────────────

/**
 * The S3 BACKEND surface this package drives — not an `@aws-sdk/client-s3`
 * client.
 *
 * Renamed from `IAwsS3Client` because that name, and the docs around it,
 * promised something it never was: the real SDK's surface is
 * `send(command)`, so injecting an actual `S3Client` was rejected with
 * `Injected S3 client is missing required methods` (X8-10). What this declares
 * is the shape {@linkcode adaptAwsS3Module} PRODUCES from the SDK, so an
 * application supplying it is implementing the backend, not swapping in a
 * pre-configured client.
 *
 * That makes it useful for a test double or a wholly different backend, and
 * NOT a way to configure the underlying SDK client — there is no path today for
 * a custom retry policy, timeout or proxy agent.
 *
 * @since 0.1.0
 */
export interface IS3Backend {
  /** `signal` aborts the write when the provider's bound expires (since 0.14.0). */
  put(
    path: string,
    data: Uint8Array,
    options?: PutObjectOptions,
    signal?: AbortSignal,
  ): Promise<void>;
  /** `signal` (since 0.14.0) aborts the read when the provider's bound expires. */
  get(path: string, signal?: AbortSignal): Promise<Uint8Array | null>;
  /** `signal` aborts the delete when the provider's bound expires (since 0.14.0). */
  delete(path: string, signal?: AbortSignal): Promise<boolean>;
  /** `signal` aborts the presence check when the provider's bound expires (since 0.14.0). */
  head(path: string, signal?: AbortSignal): Promise<boolean>;
  /**
   * `downloadName` (since 0.15.0) is the name a browser saves the object
   * under; an own backend must honour it or reject rather than sign a URL
   * that ignores it.
   */
  getSignedUrl(path: string, expiresIn: number, downloadName?: string): Promise<string>;
  /** `signal` (since 0.14.0) aborts obtaining the stream when the bound expires. */
  getStream(path: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array> | null>;
  /**
   * Reports an object's details, or `null` when absent; metadata names in
   * lower case. `signal` (since 0.15.0) aborts the call when the bound
   * expires.
   */
  stat?(path: string, signal?: AbortSignal): Promise<StorageObjectDetails | null>;
  /**
   * Lists one page in key order. `signal` (since 0.15.0) aborts the call
   * when the bound expires.
   */
  list?(options?: ListObjectsOptions, signal?: AbortSignal): Promise<ListObjectsResult>;
  /**
   * Streams the given byte range, or `null` when absent. `signal` (since
   * 0.15.0) aborts obtaining the stream when the bound expires.
   */
  getRange?(
    path: string,
    range: ByteRange,
    signal?: AbortSignal,
  ): Promise<ReadableStream<Uint8Array> | null>;
  /**
   * Copies an object, keeping content type and metadata and replacing the
   * target; `false` when the source is absent. Copying onto itself returns
   * whether the object exists and changes nothing. `signal` (since 0.15.0)
   * aborts the call when the bound expires.
   */
  copy?(from: string, to: string, signal?: AbortSignal): Promise<boolean>;
  /** Signs an upload and enforces the requested options. @since 0.14.0 */
  getSignedUploadUrl?(path: string, options: SignedUploadUrlOptions): Promise<SignedUpload>;
  /** Uploads the body incrementally and cleans up on stream failure. @since 0.14.0 */
  putStream?(
    path: string,
    body: ReadableStream<Uint8Array>,
    options?: PutObjectOptions,
  ): Promise<void>;
}

/**
 * Minimal GCS client shape for structural injection.
 *
 * @since 0.1.0
 */
export interface IGcsClient {
  bucket(_name?: string): unknown;
  /**
   * M70c: resolves when the bucket is reachable — the real adapter calls
   * `bucket.exists()`. Optional so a minimal injected fake still type-checks.
   *
   * @since 0.1.0
   */
  isHealthy?(): Promise<boolean>;
}

/**
 * Minimal Azure Blob client shape for structural injection.
 *
 * @since 0.1.0
 */
export interface IAzureBlobClient {
  getContainerClient(_name: string): unknown;
  /**
   * Creates a SAS-signed URL. Optional: without it the provider signs through
   * the block blob client's `generateSasUrl`, which an SDK client has.
   */
  getSignedUrl?(_path: string, _expiresIn: number): Promise<string>;
  /**
   * M70c: resolves when the container is reachable — the real adapter calls the
   * container client's `exists()`. Optional so a minimal injected fake still
   * type-checks.
   *
   * @since 0.1.0
   */
  isHealthy?(): Promise<boolean>;
}

// ── Uploaded file shape ───────────────────────────────────────────────────

/**
 * A single parsed file from a multipart upload.
 *
 * @since 0.1.0
 */
export interface UploadedFile {
  /** The form field name the file was uploaded under (Content-Disposition `name="…"`). */
  readonly name: string;
  /**
   * The client-provided original file name (Content-Disposition `filename="…"`,
   * with a `"` the browser sent as `%22` put back). An EMPTY name is not an
   * upload: a browser sends `filename=""` for a file field left empty, and
   * the middleware leaves that part out whatever bytes travelled with it, so
   * no stored upload carries one. `filename` and `mimeType` are what the
   * client sent and are never checked — treat both as untrusted input.
   */
  readonly filename: string;
  /** File bytes. */
  readonly data: Uint8Array;
  /** The MIME type the client reported. Never checked; see {@linkcode filename}. */
  readonly mimeType: string;
  /** File size in bytes. */
  readonly size: number;
}

/**
 * Options for the upload middleware factory.
 *
 * @since 0.1.0
 */
export interface UploadMiddlewareOptions {
  /** Form field name to extract (default `'file'`); a non-empty string. */
  fieldname?: string;
  /** Maximum per-file size in bytes (default 10 MB); a whole number of at least 1. */
  maxSize?: number;
  /** Allowed MIME-type allow-list (optional); a disallowed type answers `415`. */
  allowedMimeTypes?: readonly string[];
  /** Maximum number of files (default unlimited); a whole number of at least 1. */
  maxFiles?: number;
  /**
   * Hard ceiling, in bytes, on the request body this middleware will PARSE
   * (default 50 MB). The effective bound is
   * `min(maxSize * 2 + framing allowance, maxBodyBytes)`, so raising `maxSize`
   * raises the bound only up to this ceiling.
   *
   * It bounds the parse THIS middleware triggers and the per-part copies that
   * parse produces — not the initial read. Nothing is read ahead of the first
   * consumer since the body became memoized-lazy in the HTTP adapter (M87),
   * and `RuntimePlugin({ maxBodyBytes })` (M90a) bounds the read itself —
   * that runtime bound covers every framework body reader (`bytes()`,
   * `text()`, `json()`, `formData()`), including a CSRF middleware that parsed
   * the same form before this middleware ran (M94b), which is why this parse
   * is no longer necessarily the request's first. It does not cover
   * `ctx.request.raw.body`, the undisturbed web `Request` stream, which a
   * handler can read without that bound. For a streamed read with a bound use
   * `ctx.request.bodyStream({ maxBytes })`; without `maxBytes` the runtime
   * bound applies.
   *
   * @since 0.3.0
   */
  maxBodyBytes?: number;
}

// ── Internal provider port (NOT exported from barrel) ─────────────────────

/**
 * Internal provider port. NOT exported from `src/index.ts` — the committed
 * public contract is `IStorage`; providers are an internal seam behind
 * {@linkcode StorageService}. `get`/`getStream` return `null` when absent.
 *
 * @since 0.1.0
 */
export interface StorageProvider {
  /** Stable backend name used in capability refusals. @since 0.14.0 */
  readonly providerType?: StorageProviderType;
  /** Establishes any backing connection/client. No-op for stateless providers. */
  connect(): Promise<void>;
  /** Releases any backing connection/client. No-op for stateless providers. */
  disconnect(): Promise<void>;
  /** Reports whether the provider is ready to serve reads. */
  isReady(): boolean;
  /**
   * Stores an object.
   *
   * @param path - Object path/key
   * @param data - Object bytes
   * @param options - Object attributes to record with the bytes. Providers that
   * cannot persist them accept and ignore them; see the README's per-provider
   * table.
   */
  put(path: string, data: Uint8Array, options?: PutObjectOptions): Promise<void>;
  /**
   * Retrieves an object; `null` when absent.
   *
   * @param path - Object path/key
   * @returns The object bytes, or `null`
   */
  get(path: string): Promise<Uint8Array | null>;
  /**
   * Deletes an object.
   *
   * @param path - Object path/key
   * @returns `false` only when the provider knows no object was there; `true`
   *   otherwise (S3/B2 go ahead after any `403` on their `HEAD` check; without
   *   `s3:ListBucket` that `403` comes for a missing key, so `delete()`
   *   resolves `true` there; grant `s3:ListBucket` for exact answers)
   */
  delete(path: string): Promise<boolean>;
  /**
   * Reports whether an object exists.
   *
   * @param path - Object path/key
   * @returns `true` if present
   */
  exists(path: string): Promise<boolean>;
  /**
   * Creates a time-limited URL granting direct access to an object.
   *
   * @param path - Object path/key
   * @param options - URL validity
   * @returns The signed URL
   */
  getSignedUrl(
    path: string,
    options: { expiresIn: number; downloadName?: string },
  ): Promise<string>;
  /**
   * Omit this member for the service's buffered fallback over {@linkcode get}.
   * An implemented member returns `null` only for a missing object;
   * `StorageService.getStream` then throws `StorageObjectNotFoundError`
   * without falling back to `get`.
   *
   * @param path - Object path/key
   * @returns A `ReadableStream` of object bytes, or `null`
   */
  getStream?(path: string): Promise<ReadableStream<Uint8Array> | null>;
  /** Creates a direct-to-provider signed upload. @since 0.14.0 */
  getSignedUploadUrl?(path: string, options: SignedUploadUrlOptions): Promise<SignedUpload>;
  /** Stores an object from a body stream. @since 0.14.0 */
  putStream?(
    path: string,
    body: ReadableStream<Uint8Array>,
    options?: PutObjectOptions,
  ): Promise<void>;
  /**
   * Reports an object's details, or `null` when absent. Metadata names
   * are in lower case; `metadata` is `{}` when the object has none.
   *
   * @param path - Object path/key
   * @returns The object's details, or `null`
   * @since 0.15.0
   */
  stat?(path: string): Promise<StorageObjectDetails | null>;
  /**
   * Lists one page of objects in UTF-8 byte order of key. The `cursor`
   * in both directions is the provider's own opaque cursor; `StorageService`
   * wraps it with the asked prefix.
   *
   * @param options - Prefix, page size and the provider's own cursor
   * @returns One page, with the provider's own cursor when more follow
   * @since 0.15.0
   */
  list?(options?: ListObjectsOptions): Promise<ListObjectsResult>;
  /**
   * Streams the given byte range, or `null` when absent. A `start` at
   * or past the object's size rejects with a `416`-hinted error.
   *
   * @param path - Object path/key
   * @param range - Inclusive byte range
   * @returns A stream of the ranged bytes, or `null`
   * @since 0.15.0
   */
  getRange?(path: string, range: ByteRange): Promise<ReadableStream<Uint8Array> | null>;
  /**
   * Copies an object, keeping content type and metadata and replacing
   * the target. Returns `false` when the source is absent; copying an
   * object onto itself returns whether it exists and changes nothing.
   *
   * @param from - Source object path/key
   * @param to - Target object path/key
   * @returns `false` when the source is absent
   * @since 0.15.0
   */
  copy?(from: string, to: string): Promise<boolean>;
  /**
   * Moves an object, removing the source. Returns `false` when the
   * source is absent; moving an object onto itself returns whether it
   * exists and never deletes it.
   *
   * @param from - Source object path/key
   * @param to - Target object path/key
   * @returns `false` when the source is absent
   * @since 0.15.0
   */
  move?(from: string, to: string): Promise<boolean>;
  /**
   * M70c: reports whether the provider's backend is reachable right now, for
   * the plugin's health indicator.
   *
   * Optional: a provider with no meaningful liveness check omits it, and the
   * indicator then reports only the lifecycle state (`isReady`). This answers a
   * fact (reachability), not a policy: the indicator owns the `up`/`down`
   * mapping.
   *
   * @returns `true` when the backend is reachable
   * @since 0.1.0
   */
  isHealthy?(): Promise<boolean>;
}

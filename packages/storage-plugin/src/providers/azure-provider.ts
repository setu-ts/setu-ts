/**
 * AzureBlobProvider — Azure Blob Storage via lazy `@azure/storage-blob`.
 *
 * Follows the M25 inject-or-lazy pattern. Key-based auth — single package,
 * no `@azure/identity` needed for core operations.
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
import type { IAzureBlobClient, StorageProvider } from '../interfaces/index.ts';
import { createEagerIterableStream } from './provider-stream.ts';
import {
  httpStatusHintOf,
  InvalidCursorError,
  OptionalDependencyUnavailableError,
  optionChecks,
  storageKeyRefusal,
  StorageOperationUnsupportedError,
} from '@setu-ts/common';
import { signedUploadKeyRefusal } from '../services/storage-key.ts';
import { hasMethods } from './shape.ts';
import type { StorageDeadline, StorageOperation } from './fault.ts';
import {
  answeredBelow500,
  answeredStatus,
  destroyOnAbort,
  resolveRequestTimeout,
  runBounded,
  removeMovedSource,
  toStorageError,
} from './fault.ts';
import { assertDownloadName, contentDispositionHeader } from '../services/download-name.ts';
import { assertListPrefix, resolveListLimit } from '../services/storage-list.ts';
import { assertByteRange, rangeNotSatisfiableError } from '../services/storage-range.ts';
import {
  assertStorableContentType,
  assertStorableMetadata,
  assertStreamOptions,
  assertUploadSigningOptions,
  readSignedExpiry,
  signedExpiryDate,
} from './upload-options.ts';
import { idleUploadBody, uploadFailure } from './upload-stream.ts';
import type { BlockBlobClient } from '@azure/storage-blob';

const STREAM_BLOCK_BYTES = 4 * 1024 * 1024;

// ── SDK module shapes ─────────────────────────────────────────────────────

/** The service client the SDK builds; only `getContainerClient` is read. */
export interface AzureServiceClient {
  getContainerClient(containerName: string): AzureContainer;
}

/** Shape of the Azure Blob SDK module. */
export interface AzureSdkModule {
  BlobServiceClient: {
    new (url: string, credential?: unknown, options?: AzurePipelineOptions): AzureServiceClient;
    fromConnectionString(
      connectionString: string,
      options?: AzurePipelineOptions,
    ): AzureServiceClient;
  };
  StorageSharedKeyCredential: new (accountName: string, accountKey: string) => unknown;
}

/** The SDK pipeline options the provider sets: one attempt per call. */
export interface AzurePipelineOptions {
  retryOptions: { maxTries: number };
}

/**
 * The SDK retries a refused or reset connection and a `500`/`503` on its own,
 * and its final error does not say an earlier attempt was made, so a write
 * that may have landed would read as one that did not. One attempt keeps the
 * 503/504 answer honest (as the GCS arm turns its SDK retry off); the caller
 * retries, under `requestTimeoutMs`, knowing which it got.
 *
 * @returns The options for one client
 */
export function azurePipelineOptions(): AzurePipelineOptions {
  // A fresh object each time: the SDK writes into the one it is given (the
  // connection string's proxy, for one), which must not reach another client.
  return { retryOptions: { maxTries: 1 } };
}

/** Options every bounded Azure operation takes. */
export interface AzureOperationOptions {
  abortSignal?: AbortSignal;
}

/** One listed blob, as `listBlobsFlat` hands it back. @since 0.15.0 */
export interface AzureListedBlob {
  /** The object's key. */
  name: string;
  /** The listed properties. */
  properties: { contentLength?: number; lastModified?: Date };
}

/** One page of a `listBlobsFlat` listing. @since 0.15.0 */
export interface AzureBlobListPage {
  /** The page's blobs. */
  segment: { blobItems: AzureListedBlob[] };
  /** The next page's token; `''` (or absent) means the end. */
  continuationToken?: string;
}

/** A `listBlobsFlat` pager. @since 0.15.0 */
export interface AzureBlobListPager {
  byPage(options?: {
    maxPageSize?: number;
    continuationToken?: string;
  }): AsyncIterable<AzureBlobListPage>;
}

/** Shape of an Azure container handle. */
export interface AzureContainer {
  getBlockBlobClient(blobName: string): AzureBlob;
  exists(options?: AzureOperationOptions): Promise<boolean>;
  /** Lists blobs flat, one page at a time. @since 0.15.0 */
  listBlobsFlat?(options?: { prefix?: string; abortSignal?: AbortSignal }): AzureBlobListPager;
}

/** Download result shape shared by the SDK and the facade blob. */
export interface AzureDownloadResult {
  /** Set only by an injected client that reports an absent blob this way. */
  deleted?: boolean;
  readableStreamBody?: NodeJS.ReadableStream;
  /** The number of bytes the answer carries; `0` for an unsatisfiable range. @since 0.15.0 */
  contentLength?: number;
}

/** The `getProperties` answer, flattened. @since 0.15.0 */
export interface AzureBlobProperties {
  /** Size in bytes. */
  contentLength?: number;
  /** Last modification time. */
  lastModified?: Date;
  /** Content type, when recorded. */
  contentType?: string;
  /** User metadata, when any. */
  metadata?: Record<string, string>;
}

/** The result of waiting on a copy. @since 0.15.0 */
export interface AzureCopyResult {
  /** The copy's final status; `'success'` when it landed. */
  copyStatus?: string;
}

/** A poller over a started copy. @since 0.15.0 */
export interface AzureCopyPoller {
  pollUntilDone(options?: AzureOperationOptions): Promise<AzureCopyResult>;
}

/** Shape of an Azure block blob handle. */
export interface AzureBlob {
  /** The blob's URL, as the SDK builds it (encoded). @since 0.15.0 */
  readonly url?: string | undefined;
  uploadData(data: Uint8Array, options?: Record<string, unknown>): Promise<unknown>;
  download(
    offset?: number,
    length?: number,
    options?: AzureOperationOptions,
  ): Promise<AzureDownloadResult>;
  delete(options?: AzureOperationOptions): Promise<unknown>;
  getProperties(options?: AzureOperationOptions): Promise<AzureBlobProperties>;
  exists(options?: AzureOperationOptions): Promise<boolean>;
  generateSasUrl?(options: {
    permissions: string;
    expiresOn: Date;
    contentDisposition?: string;
  }): Promise<string>;
  /** Starts a copy from a source URL and returns its poller. @since 0.15.0 */
  beginCopyFromURL?(sourceUrl: string, options?: AzureOperationOptions): Promise<AzureCopyPoller>;
  /** Stages an uncommitted block. @since 0.14.0 */
  stageBlock?: BlockBlobClient['stageBlock'];
  /** Atomically publishes an ordered block list. @since 0.14.0 */
  commitBlockList?: BlockBlobClient['commitBlockList'];
}

/**
 * Promise-style blob shape the provider operates against — the SDK's own
 * `BlockBlobClient` satisfies it, and so does the lazily adapted facade.
 */
export type AzureFacadeBlob = AzureBlob;

/** Container handle the provider operates against. */
export interface AzureFacadeContainer {
  getBlockBlobClient(blobName: string): AzureFacadeBlob;
  /** Lists blobs flat, one page at a time. @since 0.15.0 */
  listBlobsFlat?(options?: { prefix?: string; abortSignal?: AbortSignal }): AzureBlobListPager;
}

// ── Options ───────────────────────────────────────────────────────────────

/**
 * Options for {@linkcode AzureBlobProvider}.
 *
 * @since 0.1.0
 */
export interface AzureBlobProviderOptions {
  /**
   * Azure connection string, read by the SDK's `fromConnectionString`
   * (alternative to accountName + accountKey).
   */
  connectionString?: string | undefined;
  /** Azure storage account name. */
  accountName?: string | undefined;
  /** Azure storage account key (required for SAS signing). */
  accountKey?: string | undefined;
  /**
   * Blob service URL for the `accountName` + `accountKey` form, such as a
   * sovereign cloud, a private endpoint or Azurite
   * (`http://127.0.0.1:10000/devstoreaccount1`).
   *
   * @default `https://<accountName>.blob.core.windows.net`
   * @since 0.14.0
   */
  endpoint?: string | undefined;
  /**
   * Bound on each backend call, in milliseconds, including the SDK's own
   * retries. A read that does not settle in time rejects with
   * `BackendUnavailableError` (`503`), a write with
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
   * Injected client — an SDK `BlobServiceClient` works as is; bypasses the lazy
   * SDK import.
   */
  client?: IAzureBlobClient | undefined;
}

const checks = optionChecks('storage-plugin');

/**
 * Reads the Azure provider's options once.
 *
 * @param options - The options as given
 * @returns The checked options
 * @throws {TypeError | RangeError} When an option is not usable
 * @since 0.15.0
 * @internal
 */
export function readAzureBlobProviderOptions(
  options: AzureBlobProviderOptions,
): AzureBlobProviderOptions {
  const config = checks.required.object('options', options);

  return {
    containerName: checks.required.text('containerName', config.containerName),
    connectionString: checks.text('connectionString', config.connectionString),
    accountName: checks.text('accountName', config.accountName),
    accountKey: checks.text('accountKey', config.accountKey),
    endpoint: checks.text('endpoint', config.endpoint),
    requestTimeoutMs: resolveRequestTimeout(config.requestTimeoutMs),
    client: checks.object('client', config.client),
  };
}

// ── Validation ────────────────────────────────────────────────────────────

const REQUIRED_AZURE_METHODS = ['getContainerClient'] as const;

/**
 * Validates that an injected object matches {@linkcode IAzureBlobClient}.
 *
 * @param client - The candidate client
 * @returns `true` when the shape is valid
 * @since 0.1.0
 */
export function validateAzureBlobClient(client: unknown): boolean {
  return hasMethods(client, REQUIRED_AZURE_METHODS);
}

// ── Not-found detector (structural, mirrors M25) ──────────────────────────

const HTTP_NOT_FOUND = 404;

/**
 * A blob miss, never a container or other explicitly named 404. A copy whose
 * source is missing answers `CannotVerifyCopySource` and names the source's own
 * code beside it.
 */
export function isAzureNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as {
    statusCode?: unknown;
    details?: { errorCode?: unknown; copySourceErrorCode?: unknown };
    code?: unknown;
  };
  const code = record.details?.errorCode ?? record.code;
  if (code === 'CannotVerifyCopySource') {
    const source = record.details?.copySourceErrorCode;
    return source === undefined ? record.statusCode === HTTP_NOT_FOUND : source === 'BlobNotFound';
  }
  return (
    record.statusCode === HTTP_NOT_FOUND && (typeof code !== 'string' || code === 'BlobNotFound')
  );
}

// ── Shared-key credential resolver ────────────────────────────────────────

/**
 * Resolves `{ accountName, accountKey }` from provider options — directly, or
 * parsed from a connection string's `AccountName=`/`AccountKey=` segments.
 * Returns `null` when key-based SAS signing is not possible (e.g. a SAS
 * connection string or managed identity). Pure function.
 */
function resolveAccountCredentials(
  options: AzureBlobProviderOptions,
): { accountName: string; accountKey: string } | null {
  let accountName: string | undefined;
  let accountKey: string | undefined;

  if (options.accountName) accountName = options.accountName;
  if (options.accountKey) accountKey = options.accountKey;

  if (!accountName || !accountKey) {
    const cs = options.connectionString;
    if (cs) {
      const nameMatch = cs.match(/AccountName=([^;]+)/);
      const keyMatch = cs.match(/AccountKey=([^;]+)/);
      if (nameMatch) accountName ??= nameMatch[1];
      if (keyMatch) accountKey ??= keyMatch[1];
    }
  }

  if (!accountName || !accountKey) return null;
  return { accountName, accountKey };
}

/** Reports whether key-based SAS signing is possible for these options. */
export function canSign(options: AzureBlobProviderOptions): boolean {
  return resolveAccountCredentials(options) !== null;
}

// ── Adapt / Load seams ────────────────────────────────────────────────────

/**
 * Builds the SDK service client from the options: a connection string through
 * `BlobServiceClient.fromConnectionString`, or an account name and key against
 * `endpoint` (default `https://<account>.blob.core.windows.net`).
 *
 * @param mod - The Azure SDK module (real or fake)
 * @param options - Azure connection options
 * @returns The SDK service client
 * @throws {Error} When neither form is configured
 */
export function buildAzureServiceClient(
  mod: AzureSdkModule,
  options: AzureBlobProviderOptions,
): AzureServiceClient {
  if (options.connectionString) {
    return mod.BlobServiceClient.fromConnectionString(
      options.connectionString,
      azurePipelineOptions(),
    );
  }
  if (options.accountName && options.accountKey) {
    const credential = new mod.StorageSharedKeyCredential(options.accountName, options.accountKey);
    const url = options.endpoint ?? `https://${options.accountName}.blob.core.windows.net`;
    return new mod.BlobServiceClient(url, credential, azurePipelineOptions());
  }
  throw new Error(
    'AzureBlobProvider requires either options.connectionString or options.accountName + options.accountKey',
  );
}

/**
 * Adapts the Azure SDK module to the structural {@linkcode IAzureBlobClient}
 * facade: the SDK's own clients, each operation given the caller's `abortSignal`
 * (bounded here only when none is passed), plus a container probe. Pure — unit-tested
 * with a fake module.
 *
 * @param mod - The Azure SDK module (real or fake)
 * @param options - Azure connection options
 * @param deadline - The bound on each backend call
 * @returns The facade wrapping a `BlobServiceClient`
 */
export function adaptAzureModule(
  mod: AzureSdkModule,
  options: AzureBlobProviderOptions,
  deadline: StorageDeadline = { timeoutMs: resolveRequestTimeout(options.requestTimeoutMs) },
): IAzureBlobClient {
  const serviceClient = buildAzureServiceClient(mod, options);
  const bound = <T>(operation: StorageOperation, run: (signal: AbortSignal) => Promise<T>) =>
    runBounded(deadline, 'azure', operation, run);
  // The provider bounds each call and passes its deadline's signal; that signal
  // reaches the SDK as given, so the provider's deadline is the one that aborts
  // it. A facade used without a signal bounds the call itself.
  const call = <T>(
    operation: StorageOperation,
    signal: unknown,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => (signal instanceof AbortSignal ? run(signal) : bound(operation, run));

  return {
    getContainerClient(name: string): unknown {
      const container = serviceClient.getContainerClient(name);
      return {
        getBlockBlobClient(blobName: string): AzureFacadeBlob {
          const blob = container.getBlockBlobClient(blobName);
          const { stageBlock, commitBlockList } = blob;
          return {
            url: blob.url,
            uploadData: (data, opts) =>
              call('put', opts?.['abortSignal'], (abortSignal) =>
                blob.uploadData(data, { ...opts, abortSignal }),
              ),
            download: (offset, length, opts) =>
              call('get', opts?.abortSignal, (abortSignal) =>
                blob.download(offset, length, { abortSignal }),
              ),
            delete: (opts) =>
              call('delete', opts?.abortSignal, (abortSignal) => blob.delete({ abortSignal })),
            getProperties: (opts) =>
              call('stat', opts?.abortSignal, (abortSignal) => blob.getProperties({ abortSignal })),
            exists: (opts) =>
              call('exists', opts?.abortSignal, async (abortSignal) => {
                try {
                  await blob.getProperties({ abortSignal });
                  return true;
                } catch (error) {
                  if (isAzureNotFound(error)) return false;
                  throw error;
                }
              }),
            generateSasUrl: (sasOptions) => {
              const generate = blob.generateSasUrl;
              if (generate === undefined) {
                return Promise.reject(
                  new RangeError('this blob client holds no shared key to sign with'),
                );
              }
              return bound('getSignedUrl', () => generate.call(blob, sasOptions));
            },
            ...(typeof blob.beginCopyFromURL === 'function' && {
              beginCopyFromURL: (sourceUrl: string, opts?: AzureOperationOptions) =>
                call('copy', opts?.abortSignal, async (abortSignal) => {
                  const poller = await blob.beginCopyFromURL!(sourceUrl, {
                    ...opts,
                    abortSignal,
                  });
                  return {
                    pollUntilDone: (pollOpts?: AzureOperationOptions) =>
                      call('copy', pollOpts?.abortSignal, (signal) =>
                        poller.pollUntilDone({ abortSignal: signal }),
                      ),
                  };
                }),
            }),
            ...(typeof stageBlock === 'function' && { stageBlock: stageBlock.bind(blob) }),
            ...(typeof commitBlockList === 'function' && {
              commitBlockList: commitBlockList.bind(blob),
            }),
          };
        },
        ...(typeof container.listBlobsFlat === 'function' && {
          listBlobsFlat: (options?: {
            prefix?: string;
            abortSignal?: AbortSignal;
          }): AzureBlobListPager => {
            const pager = container.listBlobsFlat!({
              ...(options?.prefix === undefined ? {} : { prefix: options.prefix }),
              ...(options?.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
            });
            return {
              byPage: (pageOptions) => ({
                async *[Symbol.asyncIterator]() {
                  const iterator = pager.byPage(pageOptions)[Symbol.asyncIterator]();
                  for (;;) {
                    const result = await call('list', options?.abortSignal, () => iterator.next());
                    if (result.done === true) return;
                    yield result.value;
                  }
                },
              }),
            };
          },
        }),
      };
    },
    // Readiness: the container answered. A refused credential or a missing
    // container is an answer (status < 500); a network failure, the bound or a
    // 5xx is not.
    async isHealthy(): Promise<boolean> {
      try {
        await bound('probe', (abortSignal) =>
          serviceClient.getContainerClient(options.containerName).exists({ abortSignal }),
        );
        return true;
      } catch (error) {
        return answeredBelow500(error);
      }
    },
  };
}

/**
 * Lazily imports the Azure Blob SDK. Only exercised on the lazy path.
 *
 * @returns The SDK module
 * @throws {Error} If the package cannot be resolved
 */
export async function loadAzureModule(): Promise<AzureSdkModule> {
  try {
    return (await import('@azure/storage-blob')) as unknown as AzureSdkModule;
  } catch (error) {
    throw new OptionalDependencyUnavailableError('@azure/storage-blob', {
      requiredBy: '@setu-ts/storage-plugin',
      cause: error,
    });
  }
}

/**
 * The SDK reports a connection that closes in the middle of a download as an
 * `AbortError`, as if the caller had cancelled it. When this provider's own
 * signal did not, it is a lost connection.
 *
 * @param error - The body's failure
 * @param signal - The provider's own signal
 * @returns A connection fault with the original as `cause`, or `error` unchanged
 */
function lostConnection(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted || !(error instanceof Error) || error.name !== 'AbortError') return error;
  return Object.assign(new Error('the connection closed during the download', { cause: error }), {
    code: 'ECONNRESET',
  });
}

/**
 * Azure Blob storage provider.
 *
 * Supports native streaming via `download().readableStreamBody` async-iterated
 * into a web `ReadableStream`. Every call runs under `requestTimeoutMs` and
 * every failure other than Azure's not-found answer is classified by
 * `toStorageError`.
 *
 * @since 0.1.0
 */
export class AzureBlobProvider implements StorageProvider {
  #client: IAzureBlobClient | null = null;
  readonly #options: AzureBlobProviderOptions;
  readonly #now: (() => number) | undefined;
  readonly #deadline: StorageDeadline;
  /**
   * Delegates to the client's optional `isHealthy?()` — the lazily adapted
   * client's probe calls the container client's `exists()`. Assigned in
   * `connect()` only when the client provides the member; a client that omits
   * it is *unknown*, and the indicator reads absence (not `false`) as that.
   *
   * @since 0.1.0
   */
  isHealthy?: () => Promise<boolean>;

  /**
   * @param options - Azure connection/injection options
   * @param now - Wall-clock source (epoch ms) for SAS expiry. Injected by
   *   `createProvider` as `runtime.now()` (the only sanctioned clock outside
   *   `packages/runtime`). Without one, `getSignedUrl` rejects by name, unless
   *   the client has its own `getSignedUrl`.
   * @param timing - The runtime timer surface for the bound (ambient timers
   *   when absent)
   * @throws {RangeError} When `requestTimeoutMs` is out of range
   */
  constructor(
    options?: AzureBlobProviderOptions,
    now?: () => number,
    timing?: StorageDeadline['timing'],
  ) {
    this.#options =
      options === undefined ? { containerName: '' } : readAzureBlobProviderOptions(options);
    this.#now = checks.func('now', now);
    this.#deadline = {
      timeoutMs: resolveRequestTimeout(this.#options.requestTimeoutMs),
      ...(timing !== undefined && { timing }),
    };
  }

  /**
   * Establishes the Azure client — injects the SDK lazily or uses injected
   * client. An injected client is kept as given, so an SDK `BlobServiceClient`
   * keeps its methods.
   */
  connect(): Promise<void> {
    if (this.#client !== null) return Promise.resolve();
    const injected = this.#options.client;
    if (injected !== undefined) {
      if (!validateAzureBlobClient(injected)) {
        return Promise.reject(
          new Error('Injected Azure client is missing required method (getContainerClient)'),
        );
      }
      this.#client = injected;
      this.#installProbe();
      return Promise.resolve();
    }
    return loadAzureModule().then((mod) => {
      this.#client = adaptAzureModule(mod, this.#options, this.#deadline);
      this.#installProbe();
    });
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

  /** Disconnect is a no-op for Azure (connectionless HTTP client). */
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
      throw new Error('AzureBlobProvider is not connected. Call connect() first.');
    }
  }

  #getContainer(): AzureFacadeContainer {
    return this.#client!.getContainerClient(this.#options.containerName) as AzureFacadeContainer;
  }

  #getBlockBlob(path: string): AzureFacadeBlob {
    return this.#getContainer().getBlockBlobClient(path);
  }

  /**
   * Runs one call under the bound — the whole call, a body read included — and
   * classifies its rejection. `run` receives the bound's signal (a body still
   * streaming is destroyed when it expires); the adapted client passes that
   * signal to the SDK as given, so this bound is the one that cancels the call.
   * `notFound` names the value Azure's not-found answer stands for.
   */
  async #call<T>(
    operation: StorageOperation,
    run: (signal: AbortSignal) => Promise<T>,
    notFound?: { readonly value: T },
  ): Promise<T> {
    this.#assertConnected();
    try {
      return await runBounded(this.#deadline, 'azure', operation, run);
    } catch (error) {
      if (notFound !== undefined && isAzureNotFound(error)) return notFound.value;
      throw toStorageError(error, 'azure', operation, this.#options.client === undefined);
    }
  }

  /**
   * Stores an object in Azure Blob Storage, recording any content type and user
   * metadata on the blob so a SAS URL serves it under the right type.
   *
   * Azure carries the content type inside `blobHTTPHeaders` rather than beside
   * the metadata, so the two land in different places on the same call.
   *
   * @param path - Object key
   * @param data - Object bytes
   * @param options - Object attributes to record with the bytes
   */
  put(path: string, data: Uint8Array, options?: PutObjectOptions): Promise<void> {
    // Checked here too: the provider is exported and can be used directly, and
    // the SDK resolves a '..' segment before it sends or signs.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) return Promise.reject(refusal);
    // Azure's own name rule on top of the shared one: a blob's user metadata
    // is a C# identifier map. A Promise-typed method rejects rather than
    // throws synchronously, so a caller using `.catch()` reaches the refusal.
    try {
      assertStorableContentType(options?.contentType);
      assertStorableMetadata(options?.metadata, true);
    } catch (error) {
      return Promise.reject(error);
    }
    const uploadOptions: Record<string, unknown> = {
      ...(options?.contentType === undefined
        ? {}
        : { blobHTTPHeaders: { blobContentType: options.contentType } }),
      ...(options?.metadata === undefined ? {} : { metadata: options.metadata }),
    };
    return this.#call('put', async (abortSignal) => {
      await this.#getBlockBlob(path).uploadData(data, { ...uploadOptions, abortSignal });
    });
  }

  /**
   * Retrieves an object from Azure Blob Storage; `null` when absent.
   *
   * @param path - Object key
   * @returns The object bytes, or `null`
   */
  get(path: string): Promise<Uint8Array | null> {
    // Checked here too: the provider is exported and can be used directly, and
    // the SDK resolves a '..' segment before it sends or signs.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) return Promise.reject(refusal);
    return this.#call<Uint8Array | null>(
      'get',
      async (signal) => {
        const result = await this.#getBlockBlob(path).download(undefined, undefined, {
          abortSignal: signal,
        });
        if (result.deleted === true) return null;
        if (result.readableStreamBody === undefined || result.readableStreamBody === null)
          throw new Error('AzureBlobProvider: unsupported download result (no readableStreamBody)');
        // A body still streaming when the bound expires is destroyed, so it
        // releases its connection.
        destroyOnAbort(result.readableStreamBody, signal);
        // Adapt Node Readable to Uint8Array via async iteration.
        const chunks: Uint8Array[] = [];
        try {
          for await (const chunk of result.readableStreamBody as AsyncIterable<Uint8Array>) {
            chunks.push(chunk);
          }
        } catch (error) {
          throw lostConnection(error, signal);
        }
        return concatChunks(chunks);
      },
      { value: null },
    );
  }

  /**
   * Deletes an object from Azure Blob Storage: `false` when Azure answers
   * not-found; an outage or a refused credential rejects.
   *
   * @param path - Object key
   * @returns `true` if deleted
   */
  delete(path: string): Promise<boolean> {
    // Checked here too: the provider is exported and can be used directly, and
    // the SDK resolves a '..' segment before it sends or signs.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) return Promise.reject(refusal);
    return this.#call(
      'delete',
      async (abortSignal) => {
        // An SDK client resolves a response; an injected facade may resolve
        // `false` for an absent blob, the facade contract before 0.14.0.
        const result = await this.#getBlockBlob(path).delete({ abortSignal });
        return result !== false;
      },
      { value: false },
    );
  }

  /**
   * Reports whether an object exists in Azure Blob Storage: `false` only when
   * Azure says so; an outage or a refused credential rejects.
   *
   * @param path - Object key
   * @returns `true` if present
   */
  exists(path: string): Promise<boolean> {
    // Checked here too: the provider is exported and can be used directly, and
    // the SDK resolves a '..' segment before it sends or signs.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) return Promise.reject(refusal);
    return this.#call(
      'exists',
      async (abortSignal) => {
        const blob: AzureFacadeBlob & Partial<Pick<AzureBlob, 'getProperties'>> =
          this.#getBlockBlob(path);
        // An injected SDK client's own `exists()` answers `false` for every
        // 404, a missing container included; `getProperties` keeps the code.
        if (typeof blob.getProperties !== 'function') return blob.exists({ abortSignal });
        try {
          await blob.getProperties({ abortSignal });
          return true;
        } catch (error) {
          if (isAzureNotFound(error)) return false;
          throw error;
        }
      },
      { value: false },
    );
  }

  /**
   * Creates a read-only SAS URL for a blob through the SDK's `generateSasUrl`,
   * which encodes the blob name and uses the client's own host. An injected
   * facade's own `getSignedUrl` is used when it has one.
   *
   * @param path - Object key
   * @param options - Expiry in seconds, and the download name when any
   * @returns The SAS URL
   * @throws {Error} (as a rejection) When the provider is not connected, has no
   *   clock for the SDK signing path (a client with its own `getSignedUrl` needs
   *   one only for a `downloadName`), or its client holds no account key to sign with
   * @throws {RangeError} (as a rejection) When `expiresIn` is not a whole number of at least 1
   */
  async getSignedUrl(
    path: string,
    options: { expiresIn: number; downloadName?: string },
  ): Promise<string> {
    // Checked here too: the provider is exported and can be used directly, and
    // the SDK resolves a '..' segment before it sends or signs.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) throw refusal;
    if (options.downloadName !== undefined) assertDownloadName(options.downloadName);
    const expiresIn = readSignedExpiry(options);
    if (this.#client === null) {
      throw new Error('AzureBlobProvider is not connected. Call connect() first.');
    }
    const now = this.#now;
    // A client with its own signer computes its own expiry, so only the SDK
    // signing path needs the clock; a download name always takes that path.
    if (
      now === undefined &&
      (this.#client.getSignedUrl === undefined || options.downloadName !== undefined)
    ) {
      throw new Error(
        'AzureBlobProvider.getSignedUrl needs a clock: pass now to the constructor, or ' +
          'register the provider through StoragePlugin',
      );
    }
    const expiresOn = now === undefined ? undefined : signedExpiryDate(now(), expiresIn);
    return await this.#call('getSignedUrl', async () => {
      const client = this.#client!;
      // A client's own signer takes no download name, so a name is only
      // honoured on the SDK `generateSasUrl` path below.
      if (client.getSignedUrl !== undefined && options.downloadName === undefined) {
        return client.getSignedUrl(path, expiresIn);
      }
      const blob = this.#getBlockBlob(path);
      if (typeof blob.generateSasUrl !== 'function') throw signingRefusal();
      try {
        return await blob.generateSasUrl({
          permissions: 'r',
          expiresOn: expiresOn!,
          ...(options.downloadName === undefined
            ? {}
            : { contentDisposition: contentDispositionHeader(options.downloadName) }),
        });
      } catch (error) {
        // The SDK refuses with a RangeError naming the shared key when the
        // client holds none; any other error (a bad expiry) passes through.
        if (error instanceof RangeError && /shared key/i.test(error.message)) {
          throw signingRefusal(error);
        }
        throw error;
      }
    });
  }

  /**
   * Native stream download — adapts Azure `readableStreamBody` (Node Readable)
   * into a web `ReadableStream` via async iteration. The bound covers obtaining
   * the stream, and each wait for the next chunk after that: a chunk that does
   * not arrive within `requestTimeoutMs` destroys the source, releasing its
   * connection, and errors the stream as a `getStream` backend fault. The
   * time the consumer takes between reads does not count.
   *
   * Cancellation-safe: the stream's `cancel` hook releases the iterator and
   * destroys the underlying request. Still an EAGER drain by documented
   * contract — see `provider-stream.ts` and the README's per-provider table.
   *
   * @param path - Object key
   * @returns A `ReadableStream`, or `null` if absent
   */
  getStream(path: string): Promise<ReadableStream<Uint8Array> | null> {
    // Checked here too: the provider is exported and can be used directly, and
    // the SDK resolves a '..' segment before it sends or signs.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) return Promise.reject(refusal);
    return this.#call<ReadableStream<Uint8Array> | null>(
      'getStream',
      async (abortSignal) => {
        const result = await this.#getBlockBlob(path).download(undefined, undefined, {
          abortSignal,
        });
        if (result.deleted === true) return null;
        if (result.readableStreamBody === undefined || result.readableStreamBody === null)
          throw new Error('AzureBlobProvider: unsupported download result (no readableStreamBody)');
        const readable = result.readableStreamBody as unknown as AsyncIterable<Uint8Array>;
        // Handed over: a failure from here on reaches the reader, not this
        // call. The provider's bound goes with it, so each wait for the next
        // chunk is bounded as `get`'s whole read is.
        return createEagerIterableStream(
          readable,
          (error) => {
            const lost = lostConnection(error, abortSignal);
            return lost === error ? error : toStorageError(lost, 'azure', 'getStream');
          },
          { deadline: this.#deadline, provider: 'azure' },
        );
      },
      { value: null },
    );
  }

  /**
   * Reports an object's details, or `null` when absent. An injected client
   * without a `getProperties` member is refused before any call.
   *
   * @param path - Object key
   * @returns The object's details, or `null`
   * @since 0.15.0
   */
  async stat(path: string): Promise<StorageObjectDetails | null> {
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) throw refusal;
    this.#assertConnected();
    const blob = this.#getBlockBlob(path);
    if (typeof blob.getProperties !== 'function') {
      throw new StorageOperationUnsupportedError('azure', 'stat');
    }
    return await this.#call(
      'stat',
      async (abortSignal) => {
        const properties = await blob.getProperties({ abortSignal });
        const metadata =
          properties.metadata === undefined
            ? {}
            : Object.fromEntries(
                Object.entries(properties.metadata).map(([name, value]) => [
                  name.toLowerCase(),
                  value,
                ]),
              );
        return {
          key: path,
          size: typeof properties.contentLength === 'number' ? properties.contentLength : 0,
          ...(properties.lastModified instanceof Date
            ? { lastModified: properties.lastModified }
            : {}),
          ...(typeof properties.contentType === 'string'
            ? { contentType: properties.contentType }
            : {}),
          metadata,
        };
      },
      { value: null },
    );
  }

  /**
   * Lists one page of objects in key order. An injected client without a
   * `listBlobsFlat` member is refused before any call.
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
    const container = this.#getContainer();
    if (typeof container.listBlobsFlat !== 'function') {
      throw new StorageOperationUnsupportedError('azure', 'list');
    }
    try {
      return await this.#call('list', async (abortSignal) => {
        const pager = container.listBlobsFlat!({
          ...(options?.prefix === undefined ? {} : { prefix: options.prefix }),
          abortSignal,
        });
        const iterable = pager.byPage({
          maxPageSize: limit,
          ...(options?.cursor === undefined ? {} : { continuationToken: options.cursor }),
        });
        const iterator = iterable[Symbol.asyncIterator]();
        try {
          const first = await iterator.next();
          if (first.done === true) return { objects: [] };
          const page = first.value;
          const objects = (page.segment?.blobItems ?? []).map((entry) => ({
            key: entry.name,
            size:
              typeof entry.properties?.contentLength === 'number'
                ? entry.properties.contentLength
                : 0,
            ...(entry.properties?.lastModified instanceof Date
              ? { lastModified: entry.properties.lastModified }
              : {}),
          }));
          if (typeof page.continuationToken === 'string' && page.continuationToken !== '') {
            return { objects, cursor: page.continuationToken };
          }
          return { objects };
        } finally {
          await iterator.return?.();
        }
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
   * Streams only the given byte range. The server answers a `start` at or
   * past the size with `contentLength` 0 (measured on Azurite, which does
   * not throw 416), which becomes the shared 416 error. An injected client
   * without a `download` member is refused before any call.
   *
   * @param path - Object key
   * @param range - Inclusive byte range
   * @returns A stream of the ranged bytes, or `null`
   * @since 0.15.0
   */
  async getRange(path: string, range: ByteRange): Promise<ReadableStream<Uint8Array> | null> {
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) throw refusal;
    assertByteRange(range);
    this.#assertConnected();
    const blob = this.#getBlockBlob(path);
    if (typeof blob.download !== 'function') {
      throw new StorageOperationUnsupportedError('azure', 'getRange');
    }
    try {
      return await this.#call<ReadableStream<Uint8Array> | null>(
        'getRange',
        async (abortSignal) => {
          const result = await blob.download(
            range.start,
            range.end === undefined ? undefined : range.end - range.start + 1,
            { abortSignal },
          );
          if (result.deleted === true) return null;
          if (result.contentLength === 0) throw rangeNotSatisfiableError();
          if (result.readableStreamBody === undefined || result.readableStreamBody === null)
            throw new Error(
              'AzureBlobProvider: unsupported download result (no readableStreamBody)',
            );
          const readable = result.readableStreamBody as unknown as AsyncIterable<Uint8Array>;
          return createEagerIterableStream(
            readable,
            (error) => {
              const lost = lostConnection(error, abortSignal);
              return lost === error ? error : toStorageError(lost, 'azure', 'getRange');
            },
            { deadline: this.#deadline, provider: 'azure' },
          );
        },
        { value: null },
      );
    } catch (error) {
      // `#call` masks the backend's answer, so a `416` the backend raised
      // (a `start` at or past the size) is unwrapped from the cause: it is
      // the range that is unsatisfiable, not a backend fault.
      if (
        error instanceof Error &&
        (httpStatusHintOf(error.cause)?.status === 416 || answeredStatus(error.cause) === 416)
      ) {
        throw httpStatusHintOf(error.cause) !== undefined
          ? error.cause
          : rangeNotSatisfiableError();
      }
      throw error;
    }
  }

  /**
   * Copies an object, keeping content type and metadata and replacing the
   * target. Copying onto itself checks that the object exists and changes
   * nothing. An injected client
   * without a `url` on the source or a `beginCopyFromURL` on the target is
   * refused before any call.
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
    const source = this.#getBlockBlob(from);
    const target = this.#getBlockBlob(to);
    if (
      typeof source.url !== 'string' ||
      source.url === '' ||
      typeof target.beginCopyFromURL !== 'function'
    ) {
      throw new StorageOperationUnsupportedError('azure', 'copy');
    }
    if (from === to) return await this.exists(from);
    return await this.#call(
      'copy',
      async (abortSignal) => {
        const poller = await target.beginCopyFromURL!(source.url!, { abortSignal });
        const result = await poller.pollUntilDone({ abortSignal });
        if (result.copyStatus !== 'success') {
          throw new Error(
            `AzureBlobProvider: copy of '${from}' ended with status ${result.copyStatus ?? 'unknown'}`,
          );
        }
        return true;
      },
      { value: false },
    );
  }

  /**
   * Moves an object: copies it, then deletes the source, under one bound.
   * Moving onto itself checks that the object exists and never deletes it. If the delete fails, this
   * rejects and both objects exist: with that error, or with
   * `BackendOutcomeUnknownError` for an outage. An injected client
   * without a `url` on the source, a `beginCopyFromURL` on the target or a
   * `delete` on the source is refused before any call.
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
    const source = this.#getBlockBlob(from);
    const target = this.#getBlockBlob(to);
    if (
      typeof source.url !== 'string' ||
      source.url === '' ||
      typeof target.beginCopyFromURL !== 'function' ||
      typeof source.delete !== 'function'
    ) {
      throw new StorageOperationUnsupportedError('azure', 'move');
    }
    if (from === to) return await this.exists(from);
    return await this.#call('move', async (abortSignal) => {
      try {
        const poller = await target.beginCopyFromURL!(source.url!, { abortSignal });
        const result = await poller.pollUntilDone({ abortSignal });
        if (result.copyStatus !== 'success') {
          throw new Error(
            `AzureBlobProvider: copy of '${from}' ended with status ${result.copyStatus ?? 'unknown'}`,
          );
        }
      } catch (error) {
        // Only the copy's own not-found stands for a missing source; a
        // delete failure below must reject with its error instead.
        if (isAzureNotFound(error)) return false;
        throw error;
      }
      await removeMovedSource(abortSignal, 'azure', () => source.delete({ abortSignal }));
      return true;
    });
  }

  /** Creates a create-and-write SAS upload. @since 0.14.0 */
  async getSignedUploadUrl(path: string, options: SignedUploadUrlOptions): Promise<SignedUpload> {
    const refusal = signedUploadKeyRefusal(path);
    if (refusal !== undefined) throw refusal;
    assertStorableContentType(options.contentType);
    if (options.contentType !== undefined) {
      throw new StorageOperationUnsupportedError('azure', 'getSignedUploadUrl contentType');
    }
    if (options.maxBytes !== undefined) {
      throw new StorageOperationUnsupportedError('azure', 'getSignedUploadUrl maxBytes');
    }
    assertUploadSigningOptions(options, Number.MAX_SAFE_INTEGER);
    this.#assertConnected();
    const now = this.#now;
    if (now === undefined)
      throw new StorageOperationUnsupportedError('azure', 'getSignedUploadUrl');
    const expiresOn = signedExpiryDate(now(), options.expiresIn);
    const blob = this.#uploadBlob(path, 'getSignedUploadUrl');
    if (typeof blob.generateSasUrl !== 'function') {
      throw new StorageOperationUnsupportedError('azure', 'getSignedUploadUrl');
    }
    const generate = blob.generateSasUrl;
    try {
      const url = await runBounded(this.#deadline, 'azure', 'getSignedUrl', () =>
        generate.call(blob, {
          permissions: 'cw',
          expiresOn,
        }),
      );
      return { url, method: 'PUT', headers: { 'x-ms-blob-type': 'BlockBlob' } };
    } catch (error) {
      if (error instanceof RangeError && /shared key/i.test(error.message)) {
        throw new StorageOperationUnsupportedError('azure', 'getSignedUploadUrl');
      }
      throw toStorageError(error, 'azure', 'getSignedUrl');
    }
  }

  #uploadBlob(path: string, operation: string): AzureFacadeBlob {
    const container = this.#client!.getContainerClient(this.#options.containerName);
    if (!hasMethods(container, ['getBlockBlobClient'])) {
      throw new StorageOperationUnsupportedError('azure', operation);
    }
    const blob = (container as AzureFacadeContainer).getBlockBlobClient(path);
    if (typeof blob !== 'object' || blob === null) {
      throw new StorageOperationUnsupportedError('azure', operation);
    }
    return blob;
  }

  /**
   * Stages 4 MiB blocks and publishes their ordered list after the body ends.
   * Failed reads or stage requests leave only uncommitted blocks.
   * `requestTimeoutMs` bounds each demanded chunk from the producer (a stall
   * fails with a `408` source-stall error), each 4 MiB `stageBlock` call and
   * the final commit, not the whole upload.
   *
   * @since 0.14.0
   */
  async putStream(
    path: string,
    body: ReadableStream<Uint8Array>,
    options?: PutObjectOptions,
  ): Promise<void> {
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) throw refusal;
    assertStreamOptions(options);
    assertStorableMetadata(options?.metadata, true);
    this.#assertConnected();
    const blob = this.#uploadBlob(path, 'putStream');
    const { stageBlock, commitBlockList } = blob;
    if (typeof stageBlock !== 'function' || typeof commitBlockList !== 'function') {
      throw new StorageOperationUnsupportedError('azure', 'putStream');
    }
    const source = idleUploadBody(body, this.#deadline, 'azure');
    const prefix = crypto.randomUUID();
    const ids: string[] = [];
    const stage = async (bytes: Uint8Array): Promise<void> => {
      // Azure requires equal-length IDs for a blob. A per-upload prefix keeps
      // concurrent requests, and any left-over uncommitted blocks, distinct.
      const id = btoa(prefix + ids.length.toString(16).padStart(8, '0'));
      await runBounded(this.#deadline, 'azure', 'put', (abortSignal) =>
        stageBlock.call(blob, id, bytes, bytes.byteLength, { abortSignal }),
      );
      ids.push(id);
    };
    try {
      const block = new Uint8Array(STREAM_BLOCK_BYTES);
      let filled = 0;
      for await (const chunk of source.stream) {
        let offset = 0;
        while (offset < chunk.byteLength) {
          const count = Math.min(block.length - filled, chunk.byteLength - offset);
          block.set(chunk.subarray(offset, offset + count), filled);
          filled += count;
          offset += count;
          if (filled === block.length) {
            await stage(block);
            filled = 0;
          }
        }
      }
      if (filled > 0) await stage(block.subarray(0, filled));
      await runBounded(this.#deadline, 'azure', 'put', (abortSignal) =>
        commitBlockList.call(blob, ids, {
          abortSignal,
          ...(options?.contentType === undefined
            ? {}
            : {
                blobHTTPHeaders: { blobContentType: options.contentType },
              }),
          ...(options?.metadata === undefined ? {} : { metadata: options.metadata }),
        }),
      );
    } catch (error) {
      source.stop(error);
      // A producer failure or stall is rethrown unchanged; only a stage or
      // commit failure is classified as a backend fault.
      throw uploadFailure(error, source, 'azure', this.#options.client === undefined);
    } finally {
      source.stop();
    }
  }
}

/** The refusal for a client that cannot sign a SAS URL. */
function signingRefusal(cause?: unknown): Error {
  return new Error(
    'AzureBlobProvider.getSignedUrl requires an account key (accountName + accountKey, or a connection string containing AccountKey); managed-identity user-delegation SAS is not supported',
    cause === undefined ? undefined : { cause },
  );
}

/** Concatenates an array of Uint8Array chunks into a single Uint8Array. */
function concatChunks(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

/**
 * S3Provider — AWS S3 object storage via lazy `@aws-sdk/client-s3` +
 * `@aws-sdk/s3-request-presigner`.
 *
 * Follows the M25 inject-or-lazy pattern with one caveat worth stating
 * plainly: the injectable {@linkcode IS3Backend} is the surface
 * {@linkcode adaptAwsS3Module} PRODUCES, not the SDK's own, so injecting it
 * means implementing the backend rather than supplying a configured
 * `S3Client` (X8-10).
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
import type { IS3Backend, StorageProvider } from '../interfaces/index.ts';
import type { StorageDeadline, StorageOperation } from './fault.ts';
import {
  answeredStatus,
  destroyOnAbort,
  resolveRequestTimeout,
  runBounded,
  removeMovedSource,
  toStorageError,
} from './fault.ts';
import { createBoundedNodeStream, looksLikeNodeReadable } from './provider-stream.ts';
import { hasMethods } from './shape.ts';
import {
  describeValueKind,
  httpStatusHintOf,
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
  MAX_SIGNED_EXPIRY,
  readSignedExpiry,
} from './upload-options.ts';
import type { S3Client } from '@aws-sdk/client-s3';

// ── SDK module shapes ─────────────────────────────────────────────────────

/** Shape of the S3 SDK client module. */
export interface AwsSdkModule {
  S3Client: new (config: Record<string, unknown>) => {
    send(command: unknown, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
  };
  PutObjectCommand: new (input: Record<string, unknown>) => unknown;
  GetObjectCommand: new (input: Record<string, unknown>) => unknown;
  DeleteObjectCommand: new (input: Record<string, unknown>) => unknown;
  HeadObjectCommand: new (input: Record<string, unknown>) => unknown;
  ListObjectsV2Command: new (input: Record<string, unknown>) => unknown;
  CopyObjectCommand: new (input: Record<string, unknown>) => unknown;
  /** Read by `putStream` to remove the parts of a stalled multipart upload. */
  AbortMultipartUploadCommand?: new (input: Record<string, unknown>) => unknown;
}

/** Shape of the presigner SDK module. */
export interface PresignerSdkModule {
  getSignedUrl(
    client: unknown,
    command: unknown,
    options?: Record<string, unknown>,
  ): Promise<string>;
}

/** Combined S3 SDK module shape. */
export interface AwsStorageSdkModule {
  s3: AwsSdkModule;
  presigner: PresignerSdkModule;
}

/** The SDK clients an `S3Provider` builds for streamed uploads and upload signing. */
interface S3SdkClients {
  readonly sdk: AwsStorageSdkModule;
  readonly upload: S3Client;
  readonly signing: S3Client;
}

// ── Options ───────────────────────────────────────────────────────────────

/**
 * Options for {@linkcode S3Provider}.
 *
 * @since 0.1.0
 */
export interface S3ProviderOptions {
  /** AWS region for the lazily-loaded client. */
  region?: string | undefined;
  /** Bucket name. */
  bucket: string;
  /** AWS access key id for the lazily-loaded client. */
  accessKeyId?: string | undefined;
  /** AWS secret access key for the lazily-loaded client. */
  secretAccessKey?: string | undefined;
  /** Custom endpoint (R2, MinIO, B2). */
  endpoint?: string | undefined;
  /**
   * Bound on each backend call, in milliseconds, including the SDK's own
   * retries. A read that does not settle in time rejects with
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
   * between reads does not count. An injected backend bounds its own streams.
   *
   * @default 30000
   * @since 0.14.0
   */
  requestTimeoutMs?: number | undefined;
  /** Injected client facade; bypasses the lazy SDK import. */
  client?: IS3Backend | undefined;
}

const checks = optionChecks('storage-plugin');

/**
 * Reads the S3 provider's options once.
 *
 * @param options - The options as given
 * @returns The checked options
 * @throws {TypeError | RangeError} When an option is not usable
 * @since 0.15.0
 * @internal
 */
export function readS3ProviderOptions(options: S3ProviderOptions): S3ProviderOptions {
  const config = checks.required.object('options', options);
  const accessKeyId = checks.text('accessKeyId', config.accessKeyId);
  const secretAccessKey = checks.text('secretAccessKey', config.secretAccessKey);
  if (accessKeyId !== undefined) checks.required.text('secretAccessKey', secretAccessKey);
  if (secretAccessKey !== undefined) checks.required.text('accessKeyId', accessKeyId);
  return {
    bucket: checks.required.text('bucket', config.bucket),
    region: checks.text('region', config.region),
    accessKeyId,
    secretAccessKey,
    endpoint: checks.text('endpoint', config.endpoint),
    requestTimeoutMs: resolveRequestTimeout(config.requestTimeoutMs),
    client: checks.object('client', config.client),
  };
}

// ── Validation ────────────────────────────────────────────────────────────

const REQUIRED_S3_METHODS = ['put', 'get', 'delete', 'head', 'getSignedUrl', 'getStream'] as const;

/**
 * Validates that an injected object matches {@linkcode IS3Backend}.
 *
 * @param client - The candidate client
 * @returns `true` when the shape is valid
 * @since 0.1.0
 */
export function validateAwsS3Client(client: unknown): boolean {
  return hasMethods(client, REQUIRED_S3_METHODS);
}

// ── NotFound detector ─────────────────────────────────────────────────────

/** Reports whether an error indicates a missing S3 object. */
function isS3NotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const n = (error as { name?: string }).name;
  const status = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata?.httpStatusCode;
  // A 404 the SDK parsed into another S3 code (`NoSuchBucket`) is not a miss;
  // one with no S3 code (an unnamed or plain `Error`) is.
  return (
    n === 'NoSuchKey' || n === 'NotFound' || (status === 404 && (n === undefined || n === 'Error'))
  );
}

/**
 * The `CopySource` for a copy: the bucket, then each key segment through
 * `encodeURIComponent`, joined by `/` (measured on MinIO with
 * `d/ä b+c%&#"'.txt`). Encoding per segment keeps the `/` separators real
 * and leaves every other reserved character escaped.
 *
 * @param bucket - The bucket the source lives in
 * @param key - The source key
 * @returns The `CopySource` value
 */
function copySource(bucket: string, key: string): string {
  return `${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

// ── Adapt / Load seams ────────────────────────────────────────────────────

/**
 * Builds an S3 client config without assigning `undefined` to optional fields.
 *
 * When a custom `endpoint` is configured (R2, MinIO, B2, LocalStack, …) the config also sets
 * `forcePathStyle: true`: S3-compatible gateways do not support virtual-hosted-style
 * addressing (`<bucket>.<endpoint>`) against a custom host, so the SDK must address the
 * bucket as a path segment (`<endpoint>/<bucket>/<key>`) instead.
 *
 * @param options - S3 connection options
 * @returns The config record for the lazily-loaded `S3Client`
 */
function buildS3Config(options: S3ProviderOptions): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  if (options.region !== undefined) config.region = options.region;
  if (options.accessKeyId !== undefined && options.secretAccessKey !== undefined) {
    config.credentials = {
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
    };
  }
  if (options.endpoint !== undefined) {
    config.endpoint = options.endpoint;
    // Custom endpoints (MinIO, R2, B2, LocalStack) reject virtual-hosted-style
    // addressing; force `<endpoint>/<bucket>/<key>` path-style requests.
    config.forcePathStyle = true;
  }
  return config;
}

/**
 * Adapts the AWS SDK module to the structural {@linkcode IS3Backend} facade. Pure — unit-tested with a fake
 * module; the real module is supplied on the lazy path by {@linkcode loadAwsS3Module}.
 *
 * @param mod - The combined SDK module (real or fake)
 * @param options - S3 connection options
 * @returns The facade wrapping an `S3Client`
 */
export function adaptAwsS3Module(
  mod: AwsStorageSdkModule,
  options: S3ProviderOptions,
  deadline: StorageDeadline = { timeoutMs: resolveRequestTimeout(options.requestTimeoutMs) },
  provider = 's3',
): IS3Backend {
  const bucket = options.bucket;
  const s3Mod = mod.s3;
  const presignerMod = mod.presigner;
  const client = new s3Mod.S3Client(buildS3Config(options));
  // Every SDK call runs under the bound and receives its signal, so an expired
  // bound also aborts the request the SDK is holding. A caller that owns the
  // bound (`S3Provider`) passes its own signal instead.
  const bounded = <T>(
    operation: StorageOperation,
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> =>
    signal === undefined ? runBounded(deadline, provider, operation, run) : run(signal);
  const send = (
    operation: StorageOperation,
    command: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> =>
    bounded(operation, signal, (abortSignal) => client.send(command, { abortSignal }));

  // Turns a `GetObject` response body into a stream, shared by `getStream`
  // and `getRange`. The node-shaped SDK body is handed over through
  // {@linkcode createBoundedNodeStream}, so each wait for the next chunk
  // runs under this provider's bound (the time the consumer takes between
  // reads does not count). The two web-stream shapes below are what an
  // INJECTED backend may return — `transformToWebStream()` and a bare web
  // `ReadableStream` — and they are handed over UNBOUNDED: once the caller
  // holds a web stream this package did not build, it owns the transfer,
  // and wrapping it would second-guess a client that chose its own stream
  // implementation.
  const bodyToStream = (body: unknown): ReadableStream<Uint8Array> | null => {
    // Real SDK v3 Body is an SdkStreamMixin with transformToWebStream().
    if (hasMethods(body, ['transformToWebStream'])) {
      // When the body is the SDK's node stream (Deno/Node/Bun), wrap it
      // ourselves: the adapter stream `transformToWebStream()` produces
      // crashes the PROCESS when a consumer cancels while the origin
      // connection tears down — a late `'data'` emission lands in the
      // closed controller (`onData` → enqueue) as an uncaught TypeError
      // (upstream ext:deno_node adapter defect, live on Deno 2.9.6).
      // createBoundedNodeStream drives the node stream in paused mode and
      // destroys it on cancel; under the provider's bound it is
      // demand-driven, so a stalled consumer reads nothing ahead — the
      // backpressure property stream-backpressure-real.test.ts pins.
      // Non-node-shaped bodies (injected fakes) keep the historical path.
      if (looksLikeNodeReadable(body)) {
        return createBoundedNodeStream(body, { deadline, provider });
      }
      return (
        body as { transformToWebStream(): ReadableStream<Uint8Array> }
      ).transformToWebStream();
    }
    // Fallback: Body is already a Web ReadableStream (injected fake).
    if (hasMethods(body, ['getReader'])) {
      return body as ReadableStream<Uint8Array>;
    }
    // Fake path: wrap raw bytes in a one-chunk stream.
    if (body instanceof Uint8Array) {
      return new ReadableStream({
        start(controller) {
          controller.enqueue(body);
          controller.close();
        },
      });
    }
    return null;
  };

  return {
    async put(
      path: string,
      data: Uint8Array,
      options?: PutObjectOptions,
      signal?: AbortSignal,
    ): Promise<void> {
      // `ContentType`/`Metadata` are omitted rather than sent as `undefined`:
      // the SDK serializes a present-but-undefined key differently from an
      // absent one on some commands, and an object stored with no explicit
      // content type keeps S3's own default.
      await send(
        'put',
        new s3Mod.PutObjectCommand({
          Bucket: bucket,
          Key: path,
          Body: data,
          ...(options?.contentType === undefined ? {} : { ContentType: options.contentType }),
          ...(options?.metadata === undefined ? {} : { Metadata: options.metadata }),
        }),
        signal,
      );
    },
    get(path: string, signal?: AbortSignal): Promise<Uint8Array | null> {
      // The body is read under the same bound as the request, and destroyed
      // when the bound expires, so a stalled body releases its connection.
      return bounded('get', signal, async (abortSignal) => {
        try {
          const res = (await client.send(
            new s3Mod.GetObjectCommand({ Bucket: bucket, Key: path }),
            { abortSignal },
          )) as { Body?: unknown };
          const body = res.Body;
          destroyOnAbort(body, abortSignal);
          // Real SDK v3 Body is an SdkStreamMixin with transformToByteArray().
          if (hasMethods(body, ['transformToByteArray'])) {
            return (body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray();
          }
          // Fallback: already a Uint8Array or translatable.
          return body instanceof Uint8Array ? body : new Uint8Array(body as ArrayLike<number>);
        } catch (error) {
          if (isS3NotFound(error)) return null;
          throw error;
        }
      });
    },
    // S3's DeleteObject answers 204 whether or not the key existed; `S3Provider`
    // checks presence with `head` first so an absent key answers `false`.
    async delete(path: string, signal?: AbortSignal): Promise<boolean> {
      await send('delete', new s3Mod.DeleteObjectCommand({ Bucket: bucket, Key: path }), signal);
      return true;
    },
    // `false` only for a definite not-found answer; an outage or a refused
    // credential rejects, so a caller never reads it as "not there".
    async head(path: string, signal?: AbortSignal): Promise<boolean> {
      try {
        await send('exists', new s3Mod.HeadObjectCommand({ Bucket: bucket, Key: path }), signal);
        return true;
      } catch (error) {
        if (isS3NotFound(error)) return false;
        throw error;
      }
    },
    getSignedUrl(path: string, expiresIn: number, downloadName?: string): Promise<string> {
      // Build a real presigned URL via the presigner (a local signature: the
      // bound covers the credential resolution it may perform). A download
      // name rides as `ResponseContentDisposition`, so the signed URL itself
      // makes the browser save under that name.
      return runBounded(deadline, provider, 'getSignedUrl', () =>
        presignerMod.getSignedUrl(
          client,
          new s3Mod.GetObjectCommand({
            Bucket: bucket,
            Key: path,
            ...(downloadName === undefined
              ? {}
              : { ResponseContentDisposition: contentDispositionHeader(downloadName) }),
          }),
          { expiresIn },
        ),
      );
    },
    /**
     * Native stream download. The node-shaped SDK body is handed over
     * through {@linkcode createBoundedNodeStream}, so each wait for the next
     * chunk runs under this provider's bound (the time the consumer takes
     * between reads does not count). The two web-stream shapes below are what
     * an INJECTED backend may return — `transformToWebStream()` and a bare
     * web `ReadableStream` — and they are handed over UNBOUNDED: once the
     * caller holds a web stream this package did not build, it owns the
     * transfer, and wrapping it would second-guess a client that chose its
     * own stream implementation.
     */
    async getStream(
      path: string,
      signal?: AbortSignal,
    ): Promise<ReadableStream<Uint8Array> | null> {
      try {
        const res = (await send(
          'getStream',
          new s3Mod.GetObjectCommand({ Bucket: bucket, Key: path }),
          signal,
        )) as { Body?: unknown };
        return bodyToStream(res.Body);
      } catch (error) {
        if (isS3NotFound(error)) return null;
        throw error;
      }
    },
    async stat(path: string, signal?: AbortSignal): Promise<StorageObjectDetails | null> {
      try {
        const res = (await send(
          'stat',
          new s3Mod.HeadObjectCommand({ Bucket: bucket, Key: path }),
          signal,
        )) as {
          ContentLength?: unknown;
          LastModified?: unknown;
          ContentType?: unknown;
          Metadata?: unknown;
        };
        const metadata =
          typeof res.Metadata === 'object' && res.Metadata !== null
            ? Object.fromEntries(
                Object.entries(res.Metadata as Record<string, string>).map(([name, value]) => [
                  name.toLowerCase(),
                  value,
                ]),
              )
            : {};
        return {
          key: path,
          size: typeof res.ContentLength === 'number' ? res.ContentLength : 0,
          ...(res.LastModified instanceof Date ? { lastModified: res.LastModified } : {}),
          ...(typeof res.ContentType === 'string' ? { contentType: res.ContentType } : {}),
          metadata,
        };
      } catch (error) {
        if (isS3NotFound(error)) return null;
        throw error;
      }
    },
    async list(options?: ListObjectsOptions, signal?: AbortSignal): Promise<ListObjectsResult> {
      const res = (await send(
        'list',
        new s3Mod.ListObjectsV2Command({
          Bucket: bucket,
          ...(options?.prefix === undefined ? {} : { Prefix: options.prefix }),
          MaxKeys: resolveListLimit(options?.limit),
          ...(options?.cursor === undefined ? {} : { ContinuationToken: options.cursor }),
        }),
        signal,
      )) as {
        Contents?: ReadonlyArray<{
          Key?: unknown;
          Size?: unknown;
          LastModified?: unknown;
        }>;
        IsTruncated?: unknown;
        NextContinuationToken?: unknown;
      };
      const objects = (res.Contents ?? []).map((entry) => ({
        key: typeof entry.Key === 'string' ? entry.Key : '',
        size: typeof entry.Size === 'number' ? entry.Size : 0,
        ...(entry.LastModified instanceof Date ? { lastModified: entry.LastModified } : {}),
      }));
      if (
        res.IsTruncated === true &&
        typeof res.NextContinuationToken === 'string' &&
        res.NextContinuationToken !== ''
      ) {
        return { objects, cursor: res.NextContinuationToken };
      }
      return { objects };
    },
    async getRange(
      path: string,
      range: ByteRange,
      signal?: AbortSignal,
    ): Promise<ReadableStream<Uint8Array> | null> {
      try {
        const res = (await send(
          'getRange',
          new s3Mod.GetObjectCommand({
            Bucket: bucket,
            Key: path,
            Range: `bytes=${range.start}-${range.end === undefined ? '' : range.end}`,
          }),
          signal,
        )) as { Body?: unknown };
        return bodyToStream(res.Body);
      } catch (error) {
        if (isS3NotFound(error)) return null;
        // The server's own 416 (a `start` at or past the size, measured on
        // MinIO as `InvalidRange`) becomes the shared 416 error.
        if (answeredStatus(error) === 416) throw rangeNotSatisfiableError();
        throw error;
      }
    },
    async copy(from: string, to: string, signal?: AbortSignal): Promise<boolean> {
      // S3 answers 400 to a copy onto itself; checking presence instead
      // changes nothing and reports whether the object exists.
      if (from === to) {
        try {
          await send('copy', new s3Mod.HeadObjectCommand({ Bucket: bucket, Key: from }), signal);
          return true;
        } catch (error) {
          if (isS3NotFound(error)) return false;
          throw error;
        }
      }
      try {
        await send(
          'copy',
          new s3Mod.CopyObjectCommand({
            Bucket: bucket,
            Key: to,
            CopySource: copySource(bucket, from),
          }),
          signal,
        );
        return true;
      } catch (error) {
        if (isS3NotFound(error)) return false;
        throw error;
      }
    },
  };
}

/**
 * Lazily imports the AWS S3 + presigner SDK. Only exercised on the lazy path.
 *
 * Two guards, one per import, so the error names the package that actually
 * failed rather than sniffing a rejection message (M113d §3.1). The imports are
 * direct statements in their own `try` blocks, not nested in a `Promise.all` —
 * a bundler that resolves dynamic imports at build time (esbuild inside
 * Wrangler) leaves a same-function `try`-guarded import as a runtime import but
 * refuses one nested in a call's arguments.
 *
 * @returns The combined SDK module
 * @throws {Error} If the packages cannot be resolved
 */
export async function loadAwsS3Module(): Promise<AwsStorageSdkModule> {
  let s3Mod: AwsSdkModule;
  try {
    s3Mod = (await import('@aws-sdk/client-s3')) as unknown as AwsSdkModule;
  } catch (error) {
    throw new OptionalDependencyUnavailableError('@aws-sdk/client-s3', {
      requiredBy: '@setu-ts/storage-plugin',
      cause: error,
    });
  }
  let presignerMod: PresignerSdkModule;
  try {
    presignerMod = (await import('@aws-sdk/s3-request-presigner')) as PresignerSdkModule;
  } catch (error) {
    throw new OptionalDependencyUnavailableError('@aws-sdk/s3-request-presigner', {
      requiredBy: '@setu-ts/storage-plugin',
      cause: error,
    });
  }
  return { s3: s3Mod, presigner: presignerMod };
}

/**
 * AWS S3 storage provider.
 *
 * Supports native streaming via the facade's `getStream` method.
 *
 * @since 0.1.0
 */
export class S3Provider implements StorageProvider {
  /** @since 0.14.0 */
  readonly providerType: 's3' | 'b2';
  #client: IS3Backend | null = null;
  /** The SDK clients `putStream` and `getSignedUploadUrl` share, built on first use. */
  #sdkClients: Promise<S3SdkClients> | null = null;
  readonly #options: S3ProviderOptions;
  readonly #deadline: StorageDeadline;
  readonly #name: string;

  /**
   * @param options - S3 connection/injection options
   * @param internals - The provider name used in fault messages (`'s3'` or
   *   `'b2'`) and the runtime timer surface; `StoragePlugin` supplies both
   * @throws {RangeError} When `requestTimeoutMs` is out of range
   */
  constructor(
    options?: S3ProviderOptions,
    internals?: { readonly name?: string; readonly timing?: StorageDeadline['timing'] },
  ) {
    this.#options = options === undefined ? { bucket: '' } : readS3ProviderOptions(options);
    const settings = checks.object('internals', internals);
    this.#name = checks.text('name', settings?.name) ?? 's3';
    this.providerType = this.#name === 'b2' ? 'b2' : 's3';
    this.#deadline = {
      timeoutMs: resolveRequestTimeout(this.#options.requestTimeoutMs),
      ...(settings?.timing !== undefined && { timing: settings.timing }),
    };
  }

  /**
   * Runs one client call under the bound and classifies its rejection. The
   * bound covers the whole call, the body read included, and its signal is
   * handed to the client: the adapted client aborts its request and destroys
   * a body still streaming when the bound expires.
   */
  async #call<T>(
    operation: StorageOperation,
    run: (client: IS3Backend, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    this.#assertConnected();
    const client = this.#client!;
    try {
      return await runBounded(this.#deadline, this.#name, operation, (signal) =>
        run(client, signal),
      );
    } catch (error) {
      throw toStorageError(error, this.#name, operation);
    }
  }

  /**
   * Establishes the S3 client — injects the SDK lazily or uses injected client.
   */
  async connect(): Promise<void> {
    if (this.#client !== null) return;
    const injected = this.#options.client;
    if (injected !== undefined) {
      if (!validateAwsS3Client(injected)) {
        throw new Error(
          'Injected S3 client is missing required methods (put, get, delete, head, getSignedUrl, getStream)',
        );
      }
      this.#client = injected;
      return;
    }
    this.#client = adaptAwsS3Module(
      await loadAwsS3Module(),
      this.#options,
      this.#deadline,
      this.#name,
    );
  }

  /**
   * Drops the client, and destroys the upload and signing SDK clients when
   * `putStream` or `getSignedUploadUrl` built them.
   */
  async disconnect(): Promise<void> {
    this.#client = null;
    const clients = this.#sdkClients;
    this.#sdkClients = null;
    if (clients === null) return;
    try {
      const { upload, signing } = await clients;
      upload.destroy();
      signing.destroy();
    } catch {
      // A failed SDK load built no client to destroy.
    }
  }

  /**
   * The SDK clients for streamed uploads and upload signing, built once per
   * connection and reused: each client resolves and caches its credentials,
   * so a client per call would fetch them again on every call.
   */
  #clients(): Promise<S3SdkClients> {
    if (this.#sdkClients === null) {
      const built = loadAwsS3Module().then((sdk) => ({
        sdk,
        upload: new sdk.s3.S3Client(buildS3Config(this.#options)) as unknown as S3Client,
        // The PUT signer has no body bytes. Prevent the SDK from hoisting a
        // checksum of the empty command body into the signed URL.
        signing: new sdk.s3.S3Client({
          ...buildS3Config(this.#options),
          requestChecksumCalculation: 'WHEN_REQUIRED',
        }) as unknown as S3Client,
      }));
      // A failed load is not kept, so the next call loads again.
      built.catch(() => {
        if (this.#sdkClients === built) this.#sdkClients = null;
      });
      this.#sdkClients = built;
    }
    return this.#sdkClients;
  }

  /** Reports readiness. */
  isReady(): boolean {
    return this.#client !== null;
  }

  /**
   * M70c: a `client.head('')`-shaped bucket probe using the existing `head`
   * member. Resolves `true` when the bucket answers, `false` when it does not
   * (or the provider is not connected).
   *
   * @returns `true` when the bucket is reachable
   * @since 0.1.0
   */
  async isHealthy(): Promise<boolean> {
    const client = this.#client;
    if (client === null) {
      return false;
    }
    try {
      return await client.head('');
    } catch {
      return false;
    }
  }

  #assertConnected(): void {
    if (this.#client === null) {
      throw new Error('S3Provider is not connected. Call connect() first.');
    }
  }

  /**
   * Stores an object in S3, recording any content type and user metadata on the
   * object itself — which is what makes a presigned URL render in a browser
   * instead of downloading as `application/octet-stream`.
   *
   * @param path - Object key
   * @param data - Object bytes
   * @param options - Object attributes to record with the bytes
   */
  async put(path: string, data: Uint8Array, options?: PutObjectOptions): Promise<void> {
    // Checked here too: the provider is exported and can be used directly.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) throw refusal;
    assertStorableContentType(options?.contentType);
    assertStorableMetadata(options?.metadata);

    await this.#call('put', (client, signal) => client.put(path, data, options, signal));
  }

  /**
   * Retrieves an object from S3; `null` when absent.
   *
   * @param path - Object key
   * @returns The object bytes, or `null`
   */
  get(path: string): Promise<Uint8Array | null> {
    // Checked here too: the provider is exported and can be used directly.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) return Promise.reject(refusal);

    return this.#call('get', (client, signal) => client.get(path, signal));
  }

  /**
   * Deletes an object from S3. S3's `DeleteObject` answers alike whether or
   * not the key existed, so this method checks with `HEAD` first and resolves
   * `false` for an absent key, the answer every provider gives. A `403` on that
   * check, whatever its cause (a credential without `s3:ListBucket` gets one
   * for a missing key), leaves presence unknown, so the delete goes ahead: it
   * resolves `true` when it succeeds and rejects when it fails. Any other
   * `HEAD` failure rejects.
   *
   * @param path - Object key
   * @returns `false` only when the `HEAD` check showed no object was there;
   *   `true` when the delete succeeded otherwise, including a missing key under
   *   a credential without `s3:ListBucket` (grant it for exact answers)
   */
  async delete(path: string): Promise<boolean> {
    // Checked here too: the provider is exported and can be used directly.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) throw refusal;

    // Presence is a read of its own: its timeout is a 503 (nothing was sent).
    // A 403 there means the credential may not see absent keys (HeadObject
    // without `s3:ListBucket`), so presence is unknown and the delete goes on.
    let present: boolean;
    try {
      present = await this.#call('exists', (client, signal) => client.head(path, signal));
    } catch (error) {
      if (!(error instanceof Error) || answeredStatus(error.cause) !== 403) throw error;
      present = true;
    }
    if (!present) return false;
    return this.#call('delete', (client, signal) => client.delete(path, signal));
  }

  /**
   * Reports whether an object exists in S3: `false` only when S3 answers
   * not-found; an outage or a refused credential rejects.
   *
   * @param path - Object key
   * @returns `true` if present
   */
  exists(path: string): Promise<boolean> {
    // Checked here too: the provider is exported and can be used directly.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) return Promise.reject(refusal);

    return this.#call('exists', (client, signal) => client.head(path, signal));
  }

  /**
   * Creates a presigned GET URL for an S3 object.
   *
   * @param path - Object key
   * @param options - Expiry in seconds
   * @returns The presigned URL
   * @throws {RangeError} (as a rejection) When `expiresIn` is not a whole number of at least 1,
   * or is above 604800 (seven days)
   */
  async getSignedUrl(
    path: string,
    options: { expiresIn: number; downloadName?: string },
  ): Promise<string> {
    // Checked here too: the provider is exported and can be used directly.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) throw refusal;
    if (options.downloadName !== undefined) assertDownloadName(options.downloadName);
    const expiresIn = readSignedExpiry(options, MAX_SIGNED_EXPIRY);

    return await this.#call('getSignedUrl', (client) =>
      client.getSignedUrl(path, expiresIn, options.downloadName),
    );
  }

  /**
   * Native stream download — zero-copy from S3. The bound covers obtaining
   * the stream; for the SDK's node-shaped body it also bounds each wait for
   * the next chunk after that (the time the consumer takes between reads
   * does not count). The web-stream shapes an injected backend may return
   * are handed over unbounded.
   *
   * @param path - Object key
   * @returns A `ReadableStream`, or `null` if absent
   */
  getStream(path: string): Promise<ReadableStream<Uint8Array> | null> {
    // Checked here too: the provider is exported and can be used directly.
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) return Promise.reject(refusal);

    return this.#call('getStream', (client, signal) => client.getStream(path, signal));
  }

  /**
   * Reports an object's details, or `null` when absent. An injected backend
   * without a `stat` member is refused before any call.
   *
   * @param path - Object key
   * @returns The object's details, or `null`
   * @since 0.15.0
   */
  async stat(path: string): Promise<StorageObjectDetails | null> {
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) throw refusal;
    this.#assertConnected();
    if (typeof this.#client!.stat !== 'function') {
      throw new StorageOperationUnsupportedError(this.providerType, 'stat');
    }
    return await this.#call('stat', (client, signal) => client.stat!(path, signal));
  }

  /**
   * Lists one page of objects in key order. An injected backend without a
   * `list` member is refused before any call.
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
    if (typeof this.#client!.list !== 'function') {
      throw new StorageOperationUnsupportedError(this.providerType, 'list');
    }
    const validated: ListObjectsOptions = {
      limit,
      ...(options?.prefix === undefined ? {} : { prefix: options.prefix }),
      ...(options?.cursor === undefined ? {} : { cursor: options.cursor }),
    };
    try {
      return await this.#call('list', (client, signal) => client.list!(validated, signal));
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
   * past the size; an injected backend without a `getRange` member is
   * refused before any call.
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
    if (typeof this.#client!.getRange !== 'function') {
      throw new StorageOperationUnsupportedError(this.providerType, 'getRange');
    }
    try {
      return await this.#call('getRange', (client, signal) =>
        client.getRange!(path, range, signal),
      );
    } catch (error) {
      // `#call` masks the backend's answer, so a `416` the backend raised
      // (a `start` at or past the size) is unwrapped from the cause: it is
      // the range that is unsatisfiable, not a backend fault.
      if (error instanceof Error && httpStatusHintOf(error.cause)?.status === 416) {
        throw error.cause;
      }
      throw error;
    }
  }

  /**
   * Copies an object, keeping content type and metadata and replacing the
   * target. Copying onto itself checks that the object exists and changes
   * nothing. One S3 call copies at most 5 GB and rejects above it. An
   * injected backend without a `copy` member is refused before any call.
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
    if (typeof this.#client!.copy !== 'function') {
      throw new StorageOperationUnsupportedError(this.providerType, 'copy');
    }
    if (from === to) return await this.exists(from);
    return await this.#call('copy', (client, signal) => client.copy!(from, to, signal));
  }

  /**
   * Moves an object: copies it, then deletes the source, under one bound.
   * Moving onto itself checks that the object exists and never deletes it.
   * One S3 call copies at most 5 GB and rejects above it. If the delete fails, this
   * rejects and both objects exist: with that error, or with
   * `BackendOutcomeUnknownError` for an outage. An
   * injected backend without a `copy` member is refused before any call.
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
    if (typeof this.#client!.copy !== 'function') {
      throw new StorageOperationUnsupportedError(this.providerType, 'move');
    }
    if (from === to) return await this.exists(from);
    return await this.#call('move', async (client, signal) => {
      if (!(await client.copy!(from, to, signal))) return false;
      await removeMovedSource(signal, this.providerType, () => client.delete(from, signal));
      return true;
    });
  }

  /**
   * Creates a signed browser upload. An injected backend must supply its
   * own upload signer.
   *
   * @since 0.14.0
   */
  async getSignedUploadUrl(path: string, options: SignedUploadUrlOptions): Promise<SignedUpload> {
    const refusal = signedUploadKeyRefusal(path);
    if (refusal !== undefined) throw refusal;
    assertUploadSigningOptions(options);
    if (this.providerType === 'b2' && options.maxBytes !== undefined) {
      throw new StorageOperationUnsupportedError('b2', 'getSignedUploadUrl maxBytes');
    }
    if (
      options.maxBytes !== undefined &&
      (!Number.isInteger(options.maxBytes) || options.maxBytes < 1)
    ) {
      throw new RangeError(
        `maxBytes must be a whole number of at least 1; received ${describeValueKind(options.maxBytes)}`,
      );
    }
    this.#assertConnected();
    const injected = this.#options.client;
    if (injected !== undefined) {
      const sign = injected.getSignedUploadUrl;
      if (typeof sign !== 'function') {
        throw new StorageOperationUnsupportedError(this.providerType, 'getSignedUploadUrl');
      }
      return await this.#sign(() => sign.call(injected, path, options));
    }
    const { sdk: signing, signing: client } = await this.#clients();
    if (options.maxBytes === undefined) {
      const url = await this.#sign(() =>
        signing.presigner.getSignedUrl(
          client,
          new signing.s3.PutObjectCommand({
            Bucket: this.#options.bucket,
            Key: path,
            ...(options.contentType === undefined ? {} : { ContentType: options.contentType }),
          }),
          {
            expiresIn: options.expiresIn,
            ...(options.contentType === undefined
              ? {}
              : { signableHeaders: new Set(['content-type']) }),
          },
        ),
      );
      return {
        url,
        method: 'PUT',
        headers: options.contentType === undefined ? {} : { 'content-type': options.contentType },
      };
    }
    const { createPresignedPost } = await loadPostSigner();
    const maxBytes = options.maxBytes;
    const contentType = options.contentType;
    // The POST peer can resolve its own SDK minor, whose private S3Client
    // fields make the two public client types nominally incompatible.
    const postClient = client as unknown as Parameters<typeof createPresignedPost>[0];
    const post = await this.#sign(() =>
      createPresignedPost(postClient, {
        Bucket: this.#options.bucket,
        Key: path,
        Expires: options.expiresIn,
        Conditions: [
          ['content-length-range', 0, maxBytes],
          ...(contentType === undefined
            ? []
            : [['eq', '$Content-Type', contentType] satisfies ['eq', string, string]]),
        ],
        ...(options.contentType === undefined
          ? {}
          : { Fields: { 'Content-Type': options.contentType } }),
      }),
    );
    return { url: post.url, method: 'POST', headers: {}, fields: post.fields };
  }

  /**
   * Removes the parts of a failed multipart upload, under the provider's
   * bound. A failure here is ignored: the transfer's error is what the caller
   * gets, and a bucket lifecycle rule collects anything left.
   */
  async #abortMultipart(
    s3: AwsSdkModule,
    client: S3Client,
    path: string,
    uploadId: string | undefined,
  ): Promise<void> {
    const Command = s3.AbortMultipartUploadCommand;
    if (uploadId === undefined || Command === undefined) return;
    const command = new Command({ Bucket: this.#options.bucket, Key: path, UploadId: uploadId });
    await runBounded(this.#deadline, this.#name, 'delete', (abortSignal) =>
      (client as unknown as InstanceType<AwsSdkModule['S3Client']>).send(command, { abortSignal }),
    ).catch(() => {});
  }

  async #sign<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await runBounded(this.#deadline, this.#name, 'getSignedUrl', run);
    } catch (error) {
      throw toStorageError(error, this.#name, 'getSignedUrl');
    }
  }

  /**
   * Uploads through the AWS multipart helper and aborts a multipart attempt
   * when it rejects, so the helper sends AbortMultipartUpload when applicable.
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
    assertStorableMetadata(options?.metadata);
    this.#assertConnected();
    const injected = this.#options.client;
    if (injected !== undefined) {
      const put = injected.putStream;
      if (typeof put !== 'function') {
        throw new StorageOperationUnsupportedError(this.providerType, 'putStream');
      }
      const watchdog = createUploadWatchdog(this.#deadline, this.#name);
      const source = idleUploadBody(body, this.#deadline, this.#name, watchdog);
      try {
        await Promise.race([put.call(injected, path, source.stream, options), watchdog.expired]);
      } catch (error) {
        // Errors the stream the backend may still be reading, so it never
        // reads an end of body and commits a truncated object.
        source.stop(error);
        throw uploadFailure(error, source, this.#name);
      } finally {
        watchdog.stop();
        source.stop();
      }
      return;
    }
    let sdk: AwsStorageSdkModule;
    let shared: S3Client;
    let Upload: Awaited<ReturnType<typeof loadMultipartUploader>>['Upload'];
    try {
      ({ sdk, upload: shared } = await this.#clients());
      ({ Upload } = await loadMultipartUploader());
    } catch (error) {
      // Nothing will read the body: release it. Not awaited: an
      // application's cancel hook need not settle.
      void body.cancel(error).catch(() => {});
      throw error;
    }
    // No progress for the bound, neither a chunk read nor a part sent, aborts:
    // the S3 client itself has no request timeout.
    const watchdog = createUploadWatchdog(this.#deadline, this.#name);
    const source = idleUploadBody(body, this.#deadline, this.#name, watchdog);
    // `Upload.abort()` stops the transfer, but `done()` does not wait for the
    // helper's own AbortMultipartUpload. The shared client is wrapped per
    // upload to record this upload's id and send that abort here. `Upload`
    // reads only `send` and `config` from its client.
    //
    // Every request the helper sends also carries this upload's own signal:
    // the helper sends a one-part body's PutObject with no signal at all, so
    // without it a stalled PUT would keep its connection after the upload
    // has failed.
    let uploadId: string | undefined;
    const transfer = new AbortController();
    const send = shared.send.bind(shared) as (
      command: unknown,
      options?: unknown,
    ) => Promise<unknown>;
    const client = {
      config: shared.config,
      send: async (command: unknown, sendOptions?: unknown): Promise<unknown> => {
        const output = await send(command, withUploadSignal(sendOptions, transfer.signal));
        const id = (output as { UploadId?: unknown } | undefined)?.UploadId;
        if (uploadId === undefined && typeof id === 'string') uploadId = id;
        return output;
      },
    } as unknown as S3Client;
    try {
      const upload = new Upload({
        client,
        params: {
          Bucket: this.#options.bucket,
          Key: path,
          Body: source.stream,
          ...(options?.contentType === undefined ? {} : { ContentType: options.contentType }),
          ...(options?.metadata === undefined ? {} : { Metadata: options.metadata }),
        },
        leavePartsOnError: false,
      });
      upload.on('httpUploadProgress', () => watchdog.progress());
      try {
        await Promise.race([upload.done(), watchdog.expired]);
      } catch (error) {
        transfer.abort(error);
        // A cleanup failure must never replace the transfer failure.
        await upload.abort().catch(() => {});
        source.stop(error);
        await this.#abortMultipart(sdk.s3, shared, path, uploadId);
        throw error;
      }
    } catch (error) {
      throw uploadFailure(error, source, this.#name);
    } finally {
      watchdog.stop();
      source.stop();
    }
  }
}

/**
 * Adds an upload's own abort signal to the options one SDK `send` call
 * receives, keeping any signal the caller already passed: either aborting
 * cancels the request.
 *
 * @param sendOptions - The options the multipart helper passed, if any
 * @param signal - The upload's own signal
 * @returns The options to send with
 */
export function withUploadSignal(
  sendOptions: unknown,
  signal: AbortSignal,
): { readonly abortSignal: AbortSignal } {
  const given =
    typeof sendOptions === 'object' && sendOptions !== null
      ? (sendOptions as { readonly abortSignal?: unknown })
      : {};
  const own = given.abortSignal;
  return {
    ...given,
    abortSignal: own instanceof AbortSignal ? AbortSignal.any([own, signal]) : signal,
  };
}

/** Loads the optional signing helpers with M113d-compatible guards. */
async function loadPostSigner(): Promise<typeof import('@aws-sdk/s3-presigned-post')> {
  try {
    return await import('@aws-sdk/s3-presigned-post');
  } catch (error) {
    throw new OptionalDependencyUnavailableError('@aws-sdk/s3-presigned-post', {
      requiredBy: '@setu-ts/storage-plugin',
      cause: error,
    });
  }
}

/** Loads the optional multipart helper with an M113d-compatible guard. */
async function loadMultipartUploader(): Promise<typeof import('@aws-sdk/lib-storage')> {
  try {
    return await import('@aws-sdk/lib-storage');
  } catch (error) {
    throw new OptionalDependencyUnavailableError('@aws-sdk/lib-storage', {
      requiredBy: '@setu-ts/storage-plugin',
      cause: error,
    });
  }
}

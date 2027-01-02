/**
 * `R2Storage` — the committed {@linkcode IStorage} over an R2 bucket binding.
 *
 * @module
 */

import { withHttpStatusHint } from '@setu-ts/common';
import type {
  ByteRange,
  IStorage,
  ListObjectsOptions,
  ListObjectsResult,
  PutObjectOptions,
  SignedUpload,
  SignedUploadUrlOptions,
  SignedUrlOptions,
  StorageObjectDetails,
} from '@setu-ts/common';
import {
  assertStorageKey,
  storageKeyRefusal,
  optionChecks,
  StorageObjectNotFoundError,
  StorageOperationUnsupportedError,
} from '@setu-ts/common';
import type { IR2Bucket, R2PutOptions } from '../bindings/facades.ts';
import {
  assertR2ByteRange,
  encodeR2ListCursor,
  requireR2Operations,
  resolveR2RangeEnd,
  validateR2ListOptions,
} from './r2-operations.ts';
import type { R2OperationsBucket } from './r2-operations.ts';
import { CloudflareUnsupportedError } from '../errors.ts';

const r2Checks = optionChecks('cloudflare-plugin');

/**
 * Reads the prefix applied to R2 keys. An empty prefix is no prefix.
 *
 * @param prefix - The option as given
 * @param name - The option's name, for the message
 * @returns The prefix, or `undefined` for none
 * @throws {TypeError} When it is not text
 * @since 0.15.0
 * @internal
 */
export function readR2Prefix(prefix: unknown, name = 'prefix'): string | undefined {
  return prefix === '' ? undefined : r2Checks.text(name, prefix);
}

/**
 * Options for {@linkcode R2Storage}.
 *
 * @since 0.2.0
 */
export interface R2StorageOptions {
  /** Prefix applied to every object key, so one bucket can host several uses. */
  readonly prefix?: string;
}

/**
 * Object storage backed by Cloudflare R2.
 *
 * `getStream` is implemented, so a download can be piped straight to the
 * response through `IResponse.stream()` without buffering the object.
 *
 * `getSignedUrl` **rejects**: the R2 Workers binding exposes no presigned-URL
 * capability at all. Serving an object through a Worker route, or fronting the
 * bucket with a custom domain, are the available alternatives, and the error
 * says so. The refusal is a rejection rather than a synchronous throw, because
 * the method is typed `Promise<string>` and a throw escaping before the promise
 * exists is invisible to a caller using `.catch()`.
 *
 * @since 0.2.0
 */
export class R2Storage implements IStorage {
  readonly #bucket: IR2Bucket;
  readonly #prefix: string | undefined;

  /**
   * @param bucket - The R2 bucket binding
   * @param options - Key prefix
   */
  constructor(bucket: IR2Bucket, options?: R2StorageOptions) {
    const config = r2Checks.object('options', options);
    this.#bucket = bucket;
    this.#prefix = readR2Prefix(config?.prefix);
  }

  /**
   * Writes an object, translating {@linkcode PutObjectOptions} into R2's own
   * spelling: the content type lives under `httpMetadata`, user metadata under
   * `customMetadata`. Without this every object was served as
   * `application/octet-stream` (X8-6).
   *
   * @param path - The object path
   * @param data - The object bytes
   * @param options - Object attributes to record with the bytes
   */
  async put(path: string, data: Uint8Array, options?: PutObjectOptions): Promise<void> {
    await this.#bucket.put(this.#key(path), data, r2PutOptions(options));
  }

  async get(path: string): Promise<Uint8Array> {
    const object = await this.#bucket.get(this.#key(path));
    if (object === null) {
      throw new StorageObjectNotFoundError(path);
    }
    return new Uint8Array(await object.arrayBuffer());
  }

  /**
   * Streams an object without buffering it.
   *
   * @param path - The object path
   * @returns The object body as a stream
   * @throws {StorageObjectNotFoundError} When the object does not exist (served as 404)
   */
  async getStream(path: string): Promise<ReadableStream<Uint8Array>> {
    const object = await this.#bucket.get(this.#key(path));
    if (object === null) {
      throw new StorageObjectNotFoundError(path);
    }
    return object.body;
  }

  async delete(path: string): Promise<boolean> {
    // R2's delete returns void and succeeds whether or not the object existed,
    // so presence is read first to honor the committed Promise<boolean>. That
    // is one extra round trip per delete, and it is the price of an honest
    // return value.
    const key = this.#key(path);
    const existed = (await this.#bucket.head(key)) !== null;
    await this.#bucket.delete(key);
    return existed;
  }

  async exists(path: string): Promise<boolean> {
    return (await this.#bucket.head(this.#key(path))) !== null;
  }

  /**
   * Always refuses — R2 bindings cannot presign.
   *
   * The refusal is a REJECTION, never a synchronous throw: see the class doc.
   *
   * The unused `_options` is kept, not deleted. Dropping it would narrow the
   * exported class below {@linkcode IStorage}, so a consumer holding an
   * `R2Storage` directly could no longer pass {@linkcode SignedUrlOptions} —
   * the interface still declares it. An underscore is the sanctioned way to
   * mark a parameter a contract requires and an implementation cannot use.
   *
   * @param path - The object path, named in the error
   * @param _options - Required by the contract; no counterpart on the binding
   * @returns A rejected promise
   * @throws {CloudflareUnsupportedError} Always, as a rejection
   */
  getSignedUrl(path: string, _options: SignedUrlOptions): Promise<string> {
    return Promise.reject(
      storageKeyRefusal(path) ??
        new CloudflareUnsupportedError(
          `R2 bindings cannot produce a presigned URL for '${path}'. The Workers R2 API ` +
            'has no presign operation. Serve the object through a Worker route (using ' +
            'getStream for a zero-copy download), or put a custom domain in front of the ' +
            'bucket and authorize at the edge.',
        ),
    );
  }

  /** R2 bindings have no presign operation. @since 0.14.0 */
  // eslint-disable-next-line require-await -- this unsupported operation rejects through its promise.
  async getSignedUploadUrl(path: string, options: SignedUploadUrlOptions): Promise<SignedUpload> {
    const refusal = storageKeyRefusal(path);
    if (refusal !== undefined) throw refusal;
    assertStorableContentType(options?.contentType);
    throw new StorageOperationUnsupportedError('r2', 'getSignedUploadUrl');
  }

  /**
   * Streams directly into R2. Workers needs to know the length of the stream:
   * `ctx.request.bodyStream()` has it when the request declares a
   * `Content-Length`, and for any other stream `options.contentLength` gives it.
   *
   * @param path - The object path
   * @param body - The bytes to store
   * @param options - Object attributes, and the stream's length when the platform does not know it
   * @throws {StorageOperationUnsupportedError} When the length is not known; nothing is stored
   * @throws {TypeError} When `contentLength` is not a whole number from 0, or the stream gives
   *   another number of bytes
   * @since 0.14.0
   */
  async putStream(
    path: string,
    body: ReadableStream<Uint8Array>,
    options?: PutObjectOptions,
  ): Promise<void> {
    const key = this.#key(path);
    if (options === null) throw new TypeError('putStream options cannot be null');
    const putOptions = r2PutOptions(options);
    const sized = await withLength(body, options?.contentLength);
    // The facade covers buffered puts. The Workers binding also accepts a
    // stream and is the only place that can see its internal length.
    const put = this.#bucket.put as IR2Bucket['put'] &
      ((
        key: string,
        value: ReadableStream<Uint8Array>,
        options: R2PutOptions,
      ) => ReturnType<IR2Bucket['put']>);
    try {
      await put.call(this.#bucket, key, sized, putOptions);
    } catch (error) {
      if (
        error instanceof TypeError &&
        error.message.includes('readable stream must have a known length')
      ) {
        throw new StorageOperationUnsupportedError('r2', 'putStream unknown length');
      }
      throw error;
    }
  }

  /**
   * Reports an object's size, modification time, content type and metadata
   * from a `head`: `lastModified` is the object's `uploaded`, `contentType`
   * is `httpMetadata.contentType`, and metadata names are in lower case.
   *
   * @param path - The object path
   * @returns The object's details, keyed by the path as given
   * @throws {StorageObjectNotFoundError} When the object does not exist (served as 404)
   * @throws {StorageOperationUnsupportedError} When the bucket has no `head`
   * @since 0.15.0
   */
  async stat(path: string): Promise<StorageObjectDetails> {
    const key = this.#key(path);
    const bucket = requireR2Operations(this.#bucket, ['head'], 'stat');
    const object = await bucket.head(key);
    if (object === null) throw new StorageObjectNotFoundError(path);
    return {
      key: path,
      size: object.size,
      ...(object.uploaded === undefined ? {} : { lastModified: object.uploaded }),
      ...(object.httpMetadata?.contentType === undefined
        ? {}
        : { contentType: object.httpMetadata.contentType }),
      metadata: Object.fromEntries(
        Object.entries(object.customMetadata ?? {}).map(([name, value]) => [
          name.toLowerCase(),
          value,
        ]),
      ),
    };
  }

  /**
   * Lists one page of objects in key order, asking `list` with the
   * configured prefix added to the asked one and stripping it from every
   * key handed back. R2's own cursor is not used: the cursor handed back
   * carries only the asked prefix and the last key of the page, and is
   * returned only when R2 says the listing is `truncated`.
   *
   * @param options - Prefix, page size and cursor
   * @returns One page, with a cursor when more pages follow
   * @throws {Error} With a `400` status hint for a refused prefix or cursor
   * @throws {RangeError} For a refused limit
   * @throws {StorageOperationUnsupportedError} When the bucket has no `list`
   * @since 0.15.0
   */
  async list(options?: ListObjectsOptions): Promise<ListObjectsResult> {
    const validated = validateR2ListOptions(options);
    const bucket = requireR2Operations(this.#bucket, ['list'], 'list');
    const configured = this.#prefix ?? '';
    const result = await bucket.list({
      ...(configured + (validated.prefix ?? '') === ''
        ? {}
        : { prefix: `${configured}${validated.prefix ?? ''}` }),
      limit: validated.limit,
      ...(validated.startAfter === undefined
        ? {}
        : { startAfter: `${configured}${validated.startAfter}` }),
    });
    const objects = result.objects.map((object) => ({
      key: object.key.slice(configured.length),
      size: object.size,
      ...(object.uploaded === undefined ? {} : { lastModified: object.uploaded }),
    }));
    if (!result.truncated || objects.length === 0) return { objects };
    return {
      objects,
      cursor: encodeR2ListCursor(validated.prefix, objects[objects.length - 1]!.key),
    };
  }

  /**
   * Streams only the given byte range of an object: the range is checked,
   * `head` reads the size (an `end` past the object is cut to the last
   * byte, a `start` at or past the size is `416`), and `get` is asked for
   * exactly that range, whose body is handed over.
   *
   * @param path - The object path
   * @param range - Inclusive byte range
   * @returns A stream of the ranged bytes
   * @throws {StorageObjectNotFoundError} When the object does not exist (served as 404)
   * @throws {RangeError} When the range shape is not valid
   * @throws {Error} With a `416` status hint when `start` is at or past the size
   * @throws {StorageOperationUnsupportedError} When the bucket has no `head` or `get`
   * @since 0.15.0
   */
  async getRange(path: string, range: ByteRange): Promise<ReadableStream<Uint8Array>> {
    const key = this.#key(path);
    const checked = assertR2ByteRange(range);
    const bucket = requireR2Operations(this.#bucket, ['head', 'get'], 'getRange');
    const head = await bucket.head(key);
    if (head === null) throw new StorageObjectNotFoundError(path);
    const end = resolveR2RangeEnd(checked, head.size);
    const object = await bucket.get(key, {
      range: { offset: checked.start, length: end - checked.start + 1 },
    });
    if (object === null) throw new StorageObjectNotFoundError(path);
    return object.body;
  }

  /**
   * Copies an object, keeping its content type, its whole `httpMetadata`
   * and `customMetadata`, and its `storageClass` when it has one, by
   * reading the source with `get` and `put`ing its body to the target.
   * That is one R2 write of a single object, so an object of at most
   * 5 GiB can be copied this way. Copying onto itself checks that it
   * exists and changes nothing.
   *
   * @param from - Source object path
   * @param to - Target object path
   * @throws {StorageObjectNotFoundError} When the source does not exist (served as 404)
   * @throws {StorageOperationUnsupportedError} When the bucket has no `get` or `put`
   * @since 0.15.0
   */
  async copy(from: string, to: string): Promise<void> {
    const fromKey = this.#key(from);
    const toKey = this.#key(to);
    const bucket = requireR2Operations(this.#bucket, ['get', 'put'], 'copy');
    if (from === to) {
      if (!(await this.exists(from))) throw new StorageObjectNotFoundError(from);
      return;
    }
    await this.#copyKeys(bucket, fromKey, toKey, from);
  }

  /**
   * Moves an object, removing the source: a copy, then a `delete` of the
   * source. When the copy succeeds but the delete fails, the call rejects
   * with that error and both objects exist. That is one R2 write of a
   * single object, so an object of at most 5 GiB can be moved this way.
   * Moving onto itself checks that it exists and deletes nothing.
   *
   * @param from - Source object path
   * @param to - Target object path
   * @throws {StorageObjectNotFoundError} When the source does not exist (served as 404)
   * @throws {StorageOperationUnsupportedError} When the bucket has no `get`, `put` or `delete`
   * @since 0.15.0
   */
  async move(from: string, to: string): Promise<void> {
    const fromKey = this.#key(from);
    const toKey = this.#key(to);
    const bucket = requireR2Operations(this.#bucket, ['get', 'put', 'delete'], 'move');
    if (from === to) {
      if (!(await this.exists(from))) throw new StorageObjectNotFoundError(from);
      return;
    }
    await this.#copyKeys(bucket, fromKey, toKey, from);
    await bucket.delete(fromKey);
  }

  /** Checks the object path and applies the configured prefix. */
  #key(path: string): string {
    assertStorageKey(path);
    return this.#prefix === undefined ? path : `${this.#prefix}${path}`;
  }

  /**
   * Copies one prefixed key to another: `get` the source and `put` its
   * body to the target with the source's whole `httpMetadata` and
   * `customMetadata`, and its `storageClass` when it has one. When the
   * `put` fails the body is cancelled and the `put`'s error is the one
   * that rejects.
   *
   * @param bucket - The operations binding
   * @param fromKey - The prefixed source key
   * @param toKey - The prefixed target key
   * @param from - The source path as given, named in the not-found error
   * @throws {StorageObjectNotFoundError} When the source does not exist
   */
  async #copyKeys(
    bucket: R2OperationsBucket,
    fromKey: string,
    toKey: string,
    from: string,
  ): Promise<void> {
    const source = await bucket.get(fromKey);
    if (source === null) throw new StorageObjectNotFoundError(from);
    try {
      await bucket.put(toKey, source.body, {
        ...(source.httpMetadata === undefined ? {} : { httpMetadata: source.httpMetadata }),
        ...(source.customMetadata === undefined ? {} : { customMetadata: source.customMetadata }),
        ...(source.storageClass === undefined ? {} : { storageClass: source.storageClass }),
      });
    } catch (error) {
      // Not awaited: the put's error must reject whatever the body does.
      source.body.cancel().catch(() => {});
      throw error;
    }
  }
}

/**
 * Gives a stream the length the caller names, through the platform's `FixedLengthStream`.
 *
 * The stream is read here rather than piped: workerd refuses to pipe one
 * `FixedLengthStream` into another, and a request body that declares its length
 * is one already. The bytes that complete the length wait for the end of the
 * stream, because R2 stores the object as soon as it has them all, and a stream
 * that is longer must store nothing.
 */
async function withLength(
  body: ReadableStream<Uint8Array>,
  length: number | undefined,
): Promise<ReadableStream<Uint8Array>> {
  if (length === undefined) return body;
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new TypeError(
      "cloudflare-plugin: 'contentLength' must be a whole number of bytes from 0",
    );
  }
  const { FixedLengthStream } = globalThis as {
    readonly FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array>;
  };
  if (FixedLengthStream === undefined) return body;
  const reader = body.getReader();
  let received = 0;
  let last: Uint8Array | undefined;
  // The next bytes to hand on, or `undefined` at the end of the stream.
  const next = async (): Promise<Uint8Array | undefined> => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        const held = last;
        last = undefined;
        return held;
      }
      if (value.byteLength === 0) continue;
      received += value.byteLength;
      if (received > length) {
        const error = new TypeError(
          "cloudflare-plugin: the stream holds more bytes than 'contentLength'",
        );
        await reader.cancel(error).catch(() => undefined);
        throw error;
      }
      if (received < length) return value;
      last = value;
    }
  };
  // With a length of 0, R2 has every byte before the stream is read at all.
  if (length === 0) await next();
  const source = new ReadableStream<Uint8Array>({
    async pull(controller): Promise<void> {
      const bytes = await next();
      if (bytes === undefined) controller.close();
      else controller.enqueue(bytes);
    },
    cancel: (reason: unknown): Promise<void> => reader.cancel(reason),
  });
  return source.pipeThrough(new FixedLengthStream(length));
}

function assertStorableContentType(value: string | undefined): void {
  if (
    typeof value !== 'string' ||
    (!/[^\u0020-\u007E]/u.test(value) && !value.startsWith(' ') && !value.endsWith(' '))
  )
    return;
  throw withHttpStatusHint(new Error('storage-plugin: contentType is not storable'), {
    status: 400,
    title: 'Bad Request',
    detail: 'Content type may contain only printable ASCII and cannot start or end with a space.',
  });
}

function r2PutOptions(options: PutObjectOptions | undefined): R2PutOptions {
  const contentType = options?.contentType;
  assertStorableContentType(contentType);
  return {
    ...(contentType === undefined ? {} : { httpMetadata: { contentType } }),
    ...(options?.metadata === undefined ? {} : { customMetadata: options.metadata }),
  };
}

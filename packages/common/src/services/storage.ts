/**
 * File storage contract, implemented by the StoragePlugin's providers (S3,
 * GCS, local, memory) under `CAPABILITIES.STORAGE`.
 *
 * @module
 */

/**
 * Options accepted when creating a signed URL.
 *
 * @since 0.1.0
 */
export interface SignedUrlOptions {
  /**
   * URL validity in seconds: a whole number, at least 1 and on S3 and B2 at
   * most 604800 (seven days); anything else rejects with a `RangeError`.
   */
  readonly expiresIn: number;
}

/**
 * Object attributes accepted alongside the bytes when storing an object.
 *
 * Without these every stored object is `application/octet-stream`, so a signed
 * URL handed to a browser downloads the object instead of rendering it —
 * defeating the purpose of the feature that produces the URL.
 *
 * Providers differ in what they can persist, and that difference is a fact
 * about the backend rather than a gap: S3, GCS and Azure carry both fields to
 * the stored object, while the memory and local-filesystem providers accept and
 * do not persist them — neither backend has a reader for an object attribute
 * ({@linkcode IStorage.get} returns bytes, the local provider's
 * `getSignedUrl` rejects, and the memory provider's URL is synthetic).
 *
 * @since 0.3.0
 */
export interface PutObjectOptions {
  /**
   * MIME type recorded on the stored object (e.g. `'image/png'`). Omitted
   * leaves the backend's own default, which is `application/octet-stream` on
   * every provider that supports the field.
   */
  readonly contentType?: string;
  /**
   * Arbitrary user metadata recorded alongside the object. Keys and values are
   * passed through to the backend unmodified; backends impose their own limits
   * on size and on which characters a key may contain.
   */
  readonly metadata?: Readonly<Record<string, string>>;
  /**
   * The length in bytes of a stream passed to {@linkcode IStorage.putStream}:
   * a whole number from 0. R2 bindings need it for a stream whose length the
   * platform does not know, and the upload fails when the stream gives another
   * number of bytes. Other providers ignore it.
   *
   * @since 0.15.0
   */
  readonly contentLength?: number;
}

/**
 * Options accepted by {@linkcode IStorage.getSignedUploadUrl}.
 *
 * @since 0.14.0
 */
export interface SignedUploadUrlOptions {
  /**
   * URL validity in seconds: a whole number from 1 to 604800 on S3, B2 and
   * GCS, and a whole number of at least 1 on Azure.
   */
  readonly expiresIn: number;
  /**
   * The only `Content-Type` the upload may carry. Signed into the URL and
   * enforced by S3, B2 and GCS; refused on Azure, whose SAS cannot bound the
   * uploaded type.
   */
  readonly contentType?: string;
  /**
   * Largest upload in bytes, a whole number from 1 up. Enforced by a POST
   * policy with `content-length-range` on S3 and GCS; refused on B2 and Azure.
   */
  readonly maxBytes?: number;
}

/**
 * How a client performs a signed upload: send `method` to `url` with
 * `headers`. A POST upload is a `multipart/form-data` form carrying every entry
 * of `fields` and then the file as the last field, named `file`.
 *
 * @since 0.14.0
 */
export interface SignedUpload {
  /** Where to send the upload. */
  readonly url: string;
  /** `PUT` for a raw body, `POST` for a policy form. */
  readonly method: 'PUT' | 'POST';
  /** Headers the client must send, exactly as given. */
  readonly headers: Readonly<Record<string, string>>;
  /** Form fields for a `POST` upload; absent on `PUT`. */
  readonly fields?: Readonly<Record<string, string>>;
}

/**
 * Object storage abstraction.
 *
 * @example
 * ```typescript
 * const storage = ctx.services.get<IStorage>(CAPABILITIES.STORAGE);
 * await storage.put('uploads/photo.jpg', bytes);
 * const url = await storage.getSignedUrl('uploads/photo.jpg', { expiresIn: 3600 });
 * ```
 * @since 0.1.0
 */
export interface IStorage {
  /**
   * Stores an object.
   *
   * @param path - Object path/key
   * @param data - Object bytes
   * @param options - Object attributes to record with the bytes. Optional, so
   * an existing two-argument call is unchanged; see {@linkcode PutObjectOptions}
   * for which providers persist them.
   */
  put(path: string, data: Uint8Array, options?: PutObjectOptions): Promise<void>;
  /**
   * Retrieves an object.
   *
   * @param path - Object path/key
   * @returns The object bytes
   * @throws {Error} If the object does not exist
   */
  get(path: string): Promise<Uint8Array>;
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
  getSignedUrl(path: string, options: SignedUrlOptions): Promise<string>;
  /**
   * Retrieves an object as a streaming body for zero-copy downloads.
   *
   * Providers that support native streaming (S3, GCS, Azure) return a live
   * stream; others fall back to buffering the entire object into a one-chunk
   * stream via {@linkcode get}.
   *
   * When omitted on the provider, the service wraps {@linkcode get} in a
   * one-chunk `ReadableStream`.  Absent objects throw (mirroring {@linkcode get}).
   *
   * @param path - Object path/key
   * @returns A `ReadableStream` of object bytes
   * @throws {Error} If the object does not exist
   * @since 0.2.0
   */
  getStream?(path: string): Promise<ReadableStream<Uint8Array>>;
  /**
   * Creates a time-limited upload a client sends straight to the backend.
   *
   * Optional on the contract: `StorageService` always implements it and
   * rejects with `StorageOperationUnsupportedError` on a provider or option it
   * cannot honour — memory, local and R2 refuse the method, B2 and Azure refuse
   * `maxBytes`, and Azure refuses `contentType`.
   *
   * @param path - Object path/key, checked like every other key
   * @param options - Validity, content type and size bound
   * @returns How to perform the upload
   * @throws {StorageOperationUnsupportedError} When the provider or an option
   *   is unsupported
   * @since 0.14.0
   */
  getSignedUploadUrl?(path: string, options: SignedUploadUrlOptions): Promise<SignedUpload>;
  /**
   * Stores an object from a stream without buffering it whole: multipart on
   * S3 and B2, a resumable upload on GCS, block upload on Azure, a file stream
   * on local storage and R2's stream `put`. The memory provider buffers.
   *
   * Optional on the contract: `StorageService` always implements it and
   * rejects with `StorageOperationUnsupportedError` when an injected client
   * cannot stream.
   *
   * @param path - Object path/key
   * @param body - The object bytes
   * @param options - Object attributes, as for {@linkcode put}
   * @throws {StorageOperationUnsupportedError} When the provider cannot stream
   * @since 0.14.0
   */
  putStream?(
    path: string,
    body: ReadableStream<Uint8Array>,
    options?: PutObjectOptions,
  ): Promise<void>;
}

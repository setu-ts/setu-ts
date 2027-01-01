# @setu-ts/storage-plugin

File and object storage. Registers an `IStorage` under `CAPABILITIES.STORAGE` (`'storage'`).

Five providers ship: `MemoryProvider` (zero-dependency default), `LocalStorageProvider` (over
`runtime.fs`), `S3Provider`, `GcsProvider`, and `AzureBlobProvider`. Backblaze B2 is a first-class
`'b2'` provider type reusing `S3Provider` over B2's S3-compatible endpoint.

## Installation

```bash
npm install @setu-ts/storage-plugin
# Deno: deno add npm:@setu-ts/storage-plugin
```

```typescript
import { StoragePlugin } from '@setu-ts/storage-plugin';
```

Install the peers for the selected provider when using its built-in lazy loader:

| `provider`            | Optional peer packages                                                                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'s3'`, `'b2'`        | `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner`. Add `@aws-sdk/lib-storage` for `putStream` and `@aws-sdk/s3-presigned-post` for S3 signed uploads with `maxBytes`. |
| `'gcs'`               | `@google-cloud/storage`                                                                                                                                                      |
| `'azure'`             | `@azure/storage-blob`                                                                                                                                                        |
| `'memory'`, `'local'` | none                                                                                                                                                                         |

The `'gcs'` arm supports `@google-cloud/storage` 7.18+ within 7.x (the peer range is `^7.18.0`). It
turns the SDK's own retry off: on 7.22.0 and 8.4.0 a retried download that receives a `502` or `503`
ends the process, and 9.0.0 never settles on the same answer (both measured on Node 24). A fault
therefore answers at once, as a named `503`; retry it in the caller, for example with
`@setu-ts/resilience-plugin`.

The S3 client and request presigner load at startup. A missing peer makes startup reject with
`OptionalDependencyUnavailableError` naming that package. Installing only `@aws-sdk/client-s3` is
insufficient.

With only the S3 client installed, Node startup reports:
`OptionalDependencyUnavailableError: Optional dependency '@aws-sdk/s3-request-presigner' could not be loaded by '@setu-ts/storage-plugin'. Install it where '@setu-ts/storage-plugin' is installed, in the version range that package declares for it — in an npm, Yarn or Bun workspace that is usually the workspace root, not the member — or choose an option that does not need it on this runtime.`

## Usage

In a full-stack starter composition, configure its `storage` arm in `setu.config.ts`. The starter
owns that registration; adding another `app.register(StoragePlugin(...))` can duplicate it. See the
[starter options](https://github.com/setu-ts/setu-ts/blob/main/packages/starters/full-stack-starter/README.md).
The registration below applies when your application owns its plugin list.

```typescript
import { createUploadMiddleware, getUploadedFile, StoragePlugin } from '@setu-ts/storage-plugin';
import { CAPABILITIES, type IStorage } from '@setu-ts/common';

app.register(
  StoragePlugin({
    provider: 's3',
    options: { bucket: 'uploads', region: 'us-east-1' },
  }),
);

const storage = app.services.get<IStorage>(CAPABILITIES.STORAGE);

const bytes = new Uint8Array([137, 80, 78, 71]);
await storage.put('avatars/ada.png', bytes, { contentType: 'image/png' });
const data = await storage.get('avatars/ada.png');
const url = await storage.getSignedUrl('avatars/ada.png', { expiresIn: 3600 });
```

## Uploads

```typescript
import { createUploadMiddleware, getUploadedFile } from '@setu-ts/storage-plugin';
import { CAPABILITIES, type IStorage } from '@setu-ts/common';

const storage = app.services.get<IStorage>(CAPABILITIES.STORAGE);

app.router.post('/upload', {
  middleware: [createUploadMiddleware({ fieldname: 'avatar', maxSize: 5_000_000 })],
  handler: async (ctx) => {
    const file = getUploadedFile(ctx, 'avatar');
    if (!file) return ctx.response.status(400).json({ error: 'No file' });

    // Your own key: `file.filename` is whatever the client sent.
    await storage.put(`avatars/${crypto.randomUUID()}`, file.data, {
      contentType: file.mimeType,
    });
    return ctx.response.json({ ok: true });
  },
});
```

Three things this snippet gets right that an earlier version did not, each of which failed at a
different point:

- **`fieldname` must name the field you read back.** The middleware defaults it to `'file'` and
  FILTERS parts to it, so without this line `getUploadedFile(ctx, 'avatar')` is guaranteed to return
  `undefined`.
- **The option is `maxSize`, not `maxFileSize`** — and the compiler's suggestion for the misspelling
  is `maxFiles`, a file-COUNT cap, so taking it silently changes the meaning.
- **`getUploadedFile` returns `UploadedFile | undefined`**, so it needs the guard before the file is
  read. A field the user left empty is `undefined` too.

`getUploadedFiles(ctx, 'avatar')` returns every file of the field, for an input with `multiple`.

The name, the type and the size in the form are the client's claims. Choose your own key, keep the
original name in your database if you need it, and check the bytes when the real type matters.

Passing `contentType` is what makes a signed URL render the image rather than download it; the field
on `UploadedFile` is `mimeType`.

Size limits answer **413**; a disallowed MIME type answers **415**; a malformed body and too many
files answer **400**. That includes a body the runtime refused before this middleware ran:
`maxBodyBytes` on `RuntimePlugin` rejects the read with a `413`-hinted error, and the middleware
serves that hint rather than reporting a malformed multipart. To take larger files on one route, set
`maxBodyBytes` on that route: it replaces the application's limits there.

An incomplete multipart body with no closing boundary can still reach the handler. Check that the
required file is present before using it.

The multipart parser is implemented in this package — no dependency.

## Options

`StoragePluginOptions` is a union discriminated on `provider`, so each backend's `options` are
checked against that backend's own shape and an unknown key is reported by name. `provider` is
optional only on the memory arm, which is the default. Provider options are checked when
`StoragePlugin` is created; an unknown `provider` is refused there.

| `provider` | `options`                     | Required fields                      |
| ---------- | ----------------------------- | ------------------------------------ |
| omitted    | —                             | —                                    |
| `'memory'` | —                             | —                                    |
| `'local'`  | `LocalStorageProviderOptions` | —                                    |
| `'s3'`     | `S3ProviderOptions`           | `bucket`                             |
| `'b2'`     | `S3ProviderOptions`           | `bucket`, and `region` or `endpoint` |
| `'gcs'`    | `GcsProviderOptions`          | `bucket`                             |
| `'azure'`  | `AzureBlobProviderOptions`    | `containerName`                      |

`'b2'` has no default region: Backblaze regions are named like `us-west-004`, and with only `bucket`
set (and no injected `client`) the plugin refuses to start, naming both options. With `region` the
endpoint is `https://s3.<region>.backblazeb2.com`.

The cloud arms share one bound and take an endpoint:

| Option             | Arms                       | Default                                       | Description                                                                                                                                                                                                                                                                                      |
| ------------------ | -------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `requestTimeoutMs` | `s3`, `b2`, `gcs`, `azure` | `30000`                                       | Bound on each call, the SDK's own retries included. `0` disables it. Raise it for large `put`/`get`; for `getStream` it bounds the first answer and each later wait for a chunk.                                                                                                                 |
| `endpoint`         | `s3`, `b2`                 | AWS                                           | S3-compatible endpoint (MinIO, R2, B2). Requests use path-style addressing.                                                                                                                                                                                                                      |
| `endpoint`         | `gcs`                      | Google                                        | Passed to the SDK as `apiEndpoint`. Refused with `RangeError` while `STORAGE_EMULATOR_HOST` is set (the SDK sends JSON requests to the variable and uploads here); set one or the other. An injected `client` is not checked. Set `endpointAuth: false` with an emulator.                        |
| `endpointAuth`     | `gcs`                      | `true`                                        | Send credentials to a custom `endpoint`. The SDK sends none to one unless told to; set `false` only for an emulator that checks none. With it on, `put` uploads in one multipart request: the SDK's resumable upload sends no credential to a host outside Google's domain (measured on 7.22.0). |
| `endpoint`         | `azure`                    | `https://<accountName>.blob.core.windows.net` | Blob service URL for the `accountName` + `accountKey` form. A `connectionString` carries its own endpoint.                                                                                                                                                                                       |

A `connectionString` is read with the SDK's `BlobServiceClient.fromConnectionString`, so both the
portal form (`DefaultEndpointsProtocol=…;AccountName=…;AccountKey=…`) and Azurite's work. An SDK
`BlobServiceClient` can be passed as `options.client` as it is.

The `'local'` provider is for file systems with `/` paths (Linux, macOS), not for Windows. Its
`LocalStorageProviderOptions` has one optional field:

| Field     | Type     | Default | Description                                                                                                                                                        |
| --------- | -------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rootDir` | `string` | `'.'`   | Root directory objects are written under. It must be **writable** — see [The `local` provider needs write permission](#the-local-provider-needs-write-permission). |

### Upload middleware options

| Option             | Type       | Default   | Description                                                               |
| ------------------ | ---------- | --------- | ------------------------------------------------------------------------- |
| `fieldname`        | `string`   | `'file'`  | Form field to extract. Parts with other names are dropped.                |
| `maxSize`          | `number`   | 10 MB     | Per-file limit. A whole number of at least 1. Exceeding it answers `413`. |
| `maxBodyBytes`     | `number`   | 50 MB     | Ceiling on the body that will be PARSED; see below.                       |
| `allowedMimeTypes` | `string[]` | —         | Allow-list. A disallowed type answers `415`.                              |
| `maxFiles`         | `number`   | unlimited | File-count cap. A whole number of at least 1. Exceeding it answers `400`. |

The effective parse bound is `min(maxSize * 2 + framing, maxBodyBytes)`. It bounds parsing and the
per-part copies the parse makes, **not** the initial read. The body is read lazily by its first
consumer, and `RuntimePlugin({ maxBodyBytes })` bounds that read for every framework body reader
(`bytes()`, `text()`, `json()`, `formData()`); it does not bound `ctx.request.raw.body`, the
undisturbed web `Request` stream, which a handler can read without that bound. Use
`ctx.request.bodyStream({ maxBytes })` for a streamed read with a bound of its own; without
`maxBytes` the `RuntimePlugin` bound applies, and with neither, only Bun's own server limit applies.

## Object metadata

`storage.put(path, data, { contentType, metadata })` records attributes on the stored object.
Backends differ in what they can hold, and that is a property of the backend rather than a gap:

| Provider   | `contentType`                     | `metadata`              |
| ---------- | --------------------------------- | ----------------------- |
| S3 / B2    | `ContentType`                     | `Metadata`              |
| GCS        | `contentType`                     | `metadata`              |
| Azure Blob | `blobHTTPHeaders.blobContentType` | `metadata`              |
| R2         | `httpMetadata.contentType`        | `customMetadata`        |
| Memory     | kept                              | kept                    |
| Local      | accepted, not persisted           | accepted, not persisted |

`stat` reads them back, with metadata names in lower case. Local storage keeps bytes only: `stat`
guesses the type from the file name and gives empty metadata.

With every provider a metadata name may contain only ASCII letters, digits, `-` and `_`, and on
Azure it must be an identifier such as `order_id`. A value is printable ASCII without a space at
either end. Anything else is refused with a `400` that names the rule; encode other text first, for
example with `encodeURIComponent`.

## Lists, details, parts, copies and moves

```typescript
import { CAPABILITIES, type IStorage } from '@setu-ts/common';

const storage = app.services.get<IStorage>(CAPABILITIES.STORAGE);

const { size, lastModified, contentType } = await storage.stat!('reports/may.pdf');

let cursor: string | undefined;
do {
  const page = await storage.list!({
    prefix: 'reports/',
    limit: 100,
    ...(cursor === undefined ? {} : { cursor }),
  });
  for (const object of page.objects) console.log(object.key, object.size);
  cursor = page.cursor;
} while (cursor !== undefined);

const firstKilobyte = await storage.getRange!('reports/may.pdf', { start: 0, end: 1023 });

await storage.copy!('reports/may.pdf', 'archive/may.pdf');
await storage.move!('reports/june-draft.pdf', 'reports/june.pdf');
```

They are optional on `IStorage`, so that a storage of your own may leave them out: call them with
`!` or check first. `StorageService` always has them, and refuses with
`StorageOperationUnsupportedError` when the backend cannot do it. They behave the same on every
backend:

- `stat`, `getRange`, `copy` and `move` of a missing object throw `StorageObjectNotFoundError`
  (`404`).
- `list` returns keys in byte order (Azure may place characters such as emoji elsewhere), `limit`
  from 1 to 1000 (default 1000). A page may hold fewer: go on until `cursor` is absent. Pass
  `cursor` back with the same `prefix`; a changed cursor, or one of another prefix, is a `400`.
- `getRange` counts from 0 and includes `end`. An `end` past the object is cut; a `start` at or past
  its size is a `416`.
- `copy` and `move` replace the target and keep type and metadata. Onto itself they only check that
  the object exists. When a move copied the object but could not remove the source, it rejects and
  both exist.
- One copy handles at most 5 GB on S3 and B2, and 5 GiB on R2.
- Local storage never lists a file whose own name starts with `.setu-upload-` or
  `.setu-write-probe-`. A `list` that reaches a folder the process may not read rejects, so use a
  folder of your own as the root rather than the top of a mounted disk.

## Signed URLs

`expiresIn` is a whole number of seconds, at least 1 and on S3 and B2 at most 604800 (seven days);
anything else rejects with a `RangeError`. `getSignedUrl` semantics differ by provider,
deliberately:

| Provider      | Behaviour                     |
| ------------- | ----------------------------- |
| Memory        | synthetic URL                 |
| Local         | **rejects** — nothing to sign |
| S3 / B2 / GCS | real presigned URL            |
| Azure Blob    | real SAS URL                  |

`downloadName` sets the name a browser saves the file under, on every backend that signs. Any text
without control characters works; quotes and other languages are encoded for the header.

```typescript
import { CAPABILITIES, type IStorage } from '@setu-ts/common';

const storage = app.services.get<IStorage>(CAPABILITIES.STORAGE);

const url = await storage.getSignedUrl('invoices/8f14e45f', {
  expiresIn: 300,
  downloadName: 'Invoice May 2026.pdf',
});
```

Local storage has nothing to sign. For a time-limited link to a local file, sign a route of your own
with `requireSignedUrl()` from `@setu-ts/auth-plugin`, and stream the object there.

A presigned URL serves the object under whatever content type it was stored with, which is why `put`
takes one — see [Object metadata](#object-metadata).

`GcsProvider` and `AzureBlobProvider` read the clock the plugin hands them (`runtime.now()`). A
direct GCS caller that sets `endpoint` without a `client` must pass the runtime environment as the
fourth constructor argument (without it the constructor throws a `RangeError`), so a set
`STORAGE_EMULATOR_HOST` beside `endpoint` is refused; the plugin supplies it automatically. A
provider constructed directly needs `now` as its second argument; without one, `getSignedUrl`
rejects by name (except an Azure client with its own `getSignedUrl`, which needs one only for a
`downloadName`). The Azure SAS URL comes from the SDK's `generateSasUrl`, which encodes the blob
name and uses the client's own host; a client without an account key (a SAS connection string,
managed identity) is refused. GCS signs with the credentials the SDK finds
(`GOOGLE_APPLICATION_CREDENTIALS`).

Use printable ASCII for upload `contentType`, with no leading or trailing space. Invalid text
answers 400 before a write or upload signature is created. The rule applies to `put`, `putStream`
and signed uploads, including Workers R2 storage.

## Signed upload URLs

`getSignedUploadUrl(path, { expiresIn, contentType?, maxBytes? })` returns how a client uploads
straight to the backend as `{ url, method, headers, fields? }`: a `PUT` for a raw body, or a
`multipart/form-data` `POST` carrying every entry of `fields` and then the file as the last field,
named `file`.

| Provider          | With `maxBytes`                                                                                 | `contentType`                                  |
| ----------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| S3                | a presigned POST policy with `content-length-range`; a presigned PUT otherwise                  | signed into the URL                            |
| B2                | refused — presigned PUT only (`StorageOperationUnsupportedError`)                               | signed into the URL                            |
| GCS               | a V4 POST policy with `content-length-range` (policy enforcement not verified against real GCS) | signed, or a policy condition                  |
| Azure             | refused                                                                                         | refused — a SAS cannot bound the uploaded type |
| memory, local, R2 | the whole method is refused                                                                     | the whole method is refused                    |

`expiresIn` is seconds: a whole number from 1 to 604800 on S3, B2 and GCS (SigV4 and GCS V4 allow up
to seven days), a positive whole number on Azure. Anything else is a `RangeError` before the SDK
resolves credentials. `contentType`, when given, is signed and enforced by S3, B2 and GCS; Azure
refuses it, and B2 and Azure refuse `maxBytes`. An S3-shaped arm with a custom endpoint needs
POST-policy support for `maxBytes`. A key containing `${filename}` throws a `RangeError` with a 400
status hint.

For a `POST` upload the browser contract is the form itself — no framework code runs client-side:

```js
const form = new FormData();
for (const [field, value] of Object.entries(upload.fields)) form.append(field, value);
form.append('file', file);
await fetch(upload.url, { method: upload.method, body: form });
```

## Faults, `exists` and `delete`

An outage is an error, never "not there". On every cloud arm:

- `exists` resolves `false` only when the backend answers that the object is absent; `delete`
  resolves `false` only when the provider knows no object was there. S3 and B2 cannot tell from
  their delete answer, so they check with a `HEAD` first; an object removed between that check and
  the delete still resolves `true`. A `403` on that check, whatever its cause, leaves presence
  unknown, so the delete goes ahead: `true` when it succeeds, a rejection when it fails. A
  credential without `s3:ListBucket` gets that `403` for an absent key, so `delete()` resolves
  `true` there; grant `s3:ListBucket` for exact answers. Any other failure rejects. Every provider
  gives the same `delete()` answer, except S3/B2 under such a credential. An S3/B2 `delete` is two
  requests, each under its own `requestTimeoutMs`.
- A key with a `.` or `..` path segment is refused with a `400` by every `StorageService` call, and
  by the S3, B2, GCS and Azure providers used directly: on Azure the SDK resolves `..` in the blob
  URL, so such a key could reach another container. An empty key or one of only `/`, or one that is
  not a string (a `String` object included), is refused the same way. `assertStorageKey` and
  `storageKeyRefusal` are exported by `@setu-ts/common` for a custom provider.
- On local storage a folder is not an object: reading one is a `404` and `exists` is `false`. A key
  with an empty part, such as `a//b` or `a/`, is refused with a `400`. A permission or I/O failure
  rejects.
- A refused connection, a lost connection, an expired `requestTimeoutMs`, or a `500`/`502`/`503`/
  `504` from the backend rejects with `BackendUnavailableError` (`503`) for a read, and for `put`,
  `delete`, `copy` or `move` with `BackendUnavailableError` when the request was refused before it
  was sent or answered `503` on the SDK's only attempt, and `BackendOutcomeUnknownError` (`504`)
  when it may have been applied, including HTTP `500`/`502`/`504` and any refusal after the SDK
  retried, or from an injected client whose attempts are unknown (the AWS SDK records its attempts),
  so an S3 or B2 write refused at connection time answers `504` under the SDK's default retries.
  Once a `move` has copied the object, an outage while it removes the source is always `504`. The
  Azure client the arm builds makes one attempt per call (the SDK's retry is off, as on GCS), so its
  `503` still means not sent; an injected client keeps its own retries. A GCS upload past its bound
  answers `504` and cancels the request that opens its resumable session; an upload already
  streaming its data, and a single-request upload (`resumable: false`), is not cancelled and may
  still finish.
- Anything else — a refused credential, a missing bucket — rejects with an `Error` whose message
  starts `storage-plugin (<provider>): <call> failed:` and ends with the backend's status and code
  when it gave them, so the masked `500` names the backend and the reason in the log.
- `get` and `getStream` of a missing object throw `StorageObjectNotFoundError` (`404`, from
  `@setu-ts/common`); the key is in `message`, never in the response.

| Provider | `exists` of an absent object | `delete` of an absent object |
| -------- | ---------------------------- | ---------------------------- |
| S3 / B2  | `false`                      | `false` (checked first)      |
| GCS      | `false`                      | `false`                      |
| Azure    | `false`                      | `false`                      |
| Memory   | `false`                      | `false`                      |
| Local    | `false`                      | `false`                      |

The Azure client the arm builds makes one attempt per call, so a refused connection answers at once
(an injected `BlobServiceClient` keeps its own retry policy).

A miss reads as `null`/`false` only when the backend names a missing object. S3 `get`/`getStream`
reject a `NoSuchBucket` answer and every Azure call rejects `ContainerNotFound`; a GCS error with
code `ENOENT` (a local file error, such as a missing credential file) rejects too. Two answers
cannot be told apart: an S3 `HEAD` (behind `exists` and `delete`) has no body, so a missing bucket
reads as `NotFound`, and GCS answers `404` for a missing bucket as for a missing object; there
`exists` and `delete` answer `false`. Azure downloads without a body reject unless
`deleted === true`. Injected Azure operations receive `{ abortSignal }`; injected
`IS3Backend.put(path, data, options?, signal?)`, `delete(path, signal?)` and `head(path, signal?)`
receive the deadline signal. A GCS download that outlives its deadline destroys its SDK stream once
the answer has arrived; a failed first streaming read releases an iterator without waiting for
`return()`. Omit a provider's `getStream` for the buffered fallback over `get`; an implemented
`getStream` returning `null` makes the service throw `StorageObjectNotFoundError` with no fallback.

The GCS, Azure and B2/S3 arms were run against local stand-ins (fake-gcs-server, Azurite, MinIO):
upload, download, exists, delete, a signed URL fetched back, an outage and a refused credential. No
live Google, Azure or Backblaze account was used, so behaviour that only the real services have
(signature checks on a GCS URL, Azure's own retry timing) is unproven here.

## The `local` provider needs write permission

`LocalStorageProvider` writes through `runtime.fs`, so on Deno the process must be started with
`--allow-write`. The generated `start` task in a scaffolded project requests
`--allow-net --allow-env --allow-read --allow-sys` and not that, so a project switched to
`provider: 'local'` needs the flag added.

The provider proves the root is writable at `connect()` and refuses to start with the flag named,
rather than letting every upload fail against a health check that reports `up` — a `stat` probe only
proves the root is READABLE.

## Streaming

The optional `getStream?` reads an object as a `ReadableStream<Uint8Array>`, wired through
`IResponse.stream()` for zero-copy downloads.

### Backpressure — per provider

Demand-driven streaming is **not** a property of `getStream?` in general. It holds for `S3Provider`
and is measured there; the other providers reach the object differently: `AzureBlobProvider` reads
as fast as the backend will send regardless of what the consumer is doing, and the memory provider
holds the whole object. `LocalStorageProvider` streams the file from disk.

| Provider                      | Streaming                | Bounded memory for a slow consumer                                                                                 |
| ----------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `S3Provider` (and the B2 arm) | Native, demand-driven    | **Yes** — measured; cancelling releases the upstream connection.                                                   |
| `GcsProvider`                 | Native, pulled           | Not measured — read on demand after the first chunk; cancelling destroys the source and waits for its read to end. |
| `AzureBlobProvider`           | Native, but eager        | **No** — drains eagerly; cancelling releases the upstream stream.                                                  |
| `MemoryProvider`              | None — buffered fallback | **No** — the whole object is already in memory.                                                                    |
| `LocalStorageProvider`        | Native, from disk        | Not measured.                                                                                                      |

`GcsProvider` waits for the first chunk before it answers, so a missing object is `null` and a
refused credential or an outage rejects before a response begins; after that it reads the SDK stream
on demand.

**A download cut short.** On `gcs` and `azure`, a connection lost after the stream was handed back
errors the stream with `BackendUnavailableError`, and rejects `get` with it. On every cloud arm a
wait for the next chunk longer than `requestTimeoutMs` ends the stream the same way; time your code
takes to read does not count. With `requestTimeoutMs: 0`, a GCS answer with a `Content-Length` that
is cut short is never noticed, because the SDK does not report it. A backend you pass in as `client`
on `s3` or `b2` bounds its own streams.

For the Azure and memory providers a large object is resident in memory regardless of how slowly the
client reads; cancelling an Azure download releases the upstream stream but cannot undo the bytes
already drained. Only the S3 path is measured for a large-object relay.

Measured for `S3Provider` against real MinIO: it stays 2-3 MiB ahead of the reader — 3.1 MiB at 1
MiB/s, 1.9-2.5 MiB at 2 MiB/s — and that figure is constant, moving by at most 0.30 MiB over an
eight-second window while delivered bytes grow four-fold. A consumer that stops reading altogether
stops the wire. `test/integration/stream-backpressure-real.test.ts` pins all of that at both rates
against a byte-counting relay in front of the backend. (The same figure was observed once on a 256
MiB object; that is provenance for the size-independence claim, not something the guard re-checks —
it runs against 64 MiB.)

**Process RSS does not measure it.** A large download raises the allocator high-water mark without
retaining anything: forcing GC mid-transfer returns `heapUsed` and `external` to baseline while RSS
stays up, and importing the AWS SDK alone costs ~29 MiB before any object is touched. A generated
`ReadableStream` is therefore not a like-for-like control for an SDK-backed one, and comparing the
two on RSS reports a difference that is mostly the SDK. Count bytes at the socket instead.

## Streaming uploads

`putStream(path, body, options?)` stores a `ReadableStream<Uint8Array>` without buffering the whole
body: a multipart upload on S3 and B2 (aborted on error), a resumable upload on GCS, a block upload
on Azure (4 MiB blocks staged, committed once — a failed upload leaves only uncommitted blocks,
which Azure discards), a file stream on local storage, the binding's stream `put` on R2, and
buffering on memory. The built-in GCS client refuses `putStream` with
`StorageOperationUnsupportedError` on an authenticated custom endpoint.

`requestTimeoutMs` bounds how long an upload may go without progress, not the whole call, so a
steady upload may take longer than the bound. What counts as progress differs per arm:

- **S3 and B2:** each chunk read from your stream and each part the SDK finishes sending. On Node
  the SDK reports no progress within a part, so with four 5 MiB parts in flight while your stream
  waits on backpressure, the bound must cover sending about 20 MiB.
- **GCS:** each chunk read, each chunk the SDK write stream accepts, and each `progress` event it
  emits.
- **Azure:** each chunk read; each 4 MiB `stageBlock` call and the final commit are bounded on their
  own.
- **An injected S3 backend:** the bound runs from its last read of the body.

A failure of your own stream, such as a client that disconnects mid-body, is rethrown unchanged, so
its status survives (the runtime's `400` for a disconnect). A chunk your stream holds for the whole
bound fails with an `UploadSourceStallError` carrying a `408` status hint. Only a backend failure
becomes a `503` or `504` that names the provider. A stopped upload fails the stream the backend
reads rather than ending it, so a backend never stores a truncated object.

Local storage writes to a temporary file in the target folder and renames it into place, which needs
the runtime's `IFileSystem.writeStream` and `rename` — Node, Deno and Bun have both; a runtime
without either refuses `putStream` by name. Local `put` writes the same way, so a file system
without `rename` refuses `put` too, with `StorageOperationUnsupportedError`. R2 needs the length of
a stream: a request body with `Content-Length` states it, and for any other pass `contentLength`, or
`putStream` refuses it before any I/O. An injected client facade without the members the streaming
path needs refuses the method.

## Image variants (recipe)

Image variants are not built — every analogue needs a transformation dependency the framework will
not carry. Two routes cover the shape:

- **An edge transform service in front of signed URLs.** Store the original once and hand clients
  `getSignedUrl` URLs a transform service rewrites (keyed on the URL's query or path). No variant is
  ever stored, and no worker runs.
- **An image library inside a worker task.** A queue processor fans the original out to
  `defineWorkerTask` runs — your application adds the image library, the framework adds no
  dependency — and `put`s each variant beside it:

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IQueue, IStorage, IWorkerPool } from '@setu-ts/common';

declare const queue: IQueue;
declare const pool: IWorkerPool;
declare const storage: IStorage;

queue.process<{ key: string; bytes: Uint8Array }>('image-variants', async (job) => {
  for (const width of [320, 640, 1280]) {
    const variant = await pool.run<{ bytes: Uint8Array; width: number }, Uint8Array>(
      new URL('./tasks/variant.task.ts', import.meta.url).href,
      { bytes: job.data.bytes, width },
    );
    await storage.put(`variants/${width}/${job.data.key}`, variant);
  }
});
```

The task module owns the library:

```typescript
// tasks/variant.task.ts — runs on a worker thread
import { defineWorkerTask } from '@setu-ts/runtime/worker';

// Your application's own image library, declared so this example compiles as
// written — the framework adds no dependency.
declare function renderVariant(input: Uint8Array, width: number): Promise<Uint8Array>;

defineWorkerTask<{ bytes: Uint8Array; width: number }, Uint8Array>(async (input) => {
  return await renderVariant(input.bytes, input.width);
});
```

## Health indicator

<!-- version:history -->

Registered under the `storage` capability. Since 0.1.0-alpha.9 it reports two signals: the
provider's lifecycle (`isReady()`) and its reachability (`isHealthy()`).

| Status | Meaning                                                                                    |
| ------ | ------------------------------------------------------------------------------------------ |
| `up`   | The provider is connected and reachable, or cannot be probed (`reachable` is `'unknown'`). |
| `down` | The provider is not connected, or is connected but unreachable.                            |

The indicator is not part of readiness: every replica shares the backend, and a storage outage does
not stop requests that need no file. `/health` shows it, `/ready` ignores it. Put it back with
`HealthPlugin({ readiness: { include: ['storage'] } })`.

`data` reports `{ provider, reachable }`, where `reachable` is `true`, `false`, or `'unknown'` when
the provider has no liveness check. The probe is cached for 5 s and bounded at 2 s.

| Provider | Probe                                            | Reachable when                                                                                     |
| -------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| S3 / B2  | `HEAD` on the bucket                             | the bucket answers `200`; a refused credential reads **down**                                      |
| GCS      | `bucket.exists()`                                | the backend answers at all (status below `500`); a refused credential or a missing bucket reads up |
| Azure    | the container's `exists()`                       | the backend answers at all (status below `500`); a refused credential reads up                     |
| Local    | `stat` of the root, after a write at `connect()` | the root still exists and proved writable at `connect()`                                           |
| Memory   | none needed                                      | always                                                                                             |

The GCS and Azure probes read reachability, not authorization, because a least-privilege credential
may lack the bucket or container permission the probe needs; a revoked credential shows as failing
calls, not as readiness `down`.

## Diagnostics

`StoragePlugin({ diagnostics: { enabled: true, alias: 'primary' } })` counts successful and failed
calls to `put`, `get`, `delete`, `exists`, `getSignedUrl` and `getStream` on the instance's
`StorageService`. The local diagnostics connector exposes these counts at `GET /v1/storage`
(`@setu-ts/diagnostics-plugin`). `getSignedUrl` mints a URL rather than transferring bytes, so its
record carries `lastDurationMs: null` and `lastBytes: null`; `lastBytes` is the byte length of the
last settled buffer for `put` and `get` (a `get` that finds nothing throws and settles as a
failure), and `null` for the non-buffered operations; `getStream` counts the open, not the drain.
Object paths, stored bytes, content types, signed URLs and errors are never captured. Without the
option the instance registers an inert `disabled` source and its storage calls are not touched.
Results, errors, the `getStream?` fallback and rejection reasons are identical either way. Observed
calls add two monotonic clock reads and one derived promise each (which re-rejects with the original
reason, so an unhandled rejection stays unhandled). Direct provider calls and a service constructed
without the collector are outside coverage. Enable only on an approved development dataset: counts
aggregate every tenant using the instance.

## Exports

| Export                        | Kind      |
| ----------------------------- | --------- |
| `createUploadMiddleware`      | function  |
| `getUploadedFile`             | function  |
| `getUploadedFiles`            | function  |
| `StoragePlugin`               | function  |
| `AzureBlobProvider`           | class     |
| `GcsProvider`                 | class     |
| `LocalStorageProvider`        | class     |
| `MemoryProvider`              | class     |
| `S3Provider`                  | class     |
| `StorageService`              | class     |
| `AzureBlobProviderOptions`    | interface |
| `AzureStorageOptions`         | interface |
| `GcsProviderOptions`          | interface |
| `GcsStorageOptions`           | interface |
| `IAzureBlobClient`            | interface |
| `IGcsClient`                  | interface |
| `IS3Backend`                  | interface |
| `IStorage`                    | interface |
| `LocalStorageOptions`         | interface |
| `LocalStorageProviderOptions` | interface |
| `MemoryStorageOptions`        | interface |
| `PutObjectOptions`            | interface |
| `S3ProviderOptions`           | interface |
| `S3StorageOptions`            | interface |
| `SignedUrlOptions`            | interface |
| `StorageDiagnosticsOptions`   | interface |
| `UploadedFile`                | interface |
| `UploadMiddlewareOptions`     | interface |
| `StoragePluginOptions`        | type      |
| `StorageProviderOptions`      | type      |
| `StorageProviderType`         | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#storage-setu-tsstorage-plugin).

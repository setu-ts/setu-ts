/**
 * Metadata every header-carried backend can store. S3, B2, GCS and Azure send
 * metadata as HTTP headers, so a name outside `[A-Za-z0-9_-]+` (Azure: a C#
 * identifier) or a value that is not printable ASCII without leading/trailing
 * space is refused with a `400` BEFORE the backend is called — through the one
 * shared rule, in `StorageService` and in each provider used directly.
 *
 * Every backend is driven over an injected client that counts calls, so a
 * refusal is proven to leave the backend untouched, not merely to throw.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { PutObjectOptions } from '@setu-ts/common';
import { httpStatusHintOf } from '@setu-ts/common';
import { StorageService } from '../../src/services/storage-service.ts';
import { S3Provider } from '../../src/providers/s3-provider.ts';
import { GcsProvider } from '../../src/providers/gcs-provider.ts';
import { AzureBlobProvider } from '../../src/providers/azure-provider.ts';
import type {
  IAzureBlobClient,
  IGcsClient,
  IS3Backend,
  StorageProvider,
} from '../../src/interfaces/index.ts';

const BYTES = new Uint8Array([1, 2, 3]);

const NAME_DETAIL = "A metadata name may contain only ASCII letters, digits, '-' and '_'.";
const AZURE_NAME_DETAIL =
  "Azure stores metadata under a C# identifier: a name may contain only ASCII letters, digits and '_', beginning with a letter or '_'.";
const VALUE_DETAIL =
  'A metadata value may contain printable ASCII characters only; ' +
  'encode other text, for example with encodeURIComponent.';

/** A fresh, unread body — a refusal must leave it unconsumed. */
function body(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(BYTES);
      controller.close();
    },
  });
}

interface Backend {
  readonly azure: boolean;
  put(metadata: Readonly<Record<string, string>>, options?: PutObjectOptions): Promise<void>;
  putStream(
    metadata: Readonly<Record<string, string>>,
    body: ReadableStream<Uint8Array>,
    options?: PutObjectOptions,
  ): Promise<void>;
  sign(contentType: string): Promise<unknown>;
  calls(): number;
}

/** StorageService over a provider that counts every write it receives. */
function serviceBackend(): Promise<Backend> {
  let calls = 0;
  const provider: StorageProvider = {
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    isReady: () => true,
    put: () => {
      calls++;
      return Promise.resolve();
    },
    putStream: () => {
      calls++;
      return Promise.resolve();
    },
    get: () => Promise.resolve(null),
    delete: () => Promise.resolve(false),
    exists: () => Promise.resolve(false),
    getSignedUrl: () => Promise.resolve(''),
  };
  const service = new StorageService(provider);
  return Promise.resolve({
    azure: false,
    put: (metadata, options) => service.put('k', BYTES, { metadata, ...options }),
    putStream: (metadata, stream, options) =>
      service.putStream('k', stream, { metadata, ...options }),
    sign: (contentType) => service.getSignedUploadUrl('k', { contentType, expiresIn: 30 }),
    calls: () => calls,
  });
}

/** S3 (or B2, which shares the provider) over a counting injected backend. */
async function s3Backend(name: 's3' | 'b2'): Promise<Backend> {
  let calls = 0;
  const client: IS3Backend = {
    put: () => {
      calls++;
      return Promise.resolve();
    },
    putStream: () => {
      calls++;
      return Promise.resolve();
    },
    get: () => Promise.resolve(null),
    delete: () => Promise.resolve(false),
    head: () => Promise.resolve(false),
    getSignedUrl: () => Promise.resolve(''),
    getStream: () => Promise.resolve(null),
  };
  const provider = new S3Provider({ bucket: 'b', client }, { name });
  await provider.connect();
  return {
    azure: false,
    put: (metadata, options) => provider.put('k', BYTES, { metadata, ...options }),
    putStream: (metadata, stream, options) =>
      provider.putStream('k', stream, { metadata, ...options }),
    sign: (contentType) => provider.getSignedUploadUrl('k', { contentType, expiresIn: 30 }),
    calls: () => calls,
  };
}

/** GCS over a counting injected client; the refusal precedes `bucket()`. */
async function gcsBackend(): Promise<Backend> {
  let calls = 0;
  const client: IGcsClient = {
    bucket: () => {
      calls++;
      return {
        file: () => ({
          save: (_data: Uint8Array, _options: unknown, cb: (error: Error | null) => void) =>
            cb(null),
        }),
      };
    },
  };
  const provider = new GcsProvider({ bucket: 'b', client });
  await provider.connect();
  return {
    azure: false,
    put: (metadata, options) => provider.put('k', BYTES, { metadata, ...options }),
    putStream: (metadata, stream, options) =>
      provider.putStream('k', stream, { metadata, ...options }),
    sign: (contentType) => provider.getSignedUploadUrl('k', { contentType, expiresIn: 30 }),
    calls: () => calls,
  };
}

/** Azure over a counting injected client; the refusal precedes the container. */
async function azureBackend(): Promise<Backend> {
  let calls = 0;
  const client: IAzureBlobClient = {
    getContainerClient: () => {
      calls++;
      return {
        getBlockBlobClient: () => ({
          uploadData: () => Promise.resolve(),
          stageBlock: () => Promise.resolve(),
          commitBlockList: () => Promise.resolve(),
        }),
      };
    },
  };
  const provider = new AzureBlobProvider({ containerName: 'c', client }, () => 0);
  await provider.connect();
  return {
    azure: true,
    put: (metadata, options) => provider.put('k', BYTES, { metadata, ...options }),
    putStream: (metadata, stream, options) =>
      provider.putStream('k', stream, { metadata, ...options }),
    sign: (contentType) => provider.getSignedUploadUrl('k', { contentType, expiresIn: 30 }),
    calls: () => calls,
  };
}

const BACKENDS: readonly (readonly [string, () => Promise<Backend>])[] = [
  ['service', serviceBackend],
  ['s3', () => s3Backend('s3')],
  ['b2', () => s3Backend('b2')],
  ['gcs', gcsBackend],
  ['azure', azureBackend],
];

/** Names every header-carried backend refuses. */
const BAD_NAMES = ['has space', 'bad!', 'a/b', 'nö', 'a.b', 'a\tb'] as const;
/** Names Azure refuses on top of the shared rule (not a C# identifier). */
const AZURE_ONLY_BAD_NAMES = ['9lead', '-lead', 'has-dash'] as const;
/** Values every backend refuses: non-ASCII, control bytes, edge spaces. */
const BAD_VALUES: readonly string[] = [
  ' lead',
  'trail ',
  'ñ',
  'a' + String.fromCharCode(1) + 'b',
  'a' + String.fromCharCode(9) + 'b',
  'a' + String.fromCharCode(10) + 'b',
  'a' + String.fromCharCode(127) + 'b',
];

describe('metadata a header-carried backend cannot store is refused before the call', () => {
  for (const [label, build] of BACKENDS) {
    for (const op of ['put', 'putStream'] as const) {
      for (const name of ['', ...BAD_NAMES]) {
        it(`${label}.${op} refuses the name ${JSON.stringify(name)} with a 400, backend untouched`, async () => {
          const backend = await build();
          const stream = body();
          const error = await (
            op === 'put'
              ? backend.put({ [name]: 'ok' })
              : backend.putStream({ [name]: 'ok' }, stream)
          ).catch((raised: unknown) => raised);
          expect(httpStatusHintOf(error)).toEqual({
            status: 400,
            title: 'Bad Request',
            detail: backend.azure ? AZURE_NAME_DETAIL : NAME_DETAIL,
          });
          // A name that failed the name rule is never quoted back.
          if (name !== '') expect((error as Error).message).not.toContain(name);
          expect(backend.calls()).toBe(0);
          if (op === 'putStream') expect(stream.locked).toBe(false);
        });
      }

      for (const value of BAD_VALUES) {
        it(`${label}.${op} refuses a non-storable value with a 400, naming the key only`, async () => {
          const backend = await build();
          const stream = body();
          const error = await (
            op === 'put'
              ? backend.put({ owner: value })
              : backend.putStream({ owner: value }, stream)
          ).catch((raised: unknown) => raised);
          expect(httpStatusHintOf(error)).toEqual({
            status: 400,
            title: 'Bad Request',
            detail: VALUE_DETAIL,
          });
          // The key passed the name rule, so it is named; the value never is.
          expect((error as Error).message).toContain('owner');
          expect((error as Error).message).not.toContain(value);
          expect(backend.calls()).toBe(0);
          if (op === 'putStream') expect(stream.locked).toBe(false);
        });
      }

      it(`${label}.${op} refuses a non-string value with a 400`, async () => {
        const backend = await build();
        const metadata = { owner: 7 as unknown as string };
        const error = await (
          op === 'put' ? backend.put(metadata) : backend.putStream(metadata, body())
        ).catch((raised: unknown) => raised);
        expect(httpStatusHintOf(error)?.status).toBe(400);
        expect(httpStatusHintOf(error)?.detail).toBe(VALUE_DETAIL);
        expect(backend.calls()).toBe(0);
      });
    }
  }

  for (const name of AZURE_ONLY_BAD_NAMES) {
    it(`azure.put refuses the non-identifier name ${JSON.stringify(name)} with Azure's rule`, async () => {
      const backend = await azureBackend();
      const error = await backend.put({ [name]: 'ok' }).catch((raised: unknown) => raised);
      expect(httpStatusHintOf(error)).toEqual({
        status: 400,
        title: 'Bad Request',
        detail: AZURE_NAME_DETAIL,
      });
      expect(backend.calls()).toBe(0);
    });
  }
});

describe('metadata every backend can store reaches it', () => {
  for (const [label, build] of BACKENDS) {
    it(`${label}.put forwards a storable name and value`, async () => {
      const backend = await build();
      // A dash is storable everywhere except Azure, whose C# identifier rule
      // forbids it; the name is chosen to be valid for the backend under test.
      await backend.put(backend.azure ? { owner: 'ada', x9: 'ok' } : { owner: 'ada', 'x-9': 'ok' });
      expect(backend.calls()).toBe(1);
    });

    it(`${label}.put allows an empty value (no backend documents a refusal)`, async () => {
      const backend = await build();
      await backend.put({ owner: '' });
      expect(backend.calls()).toBe(1);
    });
  }

  it('azure.put accepts a C# identifier name the shared rule also allows', async () => {
    const backend = await azureBackend();
    await backend.put({ _private: 'v', Owner9: 'ada' });
    expect(backend.calls()).toBe(1);
  });

  it('the shared rule accepts a leading dash or digit that Azure refuses', async () => {
    const s3 = await s3Backend('s3');
    await s3.put({ '9lead': 'v', '-lead': 'v' });
    expect(s3.calls()).toBe(1);
  });
});

describe('uploads validate content type before calling the backend', () => {
  for (const [label, build] of BACKENDS) {
    it.each([...BAD_VALUES, 'type\n'])(`${label} refuses content type %j`, async (contentType) => {
      const backend = await build();
      const stream = body();
      for (const run of [
        () => backend.put({}, { contentType }),
        () => backend.putStream({}, stream, { contentType }),
        () => backend.sign(contentType),
      ]) {
        const error: unknown = await run().catch((caught: unknown) => caught);
        expect(httpStatusHintOf(error)?.status).toBe(400);
        expect((error as Error).message).not.toContain(contentType);
      }
      expect(backend.calls()).toBe(0);
      expect(stream.locked).toBe(false);
    });

    it(`${label} forwards printable text without checking media type syntax`, async () => {
      const backend = await build();
      await backend.put({}, { contentType: 'custom text' });
      expect(backend.calls()).toBe(1);
    });
  }
});

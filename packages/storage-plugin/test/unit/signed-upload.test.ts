/** Signed upload delegation and provider refusal tests. */
import { describe, expect, it, vi } from 'vitest';
import type { StorageOperationUnsupportedError } from '@setu-ts/common';
import { httpStatusHintOf } from '@setu-ts/common';
import type { StorageProvider } from '../../src/interfaces/index.ts';
import { S3Provider } from '../../src/providers/s3-provider.ts';
import { GcsProvider } from '../../src/providers/gcs-provider.ts';
import { AzureBlobProvider } from '../../src/providers/azure-provider.ts';
import { LocalStorageProvider } from '../../src/providers/local-provider.ts';
import { MemoryProvider } from '../../src/providers/memory-provider.ts';
import { StorageService } from '../../src/services/storage-service.ts';
import type { IS3Backend } from '../../src/interfaces/index.ts';

function provider(partial: Partial<StorageProvider> = {}): StorageProvider {
  return {
    providerType: 'memory',
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    isReady: () => true,
    put: () => Promise.resolve(),
    get: () => Promise.resolve(null),
    delete: () => Promise.resolve(false),
    exists: () => Promise.resolve(false),
    getSignedUrl: () => Promise.resolve('memory://object'),
    ...partial,
  };
}

describe('StorageService.getSignedUploadUrl', () => {
  it('checks the key before calling the provider', async () => {
    let called = false;
    const storage = new StorageService(
      provider({
        getSignedUploadUrl: () => {
          called = true;
          return Promise.resolve({ url: 'https://example.test', method: 'PUT', headers: {} });
        },
      }),
    );
    await expect(storage.getSignedUploadUrl('../escape', { expiresIn: 60 })).rejects.toThrow();
    expect(called).toBe(false);
  });

  it.each([
    ['memory', new MemoryProvider()],
    ['local', new LocalStorageProvider(undefined)],
  ] as const)('refuses signing on %s before using the backend', async (name, backend) => {
    const storage = new StorageService(backend);
    await expect(storage.getSignedUploadUrl('file', { expiresIn: 60 })).rejects.toEqual(
      expect.objectContaining<Partial<StorageOperationUnsupportedError>>({
        provider: name,
        operation: 'getSignedUploadUrl',
      }),
    );
  });

  it('refuses B2 POST-policy bounds before loading or calling a backend', async () => {
    const provider = new S3Provider(
      {
        bucket: 'b',
        endpoint: 'http://127.0.0.1:1',
        client: {
          put: () => Promise.resolve(),
          get: () => Promise.resolve(null),
          delete: () => Promise.resolve(true),
          head: () => Promise.resolve(false),
          getSignedUrl: () => Promise.resolve(''),
          getStream: () => Promise.resolve(null),
        },
      },
      { name: 'b2' },
    );
    await expect(
      provider.getSignedUploadUrl('file', { expiresIn: 60, maxBytes: 1 }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<StorageOperationUnsupportedError>>({
        provider: 'b2',
        operation: 'getSignedUploadUrl maxBytes',
      }),
    );
  });

  it('rejects an invalid POST size before loading a signer', async () => {
    const provider = new S3Provider({ bucket: 'b' });
    await expect(
      provider.getSignedUploadUrl('file', { expiresIn: 60, maxBytes: 0 }),
    ).rejects.toThrow(RangeError);
  });
});

const signingOptions = {
  bucket: 'signed-test',
  region: 'us-east-1',
  endpoint: 'http://127.0.0.1:1',
  accessKeyId: 'test-access',
  secretAccessKey: 'test-secret',
};

const s3Facade: IS3Backend = {
  put: () => Promise.resolve(),
  get: () => Promise.resolve(null),
  delete: () => Promise.resolve(false),
  head: () => Promise.resolve(false),
  getSignedUrl: () => Promise.resolve(''),
  getStream: () => Promise.resolve(null),
};

describe('signed upload provider boundaries', () => {
  it('delegates to an injected S3 upload signer and refuses a read-only facade before signing', async () => {
    const read = vi.fn(s3Facade.getSignedUrl);
    const bare = new S3Provider({ bucket: 'b', client: { ...s3Facade, getSignedUrl: read } });
    await bare.connect();
    await expect(bare.getSignedUploadUrl('key', { expiresIn: 60 })).rejects.toMatchObject({
      provider: 's3',
      operation: 'getSignedUploadUrl',
    });
    expect(read).not.toHaveBeenCalled();
    const getSignedUploadUrl = vi
      .fn<NonNullable<IS3Backend['getSignedUploadUrl']>>()
      .mockResolvedValue({ method: 'PUT', headers: {}, url: 'https://s3.test' });
    const injected = new S3Provider({ bucket: 'b', client: { ...s3Facade, getSignedUploadUrl } });
    await injected.connect();
    await expect(injected.getSignedUploadUrl('key', { expiresIn: 60 })).resolves.toEqual({
      method: 'PUT',
      headers: {},
      url: 'https://s3.test',
    });
    expect(getSignedUploadUrl).toHaveBeenCalledWith('key', { expiresIn: 60 });
    const cause = new Error('cannot sign');
    getSignedUploadUrl.mockRejectedValueOnce(cause);
    await expect(injected.getSignedUploadUrl('key', { expiresIn: 60 })).rejects.toMatchObject({
      cause,
    });
  });
  it.each(['s3', 'b2'])(
    '%s creates an unbounded PUT without loading the POST peer',
    async (name) => {
      const loadPost = vi.fn(() => {
        throw new Error('POST peer unavailable');
      });
      vi.doMock('@aws-sdk/s3-presigned-post', loadPost);
      try {
        const backend = new S3Provider(signingOptions, { name });
        await backend.connect();
        const storage = new StorageService(backend);
        const signed = await storage.getSignedUploadUrl('object', { expiresIn: 60 });
        expect(signed).toMatchObject({ method: 'PUT', headers: {} });
        expect(new URL(signed.url).searchParams.get('X-Amz-Expires')).toBe('60');
        expect(loadPost).not.toHaveBeenCalled();
        const s3 = new S3Provider(signingOptions);
        await s3.connect();
        await expect(
          s3.getSignedUploadUrl('object', {
            expiresIn: 60,
            maxBytes: 10,
          }),
        ).rejects.toMatchObject({ name: 'OptionalDependencyUnavailableError' });
      } finally {
        vi.doUnmock('@aws-sdk/s3-presigned-post');
      }
    },
  );

  it('presigns S3 PUT content type and adds both conditions to the S3 POST policy', async () => {
    const backend = new S3Provider(signingOptions);
    await backend.connect();
    const signed = await backend.getSignedUploadUrl('object', {
      expiresIn: 60,
      contentType: 'text/plain',
    });
    expect(new URL(signed.url).searchParams.get('X-Amz-SignedHeaders')).toContain('content-type');
    const post = await backend.getSignedUploadUrl('object', {
      expiresIn: 60,
      contentType: 'text/plain',
      maxBytes: 10,
    });
    expect(post.fields?.['Content-Type']).toBe('text/plain');
    const policy = JSON.parse(atob(post.fields?.['Policy'] ?? '')) as { conditions: unknown[] };
    expect(policy.conditions).toEqual(
      expect.arrayContaining([
        ['content-length-range', 0, 10],
        ['eq', '$Content-Type', 'text/plain'],
      ]),
    );
  });

  it('refuses invalid expiry, a null limit and a null content type before signing', async () => {
    const backend = new S3Provider(signingOptions);
    for (const expiresIn of [0, 604_801, 1.5]) {
      await expect(backend.getSignedUploadUrl('object', { expiresIn })).rejects.toThrow(RangeError);
    }
    await expect(
      backend.getSignedUploadUrl('object', {
        expiresIn: 60,
        maxBytes: null as unknown as number,
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      backend.getSignedUploadUrl('object', {
        expiresIn: 60,
        contentType: null as unknown as string,
      }),
    ).rejects.toThrow(TypeError);
  });

  it('GCS signs V4 PUT content type and POST policy conditions', async () => {
    const getSignedUrl = vi.fn((): Promise<[string]> => Promise.resolve(['https://gcs.test/put']));
    const generateSignedPostPolicyV4 = vi.fn(() =>
      Promise.resolve([{ url: 'https://gcs.test/form', fields: { policy: 'signed' } }]),
    );
    const bucket = vi.fn(() => ({ file: () => ({ getSignedUrl, generateSignedPostPolicyV4 }) }));
    const backend = new GcsProvider({ bucket: 'uploads', client: { bucket } }, () => 1_000);
    await backend.connect();
    await expect(
      backend.getSignedUploadUrl('key', { expiresIn: 60, contentType: 'image/png' }),
    ).resolves.toEqual({
      method: 'PUT',
      url: 'https://gcs.test/put',
      headers: { 'content-type': 'image/png' },
    });
    expect(bucket).toHaveBeenCalledWith('uploads');
    expect(getSignedUrl).toHaveBeenCalledWith({
      action: 'write',
      version: 'v4',
      expires: 61_000,
      contentType: 'image/png',
    });
    await expect(
      backend.getSignedUploadUrl('key', { expiresIn: 60, maxBytes: 5, contentType: 'image/png' }),
    ).resolves.toEqual({
      method: 'POST',
      url: 'https://gcs.test/form',
      headers: {},
      fields: { policy: 'signed' },
    });
    expect(generateSignedPostPolicyV4).toHaveBeenCalledWith({
      expires: 61_000,
      fields: { 'Content-Type': 'image/png' },
      conditions: [
        ['content-length-range', 0, 5],
        ['eq', '$Content-Type', 'image/png'],
      ],
    });
    await backend.getSignedUploadUrl('key', { expiresIn: 60 });
    await backend.getSignedUploadUrl('key', { expiresIn: 60, maxBytes: 5 });
    expect(generateSignedPostPolicyV4).toHaveBeenLastCalledWith({
      expires: 61_000,
      conditions: [['content-length-range', 0, 5]],
    });
  });

  it('GCS refuses unavailable signing methods without calling the read signer for POST', async () => {
    const getSignedUrl = vi.fn();
    const file = vi.fn().mockReturnValueOnce({}).mockReturnValue({ getSignedUrl });
    const backend = new GcsProvider({ bucket: 'b', client: { bucket: () => ({ file }) } }, () => 0);
    await backend.connect();
    await expect(backend.getSignedUploadUrl('key', { expiresIn: 60 })).rejects.toMatchObject({
      provider: 'gcs',
      operation: 'getSignedUploadUrl',
    });
    await expect(
      backend.getSignedUploadUrl('key', { expiresIn: 60, maxBytes: 4 }),
    ).rejects.toMatchObject({
      provider: 'gcs',
      operation: 'getSignedUploadUrl maxBytes',
    });
    expect(getSignedUrl).not.toHaveBeenCalled();
  });

  it('GCS refuses missing clock and invalid size before resolving the file', async () => {
    const bucket = vi.fn();
    const backend = new GcsProvider({ bucket: 'b', client: { bucket } });
    await backend.connect();
    await expect(
      backend.getSignedUploadUrl('key', { expiresIn: 60, maxBytes: -1 }),
    ).rejects.toThrow(RangeError);
    await expect(backend.getSignedUploadUrl('key', { expiresIn: 60 })).rejects.toMatchObject({
      provider: 'gcs',
      operation: 'getSignedUploadUrl',
    });
    expect(bucket).not.toHaveBeenCalled();
  });

  it('Azure issues a create-and-write SAS and refuses options before resolving a blob', async () => {
    const generateSasUrl = vi.fn(() => Promise.resolve('https://azure.test/sas'));
    const getBlockBlobClient = vi.fn(() => ({ generateSasUrl }));
    const getContainerClient = vi.fn(() => ({ getBlockBlobClient }));
    const backend = new AzureBlobProvider(
      { containerName: 'c', client: { getContainerClient } },
      () => 1_000,
    );
    await backend.connect();
    for (const [option, value] of [
      ['contentType', 'text/plain'],
      ['maxBytes', 5],
    ] as const) {
      await expect(
        backend.getSignedUploadUrl('key', { expiresIn: 60, [option]: value }),
      ).rejects.toMatchObject({ provider: 'azure', operation: `getSignedUploadUrl ${option}` });
    }
    expect(getContainerClient).not.toHaveBeenCalled();
    await expect(backend.getSignedUploadUrl('key', { expiresIn: 60 })).resolves.toEqual({
      method: 'PUT',
      url: 'https://azure.test/sas',
      headers: { 'x-ms-blob-type': 'BlockBlob' },
    });
    expect(generateSasUrl).toHaveBeenCalledWith({ permissions: 'cw', expiresOn: new Date(61_000) });
  });

  it('Azure refuses a read-only facade and classifies a signer failure', async () => {
    const getSignedUrl = vi.fn();
    const getBlockBlobClient = vi.fn().mockReturnValue({});
    const client = { getSignedUrl, getContainerClient: () => ({ getBlockBlobClient }) };
    const provider = new AzureBlobProvider({ containerName: 'c', client }, () => 0);
    await provider.connect();
    await expect(provider.getSignedUploadUrl('key', { expiresIn: 60 })).rejects.toMatchObject({
      provider: 'azure',
      operation: 'getSignedUploadUrl',
    });
    expect(getSignedUrl).not.toHaveBeenCalled();
    getBlockBlobClient.mockReturnValue({
      generateSasUrl: () => Promise.reject(new RangeError('shared key missing')),
    });
    await expect(provider.getSignedUploadUrl('key', { expiresIn: 60 })).rejects.toMatchObject({
      provider: 'azure',
      operation: 'getSignedUploadUrl',
    });
    const cause = new Error('signer failed');
    getBlockBlobClient.mockReturnValue({ generateSasUrl: () => Promise.reject(cause) });
    await expect(provider.getSignedUploadUrl('key', { expiresIn: 60 })).rejects.toMatchObject({
      cause,
    });
  });

  it('signs cw with the real Azure SDK using the account endpoint', async () => {
    const now = performance.timeOrigin + performance.now();
    const endpoint = 'http://127.0.0.1:1/account';
    const provider = new AzureBlobProvider(
      {
        containerName: 'uploads',
        accountName: 'account',
        accountKey: 'c3ludGhldGljLXRlc3Qta2V5',
        endpoint,
      },
      () => now,
    );
    await provider.connect();
    const signed = await provider.getSignedUploadUrl('docs/space and ñ.txt', { expiresIn: 60 });
    const url = new URL(signed.url);
    expect(url.pathname).toBe('/account/uploads/docs/space%20and%20%C3%B1.txt');
    expect(url.searchParams.get('sp')).toBe('cw');
    expect(url.searchParams.get('sig')).toBeTruthy();
    expect(signed.headers).toEqual({ 'x-ms-blob-type': 'BlockBlob' });
  });
});

describe('signed upload keys naming the uploader file', () => {
  // `${filename}` lets the uploader choose the object name; on an S3 POST
  // policy the signer turns it into a `starts-with` prefix condition.
  const placeholder = 'avatars/$' + '{filename}';

  function refusedAs400(error: unknown): void {
    expect(error).toBeInstanceOf(RangeError);
    expect(httpStatusHintOf(error)).toMatchObject({ status: 400 });
  }

  it.each([
    ['S3 POST', { expiresIn: 60, maxBytes: 10 }],
    ['S3 PUT', { expiresIn: 60 }],
  ] as const)('%s refuses the key before loading or using a signer', async (_label, options) => {
    const backend = new S3Provider(signingOptions);
    await backend.connect();
    for (const key of [placeholder, 'a/$' + '{filename}/b']) {
      refusedAs400(await backend.getSignedUploadUrl(key, options).catch((e: unknown) => e));
    }
    // A key without the placeholder still signs.
    await expect(backend.getSignedUploadUrl('avatars/me', options)).resolves.toMatchObject({
      url: expect.any(String),
    });
  });

  it('GCS and Azure refuse the key before resolving a file or blob', async () => {
    const bucket = vi.fn();
    const gcs = new GcsProvider({ bucket: 'b', client: { bucket } }, () => 0);
    await gcs.connect();
    for (const options of [{ expiresIn: 60 }, { expiresIn: 60, maxBytes: 10 }]) {
      refusedAs400(await gcs.getSignedUploadUrl(placeholder, options).catch((e: unknown) => e));
    }
    expect(bucket).not.toHaveBeenCalled();
    const getContainerClient = vi.fn();
    const azure = new AzureBlobProvider({ containerName: 'c', client: { getContainerClient } });
    await azure.connect();
    refusedAs400(
      await azure.getSignedUploadUrl(placeholder, { expiresIn: 60 }).catch((e: unknown) => e),
    );
    expect(getContainerClient).not.toHaveBeenCalled();
  });

  it('StorageService refuses the key for every provider before calling it', async () => {
    const getSignedUploadUrl = vi.fn();
    const storage = new StorageService(provider({ getSignedUploadUrl }));
    refusedAs400(
      await storage.getSignedUploadUrl(placeholder, { expiresIn: 60 }).catch((e: unknown) => e),
    );
    expect(getSignedUploadUrl).not.toHaveBeenCalled();
    // The plain key rules still apply first.
    await expect(storage.getSignedUploadUrl('../x', { expiresIn: 60 })).rejects.toThrow(
      "'.' or '..'",
    );
  });
});

describe('Azure signed upload expiry range', () => {
  it('refuses an expiry past the last time a Date holds with RangeError before the SDK', async () => {
    const generateSasUrl = vi.fn(() => Promise.resolve('https://azure.test/sas'));
    const getContainerClient = vi.fn(() => ({ getBlockBlobClient: () => ({ generateSasUrl }) }));
    const backend = new AzureBlobProvider(
      { containerName: 'c', client: { getContainerClient } },
      () => 1_000,
    );
    await backend.connect();
    await expect(
      backend.getSignedUploadUrl('key', { expiresIn: Number.MAX_SAFE_INTEGER }),
    ).rejects.toThrow(RangeError);
    // The last whole second a Date holds from this clock still signs.
    const last = Math.floor((8.64e15 - 1_000) / 1000);
    await expect(backend.getSignedUploadUrl('key', { expiresIn: last })).resolves.toMatchObject({
      method: 'PUT',
    });
    await expect(backend.getSignedUploadUrl('key', { expiresIn: last + 1 })).rejects.toThrow(
      RangeError,
    );
    expect(getContainerClient).toHaveBeenCalledOnce();
    expect(generateSasUrl).toHaveBeenCalledOnce();
  });
});

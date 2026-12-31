/**
 * Cloud signing without a clock, and the second half of a `move` on the
 * backends that copy and then delete: what
 * the caller learns when the delete meets an outage, and that a call its caller
 * was told had failed deletes nothing afterwards.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { BackendOutcomeUnknownError } from '@setu-ts/common';
import type { IAzureBlobClient, IGcsClient, IS3Backend } from '../../src/index.ts';
import type { StorageProvider } from '../../src/interfaces/index.ts';
import { isAzureNotFound, AzureBlobProvider } from '../../src/providers/azure-provider.ts';
import { GcsProvider } from '../../src/providers/gcs-provider.ts';
import { S3Provider } from '../../src/providers/s3-provider.ts';

interface Steps {
  readonly copy: () => Promise<void>;
  readonly remove: () => Promise<void>;
}

const REQUEST_TIMEOUT_MS = 20;

const PROVIDERS: ReadonlyArray<readonly [string, (steps: Steps) => StorageProvider]> = [
  [
    's3',
    ({ copy, remove }) =>
      new S3Provider({
        bucket: 'b',
        requestTimeoutMs: REQUEST_TIMEOUT_MS,
        client: {
          put: async () => {},
          get: () => Promise.resolve(null),
          delete: async () => {
            await remove();
            return true;
          },
          head: () => Promise.resolve(true),
          getSignedUrl: () => Promise.resolve('https://x'),
          getStream: () => Promise.resolve(null),
          copy: async () => {
            await copy();
            return true;
          },
        } as IS3Backend,
      }),
  ],
  [
    'gcs',
    ({ copy, remove }) =>
      new GcsProvider({
        bucket: 'b',
        requestTimeoutMs: REQUEST_TIMEOUT_MS,
        client: {
          bucket: () => ({ file: () => ({ copy, delete: remove }) }),
        } as unknown as IGcsClient,
      }),
  ],
  [
    'azure',
    ({ copy, remove }) =>
      new AzureBlobProvider({
        containerName: 'c',
        requestTimeoutMs: REQUEST_TIMEOUT_MS,
        client: {
          getContainerClient: () => ({
            getBlockBlobClient: () => ({
              url: 'https://x/from',
              delete: remove,
              beginCopyFromURL: async () => {
                await copy();
                return { pollUntilDone: () => Promise.resolve({ copyStatus: 'success' }) };
              },
            }),
          }),
        } as unknown as IAzureBlobClient,
      }),
  ],
];

describe.each(PROVIDERS)('%s move', (_name, build) => {
  it.each([503, 500])('reports a %s on the delete as an unknown outcome', async (status) => {
    const provider = build({
      copy: async () => {},
      remove: () =>
        Promise.reject(
          Object.assign(new Error('try later'), {
            code: status,
            statusCode: status,
            $metadata: { httpStatusCode: status, attempts: 1 },
          }),
        ),
    });
    await provider.connect();
    await expect(provider.move!('from', 'to')).rejects.toBeInstanceOf(BackendOutcomeUnknownError);
  });

  it('deletes nothing once the caller was told the call timed out', async () => {
    let removed = 0;
    let finishCopy = (): void => {};
    const copied = new Promise<void>((resolve) => {
      finishCopy = resolve;
    });
    const provider = build({
      copy: () => copied,
      remove: () => {
        removed += 1;
        return Promise.resolve();
      },
    });
    await provider.connect();
    await expect(provider.move!('from', 'to')).rejects.toBeInstanceOf(BackendOutcomeUnknownError);
    finishCopy();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(removed).toBe(0);
  });
});

describe('a missing copy source on azure', () => {
  const copyFault = (statusCode: number, copySourceErrorCode?: string): unknown => ({
    statusCode,
    details: { errorCode: 'CannotVerifyCopySource', copySourceErrorCode },
  });

  it.each([
    ['the source blob is missing', copyFault(404, 'BlobNotFound'), true],
    ['the same under a 500', copyFault(500, 'BlobNotFound'), true],
    ['a 404 without the source code', copyFault(404), true],
    ['a 500 without the source code', copyFault(500), false],
    ['a refused source', copyFault(404, 'AuthenticationFailed'), false],
  ])('%s', (_label, error, expected) => {
    expect(isAzureNotFound(error)).toBe(expected);
  });
});

describe('an azure client that signs on its own', () => {
  const build = (): AzureBlobProvider =>
    new AzureBlobProvider({
      containerName: 'c',
      client: {
        getSignedUrl: () => Promise.resolve('https://own'),
        getContainerClient: () => ({
          getBlockBlobClient: () => ({ generateSasUrl: () => Promise.resolve('https://sdk') }),
        }),
      } as unknown as IAzureBlobClient,
    });

  it('needs a clock only for a download name', async () => {
    const provider = build();
    await provider.connect();
    expect(await provider.getSignedUrl('k', { expiresIn: 60 })).toBe('https://own');
    await expect(
      provider.getSignedUrl('k', { expiresIn: 60, downloadName: 'a.txt' }),
    ).rejects.toThrow('needs a clock');
  });
});

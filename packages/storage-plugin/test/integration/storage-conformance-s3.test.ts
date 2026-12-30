/**
 * Runs the shared {@linkcode STORAGE_CASES} table over the S3/B2 backend
 * through `StorageService`, against the real server at `S3_ENDPOINT_URL`.
 * Every case runs on its own bucket with a unique name, created before
 * and removed after the case, so the table's empty-store assumption
 * holds. Skipped when `S3_ENDPOINT_URL` is unset, like the other real
 * tests.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { S3Client } from '@aws-sdk/client-s3';
import { httpStatusHintOf, InvalidCursorError } from '@setu-ts/common';
import { S3Provider } from '../../src/providers/s3-provider.ts';
import { StorageService } from '../../src/services/storage-service.ts';
import { STORAGE_CASES, type StorageConformanceFeatures } from '../fixtures/storage-conformance.ts';

const endpoint = process.env['S3_ENDPOINT_URL'];
const accessKeyId = process.env['S3_ACCESS_KEY_ID'] ?? 'minioadmin';
const secretAccessKey = process.env['S3_SECRET_ACCESS_KEY'] ?? 'minioadmin';

// `keyWithEmptyPart` is false as measured on MinIO: a put of `a//b`
// answers 400 `XMinioInvalidObjectName` ("Object name contains unsupported
// characters"), so this server does not accept empty key parts.
const FEATURES: StorageConformanceFeatures = {
  keepsAttributes: true,
  signs: true,
  keyWithEmptyPart: false,
};

async function rawClient(): Promise<S3Client> {
  const sdk = await import('@aws-sdk/client-s3');
  return new sdk.S3Client({
    endpoint: endpoint!,
    region: 'us-east-1',
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
  });
}

/** Creates a fresh unique bucket and returns it with its raw client. */
async function freshBucket(): Promise<{ client: S3Client; bucket: string }> {
  const sdk = await import('@aws-sdk/client-s3');
  const client = await rawClient();
  const bucket = `st2c-${crypto.randomUUID()}`;
  await client.send(new sdk.CreateBucketCommand({ Bucket: bucket }));
  return { client, bucket };
}

/** Empties and deletes a bucket, then destroys its client. */
async function removeBucket(client: S3Client, bucket: string): Promise<void> {
  const sdk = await import('@aws-sdk/client-s3');
  try {
    let token: string | undefined;
    for (;;) {
      const page = await client.send(
        new sdk.ListObjectsV2Command({
          Bucket: bucket,
          ...(token === undefined ? {} : { ContinuationToken: token }),
        }),
      );
      const keys = (page.Contents ?? []).map((entry) => ({ Key: entry.Key! }));
      if (keys.length > 0) {
        await client.send(
          new sdk.DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys } }),
        );
      }
      if (page.IsTruncated !== true || page.NextContinuationToken === undefined) break;
      token = page.NextContinuationToken;
    }
    await client.send(new sdk.DeleteBucketCommand({ Bucket: bucket }));
  } finally {
    client.destroy();
  }
}

function providerFor(bucket: string): S3Provider {
  return new S3Provider({
    bucket,
    endpoint,
    region: 'us-east-1',
    accessKeyId,
    secretAccessKey,
  });
}

describe.skipIf(endpoint === undefined)('STORAGE_CASES over S3', () => {
  for (const [name, run] of Object.entries(STORAGE_CASES)) {
    it(name, async () => {
      const { client, bucket } = await freshBucket();
      const provider = providerFor(bucket);
      await provider.connect();
      try {
        await run(new StorageService(provider), FEATURES);
      } finally {
        await provider.disconnect();
        await removeBucket(client, bucket);
      }
    });
  }

  it('a signed URL with a download name answers the Content-Disposition header', async () => {
    const { client, bucket } = await freshBucket();
    const provider = providerFor(bucket);
    await provider.connect();
    try {
      const storage = new StorageService(provider);
      await storage.put('file', new Uint8Array([1, 2, 3]), { contentType: 'text/plain' });
      const url = await storage.getSignedUrl('file', {
        expiresIn: 60,
        downloadName: 'naïve "file".txt',
      });
      const answer = await fetch(url);
      expect(answer.status).toBe(200);
      expect(answer.headers.get('content-disposition')).toBe(
        `attachment; filename="na_ve _file_.txt"; filename*=UTF-8''na%C3%AFve%20%22file%22.txt`,
      );
      expect([...new Uint8Array(await answer.arrayBuffer())]).toEqual([1, 2, 3]);
    } finally {
      await provider.disconnect();
      await removeBucket(client, bucket);
    }
  });

  it('a cursor whose inner value was changed is a 400 cursor error', async () => {
    const { client, bucket } = await freshBucket();
    const provider = providerFor(bucket);
    await provider.connect();
    try {
      const storage = new StorageService(provider);
      await storage.put('k1', new Uint8Array([1]));
      await storage.put('k2', new Uint8Array([2]));
      const first = await storage.list!({ limit: 1 });
      expect(first.cursor).toBeDefined();
      const padded = first.cursor!.replaceAll('-', '+').replaceAll('_', '/');
      const parsed = JSON.parse(
        new TextDecoder().decode(
          Uint8Array.from(atob(padded + '='.repeat((4 - (padded.length % 4)) % 4)), (character) =>
            character.charCodeAt(0),
          ),
        ),
      ) as { v: number; prefix: string; cursor: string };
      let binary = '';
      for (const byte of new TextEncoder().encode(
        JSON.stringify({ ...parsed, cursor: `${parsed.cursor}X` }),
      )) {
        binary += String.fromCharCode(byte);
      }
      const tampered = btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
      let error: Error;
      try {
        await storage.list!({ limit: 1, cursor: tampered });
        throw new Error('expected the tampered cursor to be refused');
      } catch (caught) {
        error = caught as Error;
      }
      expect(error).toBeInstanceOf(InvalidCursorError);
      expect(httpStatusHintOf(error)?.status).toBe(400);
      expect(error.message).not.toContain(parsed.cursor);
    } finally {
      await provider.disconnect();
      await removeBucket(client, bucket);
    }
  });
});

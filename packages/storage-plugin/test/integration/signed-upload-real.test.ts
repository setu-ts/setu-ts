/** Real MinIO signed-upload policy checks. */
import { describe, expect, it } from 'vitest';
import { S3Provider } from '../../src/providers/s3-provider.ts';

const endpoint = process.env['S3_ENDPOINT_URL'];
const bucket = process.env['S3_BUCKET'] ?? 'm149-signed-upload';
const accessKeyId = process.env['S3_ACCESS_KEY_ID'] ?? 'minioadmin';
const secretAccessKey = process.env['S3_SECRET_ACCESS_KEY'] ?? 'minioadmin';

async function ensureBucket(): Promise<void> {
  if (endpoint === undefined) return;
  const sdk = await import('@aws-sdk/client-s3');
  const client = new sdk.S3Client({
    endpoint,
    region: 'us-east-1',
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
  });
  try {
    try {
      await client.send(new sdk.HeadBucketCommand({ Bucket: bucket }));
    } catch {
      await client.send(new sdk.CreateBucketCommand({ Bucket: bucket }));
    }
  } finally {
    client.destroy();
  }
}

describe('REAL MinIO signed uploads', () => {
  it(
    'stores an in-bound POST and refuses an over-bound POST',
    { skip: endpoint === undefined },
    async () => {
      await ensureBucket();
      const provider = new S3Provider({
        bucket,
        endpoint,
        region: 'us-east-1',
        accessKeyId,
        secretAccessKey,
      });
      await provider.connect();
      const within = `m149/${crypto.randomUUID()}/within.txt`;
      const over = `m149/${crypto.randomUUID()}/over.txt`;
      try {
        const post = await provider.getSignedUploadUrl(within, {
          expiresIn: 60,
          maxBytes: 8,
          contentType: 'text/plain',
        });
        const form = new FormData();
        for (const [key, value] of Object.entries(post.fields ?? {})) form.set(key, value);
        form.set('file', new Blob(['12345678'], { type: 'text/plain' }), 'within.txt');
        const accepted = await fetch(post.url, { method: post.method, body: form });
        expect(accepted.ok, await accepted.text()).toBe(true);
        await expect(provider.get(within)).resolves.toEqual(new TextEncoder().encode('12345678'));

        const blocked = await provider.getSignedUploadUrl(over, { expiresIn: 60, maxBytes: 8 });
        const blockedForm = new FormData();
        for (const [key, value] of Object.entries(blocked.fields ?? {}))
          blockedForm.set(key, value);
        blockedForm.set('file', new Blob(['123456789']), 'over.txt');
        const rejected = await fetch(blocked.url, { method: blocked.method, body: blockedForm });
        expect(rejected.ok).toBe(false);
        expect(await rejected.text()).toMatch(/EntityTooLarge|content-length-range|larger than/i);
        await expect(provider.get(over)).resolves.toBeNull();
      } finally {
        await provider.delete(within);
        await provider.delete(over);
        await provider.disconnect();
      }
    },
  );

  it('signs Content-Type into a PUT upload', { skip: endpoint === undefined }, async () => {
    await ensureBucket();
    const provider = new S3Provider({
      bucket,
      endpoint,
      region: 'us-east-1',
      accessKeyId,
      secretAccessKey,
    });
    await provider.connect();
    const key = `m149/${crypto.randomUUID()}/signed-type.txt`;
    try {
      const signed = await provider.getSignedUploadUrl(key, {
        expiresIn: 60,
        contentType: 'text/plain',
      });
      const accepted = await fetch(signed.url, {
        method: signed.method,
        headers: signed.headers,
        body: 'ok',
      });
      expect(accepted.ok, await accepted.text()).toBe(true);
      const rejected = await fetch(signed.url, {
        method: signed.method,
        headers: { 'content-type': 'application/json' },
        body: 'no',
      });
      expect(rejected.status).toBe(403);
      expect(await rejected.text()).toContain('SignatureDoesNotMatch');
      await expect(provider.get(key)).resolves.toEqual(new TextEncoder().encode('ok'));
    } finally {
      await provider.delete(key);
      await provider.disconnect();
    }
  });
});

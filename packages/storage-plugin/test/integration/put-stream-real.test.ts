/** Real MinIO streamed-upload round trip. */
import { createServer, request as httpRequest } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { S3Provider } from '../../src/providers/s3-provider.ts';
import { StorageService } from '../../src/services/storage-service.ts';
import { BackendOutcomeUnknownError } from '@setu-ts/common';
import { UploadSourceStallError } from '../../src/providers/upload-stream.ts';

const endpoint = process.env['S3_ENDPOINT_URL'];
const bucket = process.env['S3_BUCKET'] ?? 'm149-stream-upload';
const accessKeyId = process.env['S3_ACCESS_KEY_ID'] ?? 'minioadmin';
const secretAccessKey = process.env['S3_SECRET_ACCESS_KEY'] ?? 'minioadmin';

async function connect(): Promise<{
  provider: S3Provider;
  client: import('@aws-sdk/client-s3').S3Client;
}> {
  const sdk = await import('@aws-sdk/client-s3');
  const client = new sdk.S3Client({
    endpoint: endpoint!,
    region: 'us-east-1',
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
  });
  try {
    await client.send(new sdk.HeadBucketCommand({ Bucket: bucket }));
  } catch {
    await client.send(new sdk.CreateBucketCommand({ Bucket: bucket }));
  }
  const provider = new S3Provider({
    bucket,
    endpoint,
    region: 'us-east-1',
    accessKeyId,
    secretAccessKey,
  });
  await provider.connect();
  return { provider, client };
}

describe('REAL MinIO putStream', () => {
  it('round trips 20 MiB', { skip: endpoint === undefined }, async () => {
    const { provider, client } = await connect();
    const storage = new StorageService(provider);
    const key = `m149/20mib-${crypto.randomUUID()}.bin`;
    const chunkSize = 1024 * 1024;
    let index = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller): void {
        controller.enqueue(new Uint8Array(chunkSize).fill(index));
        index += 1;
        if (index === 20) controller.close();
      },
    });
    const sdk = await import('@aws-sdk/client-s3');
    try {
      await storage.putStream(key, body, {
        contentType: 'application/octet-stream',
        metadata: { proof: 'stream' },
      });
      const result = await storage.get(key);
      expect(result.byteLength).toBe(20 * chunkSize);
      expect(result.every((byte, position) => byte === Math.floor(position / chunkSize))).toBe(
        true,
      );
      const head = await client.send(new sdk.HeadObjectCommand({ Bucket: bucket, Key: key }));
      expect(head.ContentType).toBe('application/octet-stream');
      expect(head.Metadata).toEqual({ proof: 'stream' });
    } finally {
      await client.send(new sdk.DeleteObjectCommand({ Bucket: bucket, Key: key }));
      client.destroy();
      await provider.disconnect();
    }
  });

  it(
    'aborts a multipart upload when the stream stalls and leaves no orphan parts',
    { skip: endpoint === undefined },
    async () => {
      const { provider, client } = await connect();
      const sdk = await import('@aws-sdk/client-s3');
      const key = `m149/stalled-${crypto.randomUUID()}.bin`;
      const bounded = new S3Provider({
        bucket,
        endpoint,
        region: 'us-east-1',
        accessKeyId,
        secretAccessKey,
        requestTimeoutMs: 1000,
      });
      await bounded.connect();
      let canceled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.enqueue(new Uint8Array(6 * 1024 * 1024));
        },
        cancel(): void {
          canceled = true;
        },
      });
      try {
        const upload = bounded.putStream(key, body);
        // The producer stalled, not MinIO: a named source stall (408).
        const rejection = expect(upload).rejects.toBeInstanceOf(UploadSourceStallError);
        const parts = () =>
          client.send(new sdk.ListMultipartUploadsCommand({ Bucket: bucket, Prefix: key }));
        await expect
          .poll(async () => (await parts()).Uploads?.map((part) => part.Key), {
            timeout: 800,
            interval: 25,
          })
          .toContain(key);
        await rejection;
        expect(canceled).toBe(true);
        expect((await parts()).Uploads ?? []).toEqual([]);
        await expect(provider.exists(key)).resolves.toBe(false);
      } finally {
        client.destroy();
        await bounded.disconnect();
        await provider.disconnect();
      }
    },
  );

  it(
    'aborts a part MinIO never answers once no progress is made for the bound',
    { skip: endpoint === undefined },
    async () => {
      const { provider, client } = await connect();
      const sdk = await import('@aws-sdk/client-s3');
      const key = `m149/stalled-part-${crypto.randomUUID()}.bin`;
      const target = new URL(endpoint!);
      const held: ServerResponse[] = [];
      // Forwards every request to MinIO except part 2, which it never answers:
      // the backend stops mid-upload while the producer has nothing left to send.
      const proxy = createServer((incoming, response) => {
        if (incoming.method === 'PUT' && incoming.url!.includes('partNumber=2')) {
          incoming.resume();
          held.push(response);
          return;
        }
        const upstream = httpRequest(
          {
            host: target.hostname,
            port: target.port,
            method: incoming.method,
            path: incoming.url,
            headers: incoming.headers,
          },
          (answer) => {
            response.writeHead(answer.statusCode!, answer.headers);
            answer.pipe(response);
          },
        );
        incoming.pipe(upstream);
      });
      await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
      const { port } = proxy.address() as AddressInfo;
      const bounded = new S3Provider({
        bucket,
        endpoint: `http://127.0.0.1:${port}`,
        region: 'us-east-1',
        accessKeyId,
        secretAccessKey,
        requestTimeoutMs: 1000,
      });
      await bounded.connect();
      let index = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller): void {
          controller.enqueue(new Uint8Array(1024 * 1024).fill(index));
          index += 1;
          if (index === 12) controller.close();
        },
      });
      const parts = () =>
        client.send(new sdk.ListMultipartUploadsCommand({ Bucket: bucket, Prefix: key }));
      try {
        const started = performance.now();
        const failure = await bounded.putStream(key, body).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(BackendOutcomeUnknownError);
        expect(performance.now() - started).toBeLessThan(10_000);
        expect(held).toHaveLength(1);
        await expect
          .poll(async () => (await parts()).Uploads ?? [], { timeout: 5000, interval: 100 })
          .toEqual([]);
        await expect(provider.exists(key)).resolves.toBe(false);
      } finally {
        proxy.closeAllConnections();
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        client.destroy();
        await bounded.disconnect();
        await provider.disconnect();
      }
    },
  );
});

/**
 * An Azure download whose connection closes half way, through the real
 * `@azure/storage-blob` against a local server. The SDK calls it an
 * `AbortError`, as if the caller had cancelled.
 *
 * @module
 */
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { BackendUnavailableError, httpStatusHintOf } from '@setu-ts/common';
import { AzureBlobProvider } from '../../src/providers/azure-provider.ts';

let server: Server | undefined;

afterEach(async () => {
  const closing = server;
  server = undefined;
  if (closing === undefined) return;
  closing.closeAllConnections();
  await new Promise<void>((resolve) => closing.close(() => resolve()));
});

/** Serves half of every body, then closes the connection or goes silent. */
async function connected(end: 'close' | 'silence', requestTimeoutMs = 10_000) {
  const listening = createServer((_req, res) => {
    res.writeHead(200, {
      'content-length': '2000',
      etag: '"1"',
      'last-modified': new Date(0).toUTCString(),
      'x-ms-blob-type': 'BlockBlob',
    });
    res.write(new Uint8Array(1000));
    if (end === 'close') setTimeout(() => res.destroy(), 20);
  });
  server = listening;
  await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', resolve));
  const { port } = listening.address() as { port: number };
  const provider = new AzureBlobProvider(
    {
      containerName: 'c',
      connectionString:
        `DefaultEndpointsProtocol=http;AccountName=a;AccountKey=${btoa('key')};` +
        `BlobEndpoint=http://127.0.0.1:${port}/a;`,
      requestTimeoutMs,
    },
    () => Date.now(),
  );
  await provider.connect();
  return provider;
}

const failureOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

function expectUnavailable(error: unknown, operation: string): void {
  expect(error).toBeInstanceOf(BackendUnavailableError);
  expect(httpStatusHintOf(error)?.status).toBe(503);
  expect((error as BackendUnavailableError).source).toBe(`storage-plugin (azure): ${operation}`);
}

describe('an Azure download cut off half way', () => {
  it('is an unavailable backend from get()', async () => {
    const provider = await connected('close');
    const error = await failureOf(provider.get('half'));
    expectUnavailable(error, 'get');
    expect(((error as Error).cause as Error).cause).toMatchObject({ name: 'AbortError' });
  });

  it('is an unavailable backend in a stream already handed over', async () => {
    const provider = await connected('close');
    const stream = await provider.getStream('half');
    expectUnavailable(await failureOf(new Response(stream).arrayBuffer()), 'getStream');
  });

  it("is the provider's own timeout when its bound ends the download", async () => {
    const provider = await connected('silence', 200);
    const error = await failureOf(provider.get('half'));
    expectUnavailable(error, 'get');
    expect((error as Error).cause).toMatchObject({ name: 'StorageDeadlineError' });
  });
});

/**
 * Runs the shared {@linkcode STORAGE_CASES} table over the Azure backend
 * through `StorageService`, against the emulator at
 * `AZURITE_CONNECTION_STRING`. Every case runs on its own container with a
 * unique name, created before and removed after the case, so the table's
 * empty-store assumption holds. Skipped when `AZURITE_CONNECTION_STRING` is
 * unset, like the other real tests.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { BlobServiceClient } from '@azure/storage-blob';
import { AzureBlobProvider } from '../../src/providers/azure-provider.ts';
import { StorageService } from '../../src/services/storage-service.ts';
import { STORAGE_CASES, type StorageConformanceFeatures } from '../fixtures/storage-conformance.ts';

const connectionString = process.env['AZURITE_CONNECTION_STRING'];
const NOW = (): number => performance.timeOrigin + performance.now();

// Measured on Azurite: `put` keeps the content type and metadata, keys
// with an empty part are accepted, and a signed URL (the connection
// string carries an account key) is fetchable.
const FEATURES: StorageConformanceFeatures = {
  keepsAttributes: true,
  signs: true,
  keyWithEmptyPart: true,
  ordersByUtf16: true,
};

/** Creates a fresh unique container on the emulator. */
async function freshContainer(): Promise<string> {
  const containerName = `st2e-${crypto.randomUUID()}`;
  await BlobServiceClient.fromConnectionString(connectionString!)
    .getContainerClient(containerName)
    .create();
  return containerName;
}

/** Deletes a container (and every blob in it). */
async function removeContainer(containerName: string): Promise<void> {
  await BlobServiceClient.fromConnectionString(connectionString!)
    .getContainerClient(containerName)
    .delete();
}

function providerFor(containerName: string): AzureBlobProvider {
  return new AzureBlobProvider({ containerName, connectionString }, NOW);
}

describe.skipIf(connectionString === undefined)('STORAGE_CASES over Azure', () => {
  for (const [name, run] of Object.entries(STORAGE_CASES)) {
    it(name, async () => {
      const containerName = await freshContainer();
      const provider = providerFor(containerName);
      await provider.connect();
      try {
        await run(new StorageService(provider), FEATURES);
      } finally {
        await provider.disconnect();
        await removeContainer(containerName);
      }
    });
  }

  it('a signed URL with a download name answers the Content-Disposition header', async () => {
    const containerName = await freshContainer();
    const provider = providerFor(containerName);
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
      await removeContainer(containerName);
    }
  });
});

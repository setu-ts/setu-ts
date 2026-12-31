/**
 * Runs the shared {@linkcode STORAGE_CASES} table over the GCS backend
 * through `StorageService`, against the emulator at `GCS_EMULATOR_URL`.
 * Every case runs on its own bucket with a unique name, created before
 * and removed after the case, so the table's empty-store assumption
 * holds. Skipped when `GCS_EMULATOR_URL` is unset, like the other real
 * tests. The endpoint is used without auth (`endpointAuth: false`).
 *
 * @module
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GcsProvider } from '../../src/providers/gcs-provider.ts';
import { StorageService } from '../../src/services/storage-service.ts';
import { STORAGE_CASES, type StorageConformanceFeatures } from '../fixtures/storage-conformance.ts';

const endpoint = process.env['GCS_EMULATOR_URL'];
const NOW = (): number => performance.timeOrigin + performance.now();

// Measured on fake-gcs-server: its resumable upload, which `put` uses here,
// loses the content type, so attributes have their own test below. Keys with
// an empty part are accepted, and a signed URL (with a throw-away key) is
// fetchable.
const FEATURES: StorageConformanceFeatures = {
  keepsAttributes: false,
  signs: true,
  keyWithEmptyPart: true,
};

/** Creates a fresh unique bucket on the emulator. */
async function freshBucket(): Promise<string> {
  const bucket = `st2d-${crypto.randomUUID()}`;
  const created = await fetch(`${endpoint}/storage/v1/b?project=p`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: bucket }),
  });
  expect(created.ok).toBe(true);
  return bucket;
}

/** Empties and deletes a bucket, through the real SDK. */
async function removeBucket(bucket: string): Promise<void> {
  // Only called from the `skipIf(endpoint === undefined)` describe, so the
  // endpoint is set here.
  if (endpoint === undefined) throw new Error('GCS_EMULATOR_URL is not set');
  const { Storage } = await import('@google-cloud/storage');
  const storage = new Storage({
    apiEndpoint: endpoint,
    useAuthWithCustomEndpoint: false,
    retryOptions: { autoRetry: false },
  });
  const handle = storage.bucket(bucket);
  let pageToken: string | undefined;
  for (;;) {
    const [files, nextQuery] = await handle.getFiles({
      autoPaginate: false,
      ...(pageToken === undefined ? {} : { pageToken }),
    });
    for (const file of files) await file.delete();
    if (nextQuery?.pageToken === undefined) break;
    pageToken = nextQuery.pageToken;
  }
  await handle.delete();
}

function providerFor(bucket: string): GcsProvider {
  return new GcsProvider(
    { bucket, projectId: 'p', endpoint, endpointAuth: false },
    NOW,
    undefined,
    {},
  );
}

describe.skipIf(endpoint === undefined)('STORAGE_CASES over GCS', () => {
  // The emulator checks no signature, but the SDK still needs a key to
  // sign with: a throw-away service-account key, like cloud-standin.
  // Set for the whole file, so the table's signing cases can sign too.
  let keyDir: string | undefined;
  let previousCredentials: string | undefined;
  beforeAll(() => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    keyDir = mkdtempSync(join(tmpdir(), 'gcs-key-'));
    writeFileSync(
      join(keyDir, 'key.json'),
      JSON.stringify({
        type: 'service_account',
        project_id: 'p',
        client_email: 'signer@p.iam.gserviceaccount.com',
        private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      }),
    );
    previousCredentials = process.env['GOOGLE_APPLICATION_CREDENTIALS'];
    process.env['GOOGLE_APPLICATION_CREDENTIALS'] = join(keyDir, 'key.json');
  });
  afterAll(() => {
    if (previousCredentials === undefined) delete process.env['GOOGLE_APPLICATION_CREDENTIALS'];
    else process.env['GOOGLE_APPLICATION_CREDENTIALS'] = previousCredentials;
    if (keyDir !== undefined) rmSync(keyDir, { recursive: true, force: true });
  });

  for (const [name, run] of Object.entries(STORAGE_CASES)) {
    it(name, async () => {
      const bucket = await freshBucket();
      const provider = providerFor(bucket);
      await provider.connect();
      try {
        await run(new StorageService(provider), FEATURES);
      } finally {
        await provider.disconnect();
        await removeBucket(bucket);
      }
    });
  }

  it('copy and move keep the type and metadata, and stay in the bucket', async () => {
    const bucket = await freshBucket();
    const provider = providerFor(bucket);
    await provider.connect();
    try {
      const { Storage } = await import('@google-cloud/storage');
      const sdk = new Storage({ apiEndpoint: endpoint!, useAuthWithCustomEndpoint: false });
      await sdk
        .bucket(bucket)
        .file('source')
        .save(new Uint8Array([1, 2]), {
          resumable: false,
          contentType: 'text/plain',
          metadata: { metadata: { Note: 'kept' } },
        });
      const storage = new StorageService(provider);
      // The SDK reads a text destination starting with `gs://` as an address.
      const target = 'gs://other/target';
      await storage.copy!('source', target);
      expect(await storage.stat!(target)).toMatchObject({
        size: 2,
        contentType: 'text/plain',
        metadata: { note: 'kept' },
      });
      await storage.move!(target, 'moved');
      expect(await storage.stat!('moved')).toMatchObject({
        contentType: 'text/plain',
        metadata: { note: 'kept' },
      });
      expect(await storage.exists(target)).toBe(false);
    } finally {
      await provider.disconnect();
      await removeBucket(bucket);
    }
  });

  it('a signed URL with a download name answers the Content-Disposition header', async () => {
    const bucket = await freshBucket();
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
      await removeBucket(bucket);
    }
  });
});

import { WorkersResponse } from '../../../../../test/node-helpers.ts';
import { afterAll, beforeAll } from 'vitest';
const nativeResponse = globalThis.Response;
beforeAll(() => {
  globalThis.Response = WorkersResponse;
});
afterAll(() => {
  globalThis.Response = nativeResponse;
});
/**
 * `R2Storage` against a fake bucket whose `delete` returns void and reports
 * nothing, exactly as the real binding does — which is the reason the store
 * heads first.
 */

import { describe, expect, it } from 'vitest';

import { httpStatusHintOf, StorageObjectNotFoundError } from '@setu-ts/common';
import { CloudflareUnsupportedError, R2Storage } from '../../../src/index.ts';
import { FakeR2, readAll } from '../../fakes.ts';

const BYTES = new Uint8Array([1, 2, 3, 4]);

describe('R2Storage', () => {
  it('writes and reads bytes back', async () => {
    const bucket = new FakeR2();
    const storage = new R2Storage(bucket);

    await storage.put('a.bin', BYTES);
    expect(await storage.get('a.bin')).toEqual(BYTES);
  });

  it.each([' leading', 'trailing ', 'café', 'text/plain\n'])(
    'refuses content type %j before writing to R2',
    async (contentType) => {
      const bucket = new FakeR2();
      const storage = new R2Storage(bucket);
      const body = new Response(BYTES).body!;
      for (const run of [
        () => storage.put('a.bin', BYTES, { contentType }),
        () => storage.putStream('a.bin', body, { contentType }),
        () => storage.getSignedUploadUrl('a.bin', { contentType, expiresIn: 30 }),
      ]) {
        const error: unknown = await run().catch((caught: unknown) => caught);
        expect(httpStatusHintOf(error)?.status).toBe(400);
        expect((error as Error).message).not.toContain(contentType);
      }
      expect(body.locked).toBe(false);
      expect(bucket.objects.size).toBe(0);
    },
  );

  it('throws the portable not-found error for a missing object, served as 404', async () => {
    const storage = new R2Storage(new FakeR2());
    // IStorage.get is contracted as Promise<Uint8Array> with no null arm. The
    // same class every storage-plugin provider throws (V13-217).
    const error: unknown = await storage.get('users/42/missing.bin').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StorageObjectNotFoundError);
    expect((error as StorageObjectNotFoundError).key).toBe('users/42/missing.bin');
    const hint = httpStatusHintOf(error);
    expect(hint?.status).toBe(404);
    // The key can name a user or a document: never in the served detail.
    expect(hint?.detail).toBe('The requested object was not found.');
    expect(JSON.stringify(hint)).not.toContain('users/42');
  });

  it('streams an object without buffering it', async () => {
    const bucket = new FakeR2();
    const storage = new R2Storage(bucket);
    await storage.put('a.bin', BYTES);

    const stream = await storage.getStream('a.bin');
    expect(stream).toBeInstanceOf(ReadableStream);
    expect(await readAll(stream)).toEqual(BYTES);
  });

  it('throws from getStream for a missing object', async () => {
    const storage = new R2Storage(new FakeR2());
    await expect(storage.getStream('missing.bin')).rejects.toBeInstanceOf(
      StorageObjectNotFoundError,
    );
  });

  it('reports existence', async () => {
    const storage = new R2Storage(new FakeR2());
    expect(await storage.exists('a.bin')).toBe(false);
    await storage.put('a.bin', BYTES);
    expect(await storage.exists('a.bin')).toBe(true);
  });

  it('reports from delete() whether the object existed, heading first', async () => {
    const bucket = new FakeR2();
    const storage = new R2Storage(bucket);
    await storage.put('a.bin', BYTES);

    expect(await storage.delete('a.bin')).toBe(true);
    // R2's own delete resolves for an absent key and says nothing, so a second
    // call must come back false from the head, not from the delete.
    expect(await storage.delete('a.bin')).toBe(false);
    expect(bucket.deletes).toEqual(['a.bin', 'a.bin']);
  });

  it('applies the configured prefix on every path', async () => {
    const bucket = new FakeR2();
    const storage = new R2Storage(bucket, { prefix: 'uploads/' });

    await storage.put('a.bin', BYTES);
    expect([...bucket.objects.keys()]).toEqual(['uploads/a.bin']);

    expect(await storage.get('a.bin')).toEqual(BYTES);
    expect(await storage.exists('a.bin')).toBe(true);
    expect(await readAll(await storage.getStream('a.bin'))).toEqual(BYTES);
    expect(await storage.delete('a.bin')).toBe(true);
    expect(bucket.deletes).toEqual(['uploads/a.bin']);
  });

  it('refuses to presign, because the R2 binding has no such operation', async () => {
    const storage = new R2Storage(new FakeR2());

    await expect(storage.getSignedUrl('a.bin', { expiresIn: 600 })).rejects.toBeInstanceOf(
      CloudflareUnsupportedError,
    );
    // The message must point at the alternatives, not just refuse.
    await storage.getSignedUrl('a.bin', { expiresIn: 600 }).catch((error: unknown) => {
      expect(String(error)).toContain('getStream');
      expect(String(error)).toContain('custom domain');
    });
  });
});

describe('R2Storage — object attributes (X8-6)', () => {
  it('should translate contentType into R2 httpMetadata and metadata into customMetadata', async () => {
    // R2 spells these differently from every other backend, so forwarding
    // `PutObjectOptions` unchanged would store nothing: the content type lives
    // under `httpMetadata`, user metadata under `customMetadata`.
    const bucket = new FakeR2();
    const storage = new R2Storage(bucket);

    await storage.put('avatars/ada.png', new Uint8Array([1, 2, 3]), {
      contentType: 'image/png',
      metadata: { owner: 'ada' },
    });

    expect(bucket.putOptions.get('avatars/ada.png')).toEqual({
      httpMetadata: { contentType: 'image/png' },
      customMetadata: { owner: 'ada' },
    });
  });

  it('should send an empty options bag when the caller supplies no attributes', async () => {
    const bucket = new FakeR2();
    const storage = new R2Storage(bucket);

    await storage.put('raw.bin', new Uint8Array([1]));

    expect(bucket.putOptions.get('raw.bin')).toEqual({});
  });
});

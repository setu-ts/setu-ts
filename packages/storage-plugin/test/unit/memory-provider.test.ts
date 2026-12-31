/**
 * Tests for {@linkcode MemoryProvider}.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { MemoryProvider } from '../../src/providers/memory-provider.ts';
import { StorageService } from '../../src/services/storage-service.ts';

describe('MemoryProvider', () => {
  it('connects without error', async () => {
    const provider = new MemoryProvider();
    await provider.connect();
    expect(provider.isReady()).toBe(true);
  });

  it('disconnects without error', async () => {
    const provider = new MemoryProvider();
    await provider.connect();
    await provider.disconnect();
  });

  it('put → get read-back round-trip', async () => {
    const provider = new MemoryProvider();
    const data = new Uint8Array([1, 2, 3, 4, 5]);
    await provider.put('test-key', data);
    const result = await provider.get('test-key');
    expect(result).toEqual(data);
  });

  it('delete returns true when key exists', async () => {
    const provider = new MemoryProvider();
    await provider.put('key', new Uint8Array([1]));
    const deleted = await provider.delete('key');
    expect(deleted).toBe(true);
  });

  it('delete returns false when key does not exist', async () => {
    const provider = new MemoryProvider();
    const deleted = await provider.delete('nonexistent');
    expect(deleted).toBe(false);
  });

  it('exists returns true for present key', async () => {
    const provider = new MemoryProvider();
    await provider.put('key', new Uint8Array([1]));
    expect(await provider.exists('key')).toBe(true);
  });

  it('exists returns false for absent key', async () => {
    const provider = new MemoryProvider();
    expect(await provider.exists('absent')).toBe(false);
  });

  it('get returns null for absent key', async () => {
    const provider = new MemoryProvider();
    const result = await provider.get('absent');
    expect(result).toBeNull();
  });

  it('getSignedUrl returns memory:// URL with expires', async () => {
    const provider = new MemoryProvider();
    const url = await provider.getSignedUrl('hello/world.txt', { expiresIn: 3600 });
    expect(url).toMatch(/^memory:\/\/.*\?expires=\d+$/);
  });

  it('getSignedUrl computes expiry from the injected clock (runtime.now), not Date.now', async () => {
    // Fixed epoch-ms clock → expiry is epoch-seconds + expiresIn, deterministic.
    const provider = new MemoryProvider(() => 1_700_000_000_000);
    const url = await provider.getSignedUrl('a.txt', { expiresIn: 3600 });
    expect(url).toBe('memory://a.txt?expires=1700003600');
  });

  it('not-connected put/get still works (no connection gating)', async () => {
    // MemoryProvider doesn't gate on connected state.
    const provider = new MemoryProvider();
    await provider.put('k', new Uint8Array([99]));
    expect(await provider.get('k')).toEqual(new Uint8Array([99]));
  });
});

describe('MemoryProvider keeps its own copy of the bytes', () => {
  it('put stores a copy: writing into the caller array afterwards changes nothing', async () => {
    const provider = new MemoryProvider();
    const data = new Uint8Array([1, 2, 3]);
    await provider.put('k', data);
    data[0] = 99;
    data.fill(7);
    expect(await provider.get('k')).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('get returns a copy: writing into the returned array changes nothing', async () => {
    const provider = new MemoryProvider();
    await provider.put('k', new Uint8Array([1, 2, 3]));
    const first = (await provider.get('k'))!;
    first[0] = 99;
    first.fill(7);
    expect(await provider.get('k')).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('two gets are independent copies', async () => {
    const provider = new MemoryProvider();
    await provider.put('k', new Uint8Array([1, 2, 3]));
    const a = (await provider.get('k'))!;
    const b = (await provider.get('k'))!;
    expect(a).not.toBe(b);
    a[0] = 99;
    expect(b[0]).toBe(1);
  });

  it('putStream stores a copy of the collected body', async () => {
    const provider = new MemoryProvider();
    const chunk = new Uint8Array([4, 5, 6]);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.close();
      },
    });
    await provider.putStream('k', body);
    chunk.fill(7);
    expect(await provider.get('k')).toEqual(new Uint8Array([4, 5, 6]));
  });

  it('the service buffered getStream hands a copy, not the stored array', async () => {
    // MemoryProvider has no native getStream, so StorageService.getStream wraps
    // get — the copy must survive that path too.
    const provider = new MemoryProvider();
    const service = new StorageService(provider);
    await service.put('k', new Uint8Array([1, 2, 3]));
    const stream = await service.getStream('k');
    const reader = stream.getReader();
    const { value } = await reader.read();
    value!.fill(7);
    await reader.cancel();
    expect(await service.get('k')).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe('MemoryProvider cursors', () => {
  it('ends the listing when a key starts with a byte order mark', async () => {
    const provider = new MemoryProvider();
    await provider.connect();
    for (const key of ['a', '\u{feff}b', '\u{feff}c']) await provider.put(key, new Uint8Array([1]));
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await provider.list({ limit: 1, ...(cursor === undefined ? {} : { cursor }) });
      seen.push(...page.objects.map((object) => object.key));
      cursor = page.cursor;
    } while (cursor !== undefined && seen.length < 10);
    expect(seen).toEqual(['a', '\u{feff}b', '\u{feff}c']);
  });
});

describe('MemoryProvider given a Node Buffer', () => {
  it('keeps every object apart from the buffer, its copies and what it hands out', async () => {
    const provider = new MemoryProvider();
    await provider.connect();
    const source = Buffer.from([1, 2, 3]);
    await provider.put('a', source);
    await provider.copy('a', 'b');
    source.fill(9);
    (await provider.get('a'))!.fill(8);
    const range = await provider.getRange('a', { start: 0 });
    new Uint8Array((await range!.getReader().read()).value!.buffer).fill(7);
    expect(await provider.get('a')).toEqual(new Uint8Array([1, 2, 3]));
    expect(await provider.get('b')).toEqual(new Uint8Array([1, 2, 3]));
  });
});

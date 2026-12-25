/**
 * Tests for {@linkcode GcsProvider}, {@linkcode adaptGcsModule},
 * {@linkcode validateGcsClient}, and guarded real-import path.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import type { IGcsClient } from '../../src/interfaces/index.ts';
import {
  adaptGcsModule,
  GcsProvider,
  loadGcsModule,
  sessionRequestSignal,
  validateGcsClient,
} from '../../src/providers/gcs-provider.ts';

describe('validateGcsClient', () => {
  it('returns true for a valid client', () => {
    const client = { bucket: () => ({}) };
    expect(validateGcsClient(client)).toBe(true);
  });

  it('returns false for missing method', () => {
    const client = { nope: () => {} };
    expect(validateGcsClient(client)).toBe(false);
  });

  it('returns false for null', () => {
    expect(validateGcsClient(null)).toBe(false);
  });
});

describe('adaptGcsModule', () => {
  function buildFakeGcs() {
    const store = new Map<string, Uint8Array>();
    /** What `save` was handed alongside the bytes, per key — the X8-6 evidence. */
    const savedOptions = new Map<string, Record<string, unknown>>();

    return {
      mod: {
        Storage: class {
          constructor(_config: { projectId?: string }) {
            // no-op for fake
          }
          bucket(_name?: unknown): {
            file(name: string): {
              getMetadata(): Promise<[Record<string, unknown>]>;
              download(): Promise<{ body: Uint8Array | NodeJS.ReadableStream }>;
              save(
                data: Uint8Array,
                options: Record<string, unknown>,
                cb: (err: Error | null) => void,
              ): void;
              delete(cb?: (err: Error | null) => void): Promise<void>;
              getSignedUrl(
                config: { action: string; expires: number },
                cb: (err: Error | null, url?: string) => void,
              ): void;
              createReadStream(): { on(event: string, fn: (...args: unknown[]) => void): void };
            };
          } {
            return {
              file(name: string) {
                return {
                  getMetadata() {
                    if (!store.has(name)) throw Object.assign(new Error('ENOENT'), { code: 404 });
                    return Promise.resolve([{}]);
                  },
                  download() {
                    const data = store.get(name);
                    if (data === undefined) throw Object.assign(new Error('ENOENT'), { code: 404 });
                    return Promise.resolve({ body: data });
                  },
                  save(
                    data: Uint8Array,
                    options: Record<string, unknown>,
                    cb: (err: Error | null) => void,
                  ) {
                    store.set(name, data);
                    savedOptions.set(name, options);
                    cb(null);
                  },
                  delete(cb?: (err: Error | null) => void) {
                    if (cb) {
                      store.delete(name);
                      cb(null);
                    }
                    return Promise.resolve();
                  },
                  getSignedUrl(
                    config: { action: string; expires: number },
                    cb: (err: Error | null, url?: string) => void,
                  ) {
                    const params = new URLSearchParams(config as unknown as Record<string, string>);
                    cb(null, `https://signed.url/${name}?${params.toString()}`);
                  },
                  createReadStream() {
                    const data = store.get(name);
                    if (data === undefined) throw Object.assign(new Error('ENOENT'), { code: 404 });
                    let emitted = false;
                    return {
                      on(event: string, fn: (...args: unknown[]) => void) {
                        if (!emitted && event === 'data') {
                          emitted = true;
                          setTimeout(() => fn(data), 0);
                          setTimeout(() => fn(), 2);
                        }
                      },
                      [Symbol.asyncIterator]() {
                        return {
                          next() {
                            if (!emitted) {
                              emitted = true;
                              return Promise.resolve({ done: false, value: data });
                            }
                            return Promise.resolve({ done: true, value: undefined });
                          },
                        };
                      },
                    } as unknown as NodeJS.ReadableStream & AsyncIterable<Uint8Array>;
                  },
                };
              },
            };
          }
        },
      } as unknown as import('../../src/providers/gcs-provider.ts').GcsSdkModule,
      store,
      savedOptions,
    };
  }

  it('save adapts to callback-based SDK save via facade', () => {
    const result = buildFakeGcs();
    const facade = adaptGcsModule(result.mod, { bucket: 'my-bucket' });
    const fileHandle = (
      facade.bucket() as unknown as {
        file: (n: string) => {
          save: (d: Uint8Array, o: Record<string, unknown>, cb: (e: Error | null) => void) => void;
        };
      }
    ).file('cb-save.bin');
    let gotError: Error | null = null;
    fileHandle.save(new Uint8Array([77]), {}, (err: Error | null) => {
      gotError = err;
    });
    expect(gotError).toBeNull();
    expect(result.store.get('cb-save.bin')).toEqual(new Uint8Array([77]));
  });

  it('save → download round-trip', () => {
    const result = buildFakeGcs();
    const facade = adaptGcsModule(result.mod, { bucket: 'my-bucket' });
    const bucketHandle = facade.bucket() as unknown as {
      file: (n: string) => {
        save: (d: Uint8Array, o: Record<string, unknown>, cb: (e: Error | null) => void) => void;
      };
    };
    bucketHandle.file('test.bin').save(new Uint8Array([5, 6, 7]), {}, () => {});
    expect(result.store.get('test.bin')).toEqual(new Uint8Array([5, 6, 7]));
  });

  it('download throws ENOENT when absent', async () => {
    const result = buildFakeGcs();
    const facade = adaptGcsModule(result.mod, { bucket: 'my-bucket' });
    const bucketHandle = facade.bucket() as unknown as {
      file: (n: string) => { download: () => Promise<{ body: unknown }> };
    };
    await expect(bucketHandle.file('missing').download()).rejects.toThrow('ENOENT');
  });

  it('getMetadata throws when absent', async () => {
    const result = buildFakeGcs();
    const facade = adaptGcsModule(result.mod, { bucket: 'my-bucket' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fileHandle = (facade.bucket() as any).file('nope');
    await expect(fileHandle.getMetadata()).rejects.toThrow('ENOENT');
  });

  it('delete resolves when present', async () => {
    const result = buildFakeGcs();
    const facade = adaptGcsModule(result.mod, { bucket: 'my-bucket' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fileHandle = (facade.bucket() as any).file('to-delete');
    result.store.set('to-delete', new Uint8Array([1]));
    await fileHandle.delete();
    expect(result.store.has('to-delete')).toBe(false);
  });

  it('getSignedUrl returns signed URL', async () => {
    const result = buildFakeGcs();
    const facade = adaptGcsModule(result.mod, { bucket: 'my-bucket' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fileHandle = (facade.bucket() as any).file('sig-url.bin');
    const [url] = await fileHandle.getSignedUrl({ action: 'read', expires: Date.now() + 3600000 });
    expect(url).toContain('signed.url');
  });

  it('V13-234: GcsProvider.getSignedUrl passes expires in epoch milliseconds', async () => {
    let capturedExpires: number | undefined;
    // Inject a pre-adapted facade directly — avoids adaptGcsModule's callback wrapping.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const facade: any = {
      bucket() {
        return {
          file() {
            return {
              getSignedUrl(cfg: { action: string; expires: number }) {
                capturedExpires = cfg.expires;
                return Promise.resolve(['https://signed.url/path?sig=abc']);
              },
              download() {
                return Promise.resolve({ body: new Uint8Array() });
              },
              save(_d: Uint8Array, _o: Record<string, unknown>, cb: (e: Error | null) => void) {
                cb(null);
              },
              delete(cb: (e: Error | null) => void) {
                cb(null);
                return Promise.resolve();
              },
              getMetadata() {
                return Promise.resolve([{}]);
              },
              createReadStream() {
                return {} as unknown as NodeJS.ReadableStream;
              },
            };
          },
        };
      },
    };
    const provider = new GcsProvider(
      {
        bucket: 'my-bucket',
        client: facade as unknown as IGcsClient,
      },
      () => Date.now(),
    );
    await provider.connect();
    const before = Date.now();
    await provider.getSignedUrl('obj.txt', { expiresIn: 3600 });
    const after = Date.now();
    // The SDK reads a numeric `expires` as epoch MILLISECONDS (`new Date(expires)`);
    // epoch seconds put the expiry in January 1970 and the SDK refuses it.
    expect(capturedExpires).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(capturedExpires).toBeLessThanOrEqual(after + 3_600_000);
  });
});

describe('GcsProvider', () => {
  it('connect with injected client succeeds', async () => {
    const fakeClient = { bucket: () => ({}) };
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient as unknown as IGcsClient });
    await provider.connect();
    expect(provider.isReady()).toBe(true);
  });

  it('connect with invalid injected client throws', async () => {
    const provider = new GcsProvider({
      bucket: 'b',
      client: { nope: () => {} } as unknown as IGcsClient,
    });
    await expect(provider.connect()).rejects.toThrow(
      'Injected GCS client is missing required method',
    );
  });

  it('not-connected operations reject', async () => {
    const provider = new GcsProvider({ bucket: 'b' });
    await expect(provider.put('k', new Uint8Array())).rejects.toThrow('not connected');
  });

  it('loadGcsModule enters the real import path', async () => {
    try {
      const mod = await loadGcsModule();
      expect(mod.Storage).toBeDefined();
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
    }
  });

  it('put delegates to injected client', async () => {
    let putCalled = false;
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            cb: (err: Error | null) => void,
          ) => {
            putCalled = true;
            cb(null);
          },
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    await provider.put('myfile', new Uint8Array([1, 2, 3]));
    expect(putCalled).toBe(true);
  });

  it('get returns data via injected client', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            _cb: (err: Error | null) => void,
          ) => {},
          download: () => Promise.resolve({ body: new Uint8Array([77, 88]) }),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => ({ on: () => {} }),
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    const result = await provider.get('getfile');
    expect(result).toEqual(new Uint8Array([77, 88]));
  });

  it('get handles body that is not a Uint8Array (Buffer-like)', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            _cb: (err: Error | null) => void,
          ) => {},
          download: () => {
            // Return an array-like object that is NOT instanceof Uint8Array but is array-convertible.
            return Promise.resolve({ body: [200, 210] as unknown as Uint8Array });
          },
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => ({ on() {} }),
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    // The fake returns a Buffer-like object which is NOT instanceof Uint8Array,
    // so the source code wraps it: new Uint8Array(body).
    const result = await provider.get('buffer-body');
    expect(result).toEqual(new Uint8Array([200, 210]));
  });

  it('get returns null on not-found error', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            _cb: (err: Error | null) => void,
          ) => {},
          download: () => Promise.reject(Object.assign(new Error('Not Found'), { code: 404 })),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => ({ on: () => {} }),
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    const result = await provider.get('missing-file');
    expect(result).toBeNull();
  });

  it('delete returns true from injected client', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            _cb: (err: Error | null) => void,
          ) => {},
          download: () => Promise.resolve({ body: new Uint8Array([]) }),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => ({ on: () => {} }),
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    const result = await provider.delete('del-me');
    expect(result).toBe(true);
  });

  it('delete rejects, naming the provider, when the backend fails (V13-245)', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            _cb: (err: Error | null) => void,
          ) => {},
          download: () => Promise.resolve({ body: new Uint8Array([]) }),
          delete: () => Promise.reject(new Error('network error')),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => ({ on: () => {} }),
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    const result = await provider.delete('fail-del').catch((e: Error) => e.message);
    expect(result).toMatch(/^storage-plugin \(gcs\): delete failed: network error/);
  });

  it('exists returns true from injected client', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            _cb: (err: Error | null) => void,
          ) => {},
          download: () => Promise.resolve({ body: new Uint8Array([]) }),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => ({ on: () => {} }),
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    const result = await provider.exists('ex-file');
    expect(result).toBe(true);
  });

  it('exists rejects, naming the provider, when the backend fails (V13-245)', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            _cb: (err: Error | null) => void,
          ) => {},
          download: () => Promise.resolve({ body: new Uint8Array([]) }),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.reject(new Error('ENOENT')),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => ({ on: () => {} }),
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    const result = await provider.exists('nope-file').catch((e: Error) => e.message);
    expect(result).toMatch(/^storage-plugin \(gcs\): exists failed: ENOENT/);
  });

  it('getSignedUrl returns signed URL', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            _cb: (err: Error | null) => void,
          ) => {},
          download: () => Promise.resolve({ body: new Uint8Array([]) }),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://signed.gcs.url/myfile?token=abc']),
          createReadStream: () => ({ on: () => {} }),
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient }, () => 0);
    await provider.connect();
    const url = await provider.getSignedUrl('myfile', { expiresIn: 3600 });
    expect(url).toContain('signed.gcs.url');
  });

  it('getStream returns ReadableStream from injected client', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            _cb: (err: Error | null) => void,
          ) => {},
          download: () => Promise.resolve({ body: new Uint8Array([]) }),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => {
            // Simulate a real GCS read stream (a node Readable): both the
            // event contract AND the async-iteration contract the provider's
            // wrapper drives.
            let dataRegistered = false;
            let endRegistered = false;
            let iterated = false;
            return {
              on(event: string, fn: (arg?: unknown) => void) {
                if (event === 'data' && !dataRegistered) {
                  dataRegistered = true;
                  fn(new Uint8Array([100, 200, 255]));
                }
                if (event === 'end' && !endRegistered) {
                  endRegistered = true;
                  fn();
                }
              },
              [Symbol.asyncIterator]() {
                return {
                  next() {
                    if (!iterated) {
                      iterated = true;
                      return Promise.resolve({
                        done: false,
                        value: new Uint8Array([100, 200, 255]),
                      });
                    }
                    return Promise.resolve({ done: true, value: undefined });
                  },
                };
              },
            } as unknown as NodeJS.ReadableStream;
          },
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    const stream = await provider.getStream('stream-file');
    expect(stream).toBeDefined();
    if (stream) {
      const reader = stream.getReader();
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      expect(chunk.value).toEqual(new Uint8Array([100, 200, 255]));
      const done = await reader.read();
      expect(done.done).toBe(true);
    }
  });

  it('put calls save callback with error', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            cb: (err: Error | null) => void,
          ) => {
            cb(new Error('save failed'));
          },
          download: () => Promise.resolve({ body: new Uint8Array([]) }),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => ({ on() {} }),
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    await expect(provider.put('fail-save', new Uint8Array([1]))).rejects.toThrow('save failed');
  });

  it('put resolves when save callback receives null error', async () => {
    let saveCb: ((err: Error | null) => void) | null = null;
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save(
            _data: Uint8Array,
            _options: Record<string, unknown>,
            cb: (err: Error | null) => void,
          ) {
            // Store the callback and invoke it asynchronously, mimicking real GCS SDK behavior.
            saveCb = cb;
            queueMicrotask(() => cb(null));
          },
          download: () => Promise.resolve({ body: new Uint8Array([]) }),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => ({ on() {} }),
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    await provider.put('cb-save', new Uint8Array([2]));
    expect(saveCb).not.toBeNull();
  });

  it('get returns body that wraps via new Uint8Array', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            _cb: (err: Error | null) => void,
          ) => {},
          // Return a non-Uint8Array body (simulates Node.js Buffer which IS Uint8Array
          // in real Node but we use an array-like to force the wrapper).
          download: () => Promise.resolve({ body: Uint8Array.from([50, 60, 70]) }),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => ({ on() {} }),
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    const result = await provider.get('uint8array-body');
    expect(result).toEqual(new Uint8Array([50, 60, 70]));
  });

  it('getStream rejects when the stream fails before its first chunk', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            _cb: (err: Error | null) => void,
          ) => {},
          download: () => Promise.resolve({ body: new Uint8Array([]) }),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => {
            let errorRegistered = false;
            return {
              on(event: string, fn: (arg?: unknown) => void) {
                if (event === 'error' && !errorRegistered) {
                  errorRegistered = true;
                  // Fire error synchronously so controller.error() is called before stream is consumed.
                  fn(new Error('stream error'));
                }
              },
              [Symbol.asyncIterator]() {
                return {
                  next() {
                    return Promise.reject(new Error('stream error'));
                  },
                };
              },
            } as unknown as NodeJS.ReadableStream;
          },
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    // The first chunk is awaited before answering, so a stream that fails at
    // once rejects getStream itself, naming the provider (V13-235).
    await expect(provider.getStream('error-stream')).rejects.toThrow(
      'storage-plugin (gcs): getStream failed: stream error',
    );
  });

  it('getStream handles stream that only emits end (no data)', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            _cb: (err: Error | null) => void,
          ) => {},
          download: () => Promise.resolve({ body: new Uint8Array([]) }),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => {
            let endRegistered = false;
            return {
              on(event: string, fn: (arg?: unknown) => void) {
                if (event === 'end' && !endRegistered) {
                  endRegistered = true;
                  // Fire 'end' synchronously so controller.close() runs immediately.
                  fn();
                }
              },
              [Symbol.asyncIterator]() {
                return {
                  next() {
                    return Promise.resolve({ done: true, value: undefined });
                  },
                };
              },
            } as unknown as NodeJS.ReadableStream;
          },
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    const stream = await provider.getStream('empty-stream');
    expect(stream).toBeDefined();
    if (stream) {
      const reader = stream.getReader();
      const result = await reader.read();
      expect(result.done).toBe(true);
    }
  });

  it('getStream returns null on not-found', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => {
          throw Object.assign(new Error('Not Found'), { code: 404 });
        },
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    const result = await provider.getStream('missing-stream');
    expect(result).toBeNull();
  });

  it('disconnect clears client', async () => {
    const fakeClient = { bucket: () => ({}) } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    expect(provider.isReady()).toBe(true);
    await provider.disconnect();
    expect(provider.isReady()).toBe(false);
  });

  it('connect with non-injected client tries lazy load', async () => {
    const provider = new GcsProvider({ bucket: 'b' });
    expect(provider.isReady()).toBe(false);
    try {
      await provider.connect();
    } catch (e) {
      expect(e).toBeInstanceOf(Error);
    }
  });

  it('getStream fires both data and end events from createReadStream', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            cb: (err: Error | null) => void,
          ) => cb(null),
          download: () => Promise.resolve({ body: new Uint8Array([]) }),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => {
            // Fire all three events synchronously during construction.
            let dataRegistered = false;
            let endRegistered = false;
            let iterated = false;
            return {
              on(event: string, fn: (_arg?: unknown) => void) {
                if (event === 'data' && !dataRegistered) {
                  dataRegistered = true;
                  fn(new Uint8Array([42, 100]));
                }
                if (event === 'end' && !endRegistered) {
                  endRegistered = true;
                  fn();
                }
              },
              [Symbol.asyncIterator]() {
                return {
                  next() {
                    if (!iterated) {
                      iterated = true;
                      return Promise.resolve({ done: false, value: new Uint8Array([42, 100]) });
                    }
                    return Promise.resolve({ done: true, value: undefined });
                  },
                };
              },
            } as unknown as NodeJS.ReadableStream;
          },
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    const stream = await provider.getStream('sync-events-stream');
    expect(stream).toBeDefined();
    if (stream) {
      const reader = stream.getReader();
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      expect(chunk.value).toEqual(new Uint8Array([42, 100]));
      const done = await reader.read();
      expect(done.done).toBe(true);
    }
  });

  it('put through injected facade exercises save callback path', async () => {
    let savedData: Uint8Array | null = null;
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save(
            data: Uint8Array,
            _options: Record<string, unknown>,
            cb: (err: Error | null) => void,
          ) {
            savedData = data;
            cb(null);
          },
          download() {
            return Promise.resolve({ body: savedData ?? new Uint8Array([]) });
          },
          delete(cb?: (err: Error | null) => void) {
            savedData = null;
            cb?.(null);
            return Promise.resolve();
          },
          getMetadata() {
            return Promise.resolve([{}]);
          },
          getSignedUrl() {
            return Promise.resolve(['https://x']);
          },
          createReadStream() {
            let dataRegistered = false;
            let endRegistered = false;
            return {
              on(event: string, fn: (_arg?: unknown) => void) {
                if (event === 'data' && !dataRegistered) {
                  dataRegistered = true;
                  fn(savedData);
                }
                if (event === 'end' && !endRegistered) {
                  endRegistered = true;
                  fn();
                }
              },
            } as unknown as NodeJS.ReadableStream;
          },
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'my-bucket', client: fakeClient });
    await provider.connect();
    await provider.put('via-facade.bin', new Uint8Array([10, 20, 30]));
    expect(savedData).toEqual(new Uint8Array([10, 20, 30]));
  });

  it('getStream via injected facade exercises createReadStream adapter with data events', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            cb: (err: Error | null) => void,
          ) => cb(null),
          download: () => Promise.resolve({ body: new Uint8Array([]) }),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => {
            const chunk = new Uint8Array([55, 66, 77]);
            let dataRegistered = false;
            let endRegistered = false;
            let iterated = false;
            return {
              on(event: string, fn: (_arg?: unknown) => void) {
                if (event === 'data' && !dataRegistered) {
                  dataRegistered = true;
                  fn(chunk);
                }
                if (event === 'end' && !endRegistered) {
                  endRegistered = true;
                  fn();
                }
              },
              [Symbol.asyncIterator]() {
                return {
                  next() {
                    if (!iterated) {
                      iterated = true;
                      return Promise.resolve({ done: false, value: chunk });
                    }
                    return Promise.resolve({ done: true, value: undefined });
                  },
                };
              },
            } as unknown as NodeJS.ReadableStream;
          },
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    const stream = await provider.getStream('adapt-stream.bin');
    expect(stream).toBeDefined();
    if (stream) {
      const reader = stream.getReader();
      const r = await reader.read();
      expect(r.done).toBe(false);
      expect(r.value).toEqual(new Uint8Array([55, 66, 77]));
      const done = await reader.read();
      expect(done.done).toBe(true);
    }
  });

  // ── adaptGcsModule internal callback-branch coverage (callback-style SDK) ─

  /** Build a callback-style GCS SDK module for adaptGcsModule tests. */
  function buildCallbackGcs(
    opts: {
      onDeleteError?: boolean;
      onSignError?: boolean;
      onDownloadData?: Uint8Array;
      onMetadataError?: boolean;
    } = {},
  ) {
    const store = new Map<string, Uint8Array>();
    store.set('default-data', new Uint8Array([42]));
    const { onDeleteError, onSignError, onDownloadData, onMetadataError } = opts;
    const mod = {
      Storage: class {
        constructor(_cfg: { projectId?: string }) {
          // no-op
        }
        bucket(_n: unknown) {
          return {
            file(_name: string) {
              const nameStr = _name;
              return {
                getMetadata(cb: (err: Error | null, meta?: Record<string, unknown>) => void) {
                  if (onMetadataError) {
                    cb(new Error('metadata error'));
                    return;
                  }
                  if (!store.has(nameStr)) {
                    cb(Object.assign(new Error('ENOENT'), { code: 404 }));
                    return;
                  }
                  cb(null, { size: store.get(nameStr)!.length });
                },
                download(cb: (err: Error | null, data?: Uint8Array) => void) {
                  if (onDownloadData) {
                    cb(null, onDownloadData);
                    return;
                  }
                  const data = store.get(nameStr);
                  if (data === undefined) {
                    cb(Object.assign(new Error('ENOENT'), { code: 404 }));
                    return;
                  }
                  cb(null, data);
                },
                save(data: Uint8Array, cb: (err: Error | null) => void) {
                  store.set(nameStr, data);
                  cb(null);
                },
                delete(cb: (err: Error | null) => void) {
                  if (onDeleteError) {
                    cb(new Error('sdk delete error'));
                    return;
                  }
                  store.delete(nameStr);
                  cb(null);
                },
                getSignedUrl(
                  cfg: { action: string; expires: number },
                  cb: (err: Error | null, url?: string) => void,
                ) {
                  if (onSignError) {
                    cb(new Error('signing failed'));
                    return;
                  }
                  const params = new URLSearchParams(cfg as unknown as Record<string, string>);
                  cb(null, `https://signed.url/${nameStr}?${params.toString()}`);
                },
                createReadStream() {
                  const data = onDownloadData ?? store.get(nameStr);
                  if (data === undefined) throw Object.assign(new Error('ENOENT'), { code: 404 });
                  return {
                    on() {
                      return this;
                    },
                    async *[Symbol.asyncIterator]() {
                      yield data;
                    },
                  } as unknown as NodeJS.ReadableStream;
                },
              };
            },
          };
        }
      },
    };
    return {
      mod: mod as unknown as import('../../src/providers/gcs-provider.ts').GcsSdkModule,
      store,
    };
  }

  it('adaptGcsModule delete() rejects when callback receives error', async () => {
    const { mod } = buildCallbackGcs({ onDeleteError: true });
    const facade = adaptGcsModule(mod, { bucket: 'cb-bucket' });
    const fileHandle = (
      facade.bucket() as unknown as {
        file: (n: string) => { delete: () => Promise<boolean> };
      }
    ).file('cb-del');
    await expect(fileHandle.delete()).rejects.toThrow('sdk delete error');
  });

  it('adaptGcsModule getSignedUrl rejects when callback receives error', async () => {
    const { mod } = buildCallbackGcs({ onSignError: true });
    const facade = adaptGcsModule(mod, { bucket: 'cb-bucket' });
    const fileHandle = (
      facade.bucket() as unknown as {
        file: (n: string) => {
          getSignedUrl: (cfg: { action: string; expires: number }) => Promise<[string]>;
        };
      }
    ).file('cb-sig');
    await expect(
      fileHandle.getSignedUrl({ action: 'read', expires: Date.now() + 3600000 }),
    ).rejects.toThrow('signing failed');
  });

  it('adaptGcsModule download() resolves when callback returns data', async () => {
    const { mod } = buildCallbackGcs({ onDownloadData: new Uint8Array([99, 100]) });
    const facade = adaptGcsModule(mod, { bucket: 'cb-bucket' });
    const fileHandle = (
      facade.bucket() as unknown as {
        file: (n: string) => { download: () => Promise<{ body: unknown }> };
      }
    ).file('cb-dl');
    const result = await fileHandle.download();
    expect(result.body).toBeInstanceOf(Uint8Array);
    expect((result.body as Uint8Array).length).toBe(2);
  });

  it('adaptGcsModule getMetadata() rejects when callback receives error', async () => {
    const { mod } = buildCallbackGcs({ onMetadataError: true });
    const facade = adaptGcsModule(mod, { bucket: 'cb-bucket' });
    const fileHandle = (
      facade.bucket() as unknown as {
        file: (n: string) => {
          getMetadata: () => Promise<[Record<string, unknown>]>;
        };
      }
    ).file('cb-meta');
    await await expect(fileHandle.getMetadata()).rejects.toThrow('metadata error');
  });

  // ── isGcsNotFound branch: non-Error input ─

  it('isGcsNotFound returns false when error is not an Error instance', async () => {
    // Access internal detector via provider's get() which uses it internally.
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            cb: (err: Error | null) => void,
          ) => cb(null),
          download: () => Promise.reject('string-error'),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => ({ on() {} }),
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    // 'string-error' is NOT instanceof Error → isGcsNotFound returns false → re-thrown
    let threw = false;
    try {
      await provider.get('non-error');
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });

  // ── adaptGcsModule callback success paths: getMetadata resolve, download resolve, createReadStream ─

  it('adaptGcsModule getMetadata() resolves successfully when callback receives no error', async () => {
    const result = buildCallbackGcs();
    const facade = adaptGcsModule(result.mod, { bucket: 'cb-bucket' });
    const fileHandle = (
      facade.bucket() as unknown as {
        file: (n: string) => { getMetadata: () => Promise<[Record<string, unknown>]> };
      }
    ).file('default-data');
    const meta = await fileHandle.getMetadata();
    expect(meta).toEqual([{ size: 1 }]);
  });

  it('adaptGcsModule createReadStream() is reachable from adapted file handle', () => {
    const result = buildCallbackGcs();
    const facade = adaptGcsModule(result.mod, { bucket: 'cb-bucket' });
    const fileHandle = (
      facade.bucket() as unknown as {
        file: (n: string) => { createReadStream: () => NodeJS.ReadableStream };
      }
    ).file('default-data');
    const stream = fileHandle.createReadStream();
    expect(stream).toBeDefined();
    expect(typeof stream.on).toBe('function');
  });

  // ── GcsProvider.connect() early-return when already connected ─

  it('connect returns immediately when already connected (early-return branch)', async () => {
    const fakeClient = { bucket: () => ({}) } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    expect(provider.isReady()).toBe(true);
    // Second connect should hit the early-return branch: if (this.#client !== null) return;
    await provider.connect();
    expect(provider.isReady()).toBe(true);
  });

  // ── Branches that need explicit coverage: projectId option, nullish coalesce,
  //    getStream non-Not Found catch re-throw, and adaptGcsModule callback branches. ─

  it('adaptGcsModule passes projectId through to Storage config when defined', () => {
    let capturedConfig: { projectId?: string } | undefined;
    const mod = {
      Storage: class {
        constructor(config: { projectId?: string }) {
          capturedConfig = config;
        }
        bucket(_n: unknown) {
          return {
            file(_name: string) {
              return {
                getMetadata() {
                  return Promise.resolve([{}]);
                },
                download() {
                  return Promise.resolve({ body: new Uint8Array([]) });
                },
                save(_d: Uint8Array, _o: Record<string, unknown>, cb: (e: Error | null) => void) {
                  cb(null);
                },
                delete(cb: (e: Error | null) => void) {
                  cb(null);
                },
                getSignedUrl(
                  _c: { action: string; expires: number },
                  cb: (e: Error | null, u?: string) => void,
                ) {
                  cb(null, 'https://x');
                },
                createReadStream() {
                  return { on() {} };
                },
              };
            },
          };
        }
      },
    } as unknown as import('../../src/providers/gcs-provider.ts').GcsSdkModule;
    adaptGcsModule(mod, { bucket: 'b', projectId: 'my-project' });
    expect(capturedConfig?.projectId).toBe('my-project');
  });

  it('adaptGcsModule omits projectId from Storage config when undefined', () => {
    let capturedConfig: { projectId?: string } | undefined;
    const mod = {
      Storage: class {
        constructor(config: { projectId?: string }) {
          capturedConfig = config;
        }
        bucket(_n: unknown) {
          return {
            file(_name: string) {
              return {
                getMetadata() {
                  return Promise.resolve([{}]);
                },
                download() {
                  return Promise.resolve({ body: new Uint8Array([]) });
                },
                save(_d: Uint8Array, _o: Record<string, unknown>, cb: (e: Error | null) => void) {
                  cb(null);
                },
                delete(cb: (e: Error | null) => void) {
                  cb(null);
                },
                getSignedUrl(
                  _c: { action: string; expires: number },
                  cb: (e: Error | null, u?: string) => void,
                ) {
                  cb(null, 'https://x');
                },
                createReadStream() {
                  return { on() {} };
                },
              };
            },
          };
        }
      },
    } as unknown as import('../../src/providers/gcs-provider.ts').GcsSdkModule;
    adaptGcsModule(mod, { bucket: 'b' });
    expect(capturedConfig?.projectId).toBeUndefined();
  });

  it('adaptGcsModule bucket(_name) uses bucketName from options when _name is undefined/null', () => {
    let capturedBucketName: string | undefined;
    const mod = {
      Storage: class {
        constructor(_cfg: { projectId?: string }) {}
        bucket(name: string) {
          capturedBucketName = name;
          return {
            file(_n: string) {
              return {
                getMetadata() {
                  return Promise.resolve([{}]);
                },
                download() {
                  return Promise.resolve({ body: new Uint8Array([]) });
                },
                save(_d: Uint8Array, _o: Record<string, unknown>, cb: (e: Error | null) => void) {
                  cb(null);
                },
                delete(cb: (e: Error | null) => void) {
                  cb(null);
                },
                getSignedUrl(
                  _c: { action: string; expires: number },
                  cb: (e: Error | null, u?: string) => void,
                ) {
                  cb(null, 'https://x');
                },
                createReadStream() {
                  return { on() {} };
                },
              };
            },
          };
        }
      },
    } as unknown as import('../../src/providers/gcs-provider.ts').GcsSdkModule;
    const facade = adaptGcsModule(mod, { bucket: 'opts-bucket' });
    // Calling bucket() with no argument should fall through to _name ?? bucketName
    (facade as unknown as { bucket(n?: string): { file(n: string): unknown } }).bucket();
    expect(capturedBucketName).toBe('opts-bucket');
    // Calling bucket(undefined) should do the same
    (facade as unknown as { bucket(n?: string): { file(n: string): unknown } }).bucket(undefined);
    expect(capturedBucketName).toBe('opts-bucket');
    // Calling bucket(null) should do the same
    (facade as unknown as { bucket(n?: string): { file(n: string): unknown } }).bucket(
      null as unknown as string,
    );
    expect(capturedBucketName).toBe('opts-bucket');
  });

  it('getStream throws non-NotFound error through catch', async () => {
    const fakeClient = {
      bucket: () => ({
        file: () => {
          throw new Error('ConnectionError');
        },
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    let threw = false;
    try {
      await provider.getStream('throw-file');
    } catch (e) {
      threw = true;
      expect(e).toBeInstanceOf(Error);
      expect((e as Error).message).toBe('storage-plugin (gcs): getStream failed: ConnectionError');
    }
    expect(threw).toBe(true);
  });
});

// ── getStream cancellation safety (stream-cancel-race fix) ────────────────

describe('GcsProvider getStream cancellation safety', () => {
  const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  it('cancel releases the iterator and destroys the stream; later chunks are never enqueued', async () => {
    let destroys = 0;
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          save: (
            _data: Uint8Array,
            _options: Record<string, unknown>,
            cb: (err: Error | null) => void,
          ) => cb(null),
          download: () => Promise.resolve({ body: new Uint8Array([]) }),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: () => {
            async function* source(): AsyncGenerator<Uint8Array> {
              yield new Uint8Array([1]);
              await tick();
              yield new Uint8Array([2]); // lands after the consumer cancelled
              await tick();
              yield new Uint8Array([3]);
            }
            return Object.assign(source(), {
              destroy(): void {
                destroys++;
              },
            });
          },
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    const stream = await provider.getStream('cancel-race');
    const reader = (stream as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await reader.cancel();
    expect(destroys).toBe(1);
    // Let the cancelled source's remaining yields land: they must be a
    // deliberate drop, never an enqueue into the closed controller. No
    // uncaught TypeError reaching this line IS the assertion.
    await tick();
    await tick();
    await tick();
  });

  it('cancel waits for the source iterator to finish before it settles', async () => {
    let returned = 0;
    let finish: () => void = () => undefined;
    const fakeClient = {
      bucket: () => ({
        file: () => ({
          createReadStream: () => {
            let calls = 0;
            const iterator = {
              next: (): Promise<IteratorResult<Uint8Array>> =>
                calls++ === 0
                  ? Promise.resolve({ done: false, value: new Uint8Array([1]) })
                  : new Promise<never>(() => undefined),
              return: (): Promise<IteratorResult<Uint8Array>> => {
                returned++;
                return new Promise((resolve) => {
                  finish = () => resolve({ done: true, value: undefined });
                });
              },
            };
            return { [Symbol.asyncIterator]: () => iterator };
          },
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client: fakeClient });
    await provider.connect();
    const stream = (await provider.getStream('wait')) as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    expect((await reader.read()).done).toBe(false);
    let settled = false;
    const cancelling = reader.cancel().then(() => {
      settled = true;
    });
    await tick();
    await tick();
    expect(returned).toBe(1);
    expect(settled).toBe(false);
    finish();
    await cancelling;
    expect(settled).toBe(true);
  });
});

describe('GcsProvider getStream of a source with no destroy()', () => {
  for (const [how, returned] of [
    ['rejects', (): Promise<unknown> => Promise.reject(new Error('teardown'))],
    [
      'throws',
      (): never => {
        throw new Error('teardown');
      },
    ],
  ] as const) {
    it(`returns the iterator when a later chunk never comes, also when that ${how}`, async () => {
      let returns = 0;
      let reads = 0;
      const iterator = {
        next: () =>
          reads++ === 0
            ? Promise.resolve({ done: false, value: new Uint8Array([1]) })
            : new Promise<never>(() => {}),
        return: () => {
          returns += 1;
          return returned();
        },
      };
      const source = { [Symbol.asyncIterator]: () => iterator };
      const provider = new GcsProvider({
        bucket: 'b',
        requestTimeoutMs: 20,
        client: {
          bucket: () => ({ file: () => ({ createReadStream: () => source }) }),
        } as unknown as IGcsClient,
      });
      await provider.connect();
      const reader = (await provider.getStream('stalls'))!.getReader();
      expect((await reader.read()).done).toBe(false);
      await expect(reader.read()).rejects.toMatchObject({ name: 'BackendUnavailableError' });
      expect(returns).toBe(1);
    });
  }
});

// ── Injected-client stream shapes (the 0.8.0 compat guarantee) ─────────────

describe('GcsProvider getStream — injected client stream shapes', () => {
  const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  /** Builds a provider over a client whose `createReadStream` returns `make()`. */
  function providerOver(make: () => unknown): GcsProvider {
    const client = {
      bucket: () => ({
        file: () => ({
          save: (_d: Uint8Array, _o: Record<string, unknown>, cb: (e: Error | null) => void) =>
            cb(null),
          download: () => Promise.resolve({ body: new Uint8Array([]) }),
          delete: () => Promise.resolve(),
          getMetadata: () => Promise.resolve([{}]),
          getSignedUrl: () => Promise.resolve(['https://x']),
          createReadStream: make,
        }),
      }),
    } as unknown as IGcsClient;
    return new GcsProvider({ bucket: 'b', client });
  }

  it('an event-only client stream still streams (the pre-0.8.0 fake shape)', async () => {
    // This shape is all `IGcsClient` has ever promised — `bucket()` returns
    // `unknown`, so nothing type-checks the stream. It must keep working.
    const provider = providerOver(() => {
      let fired = false;
      return {
        on(event: string, fn: (arg?: unknown) => void) {
          if (event === 'data' && !fired) {
            fired = true;
            fn(new Uint8Array([10, 20, 30]));
          }
          if (event === 'end') fn();
        },
      };
    });
    await provider.connect();
    const stream = await provider.getStream('legacy-shape');
    expect(stream).not.toBeNull();
    const reader = (stream as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect([...first.value!]).toEqual([10, 20, 30]);
    expect((await reader.read()).done).toBe(true);
  });

  it('an event-only client stream cancels safely: destroyed, and later chunks dropped', async () => {
    let destroys = 0;
    let push: (chunk: Uint8Array) => void = () => {};
    const provider = providerOver(() => ({
      on(event: string, fn: (arg?: unknown) => void) {
        if (event === 'data') push = (chunk) => fn(chunk);
      },
      destroy() {
        destroys++;
      },
    }));
    await provider.connect();
    const reader = ((await provider.getStream('cancel')) as ReadableStream<Uint8Array>).getReader();
    push(new Uint8Array([1]));
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    expect(destroys).toBe(1);
    push(new Uint8Array([2])); // must NOT enqueue into the closed controller
    await tick();
  });

  it('a CALLABLE read stream is streamed, not refused', async () => {
    // `IGcsClient` types the stream as `unknown`, so a callable carrying the
    // members is as legal as a plain object; it must reach an adapter.
    const provider = providerOver(() =>
      Object.assign(function () {}, {
        async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
          yield new Uint8Array([7, 7]);
        },
      }),
    );
    await provider.connect();
    const stream = await provider.getStream('callable');
    expect(stream).not.toBeNull();
    const reader = (stream as ReadableStream<Uint8Array>).getReader();
    expect([...(await reader.read()).value!]).toEqual([7, 7]);
    expect((await reader.read()).done).toBe(true);
  });

  it('a stream carrying NEITHER shape rejects by name — never a sync throw', async () => {
    const provider = providerOver(() => ({ nothingUseful: true }));
    await provider.connect();
    let threwSync = false;
    let promise: Promise<unknown> | undefined;
    try {
      promise = provider.getStream('no-shape');
    } catch {
      threwSync = true;
    }
    // A synchronous throw from a `Promise`-returning method is invisible to a
    // caller using `.catch()`; the refusal must be a rejection.
    expect(threwSync).toBe(false);
    await expect(promise).rejects.toThrow(/GcsProvider: createReadStream\(\) for 'no-shape'/);
    await expect(promise).rejects.toThrow(/neither async-iterable nor an event emitter/);
  });
});

describe('loadGcsModule — the guarded import (M113d §3.1)', () => {
  it('rejects with OptionalDependencyUnavailableError when the package is absent', async () => {
    const { loadGcsModule } = await import('../../src/providers/gcs-provider.ts');
    vi.doMock('@google-cloud/storage', () => {
      throw new Error('Cannot find package');
    });
    try {
      let caught: unknown;
      try {
        await loadGcsModule();
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string; cause: unknown };
      expect(loadError.name).toBe('OptionalDependencyUnavailableError');
      expect(loadError.dependency).toBe('@google-cloud/storage');
      expect(loadError.cause).toBeInstanceOf(Error);
    } finally {
      vi.doUnmock('@google-cloud/storage');
    }
  });
});

describe('the resumable session request signal', () => {
  /** A module whose one file records how its write stream was opened. */
  function moduleWithFile() {
    const file = {
      interceptors: [] as { request(options: Record<string, unknown>): Record<string, unknown> }[],
      opened: [] as unknown[],
      saved: [] as unknown[],
      createWriteStream(options: unknown): unknown {
        this.opened.push(options);
        return { stream: true };
      },
      save(_data: Uint8Array, options: unknown, cb: (error: Error | null) => void): void {
        this.saved.push(options);
        cb(null);
      },
    };
    const mod = {
      Storage: class {
        bucket(): unknown {
          return { file: () => file };
        }
      },
    } as unknown as import('../../src/providers/gcs-provider.ts').GcsSdkModule;
    const facade = adaptGcsModule(mod, { bucket: 'b' });
    const handle = (
      facade.bucket() as {
        file(name: string): import('../../src/providers/gcs-provider.ts').GcsFacadeFile;
      }
    ).file('k');
    return { file, handle };
  }

  /** The request options the SDK builds from a file's interceptors. */
  function requestOptions(
    file: ReturnType<typeof moduleWithFile>['file'],
  ): Record<string, unknown> {
    return file.interceptors.reduce<Record<string, unknown>>(
      (options, interceptor) => interceptor.request(options),
      { method: 'POST' },
    );
  }

  it('adds the upload signal to the request options the file builds', () => {
    const { file, handle } = moduleWithFile();
    const abort = new AbortController();
    expect(handle.createWriteStream?.({ resumable: true }, abort.signal)).toEqual({ stream: true });
    expect(file.opened).toEqual([{ resumable: true }]);
    expect(requestOptions(file)).toEqual({ method: 'POST', signal: abort.signal });
  });

  it('opens the stream unchanged without a signal', () => {
    const { file, handle } = moduleWithFile();
    handle.createWriteStream?.({ resumable: true });
    expect(file.interceptors).toEqual([]);
    expect(file.opened).toEqual([{ resumable: true }]);
  });

  it('adds the put signal to the session request a resumable save opens', () => {
    const { file, handle } = moduleWithFile();
    const abort = new AbortController();
    const done = vi.fn();
    handle.save(new Uint8Array(1), { contentType: 'text/plain' }, done, abort.signal);
    expect(done).toHaveBeenCalledWith(null);
    expect(file.saved).toEqual([{ contentType: 'text/plain' }]);
    expect(requestOptions(file)).toEqual({ method: 'POST', signal: abort.signal });
  });

  it('leaves a single-request save and a save without a signal unchanged', () => {
    const { file, handle } = moduleWithFile();
    handle.save(new Uint8Array(1), { resumable: false }, () => {}, new AbortController().signal);
    handle.save(new Uint8Array(1), {}, () => {});
    expect(file.interceptors).toEqual([]);
    expect(file.saved).toEqual([{ resumable: false }, {}]);
  });

  it('leaves a file with no interceptor list alone', () => {
    const file = {};
    sessionRequestSignal(file, new AbortController().signal);
    expect(file).toEqual({});
  });
});

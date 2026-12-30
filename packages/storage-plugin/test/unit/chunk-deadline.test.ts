/**
 * The per-chunk bound on downloads: `requestTimeoutMs` bounds each wait for
 * the next chunk of an S3 (and B2) or Azure `getStream` result, the way it
 * already did for GCS. Driven over the deadline's `timing` seam, so no test
 * waits for real time: a manual timer surface answers when the test fires it.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { BackendUnavailableError } from '@setu-ts/common';
import type { DeadlineOptions } from '@setu-ts/common';
import type { IAzureBlobClient } from '../../src/index.ts';
import type { NodeSdkReadable } from '../../src/providers/provider-stream.ts';
import { adaptAwsS3Module } from '../../src/providers/s3-provider.ts';
import type { AwsStorageSdkModule } from '../../src/providers/s3-provider.ts';
import { AzureBlobProvider } from '../../src/providers/azure-provider.ts';

const BOUND_MS = 50;

/** A timer surface the test controls: nothing fires unless it is fired. */
function manualTiming(): {
  timing: NonNullable<DeadlineOptions['timing']>;
  fireAll: () => void;
  pendingCount: () => number;
} {
  const pending = new Set<() => void>();
  return {
    timing: {
      setTimer: (fn: () => void, _ms: number) => {
        pending.add(fn);
        return fn;
      },
      clearTimer: (handle: unknown) => {
        pending.delete(handle as () => void);
      },
    },
    fireAll: (): void => {
      // A fired timer is gone, as a real one is: consume the due callbacks so
      // a later clearTimer on the same handle is inert and the pending count
      // reflects only timers still armed.
      const due = [...pending];
      pending.clear();
      for (const fn of due) fn();
    },
    pendingCount: (): number => pending.size,
  };
}

/**
 * A node Readable double with the full on/once/off/read/destroy shape, whose
 * `emit` replays source events at the moment the test chooses. It carries
 * `transformToWebStream` because the real SDK body (an SdkStreamMixin) does —
 * the facade checks for it before choosing the node wrapper — but calling it
 * would mean the body was adapted instead of wrapped, so it throws.
 */
function scriptedSource(): NodeSdkReadable & {
  emit(event: string, ...args: unknown[]): void;
  buffer: Uint8Array[];
  destroyed: boolean;
} {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const source = {
    buffer: [] as Uint8Array[],
    destroyed: false,
    readableEnded: false,
    errored: null as Error | null,
    on(event: string, fn: (...args: unknown[]) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
    },
    once(event: string, fn: (...args: unknown[]) => void) {
      source.on(event, fn);
    },
    off(event: string, fn: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(fn);
    },
    read(): Uint8Array | null {
      return source.buffer.shift() ?? null;
    },
    destroy() {
      source.destroyed = true;
    },
    transformToWebStream(): ReadableStream<Uint8Array> {
      throw new Error('the node-shaped body must be wrapped, not adapted');
    },
    emit(event: string, ...args: unknown[]): void {
      // A real node Readable records these as the events fire; a later pull
      // reads them when no listener was attached at the time.
      if (event === 'end') source.readableEnded = true;
      if (event === 'error') {
        source.errored = args[0] instanceof Error ? args[0] : new Error(String(args[0]));
      }
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    },
  };
  return source as unknown as typeof source;
}

/** An S3 facade over a fake SDK module whose every body is `source`. */
function s3Facade(
  source: unknown,
  clock: ReturnType<typeof manualTiming>,
): ReturnType<typeof adaptAwsS3Module> {
  const mod = {
    s3: {
      S3Client: class {
        send(): Promise<unknown> {
          return Promise.resolve({ Body: source });
        }
      },
      PutObjectCommand: class {},
      GetObjectCommand: class {},
      DeleteObjectCommand: class {},
      HeadObjectCommand: class {},
    },
    presigner: { getSignedUrl: () => Promise.resolve('') },
  } as unknown as AwsStorageSdkModule;
  return adaptAwsS3Module(
    mod,
    { bucket: 'b' },
    { timeoutMs: BOUND_MS, timing: clock.timing },
    's3',
  );
}

describe('S3: a stalled download is bounded per chunk', () => {
  it('a source that stalls after one chunk errors named, destroyed, with no timer left', async () => {
    const clock = manualTiming();
    const source = scriptedSource();
    const stream = await s3Facade(source, clock).getStream('k');
    expect(stream).not.toBeNull();
    const reader = stream!.getReader();
    // Chunk one arrives; between pulls no timer is armed, so a consumer that
    // takes its time never runs into the bound.
    source.buffer.push(new Uint8Array([1]));
    source.emit('readable');
    const first = await reader.read();
    expect([...first.value!]).toEqual([1]);
    expect(clock.pendingCount()).toBe(0);
    // The next wait stalls past the bound.
    const stalled = reader.read().catch((error: unknown) => error);
    await tick();
    expect(clock.pendingCount()).toBe(1);
    clock.fireAll();
    const error = (await stalled) as BackendUnavailableError;
    expect(error).toBeInstanceOf(BackendUnavailableError);
    // The class appends its fixed sentence to the source label; the label is
    // what names the provider and the call.
    expect(error.source).toBe('storage-plugin (s3): getStream');
    // The source was destroyed, so its connection is released, and no timer
    // stays armed.
    expect(source.destroyed).toBe(true);
    expect(clock.pendingCount()).toBe(0);
  });

  it('a connection lost while the body is read reaches the reader classified', async () => {
    const clock = manualTiming();
    const source = scriptedSource();
    const reader = (await s3Facade(source, clock).getStream('k'))!.getReader();
    const stalled = reader.read().catch((error: unknown) => error);
    await tick();
    source.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
    const error = (await stalled) as BackendUnavailableError;
    expect(error).toBeInstanceOf(BackendUnavailableError);
    expect(error.source).toBe('storage-plugin (s3): getStream');
  });

  it('a slow consumer over a fast source never errors, and ends with no timer left', async () => {
    const clock = manualTiming();
    const source = scriptedSource();
    const reader = (await s3Facade(source, clock).getStream('k'))!.getReader();
    for (const byte of [1, 2, 3]) {
      source.buffer.push(new Uint8Array([byte]));
      source.emit('readable');
      const next = await reader.read();
      expect([...next.value!]).toEqual([byte]);
      // Between reads the consumer may take any time it likes: nothing armed,
      // and firing the clock is inert.
      expect(clock.pendingCount()).toBe(0);
      clock.fireAll();
    }
    source.emit('end');
    expect((await reader.read()).done).toBe(true);
    expect(clock.pendingCount()).toBe(0);
  });

  it('a bound of 0 disables the chunk bound entirely', async () => {
    const clock = manualTiming();
    const source = scriptedSource();
    const facade = adaptAwsS3Module(
      {
        s3: {
          S3Client: class {
            send(): Promise<unknown> {
              return Promise.resolve({ Body: source });
            }
          },
          PutObjectCommand: class {},
          GetObjectCommand: class {},
          DeleteObjectCommand: class {},
          HeadObjectCommand: class {},
        },
        presigner: { getSignedUrl: () => Promise.resolve('') },
      } as unknown as AwsStorageSdkModule,
      { bucket: 'b' },
      { timeoutMs: 0, timing: clock.timing },
      's3',
    );
    const reader = (await facade.getStream('k'))!.getReader();
    source.buffer.push(new Uint8Array([1]));
    source.emit('readable');
    expect([...(await reader.read()).value!]).toEqual([1]);
    // Stalled forever with nothing armed: the consumer decides when to stop.
    const stalled = reader.read();
    await tick();
    expect(clock.pendingCount()).toBe(0);
    clock.fireAll(); // must be inert — no bound, no timer
    // Still stalled: only the consumer can end the wait. Cancelling resolves
    // the pending read and destroys the source.
    await reader.cancel();
    await expect(stalled).resolves.toEqual({ done: true, value: undefined });
    expect(source.destroyed).toBe(true);
    expect(clock.pendingCount()).toBe(0);
  });

  it('cancelling mid-stall disarms the timer and destroys the source', async () => {
    const clock = manualTiming();
    const source = scriptedSource();
    const reader = (await s3Facade(source, clock).getStream('k'))!.getReader();
    source.buffer.push(new Uint8Array([1]));
    source.emit('readable');
    await reader.read();
    const stalled = reader.read().catch(() => undefined);
    await tick();
    expect(clock.pendingCount()).toBe(1);
    await reader.cancel();
    expect(clock.pendingCount()).toBe(0);
    expect(source.destroyed).toBe(true);
    await stalled;
    // A chunk the source flushes on destroy is a deliberate drop, never a
    // throw into the closed stream.
    source.emit('readable');
    await tick();
  });
});

describe('Azure: a stalled download is bounded per chunk', () => {
  /**
   * A provider over a fake Azure client whose download body yields one chunk
   * and then stalls until `releaseStall`.
   */
  function stalledAzureProvider(
    clock: ReturnType<typeof manualTiming>,
    timeoutMs?: number,
  ): {
    provider: AzureBlobProvider;
    destroys: () => number;
    releaseStall: () => void;
  } {
    let destroys = 0;
    let release: (() => void) | undefined;
    async function* source(): AsyncGenerator<Uint8Array> {
      yield new Uint8Array([7]);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    const blob = {
      download: () =>
        Promise.resolve({
          readableStreamBody: Object.assign(source(), {
            destroy: (): void => {
              destroys++;
            },
          }),
        }),
    };
    const client = {
      getContainerClient: () => ({ getBlockBlobClient: () => blob }),
    } as unknown as IAzureBlobClient;
    const provider = new AzureBlobProvider(
      {
        containerName: 'c',
        client,
        ...(timeoutMs !== undefined ? { requestTimeoutMs: timeoutMs } : {}),
      },
      () => 0,
      clock.timing,
    );
    return { provider, destroys: () => destroys, releaseStall: () => release?.() };
  }

  it('a source that stalls after one chunk errors named, destroyed, with no timer left', async () => {
    const clock = manualTiming();
    const { provider, destroys, releaseStall } = stalledAzureProvider(clock, BOUND_MS);
    await provider.connect();
    const reader = (await provider.getStream('k'))!.getReader();
    // The eager pump has the first chunk queued; the second `next()` is the
    // stalled wait under the bound.
    const first = await reader.read();
    expect([...first.value!]).toEqual([7]);
    const stalled = reader.read().catch((error: unknown) => error);
    await tick();
    expect(clock.pendingCount()).toBe(1);
    clock.fireAll();
    const error = (await stalled) as BackendUnavailableError;
    expect(error).toBeInstanceOf(BackendUnavailableError);
    expect(error.source).toBe('storage-plugin (azure): getStream');
    expect(destroys()).toBe(1);
    expect(clock.pendingCount()).toBe(0);
    releaseStall();
    await tick();
  });

  it('a slow consumer over a fast source never errors, and ends with no timer left', async () => {
    const clock = manualTiming();
    const { provider, destroys, releaseStall } = stalledAzureProvider(clock, BOUND_MS);
    await provider.connect();
    const reader = (await provider.getStream('k'))!.getReader();
    expect([...(await reader.read()).value!]).toEqual([7]);
    // The eager pump is already waiting for the second chunk — exactly one
    // timer, the source's wait, not the consumer's reading time.
    expect(clock.pendingCount()).toBe(1);
    // Let the source finish: the pump drains and closes without any expiry.
    releaseStall();
    expect((await reader.read()).done).toBe(true);
    expect(clock.pendingCount()).toBe(0);
    expect(destroys()).toBe(0);
  });

  it('a bound of 0 leaves the stall unbounded and arms nothing', async () => {
    const clock = manualTiming();
    const { provider, destroys, releaseStall } = stalledAzureProvider(clock, 0);
    await provider.connect();
    const reader = (await provider.getStream('k'))!.getReader();
    expect([...(await reader.read()).value!]).toEqual([7]);
    const stalled = reader.read();
    await tick();
    expect(clock.pendingCount()).toBe(0);
    clock.fireAll(); // must be inert
    // Still stalled: release the source, and the pump drains to a close.
    releaseStall();
    await expect(stalled).resolves.toEqual({ done: true, value: undefined });
    expect(destroys()).toBe(0);
    expect(clock.pendingCount()).toBe(0);
  });
});

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

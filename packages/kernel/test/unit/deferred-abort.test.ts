/**
 * `wrapDeferredStream` with the request's signal (V13-200): cleanups run once,
 * on whichever comes first, the stream finishing or the signal aborting.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';

import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';

import { wrapDeferredStream } from '../../src/context/deferred.ts';
import type { StallWatch } from '../../src/context/deferred.ts';
import { ServiceRegistry } from '../../src/registry/service-registry.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/** A registry holding a fake runtime whose timers the test advances. */
function withRuntime(): { registry: ServiceRegistry; tick: (ms: number) => void } {
  const fake = createFakeRuntime();
  const registry = new ServiceRegistry();
  registry.register(CAPABILITIES.RUNTIME, fake.runtime);
  return { registry, tick: fake.tick };
}

/** Lets promise callbacks run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** A source that never ends unless cancelled. */
function endless(onCancel: () => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    cancel() {
      onCancel();
    },
  });
}

describe('wrapDeferredStream and the request signal', () => {
  it('runs cleanup when a source errors before the reader asks for more', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const source = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
    });
    const cleanup = vi.fn();
    const done = vi.fn();
    const body = wrapDeferredStream(source, [cleanup], withRuntime().registry, done);
    const reader = body.getReader();
    controller.enqueue(Uint8Array.of(1));
    expect((await reader.read()).value).toEqual(Uint8Array.of(1));

    const failure = new Error('source failed');
    controller.error(failure);
    await settle();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(done).toHaveBeenCalledOnce();
    await expect(reader.closed).rejects.toBe(failure);
  });

  it('cancels the source first, then runs the cleanups, for a signal that was already aborted', async () => {
    const order: string[] = [];
    const client = new AbortController();
    client.abort();
    wrapDeferredStream(
      endless(() => order.push('source cancelled')),
      [() => void order.push('cleanup')],
      withRuntime().registry,
      () => order.push('complete'),
      client.signal,
      () => order.push('aborted'),
    );
    await settle();
    expect(order).toEqual(['aborted', 'source cancelled', 'cleanup', 'complete']);
  });

  it('waits for a source whose cancel() waits for its pending pull (security audit)', async () => {
    const order: string[] = [];
    let finishPull!: () => void;
    let pulling: Promise<void> | undefined;
    const source = new ReadableStream<Uint8Array>({
      pull() {
        // Pulled ahead to fill the queue: work no read of the kernel's waits on.
        pulling ??= new Promise<void>((resolve) => {
          finishPull = () => {
            order.push('pull settled');
            resolve();
          };
        });
        return pulling;
      },
      cancel() {
        order.push('source cancel');
        return pulling;
      },
    });
    const client = new AbortController();
    wrapDeferredStream(
      source,
      [() => void order.push('cleanup')],
      withRuntime().registry,
      () => order.push('complete'),
      client.signal,
      () => order.push('aborted'),
    );
    await settle();
    client.abort();
    await settle();
    expect(order).toEqual(['aborted', 'source cancel']);
    finishPull();
    await settle();
    expect(order).toEqual(['aborted', 'source cancel', 'pull settled', 'cleanup', 'complete']);
  });

  it('keeps the cleanups while cancel() never settles, with no timer (security audit P15)', async () => {
    let cleaned = 0;
    const fake = createFakeRuntime();
    const registry = new ServiceRegistry();
    registry.register(CAPABILITIES.RUNTIME, fake.runtime);
    const timers = vi.spyOn(fake.runtime, 'setTimeout');
    const source = new ReadableStream<Uint8Array>({
      cancel: () => new Promise<void>(() => {}),
    });
    const client = new AbortController();
    wrapDeferredStream(source, [() => void cleaned++], registry, () => {}, client.signal);
    client.abort();
    await settle();
    fake.tick(60_000);
    await settle();
    // The request's resources stay held, so a limit released through defer
    // still counts it; the kernel holds no timer for it.
    expect(cleaned).toBe(0);
    expect(timers).not.toHaveBeenCalled();
  });

  it('runs the cleanups once, after the source settles, when the consumer cancels before the abort (code review)', async () => {
    const order: string[] = [];
    let finishPull!: () => void;
    let pulling: Promise<void> | undefined;
    const source = new ReadableStream<Uint8Array>({
      pull() {
        pulling ??= new Promise<void>((resolve) => {
          finishPull = () => {
            order.push('pull settled');
            resolve();
          };
        });
        return pulling;
      },
      cancel() {
        order.push('source cancel');
        return pulling;
      },
    });
    const client = new AbortController();
    const wrapped = wrapDeferredStream(
      source,
      [() => void order.push('cleanup')],
      withRuntime().registry,
      () => order.push('complete'),
      client.signal,
      () => order.push('aborted'),
    );
    await settle();
    const consumerCancel = wrapped.cancel('consumer left');
    client.abort();
    await settle();
    expect(order).toEqual(['source cancel', 'aborted']);
    finishPull();
    await consumerCancel;
    await settle();
    expect(order).toEqual(['source cancel', 'aborted', 'pull settled', 'cleanup', 'complete']);
  });

  /** A stall watch recording warnings and the clears it was handed. */
  function stallWatch(): {
    watch: StallWatch;
    warned: number[];
    tracked: Set<() => void>;
  } {
    const warned: number[] = [];
    const tracked = new Set<() => void>();
    return {
      warned,
      tracked,
      watch: {
        open: () => true,
        warn: (waitedMs) => void warned.push(waitedMs),
        track: (clear) => void tracked.add(clear),
        untrack: (clear) => void tracked.delete(clear),
      },
    };
  }

  /** A source whose cancel() settles only when released. */
  function heldCancel(): { stream: ReadableStream<Uint8Array>; release: () => void } {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { stream: new ReadableStream<Uint8Array>({ cancel: () => held }), release };
  }

  /** A fake runtime whose timers fire at absolute deadlines on a cumulative clock. */
  function deadlineRuntime(): { runtime: IRuntimeServices; advance: (ms: number) => void } {
    const base = createFakeRuntime().runtime;
    let now = 0;
    let next = 0;
    const timers = new Map<number, { due: number; fn: () => void }>();
    const runtime = Object.assign(Object.create(base) as IRuntimeServices, {
      hrtime: () => now,
      setTimeout: (fn: () => void, ms: number) => {
        next++;
        timers.set(next, { due: now + ms, fn });
        return next;
      },
      clearTimeout: (handle: unknown) => void timers.delete(handle as number),
    });
    const advance = (ms: number): void => {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.due <= now) {
          timers.delete(id);
          timer.fn();
        }
      }
    };
    return { runtime, advance };
  }

  it('warns at exactly 30 000 ms, once (CodeRabbit)', async () => {
    const { runtime, advance } = deadlineRuntime();
    const registry = new ServiceRegistry();
    registry.register(CAPABILITIES.RUNTIME, runtime);
    const stall = stallWatch();
    const client = new AbortController();
    wrapDeferredStream(
      heldCancel().stream,
      [() => {}],
      registry,
      () => {},
      client.signal,
      undefined,
      stall.watch,
    );
    client.abort();
    await settle();
    advance(29_999);
    await settle();
    expect(stall.warned).toEqual([]);
    advance(1);
    await settle();
    expect(stall.warned).toEqual([30_000]);
    advance(60_000);
    await settle();
    expect(stall.warned).toEqual([30_000]);
  });

  it('does not let a throwing abort reporter skip the cancel or the cleanups (CodeRabbit)', async () => {
    let cancelled = 0;
    let cleaned = 0;
    const client = new AbortController();
    client.abort();
    wrapDeferredStream(
      endless(() => void cancelled++),
      [() => void cleaned++],
      withRuntime().registry,
      () => {},
      client.signal,
      () => {
        throw new Error('reporter broke');
      },
    );
    await settle();
    expect(cancelled).toBe(1);
    expect(cleaned).toBe(1);
  });

  it('warns once, after 30 s, while cancel() has not settled, and still holds the cleanups', async () => {
    const fake = createFakeRuntime();
    const registry = new ServiceRegistry();
    registry.register(CAPABILITIES.RUNTIME, fake.runtime);
    const stall = stallWatch();
    let cleaned = 0;
    const source = heldCancel();
    const client = new AbortController();
    wrapDeferredStream(
      source.stream,
      [() => void cleaned++],
      registry,
      () => {},
      client.signal,
      undefined,
      stall.watch,
    );
    client.abort();
    await settle();
    expect(stall.tracked.size).toBe(1);
    fake.tick(29_999);
    await settle();
    expect(stall.warned).toEqual([]);
    fake.tick(30_000);
    fake.tick(30_000);
    await settle();
    // One warning; the fake clock has advanced 59 999 ms by now.
    expect(stall.warned).toHaveLength(1);
    expect(stall.warned[0]).toBeGreaterThanOrEqual(30_000);
    expect(stall.tracked.size).toBe(0);
    expect(cleaned).toBe(0);
    source.release();
    await settle();
    expect(cleaned).toBe(1);
  });

  it('clears the stall timer and never warns when cancel() settles first', async () => {
    const fake = createFakeRuntime();
    const registry = new ServiceRegistry();
    registry.register(CAPABILITIES.RUNTIME, fake.runtime);
    const cleared = vi.spyOn(fake.runtime, 'clearTimeout');
    const stall = stallWatch();
    const source = heldCancel();
    const client = new AbortController();
    wrapDeferredStream(
      source.stream,
      [() => {}],
      registry,
      () => {},
      client.signal,
      undefined,
      stall.watch,
    );
    client.abort();
    await settle();
    source.release();
    await settle();
    expect(cleared).toHaveBeenCalledOnce();
    expect(stall.tracked.size).toBe(0);
    fake.tick(30_000);
    await settle();
    expect(stall.warned).toEqual([]);
  });

  it('asks the runtime to unref the stall timer where it can', async () => {
    const fake = createFakeRuntime();
    const unrefed: unknown[] = [];
    const runtime = Object.assign(fake.runtime, {
      unrefTimer: (handle: unknown) => void unrefed.push(handle),
    });
    const registry = new ServiceRegistry();
    registry.register(CAPABILITIES.RUNTIME, runtime);
    const client = new AbortController();
    wrapDeferredStream(
      heldCancel().stream,
      [() => {}],
      registry,
      () => {},
      client.signal,
      undefined,
      stallWatch().watch,
    );
    client.abort();
    await settle();
    expect(unrefed).toHaveLength(1);
  });

  it.each(['setTimeout', 'unrefTimer'] as const)(
    'still cancels, cleans up and leaves no timer or warning when the runtime %s throws',
    async (broken) => {
      const fake = createFakeRuntime();
      const setTimer = fake.runtime.setTimeout.bind(fake.runtime);
      const clearTimer = fake.runtime.clearTimeout.bind(fake.runtime);
      let pending = 0;
      const runtime = Object.assign(fake.runtime, {
        setTimeout: (fn: () => void, ms: number) => {
          if (broken === 'setTimeout') throw new Error('timer broke');
          pending++;
          return setTimer(fn, ms);
        },
        clearTimeout: (handle: unknown) => {
          pending--;
          clearTimer(handle);
        },
        unrefTimer: () => {
          if (broken === 'unrefTimer') throw new Error('unref broke');
        },
      });
      const registry = new ServiceRegistry();
      registry.register(CAPABILITIES.RUNTIME, runtime);
      const stall = stallWatch();
      let cancelled = 0;
      let cleaned = 0;
      const source = new ReadableStream<Uint8Array>({ cancel: () => void cancelled++ });
      const client = new AbortController();
      wrapDeferredStream(
        source,
        [() => void cleaned++],
        registry,
        () => {},
        client.signal,
        undefined,
        stall.watch,
      );
      client.abort();
      await settle();
      expect(cancelled).toBe(1);
      expect(cleaned).toBe(1);
      expect(pending).toBe(0);
      expect(stall.tracked.size).toBe(0);
      expect(stall.warned).toEqual([]);
    },
  );

  it('sets no stall timer once the watch is closed (after stop())', async () => {
    const fake = createFakeRuntime();
    const registry = new ServiceRegistry();
    registry.register(CAPABILITIES.RUNTIME, fake.runtime);
    const timers = vi.spyOn(fake.runtime, 'setTimeout');
    const stall = stallWatch();
    const client = new AbortController();
    wrapDeferredStream(
      heldCancel().stream,
      [() => {}],
      registry,
      () => {},
      client.signal,
      undefined,
      { ...stall.watch, open: () => false },
    );
    client.abort();
    await settle();
    expect(timers).not.toHaveBeenCalled();
  });

  it('sets no stall timer without a stall watch', async () => {
    const fake = createFakeRuntime();
    const registry = new ServiceRegistry();
    registry.register(CAPABILITIES.RUNTIME, fake.runtime);
    const timers = vi.spyOn(fake.runtime, 'setTimeout');
    const client = new AbortController();
    wrapDeferredStream(heldCancel().stream, [() => {}], registry, () => {}, client.signal);
    client.abort();
    await settle();
    expect(timers).not.toHaveBeenCalled();
  });

  it('runs the cleanups without waiting for a source with no cancel()', async () => {
    let cleaned = 0;
    let pulling!: () => void;
    const pulled = new Promise<void>((resolve) => {
      pulling = resolve;
    });
    const client = new AbortController();
    const wrapped = wrapDeferredStream(
      new ReadableStream<Uint8Array>(
        {
          pull: () => {
            pulling();
            return new Promise<void>(() => {});
          },
        },
        { highWaterMark: 0 },
      ),
      [() => void cleaned++],
      withRuntime().registry,
      () => {},
      client.signal,
    );
    // A pull is pending when the client leaves (CodeRabbit).
    void wrapped
      .getReader()
      .read()
      .catch(() => undefined);
    await pulled;
    client.abort();
    await settle();
    expect(cleaned).toBe(1);
  });

  it('ignores an abort that comes after the stream finished', async () => {
    let cleaned = 0;
    let aborts = 0;
    const client = new AbortController();
    const wrapped = wrapDeferredStream(
      new Blob(['ok']).stream(),
      [() => void cleaned++],
      new ServiceRegistry(),
      () => {},
      client.signal,
      () => void aborts++,
    );
    expect(await new Response(wrapped).text()).toBe('ok');
    client.abort();
    await Promise.resolve();
    expect(cleaned).toBe(1);
    expect(aborts).toBe(0);
  });

  it('cancels a body with no cleanup on abort, completes it, and reports nothing', async () => {
    let aborts = 0;
    let cancelled = 0;
    let completed = 0;
    const client = new AbortController();
    wrapDeferredStream(
      endless(() => void cancelled++),
      [],
      withRuntime().registry,
      () => void completed++,
      client.signal,
      () => void aborts++,
    );
    client.abort();
    await settle();
    expect(cancelled).toBe(1);
    expect(completed).toBe(1);
    expect(aborts).toBe(0);
  });

  it('joins a source cancel() that aborts the request signal itself (CodeRabbit)', async () => {
    const order: string[] = [];
    const client = new AbortController();
    let finishCancel!: () => void;
    const source = new ReadableStream<Uint8Array>({
      cancel() {
        order.push('source cancel');
        // The source aborts the request synchronously, re-entering the wrapper.
        client.abort();
        return new Promise<void>((resolve) => {
          finishCancel = () => {
            order.push('source cancel settled');
            resolve();
          };
        });
      },
    });
    const wrapped = wrapDeferredStream(
      source,
      [() => void order.push('cleanup')],
      withRuntime().registry,
      () => {},
      client.signal,
    );
    const consumerCancel = wrapped.cancel('consumer left');
    await settle();
    expect(order).toEqual(['source cancel']);
    finishCancel();
    await consumerCancel;
    await settle();
    expect(order).toEqual(['source cancel', 'source cancel settled', 'cleanup']);
  });

  it('waits for the source cancel() when a consumer cancel ends a pending read (CodeRabbit)', async () => {
    const order: string[] = [];
    let finishCancel!: () => void;
    const source = new ReadableStream<Uint8Array>(
      {
        pull: () => new Promise<void>(() => {}),
        cancel() {
          order.push('source cancel');
          return new Promise<void>((resolve) => {
            finishCancel = () => {
              order.push('source cancel settled');
              resolve();
            };
          });
        },
      },
      { highWaterMark: 0 },
    );
    const client = new AbortController();
    const wrapped = wrapDeferredStream(
      source,
      [() => void order.push('cleanup')],
      withRuntime().registry,
      () => {},
      client.signal,
    );
    const reader = wrapped.getReader();
    const reading = reader.read();
    await settle();
    const consumerCancel = reader.cancel('consumer left');
    await settle();
    expect(order).toEqual(['source cancel']);
    finishCancel();
    await consumerCancel;
    await reading;
    await settle();
    expect(order).toEqual(['source cancel', 'source cancel settled', 'cleanup']);
  });

  it('still runs the cleanups when the runtime clearTimeout throws (CodeRabbit)', async () => {
    const fake = createFakeRuntime();
    const runtime = Object.assign(fake.runtime, {
      clearTimeout: () => {
        throw new Error('clear broke');
      },
    });
    const registry = new ServiceRegistry();
    registry.register(CAPABILITIES.RUNTIME, runtime);
    const stall = stallWatch();
    let cleaned = 0;
    const source = heldCancel();
    const client = new AbortController();
    wrapDeferredStream(
      source.stream,
      [() => void cleaned++],
      registry,
      () => {},
      client.signal,
      undefined,
      stall.watch,
    );
    client.abort();
    await settle();
    source.release();
    await settle();
    expect(cleaned).toBe(1);
    expect(stall.tracked.size).toBe(0);
  });
});

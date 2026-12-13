/**
 * Unit tests for the web worker host (Deno/Bun `Worker` normalization),
 * driven through the injectable {@linkcode WebWorkerGlobals} seam.
 */
import { describe, expect, it } from 'vitest';

import {
  createWebWorkerHost,
  readWebWorkerGlobals,
} from '../../src/adapters/shared/web-worker-host.ts';
import type { WebWorkerLike } from '../../src/adapters/shared/web-worker-host.ts';

/** Recording fake for the web `Worker` constructor. */
class FakeWebWorker implements WebWorkerLike {
  static instances: FakeWebWorker[] = [];
  readonly posted: unknown[] = [];
  /**
   * The options object of each post, by index into `posted`; `undefined`
   * when the post carried none.
   */
  readonly postOptions: unknown[] = [];
  /**
   * The exact argument count of each post, so a one-argument call stays
   * distinguishable from one that passes `undefined` explicitly.
   */
  readonly postArgCounts: number[] = [];
  terminated = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  /** Listeners registered through `addEventListener`, keyed by event type. */
  readonly listeners = new Map<string, ((event: unknown) => void)[]>();

  constructor(
    readonly specifier: string,
    readonly options: { type: 'module' },
  ) {
    FakeWebWorker.instances.push(this);
  }

  // Rest parameters, not an optional second parameter: the exact argument
  // count is asserted, and a real `Worker` sees the same difference.
  postMessage(message: unknown, ...rest: readonly unknown[]): void {
    this.posted.push(message);
    this.postOptions.push(rest[0]);
    this.postArgCounts.push(rest.length + 1);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  /** Test helper — dispatches to the listeners a real `Worker` would call. */
  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  terminate(): void {
    this.terminated = true;
  }
}

function makeHost(concurrency?: number) {
  FakeWebWorker.instances = [];
  return createWebWorkerHost({
    Worker: FakeWebWorker,
    ...(concurrency !== undefined ? { hardwareConcurrency: concurrency } : {}),
  });
}

describe('createWebWorkerHost', () => {
  it('should spawn a module worker with the given specifier', () => {
    const host = makeHost(4);
    host.spawn('file:///tasks/echo.ts');
    expect(FakeWebWorker.instances).toHaveLength(1);
    expect(FakeWebWorker.instances[0].specifier).toBe('file:///tasks/echo.ts');
    expect(FakeWebWorker.instances[0].options).toEqual({ type: 'module' });
  });

  it('should throw a clear error when the runtime has no Worker constructor', () => {
    const host = createWebWorkerHost({});
    expect(() => host.spawn('file:///x.ts')).toThrow('Web Worker API is not available');
  });

  it('should forward postMessage to the worker', () => {
    const host = makeHost(1);
    const handle = host.spawn('file:///x.ts');
    handle.postMessage({ hello: true });
    expect(FakeWebWorker.instances[0].posted).toEqual([{ hello: true }]);
  });

  it('should forward a transfer list as the web { transfer } option', () => {
    const host = makeHost(1);
    const handle = host.spawn('file:///x.ts');
    const buffer = new ArrayBuffer(4);
    handle.postMessage({ hello: true }, [buffer]);
    // The web option form, which Deno and Bun both accept (the Deno-lane
    // round-trip and the Bun child-process proof in worker-transfer.test.ts
    // run it against real workers).
    expect(FakeWebWorker.instances[0].postOptions[0]).toEqual({ transfer: [buffer] });
    expect(FakeWebWorker.instances[0].postArgCounts[0]).toBe(2);
  });

  it('should post with one argument when there is no transfer list', () => {
    // Negative test: with no transfer the post must stay the exact
    // one-argument call it was before the parameter existed.
    const host = makeHost(1);
    const handle = host.spawn('file:///x.ts');
    handle.postMessage({ hello: true });
    expect(FakeWebWorker.instances[0].postArgCounts[0]).toBe(1);
    expect(FakeWebWorker.instances[0].postOptions[0]).toBeUndefined();
  });

  it('should unwrap MessageEvent.data for onMessage listeners', () => {
    const host = makeHost(1);
    const handle = host.spawn('file:///x.ts');
    const received: unknown[] = [];
    handle.onMessage((message) => received.push(message));
    FakeWebWorker.instances[0].onmessage?.({ data: { n: 7 } });
    expect(received).toEqual([{ n: 7 }]);
  });

  it('should pass an Error through onError unchanged', () => {
    const host = makeHost(1);
    const handle = host.spawn('file:///x.ts');
    const received: Error[] = [];
    handle.onError((error) => received.push(error));
    const original = new Error('kaput');
    FakeWebWorker.instances[0].onerror?.(original);
    expect(received[0]).toBe(original);
  });

  it('should normalize an ErrorEvent-like object to an Error with its message', () => {
    const host = makeHost(1);
    const handle = host.spawn('file:///x.ts');
    const received: Error[] = [];
    handle.onError((error) => received.push(error));
    FakeWebWorker.instances[0].onerror?.({ message: 'eval failed' });
    expect(received[0]).toBeInstanceOf(Error);
    expect(received[0].message).toBe('eval failed');
  });

  it('should cancel the worker error event so it cannot reach the host process', () => {
    // On Deno an uncancelled worker `error` event propagates to the parent as
    // `Unhandled error in child worker` and kills the host process — a task
    // module that throws at import took the whole application down (measured).
    const host = makeHost(1);
    const handle = host.spawn('file:///x.ts');
    const received: Error[] = [];
    handle.onError((error) => received.push(error));
    let prevented = 0;
    FakeWebWorker.instances[0].onerror?.({
      message: 'import failed',
      preventDefault: () => prevented++,
    });
    expect(prevented).toBe(1);
    expect(received[0].message).toBe('import failed');
  });

  it('should normalize an event without a message to a generic Error', () => {
    const host = makeHost(1);
    const handle = host.spawn('file:///x.ts');
    const received: Error[] = [];
    handle.onError((error) => received.push(error));
    FakeWebWorker.instances[0].onerror?.(undefined);
    expect(received[0].message).toBe('Worker error');
  });

  it('should resolve terminate() after terminating the worker', async () => {
    const host = makeHost(1);
    const handle = host.spawn('file:///x.ts');
    await handle.terminate();
    expect(FakeWebWorker.instances[0].terminated).toBe(true);
  });

  it('should report the injected hardware concurrency', () => {
    expect(makeHost(8).availableParallelism()).toBe(8);
  });

  it('should fall back to 1 when hardware concurrency is unknown', () => {
    expect(makeHost().availableParallelism()).toBe(1);
  });

  it('should default to the real globals and report at least 1', () => {
    const host = createWebWorkerHost();
    expect(host.availableParallelism()).toBeGreaterThanOrEqual(1);
  });
});

describe('readWebWorkerGlobals', () => {
  it('should pick up Worker and hardwareConcurrency when present', () => {
    const globals = readWebWorkerGlobals({
      Worker: FakeWebWorker,
      navigator: { hardwareConcurrency: 6 },
    });
    expect(globals.Worker).toBe(FakeWebWorker);
    expect(globals.hardwareConcurrency).toBe(6);
  });

  it('should omit members absent from the scope', () => {
    const globals = readWebWorkerGlobals({});
    expect('Worker' in globals).toBe(false);
    expect('hardwareConcurrency' in globals).toBe(false);
  });

  it('should omit hardwareConcurrency when navigator does not report it', () => {
    const globals = readWebWorkerGlobals({ Worker: FakeWebWorker, navigator: {} });
    expect(globals.Worker).toBe(FakeWebWorker);
    expect('hardwareConcurrency' in globals).toBe(false);
  });

  it('should read the real globalThis by default (Deno has both members)', () => {
    const globals = readWebWorkerGlobals();
    expect(globals.Worker).toBe(Reflect.get(globalThis, 'Worker'));
  });
});

describe('createWebWorkerHost — exit signal (X8-7)', () => {
  function hostWithExit(exitEventName?: string) {
    FakeWebWorker.instances = [];
    return createWebWorkerHost(
      { Worker: FakeWebWorker, hardwareConcurrency: 2 },
      exitEventName === undefined ? {} : { exitEventName },
    );
  }

  it('should report no exit detection when the runtime names no event (Deno)', () => {
    const host = hostWithExit();
    expect(host.reportsExit?.()).toBe(false);
  });

  it('should OMIT onExit entirely when the runtime names no event (Deno)', () => {
    // Omitted rather than present-and-silent: a consumer must be able to tell
    // "this runtime cannot report a dead worker" from "no worker has died".
    const handle = hostWithExit().spawn('file:///task.ts');
    expect('onExit' in handle).toBe(false);
  });

  it('should report exit detection when the runtime names an event (Bun)', () => {
    const host = hostWithExit('close');
    expect(host.reportsExit?.()).toBe(true);
  });

  it('should forward the exit code from the named event (Bun close)', () => {
    const handle = hostWithExit('close').spawn('file:///task.ts');
    const codes: (number | null)[] = [];
    handle.onExit?.((code) => codes.push(code));

    const worker = FakeWebWorker.instances[0]!;
    // Bun's `close` event carries a numeric `code` — measured, not assumed.
    worker.emit('close', { code: 0 });

    expect(codes).toEqual([0]);
  });

  it('should report null when the event carries no numeric code', () => {
    const handle = hostWithExit('close').spawn('file:///task.ts');
    const codes: (number | null)[] = [];
    handle.onExit?.((code) => codes.push(code));

    FakeWebWorker.instances[0]!.emit('close', {});

    expect(codes).toEqual([null]);
  });

  it('should register the listener under the runtime-specific event name only', () => {
    const handle = hostWithExit('close').spawn('file:///task.ts');
    handle.onExit?.(() => {});

    const worker = FakeWebWorker.instances[0]!;
    expect(worker.listeners.has('close')).toBe(true);
    expect(worker.listeners.has('exit')).toBe(false);
  });
});

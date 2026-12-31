/**
 * Unit tests for the node worker host (`node:worker_threads` normalization),
 * driven through the injectable {@linkcode NodeWorkerModules} seam.
 */
import { describe, expect, it, vi } from 'vitest';

import { createNodeWorkerHost, hasHeapSizeFlag } from '../../src/adapters/node/node-worker-host.ts';
import type { NodeWorkerLike } from '../../src/adapters/node/node-worker-host.ts';

/** Recording fake for the `worker_threads.Worker` constructor. */
class FakeNodeWorker implements NodeWorkerLike {
  static instances: FakeNodeWorker[] = [];
  readonly posted: unknown[] = [];
  /** The transfer list of each post, by index into `posted`; `undefined` when the post carried none. */
  readonly transfers: unknown[] = [];
  /**
   * The exact argument count of each post, so a one-argument call stays
   * distinguishable from one that passes `undefined` explicitly.
   */
  readonly postArgCounts: number[] = [];
  readonly listeners = new Map<string, (arg: unknown) => void>();
  terminated = false;

  readonly options: readonly unknown[];

  constructor(
    readonly specifier: string | URL,
    ...options: readonly unknown[]
  ) {
    this.options = options;
    FakeNodeWorker.instances.push(this);
  }

  // Rest parameters, not an optional second parameter: the exact argument
  // count is asserted, and a real `postMessage` sees the same difference.
  postMessage(value: unknown, ...rest: readonly unknown[]): void {
    this.posted.push(value);
    this.transfers.push(rest[0]);
    this.postArgCounts.push(rest.length + 1);
  }

  on(event: 'message' | 'error' | 'exit', listener: (arg: unknown) => void): this {
    this.listeners.set(event, listener);
    return this;
  }

  terminate(): Promise<number> {
    this.terminated = true;
    return Promise.resolve(0);
  }
}

function makeHost(parallelism = 2) {
  FakeNodeWorker.instances = [];
  return createNodeWorkerHost({
    Worker: FakeNodeWorker,
    availableParallelism: () => parallelism,
  });
}

describe('createNodeWorkerHost', () => {
  it('should pass file: specifiers to the constructor as URL instances', () => {
    const host = makeHost();
    host.spawn('file:///tasks/echo.ts');
    expect(FakeNodeWorker.instances[0].specifier).toBeInstanceOf(URL);
    expect(String(FakeNodeWorker.instances[0].specifier)).toBe('file:///tasks/echo.ts');
  });

  it('should pass non-file specifiers through as strings', () => {
    const host = makeHost();
    host.spawn('./tasks/echo.js');
    expect(FakeNodeWorker.instances[0].specifier).toBe('./tasks/echo.js');
  });

  it('gives a memory limit to the worker, and no options without one', () => {
    const host = makeHost();
    host.spawn('./a.js');
    host.spawn('./b.js', {});
    host.spawn('./c.js', { maxMemoryMb: 64 });
    expect(FakeNodeWorker.instances.map(({ options }) => options)).toEqual([
      [],
      [],
      [{ resourceLimits: { maxOldGenerationSizeMb: 64 } }],
    ]);
  });

  it.each([
    [[], '', false],
    [['--max-semi-space-size=32'], '--enable-source-maps', false],
    [['--max-old-space-size=4096'], '', true],
    [['--max_old_space_size', '2048'], '', true],
    [['--max-old-space-size-percentage=50'], '', true],
    [['--max-heap-size=2048'], '', true],
    [['-max-old-space-size=2048'], '', true],
    [['--title=--max-old-space-size'], '', false],
    [[], '"--max-old-space-size=2048"', true],
    [[], '--enable-source-maps --max-old-space-size=2048', true],
  ])('with the flags %j and NODE_OPTIONS "%s", a heap size is set: %s', (args, options, set) => {
    expect(hasHeapSizeFlag(args, options)).toBe(set);
  });

  it.each([
    ['', true],
    ['--max-old-space-size=2048', false],
  ])('with NODE_OPTIONS "%s", limitsMemory() is %s', (options, limited) => {
    vi.stubEnv('NODE_OPTIONS', options);
    try {
      expect(makeHost().limitsMemory?.()).toBe(limited);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('should forward postMessage to the worker', () => {
    const host = makeHost();
    const handle = host.spawn('./x.js');
    handle.postMessage({ n: 1 });
    expect(FakeNodeWorker.instances[0].posted).toEqual([{ n: 1 }]);
  });

  it('should forward a transfer list to worker.postMessage as the second argument', () => {
    const host = makeHost();
    const handle = host.spawn('./x.js');
    const buffer = new ArrayBuffer(4);
    handle.postMessage({ n: 1 }, [buffer]);
    expect(FakeNodeWorker.instances[0].posted).toEqual([{ n: 1 }]);
    // `node:worker_threads` takes the bare transfer list.
    expect(FakeNodeWorker.instances[0].transfers[0]).toEqual([buffer]);
    expect(FakeNodeWorker.instances[0].postArgCounts[0]).toBe(2);
  });

  it('should post with one argument when there is no transfer list', () => {
    // Negative test: with no transfer the post must stay the exact
    // one-argument call it was before the parameter existed.
    const host = makeHost();
    const handle = host.spawn('./x.js');
    handle.postMessage({ n: 1 });
    expect(FakeNodeWorker.instances[0].postArgCounts[0]).toBe(1);
    expect(FakeNodeWorker.instances[0].transfers[0]).toBeUndefined();
  });

  it('should deliver message payloads unwrapped to onMessage listeners', () => {
    const host = makeHost();
    const handle = host.spawn('./x.js');
    const received: unknown[] = [];
    handle.onMessage((message) => received.push(message));
    FakeNodeWorker.instances[0].listeners.get('message')?.({ n: 9 });
    expect(received).toEqual([{ n: 9 }]);
  });

  it('should pass Error instances through onError unchanged', () => {
    const host = makeHost();
    const handle = host.spawn('./x.js');
    const received: Error[] = [];
    handle.onError((error) => received.push(error));
    const original = new Error('thread died');
    FakeNodeWorker.instances[0].listeners.get('error')?.(original);
    expect(received[0]).toBe(original);
  });

  it('should wrap non-Error error payloads in an Error', () => {
    const host = makeHost();
    const handle = host.spawn('./x.js');
    const received: Error[] = [];
    handle.onError((error) => received.push(error));
    FakeNodeWorker.instances[0].listeners.get('error')?.('string failure');
    expect(received[0]).toBeInstanceOf(Error);
    expect(received[0].message).toBe('string failure');
  });

  it('should normalize terminate() to Promise<void>', async () => {
    const host = makeHost();
    const handle = host.spawn('./x.js');
    const result = await handle.terminate();
    expect(result).toBeUndefined();
    expect(FakeNodeWorker.instances[0].terminated).toBe(true);
  });

  it('should delegate availableParallelism to the injected os function', () => {
    expect(makeHost(12).availableParallelism()).toBe(12);
  });

  it('should default to the real node:worker_threads and node:os modules', () => {
    const host = createNodeWorkerHost();
    expect(host.availableParallelism()).toBeGreaterThanOrEqual(1);
  });
});

describe('createNodeWorkerHost — exit signal (X8-7)', () => {
  it('should report exit detection (node:worker_threads always emits exit)', () => {
    expect(makeHost().reportsExit?.()).toBe(true);
  });

  it('should register an exit listener on the worker', () => {
    const handle = makeHost().spawn('./x.js');
    handle.onExit?.(() => {});
    expect(FakeNodeWorker.instances[0].listeners.has('exit')).toBe(true);
  });

  it('should forward the numeric exit code', () => {
    const handle = makeHost().spawn('./x.js');
    const codes: (number | null)[] = [];
    handle.onExit?.((code) => codes.push(code));

    FakeNodeWorker.instances[0].listeners.get('exit')?.(0);

    expect(codes).toEqual([0]);
  });

  it('should report null when the runtime hands over a non-numeric code', () => {
    const handle = makeHost().spawn('./x.js');
    const codes: (number | null)[] = [];
    handle.onExit?.((code) => codes.push(code));

    FakeNodeWorker.instances[0].listeners.get('exit')?.(undefined);

    expect(codes).toEqual([null]);
  });
});

/**
 * Unit tests for D10 (M149) — transferable buffers, runtime side: the
 * `transferable()` wrapper, `unwrapTransferable`'s brand detection,
 * `wireWorkerTask`'s reply posting (unwrapped result + transfer list, one
 * argument when there is none, and the I8 catch for a reply that cannot be
 * posted), and `resolveTaskPort`'s per-channel transfer shapes. The buffer
 * list rule itself is `assertTransferList` in `common` (M149 I8); its case
 * table lives in `packages/common/test/unit/transfer-list.test.ts`, and this
 * file keeps one wiring test proving `transferable()` calls it.
 *
 * The last describe is a child-process proof that runs the WEB worker host
 * under `bun` when the binary is on PATH (Bun's transfer support was
 * unverified when the milestone was planned); it skips otherwise.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { WorkerTaskReply } from '@setu-ts/common';
import { isWorkerTaskReply } from '@setu-ts/common';

import { resolveTaskPort, wireWorkerTask } from '../../src/worker/task-port.ts';
import type { NodePortLike, TaskPort } from '../../src/worker/task-port.ts';
import { transferable, unwrapTransferable } from '../../src/worker/transferable.ts';
import { build } from 'esbuild';
import type { Plugin } from 'esbuild';

const root = fileURLToPath(new URL('../../../../', import.meta.url));

/** A TaskPort recording every post with its exact argument count. */
class RecordingPort implements TaskPort {
  readonly calls: { message: unknown; transfer: unknown; args: number }[] = [];
  private listener: ((message: unknown) => void) | null = null;

  // Rest parameters, not an optional second parameter: the exact argument
  // count is the assertion, so a one-argument call stays distinguishable from
  // one that passes `undefined` explicitly.
  postMessage(message: unknown, ...rest: readonly unknown[]): void {
    this.calls.push({ message, transfer: rest[0], args: rest.length + 1 });
  }

  onMessage(listener: (message: unknown) => void): void {
    this.listener = listener;
  }

  deliver(message: unknown): void {
    this.listener?.(message);
  }
}

/**
 * Waits until the port has posted `count` messages. Takes only the recorded
 * `calls`, so both recording fakes (RecordingPort, CloningPort) fit.
 */
async function postedAtLeast(
  port: { readonly calls: readonly unknown[] },
  count: number,
): Promise<void> {
  for (let i = 0; i < 50 && port.calls.length < count; i++) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 1));
  }
}

/**
 * A TaskPort that reproduces the real producer's clone behaviour: it runs the
 * same structured clone a real post runs, so a result that cannot be cloned
 * (a function) or a transfer entry that is detached throws `DataCloneError`
 * from the fake exactly as it throws from `postMessage` — and a refused post
 * leaves the port unrecorded, the order the I8 catch depends on.
 */
class CloningPort implements TaskPort {
  readonly calls: { message: unknown; transfer: unknown; args: number }[] = [];
  private listener: ((message: unknown) => void) | null = null;

  postMessage(message: unknown, ...rest: readonly unknown[]): void {
    // The cast stands in for the untyped channel: `wireWorkerTask` passes a
    // real (validated) list here, exactly as the port contract declares. The
    // spread satisfies the DOM lib's mutable `Transferable[]` option type.
    structuredClone(
      message,
      rest[0] === undefined ? undefined : { transfer: [...(rest[0] as readonly ArrayBuffer[])] },
    );
    this.calls.push({ message, transfer: rest[0], args: rest.length + 1 });
  }

  onMessage(listener: (message: unknown) => void): void {
    this.listener = listener;
  }

  deliver(message: unknown): void {
    this.listener?.(message);
  }
}

/** Detaches a buffer the way a real transfer does, so "detached" is a real state. */
function detach(buffer: ArrayBuffer): void {
  structuredClone(buffer, { transfer: [buffer] });
}

describe('transferable', () => {
  it('should wrap the result and copy the buffer list', () => {
    const buffer = new ArrayBuffer(4);
    const list = [buffer];
    const wrapped = transferable({ n: 1 }, list);
    expect(wrapped.value).toEqual({ n: 1 });
    expect(wrapped.buffers).toEqual([buffer]);
    // The validated list is a copy: mutating the caller's array afterwards
    // cannot change what the port posts.
    list.push(new ArrayBuffer(4));
    expect(wrapped.buffers).toHaveLength(1);
  });

  it('should not detach the buffers at wrap time', () => {
    const buffer = new ArrayBuffer(16);
    transferable({ n: 1 }, [buffer]);
    // Detachment happens when the reply is posted, not when the wrapper is
    // built — the task may still read its own buffers after wrapping.
    expect(buffer.byteLength).toBe(16);
    expect(buffer.detached).toBe(false);
  });

  it('should refuse an invalid list through the shared rule', () => {
    // The rule itself is common's `assertTransferList` (M149 I8); its case
    // table lives in `packages/common/test/unit/transfer-list.test.ts`. This
    // test proves `transferable()` calls it: the refusal is the shared rule's
    // RangeError built from the label `transferable() buffers`, thrown at the
    // task's own call site (wrap time), before any post.
    const buffer = new ArrayBuffer(4);
    expect(() =>
      transferable({ n: 1 }, [buffer, 'nope'] as unknown as readonly ArrayBuffer[]),
    ).toThrow('transferable() buffers[1] must be an ArrayBuffer');
  });
});

describe('unwrapTransferable', () => {
  it('should pass plain values through', () => {
    expect(unwrapTransferable(42)).toEqual({ kind: 'plain', value: 42 });
    expect(unwrapTransferable(null)).toEqual({ kind: 'plain', value: null });
    expect(unwrapTransferable('text')).toEqual({ kind: 'plain', value: 'text' });
  });

  it('should unwrap a transferable wrapper', () => {
    const buffer = new ArrayBuffer(4);
    expect(unwrapTransferable(transferable({ n: 1 }, [buffer]))).toEqual({
      kind: 'transferable',
      value: { n: 1 },
      buffers: [buffer],
    });
  });

  it('should not treat a lookalike object as a wrapper', () => {
    // A string field a task could fake: no brand, so no transfer — the
    // lookalike travels as ordinary structured-clone data.
    const buffer = new ArrayBuffer(4);
    const lookalike = { value: { n: 1 }, buffers: [buffer] };
    expect(unwrapTransferable(lookalike)).toEqual({ kind: 'plain', value: lookalike });
  });
});

describe('wireWorkerTask — transferable results', () => {
  it('should post the ready signal with one argument', () => {
    const port = new RecordingPort();
    wireWorkerTask((input: number) => input, port);
    expect(port.calls).toHaveLength(1);
    expect(port.calls[0].message).toEqual({ __hewp: 1, kind: 'ready' });
    expect(port.calls[0].args).toBe(1);
  });

  it('should post the unwrapped result with the wrapper buffers as the transfer list', async () => {
    const port = new RecordingPort();
    const buffer = new ArrayBuffer(4);
    wireWorkerTask(() => transferable({ size: 4 }, [buffer]), port);

    port.deliver({ __hewp: 1, kind: 'task', id: 5, input: null });
    await postedAtLeast(port, 2);

    const call = port.calls[1];
    const reply = call.message as WorkerTaskReply;
    expect(isWorkerTaskReply(reply)).toBe(true);
    expect(reply.id).toBe(5);
    expect(reply.ok).toBe(true);
    // The host receives the PLAIN result, never the wrapper.
    expect(reply.result).toEqual({ size: 4 });
    expect(call.transfer).toEqual([buffer]);
  });

  it('should post the reply without a transfer list when the result is not a wrapper', async () => {
    const port = new RecordingPort();
    wireWorkerTask((input: number) => input * 2, port);

    port.deliver({ __hewp: 1, kind: 'task', id: 1, input: 21 });
    await postedAtLeast(port, 2);

    expect((port.calls[1].message as WorkerTaskReply).result).toBe(42);
    // No transfer: the channel turns this into the exact one-argument call it
    // was before the parameter existed (the resolveTaskPort tests below
    // assert that shape on both channels).
    expect(port.calls[1].transfer).toBeUndefined();
  });

  it('should report a transferable() refusal as the task error', async () => {
    const port = new RecordingPort();
    const buffer = new ArrayBuffer(4);
    wireWorkerTask(() => transferable({ ok: true }, [buffer, buffer]), port);

    port.deliver({ __hewp: 1, kind: 'task', id: 9, input: null });
    await postedAtLeast(port, 2);

    const call = port.calls[1];
    const reply = call.message as WorkerTaskReply;
    expect(reply.ok).toBe(false);
    expect(reply.error?.name).toBe('RangeError');
    expect(reply.error?.message).toContain('duplicates');
    // The refusal beat the post: nothing carried a transfer list.
    expect(call.transfer).toBeUndefined();
  });

  it('should still reply ok:false when the handler itself throws', async () => {
    const port = new RecordingPort();
    wireWorkerTask(() => {
      throw new RangeError('out of range');
    }, port);

    port.deliver({ __hewp: 1, kind: 'task', id: 7, input: null });
    await postedAtLeast(port, 2);

    const reply = port.calls[1].message as WorkerTaskReply;
    expect(reply.ok).toBe(false);
    expect(reply.error?.name).toBe('RangeError');
    expect(port.calls[1].transfer).toBeUndefined();
  });
});

describe('wireWorkerTask — replies that cannot be posted (I8)', () => {
  it('should report a non-cloneable result as the task error, DataCloneError and all', async () => {
    const port = new CloningPort();
    wireWorkerTask(() => ({ fn: () => 1 }), port);

    port.deliver({ __hewp: 1, kind: 'task', id: 11, input: null });
    await postedAtLeast(port, 2);

    // The ok:true reply was refused by the clone (the port never recorded
    // it); what reached the host instead is an error reply for the SAME id,
    // carrying the post error's name and message, with no transfer list.
    expect(port.calls).toHaveLength(2);
    const reply = port.calls[1].message as WorkerTaskReply;
    expect(isWorkerTaskReply(reply)).toBe(true);
    expect(reply.id).toBe(11);
    expect(reply.ok).toBe(false);
    expect(reply.error?.name).toBe('DataCloneError');
    expect(reply.error?.message).toContain('could not be cloned');
    expect(port.calls[1].transfer).toBeUndefined();
    expect(port.calls[1].args).toBe(1);
  });

  it('should keep serving the next task after an unpostable reply', async () => {
    // The defect this guards: the post's throw escaped the async handler, so
    // the caller got a generic crash and the worker was replaced.
    const port = new CloningPort();
    let calls = 0;
    wireWorkerTask((input: number) => {
      calls += 1;
      return calls === 1 ? { fn: () => 1 } : { n: input };
    }, port);

    port.deliver({ __hewp: 1, kind: 'task', id: 1, input: 41 });
    await postedAtLeast(port, 2);
    port.deliver({ __hewp: 1, kind: 'task', id: 2, input: 42 });
    await postedAtLeast(port, 3);

    expect((port.calls[1].message as WorkerTaskReply).ok).toBe(false);
    const second = port.calls[2].message as WorkerTaskReply;
    expect(second.id).toBe(2);
    expect(second.ok).toBe(true);
    expect(second.result).toEqual({ n: 42 });
  });

  it('should report a buffer the task detached after transferable() as the task error', async () => {
    const port = new CloningPort();
    wireWorkerTask(() => {
      const buffer = new ArrayBuffer(8);
      const wrapper = transferable({ ok: true }, [buffer]);
      // The task moved the buffer somewhere else after wrapping — a real
      // producer mistake the wrap-time validation cannot see: the reply's
      // transfer list now holds a detached buffer, which a real post refuses
      // with DataCloneError (measured on Node 24).
      detach(buffer);
      return wrapper;
    }, port);

    port.deliver({ __hewp: 1, kind: 'task', id: 12, input: null });
    await postedAtLeast(port, 2);

    const reply = port.calls[1].message as WorkerTaskReply;
    expect(reply.ok).toBe(false);
    expect(reply.error?.name).toBe('DataCloneError');
    expect(port.calls[1].transfer).toBeUndefined();
  });
});

describe('wireWorkerTask — error shape', () => {
  it('should omit the stack when the thrown error has none', async () => {
    const port = new RecordingPort();
    const error = new Error('no stack');
    // V8 keeps `stack` as an own configurable property; deleting it before
    // the first read leaves the error without one, which is the case the
    // protocol's optional `stack` field exists for.
    delete error.stack;
    wireWorkerTask(() => {
      throw error;
    }, port);

    port.deliver({ __hewp: 1, kind: 'task', id: 3, input: null });
    await postedAtLeast(port, 2);

    const reply = port.calls[1].message as WorkerTaskReply;
    expect(reply.ok).toBe(false);
    expect(reply.error?.name).toBe('Error');
    expect(reply.error?.message).toBe('no stack');
    expect(reply.error?.stack).toBeUndefined();
  });
});

describe('resolveTaskPort — transfer shapes', () => {
  it('should post { transfer } on the web channel and one argument when absent', () => {
    const calls: unknown[][] = [];
    const scope = {
      postMessage: (...args: unknown[]) => {
        calls.push(args);
      },
      onmessage: null,
    };
    const port = resolveTaskPort(scope, null);
    const buffer = new ArrayBuffer(4);

    port.postMessage({ a: 1 });
    port.postMessage({ a: 2 }, [buffer]);

    expect(calls[0]).toHaveLength(1);
    expect(calls[1]).toHaveLength(2);
    // The web option form, verified against Deno (lane round-trip) and Bun
    // (the child-process proof below).
    expect(calls[1][1]).toEqual({ transfer: [buffer] });
  });

  it('should post the transfer list on the node channel and one argument when absent', () => {
    const calls: unknown[][] = [];
    const nodePort: NodePortLike = {
      postMessage: (...args: unknown[]) => {
        calls.push(args);
      },
      on: () => undefined,
    };
    const port = resolveTaskPort({}, nodePort);
    const buffer = new ArrayBuffer(4);

    port.postMessage({ a: 1 });
    port.postMessage({ a: 2 }, [buffer]);

    expect(calls[0]).toHaveLength(1);
    expect(calls[1]).toHaveLength(2);
    // `node:worker_threads` takes the bare transfer list.
    expect(calls[1][1]).toEqual([buffer]);
  });
});

// ---------------------------------------------------------------------------
// Bun child-process proof (M149 D10) — Bun's transfer support was unverified
// when the milestone was planned. Skips when `bun` is not on PATH.
// ---------------------------------------------------------------------------

/** Whether a binary runs here. */
function installed(binary: string): boolean {
  return spawnSync(binary, ['--version'], { encoding: 'utf8' }).status === 0;
}

/**
 * Bundles `@setu-ts/*` imports from each package's `src` (CI builds no
 * `dist`), the same mapping the runtime-edges Bun proofs use.
 */
const sourceWorkspace: Plugin = {
  name: 'source-workspace',
  setup(builder) {
    builder.onResolve({ filter: /^@setu-ts\// }, (args) => ({
      path: resolve(root, 'packages', args.path.slice('@setu-ts/'.length), 'src/index.ts'),
    }));
  },
};

const BUN_DIR = resolve(root, '.tmp/m149-bun-transfer');

describe.runIf(installed('bun'))('web host transfer under Bun (child process)', () => {
  it('should move an input buffer and receive a transferred result under bun', async () => {
    await mkdir(BUN_DIR, { recursive: true });
    const buildOptions = {
      bundle: true,
      platform: 'node' as const,
      format: 'esm' as const,
      logLevel: 'silent' as const,
      plugins: [sourceWorkspace],
    };
    await build({
      ...buildOptions,
      entryPoints: [resolve(root, 'packages/runtime/test/fixtures/bun-transfer-task.ts')],
      outfile: resolve(BUN_DIR, 'bun-transfer-task.mjs'),
    });
    await build({
      ...buildOptions,
      entryPoints: [resolve(root, 'packages/runtime/test/fixtures/bun-transfer-host.ts')],
      outfile: resolve(BUN_DIR, 'bun-transfer-host.mjs'),
    });

    const output = await new Promise<string>((resolveOutput, reject) => {
      const child = spawn('bun', [resolve(BUN_DIR, 'bun-transfer-host.mjs')], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const timeout = setTimeout(() => {
        child.kill();
        reject(new Error('Bun transfer child exceeded 30 s'));
      }, 30_000);
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      // `close`, not `exit`: `exit` can fire before stdout has been read to
      // the end.
      child.on('close', (code) => {
        clearTimeout(timeout);
        if (code === 0) {
          resolveOutput(stdout);
        } else {
          reject(new Error(`bun exited ${String(code)}: ${stderr}`));
        }
      });
    });

    // The fixture prints exactly one line; `at(-1)` is it (non-null: a child
    // that printed nothing already exited non-zero above).
    const record = JSON.parse(output.trim().split('\n').at(-1)!) as Record<string, unknown>;
    expect(record).toMatchObject({
      ok: true,
      // The 1 MiB input buffer was detached in the "caller" at the post...
      inputDetachedAtPost: true,
      // ...and the transferred result arrived intact: the worker summed the
      // moved bytes and moved a same-size output buffer back.
      outputIntact: true,
      sum: 5 * 1024 * 1024,
      outputLength: 1024 * 1024,
    });
  }, 60_000);
});

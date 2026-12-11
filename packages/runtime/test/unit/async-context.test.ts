/**
 * `createAsyncContext` (M148) — the `AsyncLocalStorage`-backed
 * `IAsyncContext` contract, and the merge seam that carries it into
 * `IRuntimeServices`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createAsyncContext } from '../../src/services/async-context.ts';
import { mergeRuntimeServices } from '../../src/services/cross-runtime.ts';

describe('createAsyncContext', () => {
  it('get() outside run is undefined', () => {
    const context = createAsyncContext<string>();
    expect(context.get()).toBeUndefined();
  });

  it('inside run(v, fn), get() is v, including after an await inside fn', async () => {
    const context = createAsyncContext<string>();
    const seen = await context.run('outer', async () => {
      await Promise.resolve();
      return context.get();
    });
    expect(seen).toBe('outer');
  });

  it('two concurrent run calls with different values each see only their own value', async () => {
    const context = createAsyncContext<string>();
    const [a, b] = await Promise.all([
      context.run('a', async () => {
        await new Promise((resolve) => {
          globalThis.setTimeout(resolve, 5);
        });
        return context.get();
      }),
      context.run('b', async () => {
        await new Promise((resolve) => {
          globalThis.setTimeout(resolve, 1);
        });
        return context.get();
      }),
    ]);
    expect(a).toBe('a');
    expect(b).toBe('b');
  });

  it('mergeRuntimeServices carries createAsyncContext when given and omits it when not given', () => {
    const divergent = {
      platform: () => 'node' as const,
      version: () => 'test',
      hostname: () => 'test',
      env: {},
      exit: (): never => {
        throw new Error('exit');
      },
    };
    const given = mergeRuntimeServices({ ...divergent, createAsyncContext });
    expect(given.createAsyncContext).toBe(createAsyncContext);
    expect(given.createAsyncContext!<string>().get()).toBeUndefined();
    const omitted = mergeRuntimeServices(divergent);
    expect('createAsyncContext' in omitted).toBe(false);
  });
});

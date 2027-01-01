/**
 * A class's `Symbol.dispose` / `Symbol.asyncDispose` is not called by the
 * container on its own: cleanup goes through the provider's `dispose`
 * callback.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { createContainer } from '../../src/index.ts';

describe('Symbol.dispose on a scoped class', () => {
  it('is not called by itself when the scope is disposed', async () => {
    const disposed = vi.fn();
    const asyncDisposed = vi.fn();
    class Resource {
      [Symbol.dispose](): void {
        disposed();
      }
      [Symbol.asyncDispose](): Promise<void> {
        asyncDisposed();
        return Promise.resolve();
      }
    }
    const c = createContainer();
    c.register('resource', { useClass: Resource }, { scope: 'scoped' });
    const scope = c.createScope();
    scope.resolve('resource');
    await scope.dispose();
    expect(disposed).not.toHaveBeenCalled();
    expect(asyncDisposed).not.toHaveBeenCalled();
  });

  it('is cleaned up through the provider dispose callback', async () => {
    const disposed = vi.fn();
    class Resource {
      [Symbol.dispose](): void {
        disposed();
      }
    }
    const c = createContainer();
    c.register(
      'resource',
      { useClass: Resource },
      { scope: 'scoped', dispose: (value: Resource) => value[Symbol.dispose]() },
    );
    const scope = c.createScope();
    scope.resolve('resource');
    await scope.dispose();
    expect(disposed).toHaveBeenCalledTimes(1);
  });
});

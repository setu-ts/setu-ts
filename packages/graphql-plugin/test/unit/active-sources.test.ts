/**
 * The active-sources registry: shutdown ends and releases every live source,
 * waits for the releases, and bounds the wait.
 */

import { describe, expect, it } from 'vitest';
import { createActiveSources } from '../../src/transports/active-sources.ts';
import type { ActiveSource } from '../../src/transports/active-sources.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

describe('createActiveSources', () => {
  it('ends and releases every tracked source, returning 0 when all settle', async () => {
    const { fake, runtime } = createFakeRuntime();
    const registry = createActiveSources(runtime);
    const ended: string[] = [];
    const released: string[] = [];
    for (const name of ['a', 'b']) {
      registry.add({
        end: () => ended.push(name),
        release: () => {
          released.push(name);
          return Promise.resolve();
        },
      });
    }

    const notReleased = await registry.closeAll(1000);

    expect(notReleased).toBe(0);
    expect(ended).toEqual(['a', 'b']);
    expect(released).toEqual(['a', 'b']);
    // The timeout was cleared once every release settled.
    expect(fake.activeTimerCount).toBe(0);
  });

  it('waits for a release that is still in flight when shutdown starts', async () => {
    const { runtime } = createFakeRuntime();
    const registry = createActiveSources(runtime);
    const gate = Promise.withResolvers<void>();
    let settled = false;
    registry.add({
      release: () =>
        gate.promise.then(() => {
          settled = true;
        }),
    });

    // Shutdown starts while the release is in flight: the registry must wait
    // for the release promise, not just for the call to return.
    const closing = registry.closeAll(1000);
    let closed = false;
    void closing.then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    expect(settled).toBe(false);

    gate.resolve();
    expect(await closing).toBe(0);
    expect(settled).toBe(true);
    expect(closed).toBe(true);
  });

  it('resolves after the timeout and counts the sources that did not settle', async () => {
    const { fake, runtime } = createFakeRuntime();
    const registry = createActiveSources(runtime);
    registry.add({ release: () => new Promise<void>(() => {}) });
    registry.add({ release: () => Promise.resolve() });

    const closing = registry.closeAll(1000);
    let resolved = false;
    void closing.then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);

    fake.runTimers();
    expect(await closing).toBe(1);
  });

  it('ends and releases a source added after closeAll, at once', async () => {
    const { runtime } = createFakeRuntime();
    const registry = createActiveSources(runtime);
    expect(await registry.closeAll(1000)).toBe(0);

    let ended = false;
    let released = false;
    registry.add({
      end: () => {
        ended = true;
      },
      release: () => {
        released = true;
        return Promise.resolve();
      },
    });
    await Promise.resolve();

    expect(ended).toBe(true);
    expect(released).toBe(true);
  });

  it('counts a synchronously throwing release as settled', async () => {
    const { runtime } = createFakeRuntime();
    const registry = createActiveSources(runtime);
    registry.add({
      release: () => {
        throw new Error('release exploded');
      },
    });

    expect(await registry.closeAll(1000)).toBe(0);
  });

  it('does not wait for a source removed before shutdown', async () => {
    const { runtime } = createFakeRuntime();
    const registry = createActiveSources(runtime);
    const source: ActiveSource = { release: () => new Promise<void>(() => {}) };
    registry.add(source);
    registry.remove(source);

    expect(await registry.closeAll(1000)).toBe(0);
  });
});

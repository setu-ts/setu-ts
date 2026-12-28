/**
 * A start that fails after the scheduler has opened its lock client closes the client and leaves no
 * job armed, so nothing keeps the process alive.
 *
 * @module
 */
import { expect, it, vi } from 'vitest';
import { fromNodeRedis } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { nodeRedisFake } from '../../../common/test/fixtures/node-redis-fake.ts';
import { FakeRuntime } from '../fixtures/fake-runtime.ts';
import { SchedulerPlugin } from '../../src/index.ts';

it('closes the lock client and stops the jobs when a declared job is refused', async () => {
  const raw = nodeRedisFake();
  const client = fromNodeRedis(() => raw);
  const handler = vi.fn();
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      SchedulerPlugin({
        distributedLock: { enabled: true, storage: 'redis', keyPrefix: 'test:', client },
        jobs: [
          { trigger: 'delay', name: 'first', delayMs: 30, handler },
          { trigger: 'cron', name: 'second', expression: 'not a cron', handler },
        ],
      }),
    ],
  });

  await expect(app.start()).rejects.toThrow('second');
  // The first job claimed its slot, so the client was opened.
  expect(raw.connect).toHaveBeenCalledTimes(1);
  expect(client.status).toBe('end');
  expect(raw.isOpen).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(handler).not.toHaveBeenCalled();
});

it('closes the client of its factory at once when stopped while it still connects', async () => {
  const raw = nodeRedisFake();
  raw.connect.mockImplementation(() => {
    raw.isOpen = true;
    return new Promise(() => {});
  });
  const client = fromNodeRedis(() => raw, { commandTimeoutMs: 0 });
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      SchedulerPlugin({
        drainTimeoutMs: 20,
        distributedLock: { enabled: true, storage: 'redis', keyPrefix: 'test:', client },
        jobs: [{ trigger: 'delay', name: 'job', delayMs: 1, handler: () => {} }],
      }),
    ],
  });
  void app.start().catch(() => {});
  await vi.waitFor(() => expect(raw.connect).toHaveBeenCalled());
  await app.stop();

  expect(client.status).toBe('end');
  expect(raw.isOpen).toBe(false);
});

it('a failed declared delay claim closes the owned client and clears timers', async () => {
  const runtime = new FakeRuntime();
  const raw = nodeRedisFake();
  raw.sendCommand.mockImplementation((argv) =>
    argv[0] === 'SET' ? Promise.reject(new Error('Redis could not answer')) : Promise.resolve(0),
  );
  const client = fromNodeRedis(() => raw);
  const handler = vi.fn();
  const app = createApplication({
    plugins: [
      RuntimePlugin({ platform: 'deno', adapters: { deno: () => runtime } }),
      SchedulerPlugin({
        distributedLock: { enabled: true, storage: 'redis', keyPrefix: 'test:', client },
        jobs: [
          { trigger: 'every', name: 'periodic', intervalMs: 1000, handler },
          { trigger: 'delay', name: 'delayed', delayMs: 30, handler },
        ],
      }),
    ],
  });
  await expect(app.start()).rejects.toThrow('delayed');
  expect(client.status).toBe('end');
  expect(raw.isOpen).toBe(false);
  expect(runtime.getPendingTimerCount()).toBe(0);
  expect(handler).not.toHaveBeenCalled();
});

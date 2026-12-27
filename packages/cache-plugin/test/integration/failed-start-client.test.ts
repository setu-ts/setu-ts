/**
 * A Redis client a factory made for the plugin is closed when the application fails to start, so
 * nothing keeps the process alive.
 *
 * @module
 */
import { Redis } from 'ioredis';
import { expect, it, vi } from 'vitest';
import { fromNodeRedis } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { nodeRedisFake } from '../../../common/test/fixtures/node-redis-fake.ts';
import { CachePlugin } from '../../src/index.ts';

it('closes the client of its factory when the first connect fails', async () => {
  const raw = nodeRedisFake();
  // As node-redis does while the server is away: the client stays open and tries again.
  raw.connect.mockImplementation(() => {
    raw.isOpen = true;
    return Promise.reject(new Error('refused'));
  });
  const client = fromNodeRedis(() => raw);
  const app = createApplication({
    plugins: [RuntimePlugin(), CachePlugin({ store: 'redis', options: { client } })],
  });

  await expect(app.start()).rejects.toThrow('refused');
  expect(client.status).toBe('end');
  expect(raw.isOpen).toBe(false);
});

it('closes the client it built itself when the first connect fails', async () => {
  const closed = vi.spyOn(Redis.prototype, 'disconnect');
  try {
    // Port 1 refuses. ioredis would go on trying, and keep the process alive.
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        CachePlugin({ store: 'redis', options: { url: 'redis://127.0.0.1:1' } }),
      ],
    });
    await expect(app.start()).rejects.toThrow();
    expect(closed).toHaveBeenCalledTimes(1);
  } finally {
    const clients = [...closed.mock.contexts] as Redis[];
    closed.mockRestore();
    for (const client of clients) client.disconnect();
  }
});

it('closes the client of its factory at once when stopped during a connect that hangs', async () => {
  const raw = nodeRedisFake();
  raw.connect.mockImplementation(() => {
    raw.isOpen = true;
    return new Promise(() => {});
  });
  const client = fromNodeRedis(() => raw, { commandTimeoutMs: 0 });
  const app = createApplication({
    plugins: [RuntimePlugin(), CachePlugin({ store: 'redis', options: { client } })],
  });

  const starting = app.start();
  starting.catch(() => {});
  await vi.waitFor(() => expect(raw.connect).toHaveBeenCalled());
  await app.stop();

  expect(client.status).toBe('end');
  expect(raw.isOpen).toBe(false);
});

it('leaves a client of the application open when the first connect fails', async () => {
  const raw = nodeRedisFake();
  raw.connect.mockImplementation(() => {
    raw.isOpen = true;
    return Promise.reject(new Error('refused'));
  });
  const client = fromNodeRedis(raw);
  const app = createApplication({
    plugins: [RuntimePlugin(), CachePlugin({ store: 'redis', options: { client } })],
  });

  await expect(app.start()).rejects.toThrow('refused');
  expect(raw.isOpen).toBe(true);
});

/**
 * A Redis client a factory made for the plugin is closed when the application fails to start, so
 * nothing keeps the process alive.
 *
 * @module
 */
import { expect, it, vi } from 'vitest';
import { fromNodeRedis } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { nodeRedisFake } from '../../../common/test/fixtures/node-redis-fake.ts';
import { MessagingPlugin } from '../../src/index.ts';
import { RedisStreamsBroker } from '../../src/brokers/redis-streams-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

it('closes the client of its factory when the first connect fails', async () => {
  const raw = nodeRedisFake();
  // As node-redis does while the server is away: the client stays open and tries again.
  raw.connect.mockImplementation(() => {
    raw.isOpen = true;
    return Promise.reject(new Error('refused'));
  });
  const client = fromNodeRedis(() => raw);
  const app = createApplication({
    plugins: [RuntimePlugin(), MessagingPlugin({ broker: 'redis-streams', client })],
  });

  await expect(app.start()).rejects.toThrow('refused');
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
    plugins: [RuntimePlugin(), MessagingPlugin({ broker: 'redis-streams', client })],
  });

  await expect(app.start()).rejects.toThrow('refused');
  expect(raw.isOpen).toBe(true);
});

it('closes the client of its factory at once when disconnected while it still connects', async () => {
  const raw = nodeRedisFake();
  raw.connect.mockImplementation(() => {
    raw.isOpen = true;
    return new Promise(() => {});
  });
  const client = fromNodeRedis(() => raw, { commandTimeoutMs: 0 });
  const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), { client });
  void broker.connect().catch(() => {});
  await vi.waitFor(() => expect(raw.connect).toHaveBeenCalled());
  await broker.disconnect();

  expect(client.status).toBe('end');
  expect(raw.isOpen).toBe(false);
});

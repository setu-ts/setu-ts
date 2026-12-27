/**
 * Who closes a Redis client that was given to the plugin.
 *
 * @module
 */
import { expect, it } from 'vitest';
import { fromNodeRedis } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { nodeRedisFake } from '../../../common/test/fixtures/node-redis-fake.ts';
import { IdempotencyPlugin } from '../../src/index.ts';

const appWith = (client: ReturnType<typeof fromNodeRedis>) =>
  createApplication({
    plugins: [
      RuntimePlugin(),
      IdempotencyPlugin({ store: { type: 'redis', namespace: 'shop', client } }),
    ],
  });

it.each([
  ['closes the client of a factory', true],
  ['leaves a client of the application open', false],
])('the stop %s', async (_does, factory) => {
  const raw = nodeRedisFake();
  const app = appWith(factory ? fromNodeRedis(() => raw) : fromNodeRedis(raw));
  await app.start();
  expect(raw.isOpen).toBe(true);
  await app.stop();
  expect(raw.isOpen).toBe(!factory);
});

it('closes the client of its factory when the server was never reached', async () => {
  const raw = nodeRedisFake();
  // As node-redis does while the server is away: the client stays open and tries again.
  raw.connect.mockImplementation(() => {
    raw.isOpen = true;
    return new Promise(() => {});
  });
  const app = appWith(fromNodeRedis(() => raw, { commandTimeoutMs: 20 }));
  await app.start();
  await app.stop();
  expect(raw.isOpen).toBe(false);
  expect(raw.close).not.toHaveBeenCalled();
});

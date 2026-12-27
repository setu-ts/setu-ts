import { createConnection, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { Redis } from 'ioredis';
import { createClient } from 'redis';
import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES, fromNodeRedis } from '@setu-ts/common';
import type { IScheduler } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { createNodeRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';
import { SchedulerLockUnavailableError, SchedulerPlugin } from '../../src/index.ts';
import { RedisLock } from '../../src/lock/redis-lock.ts';

const url = process.env['REDIS_URL'];

async function redisProxy(targetUrl: string) {
  const target = new URL(targetUrl);
  const sockets = new Set<Socket>();
  const commands: string[] = [];
  let drop = 0;
  let mute = false;
  let dropped = 0;
  const server = createServer((incoming) => {
    const upstream = createConnection({ host: target.hostname, port: Number(target.port || 6379) });
    sockets.add(incoming);
    sockets.add(upstream);
    incoming.on('error', () => incoming.destroy());
    upstream.on('error', () => upstream.destroy());
    incoming.on('close', () => {
      sockets.delete(incoming);
      upstream.destroy();
    });
    upstream.on('close', () => sockets.delete(upstream));
    incoming.on('data', (chunk) => {
      commands.push(chunk.toString());
      if (!upstream.destroyed) upstream.write(chunk);
    });
    upstream.on('data', (chunk) => {
      if (drop > 0 || mute) {
        if (drop > 0) {
          drop--;
          incoming.destroy();
        }
        dropped++;
      } else {
        incoming.write(chunk);
      }
    });
  });
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Proxy did not bind TCP');
  // The proxy speaks plain TCP on its own port; the rest of the URL stays.
  const proxied = new URL(target);
  proxied.hostname = '127.0.0.1';
  proxied.port = String(address.port);
  return {
    url: proxied.href,
    commands,
    dropped: () => dropped,
    dropNextReply: () => {
      drop++;
    },
    mute: () => {
      mute = true;
    },
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}

async function removeKeys(redis: Redis, prefix: string): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}*`);
    if (keys.length > 0) await redis.del(...keys);
    cursor = next;
  } while (cursor !== '0');
}

describe.skipIf(url === undefined)('scheduler with Redis', () => {
  it('isolates application prefixes and shares each occurrence between replicas of one application', async () => {
    const prefix = `scheduler-test:${crypto.randomUUID()}:`;
    const redis = new Redis(url!, { commandTimeout: 1000 });
    const apps = ['a:', 'b:', 'b:'].map((name) =>
      createApplication({
        plugins: [
          RuntimePlugin(),
          SchedulerPlugin({
            distributedLock: {
              enabled: true,
              storage: 'redis',
              keyPrefix: prefix + name,
              client: redis,
            },
          }),
        ],
      }),
    );
    const runtime = createNodeRuntimeServices();
    const calls = [new Map<number, number>(), new Map<number, number>(), new Map<number, number>()];
    try {
      await Promise.all(apps.map((app) => app.start()));
      await Promise.all(
        apps.map((app, index) =>
          app.services.get<IScheduler>(CAPABILITIES.SCHEDULER).every('same:job', 200, () => {
            const occurrence = Math.round(runtime.now() / 200);
            const counts = calls[index]!;
            counts.set(occurrence, (counts.get(occurrence) ?? 0) + 1);
          }),
        ),
      );
      await vi.waitFor(() => expect(calls[0]!.size).toBeGreaterThanOrEqual(5), { timeout: 3000 });
      await Promise.all(apps.map((app) => app.stop()));
      const occurrences = [...calls[0]!.keys()].slice(1, -1);
      expect(occurrences.length).toBeGreaterThanOrEqual(3);
      for (const occurrence of occurrences) {
        expect(calls[0]!.get(occurrence)).toBe(1);
        expect((calls[1]!.get(occurrence) ?? 0) + (calls[2]!.get(occurrence) ?? 0)).toBe(1);
      }
    } finally {
      try {
        await Promise.allSettled(apps.map((app) => app.stop()));
        await removeKeys(redis, prefix);
      } finally {
        redis.disconnect();
      }
    }
  });

  it.each([false, true])(
    'a stored delay with a lost answer fires once after re-registration (text numbers: %s)',
    async (stringNumbers) => {
      const prefix = `scheduler-test:${crypto.randomUUID()}:`;
      const proxy = await redisProxy(url!);
      const redis = new Redis(url!, { commandTimeout: 1000 });
      const throughProxy = new Redis(proxy.url, {
        commandTimeout: 1000,
        autoResendUnfulfilledCommands: false,
        stringNumbers,
        retryStrategy: () => 10,
      });
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          SchedulerPlugin({
            distributedLock: {
              enabled: true,
              storage: 'redis',
              keyPrefix: prefix,
              client: throughProxy,
              acquireTimeoutMs: 150,
            },
          }),
        ],
      });
      try {
        await throughProxy.ping();
        await app.start();
        const scheduler = app.services.get<IScheduler>(CAPABILITIES.SCHEDULER);
        const handler = vi.fn();
        proxy.dropNextReply();
        const registering = scheduler.delay('same:job', 5, handler);
        const refused = expect(registering).rejects.toBeInstanceOf(SchedulerLockUnavailableError);
        await vi.waitFor(
          async () =>
            expect(await redis.get(`${prefix}scheduler:once:same:job`)).toBeTypeOf('string'),
          { interval: 5 },
        );
        await refused;
        expect(proxy.dropped()).toBe(1);
        await scheduler.delay('same:job', 5, handler);
        await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
        await vi.waitFor(async () => {
          await expect(scheduler.getNextRun('same:job')).rejects.toThrow('No scheduled job');
        });
        expect(await redis.get(`${prefix}scheduler:once:same:job`)).toBeNull();
        expect(handler).toHaveBeenCalledTimes(1);
      } finally {
        try {
          await app.stop();
        } finally {
          try {
            await removeKeys(redis, prefix);
          } finally {
            throughProxy.disconnect();
            redis.disconnect();
            await proxy.close();
          }
        }
      }
    },
  );

  it.each(['url', 'node-redis factory'] as const)(
    'forces a silent owned %s connection closed',
    async (kind) => {
      const proxy = await redisProxy(url!);
      const runtime = createNodeRuntimeServices();
      const reportWarning = vi.fn();
      const client =
        kind === 'node-redis factory'
          ? fromNodeRedis(() => createClient({ url: proxy.url }), { commandTimeoutMs: 0 })
          : undefined;
      const lock = new RedisLock({
        runtime,
        url: proxy.url,
        reportWarning,
        commandTimeoutMs: kind === 'url' ? 0 : 100,
        ...(client === undefined ? {} : { client }),
      });
      try {
        await lock.connect();
        await vi.waitFor(async () => expect(await lock.isHealthy()).toBe(true), { timeout: 3000 });
        proxy.mute();
        // The factory's graceful close waits for an outstanding command. ioredis waits for QUIT.
        if (client !== undefined) {
          void lock.isHealthy();
          await vi.waitFor(() => expect(proxy.dropped()).toBeGreaterThan(0));
        }
        await lock.disconnect();
        expect(reportWarning).toHaveBeenCalledExactlyOnceWith(
          'scheduler-plugin: Redis lock client did not close gracefully',
        );
        await expect(lock.isHealthy()).resolves.toBe(false);
        if (client !== undefined) expect(client.status).toBe('end');
        else expect(proxy.commands.join('')).toContain('quit');
        await lock.disconnect();
        expect(reportWarning).toHaveBeenCalledTimes(1);
      } finally {
        await lock.disconnect();
        await proxy.close();
      }
    },
    10_000,
  );
});

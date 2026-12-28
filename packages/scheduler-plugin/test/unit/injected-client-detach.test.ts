/**
 * The reporter on an injected client is detached when the store stops
 * (M131a audit): a client shared across applications must not report into a
 * stopped one's logger, nor collect one listener pair per application.
 *
 * @module
 */
import { EventEmitter } from 'node:events';
import { FakeRuntime } from '../fixtures/fake-runtime.ts';
import { describe, expect, it, vi } from 'vitest';
import { RedisLock } from '../../src/lock/redis-lock.ts';

/** An injected client that emits events and answers every command. */
function eventClient(methods: readonly string[]): EventEmitter & Record<string, unknown> {
  const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
  for (const method of methods)
    client[method] = () => Promise.resolve(method === 'incr' ? 1 : 'OK');
  return client;
}

/** A client whose QUIT emits an error first, as ioredis does on an unreachable server. */
function quitEmitsError<T extends EventEmitter & Record<string, unknown>>(client: T): T {
  (client as Record<string, unknown>)['quit'] = () => {
    client.emit('error', new Error('write EPIPE'));
    return Promise.resolve('OK');
  };
  return client;
}

/** Marks a client the way `fromNodeRedis(() => ...)` does: the component closes it. */
function createdByFactory<T extends object>(client: T): T {
  return Object.defineProperty(client, Symbol.for('@setu-ts/common.redis.created-by-factory'), {
    value: true,
  });
}

describe('RedisLock injected client', () => {
  it('reports its errors while connected and detaches on disconnect', async () => {
    const client = eventClient(['set', 'quit', 'eval']);
    const reporter = { report: vi.fn(), recovered: vi.fn() };
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://127.0.0.1:1',
      client: client as never,
      connectionErrorReporter: reporter,
    });
    await lock.connect();
    client.emit('error', new Error('down'));
    expect(reporter.report).toHaveBeenCalledTimes(1);
    await lock.disconnect();
    expect(client.listenerCount('error')).toBe(0);
  });

  it('keeps its error listener through the QUIT of a client it owns, then detaches (N-4)', async () => {
    const client = createdByFactory(quitEmitsError(eventClient(['set', 'quit', 'eval'])));
    const reporter = { report: vi.fn(), recovered: vi.fn() };
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://127.0.0.1:1',
      client: client as never,
      connectionErrorReporter: reporter,
    });
    await lock.connect();
    await lock.disconnect();
    expect(reporter.report).toHaveBeenCalledTimes(1);
    expect(client.listenerCount('error')).toBe(0);
  });

  it('a repeated connect after disconnect leaves one listener pair (N-3)', async () => {
    const client = eventClient(['set', 'quit', 'eval']);
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://127.0.0.1:1',
      client: client as never,
    });
    await lock.connect();
    await lock.disconnect();
    await lock.connect();
    expect(client.listenerCount('error')).toBe(1);
    await lock.disconnect();
    expect(client.listenerCount('error')).toBe(0);
  });
});

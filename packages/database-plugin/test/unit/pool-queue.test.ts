/**
 * The mysql2 pool observer against mysql2's own pool. Its server accepts the
 * socket and never sends a handshake, so every connection stays busy and the
 * pool's real queue is what emits the events.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { createPool } from 'mysql2';
import { createPool as createPromisePool } from 'mysql2/promise';
import type { IDatabaseAdapter } from '@setu-ts/common';
import {
  clearQueuedCallers,
  hasQueuedCallers,
  observePoolQueue,
} from '../../src/health/pool-queue.ts';

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const newAdapter = (): IDatabaseAdapter => ({}) as unknown as IDatabaseAdapter;

/** Listens, accepts and says nothing; returns the port. */
async function silentServer(): Promise<number> {
  const sockets: Socket[] = [];
  const server: Server = createServer((socket) => {
    socket.on('error', () => {});
    socket.resume();
    sockets.push(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

class FakePool extends EventEmitter {
  getConnection(): void {}
}

describe('observePoolQueue', () => {
  for (const flavour of ['callback', 'promise'] as const) {
    it(`sees a caller queue in a real mysql2 ${flavour} pool`, async () => {
      const options = {
        host: '127.0.0.1',
        port: await silentServer(),
        connectionLimit: 1,
        connectTimeout: 60_000,
      };
      const promised = flavour === 'promise' ? createPromisePool(options) : undefined;
      const core = promised === undefined ? createPool(options) : undefined;
      const client = (promised ?? core)!;
      const adapter = newAdapter();
      const stop = observePoolQueue({ $client: client }, adapter);
      expect(stop).toBeTypeOf('function');
      const ask = (): void => {
        if (promised !== undefined) void promised.getConnection().catch(() => {});
        else core!.getConnection(() => {});
      };

      ask();
      expect(hasQueuedCallers(adapter)).toBe(false);
      ask();
      expect(hasQueuedCallers(adapter)).toBe(true);

      stop!();
      expect(client.listenerCount('enqueue')).toBe(0);
      if (promised !== undefined) void promised.end().catch(() => {});
      else core!.end(() => {});
    });
  }

  it('keeps the reading while the pool frees or opens connections, until it is cleared', () => {
    const pool = new FakePool();
    const adapter = newAdapter();
    observePoolQueue({ $client: pool }, adapter);

    pool.emit('enqueue');
    // `acquire` can fire while others wait, and `release` says the queue is
    // empty now, not that it was never full.
    pool.emit('acquire');
    pool.emit('release');
    expect(hasQueuedCallers(adapter)).toBe(true);
    clearQueuedCallers(adapter);
    expect(hasQueuedCallers(adapter)).toBe(false);
    pool.emit('enqueue');
    expect(hasQueuedCallers(adapter)).toBe(true);
  });

  it('removes its listeners and its reading at shutdown', () => {
    const pool = new FakePool();
    const adapter = newAdapter();
    const stop = observePoolQueue({ $client: pool }, adapter);
    pool.emit('enqueue');
    stop!();
    expect(hasQueuedCallers(adapter)).toBe(false);
    expect(pool.eventNames()).toEqual([]);
  });

  it('ignores a client that is not a mysql2 pool', () => {
    const pgPool = new EventEmitter();
    for (const database of [
      undefined,
      null,
      {},
      { $client: null },
      { $client: pgPool },
      { $client: { getConnection: () => {} } },
      { $client: { getConnection: () => {}, on: () => {} } },
    ]) {
      const adapter = newAdapter();
      expect(observePoolQueue(database, adapter)).toBeUndefined();
      clearQueuedCallers(adapter);
      expect(hasQueuedCallers(adapter)).toBe(false);
    }
    expect(pgPool.eventNames()).toEqual([]);
  });
});

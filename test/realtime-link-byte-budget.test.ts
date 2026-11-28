/**
 * A WebSocket room on Workers, while a connection's link is still opening or
 * waiting to reopen: what the link refuses goes through the hub's HTTP
 * publish, and still arrives. A link queues only during its first open.
 *
 * Drives websocket-plugin's `RequestBoundRooms` (the caller that falls back)
 * against cloudflare-plugin's `DurableObjectBackplane` and the real hub core
 * behind the shared Durable Object fake, so the 413 is the hub's own.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setImmediate } from 'node:timers/promises';

import type { IWebSocketConnection } from '@setu-ts/common';
import { RequestBoundRooms } from '../packages/websocket-plugin/src/rooms/request-bound-rooms.ts';
import { Room } from '../packages/websocket-plugin/src/rooms/room-registry.ts';
import { DurableObjectBackplane } from '../packages/cloudflare-plugin/src/realtime/durable-object-backplane.ts';
import { LINK_QUEUE_BYTE_BUDGET } from '../packages/cloudflare-plugin/src/realtime/connection-link.ts';
import type { IDurableObjectNamespace } from '../packages/cloudflare-plugin/src/bindings/facades.ts';
import { FakeDurableObjectNamespace } from '../packages/cloudflare-plugin/test/do-fakes.ts';
import { RecordingLogger } from '../packages/cloudflare-plugin/test/fakes.ts';
import { WorkersResponse } from './node-helpers.ts';

const nativeResponse = globalThis.Response;
beforeEach(() => {
  // The Workers fakes answer a 101 that Node's own Response refuses to build.
  globalThis.Response = WorkersResponse;
});
afterEach(() => {
  globalThis.Response = nativeResponse;
});

/** One fixture: a receiver whose link is open, a sender whose link is not. */
async function world(options?: { readonly hubDown?: boolean }): Promise<{
  rooms: RequestBoundRooms;
  sender: IWebSocketConnection;
  got: string[];
  posts: () => number;
  logger: RecordingLogger;
  namespace: FakeDurableObjectNamespace;
}> {
  const real = new FakeDurableObjectNamespace();
  let posts = 0;
  const namespace: IDurableObjectNamespace = {
    idFromName: (name) => real.idFromName(name),
    get: (id) => ({
      fetch: (input: Request | string, init?: RequestInit): Promise<Response> => {
        if (init?.method === 'POST') {
          posts++;
          if (options?.hubDown === true)
            return Promise.resolve(new Response(null, { status: 503 }));
        }
        return real.get(id).fetch(input, init);
      },
    }),
  };
  const logger = new RecordingLogger();
  const backplane = new DurableObjectBackplane(namespace, {
    origin: 'isolate',
    binding: 'REALTIME',
    topic: 'chat',
    timers: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as never),
    },
    logger: () => logger,
  });
  const rooms = new RequestBoundRooms(backplane);
  opened.push(rooms);
  const got: string[] = [];
  const receiver = {
    id: 'receiver',
    isOpen: true,
    send: (data: string) => got.push(data),
  } as unknown as IWebSocketConnection;
  const sender = { id: 'sender', isOpen: true, send: () => {} } as unknown as IWebSocketConnection;
  rooms.open(receiver, () => true);
  await setImmediate();
  // The sender's link starts opening now and is not open until a later tick.
  rooms.open(sender, () => true);
  return { rooms, sender, got, posts: () => posts, logger, namespace: real };
}

/** Every fixture's links, closed after each test so no reopen timer outlives it. */
const opened: RequestBoundRooms[] = [];
afterEach(() => {
  for (const rooms of opened.splice(0)) rooms.closeAll();
});

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await setImmediate();
};

describe('a room broadcast while its link opens, past the link byte budget', () => {
  it('sends a frame larger than the budget through the hub, and it is delivered', async () => {
    const { rooms, sender, got, posts } = await world();
    const big = 'b'.repeat(LINK_QUEUE_BYTE_BUDGET + 1);

    rooms.dispatching(sender, () => rooms.broadcast(new Room('lobby'), big));
    await settle();

    expect(posts()).toBe(1);
    expect(got).toEqual([big]);
  });

  it('overflows a run of small frames to the hub once the budget is used, and every frame arrives', async () => {
    const { rooms, sender, got, posts } = await world();
    const size = 100 * 1024;
    const frames = Array.from({ length: 20 }, (_, i) => `${i}:`.padEnd(size, 's'));

    rooms.dispatching(sender, () => {
      for (const f of frames) rooms.broadcast(new Room('lobby'), f);
    });
    await settle();

    // 10 fit in 1 MiB (10 × 100 KiB); the other 10 went through the hub.
    expect(posts()).toBe(10);
    expect([...got].sort()).toEqual([...frames].sort());
  });

  it('reports a frame above the hub cap as a 413, never dropping it in silence', async () => {
    const { rooms, sender, got, posts, logger } = await world();

    rooms.dispatching(sender, () => rooms.broadcast(new Room('lobby'), 'x'.repeat(33_554_433)));
    await settle();

    expect(posts()).toBe(1);
    expect(got).toEqual([]);
    expect(logger.records.map((r) => [r.message, r.meta])).toEqual([
      ['cloudflare: backplane publish failed', { topic: 'chat', status: 413 }],
    ]);
  });
});

describe('a room broadcast while a link waits to reopen', () => {
  /** Opens `member`'s link, then loses its socket, so the link waits to reopen. */
  async function reopening(
    fixture: Awaited<ReturnType<typeof world>>,
    member: IWebSocketConnection,
  ): Promise<void> {
    const before = fixture.namespace.clients.length;
    fixture.rooms.open(member, () => true);
    await settle();
    // Exactly one new socket, this member's: the test must reach the reopen
    // state rather than a member with no link at all.
    expect(fixture.namespace.clients).toHaveLength(before + 1);
    const socket = fixture.namespace.clients[before];
    socket?.close();
    socket?.fire('close', { data: '' });
  }

  it('sends a route broadcast excluding that member through the hub, so its leaving loses nothing', async () => {
    const fixture = await world();
    await settle(); // the sender's first open completes
    const leaving = {
      id: 'leaving',
      isOpen: true,
      send: () => {},
    } as unknown as IWebSocketConnection;
    await reopening(fixture, leaving);

    // From a route: no connection is dispatching, and `except` names the reopening member.
    fixture.rooms.broadcast(new Room('lobby'), 'for the others', { except: leaving });
    fixture.rooms.close(leaving);
    await settle();

    expect(fixture.posts()).toBe(1);
    expect(fixture.got).toEqual(['for the others']);
  });

  it("sends a handler's broadcast after an await through the hub while its own link reopens", async () => {
    const fixture = await world();
    await settle();
    const member = {
      id: 'member',
      isOpen: true,
      send: () => {},
    } as unknown as IWebSocketConnection;
    await reopening(fixture, member);

    // After an `await` the handler is no longer dispatching; it names itself as `except`.
    fixture.rooms.broadcast(new Room('lobby'), 'after await', { except: member });
    await settle();

    expect(fixture.posts()).toBe(1);
    expect(fixture.got).toEqual(['after await']);
  });

  it("still queues during a link's first open, so an onOpen broadcast goes over the link", async () => {
    const fixture = await world(); // the sender's link is in its first open

    fixture.rooms.dispatching(fixture.sender, () => {
      fixture.rooms.broadcast(new Room('lobby'), 'from onOpen');
    });
    await settle();

    expect(fixture.posts()).toBe(0);
    expect(fixture.got).toEqual(['from onOpen']);
  });
});

describe("a frame queued in a link's first open that then fails", () => {
  /** A member whose first open fails, joined while the hub refuses new sockets. */
  function failingMember(fixture: Awaited<ReturnType<typeof world>>): IWebSocketConnection {
    fixture.namespace.omitSocket = true;
    const member = {
      id: 'failing',
      isOpen: true,
      send: () => {},
    } as unknown as IWebSocketConnection;
    fixture.rooms.open(member, () => true);
    return member;
  }

  it('goes through the hub when that member leaves before its link opens, so others still get it', async () => {
    const fixture = await world();
    await settle(); // the sender's first open completes
    const leaving = failingMember(fixture);

    // From a route, excluding the member whose link is still in its first open.
    fixture.rooms.broadcast(new Room('lobby'), 'for the others', { except: leaving });
    fixture.rooms.close(leaving);
    await settle();

    expect(fixture.posts()).toBe(1);
    expect(fixture.got).toEqual(['for the others']);
  });

  it('goes through the hub as soon as the first open fails, without waiting for a reopen', async () => {
    const fixture = await world();
    await settle();
    const member = failingMember(fixture);

    fixture.rooms.broadcast(new Room('lobby'), 'not held', { except: member });
    await settle();

    expect(fixture.posts()).toBe(1);
    expect(fixture.got).toEqual(['not held']);
  });

  it('logs once when the hub is down too', async () => {
    const fixture = await world({ hubDown: true });
    await settle();
    const member = failingMember(fixture);

    fixture.rooms.broadcast(new Room('lobby'), 'one', { except: member });
    fixture.rooms.broadcast(new Room('lobby'), 'two', { except: member });
    await settle();

    expect(fixture.posts()).toBe(2);
    expect(
      fixture.logger.records.filter((r) => r.message === 'cloudflare: backplane publish failed'),
    ).toHaveLength(1);
  });

  it('still sends onOpen frames over the link, in order, when the first open succeeds', async () => {
    const fixture = await world(); // the sender's link is in its first open

    fixture.rooms.dispatching(fixture.sender, () => {
      fixture.rooms.broadcast(new Room('lobby'), 'first');
      fixture.rooms.broadcast(new Room('lobby'), 'second');
    });
    await settle();

    expect(fixture.posts()).toBe(0);
    expect(fixture.got).toEqual(['first', 'second']);
  });
});

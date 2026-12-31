import { describe, expect, it } from 'vitest';
import { Room, RoomRegistry } from '../../src/rooms/room-registry.ts';
import { WebSocketConnection } from '../../src/connection/websocket-connection.ts';
import { createFakeTransport, type FakeTransport } from '../fixtures/fake-runtime.ts';

function makeConnection(id: string): { conn: WebSocketConnection; transport: FakeTransport } {
  const transport = createFakeTransport();
  return { conn: new WebSocketConnection(id, '/ws', transport, 0), transport };
}

describe('Room', () => {
  it('reports its name and counts only open members', () => {
    const room = new Room('lobby');
    const a = makeConnection('a');
    const b = makeConnection('b');

    room.add(a.conn);
    room.add(b.conn);
    expect(room.name).toBe('lobby');
    expect(room.size).toBe(2);

    const snapshot = room.members();
    b.conn.close();
    expect(snapshot).toEqual([a.conn, b.conn]);
    expect(room.members()).toEqual([a.conn]);
    expect(room.size).toBe(1);
    expect(room.rawSize).toBe(2);
  });

  it('ignores a closed connection on join', () => {
    const room = new Room('lobby');
    const { conn } = makeConnection('closed');
    conn.close();
    expect(() => room.add(conn)).not.toThrow();
    expect(room.has(conn)).toBe(false);
    expect(room.rawSize).toBe(0);
  });

  it('closes the remaining members when one close throws', () => {
    const room = new Room('lobby');
    const bad = makeConnection('bad');
    bad.transport.close = () => {
      throw new Error('close failed');
    };
    const good = makeConnection('good');
    room.add(bad.conn);
    room.add(good.conn);

    room.close();

    expect(good.transport.closes).toEqual([{ code: undefined, reason: undefined }]);
    expect(room.members()).toEqual([bad.conn]);
  });

  it('refuses a JSON broadcast with no text before delivering it', () => {
    const published: unknown[] = [];
    const room = new Room('lobby', undefined, (_room, data) => {
      published.push(data);
    });
    const { conn, transport } = makeConnection('a');
    room.add(conn);

    expect(() => room.broadcastJson(undefined)).toThrow(TypeError);
    expect(transport.sent).toEqual([]);
    expect(published).toEqual([]);
  });

  it('broadcasts to every open member', () => {
    const room = new Room('lobby');
    const a = makeConnection('a');
    const b = makeConnection('b');
    room.add(a.conn);
    room.add(b.conn);

    room.broadcast('hello');

    expect(a.transport.sent).toEqual(['hello']);
    expect(b.transport.sent).toEqual(['hello']);
  });

  it('skips the member named by except', () => {
    const room = new Room('lobby');
    const a = makeConnection('a');
    const b = makeConnection('b');
    room.add(a.conn);
    room.add(b.conn);

    room.broadcast('hello', { except: a.conn });

    expect(a.transport.sent).toEqual([]);
    expect(b.transport.sent).toEqual(['hello']);
  });

  it('drops closed members during broadcast rather than growing without bound', () => {
    const room = new Room('lobby');
    const a = makeConnection('a');
    const b = makeConnection('b');
    room.add(a.conn);
    room.add(b.conn);
    b.conn.close();

    room.broadcast('hello');

    expect(a.transport.sent).toEqual(['hello']);
    expect(room.rawSize).toBe(1);
  });

  it('serializes a JSON broadcast once', () => {
    const room = new Room('lobby');
    const a = makeConnection('a');
    const b = makeConnection('b');
    room.add(a.conn);
    room.add(b.conn);

    room.broadcastJson({ type: 'tick', n: 3 }, { except: b.conn });

    expect(a.transport.sent).toEqual(['{"type":"tick","n":3}']);
    expect(b.transport.sent).toEqual([]);
  });

  it('keeps broadcasting when one peer send throws, and drops that peer', () => {
    const room = new Room('lobby');
    const a = makeConnection('a');
    const bad = makeConnection('bad');
    const c = makeConnection('c');
    // A transport that reports open but fails on write — a peer whose socket
    // died without a close event yet.
    bad.transport.send = () => {
      throw new Error('socket write failed');
    };
    room.add(a.conn);
    room.add(bad.conn);
    room.add(c.conn);

    expect(() => room.broadcast('hello')).not.toThrow();

    // The peer after the failing one still received it.
    expect(a.transport.sent).toEqual(['hello']);
    expect(c.transport.sent).toEqual(['hello']);
    expect(room.rawSize).toBe(2);
  });

  it('removes a member explicitly', () => {
    const room = new Room('lobby');
    const a = makeConnection('a');
    room.add(a.conn);

    room.remove(a.conn);

    expect(room.rawSize).toBe(0);
  });
});

describe('RoomRegistry', () => {
  it('creates a room on first use and returns the same instance afterwards', () => {
    const registry = new RoomRegistry();

    const first = registry.get('lobby');
    const second = registry.get('lobby');

    expect(first).toBe(second);
    expect(registry.size).toBe(1);
  });

  it('evicts a connection from every room and discards rooms left empty', () => {
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    const b = makeConnection('b');
    registry.get('one').add(a.conn);
    registry.get('two').add(a.conn);
    registry.get('two').add(b.conn);
    expect(registry.size).toBe(2);

    registry.evict(a.conn);

    // "one" held only the evicted connection and is gone; "two" still has b.
    expect(registry.size).toBe(1);
    expect(registry.get('two').rawSize).toBe(1);
  });

  it('clears every room', () => {
    const registry = new RoomRegistry();
    registry.get('one');
    registry.get('two');

    registry.clear();

    expect(registry.size).toBe(0);
  });

  it('touches only the rooms the connection actually joined', () => {
    // The regression guard for the O(rooms) scan: eviction must not reach into
    // rooms the peer was never in. Before the reverse index every room on the
    // server was visited on every single disconnect.
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    const b = makeConnection('b');
    registry.get('joined').add(a.conn);

    const untouched = registry.get('untouched');
    untouched.add(b.conn);
    let removeCalls = 0;
    const realRemove = untouched.remove.bind(untouched);
    untouched.remove = (conn) => {
      removeCalls++;
      realRemove(conn);
    };

    registry.evict(a.conn);

    expect(removeCalls).toBe(0);
    expect(registry.get('untouched').rawSize).toBe(1);
  });

  it('evicts a connection that belongs to no room without touching anything', () => {
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    const b = makeConnection('b');
    registry.get('lobby').add(b.conn);

    registry.evict(a.conn);

    expect(registry.size).toBe(1);
    expect(registry.get('lobby').rawSize).toBe(1);
  });

  it('stops tracking a connection once it has left every room', () => {
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    registry.get('one').add(a.conn);
    registry.get('two').add(a.conn);

    registry.get('one').remove(a.conn);
    registry.get('two').remove(a.conn);

    // Both rooms emptied, so both are gone and the reverse index holds nothing.
    expect(registry.size).toBe(0);
    // A second eviction is a no-op rather than a resurrection.
    registry.evict(a.conn);
    expect(registry.size).toBe(0);
  });

  it('discards a room emptied by a mid-broadcast drop', () => {
    // The drop happens inside broadcast, not through evict — the reverse index
    // and the room map both have to notice it.
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    registry.get('lobby').add(a.conn);
    a.conn.close();

    registry.get('lobby').broadcast('hello');

    expect(registry.size).toBe(0);
  });

  it('counts a repeated add once, so one removal really empties the room', () => {
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    registry.get('lobby').add(a.conn);
    registry.get('lobby').add(a.conn);

    expect(registry.get('lobby').rawSize).toBe(1);

    registry.evict(a.conn);

    expect(registry.size).toBe(0);
  });

  it('reclaims rooms that were looked up but never joined', () => {
    // `ws.room(id)` used only to read size or to broadcast to an audience that
    // already left would otherwise accumulate forever over an unbounded key
    // space, because a room nobody joined emits no membership event to hang
    // disposal on.
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    registry.get('lobby').add(a.conn);
    registry.get('ghost-1');
    registry.get('ghost-2');
    expect(registry.size).toBe(3);

    registry.evict(a.conn);

    expect(registry.size).toBe(0);
  });

  it('reclaims never-joined rooms even when the evicted peer was in none', () => {
    const registry = new RoomRegistry();
    const stranger = makeConnection('stranger');
    registry.get('ghost');

    registry.evict(stranger.conn);

    expect(registry.size).toBe(0);
  });

  it('spares a looked-up room that has since been joined', () => {
    // The reclaim must not treat "created empty" as "still empty".
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    const b = makeConnection('b');
    const room = registry.get('lobby');
    room.add(b.conn);
    registry.get('other').add(a.conn);

    registry.evict(a.conn);

    expect(registry.size).toBe(1);
    expect(registry.get('lobby')).toBe(room);
    expect(registry.get('lobby').rawSize).toBe(1);
  });

  it('keeps a rebound room when a stale one empties under the same name', () => {
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    const b = makeConnection('b');
    const stale = registry.get('lobby');
    stale.add(a.conn);

    // clear() unbinds the name while application code still holds `stale`.
    registry.clear();
    const fresh = registry.get('lobby');
    fresh.add(b.conn);
    expect(fresh).not.toBe(stale);

    // The orphan emptying must not delete the live binding under that name.
    stale.remove(a.conn);

    expect(registry.get('lobby')).toBe(fresh);
    expect(registry.get('lobby').rawSize).toBe(1);
  });
});

describe('Room membership listener', () => {
  it('reports joins and leaves exactly once each', () => {
    const events: string[] = [];
    const room = new Room('lobby', {
      onJoin: (conn) => events.push(`join:${conn.id}`),
      onLeave: (conn) => events.push(`leave:${conn.id}`),
    });
    const a = makeConnection('a');

    room.add(a.conn);
    room.add(a.conn); // duplicate — must not re-report
    room.remove(a.conn);
    room.remove(a.conn); // already gone — must not re-report

    expect(events).toEqual(['join:a', 'leave:a']);
  });

  it('reports a leave for a peer dropped mid-broadcast', () => {
    const events: string[] = [];
    const room = new Room('lobby', {
      onJoin: () => {},
      onLeave: (conn) => events.push(`leave:${conn.id}`),
    });
    const open = makeConnection('open');
    const closed = makeConnection('closed');
    const unwritable = makeConnection('unwritable');
    unwritable.transport.send = () => {
      throw new Error('socket write failed');
    };
    room.add(open.conn);
    room.add(closed.conn);
    room.add(unwritable.conn);
    closed.conn.close();

    room.broadcast('hello');

    expect(events).toEqual(['leave:closed', 'leave:unwritable']);
    expect(room.rawSize).toBe(1);
  });
});

describe('Room exclusion across the backplane', () => {
  it('publishes the excluded connection ID alongside the broadcast', () => {
    const published: Array<{ name: string; data: unknown; exceptId?: string }> = [];
    const room = new Room('lobby', undefined, (name, data, exceptId) => {
      published.push(exceptId === undefined ? { name, data } : { name, data, exceptId });
    });
    const a = makeConnection('conn-a');
    const b = makeConnection('conn-b');
    room.add(a.conn);
    room.add(b.conn);

    room.broadcast('hi', { except: a.conn });

    // The ID is what survives the wire; the connection object cannot.
    expect(published).toEqual([{ name: 'lobby', data: 'hi', exceptId: 'conn-a' }]);
  });

  it('omits the exceptId when the broadcast excludes nobody', () => {
    const published: Array<string | undefined> = [];
    const room = new Room('lobby', undefined, (_name, _data, exceptId) => {
      published.push(exceptId);
    });
    room.add(makeConnection('conn-a').conn);

    room.broadcast('hi');

    expect(published).toEqual([undefined]);
  });

  it('broadcastLocal skips the member named by exceptId', () => {
    const room = new Room('lobby');
    const a = makeConnection('conn-a');
    const b = makeConnection('conn-b');
    room.add(a.conn);
    room.add(b.conn);

    room.broadcastLocal('hi', { exceptId: 'conn-a' });

    expect(a.transport.sent).toEqual([]);
    expect(b.transport.sent).toEqual(['hi']);
  });

  it('broadcastLocal delivers to everyone when the exceptId matches no member', () => {
    const room = new Room('lobby');
    const a = makeConnection('conn-a');
    room.add(a.conn);

    // The ordinary remote case: the excluded peer is connected elsewhere.
    room.broadcastLocal('hi', { exceptId: 'conn-on-another-replica' });

    expect(a.transport.sent).toEqual(['hi']);
  });

  it('deliverRemote forwards the exceptId to the room', () => {
    const registry = new RoomRegistry();
    const a = makeConnection('conn-a');
    const b = makeConnection('conn-b');
    registry.get('lobby').add(a.conn);
    registry.get('lobby').add(b.conn);

    registry.deliverRemote('lobby', 'hi', 'conn-a');

    expect(a.transport.sent).toEqual([]);
    expect(b.transport.sent).toEqual(['hi']);
  });

  it('deliverRemote skips the members named in exceptIds as well as exceptId', () => {
    const registry = new RoomRegistry();
    const a = makeConnection('conn-a');
    const b = makeConnection('conn-b');
    const c = makeConnection('conn-c');
    registry.get('lobby').add(a.conn);
    registry.get('lobby').add(b.conn);
    registry.get('lobby').add(c.conn);

    registry.deliverRemote('lobby', 'hi', 'conn-a', ['conn-b']);
    registry.deliverRemote('lobby', 'only', undefined, ['conn-a', 'conn-c']);

    expect(a.transport.sent).toEqual([]);
    expect(b.transport.sent).toEqual(['only']);
    expect(c.transport.sent).toEqual(['hi']);
  });

  it('deliverRemote with no exceptId delivers to every member', () => {
    const registry = new RoomRegistry();
    const a = makeConnection('conn-a');
    registry.get('lobby').add(a.conn);

    registry.deliverRemote('lobby', 'hi');

    expect(a.transport.sent).toEqual(['hi']);
  });
});

describe('RoomRegistry.peek (M74 / X3-8)', () => {
  it('returns undefined for a name no room was ever created for', () => {
    const registry = new RoomRegistry();

    expect(registry.peek('board:acme')).toBeUndefined();
    expect(registry.size).toBe(0);
  });

  it('returns the identical instance a prior get() created', () => {
    const registry = new RoomRegistry();
    const created = registry.get('lobby');

    expect(registry.peek('lobby')).toBe(created);
  });

  it('creates nothing across many lookups of distinct unknown names', () => {
    // The X3-8 exposure, at the registry level: a presence endpoint reading
    // `size` for a caller-supplied name used to allocate one room per distinct
    // name polled. The register measured 3 -> 53 over 50 requests.
    const registry = new RoomRegistry();
    registry.get('lobby').add(makeConnection('member').conn);

    for (let i = 0; i < 50; i++) {
      expect(registry.peek(`board:${i}`)).toBeUndefined();
    }

    expect(registry.size).toBe(1);
  });

  it('does not mark a never-joined room as in use, so eviction still reclaims it', () => {
    // peek must not touch #neverJoined in EITHER direction. Adding to it would
    // mark a live room abandoned; removing from it would make a read dispose
    // rooms. Here: get() creates and abandons 'ghost', peek() observes it, and
    // the next eviction must still reclaim it.
    const registry = new RoomRegistry();
    const joined = makeConnection('joined');
    registry.get('lobby').add(joined.conn);
    registry.get('ghost');

    expect(registry.peek('ghost')).toBeDefined();
    expect(registry.size).toBe(2);

    registry.evict(joined.conn);

    expect(registry.peek('ghost')).toBeUndefined();
    expect(registry.size).toBe(0);
  });

  it('does not resurrect a room that emptying already disposed', () => {
    const registry = new RoomRegistry();
    const member = makeConnection('member');
    registry.get('lobby').add(member.conn);
    registry.get('lobby').remove(member.conn);

    expect(registry.peek('lobby')).toBeUndefined();
    expect(registry.size).toBe(0);
  });
});

describe('a room the application keeps after it empties', () => {
  it('counts its members again, even after a route took its name and an evict ran', () => {
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    const b = makeConnection('b');
    const lobby = registry.get('lobby');
    lobby.add(a.conn);
    lobby.remove(a.conn);

    // A route asks for the name meanwhile, creating a fresh, empty room.
    const fresh = registry.get('lobby');
    expect(fresh).not.toBe(lobby);
    lobby.add(b.conn);
    expect(registry.isMember('lobby', b.conn)).toBe(true);

    // The name holds its one member set through either handle, and an evict
    // reclaims nothing that has members.
    registry.evict(a.conn);
    expect(registry.isMember('lobby', b.conn)).toBe(true);
    expect(registry.peek('lobby')?.has(b.conn)).toBe(true);
    expect(fresh.has(b.conn)).toBe(true);
  });

  it('is put back in the name index when a member joins and the name is free', () => {
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    const chat = registry.get('chat');
    chat.add(a.conn);
    chat.remove(a.conn);
    expect(registry.peek('chat')).toBeUndefined();

    chat.add(a.conn);

    expect(registry.peek('chat')).toBe(chat);
    expect(registry.isMember('chat', a.conn)).toBe(true);
  });

  it('leaves a name held by a room with members to that room', () => {
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    const b = makeConnection('b');
    const kept = registry.get('chat');
    kept.add(a.conn);
    kept.remove(a.conn);
    const live = registry.get('chat');
    live.add(b.conn);

    kept.add(a.conn);

    expect(registry.peek('chat')).toBe(live);
    expect(registry.isMember('chat', a.conn)).toBe(true);
    expect(registry.isMember('chat', b.conn)).toBe(true);
  });

  it('is one member set through a kept handle and ws.room(name), on local and remote delivery', () => {
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    const b = makeConnection('b');
    const c = makeConnection('c');
    const kept = registry.get('chat');
    kept.add(a.conn);
    kept.remove(a.conn);
    const fresh = registry.get('chat');
    fresh.add(b.conn);
    kept.add(c.conn);

    expect(kept.size).toBe(2);
    expect(fresh.size).toBe(2);
    expect(registry.peek('chat')?.size).toBe(2);
    kept.broadcast('x');
    fresh.broadcast('y');
    registry.deliverRemote('chat', 'r');

    for (const member of [b, c]) expect(member.transport.sent).toEqual(['x', 'y', 'r']);
    expect(a.transport.sent).toEqual([]);
    expect(registry.isMember('chat', b.conn)).toBe(true);
    expect(registry.isMember('chat', c.conn)).toBe(true);
  });

  it('makes a connection joined through both handles one member', () => {
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    const b = makeConnection('b');
    const kept = registry.get('chat');
    kept.add(a.conn);
    kept.remove(a.conn);
    const fresh = registry.get('chat');
    fresh.add(b.conn);
    kept.add(b.conn);

    expect(fresh.size).toBe(1);
    kept.broadcast('x');
    registry.deliverRemote('chat', 'r');
    expect(b.transport.sent).toEqual(['x', 'r']);

    // One remove through either handle takes it out for every handle.
    kept.remove(b.conn);
    expect(fresh.has(b.conn)).toBe(false);
    expect(registry.isMember('chat', b.conn)).toBe(false);
  });

  it('releases the name once its last member leaves through any handle, and starts empty', () => {
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    const b = makeConnection('b');
    const kept = registry.get('chat');
    kept.add(a.conn);
    kept.remove(a.conn);
    const fresh = registry.get('chat');
    fresh.add(b.conn);
    kept.add(a.conn);

    fresh.remove(a.conn);
    kept.remove(b.conn);

    expect(registry.peek('chat')).toBeUndefined();
    expect(registry.size).toBe(0);
    expect(registry.get('chat').size).toBe(0);
    expect(kept.size).toBe(0);
  });

  it('keeps a handle left from an earlier use from reclaiming the name taken since', () => {
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    const b = makeConnection('b');
    const first = registry.get('chat'); // never joined
    first.add(a.conn);
    first.remove(a.conn); // name released
    const looked = registry.get('chat'); // never joined, now the handle
    first.add(b.conn); // joins the name's set; `looked` stays its handle

    registry.evict(a.conn); // reclaims never-joined handles

    expect(looked.has(b.conn)).toBe(true);
    expect(registry.peek('chat')).toBe(looked);
    expect(registry.isMember('chat', b.conn)).toBe(true);
  });

  it('drops an evicted connection from the set every handle shares', () => {
    const registry = new RoomRegistry();
    const a = makeConnection('a');
    const b = makeConnection('b');
    const kept = registry.get('chat');
    kept.add(a.conn);
    kept.remove(a.conn);
    const fresh = registry.get('chat');
    fresh.add(b.conn);
    kept.add(a.conn);

    registry.evict(a.conn);

    expect(kept.has(a.conn)).toBe(false);
    expect(fresh.size).toBe(1);
    registry.clear();
    expect(kept.size).toBe(0);
    expect(registry.isMember('chat', b.conn)).toBe(false);
  });
});

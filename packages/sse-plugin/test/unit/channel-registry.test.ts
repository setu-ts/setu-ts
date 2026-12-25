/**
 * Unit tests for ChannelRegistry and SseChannelImpl.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { HandlerResult, ISseConnection, SseMessage } from '@setu-ts/common';
import { ChannelRegistry } from '../../src/channels/channel-registry.ts';
import { SseChannelImpl } from '../../src/channels/channel-registry.ts';

function makeFakeConn(id: string): ISseConnection {
  let open = true;
  return {
    get id() {
      return id;
    },
    get lastEventId() {
      return null;
    },
    get isOpen() {
      return open;
    },
    get result(): HandlerResult {
      return undefined as unknown as HandlerResult;
    },
    send(_msg: SseMessage) {},
    comment(_text: string) {},
    close() {
      open = false;
    },
  };
}

describe('a closed connection', () => {
  it('is never added, since its close has already run', () => {
    const registry = new ChannelRegistry();
    const conn = makeFakeConn('1');
    conn.close();
    registry.get('news').add(conn);
    expect(registry.peek('news')?.size ?? 0).toBe(0);
  });
});

describe('SseChannelImpl', () => {
  it('should have size 0 initially', () => {
    const channel = new SseChannelImpl();
    expect(channel.size).toBe(0);
  });

  it('should increase size on add', () => {
    const channel = new SseChannelImpl();
    const conn = makeFakeConn('1');
    channel.add(conn);
    expect(channel.size).toBe(1);
  });

  it('should decrease size on remove', () => {
    const channel = new SseChannelImpl();
    const conn = makeFakeConn('1');
    channel.add(conn);
    channel.remove(conn);
    expect(channel.size).toBe(0);
  });

  it('should publish to open members', () => {
    const channel = new SseChannelImpl();
    const conn1 = makeFakeConn('1');
    const conn2 = makeFakeConn('2');
    let sent1 = false;
    let sent2 = false;
    conn1.send = () => {
      sent1 = true;
    };
    conn2.send = () => {
      sent2 = true;
    };
    channel.add(conn1);
    channel.add(conn2);
    channel.publish({ data: 'hello' });
    expect(sent1).toBe(true);
    expect(sent2).toBe(true);
  });

  it('should skip closed members during publish', () => {
    const channel = new SseChannelImpl();
    const conn = makeFakeConn('1');
    let sent = false;
    conn.send = () => {
      sent = true;
    };
    channel.add(conn);
    // Close the connection using its own close() method.
    conn.close();
    // Now publish — closed member should be skipped.
    channel.publish({ data: 'hello' });
    expect(sent).toBe(false);
  });

  it('should not throw if a send method throws', () => {
    const channel = new SseChannelImpl();
    const conn = makeFakeConn('1');
    conn.send = () => {
      throw new Error('boom');
    };
    channel.add(conn);
    // Should not throw.
    expect(() => channel.publish({ data: 'hello' })).not.toThrow();
  });
});

describe('ChannelRegistry', () => {
  it('should have 0 channels initially', () => {
    const registry = new ChannelRegistry();
    expect(registry.size).toBe(0);
  });

  it('should allocate membership on add', () => {
    const registry = new ChannelRegistry();
    registry.get('room').add(makeFakeConn('member'));
    expect(registry.size).toBe(1);
  });

  it('should return the same channel on repeated get', () => {
    const registry = new ChannelRegistry();
    const ch1 = registry.get('room');
    ch1.add(makeFakeConn('member'));
    const ch2 = registry.get('room');
    expect(ch1).toBe(ch2);
  });

  it('should create separate channels for different names', () => {
    const registry = new ChannelRegistry();
    const ch1 = registry.get('room1');
    const ch2 = registry.get('room2');
    ch1.add(makeFakeConn('one'));
    ch2.add(makeFakeConn('two'));
    expect(ch1).not.toBe(ch2);
    expect(registry.size).toBe(2);
  });

  it('should removeFromAll prune a connection from every channel', () => {
    const registry = new ChannelRegistry();
    const ch1 = registry.get('room1');
    const ch2 = registry.get('room2');
    const conn = makeFakeConn('1');
    ch1.add(conn);
    ch2.add(conn);
    expect(ch1.size).toBe(1);
    expect(ch2.size).toBe(1);
    registry.removeFromAll(conn);
    expect(ch1.size).toBe(0);
    expect(ch2.size).toBe(0);
  });

  it('should clear all channels', () => {
    const registry = new ChannelRegistry();
    registry.get('room1').add(makeFakeConn('one'));
    registry.get('room2').add(makeFakeConn('two'));
    expect(registry.size).toBe(2);
    registry.clear();
    expect(registry.size).toBe(0);
  });
});

describe('ChannelRegistry.peek (M74 / X3-8)', () => {
  it('returns undefined for a name no channel was ever created for', () => {
    const registry = new ChannelRegistry();

    expect(registry.peek('deploys')).toBeUndefined();
    expect(registry.size).toBe(0);
  });

  it('returns the identical instance a prior get() created', () => {
    const registry = new ChannelRegistry();
    const created = registry.get('deploys');
    created.add(makeFakeConn('member'));

    expect(registry.peek('deploys')).toBe(created);
  });

  it('creates nothing across many lookups of distinct unknown names', () => {
    const registry = new ChannelRegistry();
    registry.get('deploys').add(makeFakeConn('member'));

    for (let i = 0; i < 50; i++) {
      expect(registry.peek(`build:${i}`)).toBeUndefined();
    }

    expect(registry.size).toBe(1);
  });

  it('reclaims a channel whose members have all left', () => {
    const registry = new ChannelRegistry();
    const conn = makeFakeConn('c1');
    const channel = registry.get('deploys');
    channel.add(conn);
    registry.removeFromAll(conn);

    expect(channel.size).toBe(0);
    expect(registry.peek('deploys')).toBeUndefined();
    expect(registry.size).toBe(0);
  });
});

describe('SseChannelImpl.publish refusal', () => {
  it('refuses a message whose event carries a line break', () => {
    let sent = false;
    let forwarded = false;
    const channel = new SseChannelImpl('news', () => {
      forwarded = true;
    });
    const conn = makeFakeConn('member');
    conn.send = () => {
      sent = true;
    };
    channel.add(conn);

    expect(() => channel.publish({ event: 'x\ny', data: 'hello' })).toThrow(TypeError);
    expect(sent).toBe(false);
    expect(forwarded).toBe(false);
  });

  it('refuses a message with undefined data', () => {
    let sent = false;
    let forwarded = false;
    const channel = new SseChannelImpl('news', () => {
      forwarded = true;
    });
    const conn = makeFakeConn('member');
    conn.send = () => {
      sent = true;
    };
    channel.add(conn);

    const msg = { data: undefined } as unknown as SseMessage;
    expect(() => channel.publish(msg)).toThrow(TypeError);
    expect(sent).toBe(false);
    expect(forwarded).toBe(false);
  });

  it('delivers a valid message to members and the publisher (control)', () => {
    const forwarded: Array<[string, SseMessage]> = [];
    let sent = false;
    const channel = new SseChannelImpl('news', (name, msg) => {
      forwarded.push([name, msg]);
    });
    const conn = makeFakeConn('member');
    conn.send = () => {
      sent = true;
    };
    channel.add(conn);

    channel.publish({ id: '7', event: 'chat', data: 'hello' });

    expect(sent).toBe(true);
    expect(forwarded).toEqual([['news', { id: '7', event: 'chat', data: 'hello' }]]);
  });
});

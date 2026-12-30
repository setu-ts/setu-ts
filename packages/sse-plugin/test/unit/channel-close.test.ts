/**
 * Closing a channel on every server: `close()` closes the members of this
 * server and publishes a close frame, an arriving close frame closes this
 * server's members without echoing, a member whose close throws does not keep
 * the others open, and `members()` lists the open members of this server as a
 * copy.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { IRealtimeBackplane, IRealtimeLinkBackplane, RealtimeFrame } from '@setu-ts/common';
import { SseService } from '../../src/services/sse-service.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/** A backplane recording what was published through it. */
interface FakePlane extends IRealtimeBackplane {
  readonly published: RealtimeFrame[];
}

/** A backplane pair standing in for two replicas: deliver to peers, never self. */
function createBackplanePair(): readonly [FakePlane, FakePlane] {
  const handlers = new Map<string, Set<(frame: RealtimeFrame) => void>>();
  const make = (origin: string): FakePlane => {
    const set = new Set<(frame: RealtimeFrame) => void>();
    handlers.set(origin, set);
    const published: RealtimeFrame[] = [];
    return {
      origin,
      published,
      connect: () => Promise.resolve(),
      publish: (frame: RealtimeFrame) => {
        published.push(frame);
        for (const [key, subscribers] of handlers) {
          if (key === origin) continue;
          for (const handler of subscribers) handler(frame);
        }
        return Promise.resolve();
      },
      subscribe: (handler: (frame: RealtimeFrame) => void) => {
        set.add(handler);
        return Promise.resolve(() => {
          set.delete(handler);
        });
      },
      close: () => {
        set.clear();
        return Promise.resolve();
      },
    };
  };
  return [make('node-a'), make('node-b')] as const;
}

describe('SseChannel close and members', () => {
  it('closes the members of this server and publishes one close frame', () => {
    const [plane] = createBackplanePair();
    const service = new SseService(undefined, createFakeRuntime({ uuidPrefix: 'a' }), plane);
    const first = service.open(createFakeContext());
    const second = service.open(createFakeContext());
    service.channel('news').add(first);
    service.channel('news').add(second);

    service.channel('news').close();

    expect(first.isOpen).toBe(false);
    expect(second.isOpen).toBe(false);
    expect(plane.published).toEqual([
      { kind: 'sse-channel-close', origin: plane.origin, name: 'news', data: '' },
    ]);
  });

  it('closes members on a server without a backplane, with nothing to publish', () => {
    const service = new SseService(undefined, createFakeRuntime({ uuidPrefix: 'a' }));
    const conn = service.open(createFakeContext());
    service.channel('news').add(conn);

    expect(() => service.channel('news').close()).not.toThrow();
    expect(conn.isOpen).toBe(false);
  });

  it('keeps closing the other members when one member refuses to close', () => {
    const service = new SseService(undefined, createFakeRuntime({ uuidPrefix: 'a' }));
    const stubborn = service.open(createFakeContext());
    const other = service.open(createFakeContext());
    service.channel('news').add(stubborn);
    service.channel('news').add(other);

    let closes = 0;
    stubborn.close = (): void => {
      closes++;
      throw new Error('this stream refuses');
    };

    expect(() => service.channel('news').close()).not.toThrow();
    expect(closes).toBe(1);
    expect(other.isOpen).toBe(false);
  });

  it('lists the open members of this server as a copy', () => {
    const service = new SseService(undefined, createFakeRuntime({ uuidPrefix: 'a' }));
    const first = service.open(createFakeContext());
    const second = service.open(createFakeContext());
    const channel = service.channel('news');
    channel.add(first);
    channel.add(second);

    const snapshot = channel.members();
    expect(snapshot.map((conn) => conn.id)).toEqual([first.id, second.id]);

    // A copy: membership changes after it was taken do not reach it.
    const third = service.open(createFakeContext());
    channel.add(third);
    expect(snapshot.map((conn) => conn.id)).toEqual([first.id, second.id]);
    expect(channel.members().map((conn) => conn.id)).toEqual([first.id, second.id, third.id]);

    // Only open members are listed.
    second.close();
    expect(channel.members().map((conn) => conn.id)).toEqual([first.id, third.id]);
  });
});

describe('SseService close-frame delivery', () => {
  it("closes this server's members of the channel and echoes nothing", () => {
    // This replica's transport has origin 'node-b'; the close frame arrives
    // from 'node-a'.
    const [, plane] = createBackplanePair();
    const service = new SseService(undefined, createFakeRuntime({ uuidPrefix: 'b' }), plane);
    const conn = service.open(createFakeContext());
    service.channel('news').add(conn);

    service.deliverRemoteFrame({
      kind: 'sse-channel-close',
      origin: 'node-a',
      name: 'news',
      data: '',
    });

    expect(conn.isOpen).toBe(false);
    // An arriving close frame is delivered locally only; publishing one back
    // would echo it around the cluster.
    expect(plane.published).toEqual([]);
  });

  it('ignores its own close frame and frames of the room kinds', () => {
    const [plane] = createBackplanePair();
    const service = new SseService(undefined, createFakeRuntime({ uuidPrefix: 'b' }), plane);
    const conn = service.open(createFakeContext());
    service.channel('news').add(conn);

    service.deliverRemoteFrame({
      kind: 'sse-channel-close',
      origin: plane.origin,
      name: 'news',
      data: '',
    });
    service.deliverRemoteFrame({ kind: 'ws-room-close', origin: 'node-a', name: 'news', data: '' });
    service.deliverRemoteFrame({ kind: 'ws-room', origin: 'node-a', name: 'news', data: '{}' });

    expect(conn.isOpen).toBe(true);
    expect(plane.published).toEqual([]);
  });

  it('drops a close frame for a channel with no local members', () => {
    const service = new SseService(undefined, createFakeRuntime({ uuidPrefix: 'b' }));
    expect(() =>
      service.deliverRemoteFrame({
        kind: 'sse-channel-close',
        origin: 'node-a',
        name: 'nobody-here',
        data: '',
      }),
    ).not.toThrow();
    expect(service.channel('nobody-here').size).toBe(0);
  });
});

describe('SseService close frames on per-stream links', () => {
  /** A hub that sends every frame to every link, the publisher's own included. */
  class Hub {
    readonly links = new Map<string, (frame: RealtimeFrame) => void>();
    failOpen = false;

    replica(origin: string): IRealtimeLinkBackplane {
      return {
        origin,
        connect: () => Promise.resolve(),
        publish: () => Promise.resolve(),
        subscribe: () => Promise.resolve(() => {}),
        close: () => Promise.resolve(),
        openConnectionLink: (id, deliver) => {
          if (this.failOpen) throw new Error('no timers');
          this.links.set(id, deliver);
          return {
            publish: () => false,
            close: () => {
              this.links.delete(id);
            },
          };
        },
        publishViaHub: (frame) => {
          for (const deliver of [...this.links.values()]) deliver(frame);
          return Promise.resolve();
        },
      };
    }

    send(frame: RealtimeFrame): void {
      for (const deliver of [...this.links.values()]) deliver(frame);
    }
  }

  it('closes a member stream of the channel, and only that stream', () => {
    const hub = new Hub();
    const service = new SseService(
      { heartbeatMs: 0 },
      createFakeRuntime({ uuidPrefix: 'a' }),
      hub.replica('a'),
    );
    const joined = service.open(createFakeContext());
    const bystander = service.open(createFakeContext());
    service.channel('news').add(joined);

    hub.send({ kind: 'sse-channel-close', origin: 'node-b', name: 'news', data: '' });

    expect(joined.isOpen).toBe(false);
    expect(bystander.isOpen).toBe(true);
  });

  it('ignores its own close frame, which reached its members directly', () => {
    const hub = new Hub();
    const service = new SseService(
      { heartbeatMs: 0 },
      createFakeRuntime({ uuidPrefix: 'a' }),
      hub.replica('a'),
    );
    const joined = service.open(createFakeContext());
    service.channel('news').add(joined);

    hub.send({ kind: 'sse-channel-close', origin: 'a', name: 'news', data: '' });

    expect(joined.isOpen).toBe(true);
  });
});

describe('a channel close across two replicas', () => {
  it('closes the members on the other server and stays silent about its own', async () => {
    const [planeA, planeB] = createBackplanePair();
    const a = new SseService(undefined, createFakeRuntime({ uuidPrefix: 'a' }), planeA);
    const b = new SseService(undefined, createFakeRuntime({ uuidPrefix: 'b' }), planeB);
    const memberOnA = a.open(createFakeContext());
    const memberOnB = b.open(createFakeContext());
    a.channel('news').add(memberOnA);
    b.channel('news').add(memberOnB);
    // Each replica hears the frames published by the other one.
    await planeB.subscribe((frame) => b.deliverRemoteFrame(frame));
    await planeA.subscribe((frame) => a.deliverRemoteFrame(frame));

    a.channel('news').close();

    expect(memberOnA.isOpen).toBe(false);
    expect(memberOnB.isOpen).toBe(false);
  });
});

/**
 * Integration test: cross-replica room fan-out.
 *
 * Two independent `WebSocketService` instances share one backplane, standing in
 * for two application replicas. These are the tests that fail without the
 * backplane wiring: before it, a broadcast on one replica reached nobody on the
 * other.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest';
import type { IRealtimeBackplane, IWebSocketConnection, RealtimeFrame } from '@setu-ts/common';
import { resolveOptions, WebSocketService } from '../../src/services/websocket-service.ts';
import {
  createFakeLogger,
  createFakeRuntime,
  createFakeTransport,
  upgradeRequest,
} from '../fixtures/fake-runtime.ts';

/**
 * A minimal in-process backplane pair.
 *
 * Written here rather than imported from the backplane plugin, because no
 * plugin may depend on another; it reproduces the two behaviors the wiring
 * relies on — deliver to peers, never to self.
 */
function createBackplanePair(): readonly [IRealtimeBackplane, IRealtimeBackplane] {
  const handlers = new Map<string, Set<(frame: RealtimeFrame) => void>>();

  const make = (origin: string): IRealtimeBackplane => {
    handlers.set(origin, new Set());
    return {
      origin,
      connect: () => Promise.resolve(),
      publish: (frame: RealtimeFrame) => {
        for (const [key, set] of handlers) {
          if (key === origin) {
            continue;
          }
          for (const handler of set) {
            handler(frame);
          }
        }
        return Promise.resolve();
      },
      subscribe: (handler) => {
        handlers.get(origin)?.add(handler);
        return Promise.resolve(() => {
          handlers.get(origin)?.delete(handler);
        });
      },
      close: () => {
        handlers.get(origin)?.clear();
        return Promise.resolve();
      },
    };
  };

  return [make('node-a'), make('node-b')] as const;
}

/** A connection double recording everything sent to it. */
function fakeConnection(id: string): IWebSocketConnection & { readonly sent: unknown[] } {
  const sent: unknown[] = [];
  return {
    id,
    sent,
    isOpen: true,
    readyState: 'open',
    data: new Map<string, unknown>(),
    send: (payload: string | Uint8Array): void => {
      sent.push(payload);
    },
    sendJson: (payload: unknown): void => {
      sent.push(JSON.stringify(payload));
    },
    close: (): void => {},
  } as unknown as IWebSocketConnection & { readonly sent: unknown[] };
}

/** Builds a service wired to a backplane, with its subscription live. */
async function serviceOn(backplane: IRealtimeBackplane): Promise<WebSocketService> {
  const service = new WebSocketService(
    createFakeRuntime(),
    resolveOptions(undefined),
    true,
    undefined,
    backplane,
  );
  await backplane.subscribe((frame) => service.deliverRemoteFrame(frame));
  return service;
}

describe('WebSocket rooms across replicas', () => {
  it('closes local members before publishing one close for the other replicas', async () => {
    const [aPlane, bPlane] = createBackplanePair();
    const a = await serviceOn(aPlane);
    const b = await serviceOn(bPlane);
    const localRoom = a.room('lobby');
    const remoteRoom = b.room('lobby');
    for (const [service, room] of [
      [a, localRoom],
      [b, remoteRoom],
    ] as const) {
      service.route('/ws', { onOpen: (conn) => room.add(conn) });
    }
    const local = await a.createUpgradeRouter()(upgradeRequest('http://a/ws'));
    const remote = await b.createUpgradeRouter()(upgradeRequest('http://b/ws'));
    if (!local?.accept || !remote?.accept) throw new Error('upgrade refused');
    const localTransport = createFakeTransport();
    const remoteTransport = createFakeTransport();
    local.sink.onOpen(localTransport);
    remote.sink.onOpen(remoteTransport);
    expect(localRoom.members()).toHaveLength(1);
    expect(remoteRoom.members()).toHaveLength(1);
    expect(localRoom.members()[0]).not.toBe(remoteRoom.members()[0]);
    const close = { code: 4000, reason: 'room closed' };
    const deliver = aPlane.publish.bind(aPlane);
    const remotePublish = vi.spyOn(bPlane, 'publish');
    const localClosesAtPublish: unknown[] = [];
    const orderedPublish = vi.spyOn(aPlane, 'publish').mockImplementation((frame) => {
      localClosesAtPublish.push([...localTransport.closes]);
      return deliver(frame);
    });

    localRoom.close(close.code, close.reason);

    expect(orderedPublish.mock.calls).toEqual([
      [
        {
          kind: 'ws-room-close',
          origin: 'node-a',
          name: 'lobby',
          data: JSON.stringify(close),
        },
      ],
    ]);
    expect(localClosesAtPublish).toEqual([[close]]);
    expect(remoteTransport.closes).toEqual([close]);
    expect(remotePublish).not.toHaveBeenCalled();
    expect(a.peek('lobby')).toBe(localRoom);
    expect(b.peek('lobby')).toBe(remoteRoom);
    local.sink.onClose(close);
    remote.sink.onClose(close);
    expect(a.peek('lobby')).toBeUndefined();
    expect(b.peek('lobby')).toBeUndefined();

    const replacement = await b.createUpgradeRouter()(upgradeRequest('http://b/ws'));
    if (!replacement?.accept) throw new Error('upgrade refused');
    const replacementTransport = createFakeTransport();
    replacement.sink.onOpen(replacementTransport);
    expect(b.peek('lobby')).toBe(remoteRoom);
    localRoom.close(undefined, 'finished');
    expect(replacementTransport.closes).toEqual([{ code: undefined, reason: 'finished' }]);
    replacement.sink.onClose({ code: 1000, reason: 'finished' });
  });

  it.each([1.5, NaN, Infinity])(
    'closes members of the other servers with 1000 for the code %s',
    async (code) => {
      const [aPlane, bPlane] = createBackplanePair();
      const a = await serviceOn(aPlane);
      const b = await serviceOn(bPlane);
      const member = fakeConnection('member');
      const close = vi.spyOn(member, 'close');
      a.room('lobby').add(fakeConnection('local'));
      b.room('lobby').add(member);

      a.room('lobby').close(code, 'finished');

      expect(close.mock.calls).toEqual([[1000, 'finished']]);
    },
  );

  it('ignores malformed close payloads and a close from its own origin', async () => {
    const [aPlane] = createBackplanePair();
    const service = await serviceOn(aPlane);
    const member = fakeConnection('member');
    const close = vi.spyOn(member, 'close');
    service.room('lobby').add(member);
    const frame: RealtimeFrame = {
      kind: 'ws-room-close',
      origin: 'node-b',
      name: 'lobby',
      data: '{}',
    };
    for (const data of [
      '{',
      'null',
      '[]',
      '3',
      '{"code":"1000"}',
      '{"code":1.5}',
      '{"reason":7}',
    ]) {
      service.deliverRemoteFrame({ ...frame, data });
    }
    service.deliverRemoteFrame({ ...frame, binary: true });
    service.deliverRemoteFrame({ ...frame, origin: aPlane.origin });
    service.deliverRemoteFrame({ ...frame, name: '' });
    expect(close).not.toHaveBeenCalled();
    service.deliverRemoteFrame(frame);
    expect(close).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
  });

  it('warns once per publish outage and reports the lost message count on recovery', async () => {
    const [backplane] = createBackplanePair();
    const publish = vi
      .spyOn(backplane, 'publish')
      .mockImplementationOnce(() => {
        throw new Error('link down');
      })
      .mockRejectedValueOnce(new Error('still down'))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('down again'));
    const logger = createFakeLogger();
    const service = new WebSocketService(
      createFakeRuntime(),
      resolveOptions(undefined),
      true,
      logger,
      backplane,
    );
    const member = fakeConnection('local');
    const room = service.room('updates');
    room.add(member);
    for (const text of ['one', 'two', 'three', 'four']) {
      room.broadcast(text);
      await Promise.resolve();
    }
    expect(publish).toHaveBeenCalledTimes(4);
    expect(member.sent).toEqual(['one', 'two', 'three', 'four']);
    expect(logger.entries).toEqual([
      {
        level: 'warn',
        message: 'websocket: backplane publish failed',
        metadata: { room: 'updates', error: 'Error: link down' },
      },
      {
        level: 'info',
        message: 'websocket: backplane publish recovered',
        metadata: { failures: 2 },
      },
      {
        level: 'warn',
        message: 'websocket: backplane publish failed',
        metadata: { room: 'updates', error: 'Error: down again' },
      },
    ]);
  });

  it('ends the outage when the recovery log throws', async () => {
    const [backplane] = createBackplanePair();
    vi.spyOn(backplane, 'publish').mockRejectedValueOnce('link down').mockResolvedValue(undefined);
    const logger = createFakeLogger();
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {
      throw new Error('log failed');
    });
    const service = new WebSocketService(
      createFakeRuntime(),
      resolveOptions(undefined),
      true,
      logger,
      backplane,
    );
    const room = service.room('updates');
    for (const text of ['one', 'two', 'three']) {
      room.broadcast(text);
      await Promise.resolve();
    }
    expect(info).toHaveBeenCalledExactlyOnceWith('websocket: backplane publish recovered', {
      failures: 1,
    });
    expect(logger.entries).toEqual([
      {
        level: 'warn',
        message: 'websocket: backplane publish failed',
        metadata: { room: 'updates', error: 'Error: link down' },
      },
    ]);
  });

  it('delivers a broadcast on one replica to members on the other', async () => {
    const [aPlane, bPlane] = createBackplanePair();
    const a = await serviceOn(aPlane);
    const b = await serviceOn(bPlane);

    const localMember = fakeConnection('local');
    const remoteMember = fakeConnection('remote');
    a.room('lobby').add(localMember);
    b.room('lobby').add(remoteMember);

    a.room('lobby').broadcast('hello');

    expect(localMember.sent).toEqual(['hello']);
    // The behavior the whole milestone item exists for.
    expect(remoteMember.sent).toEqual(['hello']);
  });

  it('delivers exactly once and never re-publishes an arriving frame', async () => {
    const [aPlane, bPlane] = createBackplanePair();
    const a = await serviceOn(aPlane);
    const b = await serviceOn(bPlane);

    const localMember = fakeConnection('local');
    const remoteMember = fakeConnection('remote');
    a.room('lobby').add(localMember);
    b.room('lobby').add(remoteMember);

    a.room('lobby').broadcast('once');

    // Re-publishing an arriving frame would echo it around the cluster forever;
    // exactly-once on both sides is the proof it does not.
    expect(localMember.sent.length).toBe(1);
    expect(remoteMember.sent.length).toBe(1);
  });

  it('carries binary frames across the wire intact', async () => {
    const [aPlane, bPlane] = createBackplanePair();
    const a = await serviceOn(aPlane);
    const b = await serviceOn(bPlane);

    const remoteMember = fakeConnection('remote');
    b.room('bin').add(remoteMember);

    const payload = new Uint8Array([0, 1, 250, 255]);
    a.room('bin').broadcast(payload);

    // Base64 round-trip, asserted on the value that actually reached the peer.
    expect(remoteMember.sent).toEqual([payload]);
  });

  it('carries broadcastJson across replicas', async () => {
    const [aPlane, bPlane] = createBackplanePair();
    const a = await serviceOn(aPlane);
    const b = await serviceOn(bPlane);

    const remoteMember = fakeConnection('remote');
    b.room('json').add(remoteMember);

    a.room('json').broadcastJson({ type: 'ping', n: 1 });

    expect(remoteMember.sent).toEqual([JSON.stringify({ type: 'ping', n: 1 })]);
  });

  it('honors `except` on the originating replica and on every other one', async () => {
    const [aPlane, bPlane] = createBackplanePair();
    const a = await serviceOn(aPlane);
    const b = await serviceOn(bPlane);

    const sender = fakeConnection('sender');
    const otherLocal = fakeConnection('other-local');
    const remoteMember = fakeConnection('remote');
    a.room('lobby').add(sender);
    a.room('lobby').add(otherLocal);
    b.room('lobby').add(remoteMember);

    a.room('lobby').broadcast('hi', { except: sender });

    expect(sender.sent).toEqual([]);
    expect(otherLocal.sent).toEqual(['hi']);
    // Everyone else still receives it, wherever they are connected.
    expect(remoteMember.sent).toEqual(['hi']);
  });

  it('excludes the sender even when it is connected to another replica', async () => {
    const [aPlane, bPlane] = createBackplanePair();
    const a = await serviceOn(aPlane);
    const b = await serviceOn(bPlane);

    // The excluded connection lives on B while the broadcast is issued on A —
    // the case a connection-object comparison cannot express, and the reason
    // the frame carries the globally-unique connection ID instead.
    const sender = fakeConnection('shared-id');
    const remoteSameId = fakeConnection('shared-id');
    const otherRemote = fakeConnection('other-remote');
    a.room('lobby').add(sender);
    b.room('lobby').add(remoteSameId);
    b.room('lobby').add(otherRemote);

    a.room('lobby').broadcast('hi', { except: sender });

    expect(sender.sent).toEqual([]);
    expect(remoteSameId.sent).toEqual([]);
    expect(otherRemote.sent).toEqual(['hi']);
  });

  it('skips every member an arriving frame excludes, by exceptId and exceptIds', async () => {
    const [aPlane, bPlane] = createBackplanePair();
    const b = await serviceOn(bPlane);

    const first = fakeConnection('first');
    const second = fakeConnection('second');
    const third = fakeConnection('third');
    b.room('lobby').add(first);
    b.room('lobby').add(second);
    b.room('lobby').add(third);

    await aPlane.publish({
      kind: 'ws-room',
      origin: 'node-a',
      name: 'lobby',
      data: 'hi',
      exceptId: 'first',
      exceptIds: ['second'],
    });

    expect(first.sent).toEqual([]);
    expect(second.sent).toEqual([]);
    expect(third.sent).toEqual(['hi']);
  });

  it('carries no exceptId when the broadcast excludes nobody', async () => {
    const [aPlane, bPlane] = createBackplanePair();
    const a = await serviceOn(aPlane);
    const b = await serviceOn(bPlane);

    const remoteMember = fakeConnection('remote');
    b.room('lobby').add(remoteMember);

    a.room('lobby').broadcast('hi');
    expect(remoteMember.sent).toEqual(['hi']);
  });

  it('ignores a frame addressed to an SSE channel of the same name', async () => {
    const [, bPlane] = createBackplanePair();
    const b = await serviceOn(bPlane);

    const remoteMember = fakeConnection('remote');
    b.room('shared-name').add(remoteMember);

    b.deliverRemoteFrame({
      kind: 'sse-channel',
      origin: 'node-a',
      name: 'shared-name',
      data: 'not for rooms',
    });

    // One topic carries both kinds; a room and a channel may share a name.
    expect(remoteMember.sent).toEqual([]);
  });

  it('ignores a frame it published itself', async () => {
    const [, bPlane] = createBackplanePair();
    const b = await serviceOn(bPlane);

    const member = fakeConnection('member');
    b.room('lobby').add(member);

    b.deliverRemoteFrame({
      kind: 'ws-room',
      origin: bPlane.origin,
      name: 'lobby',
      data: 'echo',
    });

    expect(member.sent).toEqual([]);
  });

  it('drops a frame for a room with no local members without creating one', async () => {
    const [, bPlane] = createBackplanePair();
    const b = await serviceOn(bPlane);

    b.deliverRemoteFrame({
      kind: 'ws-room',
      origin: 'node-a',
      name: 'nobody-here',
      data: 'hi',
    });

    // Creating a room per arriving name would let a cluster-wide namespace
    // grow this replica's room map without bound.
    expect(b.roomCount).toBe(0);
  });

  it('leaves rooms purely in-process when no backplane is registered', async () => {
    const service = new WebSocketService(createFakeRuntime(), resolveOptions(undefined), true);
    const member = fakeConnection('member');
    service.room('lobby').add(member);
    service.room('lobby').broadcast('local only');

    expect(member.sent).toEqual(['local only']);
    await Promise.resolve();
  });
});

describe('WebSocket backplane frame robustness', () => {
  it('drops an undecodable binary frame instead of throwing', async () => {
    const [, bPlane] = createBackplanePair();
    const b = await serviceOn(bPlane);

    const member = fakeConnection('member');
    b.room('lobby').add(member);

    // Well-SHAPED (so the transport guard admits it) but not valid base64.
    // atob throws on this; letting it escape would abort the transport's
    // fan-out and starve the SSE consumer subscribed alongside.
    expect(() =>
      b.deliverRemoteFrame({
        kind: 'ws-room',
        origin: 'node-a',
        name: 'lobby',
        data: '!!!not base64!!!',
        binary: true,
      }),
    ).not.toThrow();

    expect(member.sent).toEqual([]);
  });

  it('still delivers a well-formed frame after an undecodable one', async () => {
    const [, bPlane] = createBackplanePair();
    const b = await serviceOn(bPlane);

    const member = fakeConnection('member');
    b.room('lobby').add(member);

    b.deliverRemoteFrame({
      kind: 'ws-room',
      origin: 'node-a',
      name: 'lobby',
      data: '@@@',
      binary: true,
    });
    b.deliverRemoteFrame({ kind: 'ws-room', origin: 'node-a', name: 'lobby', data: 'good' });

    expect(member.sent).toEqual(['good']);
  });
});

describe('opening the backplane transport on first local member', () => {
  /** A backplane recording connects, optionally failing the first attempt. */
  function recordingBackplane(failFirst = false): IRealtimeBackplane & {
    readonly connects: number[];
  } {
    const connects: number[] = [];
    let attempts = 0;
    return {
      connects,
      origin: 'node-a',
      connect: (): Promise<void> => {
        attempts++;
        connects.push(attempts);
        return failFirst && attempts === 1
          ? Promise.reject(new Error('transport unreachable'))
          : Promise.resolve();
      },
      publish: (): Promise<void> => Promise.resolve(),
      subscribe: (): Promise<() => void> => Promise.resolve(() => {}),
      close: (): Promise<void> => Promise.resolve(),
    } as unknown as IRealtimeBackplane & { readonly connects: number[] };
  }

  function serviceWith(backplane: IRealtimeBackplane, logger?: unknown): WebSocketService {
    return new WebSocketService(
      createFakeRuntime(),
      resolveOptions(undefined),
      true,
      logger as undefined,
      backplane,
    );
  }

  it('opens the transport when the first member joins a room', () => {
    // Without this a listen-only replica never opens a socket and receives
    // nothing: `subscribe()` registers a handler, it does not open a transport.
    const backplane = recordingBackplane();
    const service = serviceWith(backplane);

    service.room('lobby').add(fakeConnection('a'));

    expect(backplane.connects).toEqual([1]);
  });

  it('does not open the transport merely because a room was named', () => {
    const backplane = recordingBackplane();
    const service = serviceWith(backplane);

    service.room('lobby');

    expect(backplane.connects).toEqual([]);
  });

  it('opens once across many joins', () => {
    const backplane = recordingBackplane();
    const service = serviceWith(backplane);

    service.room('lobby').add(fakeConnection('a'));
    service.room('lobby').add(fakeConnection('b'));
    service.room('other').add(fakeConnection('c'));

    expect(backplane.connects).toEqual([1]);
  });

  it('retries on a later join after a failed open, and reports it', async () => {
    const warnings: string[] = [];
    const logger = { warn: (message: string): void => void warnings.push(message) };
    const backplane = recordingBackplane(true);
    const service = serviceWith(backplane, logger);

    service.room('lobby').add(fakeConnection('a'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(warnings[0]).toContain('backplane connect failed');
    // The flag was cleared, so the replica is not permanently deaf.
    service.room('lobby').add(fakeConnection('b'));
    expect(backplane.connects).toEqual([1, 2]);
  });

  it('calls connect again on a join after the previous connect settled', async () => {
    // A transport that later drops its socket (the Durable Object backplane
    // does) must be reopened by the next join; connect() is idempotent.
    const backplane = recordingBackplane();
    const service = serviceWith(backplane);

    service.room('lobby').add(fakeConnection('a'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    service.room('lobby').add(fakeConnection('b'));

    expect(backplane.connects).toEqual([1, 2]);
  });

  it('reports a non-Error rejection without losing the value', async () => {
    const warnings: unknown[] = [];
    const logger = {
      warn: (_message: string, meta?: unknown): void => void warnings.push(meta),
    };
    const backplane = {
      origin: 'node-a',
      connect: (): Promise<void> => Promise.reject('transport gone'),
      publish: (): Promise<void> => Promise.resolve(),
      subscribe: (): Promise<() => void> => Promise.resolve(() => {}),
      close: (): Promise<void> => Promise.resolve(),
    } as unknown as IRealtimeBackplane;
    const service = serviceWith(backplane, logger);

    service.room('lobby').add(fakeConnection('a'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(warnings[0]).toMatchObject({ error: 'transport gone' });
  });

  it('is a no-op when no backplane is registered', () => {
    const service = new WebSocketService(createFakeRuntime(), resolveOptions(undefined), true);

    service.room('lobby').add(fakeConnection('a'));
  });
});

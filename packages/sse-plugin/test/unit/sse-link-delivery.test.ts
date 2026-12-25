/**
 * SSE streams on a backplane that gives each connection its own link: one link
 * per stream, delivery by membership, this isolate's own frames once, and a
 * link that closes with its stream.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  ILogger,
  IRealtimeBackplane,
  IRealtimeLinkBackplane,
  IRuntimeServices,
  RealtimeFrame,
} from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SsePlugin } from '../../src/index.ts';
import { SseService } from '../../src/services/sse-service.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/** A hub that sends every publish to every link, the publisher's own included. */
class Hub {
  readonly links = new Map<string, (frame: RealtimeFrame) => void>();
  readonly published: RealtimeFrame[] = [];
  /** Backplane members the service must not touch when it uses links. */
  readonly shared: string[] = [];
  failOpen = false;
  failClose = false;
  failPublish = false;

  replica(origin: string): IRealtimeLinkBackplane {
    return {
      origin,
      connect: () => {
        this.shared.push('connect');
        return Promise.resolve();
      },
      publish: () => {
        this.shared.push('publish');
        return Promise.resolve();
      },
      subscribe: () => {
        this.shared.push('subscribe');
        return Promise.resolve(() => {});
      },
      close: () => Promise.resolve(),
      openConnectionLink: (id, deliver) => {
        if (this.failOpen) throw new Error('no timers');
        this.links.set(id, deliver);
        return {
          publish: () => false,
          close: () => {
            this.links.delete(id);
            if (this.failClose) throw new Error('already gone');
          },
        };
      },
      publishViaHub: (frame) => {
        if (this.failPublish) return Promise.reject(new Error('hub down'));
        this.published.push(frame);
        this.send(frame);
        return Promise.resolve();
      },
    };
  }

  send(frame: RealtimeFrame): void {
    for (const deliver of [...this.links.values()]) deliver(frame);
  }
}

function recorder(): ILogger & { readonly warn: ReturnType<typeof vi.fn> } {
  return { warn: vi.fn(), info: vi.fn() } as unknown as ILogger & {
    readonly warn: ReturnType<typeof vi.fn>;
  };
}

function service(
  hub: Hub,
  origin = 'a',
  extra?: { logger?: ILogger; runtime?: IRuntimeServices },
): SseService {
  return new SseService(
    { heartbeatMs: 0 },
    extra?.runtime ?? createFakeRuntime({ uuidPrefix: origin }),
    hub.replica(origin),
    extra?.logger,
  );
}

/** Opens a stream in `channels` and returns what it was sent. */
function join(sse: SseService, ...channels: string[]) {
  const conn = sse.open(createFakeContext());
  const sent = vi.spyOn(conn, 'send');
  for (const name of channels) sse.channel(name).add(conn);
  return { conn, data: () => sent.mock.calls.map(([msg]) => msg.data) };
}

const frame = (name: string, data: unknown, origin = 'b'): RealtimeFrame => ({
  kind: 'sse-channel',
  origin,
  name,
  data: JSON.stringify({ data }),
});

describe('SSE streams with their own hub link', () => {
  it('delivers across replicas and once within one, through the hub only', () => {
    const hub = new Hub();
    const a = service(hub, 'a');
    const b = service(hub, 'b');
    const [a1, a2, b1] = [join(a, 'news'), join(a, 'news'), join(b, 'news')];
    expect(hub.links.size).toBe(3);

    a.channel('news').publish({ data: 'one' });

    for (const each of [a1, a2, b1]) expect(each.data()).toEqual(['one']);
    expect(hub.published).toHaveLength(1);
    expect(hub.shared).toEqual([]);
  });

  it('sends a frame only to streams in its channel', () => {
    const hub = new Hub();
    const sse = service(hub);
    const news = join(sse, 'news', 'sport');
    const sport = join(sse, 'sport');
    const left = join(sse, 'news');
    sse.channel('news').remove(left.conn);

    hub.send(frame('news', 'n'));
    hub.send(frame('sport', 's'));
    hub.send({ ...frame('news', 'room'), kind: 'ws-room' });
    hub.send({ ...frame('news', ''), data: 'not json' });
    hub.send({ ...frame('news', ''), data: '{"text":"no data member"}' });

    expect(news.data()).toEqual(['n', 's']);
    expect(sport.data()).toEqual(['s']);
    expect(left.data()).toEqual([]);
  });

  it("closes a stream's link before the stream itself ends", async () => {
    const hub = new Hub();
    const sse = service(hub);
    const ctx = createFakeContext();
    const conn = sse.open(ctx);
    const snapshot = ctx.response.snapshot() as { body: ReadableStream<Uint8Array> };
    const order: string[] = [];
    const links = hub.links;
    vi.spyOn(links, 'delete').mockImplementation(() => {
      order.push('link');
      return true;
    });
    const closing = vi.spyOn(ReadableStreamDefaultController.prototype, 'close');
    closing.mockImplementation(function (this: ReadableStreamDefaultController) {
      order.push('stream');
      closing.mockRestore();
      this.close();
    });

    conn.close();
    conn.close();

    expect(order).toEqual(['link', 'stream']);
    expect((await snapshot.body.getReader().read()).done).toBe(true);
  });

  it('ends the stream and leaves the live set when its link throws on close', () => {
    const hub = new Hub();
    const logger = recorder();
    const sse = service(hub, 'a', { logger });
    const { conn } = join(sse, 'news');
    hub.failClose = true;

    expect(() => conn.close()).not.toThrow();

    expect([sse.connectionCount, sse.channelCount]).toEqual([0, 0]);
    expect(logger.warn.mock.calls).toEqual([
      ['sse: backplane link failed to close', { error: expect.stringContaining('already gone') }],
    ]);
  });

  it('closes a stream whose link cannot open, also when the logger throws', () => {
    const hub = new Hub();
    hub.failOpen = true;
    const logger = recorder();
    const conn = service(hub, 'a', { logger }).open(createFakeContext());

    expect(conn.isOpen).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith('sse: backplane link could not open', {
      error: expect.stringContaining('no timers'),
    });

    logger.warn.mockImplementation(() => {
      throw new Error('broken logger');
    });
    const quiet = service(hub, 'a', { logger });
    expect(quiet.open(createFakeContext()).isOpen).toBe(false);
    expect(quiet.connectionCount).toBe(0);
  });

  it('closes every link at shutdown', () => {
    const hub = new Hub();
    const sse = service(hub);
    join(sse, 'news');
    join(sse, 'news');

    sse.closeAll();

    expect(hub.links.size).toBe(0);
  });

  it('reports a hub publish that fails and still delivers to its own streams', async () => {
    const hub = new Hub();
    hub.failPublish = true;
    const logger = recorder();
    const sse = service(hub, 'a', { logger });
    const own = join(sse, 'news');

    sse.channel('news').publish({ data: 'x' });
    await Promise.resolve();
    await Promise.resolve();

    expect(own.data()).toEqual(['x']);
    expect(logger.warn).toHaveBeenCalledWith('sse: backplane publish failed', {
      channel: 'news',
      error: 'hub down',
    });
  });

  it('logs refused hub messages at most once a minute, with a count', () => {
    let now = 0;
    const runtime = Object.assign(createFakeRuntime(), { hrtime: () => now });
    const hub = new Hub();
    const logger = recorder();
    const sse = service(hub, 'a', { logger, runtime });
    const member = join(sse, 'news');
    const refused: RealtimeFrame = {
      ...frame('news', ''),
      data: JSON.stringify({ event: 'bad\nname', data: 'secret-canary' }),
    };

    hub.send(refused);
    now = 59_999;
    hub.send(refused);
    hub.send(refused);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    now = 60_000;
    hub.send(refused);

    expect(logger.warn.mock.calls.map(([, meta]) => (meta as { refused: number }).refused)).toEqual(
      [1, 3],
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret-canary');
    expect(member.data()).toEqual([]);
  });
});

describe('SsePlugin and the shared subscription', () => {
  async function start(backplane: IRealtimeBackplane) {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        {
          name: 'test-backplane',
          version: '1.0.0',
          provides: [CAPABILITIES.REALTIME_BACKPLANE],
          register: (ctx) => {
            ctx.services.register(CAPABILITIES.REALTIME_BACKPLANE, backplane);
          },
        },
        SsePlugin({ heartbeatMs: 0 }),
      ],
    });
    app.router.get('/events', {
      handler: (ctx) => app.services.get(CAPABILITIES.SSE).open(ctx).result,
    });
    await app.start();
    const response = await app.fetch(new Request('http://localhost/events'));
    await response.body?.cancel();
    await app.stop();
  }

  it('makes none, and never connects, when each stream has a link', async () => {
    const hub = new Hub();
    await start(hub.replica('a'));
    expect(hub.shared).toEqual([]);
  });

  it('keeps both on a backplane without links', async () => {
    const hub = new Hub();
    const { origin, connect, publish, subscribe, close } = hub.replica('a');
    await start({ origin, connect, publish, subscribe, close });
    expect(hub.shared).toEqual(['subscribe', 'connect']);
  });
});

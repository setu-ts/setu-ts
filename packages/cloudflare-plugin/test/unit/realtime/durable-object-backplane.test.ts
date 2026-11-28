import { WorkersResponse } from '../../../../../test/node-helpers.ts';
import { afterAll, beforeAll } from 'vitest';
const nativeResponse = globalThis.Response;
beforeAll(() => {
  globalThis.Response = WorkersResponse;
});
afterAll(() => {
  globalThis.Response = nativeResponse;
});
/**
 * The replica side of the backplane.
 *
 * The connect/close lifecycle mirrors `RedisBackplane`'s, because the hazards
 * are identical: overlapping opens must not each build a socket, a failed open
 * must not poison the memo, and a `close()` landing mid-open must retire the
 * socket rather than let it arrive on a closed backplane with nothing holding a
 * reference to shut it down.
 */

import { describe, expect, it, vi } from 'vitest';
import { setImmediate } from 'node:timers/promises';

import type { ILogger, RealtimeFrame } from '@setu-ts/common';
import type { IServiceBinding } from '../../../src/bindings/facades.ts';
import type { IDurableObjectNamespace } from '../../../src/bindings/facades.ts';
import { DurableObjectBackplane } from '../../../src/realtime/durable-object-backplane.ts';
import { CloudflareUnsupportedError } from '../../../src/errors.ts';
import type { FakeClientSocket } from '../../do-fakes.ts';
import { FakeDurableObjectNamespace, linkedPair } from '../../do-fakes.ts';
import { RecordingLogger } from '../../fakes.ts';

const FRAME: RealtimeFrame = {
  kind: 'ws-room',
  origin: 'replica-a',
  name: 'lobby',
  data: 'hello',
};

/**
 * A namespace whose upgrades the test drives directly.
 *
 * Deliberately not the shared `FakeDurableObjectNamespace`: these tests are
 * about the CLIENT's lifecycle, so they need to control what each upgrade
 * answers, including failing.
 */
class ScriptedNamespace implements IDurableObjectNamespace {
  readonly sockets: FakeClientSocket[] = [];
  opens = 0;
  /** Every body POSTed to the hub's publish path. */
  readonly posts: string[] = [];
  /** What the hub's publish path answers. */
  postStatus = 204;
  /** Set to make the next upgrade reject. */
  failNext = false;
  /** Set to answer without a `webSocket` member. */
  omitSocket = false;
  /** Invoked after each open, so a test can close mid-attempt. */
  onOpen: (() => void) | undefined;

  idFromName(name: string): unknown {
    return name;
  }

  get(_id: unknown): IServiceBinding {
    return {
      fetch: async (_input: unknown, init?: RequestInit): Promise<Response> => {
        if (init?.method === 'POST') {
          this.posts.push(String(init.body));
          return { ok: this.postStatus === 204, status: this.postStatus } as unknown as Response;
        }
        this.opens++;
        if (this.failNext) {
          this.failNext = false;
          throw new Error('durable object unreachable');
        }
        if (this.omitSocket) {
          return { status: 500 } as unknown as Response;
        }
        const { client } = linkedPair();
        this.sockets.push(client);
        // Awaiting a microtask makes the open genuinely asynchronous, which is
        // what lets a concurrency test overlap two connects.
        await Promise.resolve();
        this.onOpen?.();
        return { status: 101, webSocket: client } as unknown as Response;
      },
    };
  }
}

function build(namespace: IDurableObjectNamespace, logger?: () => ILogger | undefined) {
  return new DurableObjectBackplane(namespace, {
    origin: 'replica-a',
    binding: 'REALTIME',
    topic: 'realtime',
    ...(logger === undefined ? {} : { logger }),
  });
}

describe('Durable Object subscriber reporting', () => {
  it('captures async rejection, sanitizes diagnostics and suppresses warning floods', async () => {
    const namespace = new ScriptedNamespace();
    const logger = new RecordingLogger();
    let sink: ILogger | undefined = undefined;
    const backplane = build(namespace, () => sink);
    await backplane.connect();
    const error = new Error('bad\r\nforged');
    let fail = true;
    await backplane.subscribe(async () => {
      await Promise.resolve();
      if (fail) throw error;
    });
    sink = logger;
    const wire = JSON.stringify({ ...FRAME, origin: 'other' });
    try {
      namespace.sockets[0]!.receive(wire);
      await setImmediate();
      namespace.sockets[0]!.receive(wire);
      await setImmediate();
      fail = false;
      namespace.sockets[0]!.receive(wire);
      await setImmediate();
      expect(logger.records.map((entry) => entry.level)).toEqual(['warn', 'debug', 'info']);
      expect(logger.records[0]?.message).toContain('Error: bad forged');
      expect(logger.records[0]?.meta).toMatchObject({
        frameKind: 'ws-room',
        frameName: 'lobby',
        error: 'Error: bad forged',
      });
    } finally {
      await backplane.close();
    }
  });

  it('uses onHandlerError for sync and async failures instead of logging, even if it throws', async () => {
    const namespace = new ScriptedNamespace();
    const logger = new RecordingLogger();
    const hook = vi.fn<(error: unknown, frame: RealtimeFrame) => void>(() => {
      throw new Error('hook');
    });
    const backplane = new DurableObjectBackplane(namespace, {
      origin: 'self',
      binding: 'REALTIME',
      topic: 'realtime',
      logger: () => logger,
      onHandlerError: hook,
    });
    await backplane.connect();
    try {
      await backplane.subscribe(() => {
        throw 'sync';
      });
      await backplane.subscribe(async () => {
        await Promise.resolve();
        throw 'async';
      });
      namespace.sockets[0]!.receive(JSON.stringify(FRAME));
      await setImmediate();
      expect(hook.mock.calls).toEqual([
        ['sync', FRAME],
        ['async', FRAME],
      ]);
      expect(logger.records).toEqual([]);
    } finally {
      await backplane.close();
    }
  });
});

describe('DurableObjectBackplane.connect', () => {
  it('joins one attempt when called concurrently', async () => {
    const namespace = new ScriptedNamespace();
    const backplane = build(namespace);

    await Promise.all([backplane.connect(), backplane.connect(), backplane.connect()]);

    expect(namespace.opens).toBe(1);
    expect(namespace.sockets[0]?.accepted).toBe(true);
  });

  it('is idempotent across sequential calls', async () => {
    const namespace = new ScriptedNamespace();
    const backplane = build(namespace);

    await backplane.connect();
    await backplane.connect();

    expect(namespace.opens).toBe(1);
  });

  it('clears the memo after a failed open, so a retry genuinely reopens', async () => {
    const namespace = new ScriptedNamespace();
    namespace.failNext = true;
    const backplane = build(namespace);

    await expect(backplane.connect()).rejects.toThrow('durable object unreachable');
    await backplane.connect();

    expect(namespace.opens).toBe(2);
  });

  it('throws naming the binding when the object answers without a socket', async () => {
    const namespace = new ScriptedNamespace();
    namespace.omitSocket = true;

    await expect(build(namespace).connect()).rejects.toThrow(CloudflareUnsupportedError);
  });

  it('retires the socket when a close lands mid-open', async () => {
    const namespace = new ScriptedNamespace();
    const backplane = build(namespace);
    namespace.onOpen = () => {
      void backplane.close();
    };

    await backplane.connect();

    // Published to a closed backplane, nothing would hold a reference to shut
    // this socket down — so the attempt must close it itself.
    expect(namespace.sockets[0]?.closed).toBe(true);
  });
});

describe('DurableObjectBackplane.publish', () => {
  it('opens the receiving socket and POSTs the serialized frame to the hub', async () => {
    const namespace = new ScriptedNamespace();
    const backplane = build(namespace);

    await backplane.publish(FRAME);

    expect(namespace.opens).toBe(1);
    expect(namespace.posts).toEqual([JSON.stringify(FRAME)]);
    // Nothing is sent on the socket: it is for receiving only.
    expect(namespace.sockets[0]?.sent).toEqual([]);
  });

  it('never touches the socket, so a socket that throws on send is not retired', async () => {
    // On workerd a send from a request that does not own the socket throws;
    // the old send path retired and reopened the socket on every such publish.
    const namespace = new ScriptedNamespace();
    const logger = new RecordingLogger();
    const backplane = build(namespace, () => logger);
    await backplane.connect();
    namespace.sockets[0]!.failSend = true;

    await backplane.publish(FRAME);
    await backplane.publish(FRAME);

    expect(namespace.opens).toBe(1);
    expect(namespace.posts).toHaveLength(2);
    expect(namespace.sockets[0]?.closed).toBe(false);
    expect(logger.records).toEqual([]);
  });

  it('reopens the receiving socket after it reported itself closed', async () => {
    const namespace = new ScriptedNamespace();
    const backplane = build(namespace);
    await backplane.publish(FRAME);

    namespace.sockets[0]!.fire('close', { data: '' });
    await backplane.publish(FRAME);

    expect(namespace.opens).toBe(2);
    expect(namespace.posts).toHaveLength(2);
  });

  it('reopens the receiving socket after it reported an error', async () => {
    const namespace = new ScriptedNamespace();
    const backplane = build(namespace);
    await backplane.publish(FRAME);

    namespace.sockets[0]!.fire('error', { data: '' });
    await backplane.publish(FRAME);

    expect(namespace.opens).toBe(2);
  });

  it('a late close from a replaced socket does not retire the live one', async () => {
    const namespace = new ScriptedNamespace();
    const backplane = build(namespace);
    await backplane.publish(FRAME);
    const stale = namespace.sockets[0]!;
    stale.fire('close', { data: '' });
    await backplane.publish(FRAME); // opens a second socket

    // The stale socket's listener fires again — without the identity guard this
    // would retire the LIVE socket and force a needless third open.
    stale.fire('close', { data: '' });
    await backplane.publish(FRAME);

    expect(namespace.opens).toBe(2);
  });

  it('logs a POST the hub refuses, never throwing', async () => {
    const namespace = new ScriptedNamespace();
    const logger = new RecordingLogger();
    namespace.postStatus = 413;
    const backplane = build(namespace, () => logger);

    await expect(backplane.publish(FRAME)).resolves.toBeUndefined();

    expect(logger.records.map((r) => r.meta)).toEqual([{ topic: 'realtime', status: 413 }]);
  });

  it('propagates a connect failure, since a caller cannot otherwise learn of it', async () => {
    const namespace = new ScriptedNamespace();
    namespace.failNext = true;

    await expect(build(namespace).publish(FRAME)).rejects.toThrow('durable object unreachable');
    expect(namespace.posts).toEqual([]);
  });

  it('sends nothing when a close raced the publish', async () => {
    const namespace = new ScriptedNamespace();
    const backplane = build(namespace);
    namespace.onOpen = () => {
      void backplane.close();
    };

    await backplane.publish(FRAME);

    expect(namespace.posts).toEqual([]);
    expect(namespace.sockets[0]?.sent).toEqual([]);
  });
});

describe('DurableObjectBackplane.subscribe', () => {
  it('delivers an arriving frame to every subscriber', async () => {
    const namespace = new ScriptedNamespace();
    const backplane = build(namespace);
    await backplane.connect();
    const seen: RealtimeFrame[] = [];
    await backplane.subscribe((frame) => seen.push(frame));

    namespace.sockets[0]!.receive(JSON.stringify({ ...FRAME, origin: 'replica-b' }));

    expect(seen).toHaveLength(1);
    expect(seen[0]?.origin).toBe('replica-b');
  });

  it('drops a frame stamped with our own origin', async () => {
    const namespace = new ScriptedNamespace();
    const backplane = build(namespace);
    await backplane.connect();
    const seen: RealtimeFrame[] = [];
    await backplane.subscribe((frame) => seen.push(frame));

    // The hub's HTTP publish fans out to every socket, the publisher's own
    // included, so this is the echo of every publish this replica makes.
    namespace.sockets[0]!.receive(JSON.stringify(FRAME));

    expect(seen).toEqual([]);
  });

  it('drops unparseable and foreign traffic without throwing', async () => {
    const namespace = new ScriptedNamespace();
    const backplane = build(namespace);
    await backplane.connect();
    const seen: RealtimeFrame[] = [];
    await backplane.subscribe((frame) => seen.push(frame));
    const socket = namespace.sockets[0]!;

    socket.receive('{not json');
    socket.receive(JSON.stringify({ hello: 'world' }));
    socket.receive(new ArrayBuffer(4));

    expect(seen).toEqual([]);
  });

  it('reports a throwing subscriber and keeps delivering to the next', async () => {
    const namespace = new ScriptedNamespace();
    const logger = new RecordingLogger();
    const backplane = build(namespace, () => logger);
    await backplane.connect();
    const seen: string[] = [];
    await backplane.subscribe(() => {
      throw new Error('subscriber exploded');
    });
    await backplane.subscribe((frame) => seen.push(frame.name));

    namespace.sockets[0]!.receive(JSON.stringify({ ...FRAME, origin: 'replica-b' }));

    expect(seen).toEqual(['lobby']);
    expect(logger.records[0]?.message).toContain('subscriber failed');
  });

  it('reports a non-Error thrown by a subscriber without losing the value', async () => {
    const namespace = new ScriptedNamespace();
    const logger = new RecordingLogger();
    const backplane = build(namespace, () => logger);
    await backplane.connect();
    await backplane.subscribe(() => {
      throw 'handler blew up';
    });

    namespace.sockets[0]!.receive(JSON.stringify({ ...FRAME, origin: 'replica-b' }));

    expect(logger.records[0]?.meta).toMatchObject({ error: 'Error: handler blew up' });
  });

  it('stops delivering after unsubscribe', async () => {
    const namespace = new ScriptedNamespace();
    const backplane = build(namespace);
    await backplane.connect();
    const seen: RealtimeFrame[] = [];
    const unsubscribe = await backplane.subscribe((frame) => seen.push(frame));

    unsubscribe();
    namespace.sockets[0]!.receive(JSON.stringify({ ...FRAME, origin: 'replica-b' }));

    expect(seen).toEqual([]);
  });
});

describe('DurableObjectBackplane.close', () => {
  it('closes the socket and drops every handler', async () => {
    const namespace = new ScriptedNamespace();
    const backplane = build(namespace);
    await backplane.connect();
    const seen: RealtimeFrame[] = [];
    await backplane.subscribe((frame) => seen.push(frame));
    const socket = namespace.sockets[0]!;

    await backplane.close();

    expect(socket.closed).toBe(true);
    socket.receive(JSON.stringify({ ...FRAME, origin: 'replica-b' }));
    expect(seen).toEqual([]);
  });

  it('is safe to call when nothing was ever opened', async () => {
    await build(new ScriptedNamespace()).close();
  });

  it('lets a later connect reopen rather than resolving the old attempt', async () => {
    const namespace = new ScriptedNamespace();
    const backplane = build(namespace);
    await backplane.connect();

    await backplane.close();
    await backplane.connect();

    expect(namespace.opens).toBe(2);
  });

  it('tolerates a socket that throws on close', async () => {
    const namespace = new ScriptedNamespace();
    const backplane = build(namespace);
    await backplane.connect();
    namespace.sockets[0]!.close = () => {
      throw new Error('already closed');
    };

    await backplane.close();
  });

  it('exposes the configured origin', () => {
    expect(build(new ScriptedNamespace()).origin).toBe('replica-a');
  });
});

describe('DurableObjectBackplane receiving socket', () => {
  it('closes a socket retired by its close event, so the hub stops fanning out to it', async () => {
    const namespace = new ScriptedNamespace();
    const backplane = build(namespace);
    await backplane.connect();
    namespace.sockets[0]?.fire('error', { data: '' });
    expect(namespace.sockets[0]?.closed).toBe(true);
  });
});

describe('DurableObjectBackplane links and hub publish', () => {
  const timers = {
    setTimeout: (): unknown => 0,
    clearTimeout: (): void => {},
  };

  it('opens one link per connection on the shared hub', async () => {
    const namespace = new FakeDurableObjectNamespace();
    const backplane = new DurableObjectBackplane(namespace, {
      origin: 'a',
      binding: 'REALTIME',
      topic: 'chat',
      timers,
    });
    const got: RealtimeFrame[] = [];
    backplane.openConnectionLink('c1', (f) => got.push(f));
    const other = backplane.openConnectionLink('c2', () => {});
    await setImmediate();

    expect(namespace.state('chat').getWebSockets()).toHaveLength(2);
    other.publish(FRAME);
    expect(got).toEqual([FRAME]);
  });

  it('refuses to open a link without timers', () => {
    const backplane = build(new ScriptedNamespace());
    expect(() => backplane.openConnectionLink('c', () => {})).toThrow(/timers/);
  });

  it('POSTs to the hub, hands the promise to waitUntil, and reaches every link', async () => {
    const namespace = new FakeDurableObjectNamespace();
    const held: Promise<unknown>[] = [];
    const backplane = new DurableObjectBackplane(namespace, {
      origin: 'a',
      binding: 'REALTIME',
      topic: 'chat',
      timers,
      waitUntil: (p) => held.push(p),
    });
    const got: RealtimeFrame[] = [];
    backplane.openConnectionLink('c1', (f) => got.push(f));
    await setImmediate();

    await backplane.publishViaHub(FRAME);

    expect(held).toHaveLength(1);
    expect(got).toEqual([FRAME]);
  });

  it('logs a hub that answers an error status or cannot be reached, never throwing', async () => {
    const logger = new RecordingLogger();
    let mode: 'status' | 'throw' = 'status';
    const namespace: IDurableObjectNamespace = {
      idFromName: (n) => n,
      get: () => ({
        fetch: (): Promise<Response> =>
          mode === 'status'
            ? Promise.resolve(new Response(null, { status: 413 }))
            : Promise.reject(new Error('down')),
      }),
    };
    const backplane = build(namespace, () => logger);

    await backplane.publishViaHub(FRAME);
    mode = 'throw';
    await backplane.publishViaHub(FRAME);

    expect(logger.records.map((r) => r.meta)).toEqual([
      { topic: 'realtime', status: 413 },
      { topic: 'realtime', error: 'down' },
    ]);
  });

  it('reports a non-Error a hub POST rejects with, without losing the value', async () => {
    const logger = new RecordingLogger();
    const namespace: IDurableObjectNamespace = {
      idFromName: (n) => n,
      // A DOMException-style string rejection, which `error.message` would drop.
      get: () => ({ fetch: (): Promise<Response> => Promise.reject('hub gone') }),
    };

    await build(namespace, () => logger).publishViaHub(FRAME);

    expect(logger.records.map((r) => r.meta)).toEqual([{ topic: 'realtime', error: 'hub gone' }]);
  });

  it('opens a link without a waitUntil host', async () => {
    const namespace = new FakeDurableObjectNamespace();
    const backplane = new DurableObjectBackplane(namespace, {
      origin: 'o',
      binding: 'REALTIME',
      topic: 'chat',
      timers,
    });
    const got: RealtimeFrame[] = [];
    const link = backplane.openConnectionLink('c1', (f) => got.push(f));
    await setImmediate();

    await backplane.publishViaHub(FRAME);
    link.close();

    expect(got).toEqual([FRAME]);
  });

  it('warns once per run of failed hub publishes, again after one succeeds, and on every 413', async () => {
    // A hub outage refuses every link, so every broadcast comes here; one line
    // per outage, not one per broadcast.
    let answer: 'throw' | 'ok' | 503 | 413 = 'throw';
    const namespace: IDurableObjectNamespace = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: () => {
          if (answer === 'throw') return Promise.reject(new Error('hub down'));
          return Promise.resolve(new Response(null, { status: answer === 'ok' ? 204 : answer }));
        },
      }),
    } as unknown as IDurableObjectNamespace;
    const logger = new RecordingLogger();
    const backplane = new DurableObjectBackplane(namespace, {
      origin: 'a',
      binding: 'REALTIME',
      topic: 'chat',
      timers,
      logger: () => logger,
    });
    const failed = (): number =>
      logger.records.filter((r) => r.message === 'cloudflare: backplane publish failed').length;

    for (let i = 0; i < 5; i++) await backplane.publishViaHub(FRAME);
    answer = 503;
    for (let i = 0; i < 5; i++) await backplane.publishViaHub(FRAME);
    expect(failed()).toBe(1);

    answer = 'ok';
    await backplane.publishViaHub(FRAME);
    answer = 'throw';
    await backplane.publishViaHub(FRAME);
    await backplane.publishViaHub(FRAME);
    expect(failed()).toBe(2);

    // A frame over the hub's cap is that frame's fault, reported each time.
    answer = 413;
    await backplane.publishViaHub(FRAME);
    await backplane.publishViaHub(FRAME);
    expect(failed()).toBe(4);
  });

  it.each([
    // [status, warnings for two failed publishes]: a refused frame is that
    // frame's fault and is reported each time; anything else is the hub's.
    [413, 2],
    [400, 2],
    [426, 1],
    [404, 1],
    [503, 1],
  ])('reports two hub publishes answered %i with %i warning(s)', async (status, warnings) => {
    const namespace = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: () => Promise.resolve(new Response(null, { status })) }),
    } as unknown as IDurableObjectNamespace;
    const logger = new RecordingLogger();
    const backplane = new DurableObjectBackplane(namespace, {
      origin: 'a',
      binding: 'REALTIME',
      topic: 'chat',
      timers,
      logger: () => logger,
    });
    await backplane.publishViaHub(FRAME);
    await backplane.publishViaHub(FRAME);

    expect(
      logger.records.filter((r) => r.message === 'cloudflare: backplane publish failed'),
    ).toHaveLength(warnings);
  });

  it('does not take a logger that throws for a hub outage', async () => {
    let answer: 413 | 'throw' = 413;
    const namespace = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: () =>
          answer === 'throw'
            ? Promise.reject(new Error('hub down'))
            : Promise.resolve(new Response(null, { status: answer })),
      }),
    } as unknown as IDurableObjectNamespace;
    const logger = new RecordingLogger();
    let throwOnce = true;
    logger.warn = (message: string, metadata?: unknown) => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error('logger down');
      }
      logger.records.push({ level: 'warn', message, meta: metadata });
    };
    const backplane = new DurableObjectBackplane(namespace, {
      origin: 'a',
      binding: 'REALTIME',
      topic: 'chat',
      timers,
      logger: () => logger,
    });
    await expect(backplane.publishViaHub(FRAME)).resolves.toBeUndefined();
    answer = 'throw';
    await backplane.publishViaHub(FRAME);

    expect(logger.records.map((r) => r.meta)).toEqual([{ topic: 'chat', error: 'hub down' }]);
  });

  it('resolves, and warns, when the hub call rejects with a value that cannot be printed', async () => {
    const unprintable: unknown = Object.create(null);
    const namespace = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: () => Promise.reject(unprintable) }),
    } as unknown as IDurableObjectNamespace;
    const logger = new RecordingLogger();
    const backplane = new DurableObjectBackplane(namespace, {
      origin: 'a',
      binding: 'REALTIME',
      topic: 'chat',
      timers,
      logger: () => logger,
    });

    await expect(backplane.publishViaHub(FRAME)).resolves.toBeUndefined();
    expect(logger.records.map((r) => r.message)).toEqual(['cloudflare: backplane publish failed']);
  });

  it('warns about an outage still under way once a logger is there to hear it', async () => {
    const namespace = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: () => Promise.resolve(new Response(null, { status: 503 })) }),
    } as unknown as IDurableObjectNamespace;
    const ref: { logger?: RecordingLogger } = {};
    const backplane = new DurableObjectBackplane(namespace, {
      origin: 'a',
      binding: 'REALTIME',
      topic: 'chat',
      timers,
      logger: () => ref.logger,
    });
    await backplane.publishViaHub(FRAME); // no logger registered yet
    const logger = new RecordingLogger();
    ref.logger = logger;
    await backplane.publishViaHub(FRAME);
    await backplane.publishViaHub(FRAME);

    expect(
      logger.records.filter((r) => r.message === 'cloudflare: backplane publish failed'),
    ).toHaveLength(1);
  });

  it('resolves a failed hub publish even when the logger accessor itself throws', async () => {
    const namespace = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: () => Promise.resolve(new Response(null, { status: 503 })) }),
    } as unknown as IDurableObjectNamespace;
    const backplane = new DurableObjectBackplane(namespace, {
      origin: 'a',
      binding: 'REALTIME',
      topic: 'chat',
      timers,
      logger: () => {
        throw new Error('no logger yet');
      },
    });

    await expect(backplane.publishViaHub(FRAME)).resolves.toBeUndefined();
  });

  it('passes its waitUntil to each link, and survives a host that throws', async () => {
    const namespace = new FakeDurableObjectNamespace();
    const held: Promise<unknown>[] = [];
    const backplane = new DurableObjectBackplane(namespace, {
      origin: 'a',
      binding: 'REALTIME',
      topic: 'chat',
      timers,
      waitUntil: (p) => {
        held.push(p);
      },
    });
    const quick = backplane.openConnectionLink('c', () => {});
    quick.publish(FRAME);
    quick.close();
    expect(held).toHaveLength(1);

    const throwing = new DurableObjectBackplane(namespace, {
      origin: 'b',
      binding: 'REALTIME',
      topic: 'chat',
      timers,
      waitUntil: () => {
        throw new Error('outside a request');
      },
    });
    await expect(throwing.publishViaHub(FRAME)).resolves.toBeUndefined();
    const link2 = throwing.openConnectionLink('d', () => {});
    link2.publish(FRAME);
    expect(() => link2.close()).not.toThrow();
  });
});

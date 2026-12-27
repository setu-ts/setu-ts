import { describe, expect, it } from 'vitest';
import type { ISubscription, MessageMetadata, SubscribeOptions } from '@setu-ts/common';
import { RequestReplyCore } from '../../src/brokers/request-reply-core.ts';
import { SerializedMessage } from '../../src/brokers/serialized-message.ts';
import type { RequestReplyDeps } from '../../src/brokers/request-reply-core.ts';
import { createTopicInbox } from '../../src/brokers/inbox.ts';
import type { ReplyInbox } from '../../src/brokers/inbox.ts';
import { RemoteHandlerError, RequestTimeoutError } from '../../src/errors.ts';

type Handler = (message: unknown, metadata: MessageMetadata) => void | Promise<void>;

/** Flush all pending microtasks (a request's async setup) before acting. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Controllable in-process transport implementing RequestReplyDeps. Delivers
 * published messages synchronously to subscribers (auto-deliver), with hooks to
 * disable delivery and to deliver manually — enough to exercise every branch of
 * RequestReplyCore deterministically without a real broker.
 */
class FakeTransport implements RequestReplyDeps {
  subscribers = new Map<string, Handler[]>();
  published: Array<{ topic: string; message: unknown }> = [];
  subscribeOptions: Array<{ topic: string; queue?: string }> = [];
  autoDeliver = true;
  clearTimeoutCalls = 0;
  unsubscribeCalls = 0;
  openInboxCalls = 0;
  publishError: Error | null = null;
  /** The wall clock both sides read. */
  clock = 1_000;
  /** The responder's own reporter; unset unless a test records through it. */
  warn?: (message: string) => void;
  #uuidN = 0;

  serialize(message: unknown): string {
    return JSON.stringify(message);
  }

  now(): number {
    return this.clock;
  }

  /** A reply arrives as text already serialized, as on every real broker. */
  async publish(topic: string, body: unknown): Promise<void> {
    if (this.publishError) {
      throw this.publishError;
    }
    const message: unknown = body instanceof SerializedMessage ? JSON.parse(body.text) : body;
    this.published.push({ topic, message });
    if (this.autoDeliver) {
      await this.deliver(topic, message);
    }
  }

  subscribe(topic: string, handler: Handler, options?: SubscribeOptions): Promise<ISubscription> {
    const arr = this.subscribers.get(topic) ?? [];
    arr.push(handler);
    this.subscribers.set(topic, arr);
    this.subscribeOptions.push({
      topic,
      ...(options?.queue !== undefined && { queue: options.queue }),
    });
    return Promise.resolve({
      unsubscribe: (): Promise<void> => {
        this.unsubscribeCalls++;
        return Promise.resolve();
      },
    });
  }

  /**
   * Opens the inbox through the REAL `createTopicInbox` helper — the same one
   * the four generic brokers pass — so this suite exercises the shipped seam
   * rather than a bespoke stand-in. `subscribe` is resolved at call time so a
   * test that monkey-patches it still intercepts the inbox subscription.
   */
  openInbox(onReply: (message: unknown) => void): Promise<ReplyInbox> {
    this.openInboxCalls++;
    return createTopicInbox({
      subscribe: (topic, handler, options) => this.subscribe(topic, handler, options),
      uuid: () => this.uuid(),
    })(onReply);
  }

  uuid(): string {
    return `id-${this.#uuidN++}`;
  }

  /** Timers armed and neither fired nor cleared. */
  liveTimers = new Set<unknown>();

  setTimeout(fn: () => void, ms: number): number {
    const handle = setTimeout(() => {
      this.liveTimers.delete(handle);
      fn();
    }, ms) as unknown as number;
    this.liveTimers.add(handle);
    return handle;
  }

  clearTimeout(handle: unknown): void {
    this.clearTimeoutCalls++;
    this.liveTimers.delete(handle);
    clearTimeout(handle as number);
  }

  /** Deliver a message to every subscriber of a topic. */
  async deliver(topic: string, message: unknown): Promise<void> {
    const subs = this.subscribers.get(topic) ?? [];
    for (const s of subs) {
      await s(message, { topic });
    }
  }
}

describe('RequestReplyCore', () => {
  it('round-trips a request to a responder and resolves with its result', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore(t);

    await core.respond('math.double', (n) => (n as number) * 2);
    const result = await core.request<number>('math.double', 21);

    expect(result).toBe(42);
    // The reply timer was cleared on resolve.
    expect(t.clearTimeoutCalls).toBeGreaterThanOrEqual(1);
  });

  it('propagates a responder throw as RemoteHandlerError with the remote message', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore(t);

    await core.respond('boom', () => {
      throw new Error('handler exploded');
    });

    let caught: unknown;
    try {
      await core.request('boom', {});
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RemoteHandlerError);
    expect((caught as RemoteHandlerError).remoteMessage).toBe('handler exploded');
  });

  it('propagates a non-Error responder throw via String(err)', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore(t);

    await core.respond('boom.string', () => {
      throw 'plain string failure';
    });

    let caught: unknown;
    try {
      await core.request('boom.string', {});
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RemoteHandlerError);
    expect((caught as RemoteHandlerError).remoteMessage).toBe('plain string failure');
  });

  it('reports a responder throw in its own process: the topic and the error, through warn', async () => {
    const t = new FakeTransport();
    const warnings: string[] = [];
    t.warn = (message) => warnings.push(message);
    const core = new RequestReplyCore(t);

    await core.respond('orders.total', () => {
      throw new Error('handler exploded');
    });
    let caught: unknown;
    try {
      await core.request('orders.total', {});
    } catch (err) {
      caught = err;
    }
    // The reply envelope is unchanged: the caller still learns the message only.
    expect((caught as RemoteHandlerError).remoteMessage).toBe('handler exploded');
    // Before, nothing was logged in the responder's process at all.
    expect(warnings).toEqual([
      'Messaging responder failed on topic "orders.total": Error: handler exploded',
    ]);

    // A thrown non-Error is rendered the same way, and a responder that
    // succeeds reports nothing.
    warnings.length = 0;
    await core.respond('boom.string', () => {
      throw 'plain string failure';
    });
    await core.request('boom.string', {}).catch(() => undefined);
    expect(warnings).toEqual([
      'Messaging responder failed on topic "boom.string": Error: plain string failure',
    ]);
    warnings.length = 0;
    await core.respond('fine', () => 42);
    expect(await core.request('fine', {})).toBe(42);
    expect(warnings).toEqual([]);
  });

  it('normalises control characters in the topic it reports', async () => {
    const t = new FakeTransport();
    const warnings: string[] = [];
    t.warn = (message) => warnings.push(message);
    const core = new RequestReplyCore(t);
    await core.respond('orders\r\nFORGED', () => {
      throw new Error('handler exploded');
    });
    await core.request('orders\r\nFORGED', {}).catch(() => undefined);
    expect(warnings).toEqual([
      'Messaging responder failed on topic "orders FORGED": Error: handler exploded',
    ]);
    expect(warnings[0]).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  });

  it('still replies when the reporter itself throws', async () => {
    const t = new FakeTransport();
    t.warn = () => {
      throw new Error('sink closed');
    };
    const core = new RequestReplyCore(t);
    await core.respond('boom', () => {
      throw new Error('handler exploded');
    });
    let caught: unknown;
    try {
      await core.request('boom', {});
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RemoteHandlerError);
    expect((caught as RemoteHandlerError).remoteMessage).toBe('handler exploded');
  });

  it('rejects with RequestTimeoutError when no reply arrives, then drops a late reply', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore(t);

    // uuid #0 is consumed lazily by openInbox on the first request, #1 by the
    // correlation id — the inbox is no longer minted in the constructor.
    const inboxTopic = 'rr.inbox.id-0';

    let caught: unknown;
    try {
      await core.request('no.responder', {}, { timeoutMs: 10 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RequestTimeoutError);

    // A late reply (correlationId id-1) must be dropped: pending was removed on
    // timeout, so onReply finds nothing and does not clear a timer.
    const before = t.clearTimeoutCalls;
    await t.deliver(inboxTopic, {
      kind: 'rr-reply',
      correlationId: 'id-1',
      ok: true,
      payload: 'x',
    });
    expect(t.clearTimeoutCalls).toBe(before);
  });

  it('cleans up and rethrows when publishing the request fails', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore(t);
    t.publishError = new Error('broker down');

    let caught: unknown;
    try {
      await core.request('x', {}, { timeoutMs: 1000 });
    } catch (err) {
      caught = err;
    }
    expect((caught as Error).message).toBe('broker down');
    // The pending timer was cleared during cleanup.
    expect(t.clearTimeoutCalls).toBe(1);
  });

  it('bounds the inbox cleanup wait in close(), then closes an open that settles late', async () => {
    const t = new FakeTransport();
    const warnings: string[] = [];
    let releaseOpen: (() => void) | undefined;
    let closed = 0;
    const core = new RequestReplyCore({
      warn: (message) => warnings.push(message),
      publish: (topic, message) => t.publish(topic, message),
      subscribe: (topic, handler, options) => t.subscribe(topic, handler, options),
      serialize: (message) => JSON.stringify(message),
      now: () => 1_000,
      uuid: () => t.uuid(),
      setTimeout: (fn, ms) => t.setTimeout(fn, ms),
      clearTimeout: (handle) => t.clearTimeout(handle),
      openInbox: (): Promise<ReplyInbox> =>
        new Promise<ReplyInbox>((resolve) => {
          releaseOpen = (): void =>
            resolve({
              address: 'rr.inbox.late',
              close: () => {
                closed++;
                return Promise.resolve();
              },
            });
        }),
    });
    const pending = core.request('t', {}, { timeoutMs: 1000 }).catch(() => {});
    await flush();
    // The open never settles within the bound; close still returns.
    await core.close({ retireBoundMs: 20 });
    expect(warnings).toEqual([
      'Messaging reply inbox cleanup did not finish within 20ms; disconnect continues and closes it when it settles',
    ]);
    expect(closed).toBe(0);
    releaseOpen!();
    await flush();
    expect(closed).toBe(1);
    await pending;
  });

  it('negative control: without a bound, close() waits for an inbox open that never settles', async () => {
    const t = new FakeTransport();
    let releaseOpen: (() => void) | undefined;
    const core = new RequestReplyCore({
      publish: (topic, message) => t.publish(topic, message),
      subscribe: (topic, handler, options) => t.subscribe(topic, handler, options),
      serialize: (message) => JSON.stringify(message),
      now: () => 1_000,
      uuid: () => t.uuid(),
      setTimeout: (fn, ms) => t.setTimeout(fn, ms),
      clearTimeout: (handle) => t.clearTimeout(handle),
      openInbox: (): Promise<ReplyInbox> =>
        new Promise<ReplyInbox>((resolve) => {
          releaseOpen = (): void =>
            resolve({ address: 'rr.inbox.x', close: () => Promise.resolve() });
        }),
    });
    const pending = core.request('t', {}, { timeoutMs: 1000 }).catch(() => {});
    await flush();
    let done = false;
    const closing = core.close().then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(done).toBe(false);
    releaseOpen!();
    await closing;
    await pending;
    expect(done).toBe(true);
  });

  it('ends a request at timeoutMs when its reply inbox never finishes opening', async () => {
    const t = new FakeTransport();
    let releaseOpen: (() => void) | undefined;
    const core = new RequestReplyCore({
      publish: (topic, message) => t.publish(topic, message),
      subscribe: (topic, handler, options) => t.subscribe(topic, handler, options),
      serialize: (message) => JSON.stringify(message),
      now: () => 1_000,
      uuid: () => t.uuid(),
      setTimeout: (fn, ms) => t.setTimeout(fn, ms),
      clearTimeout: (handle) => t.clearTimeout(handle),
      openInbox: (onReply) =>
        new Promise<ReplyInbox>((resolve) => {
          releaseOpen = (): void => {
            void t.openInbox(onReply).then(resolve);
          };
        }),
    });
    await core.respond('t', () => 'pong');
    await expect(core.request('t', {}, { timeoutMs: 20 })).rejects.toBeInstanceOf(
      RequestTimeoutError,
    );
    expect(t.published.filter(({ topic }) => topic.startsWith('rr.req'))).toHaveLength(0);
    // The late open is kept, so the next request uses it.
    releaseOpen!();
    await flush();
    expect(await core.request('t', {}, { timeoutMs: 1000 })).toBe('pong');
    await core.close();
  });

  it('ends a request at timeoutMs when its publish never settles', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore({
      publish: () => new Promise<void>(() => {}),
      subscribe: (topic, handler, options) => t.subscribe(topic, handler, options),
      serialize: (message) => JSON.stringify(message),
      now: () => 1_000,
      uuid: () => t.uuid(),
      setTimeout: (fn, ms) => t.setTimeout(fn, ms),
      clearTimeout: (handle) => t.clearTimeout(handle),
      openInbox: (onReply) => t.openInbox(onReply),
    });
    await expect(core.request('t', {}, { timeoutMs: 20 })).rejects.toBeInstanceOf(
      RequestTimeoutError,
    );
    expect(t.liveTimers.size).toBe(0);
    await core.close();
  });

  it('releases a request whose publish is pending when close() runs', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore({
      publish: () => new Promise<void>(() => {}),
      subscribe: (topic, handler, options) => t.subscribe(topic, handler, options),
      serialize: (message) => JSON.stringify(message),
      now: () => 1_000,
      uuid: () => t.uuid(),
      setTimeout: (fn, ms) => t.setTimeout(fn, ms),
      clearTimeout: (handle) => t.clearTimeout(handle),
      openInbox: (onReply) => t.openInbox(onReply),
    });
    const request = core.request('t', {}, { timeoutMs: 60000 }).catch((error: unknown) => error);
    await flush();
    await core.close();
    expect(await request).toMatchObject({
      message: 'Broker disconnected before a reply was received',
    });
    expect(t.liveTimers.size).toBe(0);
  });

  it('resolves with a reply that arrives before its publish settles, dropping a later publish error', async () => {
    const t = new FakeTransport();
    let failPublish: ((error: Error) => void) | undefined;
    const core = new RequestReplyCore({
      publish: async (topic, message) => {
        if (!topic.startsWith('rr.req')) return t.publish(topic, message);
        // Hold this publish open, then deliver the request.
        const held = new Promise<void>((_, reject) => {
          failPublish = reject;
        });
        await t.deliver(topic, message);
        return held;
      },
      subscribe: (topic, handler, options) => t.subscribe(topic, handler, options),
      serialize: (message) => JSON.stringify(message),
      now: () => 1_000,
      uuid: () => t.uuid(),
      setTimeout: (fn, ms) => t.setTimeout(fn, ms),
      clearTimeout: (handle) => t.clearTimeout(handle),
      openInbox: (onReply) => t.openInbox(onReply),
    });
    await core.respond('t', () => 'pong');
    expect(await core.request('t', {}, { timeoutMs: 1000 })).toBe('pong');
    failPublish!(new Error('late publish failure'));
    await flush();
    await core.close();
  });

  it('rejects a request still acquiring its inbox when close() runs', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore({
      publish: (topic, message) => t.publish(topic, message),
      subscribe: (topic, handler, options) => t.subscribe(topic, handler, options),
      serialize: (message) => JSON.stringify(message),
      now: () => 1_000,
      uuid: () => t.uuid(),
      setTimeout: (fn, ms) => t.setTimeout(fn, ms),
      clearTimeout: (handle) => t.clearTimeout(handle),
      openInbox: () => new Promise<ReplyInbox>(() => {}),
    });
    const request = core.request('t', {}, { timeoutMs: 60000 }).catch((error: unknown) => error);
    await flush();
    await core.close({ retireBoundMs: 10 });
    expect(await request).toMatchObject({
      message: 'Broker disconnected before a reply was received',
    });
    // The rejected request's 60 s deadline was cleared with it, not left armed.
    expect(t.liveTimers.size).toBe(0);
  });

  it('discardInbox() drops the cached inbox so the next request opens a new one', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore(t);
    await core.respond('t', () => 'pong');
    expect(await core.request('t', {})).toBe('pong');
    expect(t.openInboxCalls).toBe(1);
    core.discardInbox();
    await flush();
    expect(t.unsubscribeCalls).toBe(1);
    expect(await core.request('t', {})).toBe('pong');
    expect(t.openInboxCalls).toBe(2);
    await core.close();
  });

  it('close() rejects in-flight requests and unsubscribes the inbox', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore(t);
    t.autoDeliver = false; // no responder will ever reply

    const pending = core.request('slow', {}, { timeoutMs: 60_000 });
    // Let the inbox subscription settle.
    await flush();
    await core.close();

    let caught: unknown;
    try {
      await pending;
    } catch (err) {
      caught = err;
    }
    expect((caught as Error).message).toContain('disconnected');
    expect(t.unsubscribeCalls).toBe(1);
  });

  it('ignores a delivered message that is not a request envelope', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore(t);
    let called = false;
    await core.respond('topic', () => {
      called = true;
      return 'ok';
    });

    await t.deliver('rr.req.topic', { not: 'an-envelope' });
    expect(called).toBe(false);
  });

  it('ignores an inbox message that is not a reply envelope', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore(t);
    t.autoDeliver = false;

    const pending = core.request('q', {}, { timeoutMs: 40 });
    await flush();
    // Deliver garbage to the inbox — must be ignored (no resolve).
    await t.deliver('rr.inbox.id-0', { garbage: true });

    let caught: unknown;
    try {
      await pending;
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RequestTimeoutError);
  });

  it('maps an ok:false reply with no error field to "unknown error"', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore(t);
    t.autoDeliver = false;

    const pending = core.request('u', {}, { timeoutMs: 1000 });
    await flush();
    await t.deliver('rr.inbox.id-0', { kind: 'rr-reply', correlationId: 'id-1', ok: false });

    let caught: unknown;
    try {
      await pending;
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RemoteHandlerError);
    expect((caught as RemoteHandlerError).remoteMessage).toBe('unknown error');
  });

  it('shares one inbox subscription across concurrent requests', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore(t);
    await core.respond('echo', (n) => n);

    const [a, b] = await Promise.all([
      core.request<number>('echo', 1),
      core.request<number>('echo', 2),
    ]);
    expect(a).toBe(1);
    expect(b).toBe(2);

    // Inbox topic subscribed once (plus the one responder subscription).
    const inboxSubs = t.subscribers.get('rr.inbox.id-0') ?? [];
    expect(inboxSubs.length).toBe(1);
    // And the seam itself was entered exactly once, not merely deduped downstream.
    expect(t.openInboxCalls).toBe(1);
  });

  it('publishes requests to the derived rr.req channel, never the caller topic', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore(t);

    await core.respond('user.lookup', () => 'ok');
    await core.request('user.lookup', { id: 1 });

    const requestPublish = t.published.find((p) => p.topic.startsWith('rr.req.'));
    expect(requestPublish?.topic).toBe('rr.req.user.lookup');
    // Nothing was ever published to the bare caller topic.
    expect(t.published.some((p) => p.topic === 'user.lookup')).toBe(false);
  });

  it('subscribes responders to the derived rr.req channel, never the caller topic', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore(t);

    await core.respond('user.lookup', () => 'ok');

    expect(t.subscribers.has('rr.req.user.lookup')).toBe(true);
    expect(t.subscribers.has('user.lookup')).toBe(false);
  });

  it('stamps the inbox address returned by openInbox as the request replyTo', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore(t);
    t.autoDeliver = false;

    const pending = core.request('q', { a: 1 }, { timeoutMs: 20 });
    await flush();

    const envelope = t.published[0]?.message as { replyTo?: string };
    // createTopicInbox minted rr.inbox.id-0; the envelope must carry exactly it.
    expect(envelope.replyTo).toBe('rr.inbox.id-0');

    await expect(pending).rejects.toBeInstanceOf(RequestTimeoutError);
  });

  it('opens the inbox with its own queue name so delivery is not load-balanced', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore(t);
    t.autoDeliver = false;

    const pending = core.request('q', {}, { timeoutMs: 20 });
    await flush();

    const inboxSub = t.subscribeOptions.find((s) => s.topic.startsWith('rr.inbox.'));
    expect(inboxSub?.queue).toBe(inboxSub?.topic);

    await expect(pending).rejects.toBeInstanceOf(RequestTimeoutError);
  });

  it('close() then a later request reopens the inbox rather than reusing a closed one', async () => {
    const t = new FakeTransport();
    const core = new RequestReplyCore(t);
    await core.respond('echo', (n) => n);

    await expect(core.request<number>('echo', 1)).resolves.toBe(1);
    await core.close();
    expect(t.unsubscribeCalls).toBe(1);

    // A second cycle must open a FRESH inbox (memo cleared by close()).
    await expect(core.request<number>('echo', 2)).resolves.toBe(2);
    expect(t.openInboxCalls).toBe(2);
  });

  it('closes an inbox whose open was still in flight when close() ran', async () => {
    // Disconnecting mid-open used to leave a live subscription nothing owned:
    // close() saw a null #inbox, and the open then resolved into it.
    const t = new FakeTransport();
    let releaseOpen: (() => void) | undefined;
    let inboxClosed = false;

    const core = new RequestReplyCore({
      publish: (topic, message) => t.publish(topic, message),
      subscribe: (topic, handler, options) => t.subscribe(topic, handler, options),
      serialize: (message) => JSON.stringify(message),
      now: () => 1_000,
      uuid: () => t.uuid(),
      setTimeout: (fn, ms) => t.setTimeout(fn, ms),
      clearTimeout: (handle) => t.clearTimeout(handle),
      openInbox: (): Promise<ReplyInbox> =>
        new Promise<ReplyInbox>((resolve) => {
          releaseOpen = (): void =>
            resolve({
              address: 'rr.inbox.pending',
              close: (): Promise<void> => {
                inboxClosed = true;
                return Promise.resolve();
              },
            });
        }),
    });

    const pending = core.request('t', {}, { timeoutMs: 50 }).catch(() => {});
    await flush();

    const closing = core.close();
    releaseOpen!();
    await closing;
    await pending;

    expect(inboxClosed).toBe(true);
  });

  it('reacquires the inbox when the one it waited on was retired before publishing', async () => {
    const t = new FakeTransport();
    const releases: Array<() => void> = [];
    const replies: Array<(message: unknown) => void> = [];
    const core: RequestReplyCore = new RequestReplyCore({
      publish: (topic, message) => t.publish(topic, message),
      subscribe: (topic, handler, options) => t.subscribe(topic, handler, options),
      serialize: (message) => JSON.stringify(message),
      now: () => 1_000,
      uuid: () => t.uuid(),
      setTimeout: (fn, ms) => t.setTimeout(fn, ms),
      clearTimeout: (handle) => t.clearTimeout(handle),
      openInbox: (onReply): Promise<ReplyInbox> => {
        replies.push(onReply);
        const address = `rr.inbox.${replies.length}`;
        return new Promise<ReplyInbox>((resolve) => {
          releases.push(() => resolve({ address, close: () => Promise.resolve() }));
        });
      },
    });
    t.autoDeliver = false;
    const pending = core.request('t', {}, { timeoutMs: 50 }).catch((error: unknown) => error);
    await flush();
    core.invalidateInbox(replies[0]!);
    releases[0]!();
    await flush();
    // Nothing was published to the retired inbox's address; a second open began.
    expect(t.published).toHaveLength(0);
    expect(releases).toHaveLength(2);
    releases[1]!();
    await flush();
    expect(t.published).toHaveLength(1);
    expect((t.published[0]!.message as { replyTo: string }).replyTo).toBe('rr.inbox.2');
    await core.close();
    await pending;
  });

  it('refuses a request after three inboxes in a row were retired before it could publish', async () => {
    const t = new FakeTransport();
    let opens = 0;
    const core: RequestReplyCore = new RequestReplyCore({
      publish: (topic, message) => t.publish(topic, message),
      subscribe: (topic, handler, options) => t.subscribe(topic, handler, options),
      serialize: (message) => JSON.stringify(message),
      now: () => 1_000,
      uuid: () => t.uuid(),
      setTimeout: (fn, ms) => t.setTimeout(fn, ms),
      clearTimeout: (handle) => t.clearTimeout(handle),
      openInbox: (onReply): Promise<ReplyInbox> => {
        opens++;
        // Retired as soon as it opens, before the request can use it.
        queueMicrotask(() => core.invalidateInbox(onReply));
        return new Promise<ReplyInbox>((resolve) =>
          setTimeout(
            () => resolve({ address: `rr.inbox.${opens}`, close: () => Promise.resolve() }),
            0,
          ),
        );
      },
    });
    await expect(core.request('t', {})).rejects.toThrow(
      'Reply inbox was retired before the request could be sent',
    );
    expect(opens).toBe(3);
    expect(t.published).toHaveLength(0);
    await core.close();
  });

  it('never leaves a reply deadline unhandled while publish is still pending', async () => {
    const t = new FakeTransport();
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', record);
    let releasePublish: ((error: Error) => void) | undefined;
    const core = new RequestReplyCore({
      publish: () =>
        new Promise<void>((_, reject) => {
          releasePublish = reject;
        }),
      subscribe: (topic, handler, options) => t.subscribe(topic, handler, options),
      serialize: (message) => JSON.stringify(message),
      now: () => 1_000,
      uuid: () => t.uuid(),
      setTimeout: (fn, ms) => t.setTimeout(fn, ms),
      clearTimeout: (handle) => t.clearTimeout(handle),
      openInbox: (onReply) => t.openInbox(onReply),
    });
    try {
      const request = core.request('t', {}, { timeoutMs: 5 }).catch((error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 30));
      // The whole-call deadline ends the request while publish is still pending.
      expect(await request).toBeInstanceOf(RequestTimeoutError);
      // The publish failing afterwards is observed, never unhandled.
      releasePublish!(new Error('publish bound'));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', record);
      await core.close();
    }
  });

  it('close() tolerates an in-flight open that ends up failing', async () => {
    // Nothing was allocated, so there is nothing to release — close() must
    // still resolve rather than surfacing the open's error to the caller.
    const t = new FakeTransport();
    let rejectOpen: ((reason: Error) => void) | undefined;

    const core = new RequestReplyCore({
      publish: (topic, message) => t.publish(topic, message),
      subscribe: (topic, handler, options) => t.subscribe(topic, handler, options),
      serialize: (message) => JSON.stringify(message),
      now: () => 1_000,
      uuid: () => t.uuid(),
      setTimeout: (fn, ms) => t.setTimeout(fn, ms),
      clearTimeout: (handle) => t.clearTimeout(handle),
      openInbox: (): Promise<ReplyInbox> =>
        new Promise<ReplyInbox>((_resolve, reject) => {
          rejectOpen = reject;
        }),
    });

    const pending = core.request('t', {}, { timeoutMs: 50 }).catch(() => {});
    await flush();

    const closing = core.close();
    rejectOpen!(new Error('broker down'));
    await expect(closing).resolves.toBeUndefined();
    await pending;
  });

  it('recovers when the first inbox subscribe fails', async () => {
    const transport = new FakeTransport();
    let failNext = true;
    const originalSubscribe = transport.subscribe.bind(transport);
    transport.subscribe = (topic: string, handler: Handler): Promise<ISubscription> => {
      if (failNext) {
        failNext = false;
        return Promise.reject(new Error('broker down'));
      }
      return originalSubscribe(topic, handler);
    };

    const core = new RequestReplyCore(transport);

    // First request fails while the broker is down.
    await expect(core.request('topic', { a: 1 })).rejects.toThrow('broker down');

    // The broker is back. A cached rejected inbox promise would make every
    // later request fail with the same stale error forever.
    await core.respond('topic', (msg) => ({ echo: msg }));
    await expect(core.request('topic', { a: 1 })).resolves.toEqual({ echo: { a: 1 } });
  });

  // B6: Exactly-once reply inbox under concurrent first requests and partial failure
  describe('B6: concurrent first requests and partial-failure retry', () => {
    it('two concurrent FIRST request() calls → openInbox called exactly once', async () => {
      const transport = new FakeTransport();
      const core = new RequestReplyCore(transport);

      // Responder echoes payload back
      await core.respond('topic', (msg) => msg);

      // Fire two concurrent requests before either resolves
      const [r1, r2] = await Promise.all([
        core.request('topic', { a: 1 }, { timeoutMs: 2000 }),
        core.request('topic', { b: 2 }, { timeoutMs: 2000 }),
      ]);

      // Both resolve (auto-deliver routes through responder → inbox)
      expect(r1).toEqual({ a: 1 });
      expect(r2).toEqual({ b: 2 });
      // openInbox called exactly once — no duplicate creation
      expect(transport.openInboxCalls).toBe(1);
    });

    it('admin create succeeds, transport open fails → not cached; next retries', async () => {
      const transport = new FakeTransport();
      let first = true;

      // First openInbox fails
      const origOpen = transport.openInbox.bind(transport);
      transport.openInbox = (onReply) => {
        if (first) {
          first = false;
          throw new Error('transport-unavailable');
        }
        return origOpen(onReply);
      };

      const core = new RequestReplyCore(transport);
      await core.respond('topic', (msg) => msg);

      // First request fails
      await expect(core.request('topic', { a: 1 }, { timeoutMs: 2000 })).rejects.toThrow(
        'transport-unavailable',
      );

      // Next request retries and succeeds (inbox was NOT cached on failure)
      await expect(core.request('topic', { a: 2 }, { timeoutMs: 2000 })).resolves.toEqual({
        a: 2,
      });
    });

    it('disconnect after successful open → close called once', async () => {
      const transport = new FakeTransport();
      const core = new RequestReplyCore(transport);

      await core.respond('topic', (msg) => msg);
      await core.request('topic', { a: 1 }, { timeoutMs: 2000 });
      expect(transport.openInboxCalls).toBe(1);

      // Close tears down inbox (unsubscribe = the respond subscription + inbox subscription)
      await core.close();
      // close() unsubscribes the inbox; at least 1 unsubscribe call
      expect(transport.unsubscribeCalls).toBeGreaterThanOrEqual(1);

      // Close is idempotent — should not throw
      await core.close();
    });
  });

  // B1: RPC settlement semantics
  describe('B1: RPC settlement semantics', () => {
    it('two concurrent requests receive out-of-order replies to correct request', async () => {
      // Two requests fire, but the reply for request #2 arrives before request #1.
      // Each reply must resolve the correct pending request.
      const t = new FakeTransport();
      t.autoDeliver = false;
      const core = new RequestReplyCore(t);

      // Start two requests; uuid sequence: id-0 (inbox), id-1 (corrA), id-2 (corrB)
      const pendingA = core.request('echo', 'A', { timeoutMs: 10000 });
      const pendingB = core.request('echo', 'B', { timeoutMs: 10000 });
      await flush();
      await flush();

      // Deliver reply for B first (correlationId id-2), then A (id-1)
      await t.deliver('rr.inbox.id-0', {
        kind: 'rr-reply',
        correlationId: 'id-2',
        ok: true,
        payload: 'B-reply',
      });
      await t.deliver('rr.inbox.id-0', {
        kind: 'rr-reply',
        correlationId: 'id-1',
        ok: true,
        payload: 'A-reply',
      });

      // Each request resolves with its own value
      const resultB = await pendingB;
      const resultA = await pendingA;
      expect(resultB).toBe('B-reply');
      expect(resultA).toBe('A-reply');
    });

    it('foreign correlation reply (no matching pending) is silently dropped', async () => {
      // A reply with a correlationId that matches no pending request must be
      // silently ignored — it must not resolve/reject any other pending request
      // or throw.
      const t = new FakeTransport();
      t.autoDeliver = false;
      const core = new RequestReplyCore(t);

      // One pending request; uuid sequence: id-0 (inbox), id-1 (corr)
      const pending = core.request('echo', 'A', { timeoutMs: 10000 });
      await flush();
      await flush();

      // Deliver a foreign reply (correlationId never created)
      await t.deliver('rr.inbox.id-0', {
        kind: 'rr-reply',
        correlationId: 'foreign-uuid',
        ok: true,
        payload: 'foreign',
      });

      // Deliver the real reply
      await t.deliver('rr.inbox.id-0', {
        kind: 'rr-reply',
        correlationId: 'id-1',
        ok: true,
        payload: 'A-ok',
      });

      await expect(pending).resolves.toBe('A-ok');
    });

    it('malformed reply on shared inbox is silently dropped', async () => {
      // A reply that is not a valid rr-reply envelope (e.g., missing kind) must
      // be silently ignored.
      const t = new FakeTransport();
      t.autoDeliver = false;
      const core = new RequestReplyCore(t);

      const pending = core.request('echo', 'A', { timeoutMs: 10000 });
      await flush();
      await flush();

      // Deliver malformed message (no kind field)
      await t.deliver('rr.inbox.id-0', { notAReply: true });
      // Deliver well-formed reply
      await t.deliver('rr.inbox.id-0', {
        kind: 'rr-reply',
        correlationId: 'id-1',
        ok: true,
        payload: 'A-ok',
      });

      await expect(pending).resolves.toBe('A-ok');
    });

    it('ok:false reply with error field rejects with RemoteHandlerError', async () => {
      const t = new FakeTransport();
      t.autoDeliver = false;
      const core = new RequestReplyCore(t);

      const pending = core.request('boom', 'A', { timeoutMs: 10000 });
      await flush();
      await flush();

      await t.deliver('rr.inbox.id-0', {
        kind: 'rr-reply',
        correlationId: 'id-1',
        ok: false,
        error: 'remote-explosion',
      });

      await expect(pending).rejects.toBeInstanceOf(RemoteHandlerError);
    });
  });

  // Finding 2: close/initialization race test
  // A request that is waiting for inbox initialization must be rejected immediately
  // when close() is called, not after the inbox opens.
  it('Finding 2: concurrent close during first request initialization rejects immediately', async () => {
    // This test fails under the reviewed code behavior where close() could
    // complete while inbox open is pending, leaving the request to proceed
    // with a now-dead inbox.
    let releaseOpen: (() => void) | undefined;
    let inboxClosed = false;
    let publishCalls = 0;
    const t = new FakeTransport();

    const core = new RequestReplyCore({
      publish: (topic, message) => {
        publishCalls++;
        return t.publish(topic, message);
      },
      subscribe: (topic, handler, options) => t.subscribe(topic, handler, options),
      serialize: (message) => JSON.stringify(message),
      now: () => 1_000,
      uuid: () => t.uuid(),
      setTimeout: (fn, ms) => t.setTimeout(fn, ms),
      clearTimeout: (handle) => t.clearTimeout(handle),
      openInbox: (): Promise<ReplyInbox> =>
        new Promise<ReplyInbox>((resolve) => {
          releaseOpen = (): void =>
            resolve({
              address: 'rr.inbox.pending-race',
              close: (): Promise<void> => {
                inboxClosed = true;
                return Promise.resolve();
              },
            });
        }),
    });

    // Start a request; it will wait for inbox open
    const requestPromise = core.request('test-topic', {}, { timeoutMs: 5000 }).then(
      (value) => ({ rejected: false, value }) as const,
      (err) => ({ rejected: true, error: err as Error }) as const,
    );

    // Let the request start waiting for inbox
    await flush();

    // Call close while inbox open is still pending
    const closePromise = core.close();

    // Release the inbox open after close was called
    releaseOpen!();

    // Both should complete
    const [requestResult] = await Promise.all([requestPromise, closePromise]);

    // Request must have been rejected due to close
    expect(requestResult.rejected).toBe(true);
    if (requestResult.rejected) {
      expect(requestResult.error.message).toContain('disconnected');
    }

    // Inbox must have been closed despite being opened after close() was called
    expect(inboxClosed).toBe(true);

    // No publish should have occurred because the request was rejected
    // (the generation check happens before publish)
    expect(publishCalls).toBe(0);
  });

  // Finding 2: race test with multiple concurrent requests
  it('Finding 2: multiple concurrent requests during close all reject', async () => {
    let resolveInbox: ((inbox: ReplyInbox) => void) | undefined;
    const t = new FakeTransport();

    const pendingInboxPromise = new Promise<ReplyInbox>((resolve) => {
      resolveInbox = resolve;
    });

    const core = new RequestReplyCore({
      publish: (topic, message) => t.publish(topic, message),
      subscribe: (topic, handler, options) => t.subscribe(topic, handler, options),
      serialize: (message) => JSON.stringify(message),
      now: () => 1_000,
      uuid: () => t.uuid(),
      setTimeout: (fn, ms) => t.setTimeout(fn, ms),
      clearTimeout: (handle) => t.clearTimeout(handle),
      openInbox: (): Promise<ReplyInbox> => pendingInboxPromise,
    });

    // Fire multiple concurrent requests - they all wait for the same inbox
    const req1 = core.request('test1', {}).catch((err) => ({
      rejected: true,
      error: err as Error,
    }));
    const req2 = core.request('test2', {}).catch((err) => ({
      rejected: true,
      error: err as Error,
    }));
    const req3 = core.request('test3', {}).catch((err) => ({
      rejected: true,
      error: err as Error,
    }));

    await flush();

    // Close while all are waiting for inbox
    const closePromise = core.close();

    // Resolve the inbox promise after close was called
    resolveInbox!({
      address: 'rr.inbox.test',
      close: (): Promise<void> => Promise.resolve(),
    });

    // Wait for close to complete
    await closePromise;

    // All requests should have been rejected due to close
    type Result = { rejected: true; error: Error };
    const results = (await Promise.all([req1, req2, req3])) as [Result, Result, Result];
    expect(results[0].rejected).toBe(true);
    expect(results[1].rejected).toBe(true);
    expect(results[2].rejected).toBe(true);
  });
});

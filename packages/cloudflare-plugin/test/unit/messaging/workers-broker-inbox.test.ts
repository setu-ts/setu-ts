/**
 * Request-reply inbox opens on the Workers broker.
 *
 * Each request runs its own inbox open until one is stored, so a request
 * never waits for another request's I/O. An open that finishes beside a
 * stored inbox closes its own and answers with the stored one; one that
 * finishes after `disconnect()` ran closes its own and refuses its request;
 * and only the stored inbox's drop rejects the requests waiting on it.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IDurableObjectNamespace } from '../../../src/bindings/facades.ts';
import type { FakeClientSocket } from '../../do-fakes.ts';
import { linkedPair } from '../../do-fakes.ts';
import { encodeReplyEnvelope, isRequestEnvelope } from '../../../src/messaging/message-envelope.ts';
import { WorkersBroker } from '../../../src/messaging/workers-broker.ts';
import { CloudflareUnsupportedError } from '../../../src/errors.ts';
import { FakeBrokerRuntime } from '../../messaging-fakes.ts';
import { FakeQueueProducer } from '../../fakes.ts';

/** Lets pending opens and publishes settle. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * A namespace whose inbox UPGRADES are gated per object, so the test settles
 * or fails each open by hand. Non-upgrade calls (reply deliveries) refuse:
 * the tests here hand replies straight to the broker's socket instead.
 */
class GatedInboxNamespace {
  readonly gates = new Map<string, PromiseWithResolvers<Response>>();
  /** The client socket each object name was opened with, so tests can close or read them. */
  readonly sockets = new Map<string, FakeClientSocket>();
  /** When set, the next open rejects with this error instead of gating. */
  failWith: Error | undefined;

  namespace(): IDurableObjectNamespace {
    return {
      idFromName: (name: string): unknown => name,
      get: (id: unknown): { fetch: (input: Request | string) => Promise<Response> } => {
        const name = String(id);
        return {
          fetch: (_input: Request | string): Promise<Response> => this.#fetch(name),
        };
      },
    } as unknown as IDurableObjectNamespace;
  }

  #fetch(name: string): Promise<Response> {
    if (this.failWith !== undefined) {
      const error = this.failWith;
      this.failWith = undefined;
      return Promise.reject(error);
    }
    let gate = this.gates.get(name);
    if (gate === undefined) {
      gate = Promise.withResolvers<Response>();
      this.gates.set(name, gate);
    }
    return gate.promise;
  }

  /** Settles every pending open with a working inbox socket. */
  openAll(): void {
    for (const [name, gate] of this.gates) {
      this.openOne(name, gate);
    }
    this.gates.clear();
  }

  /** Settles every pending open except the earliest one, which stays pending. */
  openAllButFirst(): void {
    let first = true;
    for (const [name, gate] of [...this.gates]) {
      if (first) {
        first = false;
        this.gates.delete(name);
        continue;
      }
      this.openOne(name, gate);
    }
  }

  /** Settles one pending open with a working inbox socket. */
  private openOne(name: string, gate: PromiseWithResolvers<Response>): void {
    const { client, server } = linkedPair();
    this.sockets.set(name, client);
    client.onSend = (message): void => {
      server.sent.push(message);
    };
    gate.resolve({ status: 101, webSocket: client } as unknown as Response);
  }

  /** Fails every pending open with the given error. */
  failAll(error: Error): void {
    for (const gate of this.gates.values()) gate.reject(error);
    this.gates.clear();
  }

  /** The socket of the inbox at `address`, the way a reply is routed to it. */
  socketAt(address: string): FakeClientSocket | undefined {
    return this.sockets.get(address);
  }
}

/** Delivers one reply envelope to the inbox socket the request named. */
function deliverReply(
  sockets: Map<string, FakeClientSocket>,
  address: string,
  correlationId: string,
  payload: unknown,
): void {
  const socket = sockets.get(address);
  if (socket === undefined) throw new Error(`no socket for ${address}`);
  socket.receive(JSON.stringify(encodeReplyEnvelope(correlationId, { ok: true, payload })));
}

/** The request envelopes the producer accepted, in publish order. */
function sentRequests(producer: FakeQueueProducer): { correlationId: string; replyTo: string }[] {
  return producer.sends.map((send) => {
    if (!isRequestEnvelope(send.body)) throw new Error('not a request envelope');
    return { correlationId: send.body.correlationId, replyTo: send.body.replyTo };
  });
}

describe('brokered request-reply inbox opens', () => {
  it('two requests opening at once share the stored inbox, and both get their replies', async () => {
    const producer = new FakeQueueProducer();
    const runtime = new FakeBrokerRuntime();
    const gated = new GatedInboxNamespace();
    const broker = new WorkersBroker(producer, runtime, {
      replyInbox: { namespace: gated.namespace(), binding: 'REPLY_INBOX' },
    });

    const first = broker.request<number, number>('sum', 1);
    const second = broker.request<number, number>('sum', 2);
    await flush();

    // Two opens ran; neither request could settle before its open was settled.
    expect(gated.gates.size).toBe(2);
    gated.openAll();
    await flush();

    const sent = sentRequests(producer);
    expect(sent.length).toBe(2);
    // Both publish to the address of the STORED inbox.
    expect(sent[0]!.replyTo).toBe(sent[1]!.replyTo);

    // One socket stays open, the other was released.
    const open = [...gated.sockets.values()].filter((socket) => !socket.closed);
    const closed = [...gated.sockets.values()].filter((socket) => socket.closed);
    expect(open.length).toBe(1);
    expect(closed.length).toBe(1);
    expect(gated.socketAt(sent[0]!.replyTo)).toBe(open[0]);

    for (const entry of sent) {
      deliverReply(gated.sockets, entry.replyTo, entry.correlationId, 42);
    }
    expect(await first).toBe(42);
    expect(await second).toBe(42);
    expect(open[0]!.closed).toBe(false);
  });

  it('an open that never settles does not hold a later request', async () => {
    const producer = new FakeQueueProducer();
    const runtime = new FakeBrokerRuntime();
    const gated = new GatedInboxNamespace();
    const broker = new WorkersBroker(producer, runtime, {
      replyInbox: { namespace: gated.namespace(), binding: 'REPLY_INBOX' },
    });

    // The first request's open never settles; it holds nothing of its own.
    void broker.request<number, number>('sum', 1);
    await flush();
    expect(gated.gates.size).toBe(1);

    const later = broker.request<number, number>('sum', 2);
    await flush();
    expect(gated.gates.size).toBe(2);

    gated.openAllButFirst();
    await flush();

    const sent = sentRequests(producer);
    expect(sent.length).toBe(1); // only the later request published
    deliverReply(gated.sockets, sent[0]!.replyTo, sent[0]!.correlationId, 7);
    expect(await later).toBe(7);
    expect(gated.socketAt(sent[0]!.replyTo)!.closed).toBe(false);

    // The hung open never produced a socket; the later request's inbox is
    // open and served it.
    const pending = [...gated.sockets.values()].filter((socket) => !socket.closed);
    expect(pending.length).toBe(1);
    expect(pending[0]).toBe(gated.socketAt(sent[0]!.replyTo));
  });

  it('an open that fails refuses its own request and does not affect the other', async () => {
    const producer = new FakeQueueProducer();
    const runtime = new FakeBrokerRuntime();
    const gated = new GatedInboxNamespace();
    const broker = new WorkersBroker(producer, runtime, {
      replyInbox: { namespace: gated.namespace(), binding: 'REPLY_INBOX' },
    });

    const failing = broker.request<number, number>('sum', 1);
    await flush();
    expect(gated.gates.size).toBe(1);
    gated.failAll(new Error('upgrade refused'));
    await expect(failing).rejects.toThrow('upgrade refused');

    // The next request opens fresh and works.
    const next = broker.request<number, number>('sum', 2);
    await flush();
    gated.openAll();
    await flush();
    const sent = sentRequests(producer);
    expect(sent.length).toBe(1);
    deliverReply(gated.sockets, sent[0]!.replyTo, sent[0]!.correlationId, 3);
    expect(await next).toBe(3);
  });

  it('a disconnect during an open closes that inbox and refuses its request', async () => {
    const producer = new FakeQueueProducer();
    const runtime = new FakeBrokerRuntime();
    const gated = new GatedInboxNamespace();
    const broker = new WorkersBroker(producer, runtime, {
      replyInbox: { namespace: gated.namespace(), binding: 'REPLY_INBOX' },
    });

    const pending = broker.request<number, number>('sum', 1);
    await flush();
    expect(gated.gates.size).toBe(1);

    const closing = broker.disconnect();
    gated.openAll();
    const refused = expect(pending).rejects.toThrow(
      'The Cloudflare message broker disconnected before a reply was received.',
    );
    await Promise.all([closing, flush(), refused]);

    for (const socket of gated.sockets.values()) expect(socket.closed).toBe(true);
    expect(producer.sends.length).toBe(0);
  });

  it('the closing of an unused inbox rejects nobody', async () => {
    const producer = new FakeQueueProducer();
    const runtime = new FakeBrokerRuntime();
    const gated = new GatedInboxNamespace();
    const broker = new WorkersBroker(producer, runtime, {
      replyInbox: { namespace: gated.namespace(), binding: 'REPLY_INBOX' },
    });

    const first = broker.request<number, number>('sum', 1);
    const second = broker.request<number, number>('sum', 2);
    await flush();
    gated.openAll();
    await flush();

    const sent = sentRequests(producer);
    const stored = gated.socketAt(sent[0]!.replyTo);
    const unused = [...gated.sockets.values()].find((socket) => socket !== stored);
    if (unused === undefined) throw new Error('no unused inbox found');
    unused.fire('close', { data: '' });
    await flush();

    // Both requests still stand, and both settle through the stored socket.
    for (const [index, entry] of sent.entries()) {
      deliverReply(gated.sockets, entry.replyTo, entry.correlationId, index + 1);
    }
    expect(await first).toBe(1);
    expect(await second).toBe(2);
  });

  it('the stored inbox closing rejects the requests waiting on it', async () => {
    const producer = new FakeQueueProducer();
    const runtime = new FakeBrokerRuntime();
    const gated = new GatedInboxNamespace();
    const broker = new WorkersBroker(producer, runtime, {
      replyInbox: { namespace: gated.namespace(), binding: 'REPLY_INBOX' },
    });

    const first = broker.request<number, number>('sum', 1, { timeoutMs: 60_000 });
    const second = broker.request<number, number>('sum', 2, { timeoutMs: 60_000 });
    await flush();
    gated.openAll();
    await flush();

    const sent = sentRequests(producer);
    const stored = gated.socketAt(sent[0]!.replyTo)!;
    stored.fire('close', { data: '' });
    const firstRejected = expect(first).rejects.toThrow(
      'The Cloudflare reply inbox closed before a reply was received.',
    );
    const secondRejected = expect(second).rejects.toThrow(
      'The Cloudflare reply inbox closed before a reply was received.',
    );
    await flush();
    await firstRejected;
    await secondRejected;

    // A later request opens a fresh inbox and works.
    const next = broker.request<number, number>('sum', 3);
    await flush();
    expect(gated.gates.size).toBe(1);
    gated.openAll();
    await flush();
    const resent = sentRequests(producer);
    const last = resent[resent.length - 1]!;
    deliverReply(gated.sockets, last.replyTo, last.correlationId, 3);
    expect(await next).toBe(3);
  });

  it('without the rpc arm, request refuses as before', async () => {
    const broker = new WorkersBroker(new FakeQueueProducer(), new FakeBrokerRuntime());
    await expect(broker.request('sum', 1)).rejects.toThrow(CloudflareUnsupportedError);
  });
});

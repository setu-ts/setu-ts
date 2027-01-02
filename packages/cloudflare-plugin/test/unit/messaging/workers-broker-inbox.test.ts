import { describe, expect, it, vi } from 'vitest';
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

  /** Settles one pending open with a working inbox socket. */
  private openOne(name: string, gate: PromiseWithResolvers<Response>): void {
    const { client } = linkedPair();
    this.sockets.set(name, client);
    gate.resolve({ status: 101, webSocket: client } as unknown as Response);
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

function fixture(producer = new FakeQueueProducer()) {
  const runtime = new FakeBrokerRuntime();
  const gated = new GatedInboxNamespace();
  const broker = new WorkersBroker(producer, runtime, {
    replyInbox: { namespace: gated.namespace(), binding: 'REPLY_INBOX' },
  });
  return { broker, producer, runtime, gated };
}

describe('brokered request-reply inboxes', () => {
  it('gives simultaneous calls distinct inboxes and closes each after its reply', async () => {
    const { broker, producer, runtime, gated } = fixture();

    const first = broker.request<number, number>('sum', 1);
    const second = broker.request<number, number>('sum', 2);
    expect(gated.gates.size).toBe(2);
    gated.openAll();
    await flush();

    const [one, two] = sentRequests(producer);
    expect(one!.replyTo).not.toBe(two!.replyTo);
    expect(runtime.outstandingTimers).toBe(2);
    deliverReply(gated.sockets, one!.replyTo, one!.correlationId, 10);
    expect(await first).toBe(10);
    expect(gated.socketAt(one!.replyTo)?.closed).toBe(true);
    expect(gated.socketAt(two!.replyTo)?.closed).toBe(false);
    expect(runtime.outstandingTimers).toBe(1);

    deliverReply(gated.sockets, two!.replyTo, two!.correlationId, 20);
    expect(await second).toBe(20);
    expect(gated.socketAt(two!.replyTo)?.closed).toBe(true);
    expect(runtime.outstandingTimers).toBe(0);
  });

  it('lets a later request finish while an earlier inbox is still opening', async () => {
    const { broker, producer, gated } = fixture();
    const first = broker.request('sum', 1);
    const [held] = gated.gates;
    gated.gates.delete(held![0]);
    const later = broker.request('sum', 2);
    gated.openAll();
    await flush();

    const [sent] = sentRequests(producer);
    expect(producer.sends).toHaveLength(1);
    deliverReply(gated.sockets, sent!.replyTo, sent!.correlationId, 7);
    expect(await later).toBe(7);
    expect(gated.socketAt(sent!.replyTo)?.closed).toBe(true);

    const failed = expect(first).rejects.toThrow('upgrade refused');
    held![1].reject(new Error('upgrade refused'));
    await failed;
  });

  it('a disconnect during an open closes that inbox and refuses its request', async () => {
    const { broker, producer, gated } = fixture();
    const pending = broker.request('sum', 1);
    const refused = expect(pending).rejects.toThrow(
      'The Cloudflare message broker disconnected before a reply was received.',
    );
    expect(gated.gates.size).toBe(1);

    await broker.disconnect();
    gated.openAll();
    await refused;

    expect([...gated.sockets.values()].map((socket) => socket.closed)).toEqual([true]);
    expect(producer.sends).toHaveLength(0);
  });

  it.each(['close', 'error'] as const)('a socket %s rejects only its own call', async (event) => {
    const { broker, producer, runtime, gated } = fixture();
    const first = broker.request('sum', 1);
    const second = broker.request('sum', 2);
    const refused = expect(first).rejects.toThrow(
      'The Cloudflare reply inbox closed before a reply was received.',
    );
    void second.catch(() => undefined);
    gated.openAll();
    await flush();

    const [one, two] = sentRequests(producer);
    gated.socketAt(one!.replyTo)!.fire(event, { data: '' });
    await refused;
    expect(gated.socketAt(one!.replyTo)?.closed).toBe(true);
    expect(gated.socketAt(two!.replyTo)?.closed).toBe(false);
    expect(runtime.outstandingTimers).toBe(1);
    deliverReply(gated.sockets, two!.replyTo, two!.correlationId, 2);
    expect(await second).toBe(2);
  });

  it('rejects waiting calls from disconnect and lets a later call succeed', async () => {
    const { broker, producer, gated, runtime } = fixture();
    const first = broker.request('sum', 1);
    const second = broker.request('sum', 2);
    const refused = [first, second].map((call) =>
      expect(call).rejects.toThrow(
        'The Cloudflare message broker disconnected before a reply was received.',
      ),
    );
    gated.openAll();
    await flush();

    const closing = broker.disconnect();
    expect([...gated.sockets.values()].map((socket) => socket.closed)).toEqual([false, false]);
    expect(runtime.outstandingTimers).toBe(2);

    const next = broker.request('sum', 3);
    gated.openAll();
    await closing;
    await Promise.all(refused);
    expect(runtime.outstandingTimers).toBe(1);
    expect([...gated.sockets.values()].map((socket) => socket.closed)).toEqual([true, true, false]);
    const [, , last] = sentRequests(producer);
    deliverReply(gated.sockets, last!.replyTo, last!.correlationId, 3);
    expect(await next).toBe(3);
  });

  it('times out while opening the inbox and closes an inbox that opens later', async () => {
    const { broker, producer, gated, runtime } = fixture();
    const pending = broker.request('sum', 1, { timeoutMs: 500 });
    const outcome = pending.catch((error: unknown) => error);

    try {
      expect(runtime.outstandingTimers).toBe(1);
      runtime.fire(0);
      expect(await outcome).toMatchObject({ message: expect.stringContaining('within 500ms') });
      expect(runtime.outstandingTimers).toBe(0);
    } finally {
      gated.openAll();
      await flush();
      await broker.disconnect();
    }

    expect([...gated.sockets.values()].map((socket) => socket.closed)).toEqual([true]);
    expect(producer.sends).toHaveLength(0);
  });

  it('closes after timeout while the queue send is still pending', async () => {
    const producer = new FakeQueueProducer();
    const blocked = Promise.withResolvers<void>();
    vi.spyOn(producer, 'send').mockReturnValue(blocked.promise);
    const { broker, gated, runtime } = fixture(producer);
    const refused = expect(broker.request('sum', 1, { timeoutMs: 500 })).rejects.toThrow(
      'within 500ms',
    );
    gated.openAll();
    await flush();

    runtime.fire(0);
    try {
      await flush();
      expect([...gated.sockets.values()].map((socket) => socket.closed)).toEqual([true]);
      expect(runtime.outstandingTimers).toBe(0);
    } finally {
      blocked.resolve();
      await refused;
    }
  });

  it('closes after a reply arrives while the send is still settling', async () => {
    const producer = new FakeQueueProducer();
    const send = producer.send.bind(producer);
    const blocked = Promise.withResolvers<void>();
    vi.spyOn(producer, 'send').mockImplementation(async (body, options) => {
      await send(body, options);
      await blocked.promise;
    });
    const { broker, gated, runtime } = fixture(producer);
    const pending = broker.request('sum', 1);
    gated.openAll();
    await flush();

    const [sent] = sentRequests(producer);
    deliverReply(gated.sockets, sent!.replyTo, sent!.correlationId, 1);
    try {
      await flush();
      expect(gated.socketAt(sent!.replyTo)?.closed).toBe(true);
      expect(runtime.outstandingTimers).toBe(0);
    } finally {
      blocked.resolve();
      expect(await pending).toBe(1);
    }
  });

  it('closes and clears the reply timer when the send fails', async () => {
    const producer = new FakeQueueProducer();
    const failure = new Error('send failed');
    vi.spyOn(producer, 'send').mockRejectedValue(failure);
    const { broker, gated, runtime } = fixture(producer);
    const refused = expect(broker.request('sum', 1)).rejects.toBe(failure);
    gated.openAll();

    await refused;
    expect([...gated.sockets.values()].map((socket) => socket.closed)).toEqual([true]);
    expect(runtime.outstandingTimers).toBe(0);
  });

  it('keeps the reply when closing the inbox throws', async () => {
    const { broker, producer, gated } = fixture();
    const pending = broker.request('sum', 1);
    gated.openAll();
    await flush();

    const [sent] = sentRequests(producer);
    const close = vi.spyOn(gated.socketAt(sent!.replyTo)!, 'close').mockImplementation(() => {
      throw new Error('close failed');
    });
    deliverReply(gated.sockets, sent!.replyTo, sent!.correlationId, 1);

    expect(await pending).toBe(1);
    expect(close).toHaveBeenCalledOnce();
  });

  it('without the rpc arm, request refuses', async () => {
    const broker = new WorkersBroker(new FakeQueueProducer(), new FakeBrokerRuntime());
    await expect(broker.request('sum', 1)).rejects.toThrow(CloudflareUnsupportedError);
  });
});

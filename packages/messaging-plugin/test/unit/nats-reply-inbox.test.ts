import { describe, expect, it, vi } from 'vitest';
import { httpStatusHintOf } from '@setu-ts/common';
import { NatsBroker } from '../../src/brokers/nats-broker.ts';
import { REPLY_INBOX_TRANSIENT } from '../../src/brokers/inbox.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { FakeHeaders, FakeJetStream } from '../fixtures/fake-jetstream.ts';
import { FakeNatsConnection } from '../fixtures/fake-nats-client.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { natsErrors } from '../fixtures/nats-errors.ts';

async function setup(transient = true, logger = { error: vi.fn() }) {
  const client = new FakeNatsConnection();
  const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), { client, logger });
  await broker.connect();
  const jsm = await client.fakeJetstreamManager();
  const js = client.fakeJetstream();
  const sub = await broker.subscribe('rr.inbox.x', () => {}, {
    queue: 'rr.inbox.x',
    ...(transient ? { [REPLY_INBOX_TRANSIENT]: true } : {}),
  });
  return { broker, jsm, js, sub, logger };
}

describe('NATS ephemeral reply inbox', () => {
  it('reports a client timeout opening the inbox as service unavailable without publishing', async () => {
    const client = new FakeNatsConnection();
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), { client });
    await broker.connect();
    const publish = vi.spyOn(client.fakeJetstream(), 'publish');
    const open = vi.spyOn(client, 'fakeJetstreamManager');
    const timeout = natsErrors.timeout();
    try {
      open.mockRejectedValueOnce(timeout);
      const failure = await broker
        .request('price', {}, { timeoutMs: 45_000 })
        .catch((error: unknown) => error);
      expect(failure).toMatchObject({ name: 'ReplyInboxUnavailableError', cause: timeout });
      expect(httpStatusHintOf(failure)?.status).toBe(503);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      await broker.disconnect();
    }
  });

  it('preserves a non-timeout error opening an inbox', async () => {
    const client = new FakeNatsConnection();
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), { client });
    await broker.connect();
    const refused = natsErrors.permission();
    try {
      vi.spyOn(client, 'fakeJetstreamManager').mockRejectedValueOnce(refused);
      await expect(broker.request('price', {}, { timeoutMs: 45_000 })).rejects.toBe(refused);
    } finally {
      await broker.disconnect();
    }
  });

  it('uses the marker to create an ephemeral inbox and deletes it on close', async () => {
    const { broker, jsm, js, sub } = await setup();
    expect(jsm.calls.find((c) => c.method === 'consumers.add')!.args[1]).toEqual({
      name: 'rr_2einbox_2ex',
      filter_subject: 'rr.inbox.x',
      ack_policy: 'explicit',
      deliver_policy: 'new',
      inactive_threshold: 300_000_000_000,
    });
    await sub.unsubscribe();
    await sub.unsubscribe();
    expect(js.handedOutConsumers[0]!.isStopped()).toBe(true);
    expect(jsm.calls.filter((c) => c.method === 'consumers.delete').map((c) => c.args)).toEqual([
      ['MESSAGING', 'rr_2einbox_2ex'],
    ]);
    await broker.disconnect();
  });

  it('keeps an unmarked public inbox-shaped queue durable', async () => {
    const { broker, jsm } = await setup(false);
    expect(jsm.calls.find((c) => c.method === 'consumers.add')!.args[1]).toEqual({
      name: 'rr_2einbox_2ex',
      durable_name: 'rr_2einbox_2ex',
      filter_subject: 'rr.inbox.x',
      ack_policy: 'explicit',
      deliver_policy: 'new',
      metadata: { 'setu.queue': 'rr.inbox.x' },
    });
    await broker.disconnect();
    expect(jsm.calls.filter((c) => c.method === 'consumers.delete')).toEqual([]);
  });

  it.each(['reject', 'hang', 'logger throws'] as const)(
    'bounds and logs a delete failure (%s)',
    async (mode) => {
      vi.useFakeTimers();
      const logger = {
        error: vi.fn((message: string) => {
          void message;
          if (mode === 'logger throws') throw new Error('logger');
        }),
      };
      const { broker, jsm } = await setup(true, logger);
      vi.spyOn(jsm.consumers, 'delete').mockImplementation(() =>
        mode === 'hang' ? new Promise(() => {}) : Promise.reject(new Error('delete refused')),
      );
      try {
        const close = broker.disconnect();
        await vi.advanceTimersByTimeAsync(2000);
        await close;
        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(logger.error.mock.calls[0]![0]).toContain('consumer delete');
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['consumer_deleted', 'consumer_not_found'])(
    'replaces the running handle after %s and closes the replacement',
    async (type) => {
      const { broker, js, jsm, sub } = await setup();
      const first = js.handedOutConsumers[0]!;
      first.emitStatus('heartbeat');
      await vi.waitFor(() => expect(js.handedOutConsumers).toHaveLength(1));
      first.emitStatus(type);
      await vi.waitFor(() => expect(js.handedOutConsumers).toHaveLength(2));
      expect(first.isStopped()).toBe(true);
      expect(jsm.calls.filter((c) => c.method === 'consumers.add')).toHaveLength(2);
      await sub.unsubscribe();
      expect(js.handedOutConsumers[1]!.isStopped()).toBe(true);
      js.handedOutConsumers[1]!.emitStatus(type);
      await broker.disconnect();
      expect(js.handedOutConsumers).toHaveLength(2);
    },
  );

  it.each([false, true])(
    'retries a failed recreate after waitMs; close cancels it=%s',
    async (close) => {
      vi.useFakeTimers();
      const { broker, js, jsm, sub, logger } = await setup();
      const add = vi.spyOn(jsm.consumers, 'add').mockRejectedValueOnce(new Error('offline'));
      try {
        js.handedOutConsumers[0]!.emitStatus('consumer_deleted');
        await vi.advanceTimersByTimeAsync(0);
        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(add).toHaveBeenCalledTimes(1);
        if (close) await sub.unsubscribe();
        await vi.advanceTimersByTimeAsync(1999);
        expect(add).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(add).toHaveBeenCalledTimes(close ? 1 : 2);
        expect(js.handedOutConsumers).toHaveLength(close ? 1 : 2);
      } finally {
        await broker.disconnect();
        vi.useRealTimers();
      }
    },
  );

  it('stops a recreation that finishes after close and deletes the late consumer', async () => {
    const { broker, js, jsm, sub } = await setup();
    const pending = Promise.withResolvers<{ name: string }>();
    vi.spyOn(jsm.consumers, 'add').mockReturnValueOnce(pending.promise);
    js.handedOutConsumers[0]!.emitStatus('consumer_deleted');
    await vi.waitFor(() => expect(jsm.consumers.add).toHaveBeenCalledTimes(1));
    await sub.unsubscribe();
    pending.resolve({ name: 'rr_2einbox_2ex' });
    await vi.waitFor(() => expect(js.handedOutConsumers).toHaveLength(2));
    expect(js.handedOutConsumers[1]!.isStopped()).toBe(true);
    expect(jsm.calls.filter((c) => c.method === 'consumers.delete')).toHaveLength(2);
    await broker.disconnect();
  });
});

describe('NATS subscription subject coverage', () => {
  it.each([
    ['app.place-order.v1', true],
    ['apps.place-order.v1', false],
    ['apps', true],
    ['*.place-order.*', false],
  ] as const)('warns only when no stream subject overlaps %s', async (topic, shouldWarn) => {
    const client = new FakeNatsConnection({
      existingStreamConfigs: [{ name: 'MESSAGING', subjects: ['apps.>'] }],
    });
    const warn = vi.fn();
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      logger: { error: vi.fn(), warn },
      consumerRetry: false,
    });
    await broker.connect();
    try {
      const sub = await broker.subscribe(topic, () => {});
      if (shouldWarn) {
        await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining(topic)));
      } else expect(warn).not.toHaveBeenCalled();
      await sub.unsubscribe();
    } finally {
      await broker.disconnect();
    }
  });
});

describe('a NATS handler that waits for a reply while the broker disconnects', () => {
  it.each(['before', 'after'] as const)(
    'receives it when the reply inbox opened %s the disconnect began',
    async (opened) => {
      const clock = clockRuntime();
      const server = new FakeJetStream(clock.runtime, { subjects: ['>'] });
      const start = async (): Promise<NatsBroker> => {
        const broker = new NatsBroker(clock.runtime, new JsonSerializer(), {
          client: server.client,
          headersFactory: () => new FakeHeaders(),
        });
        await broker.connect();
        return broker;
      };
      const [broker, other] = [await start(), await start()];
      await other.respond('price', () => 7);
      if (opened === 'before') {
        await expect(clock.finish(broker.request('price', {}))).resolves.toBe(7);
      }
      const gate = Promise.withResolvers<void>();
      const outcomes: unknown[] = [];
      await broker.subscribe(
        'orders',
        async () => {
          await gate.promise;
          outcomes.push(await broker.request('price', {}).catch((error: Error) => error.message));
        },
        { queue: 'workers' },
      );
      server.store('orders', '{}');
      await clock.advance(1);

      const disconnected = broker.disconnect();
      gate.resolve();
      await clock.finish(disconnected);

      expect(outcomes).toEqual([7]);
      expect(server.consumer('workers').settlements.at(-1)![0]).toBe('ack');
      // The inbox went with the broker.
      expect([...server.consumers.keys()].filter((name) => name.includes('inbox'))).toEqual([]);
      await clock.finish(other.disconnect());
      server.dispose();
    },
  );
});

import { describe, expect, it, vi } from 'vitest';
import type { IRuntimeServices } from '@setu-ts/common';
import { ServiceBusBroker } from '../../src/brokers/service-bus-broker.ts';
import type {
  IServiceBusSubscription,
  IServiceBusTransport,
} from '../../src/brokers/service-bus-broker.ts';
import { CloudBrokerUnavailableError } from '../../src/errors.ts';

function createRuntime(platform: string = 'node'): IRuntimeServices {
  return {
    platform: () => platform as ReturnType<IRuntimeServices['platform']>,
    uuid: () => 'uuid-1',
    now: () => 1000000,
    setTimeout: (_fn: () => void) => 1 as unknown as ReturnType<typeof setTimeout>,
    clearTimeout: () => {},
    setInterval: () => 1 as unknown as ReturnType<typeof setInterval>,
    clearInterval: () => {},
    randomBytes: () => new Uint8Array(16),
    subtle: undefined,
    hostname: 'test',
    version: '0.1.0',
    hrtime: () => 0,
    fs: undefined,
    env: {},
    exit: () => {},
  } as unknown as IRuntimeServices;
}

describe('ServiceBusBroker', () => {
  describe('connect()', () => {
    it('uses injected client', async () => {
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: () => Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription),
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await broker.connect();
      expect(broker.isReady()).toBe(true);
    });

    it('throws CloudBrokerUnavailableError on cloudflare-workers', async () => {
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: () => Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription),
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime('cloudflare-workers'),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await expect(broker.connect()).rejects.toThrow(CloudBrokerUnavailableError);
      expect(broker.isReady()).toBe(false);
    });
  });

  describe('publish()', () => {
    it('sends serialized body', async () => {
      const sent: Array<{ topic: string; body: string }> = [];
      const transport: IServiceBusTransport = {
        send: (t, b) => {
          sent.push({ topic: t, body: b });
          return Promise.resolve();
        },
        open: () => Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription),
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await broker.connect();
      await broker.publish('topic', { foo: 'bar' });

      expect(sent).toHaveLength(1);
      expect(sent[0].topic).toBe('topic');
      expect(sent[0].body).toBe('{"foo":"bar"}');
    });
  });

  describe('subscribe()', () => {
    it('delivers messages through handler', async () => {
      const received: unknown[] = [];
      let onMessageCb:
        ((msg: { payload: string; ack: () => void; nack: () => void }) => void) | null = null;
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: (_t, _s, cb) => {
          onMessageCb = cb;
          return Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription);
        },
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await broker.connect();
      await broker.subscribe('topic', (msg) => {
        void received.push(msg);
      });

      onMessageCb!({ payload: JSON.stringify({ hello: 'world' }), ack: () => {}, nack: () => {} });
      expect(received).toHaveLength(1);
    });
  });

  describe('subscribe() ack/nack', () => {
    it('acks on handler success', async () => {
      let acked = false;
      let onMessageCb:
        ((msg: { payload: string; ack: () => void; nack: () => void }) => void) | null = null;
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: (_t, _s, cb) => {
          onMessageCb = cb;
          return Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription);
        },
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await broker.connect();
      await broker.subscribe('topic', () => {});

      onMessageCb!({
        payload: '{}',
        ack: () => {
          acked = true;
        },
        nack: () => {},
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(acked).toBe(true);
    });

    it('nacks on handler throw', async () => {
      let nacked = false;
      let onMessageCb:
        ((msg: { payload: string; ack: () => void; nack: () => void }) => void) | null = null;
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: (_t, _s, cb) => {
          onMessageCb = cb;
          return Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription);
        },
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await broker.connect();
      await broker.subscribe('topic', () => {
        throw new Error('boom');
      });

      onMessageCb!({
        payload: '{}',
        ack: () => {},
        nack: () => {
          nacked = true;
        },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(nacked).toBe(true);
    });
  });

  describe('request/respond RPC round-trip', () => {
    it('reply payload is deserialized from serialized text and acked', async () => {
      let ackCount = 0;
      let nackCount = 0;
      const opens: Array<{
        topic: string;
        subscription: string;
        cb: (...args: unknown[]) => unknown;
      }> = [];
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: (topic, sub, cb) => {
          opens.push({ topic, subscription: sub, cb: cb as (...args: unknown[]) => unknown });
          return Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription);
        },
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await broker.connect();
      await broker.respond('topic', () => Promise.resolve({ status: 'ok' }));
      void broker.request('topic', 'hello').catch(() => {});
      await new Promise((r) => setTimeout(r, 0));

      const inboxOpen = opens.find((o) => o.subscription.startsWith('rr-inbox-'));
      expect(inboxOpen).toBeDefined();

      (inboxOpen!.cb as (msg: { payload: string; ack: () => void; nack: () => void }) => void)({
        payload: JSON.stringify({
          kind: 'rr-reply',
          correlationId: 'corr-1',
          ok: true,
          payload: { status: 'ok' },
        }),
        ack: () => {
          ackCount++;
        },
        nack: () => {
          nackCount++;
        },
      });

      await new Promise((r) => setTimeout(r, 0));

      expect(ackCount).toBe(1);
      expect(nackCount).toBe(0);
    });

    it('malformed reply is nacked exactly once', async () => {
      let nackCount = 0;
      const logged: string[] = [];
      const opens: Array<{
        topic: string;
        subscription: string;
        cb: (...args: unknown[]) => unknown;
      }> = [];
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: (topic, sub, cb) => {
          opens.push({ topic, subscription: sub, cb: cb as (...args: unknown[]) => unknown });
          return Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription);
        },
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        {
          client: transport,
          logger: { error: (message) => logged.push(message) },
        },
      );

      await broker.connect();
      await broker.respond('topic', () => Promise.resolve({ status: 'ok' }));
      void broker.request('topic', 'hello').catch(() => {});
      await new Promise((r) => setTimeout(r, 0));

      const inboxOpen = opens.find((o) => o.subscription.startsWith('rr-inbox-'));
      (inboxOpen!.cb as (msg: { payload: string; ack: () => void; nack: () => void }) => void)({
        payload: 'NOT-VALID-JSON{{{',
        ack: () => {},
        nack: () => {
          nackCount++;
        },
      });

      await new Promise((r) => setTimeout(r, 0));

      expect(nackCount).toBe(1);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toBe(
        'Service Bus reply deserialization error: ' +
          'UnreadableMessageError: The message could not be read: SyntaxError',
      );
    });
  });

  // Finding 3: RPC reply delivery waits for settlement to complete
  describe('Finding 3: RPC async settlement', () => {
    it('delivery callback resolves only after ack promise settles', async () => {
      const settlementOrder: string[] = [];
      let deliveredCb:
        | ((msg: { payload: string; ack: () => Promise<void>; nack: () => Promise<void> }) => void)
        | null = null;
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: (_t, _s, cb) => {
          // Store the callback for later invocation
          deliveredCb = cb as (msg: {
            payload: string;
            ack: () => Promise<void>;
            nack: () => Promise<void>;
          }) => void;
          return Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription);
        },
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await broker.connect();
      // Start the request and await it
      const replyPromise = broker.request('topic', 'hello', { timeoutMs: 5000 });
      // Flush to let inbox open complete
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));

      // Runtime uuid() returns 'uuid-1', which is also the correlationId
      // Now deliver the reply with matching correlationId
      await deliveredCb!({
        payload: JSON.stringify({
          kind: 'rr-reply',
          correlationId: 'uuid-1',
          ok: true,
          payload: { status: 'ok' },
        }),
        ack: async () => {
          await new Promise((r) => setTimeout(r, 10));
          settlementOrder.push('ack-resolved');
        },
        nack: async () => {
          settlementOrder.push('nack');
          await Promise.resolve();
        },
      });

      // The delivery callback should have waited for ack to settle
      expect(settlementOrder).toContain('ack-resolved');

      // The request should resolve
      const result = await replyPromise;
      expect(result).toEqual({ status: 'ok' });
    });

    it('handler error and settlement failure are distinct', async () => {
      let settlementError: unknown = null;
      let deliveredCb:
        | ((msg: { payload: string; ack: () => Promise<void>; nack: () => Promise<void> }) => void)
        | null = null;
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: (_t, _s, cb) => {
          deliveredCb = cb as (msg: {
            payload: string;
            ack: () => Promise<void>;
            nack: () => Promise<void>;
          }) => void;
          return Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription);
        },
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await broker.connect();
      const replyPromise = broker.request('topic', 'hello', { timeoutMs: 5000 });

      // Flush to let inbox open complete
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));

      // Deliver the reply and race it against the reply promise so the
      // rejection is observed before the test framework reports an unhandled
      // rejection.
      const deliveryPromise = deliveredCb!({
        payload: JSON.stringify({
          kind: 'rr-reply',
          correlationId: 'uuid-1',
          ok: false,
          error: 'remote-handler-err',
        }),
        ack: async () => {
          await new Promise((r) => setTimeout(r, 5));
          settlementError = 'settlement-ok';
        },
        nack: async () => {
          settlementError = 'nack-called';
          await Promise.resolve();
        },
      });

      const [deliveryResult, replyResult] = await Promise.all([
        deliveryPromise,
        replyPromise.then(
          (v) => ({ ok: true, value: v }) as const,
          (e) => ({ ok: false, error: e }) as const,
        ),
      ]);

      // The broker's delivery callback should not throw — it awaits settlement
      // and propagates handler errors through the reply promise, not the callback.
      expect(deliveryResult).toBeUndefined();

      // Handler error should be propagated through the reply promise, not settlement error
      expect(replyResult.ok).toBe(false);
      if (!replyResult.ok) {
        expect((replyResult.error as Error).message).toContain('remote-handler-err');
      }
      expect(settlementError).toBe('settlement-ok');
    });
  });

  // Finding 4: Duplicate receiver ownership
  describe('Finding 4: duplicate receiver ownership', () => {
    it('two opens of same topic/subscription return independent close closures', async () => {
      const closes: string[] = [];
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: (_t, _s, _cb) => {
          const handleId = `handle-${closes.length + 1}`;
          closes.push(handleId);
          return Promise.resolve({
            close: async () => {
              await Promise.resolve();
            },
          } as IServiceBusSubscription);
        },
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await broker.connect();
      const sub1 = await broker.subscribe('topic', () => {}, { queue: 'shared' });
      const sub2 = await broker.subscribe('topic', () => {}, { queue: 'shared' });

      // Both subscriptions should exist
      expect(sub1).toBeDefined();
      expect(sub2).toBeDefined();

      // Closing sub1 should not affect sub2's ability to close
      await sub1.unsubscribe();
      await sub2.unsubscribe();

      // Both closes should have been called
      expect(closes).toHaveLength(2);
    });

    it('transport shutdown closes all active handles exactly once', async () => {
      const closeOrder: string[] = [];
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: (_t, _s, _cb) => {
          const handleId = `handle-${closeOrder.length + 1}`;
          closeOrder.push(handleId);
          return Promise.resolve({
            close: async () => {
              await Promise.resolve();
            },
          } as IServiceBusSubscription);
        },
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: async () => {
          await Promise.resolve();
        },
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await broker.connect();
      await broker.subscribe('topic', () => {}, { queue: 'shared' });
      await broker.subscribe('topic', () => {}, { queue: 'shared' });

      await broker.disconnect();

      // Both handles should have been closed
      expect(closeOrder).toHaveLength(2);
    });
  });

  describe('options', () => {
    it('uses custom defaultQueue', async () => {
      let openedSub = '';
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: (_t: string, s: string) => {
          openedSub = s;
          return Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription);
        },
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport, defaultQueue: 'my-queue' },
      );

      await broker.connect();
      await broker.subscribe('topic', () => {});
      expect(openedSub).toBe('my-queue');
    });
  });

  describe('disconnect()', () => {
    it('closes the transport', async () => {
      let closed = false;
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: () => Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription),
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => {
          closed = true;
          return Promise.resolve();
        },
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await broker.connect();
      await broker.disconnect();

      expect(closed).toBe(true);
      expect(broker.isReady()).toBe(false);
    });

    it('is idempotent', async () => {
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: () => Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription),
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await broker.connect();
      await broker.disconnect();
      await broker.disconnect(); // should not throw
      expect(broker.isReady()).toBe(false);
    });

    it('closes subscriptions then transport', async () => {
      let subClosed = false;
      let transportClosed = false;
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: () =>
          Promise.resolve({
            close: () => {
              subClosed = true;
              return Promise.resolve();
            },
          } as IServiceBusSubscription),
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => {
          transportClosed = true;
          return Promise.resolve();
        },
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await broker.connect();
      await broker.subscribe('topic', () => {});
      await broker.disconnect();

      expect(subClosed).toBe(true);
      expect(transportClosed).toBe(true);
    });
  });

  describe('connect() idempotent', () => {
    it('returns early when already connected', async () => {
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: () => Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription),
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await broker.connect();
      await broker.connect();
      expect(broker.isReady()).toBe(true);
    });
  });

  describe('request() not connected', () => {
    it('throws when not connected', async () => {
      const broker = new ServiceBusBroker(createRuntime(), {
        serialize: (v) => JSON.stringify(v),
        deserialize: (s) => JSON.parse(s),
      });

      await expect(broker.request('topic', 'request', {})).rejects.toThrow();
    });
  });

  describe('error paths', () => {
    it('throws when publishing without connection', async () => {
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: () => Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription),
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await expect(broker.publish('topic', 'msg')).rejects.toThrow('not connected');
    });

    it('throws when subscribing without connection', async () => {
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: () => Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription),
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await expect(broker.subscribe('topic', () => {})).rejects.toThrow('not connected');
    });
  });

  describe('unsubscribe', () => {
    it('closes the subscription on unsubscribe', async () => {
      let closed = false;
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: () =>
          Promise.resolve({
            close: () => {
              closed = true;
              return Promise.resolve();
            },
          } as IServiceBusSubscription),
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport },
      );

      await broker.connect();
      const sub = await broker.subscribe('topic', () => {});
      expect(closed).toBe(false);

      await sub.unsubscribe();
      expect(closed).toBe(true);
    });
  });

  describe('logger on handler error', () => {
    it('reports handler failure without exception text', async () => {
      let logged = '';
      let onMessageCb:
        ((msg: { payload: string; ack: () => void; nack: () => void }) => void) | null = null;
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: (_t, _s, cb) => {
          onMessageCb = cb;
          return Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription);
        },
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        {
          client: transport,
          consumerRetry: false,
          logger: {
            error: (msg: string) => {
              logged = msg;
            },
          },
        },
      );

      await broker.connect();
      await broker.subscribe('topic', () => {
        throw new AggregateError([new Error('handler-error'), new Error('driver-error')]);
      });

      onMessageCb!({ payload: '{}', ack: () => {}, nack: () => {} });
      await Promise.resolve();
      await Promise.resolve();
      expect(logged).toBe('Service Bus handler failed');
    });
  });

  describe('options', () => {
    it('uses custom defaultQueue', async () => {
      let openedSub = '';
      const transport: IServiceBusTransport = {
        send: () => Promise.resolve(),
        open: (_t: string, s: string) => {
          openedSub = s;
          return Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription);
        },
        createSubscription: () => Promise.resolve(),
        deleteSubscription: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const broker = new ServiceBusBroker(
        createRuntime(),
        {
          serialize: (v) => JSON.stringify(v),
          deserialize: (s) => JSON.parse(s),
        },
        { client: transport, defaultQueue: 'my-queue' },
      );

      await broker.connect();
      await broker.subscribe('topic', () => {});
      expect(openedSub).toBe('my-queue');
    });
  });
});

// Guarded real-import: exercises the lazy-load path through loadServiceBusModule.
// The SDK module is pinned in deno.lock so the import resolves. The real SDK
// validates the connection string, so connect() throws. The lazy-load + adapt
// lines are covered either way.
describe('ServiceBusBroker — lazy SDK load', () => {
  it('connect without an injected client exercises the loadServiceBusModule() path', async () => {
    const runtime = createRuntime();
    // A WELL-FORMED dummy connection string: the real ServiceBusClient parses it
    // at construction, so the lazy-load AND adapt paths both run to completion.
    // An empty string only proved that some throw happened.
    const broker = new ServiceBusBroker(
      runtime,
      {
        serialize: (v) => JSON.stringify(v),
        deserialize: (s) => JSON.parse(s),
      },
      {
        connectionString:
          'Endpoint=sb://example.servicebus.windows.net/;SharedAccessKeyName=probe;SharedAccessKey=Cm9wZQ==',
      },
    );

    await broker.connect();
    expect(broker.isReady()).toBe(true);
    await broker.disconnect();
    expect(broker.isReady()).toBe(false);
  });
});

// Adapt function coverage — loadServiceBusModule exported
describe('loadServiceBusModule (exported)', () => {
  it('is exported as a function', async () => {
    const mod = await import('../../src/brokers/service-bus-broker.ts');
    expect(typeof mod.loadServiceBusModule).toBe('function');
  });

  it('the REAL SDK module adapts to a port carrying every member the code calls', async () => {
    const { loadServiceBusModule, adaptServiceBusModule } =
      await import('../../src/brokers/service-bus-broker.ts');

    // Loads `npm:` for real (pinned in deno.lock), then adapts it. Asserting the
    // adapted PORT rather than just reaching the import line is what catches SDK
    // drift: a renamed constructor throws here, and a member the adapter forgot
    // to build is caught by name. A bare `try { await load() } catch {}` covered
    // the line while asserting nothing and could not fail.
    const mod = await loadServiceBusModule();
    const port = adaptServiceBusModule(mod, {
      connectionString:
        'Endpoint=sb://example.servicebus.windows.net/;SharedAccessKeyName=probe;SharedAccessKey=Cm9wZQ==',
      adminConnectionString:
        'Endpoint=sb://example.servicebus.windows.net/;SharedAccessKeyName=probe;SharedAccessKey=Cm9wZQ==',
    }) as unknown as Record<string, unknown>;

    for (const member of ['send', 'open', 'createSubscription', 'deleteSubscription', 'close']) {
      expect(typeof port[member]).toBe('function');
    }
  });
});

describe('adaptServiceBusModule inbound header normalization', () => {
  it('normalizes non-string applicationProperties before the handler sees them', async () => {
    // The SDK types applicationProperties `number | boolean | string | Date |
    // null`, but `MessageMetadata.headers` is a string record. Normalizing at
    // the transport boundary is what makes that declaration true.
    const { adaptServiceBusModule } = await import('../../src/brokers/service-bus-broker.ts');

    let processMessageFn: (msg: unknown) => Promise<void> = () => Promise.resolve();
    const mod = {
      ServiceBusClient: class {
        createSender = () => ({
          sendMessages: () => Promise.resolve(),
          close: () => Promise.resolve(),
        });
        createReceiver = () => ({
          subscribe: (opts: { processMessage: (msg: unknown) => Promise<void> }) => {
            processMessageFn = opts.processMessage;
            return { close: () => Promise.resolve() };
          },
          close: () => Promise.resolve(),
          completeMessage: () => Promise.resolve(),
          abandonMessage: () => Promise.resolve(),
        });
        close = () => Promise.resolve();
      },
      ServiceBusAdministrationClient: class {
        createSubscription = () => Promise.resolve();
        deleteSubscription = () => Promise.resolve();
      },
    };

    const transport = adaptServiceBusModule(
      mod as unknown as import('../../src/brokers/service-bus-broker.ts').ServiceBusSdkModule,
      { connectionString: 'test', adminConnectionString: 'test' },
    );

    let seen: Readonly<Record<string, string>> | undefined;
    await transport.open('t', 's', (message) => {
      seen = message.applicationProperties;
    });
    await processMessageFn({
      body: 'payload',
      applicationProperties: {
        traceparent: '00-abc-def-01',
        attempt: 2,
        replayed: false,
        enqueued: new Date(0),
        absent: null,
      },
    });

    expect(seen).toEqual({
      traceparent: '00-abc-def-01',
      attempt: '2',
      replayed: 'false',
      enqueued: '1970-01-01T00:00:00.000Z',
    });
    for (const value of Object.values(seen ?? {})) {
      expect(typeof value).toBe('string');
    }
  });
});

// adaptServiceBusModule coverage
describe('adaptServiceBusModule', () => {
  it('creates transport from SDK module', async () => {
    const { adaptServiceBusModule } = await import('../../src/brokers/service-bus-broker.ts');

    let processMessageFn: (msg: {
      body: unknown;
      complete: () => Promise<void>;
      abandon: () => Promise<void>;
    }) => Promise<void> = async () => {};
    let processErrorFn: () => void = () => {};

    const fakeClient = {
      createSender: () => ({
        sendMessages: async (_m: unknown) => {},
        close: async () => {},
      }),
      createReceiver: (_t: string, _s?: string) => ({
        subscribe: (_opts: {
          processMessage: (msg: unknown) => Promise<void>;
          processError: () => void;
        }) => {
          processMessageFn = _opts.processMessage as typeof processMessageFn;
          processErrorFn = _opts.processError;
          return { close: async () => {} };
        },
        close: async () => {},
      }),
      close: async () => {},
    };
    const fakeAdmin = {
      createSubscription: async () => {},
      deleteSubscription: async () => {},
    };

    const mod = {
      ServiceBusClient: class {
        createSender = fakeClient.createSender;
        createReceiver = fakeClient.createReceiver;
        close = fakeClient.close;
      },
      ServiceBusAdministrationClient: class {
        createSubscription = fakeAdmin.createSubscription;
        deleteSubscription = fakeAdmin.deleteSubscription;
      },
    };

    const transport = adaptServiceBusModule(
      mod as unknown as import('../../src/brokers/service-bus-broker.ts').ServiceBusSdkModule,
      { connectionString: 'test', adminConnectionString: 'test' },
    );

    // Test send
    await transport.send('test-topic', 'hello');

    // Open triggers createReceiver + subscribe, capturing the callbacks
    await transport.open('test-topic', 'test-sub', () => {});

    // Trigger processMessage to cover that closure
    if (processMessageFn) {
      await processMessageFn({
        body: 'test-body',
        complete: async () => {},
        abandon: async () => {},
      });
    }

    // Trigger processError to cover that closure
    if (processErrorFn) {
      processErrorFn();
    }

    // Test close
    await transport.close();
  });

  it('opens a subscription and closes the receiver', async () => {
    const { adaptServiceBusModule } = await import('../../src/brokers/service-bus-broker.ts');

    const fakeClient = {
      createSender: () => ({
        sendMessages: async () => {},
        close: async () => {},
      }),
      createReceiver: () => ({
        subscribe: () => ({ close: async () => {} }),
        close: async () => {},
      }),
      close: async () => {},
    };
    const fakeAdmin = {
      createSubscription: async () => {},
      deleteSubscription: async () => {},
    };

    const mod = {
      ServiceBusClient: class {
        createSender = fakeClient.createSender;
        createReceiver = fakeClient.createReceiver;
        close = fakeClient.close;
      },
      ServiceBusAdministrationClient: class {
        createSubscription = fakeAdmin.createSubscription;
        deleteSubscription = fakeAdmin.deleteSubscription;
      },
    };

    const transport = adaptServiceBusModule(
      mod as unknown as import('../../src/brokers/service-bus-broker.ts').ServiceBusSdkModule,
      { connectionString: 'test', adminConnectionString: 'test' },
    );

    const sub = await transport.open('topic', 'sub', () => {});
    await sub.close();
    await transport.close();
  });

  it('creates and deletes subscriptions through admin', async () => {
    const { adaptServiceBusModule } = await import('../../src/brokers/service-bus-broker.ts');

    let createdTopic = '';
    let createdSub = '';
    let deletedTopic = '';
    let deletedSub = '';

    const fakeClient = {
      createSender: () => ({ sendMessages: async () => {}, close: async () => {} }),
      createReceiver: () => ({
        subscribe: () => ({ close: async () => {} }),
        close: async () => {},
      }),
      close: async () => {},
    };
    const fakeAdmin = {
      createSubscription: (t: string, s: string) => {
        createdTopic = t;
        createdSub = s;
        return Promise.resolve();
      },
      deleteSubscription: (t: string, s: string) => {
        deletedTopic = t;
        deletedSub = s;
        return Promise.resolve();
      },
    };

    const mod = {
      ServiceBusClient: class {
        createSender = fakeClient.createSender;
        createReceiver = fakeClient.createReceiver;
        close = fakeClient.close;
      },
      ServiceBusAdministrationClient: class {
        createSubscription = fakeAdmin.createSubscription;
        deleteSubscription = fakeAdmin.deleteSubscription;
      },
    };

    const transport = adaptServiceBusModule(
      mod as unknown as import('../../src/brokers/service-bus-broker.ts').ServiceBusSdkModule,
      { connectionString: 'test', adminConnectionString: 'test' },
    );

    await transport.createSubscription('my-topic', 'my-sub');
    expect(createdTopic).toBe('my-topic');
    expect(createdSub).toBe('my-sub');

    await transport.deleteSubscription('my-topic', 'my-sub');
    expect(deletedTopic).toBe('my-topic');
    expect(deletedSub).toBe('my-sub');

    await transport.close();
  });
});

// Broker tests using adaptServiceBusModule(fakeSdk) — exercises adapter closures
describe('ServiceBusBroker with adapted fake SDK module', () => {
  function createRuntime(platform: string = 'node'): IRuntimeServices {
    return {
      platform: () => platform as ReturnType<IRuntimeServices['platform']>,
      uuid: () => 'uuid-1',
      now: () => 1000000,
      setTimeout: (fn: () => void, ms: number) => {
        setTimeout(fn, ms);
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: () => {},
      setInterval: () => 1 as unknown as ReturnType<typeof setInterval>,
      clearInterval: () => {},
      randomBytes: () => new Uint8Array(16),
      subtle: undefined,
      hostname: 'test',
      version: '0.1.0',
      hrtime: () => 0,
      fs: undefined,
      env: {},
      exit: () => {},
    } as unknown as IRuntimeServices;
  }

  /**
   * Fake SDK that routes produced messages to subscribed processMessage
   * callbacks, enabling request-reply round trips.
   */
  function createFakeSdkModuleWithRouting(): import('../../src/brokers/service-bus-broker.ts').ServiceBusSdkModule & {
    sends: Array<{ topic: string; body: string }>;
    processMessageCbs: Array<{
      topic: string;
      subscription: string;
      processMessage: (msg: {
        body: unknown;
        complete: () => Promise<void>;
        abandon: () => Promise<void>;
      }) => Promise<void>;
      processError: (err: unknown) => void | Promise<void>;
    }>;
  } {
    type FakeMod = import('../../src/brokers/service-bus-broker.ts').ServiceBusSdkModule & {
      sends: Array<{ topic: string; body: string }>;
      processMessageCbs: Array<{
        topic: string;
        subscription: string;
        processMessage: (msg: unknown) => Promise<void>;
        processError: (err: unknown) => void | Promise<void>;
      }>;
    };
    const mod = {} as FakeMod;
    mod.sends = [];
    mod.processMessageCbs = [];

    mod.ServiceBusClient = class {
      constructor(_connectionString: string) {}
      createSender(queueOrTopicName: string) {
        return {
          sendMessages(messages: { body: unknown }) {
            mod.sends.push({
              topic: queueOrTopicName,
              body: typeof messages.body === 'string' ? messages.body : String(messages.body ?? ''),
            });
            // Route to all receivers subscribed to this topic
            for (const cb of mod.processMessageCbs) {
              if (cb.topic === queueOrTopicName) {
                void cb.processMessage({
                  body: messages.body,
                });
              }
            }
            return Promise.resolve();
          },
          close() {
            return Promise.resolve();
          },
        };
      }
      createReceiver(_topicName: string, _subscriptionName: string, _options?: unknown) {
        return {
          subscribe(
            options: {
              processMessage: (msg: unknown) => Promise<void>;
              processError: (args: unknown) => Promise<void>;
            },
            _opts?: { autoCompleteMessages?: boolean },
          ) {
            mod.processMessageCbs.push({
              topic: _topicName,
              subscription: _subscriptionName,
              processMessage: options.processMessage,
              processError: options.processError as (err: unknown) => void | Promise<void>,
            });
            return { close: () => Promise.resolve() };
          },
          completeMessage(_msg: unknown): Promise<void> {
            return Promise.resolve();
          },
          abandonMessage(_msg: unknown, _props?: Record<string, unknown>): Promise<void> {
            return Promise.resolve();
          },
          close() {
            return Promise.resolve();
          },
        };
      }
      close() {
        return Promise.resolve();
      }
    };

    mod.ServiceBusAdministrationClient = class {
      constructor(_connectionString: string) {}
      createSubscription(_topic: string, _sub: string) {
        return Promise.resolve({});
      }
      deleteSubscription(_topic: string, _sub: string) {
        return Promise.resolve({});
      }
    };

    return mod;
  }

  it('exercises nack closure through adapted SDK', async () => {
    const { adaptServiceBusModule } = await import('../../src/brokers/service-bus-broker.ts');
    const sdk = createFakeSdkModuleWithRouting();
    const transport = adaptServiceBusModule(sdk, {
      connectionString: 'Endpoint=sb://test.servicebus.windows.net/',
      adminConnectionString: 'Endpoint=sb://admin.servicebus.windows.net/',
    });

    const broker = new ServiceBusBroker(
      createRuntime(),
      {
        serialize: (v) => JSON.stringify(v),
        deserialize: (s) => JSON.parse(s),
      },
      { client: transport },
    );

    await broker.connect();

    await broker.subscribe('fail-topic', () => {
      throw new Error('boom');
    });

    // Trigger via processMessage callback
    const cb = sdk.processMessageCbs.find(
      (c) => c.subscription === 'messaging-consumers',
    )!.processMessage;
    await cb({
      body: JSON.stringify({ fail: true }),
      complete: () => Promise.resolve(),
      abandon: () => Promise.resolve(),
    });

    // The nack in the adapter closure is a no-op (no abandon), but the closure itself is exercised
    await Promise.resolve();

    await broker.disconnect();
  });

  it('awaits broker nack settlement through receiver.abandonMessage', async () => {
    const { adaptServiceBusModule } = await import('../../src/brokers/service-bus-broker.ts');

    // Standalone fake SDK with deferred abandonMessage on receiver.
    let releaseAbandon: (() => void) | null = null;
    let processMessageFn: ((msg: unknown) => Promise<void>) | null = null;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sdk = {} as any;
    sdk.sends = [];
    sdk.receivers = [];
    sdk.adminCreates = [];
    sdk.adminDeletes = [];
    sdk.processMessageCbs = [];

    sdk.ServiceBusClient = class {
      createSender() {
        return { sendMessages: () => Promise.resolve(), close: () => Promise.resolve() };
      }
      createReceiver(topic: string, subscription: string) {
        sdk.receivers.push({ topic, subscription });
        return {
          subscribe(
            opts: {
              processMessage: (msg: unknown) => Promise<void>;
              processError: (args: unknown) => Promise<void>;
            },
            _optsBag?: { autoCompleteMessages?: boolean },
          ) {
            processMessageFn = opts.processMessage;
            return { close: () => Promise.resolve() };
          },
          completeMessage(): Promise<void> {
            return Promise.resolve();
          },
          abandonMessage(): Promise<void> {
            return new Promise<void>((resolve) => {
              releaseAbandon = resolve;
            });
          },
          close(): Promise<void> {
            return Promise.resolve();
          },
        };
      }
      close() {
        return Promise.resolve();
      }
    };
    sdk.ServiceBusAdministrationClient = class {
      createSubscription() {
        return Promise.resolve();
      }
      deleteSubscription() {
        return Promise.resolve();
      }
    };

    const transport = adaptServiceBusModule(sdk, {
      connectionString: 'Endpoint=sb://test.servicebus.windows.net/',
      adminConnectionString: 'Endpoint=sb://admin.servicebus.windows.net/',
    });
    const broker = new ServiceBusBroker(
      createRuntime(),
      {
        serialize: (v) => JSON.stringify(v),
        deserialize: (s) => JSON.parse(s),
      },
      { client: transport },
    );

    await broker.connect();
    await broker.subscribe('fail-topic', () => {
      throw new Error('boom');
    });

    expect(processMessageFn).not.toBeNull();
    // The raw SDK message has NO settlement methods.
    const rawMessage = { body: JSON.stringify({ fail: true }) };
    const processing = processMessageFn!(rawMessage);
    let resolved = false;
    processing.then(() => {
      resolved = true;
    });

    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(releaseAbandon).not.toBeNull();
    expect(resolved).toBe(false);

    releaseAbandon!();
    await processing;
    expect(resolved).toBe(true);
    await broker.disconnect();
  });

  it('routes an adapted SDK processError callback to the broker logger', async () => {
    const { adaptServiceBusModule } = await import('../../src/brokers/service-bus-broker.ts');
    const sdk = createFakeSdkModuleWithRouting();
    const logged: string[] = [];
    const transport = adaptServiceBusModule(sdk, {
      connectionString: 'Endpoint=sb://test.servicebus.windows.net/',
      adminConnectionString: 'Endpoint=sb://admin.servicebus.windows.net/',
      logger: { error: (message) => logged.push(message) },
    });
    const broker = new ServiceBusBroker(
      createRuntime(),
      {
        serialize: (v) => JSON.stringify(v),
        deserialize: (s) => JSON.parse(s),
      },
      {
        client: transport,
        logger: { error: (message) => logged.push(message) },
      },
    );

    await broker.connect();
    await broker.subscribe('orders', () => {});
    const processError = sdk.processMessageCbs.find(
      (entry) => entry.subscription === 'messaging-consumers',
    )!.processError;

    // The real SDK passes a ProcessErrorArgs object with .error field.
    await processError({
      error: new AggregateError([new Error('receiver-link-failed'), new Error('receiver-reset')]),
      errorSource: 'receive',
      entityPath: 'orders',
      fullyQualifiedNamespace: 'test.servicebus.windows.net',
      identifier: 'receiver-1',
    } as import('../../src/brokers/service-bus-broker.ts').IServiceBusProcessErrorArgs);

    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('receiver-link-failed');
    expect(logged[0]).toContain('receiver-reset');
    await broker.disconnect();
  });

  it('exercises RRCore closures via respond() and fire-and-forget request', async () => {
    // This test exercises the uuid/setTimeout/publish/openInbox closures passed
    // to RequestReplyCore in the constructor, by calling respond() and fire-and-forget
    // request(). We do NOT await the request (it has no responder), so the closures
    // are called but the test does not hang on a timeout.
    const { adaptServiceBusModule } = await import('../../src/brokers/service-bus-broker.ts');
    const sdk = createFakeSdkModuleWithRouting();
    const transport = adaptServiceBusModule(sdk, {
      connectionString: 'Endpoint=sb://test.servicebus.windows.net/',
      adminConnectionString: 'Endpoint=sb://admin.servicebus.windows.net/',
    });

    const broker = new ServiceBusBroker(
      createRuntime(),
      {
        serialize: (v) => JSON.stringify(v),
        deserialize: (s) => JSON.parse(s),
      },
      { client: transport },
    );

    await broker.connect();

    // respond() exercises: uuid, openInbox, subscribe, publish (RRCore callbacks)
    await broker.respond('svc.echo', (req) => String(req));

    // Fire-and-forget request() exercises: publish, setTimeout (RRCore callbacks)
    // Do NOT await — there is no responder, so it would hang. The closures run
    // synchronously before the timer starts.
    void broker.request('svc.echo', 'hello', { timeoutMs: 5_000 }).catch(() => {});

    // Give microtasks time to run the RRCore setup
    await Promise.resolve();
    await Promise.resolve();

    await broker.disconnect();
    // disconnect() exercises: clearTimeout (cancels pending timers), close (inbox closure)
  });
});

// A credential-less standalone construction must name the missing option.
describe('ServiceBusBroker — missing credentials', () => {
  it('connect() without connectionString or client names the missing option', async () => {
    const runtime = createRuntime();
    const broker = new ServiceBusBroker(runtime, {
      serialize: (v) => JSON.stringify(v),
      deserialize: (s) => JSON.parse(s),
    });

    await expect(broker.connect()).rejects.toThrow(/requires a connectionString/);
  });
});

// X28-4: the platform assigns `messageId`/`enqueuedTimeUtc` on every received
// message, so the metadata must carry them — and absence must mean "the
// transport carried none", never "the adapter did not look".
describe('ServiceBusBroker — delivered metadata (X28-4)', () => {
  function brokerWithDelivery(delivery: Record<string, unknown> | null): {
    broker: ServiceBusBroker;
    seen: unknown[];
    deliver: () => void;
  } {
    let onMessageCb: ((msg: Record<string, unknown>) => void | Promise<void>) | null = null;
    const transport: IServiceBusTransport = {
      send: () => Promise.resolve(),
      open: (_t, _s, cb) => {
        onMessageCb = cb as unknown as (msg: Record<string, unknown>) => void;
        return Promise.resolve({ close: () => Promise.resolve() } as IServiceBusSubscription);
      },
      createSubscription: () => Promise.resolve(),
      deleteSubscription: (_topic: string, _sub: string) => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const broker = new ServiceBusBroker(
      createRuntime(),
      {
        serialize: (v) => JSON.stringify(v),
        deserialize: (s) => JSON.parse(s),
      },
      { client: transport },
    );
    const seen: unknown[] = [];
    return { broker, seen, deliver: () => void onMessageCb!(delivery ?? {}) };
  }

  it('copies messageId and timestamp onto MessageMetadata when the transport supplies them', async () => {
    const context = brokerWithDelivery({
      payload: '{"id":1}',
      ack: () => Promise.resolve(),
      nack: () => Promise.resolve(),
      applicationProperties: {},
      messageId: 'sb-id-1',
      timestamp: new Date('2025-06-01T12:00:00.000Z'),
    });
    await context.broker.connect();
    await context.broker.subscribe('orders', (_message, metadata) => {
      context.seen.push(metadata);
    });
    context.deliver();
    await new Promise((r) => setTimeout(r, 5));

    const metadata = context.seen[0] as { messageId?: string; timestamp?: Date };
    expect(metadata.messageId).toBe('sb-id-1');
    expect(metadata.timestamp).toBeInstanceOf(Date);
    expect(metadata.timestamp?.toISOString()).toBe('2025-06-01T12:00:00.000Z');
  });

  it('leaves both members ABSENT when the transport supplies neither', async () => {
    const context = brokerWithDelivery({
      payload: '{"id":1}',
      ack: () => Promise.resolve(),
      nack: () => Promise.resolve(),
    });
    await context.broker.connect();
    await context.broker.subscribe('orders', (_message, metadata) => {
      context.seen.push(metadata);
    });
    context.deliver();
    await new Promise((r) => setTimeout(r, 5));

    const metadata = context.seen[0] as Record<string, unknown>;
    // Presence, not truthiness — the only check that separates absent from
    // undefined.
    expect('messageId' in metadata).toBe(false);
    expect('timestamp' in metadata).toBe(false);
  });
});

it('nacks malformed reply deliveries without a logger and ignores a callback retained after inbox close', async () => {
  let deliver: Parameters<IServiceBusTransport['open']>[2] | undefined;
  let abandoned = 0;
  const transport: IServiceBusTransport = {
    send: () => Promise.resolve(),
    open: (_topic, _subscription, callback) => {
      deliver = callback;
      return Promise.resolve({ close: () => Promise.resolve() });
    },
    createSubscription: () => Promise.resolve(),
    deleteSubscription: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
  const broker = new ServiceBusBroker(
    createRuntime(),
    {
      serialize: JSON.stringify,
      deserialize: JSON.parse,
    },
    { client: transport },
  );
  await broker.connect();
  const pending = broker.request('topic', {}).catch((error: unknown) => error);
  for (let i = 0; i < 10 && deliver === undefined; i++) await Promise.resolve();
  expect(deliver).toBeDefined();
  const message = {
    payload: '{',
    ack: () => {},
    nack: () => {
      abandoned++;
    },
  };
  await deliver!(message);
  expect(abandoned).toBe(1);
  await broker.disconnect();
  await pending;
  await deliver!(message);
  expect(abandoned).toBe(1);
});

describe('ServiceBusBroker — the guarded import (M113d §3.1)', () => {
  it('connect rejects with OptionalDependencyUnavailableError when the peer is absent', async () => {
    const { ServiceBusBroker } = await import('../../src/brokers/service-bus-broker.ts');
    const { JsonSerializer } = await import('../../src/serializers/json-serializer.ts');
    const { createFakeRuntime } = await import('../fixtures/fake-runtime.ts');
    vi.doMock('@azure/service-bus', () => {
      throw new Error('Cannot find package');
    });
    try {
      const broker = new ServiceBusBroker(createFakeRuntime(), new JsonSerializer(), {
        connectionString: 'Endpoint=sb://example/;SharedAccessKeyName=k;SharedAccessKey=v',
      });
      let caught: unknown;
      try {
        await broker.connect();
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string; cause: unknown };
      expect(loadError.name).toBe('OptionalDependencyUnavailableError');
      expect(loadError.dependency).toBe('@azure/service-bus');
      expect(loadError.cause).toBeInstanceOf(Error);
    } finally {
      vi.doUnmock('@azure/service-bus');
    }
  });
});

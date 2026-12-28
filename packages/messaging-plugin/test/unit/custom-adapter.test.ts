import { describe, expect, it, vi } from 'vitest';
import { asBrokerAdapter } from '../../src/brokers/custom-adapter.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import type {
  BatchMessage,
  BatchMessageHandler,
  BatchSubscribeOptions,
  IMessageBroker,
  ISubscription,
} from '@setu-ts/common';

describe('asBrokerAdapter', () => {
  function createMinimalBroker(overrides: Record<string, unknown> = {}): IMessageBroker {
    return {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      publish: () => Promise.resolve(),
      subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
      request: () => Promise.resolve(null as never),
      respond: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
      ...overrides,
    };
  }

  it.each(['failed', 'still running'])(
    'waits at most five seconds for the disconnect of a broker whose connect is %s',
    async (state) => {
      const clock = clockRuntime();
      const adapter = asBrokerAdapter(
        createMinimalBroker({
          connect: () =>
            state === 'failed' ? Promise.reject(new Error('refused')) : new Promise(() => {}),
          disconnect: () => new Promise(() => {}),
        }),
        undefined,
        clock.runtime,
      );
      const connecting = adapter.connect();
      if (state === 'failed') await expect(connecting).rejects.toThrow('refused');
      let outcome: unknown = 'waiting';
      void adapter.disconnect().catch((error: unknown) => (outcome = error));
      await clock.advance(4_999);
      expect(outcome).toBe('waiting');
      await clock.advance(1);
      expect(outcome).toMatchObject({
        message: 'Custom message broker did not disconnect in time',
      });
    },
  );

  it('waits for the disconnect of a connected broker without a bound', async () => {
    const clock = clockRuntime();
    const closed = Promise.withResolvers<void>();
    const adapter = asBrokerAdapter(
      createMinimalBroker({ disconnect: () => closed.promise }),
      undefined,
      clock.runtime,
    );
    await adapter.connect();
    let isDone = false;
    const closing = adapter.disconnect().then(() => (isDone = true));
    await clock.advance(60_000);
    expect(isDone).toBe(false);
    closed.resolve();
    await closing;
    expect(isDone).toBe(true);
  });

  it('wraps the full internal seam so caller validation cannot be bypassed', () => {
    const broker = createMinimalBroker({
      isReady: () => true,
      reachability: () => Promise.resolve(true),
      isHealthy: () => Promise.resolve(true),
      publishWithHeaders: () => Promise.resolve(),
      subscribeWithHeaders: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
      requestWithHeaders: () => Promise.resolve(null),
    });
    const adapter = asBrokerAdapter(broker);
    expect(adapter).not.toBe(broker);
    expect(adapter.isReady()).toBe(true);
  });

  it('wraps an instance that has isReady but not the full seam', () => {
    const broker = createMinimalBroker({
      isReady: () => true,
    });
    const adapter = asBrokerAdapter(broker);
    expect(adapter).not.toBe(broker);
    expect(adapter.isReady()).toBe(true);
  });

  it('derives reachability from the wrapped isHealthy when present', async () => {
    const broker = createMinimalBroker({
      isHealthy: () => Promise.resolve(false),
    });
    const adapter = asBrokerAdapter(broker);
    expect(await adapter.reachability()).toBe(false);
    const probe = adapter.isHealthy;
    expect(typeof probe).toBe('function');
    if (typeof probe === 'function') {
      expect(await probe()).toBe(false);
    }
  });

  it('reports unknown reachability when the wrapped instance cannot probe', async () => {
    const broker = createMinimalBroker();
    const adapter = asBrokerAdapter(broker);
    expect(await adapter.reachability()).toBeUndefined();
    const probe = adapter.isHealthy;
    expect(typeof probe).toBe('function');
    if (typeof probe === 'function') {
      expect(await probe()).toBe(true);
    }
  });

  it('wraps instance when isReady is absent', () => {
    const broker = createMinimalBroker();
    const adapter = asBrokerAdapter(broker);
    expect(adapter).not.toBe(broker);
    expect(adapter.isReady()).toBe(false);
  });

  it('reports connected after connect on wrapped instance', async () => {
    let connected = false;
    const broker = createMinimalBroker({
      connect: () => {
        connected = true;
        return Promise.resolve();
      },
    });
    const adapter = asBrokerAdapter(broker);
    await adapter.connect();
    expect(connected).toBe(true);
    expect(adapter.isReady()).toBe(true);
  });

  it('reports disconnected after disconnect on wrapped instance', async () => {
    const broker = createMinimalBroker();
    const adapter = asBrokerAdapter(broker);
    await adapter.connect();
    expect(adapter.isReady()).toBe(true);
    await adapter.disconnect();
    expect(adapter.isReady()).toBe(false);
  });

  it('delegates publish to instance', async () => {
    let published = false;
    const broker = createMinimalBroker({
      publish: () => {
        published = true;
        return Promise.resolve();
      },
    });
    const adapter = asBrokerAdapter(broker);
    await adapter.publish('topic', { data: 1 });
    expect(published).toBe(true);
  });

  it('forwards a validated frozen copy of the options, on both publish entries (M106 §3.4)', async () => {
    const received: unknown[] = [];
    const adapter = asBrokerAdapter(
      createMinimalBroker({
        publish: (_topic: string, _message: unknown, options?: unknown) => {
          received.push(options);
          return Promise.resolve();
        },
      }),
    );
    const options = { orderingKey: 'agg-1', headers: { 'x-tenant': 'acme' } };

    await adapter.publish('topic', 1, options);
    await adapter.publishWithHeaders('topic', 2, { traceparent: '00-a' }, options);

    expect(received).toEqual([options, options]);
    for (const copy of received) {
      expect(copy).not.toBe(options);
      expect(Object.isFrozen(copy)).toBe(true);
    }
  });

  it('refuses invalid options before the custom instance is reached (M106 §3.4)', async () => {
    let calls = 0;
    const adapter = asBrokerAdapter(
      createMinimalBroker({
        publish: () => {
          calls++;
          return Promise.resolve();
        },
      }),
    );

    await expect(adapter.publish('topic', 1, { headers: { cc: 'x' } })).rejects.toThrow(RangeError);
    await expect(
      adapter.publishWithHeaders('topic', 1, {}, { orderingKey: ' padded' }),
    ).rejects.toThrow(RangeError);
    expect(calls).toBe(0);
  });

  it('drops headers when adapting a public custom broker', async () => {
    let published = false;
    const adapter = asBrokerAdapter(
      createMinimalBroker({
        publish: () => {
          published = true;
          return Promise.resolve();
        },
      }),
    );
    await adapter.publishWithHeaders('topic', { data: 1 }, { traceparent: '00-parent' });
    expect(published).toBe(true);
  });

  it('delegates subscribe to instance', async () => {
    let subscribed = false;
    const broker = createMinimalBroker({
      subscribe: () => {
        subscribed = true;
        return Promise.resolve({ unsubscribe: () => Promise.resolve() });
      },
    });
    const adapter = asBrokerAdapter(broker);
    await adapter.subscribe('topic', () => {});
    await adapter.subscribeWithHeaders('topic', () => {}, {});
    expect(subscribed).toBe(true);
  });

  it('delegates request to instance', async () => {
    let requested = false;
    const broker = createMinimalBroker({
      request: () => {
        requested = true;
        return Promise.resolve({} as never);
      },
    });
    const adapter = asBrokerAdapter(broker);
    await adapter.request('topic', {});
    await adapter.requestWithHeaders('topic', {}, { traceparent: '00-parent' });
    expect(requested).toBe(true);
  });

  it('delegates respond to instance', async () => {
    let responded = false;
    const broker = createMinimalBroker({
      respond: () => {
        responded = true;
        return Promise.resolve({ unsubscribe: () => Promise.resolve() });
      },
    });
    const adapter = asBrokerAdapter(broker);
    await adapter.respond('topic', () => {});
    expect(responded).toBe(true);
  });

  it('forwards subscribeBatch to a custom broker that implements it (M149 D8 R8)', async () => {
    const seen: BatchMessage<unknown>[] = [];
    const broker = createMinimalBroker({
      subscribeBatch: (
        _topic: string,
        handler: BatchMessageHandler<unknown>,
      ): Promise<ISubscription> => {
        // The OWNER delivers one batch through the forwarded handler.
        void handler([{ message: { n: 1 }, metadata: { topic: 't' } }]);
        return Promise.resolve({ unsubscribe: () => Promise.resolve() });
      },
    });
    const adapter = asBrokerAdapter(broker);
    const subscribeBatch = adapter.subscribeBatch;
    if (subscribeBatch === undefined) throw new Error('subscribeBatch was not forwarded');

    const subscription = await subscribeBatch('t', (messages) => {
      seen.push(...messages);
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.message).toEqual({ n: 1 });
    await subscription.unsubscribe();
  });

  it('refuses out-of-range subscribeBatch options before the custom broker subscribes', async () => {
    let subscribed = 0;
    const broker = createMinimalBroker({
      subscribeBatch: (): Promise<ISubscription> => {
        subscribed++;
        return Promise.resolve({ unsubscribe: () => Promise.resolve() });
      },
    });
    const adapter = asBrokerAdapter(broker);
    const subscribeBatch = adapter.subscribeBatch;
    if (subscribeBatch === undefined) throw new Error('subscribeBatch was not forwarded');

    await expect(subscribeBatch('t', () => {}, { maxSize: 0 })).rejects.toThrow(RangeError);
    await expect(subscribeBatch('t', () => {}, { maxWaitMs: 60_001 })).rejects.toThrow(RangeError);
    expect(subscribed).toBe(0);
  });

  it('hands the custom broker the validated bounds, not a getter that changes on a second read', async () => {
    let received: BatchSubscribeOptions | undefined;
    const broker = createMinimalBroker({
      subscribeBatch: (
        _topic: string,
        _handler: BatchMessageHandler<unknown>,
        options?: BatchSubscribeOptions,
      ): Promise<ISubscription> => {
        received = options;
        return Promise.resolve({ unsubscribe: () => Promise.resolve() });
      },
    });
    const adapter = asBrokerAdapter(broker);
    const subscribeBatch = adapter.subscribeBatch;
    if (subscribeBatch === undefined) throw new Error('subscribeBatch was not forwarded');
    const options: BatchSubscribeOptions = {
      queue: 'workers',
      // In range while the adapter validates; out of range once the custom
      // broker has the options and reads them.
      get maxSize(): number {
        return received === undefined ? 10 : 1_000_000;
      },
    };

    await subscribeBatch('t', () => {}, options);

    expect(received?.maxSize).toBe(10);
    expect(received?.maxWaitMs).toBe(1000);
    expect(received?.queue).toBe('workers');
    expect(received).not.toBe(options);
    expect(Object.isFrozen(received)).toBe(true);
  });

  it('exposes no subscribeBatch when the custom broker lacks it', () => {
    const broker = createMinimalBroker();
    const adapter = asBrokerAdapter(broker);

    expect(adapter.subscribeBatch).toBeUndefined();
    expect('subscribeBatch' in adapter).toBe(false);
  });

  it('warns once, however many messages leave their headers behind', async () => {
    const warnings: string[] = [];
    const adapter = asBrokerAdapter(createMinimalBroker(), (line) => warnings.push(line));
    await adapter.publishWithHeaders('t', 1, { traceparent: 'a' });
    await adapter.requestWithHeaders('t', 1, { traceparent: 'b' });
    expect(warnings).toEqual([expect.stringContaining('no framework header channel')]);
  });

  it('leaves both phases of the stop to an instance that knows them', async () => {
    const asked: unknown[] = [];
    const instance = createMinimalBroker({
      busy: 2,
      drainHandlers(this: { busy: number }, ...args: unknown[]) {
        asked.push(args);
        return Promise.resolve(this.busy);
      },
      drain: () => Promise.reject(new Error('not asked')),
    });
    const adapter = asBrokerAdapter(instance);
    await expect(adapter.drainHandlers!('shared', 50)).resolves.toBe(2);
    await expect(adapter.drainHandlers!('rest', 20)).resolves.toBe(2);
    expect(asked).toEqual([
      ['shared', 50],
      ['rest', 20],
    ]);
  });

  it('reports a drain that fails when the stop does not wait for it', async () => {
    const warnings: string[] = [];
    const gate = Promise.withResolvers<void>();
    const adapter = asBrokerAdapter(createMinimalBroker({ drain: () => gate.promise }), (line) =>
      warnings.push(line),
    );
    await expect(adapter.drainHandlers!('shared', 0)).resolves.toBe(0);
    expect(warnings).toEqual([]);
    gate.reject(new Error('busy'));
    await vi.waitFor(() => expect(warnings).toHaveLength(1));
    expect(warnings[0]).toMatch(/^Custom message broker did not drain: .*busy/);
  });

  it('drains a custom broker again when it is connected a second time', async () => {
    const drain = vi.fn((): Promise<void> => Promise.resolve());
    const adapter = asBrokerAdapter(createMinimalBroker({ drain }));
    const stop = async (): Promise<void> => {
      await adapter.drainHandlers!('shared', 50);
      await adapter.drainHandlers!('rest', 50);
      await adapter.disconnect();
    };
    await adapter.connect();
    await stop();
    expect(drain).toHaveBeenCalledTimes(1);
    await adapter.connect();
    await stop();
    expect(drain).toHaveBeenCalledTimes(2);
  });
});

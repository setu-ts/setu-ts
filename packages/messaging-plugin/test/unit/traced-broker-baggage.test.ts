/**
 * The traced broker writes the request's allowlisted baggage
 * beside its `traceparent`, and never invents entries of its own.
 *
 * @module
 * @since 0.14.0
 */
import { describe, expect, it } from 'vitest';
import type { ISubscription, ITelemetryService, ISpan, RequestOptions } from '@setu-ts/common';
import { BAGGAGE_HEADER, TRACEPARENT_HEADER } from '@setu-ts/common';
import type { MessageBrokerAdapter } from '../../src/brokers/message-broker.ts';
import { TracedBroker } from '../../src/tracing/traced-broker.ts';

const SPAN_CONTEXT = {
  traceId: 'a'.repeat(32),
  spanId: 'b'.repeat(16),
  traceFlags: '01',
};
const SPAN: ISpan = {
  setAttribute: () => SPAN,
  setAttributes: () => SPAN,
  setStatus: () => {},
  recordException: () => {},
  end: () => {},
  spanContext: () => SPAN_CONTEXT,
};

/** A telemetry service reporting a fixed active span context and baggage. */
function telemetry(baggage: Readonly<Record<string, string>> | undefined): ITelemetryService {
  return {
    withSpan<T>(_name: string, fn: (span: ISpan) => Promise<T>): Promise<T> {
      return fn(SPAN);
    },
    activeSpanContext: () => SPAN_CONTEXT,
    ...(baggage === undefined ? {} : { activeBaggage: () => baggage }),
  } as unknown as ITelemetryService;
}

/** An inner broker that records the headers a publish/request carried. */
function inner(): MessageBrokerAdapter & {
  published: Array<Readonly<Record<string, string>>>;
  requested: Array<Readonly<Record<string, string>>>;
} {
  const published: Array<Readonly<Record<string, string>>> = [];
  const requested: Array<Readonly<Record<string, string>>> = [];
  return {
    published,
    requested,
    connect: async () => {},
    disconnect: async () => {},
    isReady: () => true,
    drainHandlers: () => Promise.resolve(0),
    reachability: () => Promise.resolve(true),
    isHealthy: () => Promise.resolve(true),
    publish: async () => {},
    publishWithHeaders: (_topic, _message, headers) => {
      published.push(headers);
      return Promise.resolve();
    },
    subscribe: () => Promise.resolve({ unsubscribe: () => {} } as ISubscription),
    subscribeWithHeaders: () => Promise.resolve({ unsubscribe: () => {} } as ISubscription),
    subscribeBatch: () => Promise.resolve({ unsubscribe: () => {} } as ISubscription),
    request: <TReq, TRes>(_t: string, _m: TReq, _o?: RequestOptions) =>
      Promise.resolve(undefined as TRes),
    requestWithHeaders: <TReq, TRes>(
      _topic: string,
      _message: TReq,
      headers: Readonly<Record<string, string>>,
      _options?: RequestOptions,
    ) => {
      requested.push(headers);
      return Promise.resolve(undefined as TRes);
    },
    respond: <TReq, TRes>(
      _topic: string,
      _handler: (message: TReq, metadata: { topic: string }) => Promise<TRes>,
    ): Promise<ISubscription> => Promise.resolve({ unsubscribe: async () => {} } as ISubscription),
  };
}

describe('TracedBroker consumer baggage allowlist', () => {
  let handler:
    | ((
        message: unknown,
        metadata: { topic: string; headers?: Readonly<Record<string, string>> },
      ) => Promise<void>)
    | undefined;
  let spanOptions: Array<Record<string, unknown>> = [];

  function subscribeInner(): MessageBrokerAdapter {
    return {
      connect: async () => {},
      disconnect: async () => {},
      isReady: () => true,
      drainHandlers: () => Promise.resolve(0),
      reachability: () => Promise.resolve(true),
      isHealthy: () => Promise.resolve(true),
      publish: async () => {},
      publishWithHeaders: async () => {},
      subscribe: () => Promise.resolve({ unsubscribe: () => {} } as ISubscription),
      subscribeWithHeaders: (_topic, h) => {
        handler = async (message, metadata) => {
          await h(message as never, metadata);
        };
        return Promise.resolve({ unsubscribe: () => {} } as ISubscription);
      },
      subscribeBatch: () => Promise.resolve({ unsubscribe: () => {} } as ISubscription),
      request: <TReq, TRes>(_t: string, _m: TReq, _o?: RequestOptions) =>
        Promise.resolve(undefined as TRes),
      requestWithHeaders: <TReq, TRes>(
        _t: string,
        _m: TReq,
        _h: Readonly<Record<string, string>>,
        _o?: RequestOptions,
      ) => Promise.resolve(undefined as TRes),
      respond: <TReq, TRes>(
        _topic: string,
        _handler: (message: TReq, metadata: { topic: string }) => Promise<TRes>,
      ): Promise<ISubscription> =>
        Promise.resolve({ unsubscribe: async () => {} } as ISubscription),
    };
  }

  function telemetry(baggage: Readonly<Record<string, string>> | undefined): ITelemetryService {
    const span = {
      setAttribute: () => span,
      setAttributes: () => span,
      setStatus: () => {},
      recordException: () => {},
      end: () => {},
      spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: '01' }),
    } as unknown as ISpan;
    return {
      withSpan: <T>(
        _name: string,
        fn: (s: ISpan) => Promise<T>,
        options?: Record<string, unknown>,
      ) => {
        spanOptions.push(options ?? {});
        return fn(span);
      },
      activeSpanContext: () => undefined,
      ...(baggage === undefined
        ? {}
        : {
            activeBaggage: () => baggage,
            // The allowlist is exactly what produced the active entries.
            filterDeliveredBaggage: (entries: Readonly<Record<string, string>>) =>
              Object.fromEntries(Object.entries(entries).filter(([key]) => key in baggage)),
          }),
    } as unknown as ITelemetryService;
  }

  function respondInner(): MessageBrokerAdapter {
    return {
      connect: async () => {},
      disconnect: async () => {},
      isReady: () => true,
      drainHandlers: () => Promise.resolve(0),
      reachability: () => Promise.resolve(true),
      isHealthy: () => Promise.resolve(true),
      publish: async () => {},
      publishWithHeaders: async () => {},
      subscribe: () => Promise.resolve({ unsubscribe: () => {} } as ISubscription),
      subscribeWithHeaders: () => Promise.resolve({ unsubscribe: () => {} } as ISubscription),
      subscribeBatch: () => Promise.resolve({ unsubscribe: () => {} } as ISubscription),
      request: <TReq, TRes>(_t: string, _m: TReq, _o?: RequestOptions) =>
        Promise.resolve(undefined as TRes),
      requestWithHeaders: <TReq, TRes>(
        _t: string,
        _m: TReq,
        _h: Readonly<Record<string, string>>,
        _o?: RequestOptions,
      ) => Promise.resolve(undefined as TRes),
      respond: <TReq, TRes>(
        _topic: string,
        h: (message: TReq, metadata: { topic: string }) => Promise<TRes>,
      ): Promise<ISubscription> => {
        handler = async (message, metadata) => {
          await h(message as never, metadata as { topic: string });
        };
        return Promise.resolve({ unsubscribe: async () => {} } as ISubscription);
      },
    };
  }

  it('baggage OFF: the subscriber restores nothing', async () => {
    const broker = new TracedBroker(subscribeInner(), telemetry(undefined), 'memory');
    await broker.subscribe('orders', () => Promise.resolve());
    await handler?.(
      { id: 1 },
      {
        topic: 'orders',
        headers: {
          [TRACEPARENT_HEADER]: '00-' + 'a'.repeat(32) + '-0123456789abcdef-00',
          [BAGGAGE_HEADER]: 'tenant.id=t-1,user.email=x@y.z',
        },
      },
    );
    const options = spanOptions[0] as { parentContext?: { baggage?: unknown } };
    expect(options.parentContext?.baggage).toBeUndefined();
  });

  it('the allowlist keeps only accepted keys on the subscriber span', async () => {
    spanOptions = [];
    const broker = new TracedBroker(subscribeInner(), telemetry({ 'tenant.id': 't-1' }), 'memory');
    await broker.subscribe('orders', () => Promise.resolve());
    await handler?.(
      { id: 1 },
      {
        topic: 'orders',
        headers: {
          [TRACEPARENT_HEADER]: '00-' + 'a'.repeat(32) + '-0123456789abcdef-00',
          [BAGGAGE_HEADER]: 'tenant.id=t-1,user.email=x@y.z',
        },
      },
    );
    const options = spanOptions[0] as { parentContext?: { baggage?: Record<string, string> } };
    expect(options.parentContext?.baggage).toEqual({ 'tenant.id': 't-1' });
  });

  it('the responder restores the request delivered baggage through the same filter', async () => {
    spanOptions = [];
    const broker = new TracedBroker(respondInner(), telemetry({ 'tenant.id': 't-1' }), 'memory');
    await broker.respond('orders', () => Promise.resolve('ok'));
    await handler?.(
      { id: 1 },
      {
        topic: 'orders',
        headers: {
          [TRACEPARENT_HEADER]: '00-' + 'a'.repeat(32) + '-0123456789abcdef-00',
          [BAGGAGE_HEADER]: 'tenant.id=t-1,user.email=x@y.z',
        },
      },
    );
    const options = spanOptions[0] as { parentContext?: { baggage?: Record<string, string> } };
    expect(options.parentContext?.baggage).toEqual({ 'tenant.id': 't-1' });
  });

  it('baggage OFF: the responder restores nothing', async () => {
    spanOptions = [];
    const broker = new TracedBroker(respondInner(), telemetry(undefined), 'memory');
    await broker.respond('orders', () => Promise.resolve('ok'));
    await handler?.(
      { id: 1 },
      {
        topic: 'orders',
        headers: {
          [TRACEPARENT_HEADER]: '00-' + 'a'.repeat(32) + '-0123456789abcdef-00',
          [BAGGAGE_HEADER]: 'tenant.id=t-1,user.email=x@y.z',
        },
      },
    );
    const options = spanOptions[0] as { parentContext?: { baggage?: unknown } };
    expect(options.parentContext?.baggage).toBeUndefined();
  });
});

describe('TracedBroker baggage propagation', () => {
  it('publish writes traceparent beside the allowlisted baggage', async () => {
    const target = inner();
    const broker = new TracedBroker(
      target,
      telemetry({ 'tenant.id': 't-1', 'session.ref': 'abc' }),
      'memory',
    );
    await broker.publishWithHeaders('orders', { id: 1 }, { 'x-caller': 'yes' });
    expect(target.published[0]![TRACEPARENT_HEADER]).toBe(
      `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`,
    );
    expect(target.published[0]![BAGGAGE_HEADER]).toBe('tenant.id=t-1,session.ref=abc');
    // The caller's own header survives.
    expect(target.published[0]!['x-caller']).toBe('yes');
  });

  it('request writes the same headers', async () => {
    const target = inner();
    const broker = new TracedBroker(target, telemetry({ 'tenant.id': 't-1' }), 'memory');
    await broker.requestWithHeaders('orders', { id: 1 }, {});
    expect(target.requested[0]![TRACEPARENT_HEADER]).toBe(
      `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`,
    );
    expect(target.requested[0]![BAGGAGE_HEADER]).toBe('tenant.id=t-1');
  });

  it('writes no baggage header when the service reports none', async () => {
    const target = inner();
    const broker = new TracedBroker(target, telemetry(undefined), 'memory');
    await broker.publish('orders', { id: 1 });
    expect(target.published[0]![TRACEPARENT_HEADER]).toBe(
      `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`,
    );
    expect(target.published[0]![BAGGAGE_HEADER]).toBeUndefined();
    const empty = new TracedBroker(target, telemetry({}), 'memory');
    await empty.publish('orders', { id: 1 });
    expect(target.published[1]![BAGGAGE_HEADER]).toBeUndefined();
  });
});

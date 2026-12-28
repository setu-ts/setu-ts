/**
 * The traced queue writes the request's allowlisted
 * baggage beside its `traceparent` on enqueue, and the consumer span's parent
 * context carries delivered entries ONLY after the telemetry service's
 * allowlist filters them (the one shared gate). With baggage off, nothing is
 * restored; a re-enqueue inside the consumer forwards only accepted keys.
 *
 * @module
 * @since 0.14.0
 */
import { describe, expect, it } from 'vitest';
import type { IJob, ISpan, IQueue, ITelemetryService, SpanOptions } from '@setu-ts/common';
import { BAGGAGE_HEADER, TRACEPARENT_HEADER } from '@setu-ts/common';

import { TracedQueue } from '../../src/tracing/traced-queue.ts';

const SPAN_CONTEXT = {
  traceId: '0af7651916cd43dd8448eb211c80319c',
  spanId: 'b7ad6b7169203331',
  traceFlags: '01',
};

/**
 * A telemetry service with a fixed span context, allowlisted active baggage,
 * and a `filterDeliveredBaggage` applying the same allowlist to delivered
 * entries — exactly what the real service exposes when the option is on.
 * `undefined` baggage = the option is OFF: no `filterDeliveredBaggage`, no
 * `activeBaggage`.
 */
function telemetry(baggage: Readonly<Record<string, string>> | undefined): {
  service: ITelemetryService;
  spans: Array<{ name: string; options?: SpanOptions }>;
} {
  const spans: Array<{ name: string; options?: SpanOptions }> = [];
  const span = {
    setAttribute: () => span,
    setAttributes: () => span,
    setStatus: () => {},
    recordException: () => {},
    end: () => {},
    spanContext: () => SPAN_CONTEXT,
  } as unknown as ISpan;
  return {
    spans,
    service: {
      withSpan: <T>(name: string, fn: (s: ISpan) => Promise<T>, options?: SpanOptions) => {
        spans.push({ name, ...(options === undefined ? {} : { options }) });
        return fn(span);
      },
      activeSpanContext: () => SPAN_CONTEXT,
      ...(baggage === undefined
        ? {}
        : {
            activeBaggage: () => baggage,
            // The allowlist is exactly what produced the active entries.
            filterDeliveredBaggage: (entries: Readonly<Record<string, string>>) =>
              Object.fromEntries(Object.entries(entries).filter(([key]) => key in baggage)),
          }),
    } as unknown as ITelemetryService,
  };
}

/** A minimal inner queue recording adds and holding processors. */
function recordingQueue(): IQueue & {
  added: Array<{ name: string; data: unknown; options?: { headers?: Record<string, string> } }>;
  processors: Map<string, (job: IJob<unknown>) => void | Promise<void>>;
} {
  const added: Array<{
    name: string;
    data: unknown;
    options?: { headers?: Record<string, string> };
  }> = [];
  const processors = new Map<string, (job: IJob<unknown>) => void | Promise<void>>();
  return {
    added,
    processors,
    add: <T>(name: string, data: T, options?: { headers?: Record<string, string> }) => {
      added.push({ name, data, ...(options === undefined ? {} : { options }) });
      return Promise.resolve('job-1');
    },
    process: <T>(name: string, processor: (job: IJob<T>) => void | Promise<void>) => {
      processors.set(name, processor as (job: IJob<unknown>) => void | Promise<void>);
    },
    addRecurring: () => Promise.resolve(),
    removeRecurring: () => Promise.resolve(false),
    listRecurring: () => Promise.resolve([]),
    getJob: () => Promise.resolve(null),
  } as unknown as IQueue & {
    added: Array<{ name: string; data: unknown; options?: { headers?: Record<string, string> } }>;
    processors: Map<string, (job: IJob<unknown>) => void | Promise<void>>;
  };
}

/** An IJob literal with delivered headers. */
function jobOf(data: unknown, headers?: Record<string, string>): IJob {
  return {
    id: 'j-1',
    name: 'orders',
    data,
    attempts: 1,
    ...(headers === undefined ? {} : { headers }),
    signal: new AbortController().signal,
    updateProgress: () => Promise.resolve(),
  };
}

const DELIVERED = 'tenant.id=t-1,session.ref=abc,user.email=zoe%40example.com';

describe('TracedQueue baggage propagation', () => {
  it('enqueue writes traceparent beside the allowlisted baggage', async () => {
    const inner = recordingQueue();
    const { service } = telemetry({ 'tenant.id': 't-1', 'session.ref': 'abc' });
    await new TracedQueue(inner, service).add('orders', { id: 1 }, { headers: { 'x-own': 'y' } });
    const headers = inner.added[0]!.options!.headers!;
    expect(headers[TRACEPARENT_HEADER]).toBe(
      '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    );
    expect(headers[BAGGAGE_HEADER]).toBe('tenant.id=t-1,session.ref=abc');
    expect(headers['x-own']).toBe('y');
  });

  it('writes no baggage header when the service reports none', async () => {
    const inner = recordingQueue();
    const bare = telemetry(undefined);
    await new TracedQueue(inner, bare.service).add('orders', { id: 1 });
    expect(inner.added[0]!.options!.headers![BAGGAGE_HEADER]).toBeUndefined();
    const empty = telemetry({});
    await new TracedQueue(inner, empty.service).add('orders', { id: 2 });
    expect(inner.added[1]!.options!.headers![BAGGAGE_HEADER]).toBeUndefined();
  });

  it('baggage OFF: the consumer restores nothing, even with delivered entries', async () => {
    const inner = recordingQueue();
    const { service, spans } = telemetry(undefined);
    const traced = new TracedQueue(inner, service);
    traced.process('orders', () => Promise.resolve());
    await inner.processors.get('orders')!(
      jobOf(
        { id: 1 },
        {
          [TRACEPARENT_HEADER]: '00-0af7651916cd43dd8448eb211c80319c-0123456789abcdef-00',
          [BAGGAGE_HEADER]: DELIVERED,
        },
      ),
    );
    // The traceparent still re-parents; the baggage does not ride.
    const parent = spans[0]?.options?.parentContext;
    expect(parent?.traceId).toBe('0af7651916cd43dd8448eb211c80319c');
    expect(parent?.baggage).toBeUndefined();
  });

  it('an allowlist keeps only the accepted keys on the consumer span', async () => {
    const inner = recordingQueue();
    const { service, spans } = telemetry({ 'tenant.id': 't-1' });
    const traced = new TracedQueue(inner, service);
    traced.process('orders', () => Promise.resolve());
    await inner.processors.get('orders')!(
      jobOf(
        { id: 1 },
        {
          [TRACEPARENT_HEADER]: '00-0af7651916cd43dd8448eb211c80319c-0123456789abcdef-00',
          [BAGGAGE_HEADER]: DELIVERED,
        },
      ),
    );
    const parent = spans[0]?.options?.parentContext;
    expect(parent?.baggage).toEqual({ 'tenant.id': 't-1' });
  });

  it('a re-enqueue inside the consumer forwards only the accepted keys', async () => {
    const inner = recordingQueue();
    const { service } = telemetry({ 'tenant.id': 't-1' });
    const traced = new TracedQueue(inner, service);
    traced.process('orders', (job) => {
      const data = job.data as { id: number };
      return traced.add('retry', { id: data.id }, { headers: { [BAGGAGE_HEADER]: 'x.owned=y' } });
    });
    await inner.processors.get('orders')!(
      jobOf(
        { id: 1 },
        {
          [TRACEPARENT_HEADER]: '00-0af7651916cd43dd8448eb211c80319c-0123456789abcdef-00',
          [BAGGAGE_HEADER]: DELIVERED,
        },
      ),
    );
    // The only add ran inside the consumer span, so the outbound baggage is
    // the accepted filter — exactly `tenant.id=t-1`, with the refused keys
    // (`user.email`, `session.ref`) absent.
    const retry = inner.added[0]!.options!.headers!;
    expect(retry[BAGGAGE_HEADER]).toBe('tenant.id=t-1');
    expect(retry[BAGGAGE_HEADER]).not.toContain('user.email');
    expect(retry[BAGGAGE_HEADER]).not.toContain('session.ref');
  });
});

/**
 * The outbox stores the propagation it captured (`traceparent`
 * beside the allowlisted `baggage`) and the relay restores it onto its span's
 * parent context, so the publish propagates what the writer accepted.
 *
 * @module
 * @since 0.14.0
 */
import { describe, expect, it } from 'vitest';
import type { ISpan, ITelemetryService, SpanContext, SpanOptions } from '@setu-ts/common';
import { edit, outboxHarness, row } from '../../fixtures/outbox.ts';

const ACTIVE: SpanContext = {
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
  spanContext: () => ACTIVE,
};

/** Telemetry reporting a fixed active context plus allowlisted baggage. */
function telemetry(
  baggage: Readonly<Record<string, string>> | undefined,
): ITelemetryService & { relaySpanOptions: SpanOptions[] } {
  const relaySpanOptions: SpanOptions[] = [];
  return {
    relaySpanOptions,
    withSpan<T>(name: string, fn: (span: ISpan) => Promise<T>, options?: SpanOptions): Promise<T> {
      if (name.startsWith('outbox relay')) relaySpanOptions.push(options ?? {});
      return fn(SPAN);
    },
    activeSpanContext: () => ACTIVE,
    ...(baggage === undefined
      ? {}
      : {
          activeBaggage: () => baggage,
          // The allowlist is exactly what produced the active entries.
          filterDeliveredBaggage: (entries: Readonly<Record<string, string>>) =>
            Object.fromEntries(Object.entries(entries).filter(([key]) => key in baggage)),
        }),
  } as unknown as ITelemetryService & { relaySpanOptions: SpanOptions[] };
}

describe('outbox baggage propagation', () => {
  it('the write stores traceparent and the serialized allowed baggage', async () => {
    const h = await outboxHarness({
      telemetry: telemetry({ 'tenant.id': 't-1', 'session.ref': 'abc' }),
    });
    const id = await h.write({ key: 'order-1', n: 1 }, {});
    const stored = await row(h.db, id);
    expect(stored!.traceparent).toBe(`00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`);
    expect(stored!.baggage).toBe('tenant.id=t-1,session.ref=abc');
  });

  it('the relay restores the stored baggage onto its span parent context', async () => {
    const stub = telemetry({ 'tenant.id': 't-1' });
    const h = await outboxHarness({ telemetry: stub });
    await h.write({ key: 'order-1', n: 1 }, {});
    await h.sweep();
    const parent = stub.relaySpanOptions[0]?.parentContext;
    expect(parent?.traceId).toBe('a'.repeat(32));
    expect(parent?.baggage).toEqual({ 'tenant.id': 't-1' });
  });

  it('the relay filters stored baggage through the allowlist', async () => {
    // The stored row carries refused keys; the relay's telemetry allowlist
    // (the one shared gate) keeps only `tenant.id`.
    const stub = telemetry({ 'tenant.id': 't-1' });
    const h = await outboxHarness({ telemetry: stub });
    const id = await h.write({ key: 'order-1', n: 1 }, {});
    // Rewrite the row's baggage to smuggle refused keys, as a hostile writer would.
    await edit(h.db, id, { baggage: 'tenant.id=t-1,user.email=x%40y.z' });
    await h.sweep();
    const parent = stub.relaySpanOptions[0]?.parentContext;
    expect(parent?.baggage).toEqual({ 'tenant.id': 't-1' });
  });

  it('baggage off: the relay restores nothing', async () => {
    const stub = telemetry(undefined);
    const h = await outboxHarness({ telemetry: stub });
    await h.write({ key: 'order-1', n: 1 }, {});
    await h.sweep();
    // No stored baggage and no allowlist: the parent context stays bare.
    const parent = stub.relaySpanOptions[0]?.parentContext;
    expect(parent?.baggage).toBeUndefined();
  });

  it('stores no baggage when the service reports none, and the relay parents cleanly', async () => {
    const stub = telemetry(undefined);
    const h = await outboxHarness({ telemetry: stub });
    const id = await h.write({ key: 'order-1', n: 1 }, {});
    const stored = await row(h.db, id);
    expect(stored!.traceparent).toBe(`00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`);
    expect(stored!.baggage).toBeNull();
    await h.sweep();
    const parent = stub.relaySpanOptions[0]?.parentContext;
    expect(parent?.traceId).toBe('a'.repeat(32));
    expect(parent?.baggage).toBeUndefined();
  });
});

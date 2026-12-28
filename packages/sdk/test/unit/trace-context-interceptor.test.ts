import { describe, expect, it } from 'vitest';

import { createTraceContextInterceptor } from '../../src/trace/trace-context-interceptor.ts';

const TRACE_ID = '0123456789abcdef0123456789abcdef';
const SPAN_ID = '0123456789abcdef';

describe('createTraceContextInterceptor', () => {
  it('reads the active span per call and sets a valid traceparent', async () => {
    let spanId = SPAN_ID;
    const interceptor = createTraceContextInterceptor({
      activeSpanContext: () => ({ traceId: TRACE_ID, spanId, traceFlags: '01' }),
    });
    const first = { url: new URL('https://example.test'), headers: new Headers() };
    await interceptor(first);
    expect(first.headers.get('traceparent')).toBe(`00-${TRACE_ID}-${SPAN_ID}-01`);

    spanId = 'fedcba9876543210';
    const second = { url: new URL('https://example.test'), headers: new Headers() };
    await interceptor(second);
    expect(second.headers.get('traceparent')).toBe(`00-${TRACE_ID}-${spanId}-01`);
  });

  it('takes a function that carries a member, and refuses one that carries none', async () => {
    const source = Object.assign((): void => {}, {
      activeSpanContext: () => ({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: '01' }),
    });
    const ctx = { url: new URL('https://example.test'), headers: new Headers() };
    await createTraceContextInterceptor(source)(ctx);
    expect(ctx.headers.get('traceparent')).toBe(`00-${TRACE_ID}-${SPAN_ID}-01`);
    expect(() => createTraceContextInterceptor((() => {}) as never)).toThrow("'source'");
  });

  it('preserves a caller header', async () => {
    const interceptor = createTraceContextInterceptor({
      activeSpanContext: () => ({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: '01' }),
    });
    const ctx = {
      url: new URL('https://example.test'),
      headers: new Headers({ traceparent: 'caller' }),
    };
    await interceptor(ctx);
    expect(ctx.headers.get('traceparent')).toBe('caller');
  });

  it('omits absent, malformed, and all-zero contexts', async () => {
    const values = [
      undefined,
      { traceId: 'bad', spanId: SPAN_ID, traceFlags: '01' },
      { traceId: '0'.repeat(32), spanId: SPAN_ID, traceFlags: '01' },
      { traceId: TRACE_ID, spanId: '0'.repeat(16), traceFlags: '01' },
      { traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: 'XX' },
    ];
    for (const value of values) {
      const interceptor = createTraceContextInterceptor({ activeSpanContext: () => value });
      const ctx = { url: new URL('https://example.test'), headers: new Headers() };
      await interceptor(ctx);
      expect(ctx.headers.has('traceparent')).toBe(false);
    }
  });

  it('writes the baggage the source reports beside the traceparent', async () => {
    const interceptor = createTraceContextInterceptor({
      activeSpanContext: () => ({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: '01' }),
      activeBaggage: () => ({ 'tenant.id': 't-1' }),
    });
    const ctx = { url: new URL('https://example.test'), headers: new Headers() };
    await interceptor(ctx);
    expect(ctx.headers.get('traceparent')).toBe(`00-${TRACE_ID}-${SPAN_ID}-01`);
    expect(ctx.headers.get('baggage')).toBe('tenant.id=t-1');
  });

  it('writes no baggage header when the source reports none, and keeps a caller one', async () => {
    const without = createTraceContextInterceptor({
      activeSpanContext: () => ({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: '01' }),
    });
    const plain = { url: new URL('https://example.test'), headers: new Headers() };
    await without(plain);
    expect(plain.headers.has('baggage')).toBe(false);

    const withEmpty = createTraceContextInterceptor({
      activeSpanContext: () => ({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: '01' }),
      activeBaggage: () => ({}),
    });
    const empty = { url: new URL('https://example.test'), headers: new Headers() };
    await withEmpty(empty);
    expect(empty.headers.has('baggage')).toBe(false);

    const callerWins = createTraceContextInterceptor({
      activeSpanContext: () => ({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: '01' }),
      activeBaggage: () => ({ 'tenant.id': 't-1' }),
    });
    const kept = {
      url: new URL('https://example.test'),
      headers: new Headers({ baggage: 'tenant.id=caller' }),
    };
    await callerWins(kept);
    expect(kept.headers.get('baggage')).toBe('tenant.id=caller');
  });
});

describe('caller-owned traceparent suppresses baggage', () => {
  it('writes no baggage beside a caller-supplied traceparent', async () => {
    const interceptor = createTraceContextInterceptor({
      activeSpanContext: () => ({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: '01' }),
      activeBaggage: () => ({ 'tenant.id': 't-1' }),
    });
    const ctx = {
      url: new URL('https://example.test'),
      headers: new Headers({
        traceparent: '00-c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1-c2c2c2c2c2c2c2c2-00',
      }),
    };
    await interceptor(ctx);
    expect(ctx.headers.get('traceparent')).toBe(
      '00-c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1-c2c2c2c2c2c2c2c2-00',
    );
    expect(ctx.headers.has('baggage')).toBe(false);
  });
});

it('calls span and baggage providers on their original object', async () => {
  const calls: string[] = [];
  class Source {
    readonly #calls = calls;
    activeSpanContext() {
      this.#calls.push('span');
      return { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: '01' };
    }
    activeBaggage() {
      this.#calls.push('baggage');
      return { tenant: 'example' };
    }
  }
  const context = { url: new URL('https://example.test'), headers: new Headers() };
  await createTraceContextInterceptor(new Source())(context);
  expect(calls).toEqual(['span', 'baggage']);
  expect(context.headers.get('baggage')).toBe('tenant=example');
});

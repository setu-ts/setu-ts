/** The caller's `tracestate` reaches the next service through a request's span. */
import { describe, expect, it } from 'vitest';
import { extractContextFromHeaders, traceHeaders } from '@setu-ts/common';
import type { SpanContext } from '@setu-ts/common';
import { loadOtelTracerProvider } from '../../src/tracing/tracer.ts';
import { TelemetryService } from '../../src/services/telemetry-service.ts';

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';

async function run(headers: Record<string, string>): Promise<[SpanContext, SpanContext]> {
  const host = await loadOtelTracerProvider({
    exporter: 'otlp',
    endpoint: 'http://127.0.0.1:9/v1/traces',
    sampling: { type: 'traceidratio', ratio: 0 },
  });
  const service = new TelemetryService(host);
  try {
    return await service.withSpan(
      'request',
      (span) => Promise.resolve([span.spanContext(), service.activeSpanContext()!]),
      { parentContext: extractContextFromHeaders(new Headers(headers)) },
    );
  } finally {
    await host.shutdown();
  }
}

describe('tracestate', () => {
  it('is carried on the span, on the active context, and into the outgoing headers', async () => {
    const [own, active] = await run({
      traceparent: `00-${TRACE_ID}-b7ad6b7169203331-00`,
      tracestate: 'vendor=value,broken,other=1',
    });
    for (const context of [own, active]) {
      expect(context).toMatchObject({ traceId: TRACE_ID, tracestate: 'vendor=value,other=1' });
      expect(traceHeaders(context).tracestate).toBe('vendor=value,other=1');
    }
  });

  it('is absent when the caller sent none', async () => {
    for (const context of await run({ traceparent: `00-${TRACE_ID}-b7ad6b7169203331-00` })) {
      expect(context).not.toHaveProperty('tracestate');
    }
  });
});

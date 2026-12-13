/**
 * M149 I5 — `SpanOptions.links` reach the OTel tracer as span links, and an
 * invalid context is skipped.
 *
 * The host's `startSpan` is driven against the real `@opentelemetry/api`,
 * `sdk-trace-base` and the `AsyncLocalStorageContextManager`, with an
 * in-memory exporter, so the links asserted are the ones OTel itself recorded
 * on the finished span. Each case carries a control: a span started with NO
 * links under the same conditions must finish with none, so a host that
 * dropped every link — or never read them — could not pass.
 *
 * @module
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TELEMETRY_CONTEXT_OPAQUE } from '@setu-ts/common';
import type { TelemetryContext } from '@setu-ts/common';
import type { TracerHost } from '../../src/interfaces/index.ts';
import {
  loadAsyncLocalStorageContextManager,
  registerContextManager,
} from '../../src/tracing/context-manager.ts';
import { buildTracerHost, setOtelApi } from '../../src/tracing/tracer.ts';
import type { OtelResourcesModule, OtelSdkModule } from '../../src/tracing/tracer.ts';

import * as api from '@opentelemetry/api';
import * as sdk from '@opentelemetry/sdk-trace-base';
import * as resources from '@opentelemetry/resources';

/** A finished span as the in-memory exporter reports it (SDK 2.x shape). */
interface FinishedSpan {
  readonly name: string;
  spanContext(): { traceId: string; spanId: string };
  readonly parentSpanContext?: { traceId: string; spanId: string };
  /** The span links OTel recorded, each carrying its linked context. */
  readonly links?: readonly { readonly context: { traceId: string; spanId: string } }[];
}

const exporter = new sdk.InMemorySpanExporter();
let host: TracerHost;

beforeAll(async () => {
  setOtelApi(api as unknown as Parameters<typeof setOtelApi>[0]);
  const outcome = await registerContextManager(
    api.context as unknown as Parameters<typeof registerContextManager>[0],
    loadAsyncLocalStorageContextManager,
  );
  expect(outcome.activated).toBe(true);
  host = buildTracerHost({
    sdkMod: sdk as unknown as OtelSdkModule,
    resourcesMod: resources as unknown as OtelResourcesModule,
    pluginOptions: { serviceName: 'span-links-test', exporter: 'console' },
    consoleExporterCtor: function () {
      return exporter;
    } as never,
    validated: true,
    contextActivation: true,
  });
});

afterAll(async () => {
  await host.shutdown();
  setOtelApi(null);
});

/** A context carrying a full span identity — a valid link target. */
const VALID_LINK: TelemetryContext = {
  _opaque: TELEMETRY_CONTEXT_OPAQUE,
  traceId: '0af7651916cd43dd8448eb211c80319c',
  spanId: 'b7ad6b7169203331',
  traceFlags: '01',
};

/** A second valid link, distinct from the first. */
const SECOND_LINK: TelemetryContext = {
  _opaque: TELEMETRY_CONTEXT_OPAQUE,
  traceId: '1af7651916cd43dd8448eb211c80319d',
  spanId: 'c7ad6b7169203332',
  traceFlags: '01',
};

/** An opaque context with no span identity — an invalid link target. */
const INVALID_LINK: TelemetryContext = { _opaque: TELEMETRY_CONTEXT_OPAQUE };

/** Starts and immediately ends a span through the host. */
function startAndEnd(name: string, options?: Parameters<TracerHost['startSpan']>[1]): void {
  (host.startSpan(name, options) as { end(): void }).end();
}

/** Ends every recorded span, returning the finished ones by name. */
function finished(): Map<string, FinishedSpan> {
  const spans = exporter.getFinishedSpans() as unknown as FinishedSpan[];
  return new Map(spans.map((span) => [span.name, span]));
}

describe('TracerHost.startSpan — links (real SDK)', () => {
  it('links every valid context to the started span', () => {
    exporter.reset();
    startAndEnd('linked', { links: [VALID_LINK, SECOND_LINK] });
    startAndEnd('control');

    const linked = finished().get('linked');
    const control = finished().get('control');
    expect(linked).toBeDefined();

    // Both valid contexts are recorded as links, in order.
    expect(linked?.links).toHaveLength(2);
    expect(linked?.links?.map((link) => link.context.spanId)).toEqual([
      VALID_LINK.spanId,
      SECOND_LINK.spanId,
    ]);
    expect(linked?.links?.map((link) => link.context.traceId)).toEqual([
      VALID_LINK.traceId,
      SECOND_LINK.traceId,
    ]);

    // Control: a span started without links records none.
    expect(control?.links ?? []).toHaveLength(0);
  });

  it('skips a link whose context carries no span identity', () => {
    exporter.reset();
    startAndEnd('linked', { links: [VALID_LINK, INVALID_LINK, SECOND_LINK] });

    const linked = finished().get('linked');
    // The invalid context is dropped; the two valid ones remain, in order.
    expect(linked?.links).toHaveLength(2);
    expect(linked?.links?.map((link) => link.context.spanId)).toEqual([
      VALID_LINK.spanId,
      SECOND_LINK.spanId,
    ]);
  });

  it('attaches links to a ROOT span, which has no parent', () => {
    exporter.reset();
    startAndEnd('rooted', { root: true, links: [VALID_LINK] });

    const rooted = finished().get('rooted');
    expect(rooted).toBeDefined();
    // Root: no parent, yet the link is still attached (links are independent
    // of the parent), exactly as the traced broker's batch span needs.
    expect(rooted?.parentSpanContext).toBeUndefined();
    expect(rooted?.links).toHaveLength(1);
    expect(rooted?.links?.[0]?.context.spanId).toBe(VALID_LINK.spanId);
  });
});

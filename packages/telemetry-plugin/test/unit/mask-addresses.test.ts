/** What a span exports of an address that carries a user and password. */
import { describe, expect, it } from 'vitest';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { addressMaskingProcessor, maskException } from '../../src/attributes/mask-addresses.ts';
import { buildTracerHost, type OtelSdkModule } from '../../src/tracing/tracer.ts';
import { TelemetryService } from '../../src/services/telemetry-service.ts';
import { createFakeTracerHost } from '../fixtures/fake-tracer-host.ts';

const ADDRESS = 'postgres://app:hunter2@db.internal:5432/shop';

describe('addresses in traces', () => {
  it('hides the password in every part of an exported span', async () => {
    const sdk = await import('@opentelemetry/sdk-trace');
    const resources = await import('@opentelemetry/resources');
    const exporter = new InMemorySpanExporter();
    const host = buildTracerHost({
      sdkMod: sdk as unknown as OtelSdkModule,
      resourcesMod: resources as never,
      pluginOptions: { exporter: 'console' },
      consoleExporterCtor: class {
        constructor() {
          return exporter;
        }
      } as never,
    });
    const service = new TelemetryService(host);
    const failure = Object.assign(new Error(`connect failed: ${ADDRESS}`), {
      code: 'ECONNREFUSED',
    });
    await expect(
      service.withSpan(
        'query',
        (span) => {
          span.setAttribute('one', ADDRESS);
          span.setAttributes({ many: [ADDRESS, 'plain'], count: 3 });
          return Promise.reject(failure);
        },
        { attributes: { start: ADDRESS } },
      ),
    ).rejects.toBe(failure);
    // A span an instrumentation library writes, past this package's own calls.
    const raw = (
      host.otelProvider as { getTracer(name: string): { startSpan(name: string): never } }
    )
      .getTracer('library')
      .startSpan(`GET ${ADDRESS}`) as import('@opentelemetry/sdk-trace').Span;
    raw.setAttribute('db.connection_string', ADDRESS);
    raw.addEvent('retry', { target: ADDRESS });
    raw.addEvent('plain');
    raw.setStatus({ code: 2, message: `no answer from ${ADDRESS}` });
    raw.end();

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(2);
    for (const span of spans) {
      const text = JSON.stringify([span.name, span.attributes, span.events, span.status]);
      expect(text).toContain('db.internal');
      expect(text).not.toContain('hunter2');
    }
    expect(spans[0]!.attributes.count).toBe(3);
    expect(spans[0]!.events[0]!.attributes?.['exception.type']).toBe('ECONNREFUSED');
    expect(failure.message).toContain('hunter2');
    await host.shutdown();
  });

  it("hides it from an application's own tracer host too", async () => {
    const host = createFakeTracerHost();
    await expect(
      new TelemetryService(host).withSpan('query', () => {
        throw new Error(`no answer from ${ADDRESS}`);
      }),
    ).rejects.toThrow('hunter2');
    const recorded = host.recordedSpans[0]!.exceptions[0]!;
    expect(`${recorded.message}${recorded.stack}`).not.toContain('hunter2');
  });

  it('records an error with nothing to hide as it is', () => {
    const plain = new Error('no answer');
    expect(maskException(plain)).toBe(plain);
  });

  it('copies the name, and leaves out a stack the error does not have', () => {
    const error = new TypeError(`bad ${ADDRESS}`);
    delete error.stack;
    const copy = maskException(error);
    expect([copy.name, copy.stack]).toEqual(['TypeError', undefined]);
    expect(copy).not.toHaveProperty('code');
  });

  it('works with a processor list of its own', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [addressMaskingProcessor(), new SimpleSpanProcessor({ exporter })],
    });
    provider
      .getTracer('t')
      .startSpan('plain', { attributes: { n: 1, s: 'text' } })
      .end();
    await provider.forceFlush();
    expect(exporter.getFinishedSpans()[0]!.attributes).toEqual({ n: 1, s: 'text' });
    await provider.shutdown();
  });
});

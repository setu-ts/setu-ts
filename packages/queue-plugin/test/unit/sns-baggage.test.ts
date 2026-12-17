/**
 * The SNS publisher writes the request's allowlisted baggage
 * beside its `traceparent` on the SQS envelope headers.
 *
 * @module
 * @since 0.14.0
 */
import { describe, expect, it, vi } from 'vitest';
import type { ISpan, ITelemetryService, SpanOptions } from '@setu-ts/common';
import { BAGGAGE_HEADER, TRACEPARENT_HEADER } from '@setu-ts/common';

import { SnsPublisher } from '../../src/sns/sns-publisher.ts';
import type { ISnsTransport } from '../../src/sns/sns-publisher.ts';

const SPAN_CONTEXT = {
  traceId: '0af7651916cd43dd8448eb211c80319c',
  spanId: 'b7ad6b7169203331',
  traceFlags: '01',
};
const TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';

function telemetry(baggage: Readonly<Record<string, string>> | undefined): ITelemetryService {
  const span = {
    spanContext: () => SPAN_CONTEXT,
    setAttribute: () => span,
    setAttributes: () => span,
    setStatus: () => {},
    recordException: () => {},
    end: () => {},
  } as unknown as ISpan;
  return {
    withSpan: <T>(_name: string, fn: (s: ISpan) => Promise<T>, _options?: SpanOptions) => fn(span),
    activeSpanContext: () => SPAN_CONTEXT,
    ...(baggage === undefined ? {} : { activeBaggage: () => baggage }),
  } as unknown as ITelemetryService;
}

function makePublisher(telemetryService: ITelemetryService): {
  publisher: SnsPublisher;
  publish: ReturnType<typeof vi.fn<(topic: string, body: string) => Promise<string | undefined>>>;
} {
  const publish = vi.fn<(topic: string, body: string) => Promise<string | undefined>>(() =>
    Promise.resolve('mid'),
  );
  return {
    publisher: new SnsPublisher({
      topicArn: 'topic',
      telemetry: telemetryService,
      client: { publish, close: async () => {} } as unknown as ISnsTransport,
    }),
    publish,
  };
}

describe('SnsPublisher baggage propagation', () => {
  it('publishJob writes traceparent beside the allowlisted baggage', async () => {
    const { publisher, publish } = makePublisher(telemetry({ 'tenant.id': 't-1' }));
    await publisher.connect();
    await publisher.publishJob('build', null, { id: 'j1' });
    const headers = JSON.parse(publish.mock.calls[0]![1]).headers;
    expect(headers[TRACEPARENT_HEADER]).toBe(TRACEPARENT);
    expect(headers[BAGGAGE_HEADER]).toBe('tenant.id=t-1');
    await publisher.disconnect();
  });

  it('keeps caller headers and lets the framework headers win', async () => {
    const { publisher, publish } = makePublisher(telemetry({ 'tenant.id': 't-1' }));
    await publisher.connect();
    await publisher.publishJob('build', null, {
      id: 'j1',
      headers: { tenant: 'caller-tenant' },
    });
    const headers = JSON.parse(publish.mock.calls[0]![1]).headers;
    expect(headers[TRACEPARENT_HEADER]).toBe(TRACEPARENT);
    expect(headers[BAGGAGE_HEADER]).toBe('tenant.id=t-1');
    expect(headers['tenant']).toBe('caller-tenant');
    await publisher.disconnect();
  });

  it('writes no baggage header when the service reports none or empty', async () => {
    for (const baggage of [undefined, {}]) {
      const { publisher, publish } = makePublisher(telemetry(baggage));
      await publisher.connect();
      await publisher.publishJob('build', null, { id: 'j1' });
      const headers = JSON.parse(publish.mock.calls[0]![1]).headers;
      expect(headers[TRACEPARENT_HEADER]).toBe(TRACEPARENT);
      expect(headers[BAGGAGE_HEADER]).toBeUndefined();
      await publisher.disconnect();
    }
  });
});

/**
 * Integration: the real OTLP exporter pushes the registry's points to a
 * local OTLP/HTTP receiver (an in-process HTTP server), and the test reads the
 * exported points back out of the protobuf body.
 *
 * The reader here is a minimal OTLP protobuf walker — varint keys,
 * length-delimited messages — sufficient for the two assertions this test
 * makes: the metric's name, and the counter's exported value. It is test-only;
 * the plugin never parses protobuf.
 *
 * @module
 * @since 0.14.0
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MetricsService } from '../../src/services/metrics-service.ts';
import type { Counter } from '../../src/metrics/counter.ts';

import { createOtlpMetricsExport } from '../../src/export/otlp-producer.ts';

/** One captured OTLP/HTTP export request. */
interface CapturedExport {
  contentType: string | undefined;
  body: Buffer;
}

/** OTLP protobuf wire types. */
const WIRE_VARINT = 0;
const WIRE_I64 = 1;
const WIRE_LEN = 2;

function readVarint(buffer: Buffer, offset: number): [number, number] {
  let value = 0;
  let shift = 0;
  let at = offset;
  for (;;) {
    const byte = buffer[at]!;
    value += (byte & 0x7f) * Math.pow(2, shift);
    at++;
    if ((byte & 0x80) === 0) return [value, at];
    shift += 7;
  }
}

/** A field of a protobuf message. */
interface Field {
  readonly number: number;
  readonly wire: number;
  /** Length-delimited bytes, when the field carries them. */
  readonly bytes?: Buffer;
  /** The varint or fixed64 payload, when the field carries one. */
  readonly value?: number | bigint;
}

function fieldsOf(message: Buffer): Field[] {
  const fields: Field[] = [];
  let at = 0;
  while (at < message.length) {
    const [key, afterKey] = readVarint(message, at);
    at = afterKey;
    const number = key >>> 3;
    const wire = key & 7;
    if (wire === WIRE_VARINT) {
      const [value, after] = readVarint(message, at);
      at = after;
      fields.push({ number, wire, value });
    } else if (wire === WIRE_I64) {
      fields.push({ number, wire, value: message.readBigInt64LE(at) });
      at += 8;
    } else if (wire === WIRE_LEN) {
      const [length, afterLength] = readVarint(message, at);
      at = afterLength;
      fields.push({ number, wire, bytes: message.subarray(at, at + length) });
      at += length;
    } else {
      // 32-bit fixed (5) or the start of a group — this producer emits neither.
      throw new TypeError(`unexpected wire type ${wire} at ${at}`);
    }
  }
  return fields;
}

/** The messages of a repeated message field, by field number. */
function messagesOf(message: Buffer, fieldNumber: number): Buffer[] {
  return fieldsOf(message)
    .filter((field) => field.number === fieldNumber && field.bytes !== undefined)
    .map((field) => field.bytes!);
}

/** The string value of a string field, by field number. */
function stringOf(message: Buffer, fieldNumber: number): string | undefined {
  const field = fieldsOf(message).find((f) => f.number === fieldNumber && f.bytes !== undefined);
  return field?.bytes?.toString('utf8');
}

/** The double of a fixed64 field, by field number. */
function doubleOf(message: Buffer, fieldNumber: number): number | undefined {
  const field = fieldsOf(message).find((f) => f.number === fieldNumber && f.wire === WIRE_I64);
  if (field?.value === undefined) return undefined;
  const scratch = Buffer.alloc(8);
  scratch.writeBigInt64LE(field.value as bigint);
  return scratch.readDoubleLE(0);
}

/** Walks an OTLP export request — protobuf wire or JSON — into names and sum values. */
function readExportedPoints(
  contentType: string | undefined,
  body: Buffer,
): { names: string[]; sums: number[] } {
  // The 0.302 exporter writes JSON unless told otherwise; both are OTLP/HTTP.
  if (contentType !== undefined && contentType.includes('application/json')) {
    const parsed = JSON.parse(body.toString('utf8')) as {
      resourceMetrics: Array<{
        scopeMetrics: Array<{
          scope: { name: string };
          metrics: Array<{
            name: string;
            sum?: { dataPoints: Array<{ asDouble?: number; asInt?: number }> };
            histogram?: {
              dataPoints: Array<{
                bucketCounts?: number[];
                explicitBounds?: number[];
                min?: number;
                max?: number;
                startTimeUnixNano?: string;
                timeUnixNano?: string;
              }>;
            };
          }>;
        }>;
      }>;
    };
    const names: string[] = [];
    const sums: number[] = [];
    for (const resourceMetrics of parsed.resourceMetrics ?? []) {
      for (const scopeMetrics of resourceMetrics.scopeMetrics ?? []) {
        for (const metric of scopeMetrics.metrics ?? []) {
          names.push(metric.name);
          for (const point of metric.sum?.dataPoints ?? []) {
            sums.push(point.asDouble ?? point.asInt ?? Number.NaN);
          }
        }
      }
    }
    return { names, sums };
  }
  const names: string[] = [];
  const sums: number[] = [];
  for (const resourceMetrics of messagesOf(body, 1)) {
    for (const scopeMetrics of messagesOf(resourceMetrics, 2)) {
      for (const metric of messagesOf(scopeMetrics, 2)) {
        const name = stringOf(metric, 1);
        if (name !== undefined) names.push(name);
        // Metric.data oneof: sum = field 7. Sum.data_points = field 1;
        // NumberDataPoint.as_double = field 4.
        for (const sum of messagesOf(metric, 7)) {
          for (const point of messagesOf(sum, 1)) {
            const value = doubleOf(point, 4);
            if (value !== undefined) sums.push(value);
          }
        }
      }
    }
  }
  return { names, sums };
}

describe('OTLP endpoint export', () => {
  let server: http.Server;
  let received: CapturedExport[];

  beforeAll(async () => {
    received = [];
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push({
          contentType: request.headers['content-type'],
          body: Buffer.concat(chunks),
        });
        response.writeHead(200, { 'content-type': 'application/x-protobuf' });
        response.end(Buffer.alloc(0));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
  });

  it('pushes the registry to the local receiver, and the receiver reads the points back', async () => {
    const port = (server.address() as AddressInfo).port;
    const service = new MetricsService();
    const counter = service.counter('probe_requests_total', { help: 'probe' }) as Counter;
    counter.inc(7);
    // A histogram and a summary too: the histogram exports, the summary does
    // not (OpenTelemetry JS has no summary data point).
    const histogram = service.histogram('probe_duration_seconds', {
      help: 'probe',
      buckets: [0.5, 1],
    });
    histogram.observe(0.25);
    service.summary('probe_summary', { help: 'probe' }).observe(1);

    const handle = await createOtlpMetricsExport(
      service,
      {
        endpoint: `http://127.0.0.1:${port}/v1/metrics`,
        serviceName: 'probe-app',
        instanceId: 'copy-1',
        resourceAttributes: {},
        intervalMs: 60000,
      },
      Date.now() - 5000,
      () => Date.now(),
      { runtime: { hrtime: () => 0 }, logger: () => undefined },
    );
    // The provider's shutdown runs the final collect + export, then stops the
    // interval — the reader's own bounds apply.
    await handle.shutdown();

    expect(received.length).toBeGreaterThanOrEqual(1);
    const exported = received[0]!;
    // OTLP/HTTP: the protobuf encoding, or the JSON one this exporter chose.
    expect(['application/x-protobuf', 'application/json']).toContain(exported.contentType);
    const { names, sums } = readExportedPoints(exported.contentType, exported.body);
    expect(names).toContain('probe_requests_total');
    expect(names).toContain('probe_duration_seconds');
    // The summary stayed out.
    expect(names).not.toContain('probe_summary');
    expect(sums).toContain(7);

    // The histogram exports per-bucket counts INCLUDING the overflow bucket,
    // with no fabricated min/max, and epoch timestamps near now.
    if (exported.contentType !== undefined && exported.contentType.includes('application/json')) {
      const doc = JSON.parse(exported.body.toString('utf8')) as {
        resourceMetrics: Array<{
          scopeMetrics: Array<{
            metrics: Array<{
              name: string;
              histogram?: { dataPoints: Array<Record<string, unknown>> };
            }>;
          }>;
        }>;
      };
      const histograms = doc.resourceMetrics.flatMap((r) =>
        r.scopeMetrics.flatMap((s) => s.metrics.filter((m) => m.name === 'probe_duration_seconds')),
      );
      expect(histograms).toHaveLength(1);
      const points = histograms[0]!.histogram!.dataPoints;
      expect(points).toHaveLength(1);
      const point = points[0]!;
      expect(point.bucketCounts).toEqual([1, 0, 0]);
      expect(point.explicitBounds).toEqual([0.5, 1]);
      expect(point).not.toHaveProperty('min');
      expect(point).not.toHaveProperty('max');
      const endNs = Number(point.timeUnixNano);
      expect(Number.isFinite(endNs)).toBe(true);
      // Within a minute of now (the nanos are epoch time).
      const nowSec = Date.now() / 1000;
      expect(Math.abs(endNs / 1e9 - nowSec)).toBeLessThan(60);
    }
  });
});

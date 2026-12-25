/**
 * What the OTLP trace exporter reports, on a clock the test controls.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { type ExportOutcome, reportExports } from '../../src/exporters/reporting-exporter.ts';
import type { SpanProcessorKind } from '../../src/interfaces/index.ts';
import { recordingLogger } from '../fixtures/recording-logger.ts';

const ENDPOINT = 'https://user:secret@collector.test:4318/v1/traces?key=secret';
const DOWN = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:4318'), {
  code: 'ECONNREFUSED',
});
const LIMIT = new Error('Concurrent export limit reached');

function setup(kind: SpanProcessorKind = 'simple', waitUntil?: (p: Promise<unknown>) => void) {
  const { logger, lines } = recordingLogger();
  let now = 1_000;
  let next: ExportOutcome | (() => never) = { code: 0 };
  const exporter = {
    marker: 'own',
    export(this: { marker: string }, _spans: unknown[], done: (r: ExportOutcome) => void) {
      expect(this.marker).toBe('own');
      if (typeof next === 'function') next();
      else done(next);
    },
  };
  reportExports(exporter, ENDPOINT, kind, {
    runtime: { hrtime: () => now, ...(waitUntil === undefined ? {} : { waitUntil }) },
    logger: () => logger,
  });
  return {
    lines,
    /** Exports once at `at` ms and returns what the SDK is told. */
    run(at: number, result: ExportOutcome | (() => never)): ExportOutcome | undefined {
      now = 1_000 + at;
      next = result;
      let told: ExportOutcome | undefined;
      exporter.export([], (r) => (told = r));
      return told;
    },
  };
}

describe('reportExports', () => {
  it('keeps a throwing logger away from the SDK, and the error of the export', () => {
    const down = new Error('the export itself');
    for (const answer of ['calls back', 'throws'] as const) {
      const exporter = {
        export(_spans: unknown[], done: (r: ExportOutcome) => void) {
          if (answer === 'throws') throw down;
          done({ code: 1, error: down });
        },
      };
      reportExports(exporter, ENDPOINT, 'simple', {
        runtime: { hrtime: () => 0 },
        logger: () => {
          throw new Error('logger down');
        },
      });
      const told: ExportOutcome[] = [];
      const run = () => exporter.export([], (r) => told.push(r));
      if (answer === 'throws') expect(run).toThrow(down);
      else expect(run).not.toThrow();
      expect(told).toHaveLength(answer === 'throws' ? 0 : 1);
    }
  });

  it('writes one warn for an outage and one info when it is over', () => {
    const { run, lines } = setup();
    const failure = { code: 1, error: DOWN };
    expect(run(0, { code: 0 })).toEqual({ code: 0 });
    expect(run(10, failure)).toBe(failure);
    for (let at = 20; at < 500; at += 10) run(at, failure);
    run(490 + 59_999, { code: 0 });
    expect(lines).toHaveLength(1);
    run(490 + 60_000, { code: 0 });
    run(490 + 60_001, { code: 0 });
    expect(lines).toEqual([
      {
        level: 'warn',
        message: 'Traces could not be exported and are lost until the collector answers',
        metadata: {
          endpoint: 'https://collector.test:4318',
          error: 'Error',
          code: 'ECONNREFUSED',
        },
      },
      {
        level: 'info',
        message: 'Traces are exported again',
        metadata: { endpoint: 'https://collector.test:4318' },
      },
    ]);
    run(200_000, failure);
    expect(lines).toHaveLength(3);
  });

  it('writes one line for failures and successes that alternate', () => {
    const { run, lines } = setup();
    for (let i = 0; i < 400; i++) run(i * 1_000, i % 2 === 0 ? { code: 1 } : { code: 0 });
    expect(lines.map((line) => line.level)).toEqual(['warn']);
    expect(lines[0]!.metadata).toEqual({ endpoint: 'https://collector.test:4318' });
  });

  it.each([
    ['simple', "Set spanProcessor: 'batch'."],
    ['batch', "Raise 'batch.maxExportBatchSize', or flush less often."],
  ] as const)('reports the exporter limit apart, with advice for %s', (kind, advice) => {
    const { run, lines } = setup(kind);
    run(0, { code: 1, error: DOWN });
    run(1, { code: 1, error: LIMIT });
    run(2, { code: 1, error: LIMIT });
    expect(lines.map((line) => line.message)).toEqual([
      'Traces could not be exported and are lost until the collector answers',
      `Traces are dropped: too many exports run at once. ${advice}`,
    ]);
    run(70_000, { code: 0 });
    expect(lines.slice(2).map((line) => line.message)).toEqual([
      'Traces are exported again',
      'Traces are no longer dropped',
    ]);
  });

  it('never writes the message of a failure, which may quote a header', () => {
    const { run, lines } = setup();
    const error = new TypeError('Bearer secret is an invalid header value', {
      cause: Object.assign(new Error('invalid header'), { code: 'UND_ERR_INVALID_ARG' }),
    });
    run(0, { code: 1, error });
    expect(lines[0]!.metadata).toEqual({
      endpoint: 'https://collector.test:4318',
      error: 'TypeError',
      code: 'UND_ERR_INVALID_ARG',
    });
    expect(JSON.stringify(lines)).not.toContain('secret');
  });

  it('holds the invocation until the export has settled, and no longer', async () => {
    const held: Promise<unknown>[] = [];
    const { run } = setup('simple', (promise) => held.push(promise));
    run(0, { code: 1, error: DOWN });
    expect(held).toHaveLength(1);
    await expect(held[0]).resolves.toBeUndefined();
  });

  it('reports an exporter that throws, lets the error through and releases the invocation', async () => {
    const held: Promise<unknown>[] = [];
    const { run, lines } = setup('simple', (promise) => held.push(promise));
    expect(() =>
      run(0, () => {
        throw DOWN;
      }),
    ).toThrow(DOWN);
    expect(lines).toHaveLength(1);
    await expect(held[0]).resolves.toBeUndefined();
  });

  it('exports when waitUntil throws', () => {
    const { run } = setup('simple', () => {
      throw new Error('outside a request');
    });
    expect(run(0, { code: 0 })).toEqual({ code: 0 });
  });

  it('recognises the limit of the installed exporter', async () => {
    const { OTLPTraceExporter } = await import('@opentelemetry/exporter-trace-otlp-http');
    const { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } =
      await import('@opentelemetry/sdk-trace');
    const memory = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: memory })],
    });
    provider.getTracer('t').startSpan('s').end();
    await provider.forceFlush();
    const { logger, lines } = recordingLogger();
    // Port 9 answers nothing useful; only the 31st export's refusal matters.
    const exporter = new OTLPTraceExporter({
      url: 'http://127.0.0.1:9/v1/traces',
      timeoutMillis: 50,
    });
    reportExports(exporter as never, 'http://127.0.0.1:9/v1/traces', 'simple', {
      runtime: { hrtime: () => 0 },
      logger: () => logger,
    });
    for (let i = 0; i < 31; i++) exporter.export(memory.getFinishedSpans(), () => {});
    expect(lines.map((line) => line.message)).toEqual([
      "Traces are dropped: too many exports run at once. Set spanProcessor: 'batch'.",
    ]);
    await exporter.shutdown();
  });
});

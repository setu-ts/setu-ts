/**
 * What the OTLP metrics export reports, on a clock the test controls.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { ILogger } from '@setu-ts/common';
import { type ExportOutcome, reportPushes } from '../../src/export/push-report.ts';

const ENDPOINT = 'https://user:secret@collector.test:4318/v1/metrics?key=secret';
const FIELDS = { endpoint: 'https://collector.test:4318' };

function setup() {
  const lines: unknown[][] = [];
  const logger = {
    warn: (...line: unknown[]) => lines.push(['warn', ...line]),
    info: (...line: unknown[]) => lines.push(['info', ...line]),
  } as unknown as ILogger;
  let now = 0;
  let next: ExportOutcome | Error = { code: 0 };
  const exporter = {
    export(_metrics: unknown, done: (result: ExportOutcome) => void): void {
      if (next instanceof Error) throw next;
      done(next);
    },
    selectAggregationTemporality: () => 'own',
  };
  reportPushes(exporter, ENDPOINT, { runtime: { hrtime: () => now }, logger: () => logger });
  return {
    exporter,
    lines,
    run(at: number, result: ExportOutcome | Error): ExportOutcome | undefined {
      now = at;
      next = result;
      let told: ExportOutcome | undefined;
      exporter.export({}, (r) => (told = r));
      return told;
    },
  };
}

describe('reportPushes', () => {
  it('keeps a throwing logger away from the SDK, and the error of the export', () => {
    const down = new Error('the export itself');
    for (const answer of ['calls back', 'throws'] as const) {
      const exporter = {
        export(_metrics: unknown, done: (r: ExportOutcome) => void): void {
          if (answer === 'throws') throw down;
          done({ code: 1, error: down });
        },
      };
      reportPushes(exporter, ENDPOINT, {
        runtime: { hrtime: () => 0 },
        logger: () => {
          throw new Error('logger down');
        },
      });
      const told: ExportOutcome[] = [];
      const run = () => exporter.export({}, (r) => told.push(r));
      if (answer === 'throws') expect(run).toThrow(down);
      else expect(run).not.toThrow();
      expect(told).toHaveLength(answer === 'throws' ? 0 : 1);
    }
  });

  it('writes one warn for an outage and one info when it is over', () => {
    const { run, lines } = setup();
    const failure = {
      code: 1,
      error: Object.assign(new Error('Bearer secret'), { code: 'ECONNREFUSED' }),
    };
    run(0, { code: 0 });
    expect(run(1_000, failure)).toBe(failure);
    run(61_000, failure);
    run(120_999, { code: 0 });
    expect(lines).toHaveLength(1);
    run(121_000, { code: 0 });
    run(181_000, { code: 0 });
    expect(lines).toEqual([
      [
        'warn',
        'Metrics could not be exported; the next export sends the current totals',
        { ...FIELDS, error: 'Error', code: 'ECONNREFUSED' },
      ],
      ['info', 'Metrics are exported again', FIELDS],
    ]);
  });

  it('writes one line for failures and successes that alternate', () => {
    const { run, lines } = setup();
    for (let i = 0; i < 400; i++) run(i * 1_000, { code: i % 2 === 0 ? 1 : 0 });
    expect(lines).toEqual([['warn', expect.any(String), FIELDS]]);
  });

  it('reads the code of the cause, and never writes the message', () => {
    const { run, lines } = setup();
    const cause = Object.assign(new Error('secret'), { code: 401 });
    run(0, { code: 1, error: new TypeError('Bearer secret', { cause }) });
    expect(lines[0]![2]).toEqual({ ...FIELDS, error: 'TypeError', code: 401 });
  });

  it('reports an exporter that throws, and lets the error through', () => {
    const { run, lines } = setup();
    const error = new Error('broken');
    expect(() => run(0, error)).toThrow(error);
    expect(lines).toEqual([['warn', expect.any(String), { ...FIELDS, error: 'Error' }]]);
  });

  it('leaves the aggregation selectors alone', () => {
    expect(setup().exporter.selectAggregationTemporality()).toBe('own');
  });
});

/**
 * OpenMetrics renderer tests: both formats' names are pinned field by
 * field — the OpenMetrics 1.0.0 body (counter family named without `_total`,
 * exemplars on `_total` and `_bucket`, `# EOF`) and the unchanged 0.0.4 body —
 * plus the Accept check that picks between them.
 *
 * @module
 * @since 0.14.0
 */
import { describe, expect, it } from 'vitest';
import type { MetricSnapshot } from '../../src/interfaces/index.ts';
import { renderPrometheus } from '../../src/renderers/prometheus-renderer.ts';
import { renderOpenMetrics } from '../../src/renderers/openmetrics-renderer.ts';
import { acceptsOpenMetrics } from '../../src/renderers/accepts-openmetrics.ts';
import { ExemplarStore } from '../../src/services/exemplar-store.ts';
import type { ITelemetryService, SpanContext } from '@setu-ts/common';

/** A telemetry service whose active span context is the given one. */
function serviceOf(active: SpanContext | undefined): ITelemetryService {
  return {
    withSpan: <T>(_n: string, fn: (s: never) => Promise<T>): Promise<T> => fn(undefined as never),
    activeSpanContext: () => active,
  };
}

const SAMPLED = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: '01' };
const UNSAMPLED = { traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), traceFlags: '00' };

function counterSnapshot(): MetricSnapshot {
  return {
    name: 'http_requests_total',
    type: 'counter',
    help: 'total requests',
    labels: ['method'],
    values: new Map([['["method","GET"]', { value: 5, labels: { method: 'GET' } }]]),
  };
}

function histogramSnapshot(): MetricSnapshot {
  return {
    name: 'http_request_duration_seconds',
    type: 'histogram',
    help: 'request duration',
    labels: [] as readonly string[],
    values: new Map([
      [
        '',
        {
          value: 9,
          sum: 4.5,
          buckets: new Map<number, number>([
            [0.5, 3],
            [Number.POSITIVE_INFINITY, 9],
          ]),
        },
      ],
    ]),
  };
}

describe('OpenMetrics renderer', () => {
  it('names the counter family without _total and keeps the sample named', () => {
    const body = renderOpenMetrics([counterSnapshot()]);
    expect(body).toBe(
      [
        '# HELP http_requests total requests',
        '# TYPE http_requests counter',
        'http_requests_total{method="GET"} 5',
        '# EOF',
        '',
      ].join('\n'),
    );
    // A counter registered without the suffix: the sample gains it.
    const unsuffixed = renderOpenMetrics([{ ...counterSnapshot(), name: 'things' }]);
    expect(unsuffixed).toContain('# TYPE things counter');
    expect(unsuffixed).toContain('things_total{method="GET"} 5');
  });

  it('writes the exemplar on the _total line, with the sampled ids and the observed value', () => {
    const exemplars = new ExemplarStore(() => serviceOf(SAMPLED));
    exemplars.counter('http_requests_total', '["method","GET"]', 2);
    const body = renderOpenMetrics([counterSnapshot()], exemplars);
    expect(body).toContain(
      'http_requests_total{method="GET"} 5 # {trace_id="' +
        'a'.repeat(32) +
        '",span_id="' +
        'b'.repeat(16) +
        '"} 2',
    );
  });

  it('writes per-bucket exemplars on the _bucket lines, keyed by the bound', () => {
    const exemplars = new ExemplarStore(() => serviceOf(SAMPLED));
    exemplars.histogram('http_request_duration_seconds', '', 0.5, 0.25);
    exemplars.histogram('http_request_duration_seconds', '', Number.POSITIVE_INFINITY, 5);
    const body = renderOpenMetrics([histogramSnapshot()], exemplars);
    expect(body).toContain(
      'http_request_duration_seconds_bucket{le="0.5"} 3 # {trace_id="' +
        'a'.repeat(32) +
        '",span_id="' +
        'b'.repeat(16) +
        '"} 0.25',
    );
    expect(body).toContain(
      'http_request_duration_seconds_bucket{le="+Inf"} 9 # {trace_id="' +
        'a'.repeat(32) +
        '",span_id="' +
        'b'.repeat(16) +
        '"} 5',
    );
    // _sum and _count carry no exemplar.
    expect(body).toContain('http_request_duration_seconds_sum 4.5\n');
    expect(body).toContain('http_request_duration_seconds_count 9');
  });

  it('records nothing for an unsampled or absent active span', () => {
    const unsampled = new ExemplarStore(() => serviceOf(UNSAMPLED));
    unsampled.counter('http_requests_total', '["method","GET"]', 2);
    expect(unsampled.counterFor('http_requests_total', '["method","GET"]')).toBeUndefined();
    const absent = new ExemplarStore(() => serviceOf(undefined));
    absent.counter('http_requests_total', '["method","GET"]', 2);
    absent.histogram('http_request_duration_seconds', '', 0.5, 1);
    expect(absent.counterFor('http_requests_total', '["method","GET"]')).toBeUndefined();
    expect(absent.histogramFor('http_request_duration_seconds', '', 0.5)).toBeUndefined();
  });

  it('resolves the telemetry capability once, then reads the span fresh per observation', () => {
    const serviceLookups = { count: 0 };
    const spanReads = { count: 0 };
    let current: { traceId: string; spanId: string; traceFlags: string } = {
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      traceFlags: '01',
    };
    const store = new ExemplarStore(() => {
      serviceLookups.count++;
      return {
        withSpan: <T>(_n: string, fn: (s: never) => Promise<T>): Promise<T> =>
          fn(undefined as never),
        // Counted here: the span context is read FRESH per observation.
        activeSpanContext: () => {
          spanReads.count++;
          return current;
        },
      };
    });
    expect(serviceLookups.count).toBe(0);
    store.counter('http_requests_total', 'k', 1);
    expect(serviceLookups.count).toBe(1);
    expect(spanReads.count).toBe(1);
    // A second span: the SECOND observation records the SECOND span's ids.
    current = { traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), traceFlags: '01' };
    store.counter('http_requests_total', 'k', 1);
    expect(serviceLookups.count).toBe(1);
    expect(spanReads.count).toBe(2);
    const exemplar = store.counterFor('http_requests_total', 'k')!;
    expect(exemplar.traceId).toBe('c'.repeat(32));
    expect(exemplar.spanId).toBe('d'.repeat(16));
    // The capability lookup is not repeated per observation.
    expect(serviceLookups.count).toBe(1);
    store.histogram('http_requests_total', 'k', 1, 1);
    expect(spanReads.count).toBe(3);
  });

  it('an observation before the capability exists does not fix "absent" forever', () => {
    let registered = false;
    let lookups = 0;
    const store = new ExemplarStore(() => {
      lookups++;
      return registered
        ? serviceOf({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: '01' })
        : undefined;
    });
    store.counter('http_requests_total', 'k', 1);
    expect(store.counterFor('http_requests_total', 'k')).toBeUndefined();
    // The capability arrives later: the next observation finds it.
    registered = true;
    store.counter('http_requests_total', 'k', 2);
    expect(store.counterFor('http_requests_total', 'k')?.value).toBe(2);
    // Once found, no further registry lookups.
    const after = lookups;
    store.counter('http_requests_total', 'k', 3);
    expect(lookups).toBe(after);
  });

  it('keeps unlabeled counters and matching histogram buckets on their own spans', () => {
    const other = { traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), traceFlags: '01' };
    let current = SAMPLED;
    const store = new ExemplarStore(() => ({
      withSpan: serviceOf(SAMPLED).withSpan,
      activeSpanContext: () => current,
    }));
    const counter = { ...counterSnapshot(), labels: [], values: new Map([['', { value: 5 }]]) };
    store.counter(counter.name, '', 2);
    store.histogram('http_request_duration_seconds', '', 0.5, 0.25);
    current = other;
    store.counter('other_total', '', 9);
    store.histogram('other_duration', '', 0.5, 0.45);

    const body = renderOpenMetrics(
      [counter, { ...counter, name: 'other_total' }, histogramSnapshot()],
      store,
    );
    const samples = body.split('\n');
    expect(samples.find((line) => line.startsWith('http_requests_total '))).toContain(
      `span_id="${SAMPLED.spanId}"`,
    );
    expect(samples.find((line) => line.startsWith('other_total '))).toContain(
      `span_id="${other.spanId}"`,
    );
    expect(
      samples.find((line) => line.startsWith('http_request_duration_seconds_bucket{le="0.5"}')),
    ).toContain(`span_id="${SAMPLED.spanId}"`);
  });

  it('replaces bare carriage returns in HELP text', () => {
    const body = renderOpenMetrics([{ ...counterSnapshot(), help: 'first\rsecond' }]);
    expect(body).toContain('# HELP http_requests first�0dsecond\n');
    expect(body).not.toContain('\r');
  });

  it('the empty registry renders the EOF terminator alone', () => {
    expect(renderOpenMetrics([])).toBe('# EOF\n');
  });

  it('renders a histogram with no exemplar lookup, leaving the bucket lines bare', () => {
    const body = renderOpenMetrics([histogramSnapshot()]);
    expect(body).toContain('http_request_duration_seconds_bucket{le="0.5"} 3');
    expect(body).not.toContain('trace_id');
  });

  it('defaults missing optional values to 0 and empty bucket sets', () => {
    // The optional arms: a counter whose entry carries no value, a gauge the
    // same way, a summary without quantiles, and a histogram whose value
    // entry has no bucket map.
    const counter: MetricSnapshot = {
      name: 'bare_counter_total',
      type: 'counter',
      help: 'bare',
      labels: [] as readonly string[],
      values: new Map([['', { value: undefined as unknown as number }]]),
    };
    const gauge: MetricSnapshot = {
      name: 'bare_gauge',
      type: 'gauge',
      help: 'bare',
      labels: [] as readonly string[],
      values: new Map([['', { value: undefined as unknown as number }]]),
    };
    // A summary without quantiles: only `_sum`/`_count` render.
    const summary: MetricSnapshot = {
      name: 'bare_summary',
      type: 'summary',
      help: 'bare',
      labels: [] as readonly string[],
      values: new Map([['', { value: 2, sum: 3 }]]),
    };
    const histogram: MetricSnapshot = {
      name: 'bare_histogram',
      type: 'histogram',
      help: 'bare',
      labels: [] as readonly string[],
      values: new Map([['', { value: 2, sum: 1 }]]),
    };
    const body = renderOpenMetrics([counter, gauge, summary, histogram]);
    expect(body).toContain('bare_counter_total 0');
    expect(body).toContain('bare_gauge 0');
    expect(body).toContain('bare_summary_sum 3');
    // A value entry with no bucket map renders sum/count only.
    expect(body).not.toContain('bare_histogram_bucket');
    expect(body).toContain('bare_histogram_sum 1');
  });

  it('the body carries no blank line and escapes HELP per the OpenMetrics grammar', () => {
    const quoted: MetricSnapshot = {
      name: 'weird_total',
      type: 'counter',
      help: 'says "hi"\nnewline\\slash',
      labels: [] as readonly string[],
      values: new Map([['', { value: 1 }]]),
    };
    const gauge: MetricSnapshot = {
      name: 'depth_gauge',
      type: 'gauge',
      help: 'depth',
      labels: [] as readonly string[],
      values: new Map([['', { value: 3 }]]),
    };
    const body = renderOpenMetrics([quoted, gauge, histogramSnapshot()]);
    // Prometheus' OpenMetrics parser treats a blank line as a fatal error.
    expect(body).not.toContain('\n\n');
    // `"` and the newline are escaped per the OpenMetrics HELP grammar.
    expect(body).toContain('# HELP weird says \\"hi\\"\\nnewline\\\\slash');
  });

  it('renders gauge and summary families in their OpenMetrics shape', () => {
    const gauge: MetricSnapshot = {
      name: 'queue_depth',
      type: 'gauge',
      help: 'current depth',
      labels: [] as readonly string[],
      values: new Map([['', { value: 3 }]]),
    };
    const summary: MetricSnapshot = {
      name: 'rpc_duration_seconds',
      type: 'summary',
      help: 'rpc duration',
      labels: [] as readonly string[],
      values: new Map([
        [
          '',
          {
            value: 9,
            sum: 4.5,
            quantiles: new Map<number, number>([
              [0.5, 1.5],
              [0.9, 4],
            ]),
          },
        ],
      ]),
    };
    const body = renderOpenMetrics([gauge, summary]);
    expect(body).toContain('# TYPE queue_depth gauge');
    expect(body).toContain('queue_depth 3');
    expect(body).toContain('# TYPE rpc_duration_seconds summary');
    expect(body).toContain('rpc_duration_seconds{quantile="0.5"} 1.5');
    expect(body).toContain('rpc_duration_seconds{quantile="0.9"} 4');
    expect(body).toContain('rpc_duration_seconds_sum 4.5');
    expect(body).toContain('rpc_duration_seconds_count 9');
    expect(body.endsWith('# EOF\n')).toBe(true);
  });

  it('the 0.0.4 text keeps today\u2019s names, field by field', () => {
    const body = renderPrometheus([counterSnapshot()]);
    expect(body).toBe(
      [
        '# HELP http_requests_total total requests',
        '# TYPE http_requests_total counter',
        'http_requests_total{method="GET"} 5',
      ].join('\n') + '\n',
    );
    // No exemplars ever reach the 0.0.4 text, and it never carries # EOF.
    const exemplars = new ExemplarStore(() => serviceOf(SAMPLED));
    exemplars.counter('http_requests_total', '["method","GET"]', 2);
    expect(renderPrometheus([counterSnapshot()])).toBe(body);
    expect(body).not.toContain('# EOF');
  });
});

describe('acceptsOpenMetrics', () => {
  const openmetrics = (version: string | undefined, q?: string): string =>
    `application/openmetrics-text${version === undefined ? '' : `;version=${version}`}${q === undefined ? '' : `;${q}`}`;

  it('negotiates the two offered types by specificity then q, as a table', () => {
    const cases: readonly [string | null, boolean][] = [
      [null, false],
      ['', false],
      // Exact OpenMetrics: version absent or 1.0.0 only.
      [openmetrics(undefined), true],
      [openmetrics('1.0.0'), true],
      [openmetrics('2.0.0'), false],
      [openmetrics('0.9'), false],
      ['application/openmetrics-text;version=1.0.0;q=0, application/openmetrics-text;q=1', false],
      ['application/openmetrics-text;q=0.5, text/plain;version=0.0.4;q=0, text/plain;q=1', true],
      ['application/openmetrics-text;q=0.5, text/plain;version=4.0;q=1', true],
      // The q parameter name is case-insensitive; q=0 excludes the type.
      [openmetrics(undefined, 'q=0'), false],
      [openmetrics(undefined, 'Q=0'), false],
      // A malformed q skips the whole range.
      [openmetrics(undefined, 'q=abc'), false],
      [openmetrics(undefined, 'q='), false],
      // The q grammar is matched IN FULL — `0(\.\d{0,3})?|1(\.0{0,3})?` — so
      // a q outside it ignores the range instead of being prefix-parsed or
      // clamped: `2` is not 1, `0.5abc` is not 0.5, `.5` lacks its leading 0,
      // and a fourth decimal is past the grammar.
      [openmetrics(undefined, 'q=2'), false],
      [openmetrics(undefined, 'q=1.5'), false],
      [openmetrics(undefined, 'q=0.5abc'), false],
      [openmetrics(undefined, 'q=.5'), false],
      [openmetrics(undefined, 'q=0.1234'), false],
      [openmetrics(undefined, 'q=1'), true],
      [openmetrics(undefined, 'q=1.0'), true],
      [openmetrics(undefined, 'q=1.000'), true],
      [openmetrics(undefined, 'q=0.123'), true],
      // Each type takes its q from the most specific range naming it, q=0
      // included: a q=0 exact range refuses that type whatever a wildcard
      // says, and a q=0 wildcard does not refuse a type listed explicitly.
      ['text/plain;q=0, */*', true],
      [`${openmetrics(undefined, 'q=0.5')}, text/plain;q=0, */*`, true],
      [`${openmetrics(undefined, 'q=0')}, text/plain;q=1`, false],
      [`text/plain;q=0, application/*;q=1`, true],
      [`*/*;q=0, ${openmetrics(undefined)}`, true],
      [`application/*;q=0, ${openmetrics(undefined)}`, true],
      ['*/*;q=0, text/plain', false],
      [`${openmetrics(undefined)}, application/*;q=0`, true],
      // Exact-vs-exact: higher q wins, equal q keeps 0.0.4.
      [`${openmetrics(undefined, 'q=0.5')}, text/plain;q=0.4`, true],
      [`${openmetrics(undefined, 'q=0.4')}, text/plain;q=0.5`, false],
      [`${openmetrics(undefined, 'q=0.5')}, text/plain`, false],
      // Wildcards match the offered types at their q: text/plain 1.0 via the
      // bare wildcard beats OM 0.3 exact...
      [`${openmetrics(undefined, 'q=0.3')}, */*`, false],
      [`${openmetrics(undefined, 'q=0')}, */*`, false],
      [`${openmetrics('1.0.0;q=0.5')}, */*;q=1`, false],
      [`application/*;q=1, text/plain;q=0.2`, true],
      [`application/*;q=1`, true],
      [`text/*;q=1`, false],
      [`text/*;q=1, ${openmetrics(undefined, 'q=0.6')}`, false],
      [`${openmetrics(undefined, 'q=0.5')}, text/*;q=1`, false],
      [`${openmetrics(undefined, 'q=0.4')}, */*;q=1`, false],
      ['application/json', false],
      ['text/html,application/xhtml+xml', false],
    ];
    for (const [accept, expected] of cases) {
      expect(acceptsOpenMetrics(accept), accept ?? 'null').toBe(expected);
    }
  });
});

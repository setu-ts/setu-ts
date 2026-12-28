/**
 * What each metrics option and recorded value accepts.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { MetricConfig } from '@setu-ts/common';
import { Counter } from '../../src/metrics/counter.ts';
import { Gauge } from '../../src/metrics/gauge.ts';
import { Histogram } from '../../src/metrics/histogram.ts';
import { Summary } from '../../src/metrics/summary.ts';
import type {
  MetricsPluginOptions,
  NamedMetricConfig,
  OtlpEndpointOptions,
} from '../../src/interfaces/index.ts';
import { MetricsPlugin } from '../../src/plugin/metrics-plugin.ts';
import { MetricsService } from '../../src/services/metrics-service.ts';
import {
  ODD_VALUE_MARKER,
  oddValues,
  refusedValues,
} from '../../../common/test/fixtures/odd-values.ts';

/** How one options member is read, and what it accepts. */
interface Checked {
  readonly kind: Parameters<typeof refusedValues>[0];
  /** An accepted value. */
  readonly control: unknown;
  readonly build: (value: unknown) => unknown;
  /** Labels of odd values accepted beyond the check's own. */
  readonly accept?: readonly string[];
  /** Labels among the check's accepted values that are refused here. */
  readonly refuseAlso?: readonly string[];
  /** The member's name in the message, when it differs. */
  readonly named?: string;
}

/** A member with no check here, and why. */
type Case = Checked | { readonly skip: string };

function make(entry: { make: () => unknown }): unknown {
  const value = entry.make();
  if (value instanceof Promise) void value.catch(() => undefined);
  return value;
}

function messageOf(build: () => unknown): string | undefined {
  try {
    build();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** One interface's members: each accepts its control and refuses every other odd value. */
function optionCases<T>(title: string, cases: Record<keyof Required<T>, Case>): void {
  describe(title, () => {
    for (const [member, row] of Object.entries<Case>(cases)) {
      if ('skip' in row) continue;
      const refused = [
        ...refusedValues(row.kind, row.accept),
        ...oddValues.filter(({ label }) => row.refuseAlso?.includes(label) === true),
      ];
      it(`${member} accepts a correct value`, () => {
        expect(messageOf(() => row.build(row.control))).toBeUndefined();
      });
      it.each(refused)(`${member} refuses $label`, (entry) => {
        const message = messageOf(() => row.build(make(entry)));
        expect(message).toContain(row.named ?? member);
        expect(message).not.toContain(ODD_VALUE_MARKER);
      });
    }
  });
}

type Build = (value: unknown) => unknown;
const optional = ['undefined'];
const plugin =
  (member: string): Build =>
  (value) =>
    MetricsPlugin({ [member]: value } as MetricsPluginOptions);
const flag = { kind: 'boolean', control: false, accept: optional } as const;

optionCases<MetricsPluginOptions>('MetricsPluginOptions', {
  endpoint: { kind: 'path', control: '/metrics', accept: optional, build: plugin('endpoint') },
  excludePaths: {
    kind: 'pathPatterns',
    control: ['/health'],
    accept: optional,
    build: plugin('excludePaths'),
  },
  defaultMetrics: { ...flag, build: plugin('defaultMetrics') },
  httpMetrics: { ...flag, build: plugin('httpMetrics') },
  exemplars: { ...flag, build: plugin('exemplars') },
  customMetrics: {
    kind: 'functionList',
    control: [{ name: 'jobs', type: 'counter' }],
    accept: optional,
    build: plugin('customMetrics'),
  },
  defaultBuckets: {
    kind: 'numberList',
    control: [0, 1, Infinity],
    accept: optional,
    build: plugin('defaultBuckets'),
  },
  defaultQuantiles: {
    kind: 'numberList',
    control: [0, 0.5, 1],
    accept: optional,
    build: plugin('defaultQuantiles'),
  },
  export: {
    kind: 'object',
    control: { otlp: { endpoint: 'http://otel.test' } },
    accept: optional,
    build: plugin('export'),
  },
});

const otlp =
  (member: string): Build =>
  (value) =>
    plugin('export')({ otlp: { endpoint: 'http://otel.test', [member]: value } });
optionCases<OtlpEndpointOptions>('OtlpEndpointOptions', {
  endpoint: { kind: 'text', control: 'http://otel.test', build: otlp('endpoint') },
  headers: { kind: 'record', control: { a: 'b' }, accept: optional, build: otlp('headers') },
  intervalMs: {
    kind: 'number',
    control: 1000,
    accept: optional,
    refuseAlso: ['zero', 'negative', 'fraction'],
    build: otlp('intervalMs'),
  },
  serviceName: {
    kind: 'text',
    control: 'orders',
    accept: ['undefined', 'empty text'],
    build: otlp('serviceName'),
  },
});

const custom =
  (member: string): Build =>
  (value) =>
    plugin('customMetrics')([{ name: 'jobs', type: 'histogram', [member]: value }]);
/** Labels of the odd values that are strings: a description may be any of them. */
const strings = ['undefined', 'empty text', 'blank text', 'text with trailing format character'];
optionCases<NamedMetricConfig>('NamedMetricConfig', {
  name: { kind: 'text', control: 'jobs', build: custom('name') },
  type: { kind: 'oneOf', control: 'counter', build: custom('type') },
  help: { kind: 'text', control: 'Jobs run', accept: strings, build: custom('help') },
  labels: { kind: 'textList', control: ['queue'], accept: optional, build: custom('labels') },
  buckets: { kind: 'numberList', control: [1, 2], accept: optional, build: custom('buckets') },
});

describe('metric definitions given to the service', () => {
  it.each([
    ['help', 5],
    ['labels', 'queue'],
    ['labels', ['']],
  ])('refuses %s given %j, naming the metric', (member, value) => {
    const options = { [member]: value } as Partial<MetricConfig>;
    expect(() => new MetricsService().counter('jobs', options)).toThrow(`'jobs.${member}`);
  });

  it('refuses a list of definitions with a hole or a non-object', () => {
    expect(() => plugin('customMetrics')([null])).toThrow("'customMetrics[0]'");
  });

  it('refuses buckets, quantiles and a sample limit out of range, naming the metric', () => {
    const config = { type: 'summary', help: '' } as const;
    expect(() => new Histogram('h', { type: 'histogram', help: '' }, [-1])).toThrow(
      "'h.buckets[0]'",
    );
    expect(() => new Summary('s', config, [1.1])).toThrow("'s.quantiles[0]'");
    for (const maxSamples of [0, 1.5, NaN, '5']) {
      expect(() => new Summary('s', config, undefined, maxSamples as number)).toThrow(
        "'s.maxSamples'",
      );
    }
  });

  it('renders a description that is empty or has several lines', () => {
    const service = new MetricsService();
    service.counter('empty', { help: '' }).inc();
    service.counter('lines', { help: 'first\nsecond\n' }).inc();
    expect(service.render()).toContain('# HELP lines first\\nsecond\\n\n');
    expect(service.render()).toContain('# HELP empty \n');
  });
});

describe('recorded values', () => {
  const amounts = [NaN, Infinity, -Infinity, '1', null, true, 1n];
  const counter = new Counter('c', { type: 'counter', help: '' });
  const gauge = new Gauge('g', { type: 'gauge', help: '' });
  const histogram = new Histogram('h', { type: 'histogram', help: '' });
  const summary = new Summary('s', { type: 'summary', help: '' });
  const methods: readonly (readonly [string, (value: number) => void])[] = [
    ['c.inc', (value) => counter.inc(value)],
    ['g.set', (value) => gauge.set(value)],
    ['g.inc', (value) => gauge.inc(value)],
    ['g.dec', (value) => gauge.dec(value)],
    ['h.observe', (value) => histogram.observe(value)],
    ['s.observe', (value) => summary.observe(value)],
  ];

  it.each(methods)('%s takes finite numbers only', (name, record) => {
    expect(() => record(1.5)).not.toThrow();
    for (const amount of amounts) {
      expect(() => record(amount as number)).toThrow(`metrics-plugin: '${name}'`);
    }
  });

  it('a refused value changes nothing', () => {
    const jobs = new Counter('jobs', { type: 'counter', help: '' });
    const sizes = new Histogram('sizes', { type: 'histogram', help: '' });
    jobs.inc(1.5);
    sizes.observe(1.5);
    expect(() => jobs.inc(-1)).toThrow(RangeError);
    expect(() => jobs.inc(NaN)).toThrow('jobs.inc');
    expect(() => sizes.observe(NaN)).toThrow('sizes.observe');
    expect(jobs.getValue()).toBe(1.5);
    expect(sizes.getCount()).toBe(1);
  });

  it('a gauge takes negative values and defaults to one', () => {
    const level = new Gauge('level', { type: 'gauge', help: '' });
    level.set(-2);
    level.inc();
    level.dec(3);
    expect(level.getValue()).toBe(-4);
  });
});

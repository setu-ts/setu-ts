/** No name and no label value can make the whole metrics page unreadable. */
import { describe, expect, it } from 'vitest';
import type { MetricType } from '@setu-ts/common';
import type { Counter } from '../../src/metrics/counter.ts';
import { renderPrometheus } from '../../src/renderers/prometheus-renderer.ts';
import { MetricsService } from '../../src/services/metrics-service.ts';

const create = (service: MetricsService, type: MetricType, name: string, labels: string[]) =>
  service[type](name, { labels } as never);

describe('metric and label names', () => {
  const refused: readonly (readonly [MetricType, string, string[]])[] = [
    ['counter', 'orders total', []],
    ['counter', 'orders-total', []],
    ['gauge', '1st', []],
    ['gauge', '', []],
    ['counter', 'orders_total', ['pay method']],
    ['counter', 'orders_total', ['pay-method']],
    ['counter', 'orders_total', ['__name__']],
    ['counter', 'orders_total', ['']],
    ['histogram', 'wait_seconds', ['le']],
    ['summary', 'wait_seconds', ['quantile']],
  ];
  for (const [type, name, labels] of refused) {
    it(`refuses a ${type} '${name}' with labels [${labels.join()}]`, () => {
      const service = new MetricsService();
      expect(() => create(service, type, name, labels)).toThrow(TypeError);
      expect(service.get(name)).toBeUndefined();
    });
  }

  it('accepts what Prometheus accepts', () => {
    const service = new MetricsService();
    for (const [type, name, labels] of [
      ['counter', 'http:requests_total', ['_method', 'Status2']],
      ['counter', 'other_total', ['le', 'quantile']],
      ['summary', 'wait_seconds', ['le']],
    ] as const) {
      expect(() => create(service, type, name, [...labels])).not.toThrow();
    }
  });
});

describe('label values', () => {
  it('are written as text whatever their type, one series per text', () => {
    const service = new MetricsService();
    const counter = service.counter('orders_total', { labels: ['country'] }) as Counter;
    for (const value of [null, 200, true, undefined, '200']) {
      counter.inc(1, { country: value as string });
    }
    const page = renderPrometheus(service.snapshot());
    for (const line of [
      'orders_total{country="null"} 1',
      'orders_total{country="200"} 2',
      'orders_total{country="true"} 1',
      'orders_total{country="undefined"} 1',
    ]) {
      expect(page).toContain(line);
    }
    expect(counter.getValue({ country: 200 as unknown as string })).toBe(2);
  });

  it('are refused for a metric that was created without labels', () => {
    const counter = new MetricsService().counter('orders_total', {}) as Counter;
    expect(() => counter.inc(1, { country: 'IN' })).toThrow('does not have a label "country"');
    expect(() => counter.inc(1, {})).not.toThrow();
    expect(counter.getValue()).toBe(1);
  });
});

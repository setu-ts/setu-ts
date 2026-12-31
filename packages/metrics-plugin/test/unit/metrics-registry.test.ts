/**
 * Unit tests for MetricsRegistry.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { MetricsRegistry } from '../../src/registry/metrics-registry.ts';
import type { MetricConfig } from '@setu-ts/common';

describe('MetricsRegistry', () => {
  it('insert/get/iterate', () => {
    const registry = new MetricsRegistry();
    const config: MetricConfig = {
      type: 'counter',
      help: 'Test',
    };

    registry.insert('test_metric', config, { name: 'test_metric' });

    const entry = registry.get('test_metric');
    expect(entry?.name).toEqual('test_metric');
    expect(entry?.config.type).toEqual('counter');

    expect(registry.has('test_metric')).toEqual(true);
    expect(registry.has('other')).toEqual(false);
  });

  it('duplicate name with conflicting type throws', () => {
    const registry = new MetricsRegistry();
    const config1: MetricConfig = {
      type: 'counter',
      help: 'Test',
    };
    const config2: MetricConfig = {
      type: 'gauge',
      help: 'Test',
    };

    registry.insert('test_metric', config1, { name: 'test_metric' });

    expect(() => registry.insert('test_metric', config2, { name: 'test_metric' })).toThrow(Error);
    expect(() => registry.insert('test_metric', config2, { name: 'test_metric' })).toThrow(
      'already registered with type "counter"',
    );
  });

  it.each([
    ['histogram', 'gauge', 'latency_count'],
    ['histogram', 'counter', 'latency_sum'],
    ['histogram', 'gauge', 'latency_bucket'],
    ['summary', 'gauge', 'latency_count'],
    ['summary', 'histogram', 'latency_sum'],
  ] as const)('refuses a %s and a %s that would both write %s', (own, other, name) => {
    for (const names of [
      ['latency', name],
      [name, 'latency'],
    ]) {
      const registry = new MetricsRegistry();
      const config = (metric: string): MetricConfig => ({
        type: metric === 'latency' ? own : other,
        help: 'Test',
      });
      registry.insert(names[0]!, config(names[0]!), {});
      expect(() => registry.insert(names[1]!, config(names[1]!), {})).toThrow(name);
    }
  });

  it.each(['gauge', 'counter'] as const)(
    'refuses a counter whose normalized family collides with a %s',
    (type) => {
      const registry = new MetricsRegistry();
      registry.insert('jobs', { type, help: 'Jobs' }, { name: 'jobs' });
      expect(() =>
        registry.insert('jobs_total', { type: 'counter', help: 'Jobs' }, { name: 'jobs_total' }),
      ).toThrow(/family or sample "jobs".*already registered/);
    },
  );

  it.each([false, true])(
    'reserves the counter sample name regardless of order (reverse=%s)',
    (reverse) => {
      const registry = new MetricsRegistry();
      const entries = [
        ['requests', 'counter'],
        ['requests_total', 'gauge'],
      ] as const;
      const [first, second] = reverse ? [entries[1], entries[0]] : entries;
      registry.insert(first[0], { type: first[1], help: 'Requests' }, {});
      expect(() => registry.insert(second[0], { type: second[1], help: 'Requests' }, {})).toThrow(
        /"requests_total".*already registered/,
      );
    },
  );

  it('same name + same type is idempotent', () => {
    const registry = new MetricsRegistry();
    const config: MetricConfig = {
      type: 'counter',
      help: 'Test',
    };
    const instance = { name: 'test_metric' };

    registry.insert('test_metric', config, instance);
    registry.insert('test_metric', config, instance);

    expect(registry.size).toEqual(1);
    expect(registry.get('test_metric')?.instance).toEqual(instance);
  });

  it('entries iterator', () => {
    const registry = new MetricsRegistry();
    const config1: MetricConfig = { type: 'counter', help: 'Test1' };
    const config2: MetricConfig = { type: 'gauge', help: 'Test2' };

    registry.insert('metric1', config1, { name: 'metric1' });
    registry.insert('metric2', config2, { name: 'metric2' });

    const entries = Array.from(registry.entries());
    expect(entries.length).toEqual(2);
  });

  it('names array', () => {
    const registry = new MetricsRegistry();
    const config: MetricConfig = { type: 'counter', help: 'Test' };

    registry.insert('metric1', config, { name: 'metric1' });
    registry.insert('metric2', config, { name: 'metric2' });

    const names = registry.names;
    expect(names.length).toEqual(2);
    expect(names.includes('metric1')).toEqual(true);
    expect(names.includes('metric2')).toEqual(true);
  });

  it('size', () => {
    const registry = new MetricsRegistry();
    const config: MetricConfig = { type: 'counter', help: 'Test' };

    expect(registry.size).toEqual(0);

    registry.insert('metric1', config, { name: 'metric1' });
    expect(registry.size).toEqual(1);

    registry.insert('metric2', config, { name: 'metric2' });
    expect(registry.size).toEqual(2);
  });

  it('clear', () => {
    const registry = new MetricsRegistry();
    const config: MetricConfig = { type: 'counter', help: 'Test' };

    registry.insert('metric1', config, { name: 'metric1' });
    registry.clear();

    expect(registry.size).toEqual(0);
    expect(registry.has('metric1')).toEqual(false);
  });
});

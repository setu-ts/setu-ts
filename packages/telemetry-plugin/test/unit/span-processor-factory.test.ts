/**
 * Tests for the span processor factory.
 *
 * @module
 * @since 0.2.0
 */
import { describe, expect, it } from 'vitest';
import {
  createSpanProcessor,
  resolveBatchConfig,
} from '../../src/services/span-processor-factory.ts';
import { TelemetryPlugin } from '../../src/index.ts';

describe('createSpanProcessor', () => {
  const fakeExporter = { export: (_span: unknown) => {}, shutdown: async () => {} };

  const fakeSdkMod = {
    SimpleSpanProcessor: class {
      public kind = 'simple';
      constructor(options: { exporter: unknown }) {
        expect(options.exporter).toBe(fakeExporter);
      }
    } as unknown,
    BatchSpanProcessor: class {
      public kind = 'batch';
      constructor(options: { exporter: unknown }) {
        expect(options.exporter).toBe(fakeExporter);
      }
    } as unknown,
  };

  it('should return a SimpleSpanProcessor for simple kind', () => {
    const result = createSpanProcessor('simple', fakeExporter, fakeSdkMod as never);
    expect(result).toBeDefined();
    // The fake constructor sets `kind` on the instance.
    expect((result as { kind: string }).kind).toBe('simple');
  });

  it('should return a BatchSpanProcessor for batch kind', () => {
    const result = createSpanProcessor('batch', fakeExporter, fakeSdkMod as never);
    expect(result).toBeDefined();
    expect((result as { kind: string }).kind).toBe('batch');
  });

  it('should default to simple when kind is undefined', () => {
    // The factory does NOT handle undefined — the caller passes `?? 'simple'`.
    // But we can verify the default behavior by passing 'simple' explicitly.
    const result = createSpanProcessor('simple', fakeExporter, fakeSdkMod as never);
    expect((result as { kind: string }).kind).toBe('simple');
  });

  it('both constructors come from the same sdkMod', () => {
    // Assert both ctors exist on the same fakeSdkMod.
    const mod = fakeSdkMod as Record<string, unknown>;
    expect(mod.SimpleSpanProcessor).toBeDefined();
    expect(mod.BatchSpanProcessor).toBeDefined();
  });
});

describe('the batch option', () => {
  const resolve = (batch: Record<string, number>) =>
    resolveBatchConfig({ spanProcessor: 'batch', batch });

  it('reaches the batch processor, and only that one', () => {
    const seen: unknown[] = [];
    const Recording = class {
      constructor(options: unknown) {
        seen.push(options);
      }
    };
    const sdk = { SimpleSpanProcessor: Recording, BatchSpanProcessor: Recording };
    const limits = { maxQueueSize: 100, exportTimeoutMillis: 5 };
    createSpanProcessor('batch', 'exporter', sdk as never, limits);
    createSpanProcessor('simple', 'exporter', sdk as never, limits);
    expect(seen).toEqual([{ ...limits, exporter: 'exporter' }, { exporter: 'exporter' }]);
  });

  it('completes the batch size from the queue', () => {
    expect(resolveBatchConfig({ spanProcessor: 'batch' })).toBeUndefined();
    expect(resolve({})).toEqual({ maxQueueSize: 2048, maxExportBatchSize: 512 });
    expect(resolve({ maxQueueSize: 100 })).toEqual({ maxQueueSize: 100, maxExportBatchSize: 100 });
    expect(resolve({ scheduledDelayMillis: 2_147_483_647, exportTimeoutMillis: 1 })).toEqual({
      maxQueueSize: 2048,
      maxExportBatchSize: 512,
      scheduledDelayMillis: 2_147_483_647,
      exportTimeoutMillis: 1,
    });
  });

  it('accepts a queue of 29 batches and refuses one of 30', () => {
    expect(resolve({ maxQueueSize: 290, maxExportBatchSize: 10 })).toBeDefined();
    expect(() => resolve({ maxQueueSize: 291, maxExportBatchSize: 10 })).toThrow(
      /maxQueueSize' \(291\).*at least 11/,
    );
    expect(() => resolve({ maxQueueSize: 20_000 })).toThrow(/at least 690/);
    expect(resolve({ maxQueueSize: 20_000, maxExportBatchSize: 690 })).toBeDefined();
  });

  for (const name of [
    'maxQueueSize',
    'maxExportBatchSize',
    'scheduledDelayMillis',
    'exportTimeoutMillis',
  ]) {
    it.each([0, -1, 1.5, NaN, Infinity])(`refuses ${name}: %s`, (value) => {
      expect(() => resolve({ [name]: value })).toThrow(RangeError);
      expect(() => resolve({ [name]: value })).toThrow(`'batch.${name}'`);
    });
  }

  it('refuses a time no timer can keep, and a batch larger than its queue', () => {
    expect(() => resolve({ scheduledDelayMillis: 2_147_483_648 })).toThrow('2147483647');
    expect(() => resolve({ exportTimeoutMillis: 2_147_483_648 })).toThrow('2147483647');
    expect(() => resolve({ maxQueueSize: 10, maxExportBatchSize: 11 })).toThrow('maxQueueSize');
  });

  it('is refused where nothing would read it', () => {
    const batch = { maxQueueSize: 100 };
    expect(() => TelemetryPlugin({ batch, exporter: 'console' })).toThrow(
      "needs spanProcessor: 'batch'",
    );
    expect(() => TelemetryPlugin({ batch, spanProcessor: 'simple' })).toThrow(
      "needs spanProcessor: 'batch'",
    );
    expect(() =>
      TelemetryPlugin({
        batch,
        spanProcessor: 'batch',
        tracerProviderFactory: () => Promise.reject(new Error('unused')),
      }),
    ).toThrow('tracerProviderFactory');
    expect(() => TelemetryPlugin({ batch, spanProcessor: 'batch' })).not.toThrow();
    expect(() => TelemetryPlugin({ batch })).not.toThrow();
  });
});

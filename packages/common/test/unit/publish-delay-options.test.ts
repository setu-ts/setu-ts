import { describe, expect, it } from 'vitest';
import type { BatchSubscribeOptions } from '../../src/index.ts';
import {
  DEFAULT_BATCH_MAX_SIZE,
  DEFAULT_BATCH_MAX_WAIT_MS,
  describeValueKind,
  parseBatchSubscribeOptions,
  parsePublishOptions,
  publishHeaderNameProblem,
} from '../../src/index.ts';

describe('parsePublishOptions — delayMs', () => {
  it('carries a whole-millisecond delay above 0', () => {
    expect(parsePublishOptions({ delayMs: 1500 })).toEqual({ headers: {}, delayMs: 1500 });
    expect(parsePublishOptions({ delayMs: Number.MAX_SAFE_INTEGER }).delayMs).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });

  it('drops a delay of 0, which means immediate delivery', () => {
    const parsed = parsePublishOptions({ delayMs: 0 });
    expect(parsed).toEqual({ headers: {} });
    expect('delayMs' in parsed).toBe(false);
  });

  const refused: { label: string; value: unknown }[] = [
    { label: 'negative', value: -1 },
    { label: 'fractional', value: 1.5 },
    { label: 'unsafe integer', value: Number.MAX_SAFE_INTEGER + 1 },
    { label: 'NaN', value: Number.NaN },
    { label: 'Infinity', value: Number.POSITIVE_INFINITY },
    { label: 'string', value: '100' },
    { label: 'null', value: null },
  ];
  for (const { label, value } of refused) {
    it(`refuses a ${label} delay with the documented RangeError`, () => {
      expect(() => parsePublishOptions({ delayMs: value as number })).toThrow(
        new RangeError(
          `publish options delayMs must be a whole number from 0 to ${Number.MAX_SAFE_INTEGER}; ` +
            `received ${describeValueKind(value)}`,
        ),
      );
    });
  }

  it('reserves the AMQP annotation prefix so a caller cannot schedule through a header', () => {
    expect(publishHeaderNameProblem('x-opt-delivery-time')).toBe('reserved');
    expect(publishHeaderNameProblem('X-Opt-Scheduled-Enqueue-Time')).toBe('reserved');
    expect(publishHeaderNameProblem('x-optional')).toBeNull();
  });
});

describe('parseBatchSubscribeOptions', () => {
  it('applies the defaults', () => {
    expect(parseBatchSubscribeOptions(undefined)).toEqual({
      maxSize: DEFAULT_BATCH_MAX_SIZE,
      maxWaitMs: DEFAULT_BATCH_MAX_WAIT_MS,
    });
    expect(DEFAULT_BATCH_MAX_SIZE).toBe(100);
    expect(DEFAULT_BATCH_MAX_WAIT_MS).toBe(1000);
    expect(Object.isFrozen(parseBatchSubscribeOptions({}))).toBe(true);
  });

  it('refuses an explicit null rather than reading it as the default', () => {
    const fromJs = (value: unknown): BatchSubscribeOptions => value as BatchSubscribeOptions;
    expect(() => parseBatchSubscribeOptions(fromJs({ maxSize: null }))).toThrow(RangeError);
    expect(() => parseBatchSubscribeOptions(fromJs({ maxWaitMs: null }))).toThrow(RangeError);
  });

  it('accepts both bounds at their limits', () => {
    expect(parseBatchSubscribeOptions({ maxSize: 1, maxWaitMs: 1 })).toEqual({
      maxSize: 1,
      maxWaitMs: 1,
    });
    expect(parseBatchSubscribeOptions({ maxSize: 1000, maxWaitMs: 60_000, queue: 'g' })).toEqual({
      maxSize: 1000,
      maxWaitMs: 60_000,
    });
  });

  for (const maxSize of [0, 1001, 2.5, Number.NaN]) {
    it(`refuses maxSize ${maxSize}`, () => {
      expect(() => parseBatchSubscribeOptions({ maxSize })).toThrow(
        'batch subscribe options maxSize must be a whole number from 1 to 1000',
      );
    });
  }

  for (const maxWaitMs of [0, 60_001, 0.5, Number.POSITIVE_INFINITY]) {
    it(`refuses maxWaitMs ${maxWaitMs}`, () => {
      expect(() => parseBatchSubscribeOptions({ maxWaitMs })).toThrow(
        'batch subscribe options maxWaitMs must be a whole number from 1 to 60000',
      );
    });
  }
});

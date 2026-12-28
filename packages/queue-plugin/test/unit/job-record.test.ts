/**
 * The job-record codec — the bounds and encodings the Memory and Redis
 * adapters share (plan M149 D2, R3).
 */
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_RESULT_MAX_BYTES,
  JOB_RESULT_NOT_SERIALIZABLE,
  decodeJobRecord,
  encodeJobProgress,
  encodeJobResult,
  enqueueRecordFields,
  isJsonValue,
  resolveResultsOptions,
} from '../../src/state/job-record.ts';

describe('isJsonValue (the round-trip rule)', () => {
  it('accepts exactly the JSON values', () => {
    expect(isJsonValue(null)).toBe(true);
    expect(isJsonValue('text')).toBe(true);
    expect(isJsonValue(4.5)).toBe(true);
    expect(isJsonValue(true)).toBe(true);
    expect(isJsonValue([])).toBe(true);
    expect(isJsonValue({ a: [1, 'x', null, { b: false }] })).toBe(true);
  });

  it('refuses what JSON cannot round-trip', () => {
    expect(isJsonValue(undefined)).toBe(false);
    expect(isJsonValue(12_345n)).toBe(false);
    expect(isJsonValue(new Date('2026-01-01'))).toBe(false);
    expect(isJsonValue(() => 1)).toBe(false);
    expect(isJsonValue(Number.NaN)).toBe(false);
    expect(isJsonValue(-0)).toBe(false);
    class Tagged {
      tag = 1;
    }
    expect(isJsonValue(new Tagged())).toBe(false);
    expect(isJsonValue({ nested: new Date() })).toBe(false);
  });
});

describe('encodeJobProgress', () => {
  it('encodes numbers within 0–100 and JSON objects within 4 KiB', () => {
    expect(encodeJobProgress(0)).toBe('0');
    expect(encodeJobProgress(100)).toBe('100');
    expect(encodeJobProgress(37.5)).toBe('37.5');
    expect(encodeJobProgress({ step: 'half' })).toBe('{"step":"half"}');
  });

  it('refuses out-of-range numbers, non-objects and oversized objects', () => {
    expect(() => encodeJobProgress(-0.5)).toThrow(RangeError);
    expect(() => encodeJobProgress(100.5)).toThrow(RangeError);
    expect(() => encodeJobProgress(Number.NaN)).toThrow(RangeError);
    expect(() => encodeJobProgress([1, 2] as never)).toThrow(RangeError);
    expect(() => encodeJobProgress('half' as never)).toThrow(RangeError);
    expect(() => encodeJobProgress({ big: 'x'.repeat(5_000) })).toThrow(RangeError);
  });

  it.each([
    ['text', 'half'],
    ['null', null],
    ['a list', [1]],
    ['a number out of range', 101],
    ['nothing', undefined],
  ])('refuses an object that its toJSON turns into %s', (_title, encoded) => {
    expect(() => encodeJobProgress({ toJSON: () => encoded } as never)).toThrow(RangeError);
  });

  it('stores what toJSON gives when the record can hold it', () => {
    expect(encodeJobProgress({ toJSON: () => 40 } as never)).toBe('40');
    expect(encodeJobProgress({ toJSON: () => ({ step: 1 }) } as never)).toBe('{"step":1}');
  });

  it('the bound counts BYTES, not UTF-16 code units', () => {
    // 'é' is 1 UTF-16 unit but 2 UTF-8 bytes: ~3000 of them sit under the
    // 4096-unit count while busting the 4096-byte bound.
    expect(() => encodeJobProgress({ big: 'é'.repeat(3_000) })).toThrow(RangeError);
    // And a small non-ASCII object is accepted.
    expect(encodeJobProgress({ héllo: 'và' })).toBe('{"héllo":"và"}');
  });
});

describe('encodeJobResult', () => {
  it('keeps a JSON value within the bound', () => {
    expect(encodeJobResult({ width: 640 }, DEFAULT_RESULT_MAX_BYTES)).toEqual({
      ok: true,
      value: '{"width":640}',
    });
  });

  it('refuses a value that does not round-trip as JSON', () => {
    expect(encodeJobResult(12_345n, DEFAULT_RESULT_MAX_BYTES).ok).toBe(false);
    expect(encodeJobResult(new Date(), DEFAULT_RESULT_MAX_BYTES).ok).toBe(false);
    expect(encodeJobResult(() => 1, DEFAULT_RESULT_MAX_BYTES).ok).toBe(false);
    // `undefined` means "no result": the caller treats it as absent, not as
    // the not-serializable failure.
  });

  it('refuses a value over the bound', () => {
    expect(encodeJobResult({ blob: 'x'.repeat(70_000) }, DEFAULT_RESULT_MAX_BYTES).ok).toBe(false);
    expect(encodeJobResult({ blob: 'x'.repeat(70_000) }, 10).ok).toBe(false);
  });

  it('the result bound counts BYTES, not UTF-16 code units', () => {
    // ~40_000 'é' units (under 65_536) encode to ~80_000 bytes (over it).
    expect(encodeJobResult({ blob: 'é'.repeat(40_000) }, DEFAULT_RESULT_MAX_BYTES).ok).toBe(false);
    expect(encodeJobResult({ blob: 'é'.repeat(10) }, DEFAULT_RESULT_MAX_BYTES).ok).toBe(true);
  });

  it('names the failure the record carries beside a completed job', () => {
    expect(JOB_RESULT_NOT_SERIALIZABLE).toBe('JobResultNotSerializableError');
  });
});

describe('decodeJobRecord', () => {
  it('rebuilds the committed record from the hash fields', () => {
    const record = decodeJobRecord({
      id: 'j1',
      name: 'resize',
      state: 'completed',
      attempts: '2',
      result: '{"width":640}',
      enqueuedAt: '1000',
      finishedAt: '2000',
    });
    expect(record).toEqual({
      id: 'j1',
      name: 'resize',
      state: 'completed',
      attempts: 2,
      result: { width: 640 },
      enqueuedAt: new Date(1000),
      finishedAt: new Date(2000),
    });
  });

  it('omits the members the fields do not carry', () => {
    const record = decodeJobRecord({
      id: 'j1',
      name: 'resize',
      state: 'active',
      attempts: '1',
      progress: '50',
      failure: 'RangeError',
    });
    expect(record).toEqual({
      id: 'j1',
      name: 'resize',
      state: 'active',
      attempts: 1,
      progress: 50,
      failure: { name: 'RangeError' },
      enqueuedAt: new Date(0),
    });
  });

  it('answers null for fields that do not describe a job', () => {
    expect(decodeJobRecord({})).toBeNull();
    expect(
      decodeJobRecord({ id: 'j1', name: 'resize', state: 'waiting', attempts: 'x' }),
    ).toBeNull();
  });

  it.each([
    ['progress', '{'],
    ['progress', 'not-json'],
    ['progress', 'null'],
    ['progress', '"half"'],
    ['progress', '[1]'],
    ['progress', '101'],
    ['progress', '-1'],
    ['result', '{'],
    ['attempts', 'abc'],
    ['attempts', '-1'],
    ['attempts', 'Infinity'],
    ['attempts', ''],
    ['attempts', ' '],
    ['enqueuedAt', 'abc'],
    ['enqueuedAt', ''],
    ['enqueuedAt', '99999999999999999999'],
    ['finishedAt', 'abc'],
    ['finishedAt', '-1'],
    ['finishedAt', '99999999999999999999'],
    ['state', 'unknown'],
  ])('answers null for a damaged %s of %s, and never throws', (field, value) => {
    const fields: Record<string, string> = {
      id: 'j1',
      name: 'resize',
      state: 'waiting',
      attempts: '1',
      enqueuedAt: '1000',
      [field]: value,
    };
    expect(decodeJobRecord(fields)).toBeNull();
  });

  it.each(['0', '100', '{"done":1}'])('reads the progress %s as it was stored', (progress) => {
    const record = decodeJobRecord({
      id: 'j1',
      name: 'resize',
      state: 'active',
      progress,
    });
    expect(record?.progress).toEqual(JSON.parse(progress));
  });

  it.each([
    ['1e+300', 1_000_000],
    ['1.5', 1],
    ['3', 3],
  ])('reads an attempt count of %s as %i', (attempts, expected) => {
    expect(decodeJobRecord({ id: 'j1', name: 'resize', state: 'active', attempts })?.attempts).toBe(
      expected,
    );
  });

  it('keeps a stored result of JSON null', () => {
    const record = decodeJobRecord({
      id: 'j1',
      name: 'resize',
      state: 'completed',
      attempts: '1',
      result: 'null',
      enqueuedAt: '1000',
    });
    expect(record?.result).toBeNull();
  });
});

describe('enqueueRecordFields', () => {
  it('writes the identity and zero attempts', () => {
    expect(enqueueRecordFields('j1', 'resize', 'delayed', 1000)).toEqual({
      id: 'j1',
      name: 'resize',
      state: 'delayed',
      attempts: '0',
      enqueuedAt: '1000',
    });
  });
});

describe('resolveResultsOptions', () => {
  it('applies the defaults', () => {
    expect(resolveResultsOptions(undefined)).toBeUndefined();
    expect(resolveResultsOptions(false)).toBe(false);
    expect(resolveResultsOptions({})).toEqual({
      maxBytes: DEFAULT_RESULT_MAX_BYTES,
      retainCompletedMs: 24 * 60 * 60 * 1000,
      retainFailedMs: 7 * 24 * 60 * 60 * 1000,
      maxRecords: 1000,
    });
  });

  it('refuses any supplied bound outside its range', () => {
    expect(() => resolveResultsOptions({ maxBytes: 0 })).toThrow(RangeError);
    expect(() => resolveResultsOptions({ maxBytes: 1.5 })).toThrow(RangeError);
    expect(() => resolveResultsOptions({ retainCompletedMs: -1 })).toThrow(RangeError);
    expect(() => resolveResultsOptions({ retainFailedMs: 0 })).toThrow(RangeError);
    expect(() => resolveResultsOptions({ maxRecords: 0 })).toThrow(RangeError);
    expect(() => resolveResultsOptions({ maxRecords: 2_147_483_648 })).toThrow(RangeError);
  });
});

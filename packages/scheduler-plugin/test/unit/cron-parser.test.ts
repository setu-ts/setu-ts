/**
 * The UTC path of the cron scheduler: the cases written against the former
 * `cronNextMs(expression, fromMs)`, with the same inputs and expected values,
 * now driven through `compileCron` and `cronNextInZone` on the UTC clock.
 */
import {
  acceptedCronExpressions,
  cronRunSequences,
  refusedCronExpressions,
} from '../../../common/test/fixtures/cron-expressions.ts';
import { describe, expect, it } from 'vitest';
import { compileCron } from '../../src/cron/cron-parser.ts';
import { ZoneClock } from '../../src/cron/time-zone.ts';
import { cronNextInZone } from '../../src/cron/zoned-next.ts';

const UTC = new ZoneClock('UTC');

/** Next fire after `fromMs`, read in UTC. */
function cronNextMs(expression: string, fromMs: number): number {
  return cronNextInZone(compileCron(expression), UTC, fromMs);
}

describe('cron next fire in UTC', () => {
  const base = 1_700_000_000_000; // Fixed epoch for reproducibility

  it('returns next minute for * * * * *', () => {
    const result = cronNextMs('* * * * *', base);
    expect(result).toBeGreaterThan(base);
    expect(result - base).toBeLessThanOrEqual(60000);
  });

  it('computes next fire for fixed minute', () => {
    const result = cronNextMs('30 * * * *', base);
    expect(result).toBeGreaterThan(base);
  });

  it('computes next fire for fixed hour and minute', () => {
    const result = cronNextMs('0 9 * * *', base);
    expect(result).toBeGreaterThan(base);
  });

  it('handles */5 step', () => {
    const result = cronNextMs('*/5 * * * *', base);
    expect(result).toBeGreaterThan(base);
  });

  it('handles lists', () => {
    const result = cronNextMs('0,30 * * * *', base);
    expect(result).toBeGreaterThan(base);
  });

  it('handles ranges', () => {
    const result = cronNextMs('0 9-17 * * *', base);
    expect(result).toBeGreaterThan(base);
  });

  it('handles day-of-week', () => {
    const result = cronNextMs('0 9 * * 1-5', base);
    expect(result).toBeGreaterThan(base);
  });

  it('throws on invalid expression (single field)', () => {
    expect(() => cronNextMs('invalid', base)).toThrow();
  });

  it('throws on invalid minute (60)', () => {
    expect(() => cronNextMs('60 * * * *', base)).toThrow();
  });

  it('throws on invalid hour (24)', () => {
    expect(() => cronNextMs('* 24 * * *', base)).toThrow();
  });

  it('throws on invalid day-of-week (7)', () => {
    expect(() => cronNextMs('* * * * 7', base)).toThrow();
  });

  it('throws on too few fields', () => {
    expect(() => cronNextMs('* * *', base)).toThrow();
  });

  it('throws on too many fields', () => {
    expect(() => cronNextMs('* * * * * *', base)).toThrow();
  });

  it('advances to next month when needed', () => {
    const result = cronNextMs('0 0 1 12 *', base);
    expect(result).toBeGreaterThan(base);
  });

  it('uses OR semantics for DOM and DOW', () => {
    const result = cronNextMs('0 0 15 * 1', base);
    expect(result).toBeGreaterThan(base);
  });

  it('handles range with step', () => {
    const result = cronNextMs('0-30/10 * * * *', base);
    expect(result).toBeGreaterThan(base);
  });

  it('handles single value for all fields', () => {
    const result = cronNextMs('0 0 1 1 0', base);
    expect(result).toBeGreaterThan(base);
  });

  it('throws on invalid range (end < start)', () => {
    expect(() => cronNextMs('30-10 * * * *', base)).toThrow();
  });

  it('throws on step of zero', () => {
    expect(() => cronNextMs('*/0 * * * *', base)).toThrow();
  });

  // --- Additional coverage for uncovered lines ---

  it('throws on invalid step range (start below min)', () => {
    expect(() => cronNextMs('-1-30/10 * * * *', base)).toThrow();
  });

  it('throws on invalid step range (end above max)', () => {
    expect(() => cronNextMs('0-60/10 * * * *', base)).toThrow();
  });

  it('throws on invalid list value below min', () => {
    expect(() => cronNextMs('-1,0 * * * *', base)).toThrow();
  });

  it('throws on invalid list value above max', () => {
    expect(() => cronNextMs('60,0 * * * *', base)).toThrow();
  });

  it('throws on single value below min', () => {
    expect(() => cronNextMs('-1 * * * *', base)).toThrow();
  });

  it('throws on invalid day-of-month (0)', () => {
    expect(() => cronNextMs('* * 0 * *', base)).toThrow();
  });

  it('throws on invalid day-of-month (32)', () => {
    expect(() => cronNextMs('* * 32 * *', base)).toThrow();
  });

  it('throws on invalid month (0)', () => {
    expect(() => cronNextMs('* * * 0 *', base)).toThrow();
  });

  it('throws on invalid month (13)', () => {
    expect(() => cronNextMs('* * * 13 *', base)).toThrow();
  });

  it('handles exact match at next minute', () => {
    const result = cronNextMs('* * * * *', base);
    // Must be strictly after base
    expect(result).toBeGreaterThan(base);
    // Must be at most one minute later
    expect(result - base).toBeLessThanOrEqual(60000);
  });

  it('handles year rollover for month constraint', () => {
    // Start at December and target January
    const decBase = new Date(Date.UTC(2024, 11, 15, 10, 30)).getTime();
    const result = cronNextMs('0 0 1 1 *', decBase);
    // Should be Jan 1, 2025
    const jan2025 = new Date(Date.UTC(2025, 0, 1, 0, 0)).getTime();
    expect(result).toBe(jan2025);
  });

  // N1 TEST: step-range with start > end should be rejected
  it('throws on step-range with start > end (N1)', () => {
    // "5-1/2" should be rejected because 5 > 1
    expect(() => cronNextMs('5-1/2 * * * *', base)).toThrow();
  });

  it('handles fixed minute and fixed hour with no current match', () => {
    // Start at 10:30, target 08:00 — should roll to next day
    const start = new Date(Date.UTC(2024, 0, 15, 10, 30)).getTime();
    const result = cronNextMs('0 8 * * *', start);
    const next8am = new Date(Date.UTC(2024, 0, 16, 8, 0)).getTime();
    expect(result).toBe(next8am);
  });

  it('handles DOM specified (not *) with match', () => {
    const start = new Date(Date.UTC(2024, 0, 14, 23, 30)).getTime();
    const result = cronNextMs('0 0 15 * *', start);
    const jan15 = new Date(Date.UTC(2024, 0, 15, 0, 0)).getTime();
    expect(result).toBe(jan15);
  });

  it('handles DOW specified (not *) with match', () => {
    const result = cronNextMs('0 0 * * 1', base);
    expect(result).toBeGreaterThan(base);
  });

  it('handles both DOM and DOW specified (OR semantics), DOM matches first', () => {
    // DOM = 15, DOW = 1 (Monday) — fires on whichever comes first
    const result = cronNextMs('0 0 15 * 1', base);
    expect(result).toBeGreaterThan(base);
  });

  it('handles step-only for hour field', () => {
    const result = cronNextMs('0 */6 * * *', base);
    expect(result).toBeGreaterThan(base);
  });

  it('handles range with step for day-of-month', () => {
    const result = cronNextMs('0 0 1-15/5 * *', base);
    expect(result).toBeGreaterThan(base);
  });

  it('classifies a job by whether its minute or hour field starts with *', () => {
    expect(compileCron('30 2 * * *').jobClass).toBe('fixed-time');
    expect(compileCron('0 1-3 * * *').jobClass).toBe('fixed-time');
    expect(compileCron('30 2,14 * * *').jobClass).toBe('fixed-time');
    expect(compileCron('*/15 * * * *').jobClass).toBe('interval');
    expect(compileCron('0 */2 * * *').jobClass).toBe('interval');
    expect(compileCron('0 * * * *').jobClass).toBe('interval');
  });

  it('refuses an expression that never matches, in UTC and in a zone', () => {
    // 30 February never exists, so the search stops at its four-year bound.
    const never = compileCron('0 0 30 2 *');
    const message = 'Cron expression did not resolve within 4 years: 0 0 30 2 *';
    expect(() => cronNextInZone(never, UTC, base)).toThrow(message);
    expect(() => cronNextInZone(never, new ZoneClock('Europe/Berlin'), base)).toThrow(message);
  });
});

it.each([
  '*/90 * * * *',
  '*/61 * * * *',
  '4,*/61 * * * *',
  '0-30/90 * * * *',
  '0 */25 * * *',
  '0 0 */32 * *',
  '0 0 1 */13 *',
  '0 0 * * */8',
])('refuses a step larger than the field in %s', (expression) => {
  expect(() => cronNextMs(expression, Date.UTC(2026, 0, 1))).toThrow(/steps from 1 to \d+/);
});

it.each([
  ['*/30 * * * *', '2026-01-01T00:30:00Z'],
  ['*/59 * * * *', '2026-01-01T00:59:00Z'],
  ['*/60 * * * *', '2026-01-01T01:00:00Z'],
  ['0-30/15 * * * *', '2026-01-01T00:15:00Z'],
  ['0 */23 * * *', '2026-01-01T23:00:00Z'],
  ['0 */24 * * *', '2026-01-02T00:00:00Z'],
  ['0 0 */31 * *', '2026-02-01T00:00:00Z'],
  ['0 0 1 */12 *', '2027-01-01T00:00:00Z'],
  ['0 0 * * */7', '2026-01-04T00:00:00Z'],
  ['0 0 * * */2', '2026-01-03T00:00:00Z'],
])('accepts %s and finds its next run', (expression, next) => {
  expect(cronNextMs(expression, Date.UTC(2026, 0, 1))).toBe(Date.parse(next));
});

it.each(acceptedCronExpressions)('accepts every matching minute of %s', (expression, minutes) => {
  const compiled = compileCron(expression);
  expect([...compiled.minutes].sort((left, right) => left - right)).toEqual(minutes);
});

it.each(refusedCronExpressions)('refuses unsupported field forms in %s', (expression, field) => {
  const expected =
    field === 'expression'
      ? /^Cron expression must have five fields: minute, hour, day of month, month, day of week\.$/
      : new RegExp(
          `^Cron ${field} must be a comma-separated list of \\*, numbers, ranges, \\*/step or range/step within \\d+–\\d+, with ascending ranges and steps from 1 to \\d+\\.$`,
        );
  expect(() => cronNextMs(expression, Date.UTC(2026, 0, 1))).toThrow(expected);
});

it.each(cronRunSequences)('runs %s in clock order after %s', (expression, start, runs) => {
  let current = Date.parse(start);
  for (const run of runs) {
    current = cronNextMs(expression, current);
    expect(current).toBe(Date.parse(run));
  }
});

it.each([
  ['25,*/15 0 * * *', 'fixed-time'],
  ['*/15,25 0 * * *', 'interval'],
  ['0 2,*/6 * * *', 'fixed-time'],
  ['0 */6,2 * * *', 'interval'],
])('classifies %s by the first character of a field, as %s', (expression, jobClass) =>
  expect(compileCron(expression).jobClass).toBe(jobClass),
);

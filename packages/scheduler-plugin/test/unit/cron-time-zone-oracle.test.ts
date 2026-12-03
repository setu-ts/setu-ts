/**
 * `cronNextInZone` against a brute-force oracle.
 *
 * The oracle steps every UTC minute of a window around a daylight-saving
 * change, reads each instant's local wall time with its own `Intl` formatter,
 * and applies the rule of `IScheduler.cron` directly:
 *
 * - an interval job fires at every instant whose local reading matches;
 * - a fixed-time job fires at the first instant with each matching reading,
 *   and at the instant of a jump for each matching reading the jump skips.
 *
 * The test then asks `cronNextInZone` for the next fire from points spread
 * across the window and compares. Every window is in a past year, so a later
 * tzdata update cannot change an expected value.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { compileCron, nextMatchAtOrAfter } from '../../src/cron/cron-parser.ts';
import type { CompiledCron } from '../../src/cron/cron-parser.ts';
import { ZoneClock } from '../../src/cron/time-zone.ts';
import { cronNextInZone } from '../../src/cron/zoned-next.ts';

const MINUTE = 60_000;
const DAY = 86_400_000;

/** Zones, each with a past date near one of its changes (or any date, for no DST). */
const WINDOWS: readonly (readonly [zone: string, centreIso: string])[] = [
  ['Europe/Berlin', '2025-03-30T01:00:00Z'],
  ['Europe/Berlin', '2025-10-26T01:00:00Z'],
  ['America/New_York', '2025-03-09T07:00:00Z'],
  ['America/New_York', '2025-11-02T06:00:00Z'],
  ['America/Santiago', '2024-04-07T03:00:00Z'],
  ['America/Santiago', '2024-09-08T04:00:00Z'],
  ['Australia/Lord_Howe', '2025-04-05T15:00:00Z'],
  ['Australia/Lord_Howe', '2025-10-04T15:30:00Z'],
  ['Pacific/Apia', '2011-12-30T10:00:00Z'],
  ['Asia/Kolkata', '2025-03-30T00:00:00Z'],
  ['Asia/Kathmandu', '2025-03-30T00:00:00Z'],
  ['UTC', '2025-03-30T00:00:00Z'],
];

/** Fixed-time and interval jobs, each firing at least daily. */
const EXPRESSIONS: readonly string[] = [
  '30 2 * * *',
  '0 0 * * *',
  '0 3 * * *',
  '15 1,2,3 * * *',
  '45 23 * * *',
  '30 0-3 * * *',
  '*/15 * * * *',
  '0 * * * *',
  '30 */2 * * *',
  '*/20 0-3 * * *',
];

/** The oracle's own reading of local wall time, as a naive UTC timestamp. */
function localReader(zone: string): (instant: number) => number {
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  return (instant) => {
    const part = (type: string): number =>
      Number(format.formatToParts(instant).find((p) => p.type === type)?.value);
    return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'));
  };
}

function matches(compiled: CompiledCron, naive: number): boolean {
  return nextMatchAtOrAfter(compiled, naive) === naive;
}

/** Every fire in `[start, end)`, by the rule applied minute by minute. */
function oracleFires(
  compiled: CompiledCron,
  readings: readonly (readonly [instant: number, naive: number])[],
): number[] {
  const fired = new Set<number>();
  const seen = new Set<number>();
  for (let i = 0; i < readings.length; i++) {
    const [instant, naive] = readings[i]!;
    if (compiled.jobClass === 'interval') {
      if (matches(compiled, naive)) fired.add(instant);
      continue;
    }
    if (i > 0) {
      // Wall times the clock jumped over since the previous minute.
      const previous = readings[i - 1]![1];
      for (let skipped = previous + MINUTE; skipped < naive; skipped += MINUTE) {
        if (!seen.has(skipped) && matches(compiled, skipped)) fired.add(instant);
        seen.add(skipped);
      }
    }
    if (!seen.has(naive) && matches(compiled, naive)) fired.add(instant);
    seen.add(naive);
  }
  return [...fired].sort((a, b) => a - b);
}

describe('cronNextInZone agrees with a brute-force oracle', () => {
  it.each(WINDOWS)('%s around %s', (zone, centreIso) => {
    const centre = Date.parse(centreIso);
    const start = centre - 3 * DAY;
    const end = centre + 3 * DAY;
    const read = localReader(zone);
    const readings: [number, number][] = [];
    for (let instant = start; instant < end; instant += MINUTE) {
      readings.push([instant, read(instant)]);
    }
    const clock = new ZoneClock(zone);

    let compared = 0;
    for (const expression of EXPRESSIONS) {
      const compiled = compileCron(expression);
      const expected = oracleFires(compiled, readings);
      // From points across the middle four days, off the minute grid; the
      // first day only primes the oracle's record of first passes.
      for (let from = start + DAY + 17_000; from < end - 2 * DAY; from += 29 * MINUTE) {
        const next = expected.find((fire) => fire > from);
        if (next === undefined) continue;
        expect(new Date(cronNextInZone(compiled, clock, from)).toISOString(), expression).toBe(
          new Date(next).toISOString(),
        );
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(1000);
  });
});

/**
 * The daylight-saving rule of `IScheduler.cron`, case by case, with literal
 * expected instants. Every date is in a past year, so a later tzdata update
 * cannot change an expected value.
 *
 * Fixed-time jobs (minute and hour fields not starting with `*`) fire once per
 * matching local time: a skipped time at the jump, a repeated time on its
 * first pass. Interval jobs fire at every instant whose local reading matches.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { compileCron } from '../../src/cron/cron-parser.ts';
import { ZoneClock } from '../../src/cron/time-zone.ts';
import { cronNextInZone } from '../../src/cron/zoned-next.ts';

/** The next `count` fires after `fromIso`, as ISO strings. */
function fires(zone: string, expression: string, fromIso: string, count: number): string[] {
  const compiled = compileCron(expression);
  const clock = new ZoneClock(zone);
  const out: string[] = [];
  let from = Date.parse(fromIso);
  for (let i = 0; i < count; i++) {
    from = cronNextInZone(compiled, clock, from);
    out.push(new Date(from).toISOString());
  }
  return out;
}

describe('cron in a time zone across daylight-saving changes', () => {
  it('Berlin spring: a skipped 02:30 fires once, at the 03:00 jump', () => {
    expect(fires('Europe/Berlin', '30 2 * * *', '2025-03-29T12:00:00Z', 3)).toEqual([
      '2025-03-30T01:00:00.000Z',
      '2025-03-31T00:30:00.000Z',
      '2025-04-01T00:30:00.000Z',
    ]);
  });

  it('Berlin autumn: a repeated 02:30 fires on its first pass only', () => {
    expect(fires('Europe/Berlin', '30 2 * * *', '2025-10-25T12:00:00Z', 3)).toEqual([
      '2025-10-26T00:30:00.000Z',
      '2025-10-27T01:30:00.000Z',
      '2025-10-28T01:30:00.000Z',
    ]);
  });

  it('Berlin spring: 02:00 and 03:00 meet at the jump and fire once', () => {
    expect(fires('Europe/Berlin', '0 2,3 * * *', '2025-03-29T12:00:00Z', 3)).toEqual([
      '2025-03-30T01:00:00.000Z',
      '2025-03-31T00:00:00.000Z',
      '2025-03-31T01:00:00.000Z',
    ]);
  });

  it('Berlin spring: 02:00 and 02:30 are both skipped and fire once, at the jump', () => {
    expect(fires('Europe/Berlin', '0,30 2 * * *', '2025-03-29T12:00:00Z', 3)).toEqual([
      '2025-03-30T01:00:00.000Z',
      '2025-03-31T00:00:00.000Z',
      '2025-03-31T00:30:00.000Z',
    ]);
  });

  it('Berlin autumn: an hourly interval job fires in both passes of 02:00', () => {
    expect(fires('Europe/Berlin', '0 * * * *', '2025-10-25T23:30:00Z', 4)).toEqual([
      '2025-10-26T00:00:00.000Z',
      '2025-10-26T01:00:00.000Z',
      '2025-10-26T02:00:00.000Z',
      '2025-10-26T03:00:00.000Z',
    ]);
  });

  it('Berlin spring: a 15-minute interval job keeps its cadence through the jump', () => {
    expect(fires('Europe/Berlin', '*/15 * * * *', '2025-03-30T00:40:00Z', 4)).toEqual([
      '2025-03-30T00:45:00.000Z',
      '2025-03-30T01:00:00.000Z',
      '2025-03-30T01:15:00.000Z',
      '2025-03-30T01:30:00.000Z',
    ]);
  });

  it('Berlin spring: an interval job inside the skipped hour does not fire that day', () => {
    expect(fires('Europe/Berlin', '*/30 2 * * *', '2025-03-29T12:00:00Z', 2)).toEqual([
      '2025-03-31T00:00:00.000Z',
      '2025-03-31T00:30:00.000Z',
    ]);
  });

  it('New York: daily 02:30 on both change days', () => {
    expect(fires('America/New_York', '30 2 * * *', '2025-03-08T12:00:00Z', 2)).toEqual([
      '2025-03-09T07:00:00.000Z',
      '2025-03-10T06:30:00.000Z',
    ]);
    expect(fires('America/New_York', '30 1 * * *', '2025-11-01T12:00:00Z', 2)).toEqual([
      '2025-11-02T05:30:00.000Z',
      '2025-11-03T06:30:00.000Z',
    ]);
  });

  it('Lord Howe: a time in the 30-minute gap fires at the jump', () => {
    expect(fires('Australia/Lord_Howe', '15 2 * * *', '2025-10-04T00:00:00Z', 2)).toEqual([
      '2025-10-04T15:30:00.000Z',
      '2025-10-05T15:15:00.000Z',
    ]);
  });

  it('Santiago: midnight skipped by a change at 00:00 fires at the jump', () => {
    expect(fires('America/Santiago', '0 0 * * *', '2024-09-06T12:00:00Z', 3)).toEqual([
      '2024-09-07T04:00:00.000Z',
      '2024-09-08T04:00:00.000Z',
      '2024-09-09T03:00:00.000Z',
    ]);
  });

  it('Apia 2011: the skipped day fires once, at the jump', () => {
    expect(fires('Pacific/Apia', '0 3 * * *', '2011-12-28T00:00:00Z', 4)).toEqual([
      '2011-12-28T13:00:00.000Z',
      '2011-12-29T13:00:00.000Z',
      '2011-12-30T10:00:00.000Z',
      '2011-12-30T13:00:00.000Z',
    ]);
  });

  it('Kathmandu: a quarter-hour offset with no daylight saving', () => {
    expect(fires('Asia/Kathmandu', '0 9 * * *', '2025-01-15T00:00:00Z', 1)).toEqual([
      '2025-01-15T03:15:00.000Z',
    ]);
  });
});

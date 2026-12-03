/**
 * `assertTimeZone` and `ZoneClock`: which zone values are accepted, and the
 * UTC offsets `Intl` reports for known instants.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';

import { assertTimeZone, ZoneClock } from '../../src/cron/time-zone.ts';

const HOUR = 3_600_000;

describe('assertTimeZone', () => {
  it.each([
    ['Europe/Berlin', 'Europe/Berlin'],
    ['europe/berlin', 'Europe/Berlin'],
    ['EUROPE/BERLIN', 'Europe/Berlin'],
    ['UTC', 'UTC'],
    ['utc', 'UTC'],
    ['etc/gmt-2', 'Etc/GMT-2'],
  ])('accepts %j as its canonical name %j', (zone, canonical) => {
    expect(assertTimeZone(zone, 'label')).toBe(canonical);
  });

  it('returns one name for every spelling of a zone, whatever the runtime calls it', () => {
    // ICU's own canonical form differs by runtime for some zones (Node answers
    // 'Asia/Katmandu'); only the sameness across spellings is the contract.
    const canonical = assertTimeZone('Asia/Kathmandu', 'label');
    expect(assertTimeZone('asia/kathmandu', 'label')).toBe(canonical);
    expect(assertTimeZone('ASIA/KATHMANDU', 'label')).toBe(canonical);
    expect(new ZoneClock(canonical).offsetAt(Date.parse('2025-01-15T12:00:00Z'))).toBe(5.75 * HOUR);
  });

  it.each([['Mars/Base'], [''], ['+01:00'], ['-05:00'], [7], [undefined], [null]])(
    'refuses %j naming the label, the value and the rule',
    (value) => {
      expect(() => assertTimeZone(value, "Job 'nightly': timeZone")).toThrow(RangeError);
      expect(() => assertTimeZone(value, "Job 'nightly': timeZone")).toThrow(
        `Job 'nightly': timeZone ${JSON.stringify(value)} is not an IANA time zone name such as 'Europe/Berlin'`,
      );
    },
  );

  // Each value is built inside the test: the test title must not format a
  // value whose conversion throws (a revoked proxy throws on inspection).
  const refused: readonly (readonly [name: string, make: () => unknown, shown: string])[] = [
    ['a bigint', () => 1n, '1n'],
    ['a boolean', () => true, 'true'],
    ['a symbol', () => Symbol('zone'), '(a symbol)'],
    [
      'a circular object',
      () => {
        const circular: Record<string, unknown> = {};
        circular['self'] = circular;
        return circular;
      },
      '(an object)',
    ],
    [
      'a revoked proxy',
      () => {
        const revoked = Proxy.revocable({}, {});
        revoked.revoke();
        return revoked.proxy;
      },
      '(an object)',
    ],
    [
      'an object whose toJSON throws',
      () => ({
        toJSON: (): never => {
          throw new Error('toJSON ran');
        },
      }),
      '(an object)',
    ],
    [
      'an object whose toString throws',
      () => ({
        toString: (): never => {
          throw new Error('toString ran');
        },
      }),
      '(an object)',
    ],
    ['a function', () => (): string => 'UTC', '(a function)'],
  ];
  it.each(refused)('refuses %s without converting it', (_name, make, shown) => {
    const value = make();
    expect(() => assertTimeZone(value, 'Zone')).toThrow(RangeError);
    expect(() => assertTimeZone(value, 'Zone')).toThrow(
      `Zone ${shown} is not an IANA time zone name such as 'Europe/Berlin'`,
    );
  });
});

describe('ZoneClock.offsetAt', () => {
  it.each([
    ['Europe/Berlin', '2025-01-15T12:00:00Z', 1 * HOUR],
    ['Europe/Berlin', '2025-07-15T12:00:00Z', 2 * HOUR],
    ['Europe/Berlin', '2025-03-30T00:59:59Z', 1 * HOUR],
    ['Europe/Berlin', '2025-03-30T01:00:00Z', 2 * HOUR],
    ['America/New_York', '2025-01-15T12:00:00Z', -5 * HOUR],
    ['Asia/Kolkata', '2025-01-15T12:00:00Z', 5.5 * HOUR],
    ['Asia/Kathmandu', '2025-01-15T12:00:00Z', 5.75 * HOUR],
    ['UTC', '2025-07-15T12:00:00Z', 0],
  ])('%s at %s is %d ms', (zone, iso, offset) => {
    expect(new ZoneClock(zone).offsetAt(Date.parse(iso))).toBe(offset);
  });

  it('ignores the millisecond part of an instant', () => {
    const clock = new ZoneClock('Europe/Berlin');
    expect(clock.offsetAt(Date.parse('2025-01-15T12:00:00.999Z'))).toBe(HOUR);
  });

  it('reads UTC without building an Intl formatter', () => {
    const spy = vi.spyOn(Intl, 'DateTimeFormat');
    try {
      const clock = new ZoneClock('UTC');
      expect(clock.isUtc).toBe(true);
      expect(clock.offsetAt(0)).toBe(0);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

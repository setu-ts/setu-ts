/**
 * `CRON_PRESETS`: the exact name → expression table, frozen, every value five fields.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { CRON_PRESETS } from '../../src/index.ts';

const HOURS = [
  ['1AM', 1],
  ['2AM', 2],
  ['3AM', 3],
  ['4AM', 4],
  ['5AM', 5],
  ['6AM', 6],
  ['7AM', 7],
  ['8AM', 8],
  ['9AM', 9],
  ['10AM', 10],
  ['11AM', 11],
  ['1PM', 13],
  ['2PM', 14],
  ['3PM', 15],
  ['4PM', 16],
  ['5PM', 17],
  ['6PM', 18],
  ['7PM', 19],
  ['8PM', 20],
  ['9PM', 21],
  ['10PM', 22],
  ['11PM', 23],
] as const;

const EXPECTED: Record<string, string> = {
  EVERY_MINUTE: '* * * * *',
  EVERY_5_MINUTES: '*/5 * * * *',
  EVERY_10_MINUTES: '*/10 * * * *',
  EVERY_15_MINUTES: '*/15 * * * *',
  EVERY_30_MINUTES: '*/30 * * * *',
  EVERY_HOUR: '0 * * * *',
  EVERY_2_HOURS: '0 */2 * * *',
  EVERY_6_HOURS: '0 */6 * * *',
  EVERY_12_HOURS: '0 */12 * * *',
  EVERY_DAY_AT_MIDNIGHT: '0 0 * * *',
  EVERY_DAY_AT_NOON: '0 12 * * *',
  ...Object.fromEntries(HOURS.map(([label, hour]) => [`EVERY_DAY_AT_${label}`, `0 ${hour} * * *`])),
  EVERY_WEEKDAY: '0 0 * * 1-5',
  EVERY_WEEKEND: '0 0 * * 0,6',
  EVERY_WEEK: '0 0 * * 0',
  EVERY_1ST_DAY_OF_MONTH_AT_MIDNIGHT: '0 0 1 * *',
  EVERY_QUARTER: '0 0 1 */3 *',
  EVERY_YEAR: '0 0 1 1 *',
};

describe('CRON_PRESETS', () => {
  it('holds exactly the documented name → expression table', () => {
    expect({ ...CRON_PRESETS }).toEqual(EXPECTED);
  });

  it('is frozen, so an application cannot rewrite a shared preset', () => {
    expect(Object.isFrozen(CRON_PRESETS)).toBe(true);
  });

  it('holds only 5-field expressions', () => {
    for (const [name, expression] of Object.entries(CRON_PRESETS)) {
      expect(expression.split(' '), name).toHaveLength(5);
    }
  });
});

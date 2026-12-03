/**
 * Every `CRON_PRESETS` value compiles in the scheduler's parser, and each one
 * has the daylight-saving class the README's preset table states.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CRON_PRESETS } from '@setu-ts/common';

import { compileCron } from '../../src/cron/cron-parser.ts';

/** The presets the README lists as interval jobs; every other one is fixed-time. */
const INTERVAL_PRESETS = new Set([
  'EVERY_MINUTE',
  'EVERY_5_MINUTES',
  'EVERY_10_MINUTES',
  'EVERY_15_MINUTES',
  'EVERY_30_MINUTES',
  'EVERY_HOUR',
  'EVERY_2_HOURS',
  'EVERY_6_HOURS',
  'EVERY_12_HOURS',
]);

describe('CRON_PRESETS in the scheduler', () => {
  it.each(Object.entries(CRON_PRESETS))('%s compiles with its stated class', (name, expression) => {
    expect(compileCron(expression).jobClass).toBe(
      INTERVAL_PRESETS.has(name) ? 'interval' : 'fixed-time',
    );
  });
});

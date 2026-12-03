/**
 * Every `CRON_PRESETS` value is accepted by the queue's recurring-job
 * calculator, which reads the same 5-field grammar as the scheduler.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CRON_PRESETS } from '@setu-ts/common';

import { cronNextMs } from '../../src/scheduler/cron-calculator.ts';

describe('CRON_PRESETS in queue recurring jobs', () => {
  const from = Date.parse('2025-01-15T12:00:00Z');

  it.each(Object.entries(CRON_PRESETS))('%s is accepted', (_name, expression) => {
    expect(cronNextMs(expression, from)).toBeGreaterThan(from);
  });
});

/**
 * Reading a stored job body back (`parseStoredJob`), driven by the shared
 * table of stored bodies, plus the calls that must never throw.
 */
import { describe, expect, it, vi } from 'vitest';
import { parseStoredJob } from '../../src/adapters/stored-job.ts';
import { MAX_JOB_ATTEMPTS } from '../../src/options.ts';
import { STORED_JOB_BODY_ROWS } from '../fixtures/store-tables.ts';

describe('parseStoredJob', () => {
  it('the attempt ceiling is 1000000', () => {
    expect(MAX_JOB_ATTEMPTS).toBe(1_000_000);
  });

  it.each(STORED_JOB_BODY_ROWS)('$label', (row) => {
    const job = parseStoredJob(row.raw, row.name, row.id);
    expect(job).toEqual(row.expect);
    // `toEqual` takes a property that is `undefined` for an absent one.
    if (job !== null && row.expect !== null) {
      expect(Object.hasOwn(job, 'data')).toBe(Object.hasOwn(row.expect, 'data'));
    }
  });

  it('answers null without throwing or logging for a raw that is not text', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const loggedWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const raw of [undefined, null, 5, true]) {
        expect(parseStoredJob(raw, 'resize', 'j1')).toBeNull();
      }
      expect(logged).not.toHaveBeenCalled();
      expect(loggedWarn).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
      loggedWarn.mockRestore();
    }
  });
});

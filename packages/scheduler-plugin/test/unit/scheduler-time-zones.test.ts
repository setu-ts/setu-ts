/**
 * Time zones on `SchedulerService.cron()`: the default zone, a job's own
 * zone, refusals, and that a fire's re-arm and a resume stay in the job's
 * zone across a daylight-saving change.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';

import { SchedulerOptionRenamedError } from '../../src/errors.ts';
import { MemoryLock } from '../../src/lock/memory-lock.ts';
import { SchedulerService } from '../../src/services/scheduler-service.ts';
import { FakeRuntime } from '../fixtures/fake-runtime.ts';

async function service(
  at: string,
  defaultTimeZone?: string,
): Promise<{ scheduler: SchedulerService; runtime: FakeRuntime }> {
  const runtime = new FakeRuntime();
  runtime.setTime(Date.parse(at));
  const scheduler = new SchedulerService(
    runtime,
    new MemoryLock(runtime),
    defaultTimeZone === undefined ? {} : { defaultTimeZone },
  );
  await scheduler.connect();
  return { scheduler, runtime };
}

describe('SchedulerService cron time zones', () => {
  it.each(['Europe/Berlin', undefined, null])(
    'refuses a job option timezone of %j',
    async (timezone) => {
      const { scheduler } = await service('2025-01-15T12:00:00Z');
      const options = { timezone, timeZone: 'UTC', data: null };
      await expect(scheduler.cron('cron', '0 3 * * *', () => {}, options)).rejects.toThrow(
        SchedulerOptionRenamedError,
      );
      await expect(scheduler.every('every', 1000, () => {}, options)).rejects.toThrow(
        SchedulerOptionRenamedError,
      );
      await expect(scheduler.delay('delay', 1000, () => {}, options)).rejects.toThrow(
        SchedulerOptionRenamedError,
      );
    },
  );

  it('reads an expression in UTC when no zone is set anywhere', async () => {
    const { scheduler } = await service('2025-01-15T12:00:00Z');
    await scheduler.cron('nightly', '0 3 * * *', () => {});
    expect(await scheduler.getNextRun('nightly')).toBe(Date.parse('2025-01-16T03:00:00Z'));
  });

  it('reads it in the service default zone', async () => {
    const { scheduler } = await service('2025-01-15T12:00:00Z', 'Europe/Berlin');
    await scheduler.cron('nightly', '0 3 * * *', () => {});
    expect(await scheduler.getNextRun('nightly')).toBe(Date.parse('2025-01-16T02:00:00Z'));
  });

  it("lets a job's own zone override the default", async () => {
    const { scheduler } = await service('2025-01-15T12:00:00Z', 'Europe/Berlin');
    await scheduler.cron('nightly', '0 3 * * *', () => {}, { timeZone: 'America/New_York' });
    expect(await scheduler.getNextRun('nightly')).toBe(Date.parse('2025-01-16T08:00:00Z'));
  });

  it('re-arms after a fire in the same zone, across the spring change', async () => {
    const { scheduler, runtime } = await service('2025-03-29T12:00:00Z');
    const fired: number[] = [];
    await scheduler.cron('purge', '30 2 * * *', () => void fired.push(runtime.now()), {
      timeZone: 'Europe/Berlin',
    });
    expect(await scheduler.getNextRun('purge')).toBe(Date.parse('2025-03-30T01:00:00Z'));

    await runtime.advanceTo(Date.parse('2025-03-30T01:00:00Z'));
    expect(fired).toEqual([Date.parse('2025-03-30T01:00:00Z')]);
    expect(await scheduler.getNextRun('purge')).toBe(Date.parse('2025-03-31T00:30:00Z'));
    await scheduler.disconnect();
  });

  it('computes a resumed job in its zone', async () => {
    const { scheduler, runtime } = await service('2025-10-25T12:00:00Z');
    await scheduler.cron('purge', '30 2 * * *', () => {}, { timeZone: 'Europe/Berlin' });
    await scheduler.pause('purge');
    runtime.setTime(Date.parse('2025-10-26T00:45:00Z'));
    await scheduler.resume('purge');
    // 02:30 CEST (00:30Z) has passed; its second pass (01:30Z) is not a fire.
    expect(await scheduler.getNextRun('purge')).toBe(Date.parse('2025-10-27T01:30:00Z'));
    await scheduler.disconnect();
  });

  it.each(['Mars/Base', '+01:00'])(
    'rejects a job zone %j and leaves the registry unchanged',
    async (timeZone) => {
      const { scheduler } = await service('2025-01-15T12:00:00Z');
      await expect(scheduler.cron('nightly', '0 3 * * *', () => {}, { timeZone })).rejects.toThrow(
        `Job 'nightly': timeZone ${JSON.stringify(timeZone)} is not an IANA time zone name`,
      );
      await expect(scheduler.getNextRun('nightly')).rejects.toThrow();
      // The name is still free.
      await scheduler.cron('nightly', '0 3 * * *', () => {});
    },
  );

  it('refuses a bad default zone at construction', () => {
    const runtime = new FakeRuntime();
    expect(
      () =>
        new SchedulerService(runtime, new MemoryLock(runtime), { defaultTimeZone: 'Mars/Base' }),
    ).toThrow('SchedulerService defaultTimeZone "Mars/Base" is not an IANA time zone name');
  });

  it('refuses a null default zone at construction', () => {
    const runtime = new FakeRuntime();
    const options = { defaultTimeZone: null } as unknown as { defaultTimeZone: string };
    expect(() => new SchedulerService(runtime, new MemoryLock(runtime), options)).toThrow(
      'SchedulerService defaultTimeZone null is not an IANA time zone name',
    );
  });

  it('refuses a null job zone', async () => {
    const { scheduler } = await service('2025-01-15T12:00:00Z');
    const options = { timeZone: null } as unknown as { timeZone: string };
    await expect(scheduler.cron('nightly', '0 3 * * *', () => {}, options)).rejects.toThrow(
      "Job 'nightly': timeZone null is not an IANA time zone name",
    );
    await scheduler.disconnect();
  });

  it('shares one clock between spellings of one zone', async () => {
    const { scheduler } = await service('2025-01-15T12:00:00Z');
    const spy = vi.spyOn(Intl, 'DateTimeFormat');
    try {
      await scheduler.cron('a', '0 3 * * *', () => {}, { timeZone: 'Europe/Berlin' });
      await scheduler.cron('b', '0 3 * * *', () => {}, { timeZone: 'europe/berlin' });
      await scheduler.cron('c', '0 3 * * *', () => {}, { timeZone: 'EUROPE/BERLIN' });
      const clocks = spy.mock.calls.filter(([, options]) => options?.hourCycle === 'h23');
      expect(clocks).toHaveLength(1);
      // Every spelling computes the same Berlin fire.
      const next = Date.parse('2025-01-16T02:00:00Z');
      expect(await scheduler.getNextRun('a')).toBe(next);
      expect(await scheduler.getNextRun('c')).toBe(next);
    } finally {
      spy.mockRestore();
    }
    await scheduler.disconnect();
  });

  it('builds one zone clock per zone, however many jobs use it', async () => {
    const { scheduler } = await service('2025-01-15T12:00:00Z', 'Europe/Berlin');
    const spy = vi.spyOn(Intl, 'DateTimeFormat');
    try {
      await scheduler.cron('a', '0 3 * * *', () => {});
      await scheduler.cron('b', '0 4 * * *', () => {});
      await scheduler.cron('c', '0 5 * * *', () => {}, { timeZone: 'Europe/Berlin' });
      const clocks = spy.mock.calls.filter(([, options]) => options?.hourCycle === 'h23');
      // The default zone's clock was built on the first job; no job built another.
      expect(clocks).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });
});

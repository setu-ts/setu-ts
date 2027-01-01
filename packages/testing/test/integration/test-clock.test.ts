import { describe, expect, it } from 'vitest';
import type { IRuntimeServices, IScheduler } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';
import { createTestApp, createTestClock } from '../../src/index.ts';

const HOUR = 3_600_000;

async function started() {
  const clock = createTestClock('2026-01-01T00:00:30Z');
  const app = await createTestApp({
    plugins: [RuntimePlugin(), SchedulerPlugin(), clock.plugin],
  });
  const runtime = app.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
  return { app, clock, runtime };
}

describe('createTestClock', () => {
  it('runs cron, interval and delayed jobs of the scheduler when the time moves', async () => {
    const { app, clock } = await started();
    try {
      const scheduler = app.services.get<IScheduler>(CAPABILITIES.SCHEDULER);
      const runs: string[] = [];
      const record = (name: string) => () => {
        runs.push(`${name} ${new Date(clock.now()).toISOString().slice(11, 19)}`);
      };
      scheduler.cron('hourly', '0 * * * *', record('cron'));
      scheduler.every('interval', 90 * 60_000, record('every'));
      scheduler.delay('once', 1000, record('delay'));
      await clock.advance(3 * HOUR);
      expect(runs).toEqual([
        'delay 00:00:31',
        'cron 01:00:00',
        // An interval of the scheduler starts at whole multiples of its length.
        'every 01:30:00',
        'cron 02:00:00',
        'every 03:00:00',
        'cron 03:00:00',
      ]);
    } finally {
      await app.stop();
    }
  });

  it('moves both clocks and every timer together, and keeps the rest of the runtime', async () => {
    const { app, clock, runtime } = await started();
    try {
      expect(runtime.now()).toBe(Date.UTC(2026, 0, 1, 0, 0, 30));
      const steady = runtime.hrtime();
      const seen: string[] = [];
      const interval = runtime.setInterval(() => seen.push('interval'), 400);
      runtime.setTimeout(() => seen.push('timeout'), 400);
      runtime.clearTimeout(runtime.setTimeout(() => seen.push('cancelled'), 10));
      runtime.unrefTimer?.(interval);
      const chained = (left: number): void => {
        seen.push(`chained ${left}`);
        if (left > 0) runtime.setTimeout(() => chained(left - 1), 0);
      };
      runtime.setTimeout(() => chained(1), 900);
      await clock.advance(0);
      expect(seen).toEqual([]);
      await clock.advance(1000);
      expect(seen).toEqual(['interval', 'timeout', 'interval', 'chained 1', 'chained 0']);
      runtime.clearInterval(interval);
      await clock.advance(1000);
      expect(seen).toHaveLength(5);
      expect(runtime.hrtime() - steady).toBe(2000);
      expect(runtime.now()).toBe(clock.now());
      expect(runtime.uuid()).toMatch(/^[0-9a-f-]{36}$/);
      expect(runtime.platform()).toBe(process.versions.bun ? 'bun' : 'node');
    } finally {
      await app.stop();
    }
  });

  it('runs a repeated timer after a timer that was set for the same time before it', async () => {
    const { app, clock, runtime } = await started();
    try {
      const seen: string[] = [];
      const interval = runtime.setInterval(() => seen.push('interval'), 10_000_000);
      runtime.setTimeout(() => seen.push('timeout'), 20_000_000);
      await clock.advance(20_000_000);
      expect(seen).toEqual(['interval', 'timeout', 'interval']);
      runtime.clearInterval(interval);
    } finally {
      await app.stop();
    }
  });

  it('refuses a second move while one still runs, and works again after it', async () => {
    const { app, clock } = await started();
    try {
      const from = clock.now();
      const first = clock.advance(1000);
      await expect(clock.advance(10)).rejects.toThrow('the previous advance() still runs');
      await first;
      await clock.advance(10);
      expect(clock.now() - from).toBe(1010);
      // Past the numbers a timer can still count with.
      await expect(clock.advance(Number.MAX_SAFE_INTEGER)).rejects.toThrow('cannot go that far');
      expect(clock.now() - from).toBe(1010);
    } finally {
      await app.stop();
    }
  });

  it('moves on after a timer between two milliseconds has thrown', async () => {
    const { app, clock, runtime } = await started();
    try {
      runtime.setTimeout(() => {
        throw new Error('boom');
      }, 1.5);
      await expect(clock.advance(5)).rejects.toThrow('boom');
      await expect(clock.advance(5)).resolves.toBeUndefined();
    } finally {
      await app.stop();
    }
  });

  it('refuses a time it cannot read, a move it cannot make, and a clock nobody uses', async () => {
    expect(() => createTestClock('tomorrow')).toThrow(RangeError);
    const clock = createTestClock(new Date(5));
    expect(clock.now()).toBe(5);
    await expect(clock.advance(-1)).rejects.toThrow('ms must be a whole number from 0');
    await expect(clock.advance(1.5)).rejects.toThrow(RangeError);
    await expect(clock.advance(1)).rejects.toThrow('no application uses this clock');
  });
});

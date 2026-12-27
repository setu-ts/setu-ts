import type { IRecurringBatch, IRecurringOccurrence } from '../../src/adapters/queue-adapter.ts';

export const everyMinute = '* * * * *';
export const active = (): boolean => true;

export function row(
  id = 'r',
  name = 'one',
  data: unknown = {},
  cron = everyMinute,
  nextRunAtMs = 0,
): IRecurringOccurrence {
  return { id, raw: JSON.stringify({ id, name, data, cron }), nextRunAtMs };
}

export function batch(...due: IRecurringOccurrence[]): IRecurringBatch {
  return { nowMs: 100, due };
}

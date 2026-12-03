/**
 * Zero-dependency cron parser for the scheduler plugin.
 *
 * Compiles a standard 5-field expression once and finds the next minute
 * whose fields match, on a "naive" timestamp: a local wall-clock time written
 * as if it were UTC, so the field scan is plain `getUTC*` arithmetic. Which
 * instant a naive time is in a given zone is `zoned-next.ts`'s job. Plugins
 * cannot import each other, so this is an independent copy of the
 * queue-plugin's cron calculator.
 *
 * @module
 */

/**
 * Parses a cron field into a set of valid values.
 *
 * Supports: asterisk, lists, ranges, and step values.
 *
 * @param field - The cron field value
 * @param min - Minimum valid value
 * @param max - Maximum valid value
 * @returns Set of valid values
 * @throws {Error} If the field is invalid
 */
function parseField(field: string, min: number, max: number): Set<number> {
  const values = new Set<number>();

  if (field === '*') {
    for (let i = min; i <= max; i++) {
      values.add(i);
    }
    return values;
  }

  // Handle step values: n-m/s
  const stepMatch = field.match(/^(\d+)-(\d+)\/(\d+)$/);
  if (stepMatch) {
    const start = parseInt(stepMatch[1], 10);
    const end = parseInt(stepMatch[2], 10);
    const step = parseInt(stepMatch[3], 10);
    // N1 FIX: Add start > end validation (same as plain-range branch)
    if (start < min || end > max || start > end || step <= 0) {
      throw new Error(`Invalid cron field: ${field}`);
    }
    for (let i = start; i <= end; i += step) {
      values.add(i);
    }
    return values;
  }

  // Handle step-only values: */n
  const stepOnlyMatch = field.match(/^\*\/(\d+)$/);
  if (stepOnlyMatch) {
    const step = parseInt(stepOnlyMatch[1], 10);
    if (step <= 0) {
      throw new Error(`Invalid cron field: ${field}`);
    }
    for (let i = min; i <= max; i += step) {
      values.add(i);
    }
    return values;
  }

  // Handle range: n-m
  const rangeMatch = field.match(/^(\d+)-(\d+)$/);
  if (rangeMatch) {
    const start = parseInt(rangeMatch[1], 10);
    const end = parseInt(rangeMatch[2], 10);
    if (start < min || end > max || start > end) {
      throw new Error(`Invalid cron field: ${field}`);
    }
    for (let i = start; i <= end; i++) {
      values.add(i);
    }
    return values;
  }

  // Handle list: n,m,o
  if (field.includes(',')) {
    const parts = field.split(',');
    for (const part of parts) {
      const n = parseInt(part, 10);
      if (isNaN(n) || n < min || n > max) {
        throw new Error(`Invalid cron field: ${field}`);
      }
      values.add(n);
    }
    return values;
  }

  // Handle single value
  const n = parseInt(field, 10);
  if (isNaN(n) || n < min || n > max) {
    throw new Error(`Invalid cron field: ${field}`);
  }
  values.add(n);

  return values;
}

/**
 * How a job behaves across a daylight-saving change (see `IScheduler.cron`).
 *
 * A `fixed-time` job — neither its minute nor its hour field starts with `*`
 * — fires once per matching local time. An `interval` job fires at every
 * instant whose local reading matches.
 */
export type CronJobClass = 'fixed-time' | 'interval';

/** A parsed 5-field expression, built once at registration. */
export interface CompiledCron {
  /** The expression as written. */
  readonly expression: string;
  /** Matching minutes (0-59). */
  readonly minutes: ReadonlySet<number>;
  /** Matching hours (0-23). */
  readonly hours: ReadonlySet<number>;
  /** Matching days of the month (1-31). */
  readonly daysOfMonth: ReadonlySet<number>;
  /** Matching months (1-12). */
  readonly months: ReadonlySet<number>;
  /** Matching days of the week (0-6, 0 = Sunday). */
  readonly daysOfWeek: ReadonlySet<number>;
  /** Whether the day-of-month field is restricted (not `*`). */
  readonly domSpecified: boolean;
  /** Whether the day-of-week field is restricted (not `*`). */
  readonly dowSpecified: boolean;
  /** The daylight-saving class. */
  readonly jobClass: CronJobClass;
}

/**
 * Parses and validates a 5-field cron expression.
 *
 * @param expression - The cron expression (minute hour day month dayOfWeek)
 * @returns The compiled expression
 * @throws {Error} If the expression is invalid
 */
export function compileCron(expression: string): CompiledCron {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Invalid cron expression: ${expression}`);
  }
  try {
    return {
      expression,
      minutes: parseField(parts[0], 0, 59),
      hours: parseField(parts[1], 0, 23),
      daysOfMonth: parseField(parts[2], 1, 31),
      months: parseField(parts[3], 1, 12),
      daysOfWeek: parseField(parts[4], 0, 6),
      domSpecified: parts[2] !== '*',
      dowSpecified: parts[4] !== '*',
      jobClass: parts[0].startsWith('*') || parts[1].startsWith('*') ? 'interval' : 'fixed-time',
    };
  } catch {
    throw new Error(`Invalid cron expression: ${expression}`);
  }
}

/**
 * Finds the first minute at or after `startMs` whose fields match, treating
 * the timestamp as a naive wall-clock time (UTC arithmetic).
 *
 * Day-of-month and day-of-week combine by union when both are restricted
 * (standard cron behaviour).
 *
 * @param compiled - The compiled expression
 * @param startMs - The first naive minute to consider
 * @returns The matching naive minute, in ms
 * @throws {Error} If nothing matches within about four years
 */
export function nextMatchAtOrAfter(compiled: CompiledCron, startMs: number): number {
  const { minutes, hours, daysOfMonth, months, daysOfWeek, domSpecified, dowSpecified } = compiled;
  const date = new Date(startMs);

  // Search for up to 4 years (to handle leap years)
  const maxIterations = 366 * 24 * 60;
  let iterations = 0;

  while (iterations < maxIterations) {
    iterations++;

    const month = date.getUTCMonth() + 1; // 1-12
    const dayOfMonth = date.getUTCDate(); // 1-31
    const dayOfWeek = date.getUTCDay(); // 0-6 (0 = Sunday)
    const hour = date.getUTCHours();
    const minute = date.getUTCMinutes();

    // Check month
    if (!months.has(month)) {
      // Advance to next valid month
      date.setUTCDate(1);
      date.setUTCHours(0, 0, 0, 0);
      let foundMonth = false;
      for (let m = month; m <= 12; m++) {
        if (months.has(m)) {
          date.setUTCMonth(m - 1);
          foundMonth = true;
          break;
        }
      }
      if (!foundMonth) {
        date.setUTCFullYear(date.getUTCFullYear() + 1);
        date.setUTCMonth(0);
        date.setUTCDate(1);
        date.setUTCHours(0, 0, 0, 0);
      }
      continue;
    }

    // Check day of month and day of week
    const domMatch = daysOfMonth.has(dayOfMonth);
    const dowMatch = daysOfWeek.has(dayOfWeek);

    if (domSpecified && dowSpecified) {
      // OR semantics: fire if either matches
      if (!domMatch && !dowMatch) {
        date.setUTCHours(23, 59, 59, 999);
        date.setUTCDate(date.getUTCDate() + 1);
        date.setUTCHours(0, 0, 0, 0);
        continue;
      }
    } else if (domSpecified) {
      if (!domMatch) {
        date.setUTCHours(23, 59, 59, 999);
        date.setUTCDate(date.getUTCDate() + 1);
        date.setUTCHours(0, 0, 0, 0);
        continue;
      }
    } else if (dowSpecified) {
      if (!dowMatch) {
        date.setUTCHours(23, 59, 59, 999);
        date.setUTCDate(date.getUTCDate() + 1);
        date.setUTCHours(0, 0, 0, 0);
        continue;
      }
    }

    // Check hour
    if (!hours.has(hour)) {
      // Advance to next valid hour
      let foundHour = false;
      for (let h = hour + 1; h <= 23; h++) {
        if (hours.has(h)) {
          date.setUTCHours(h, 0, 0, 0);
          foundHour = true;
          break;
        }
      }
      if (!foundHour) {
        date.setUTCHours(23, 59, 59, 999);
        date.setUTCDate(date.getUTCDate() + 1);
        date.setUTCHours(0, 0, 0, 0);
      }
      continue;
    }

    // Check minute
    if (!minutes.has(minute)) {
      // Advance to next valid minute
      let foundMinute = false;
      for (let m = minute + 1; m <= 59; m++) {
        if (minutes.has(m)) {
          date.setUTCMinutes(m);
          date.setUTCSeconds(0);
          date.setUTCMilliseconds(0);
          foundMinute = true;
          break;
        }
      }
      if (!foundMinute) {
        // Advance to next hour
        date.setUTCMinutes(59);
        date.setUTCSeconds(59);
        date.setUTCMilliseconds(999);
        date.setUTCHours(date.getUTCHours() + 1);
        date.setUTCMinutes(0);
        date.setUTCSeconds(0);
        date.setUTCMilliseconds(0);
      }
      continue;
    }

    // All fields match
    date.setUTCSeconds(0);
    date.setUTCMilliseconds(0);
    return date.getTime();
  }

  throw new Error(`Cron expression did not resolve within 4 years: ${compiled.expression}`);
}

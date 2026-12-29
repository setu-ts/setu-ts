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
 * Parses a cron field as a union of individual items.
 *
 * @param field - The cron field value
 * @param name - The field name for a refusal
 * @param min - Minimum valid value
 * @param max - Maximum valid value
 * @returns Set of valid values
 */
function parseField(field: string, name: string, min: number, max: number): Set<number> {
  const values = new Set<number>();
  const refusal = () =>
    new Error(
      `Cron ${name} must be a comma-separated list of *, numbers, ranges, */step or range/step within ${min}–${max}, with ascending ranges and steps from 1 to ${max - min + 1}.`,
    );

  for (const item of field.split(',')) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
    if (match === null) throw refusal();

    const [, base, first, last, stride] = match;
    const wildcard = base === '*';
    if (stride !== undefined && !wildcard && last === undefined) throw refusal();
    const start = wildcard ? min : parseInt(first, 10);
    const end = wildcard ? max : parseInt(last ?? first, 10);
    const step = stride === undefined ? 1 : parseInt(stride, 10);
    if (start < min || end > max || start > end || step <= 0 || step > max - min + 1) {
      throw refusal();
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }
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
  const parts = typeof expression === 'string' ? expression.match(/\S+/g) : null;
  if (parts?.length !== 5) {
    throw new Error(
      'Cron expression must have five fields: minute, hour, day of month, month, day of week.',
    );
  }
  return {
    expression,
    minutes: parseField(parts[0], 'minute', 0, 59),
    hours: parseField(parts[1], 'hour', 0, 23),
    daysOfMonth: parseField(parts[2], 'day of month', 1, 31),
    months: parseField(parts[3], 'month', 1, 12),
    daysOfWeek: parseField(parts[4], 'day of week', 0, 6),
    domSpecified: !parts[2].split(',').includes('*'),
    dowSpecified: !parts[4].split(',').includes('*'),
    // Only the first character of the whole field counts, as in Linux cron.
    jobClass: parts[0].startsWith('*') || parts[1].startsWith('*') ? 'interval' : 'fixed-time',
  };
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

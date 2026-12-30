/**
 * Zero-dependency cron calculator for recurring jobs.
 *
 * Computes the next fire time for a standard 5-field cron expression.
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
 * Computes the next fire time for a cron expression.
 *
 * Supports standard 5-field cron: minute hour day-of-month month day-of-week.
 * Supports asterisk, lists, ranges, and step values.
 *
 * Day-of-month and day-of-week use OR semantics (standard cron behavior):
 * if both are specified, the job fires when either matches.
 *
 * @param cron - The cron expression
 * @param fromMs - The timestamp to compute from (ms since epoch)
 * @returns The next fire time in ms since epoch
 * @throws {Error} If the cron expression is invalid
 *
 * @example
 * ```typescript
 * const now = runtime.now(); // Use runtime clock, not Date.now()
 * cronNextMs('* * * * *', now); // Next minute
 * cronNextMs('0 9 * * 1-5', now); // 9 AM on weekdays
 * cronNextMs('5 * * * *', now); // Every hour at :05
 * ```
 * @since 0.1.0
 */
export function cronNextMs(cron: string, fromMs: number): number {
  const parts = typeof cron === 'string' ? cron.match(/\S+/g) : null;
  if (parts?.length !== 5) {
    throw new Error(
      'Cron expression must have five fields: minute, hour, day of month, month, day of week.',
    );
  }

  const minutes = parseField(parts[0], 'minute', 0, 59);
  const hours = parseField(parts[1], 'hour', 0, 23);
  const daysOfMonth = parseField(parts[2], 'day of month', 1, 31);
  const months = parseField(parts[3], 'month', 1, 12);
  const daysOfWeek = parseField(parts[4], 'day of week', 0, 6);

  // Check if both DOM and DOW are specified (not just *)
  const domSpecified = !parts[2].split(',').includes('*');
  const dowSpecified = !parts[4].split(',').includes('*');

  // Start from the next minute
  const date = new Date(fromMs + 60000); // +1 minute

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
        date.setUTCDate(dayOfMonth + 1);
        date.setUTCHours(0, 0, 0, 0);
        continue;
      }
    } else {
      // AND semantics: fire if both match (or one is *)
      if (!domMatch || !dowMatch) {
        date.setUTCDate(dayOfMonth + 1);
        date.setUTCHours(0, 0, 0, 0);
        continue;
      }
    }

    // Check hour
    if (!hours.has(hour)) {
      date.setUTCHours(hour + 1);
      date.setUTCMinutes(0, 0, 0);
      continue;
    }

    // Check minute
    if (!minutes.has(minute)) {
      // Find next valid minute in current hour
      let foundMinute = false;
      for (let m = minute + 1; m <= 59; m++) {
        if (minutes.has(m)) {
          date.setUTCMinutes(m);
          date.setUTCSeconds(0, 0);
          foundMinute = true;
          break;
        }
      }
      if (!foundMinute) {
        date.setUTCHours(hour + 1);
        date.setUTCMinutes(0, 0, 0);
      }
      continue;
    }

    // Found a valid time
    date.setUTCSeconds(0, 0);
    return date.getTime();
  }

  throw new Error('Could not compute next fire time within 4 years');
}

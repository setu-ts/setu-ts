/**
 * IANA time-zone validation and UTC-offset lookup, through `Intl` only.
 *
 * `Intl.DateTimeFormat` (ECMA-402) is available on Node, Bun, Deno and
 * Workers without an import, so no runtime API enters the plugin. Nothing
 * here reads a clock: an instant is always passed in.
 *
 * @module
 */

/** The zone the scheduler uses when none is configured. */
export const DEFAULT_TIME_ZONE = 'UTC';

/**
 * Refuses a value that is not an IANA time-zone name the runtime recognises.
 *
 * An offset such as `'+01:00'` is refused even though the runtimes accept it:
 * a fixed offset never follows daylight saving, so `'+01:00'` written for
 * Berlin is wrong for half the year. A deliberately fixed offset is still
 * expressible as an `Etc/GMT±N` zone.
 *
 * The accepted name is returned in the runtime's canonical spelling
 * (`'europe/berlin'` → `'Europe/Berlin'`), so spellings that differ only in
 * letter case share one clock, and the clock cache is bounded by the
 * runtime's list of zone names. Node and Deno also merge some aliases
 * (`'Etc/UTC'` → `'UTC'`); Bun keeps them apart, which costs a clock, not a
 * different fire time.
 *
 * @param value - The configured value
 * @param label - What the value was given as, for the message
 * @returns The zone's canonical name
 * @throws {RangeError} If the value is not a string, is an offset, or is not
 *   a zone `Intl.DateTimeFormat` accepts
 */
export function assertTimeZone(value: unknown, label: string): string {
  if (typeof value === 'string' && value !== '' && !/^[+-]/.test(value)) {
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
    } catch {
      // Refused below, with the same message as every other bad value.
    }
  }
  throw new RangeError(
    `${label} ${describeValue(value)} is not an IANA time zone name such as 'Europe/Berlin'`,
  );
}

/**
 * A refused value as the message shows it. Nothing here can throw: an object,
 * function or symbol is named by its type, never converted, because its
 * `toString` or `toJSON` is the caller's code and may itself throw.
 */
function describeValue(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'number':
    case 'boolean':
    case 'undefined':
      return String(value);
    case 'bigint':
      return `${String(value)}n`;
    case 'symbol':
      return '(a symbol)';
    case 'function':
      return '(a function)';
    default:
      return value === null ? 'null' : '(an object)';
  }
}

/**
 * Reads UTC offsets for one zone. One formatter per clock; the scheduler keeps
 * one clock per zone in use.
 */
export class ZoneClock {
  /** `true` for `'UTC'`, whose offset is always zero and needs no `Intl` call. */
  readonly isUtc: boolean;
  readonly #format: Intl.DateTimeFormat | null;

  /**
   * @param timeZone - A zone already accepted by {@linkcode assertTimeZone}
   */
  constructor(timeZone: string) {
    this.isUtc = timeZone === DEFAULT_TIME_ZONE;
    this.#format = this.isUtc
      ? null
      : new Intl.DateTimeFormat('en-US', {
          timeZone,
          hourCycle: 'h23',
          year: 'numeric',
          month: 'numeric',
          day: 'numeric',
          hour: 'numeric',
          minute: 'numeric',
          second: 'numeric',
        });
  }

  /**
   * The zone's UTC offset at an instant, in ms (positive east of UTC).
   *
   * @param instantMs - The instant, as epoch ms
   * @returns Local wall time minus UTC, in ms
   */
  offsetAt(instantMs: number): number {
    if (this.#format === null) return 0;
    const fields: Record<string, string> = {};
    for (const part of this.#format.formatToParts(instantMs)) fields[part.type] = part.value;
    const wall = Date.UTC(
      Number(fields['year']),
      Number(fields['month']) - 1,
      Number(fields['day']),
      Number(fields['hour']),
      Number(fields['minute']),
      Number(fields['second']),
    );
    return wall - (instantMs - (((instantMs % 1000) + 1000) % 1000));
  }
}

/**
 * The next fire of a compiled cron expression, read on a zone's wall clock.
 *
 * The rule (documented on `IScheduler.cron`): a fixed-time job's times the
 * clock skips fire at the instant of the jump, once for that jump however
 * many it skips, and a time that occurs twice fires on its first pass; an interval
 * job fires at every instant whose local reading matches.
 *
 * @module
 */
import { nextMatchAtOrAfter } from './cron-parser.ts';
import type { CompiledCron } from './cron-parser.ts';
import type { ZoneClock } from './time-zone.ts';

const MINUTE = 60_000;
const DAY = 86_400_000;
const SECOND = 1_000;

/**
 * The instants a naive wall time maps to in `clock`'s zone, per the job class.
 *
 * Offsets are read a day either side of the naive time taken as an instant:
 * every zone's offset lies within that window, so the two readings are the
 * offsets on each side of any one transition near it. A candidate offset `o`
 * names a real instant only when the zone actually has offset `o` at
 * `naive - o`.
 */
function instantsOf(compiled: CompiledCron, clock: ZoneClock, naive: number): number[] {
  const before = clock.offsetAt(naive - DAY);
  const after = clock.offsetAt(naive + DAY);
  if (before === after) return [naive - before];

  const valid = [naive - Math.max(before, after), naive - Math.min(before, after)].filter(
    (instant) => clock.offsetAt(instant) === naive - instant,
  );
  if (valid.length === 0) {
    // The clock skips this local time. Only a fixed-time job fires, at the jump.
    return compiled.jobClass === 'fixed-time'
      ? [jumpInstant(clock, naive - Math.max(before, after), naive - Math.min(before, after))]
      : [];
  }
  // A repeated local time fires on its first pass only, for a fixed-time job.
  return compiled.jobClass === 'fixed-time' ? valid.slice(0, 1) : valid;
}

/**
 * The first whole second in `(low, high]` whose offset differs from `low`'s —
 * the instant the clock jumps.
 */
function jumpInstant(clock: ZoneClock, low: number, high: number): number {
  const offsetBefore = clock.offsetAt(low);
  let lo = low;
  let hi = high;
  while (hi - lo > SECOND) {
    const mid = lo + Math.floor((hi - lo) / (2 * SECOND)) * SECOND;
    if (clock.offsetAt(mid) === offsetBefore) lo = mid;
    else hi = mid;
  }
  return hi;
}

/**
 * The spread between the largest and smallest offset read a day either side
 * of `instant` and at it; zero when no transition is near.
 */
function offsetSpread(clock: ZoneClock, instant: number): number {
  const offsets = [
    clock.offsetAt(instant - DAY),
    clock.offsetAt(instant),
    clock.offsetAt(instant + DAY),
  ];
  return Math.max(...offsets) - Math.min(...offsets);
}

/**
 * Computes the next fire strictly after `fromMs`.
 *
 * The naive scan starts early enough to reach a second-pass fire whose wall
 * time reads earlier than now. After the first naive time that yields an
 * instant, the scan continues for the offset spread near that instant, so the
 * earliest instant wins even where local time runs backwards or jumps.
 *
 * @param compiled - The compiled expression
 * @param clock - The zone's clock
 * @param fromMs - The instant to compute from, as epoch ms
 * @returns The next fire, as epoch ms
 * @throws {Error} If nothing matches within about four years
 */
export function cronNextInZone(compiled: CompiledCron, clock: ZoneClock, fromMs: number): number {
  const fromMinute = fromMs - (((fromMs % MINUTE) + MINUTE) % MINUTE);
  if (clock.isUtc) return nextMatchAtOrAfter(compiled, fromMinute + MINUTE);

  const lowest = Math.min(
    clock.offsetAt(fromMs - DAY),
    clock.offsetAt(fromMs),
    clock.offsetAt(fromMs + DAY),
  );
  let naive = nextMatchAtOrAfter(compiled, fromMinute + lowest + MINUTE);
  let best: number | undefined;
  let limit = Number.POSITIVE_INFINITY;
  for (;;) {
    for (const instant of instantsOf(compiled, clock, naive)) {
      if (instant > fromMs && (best === undefined || instant < best)) best = instant;
    }
    if (best !== undefined && limit === Number.POSITIVE_INFINITY) {
      limit = naive + offsetSpread(clock, best);
    }
    if (best !== undefined && naive >= limit) return best;
    naive = nextMatchAtOrAfter(compiled, naive + MINUTE);
    if (best !== undefined && naive > limit) return best;
  }
}

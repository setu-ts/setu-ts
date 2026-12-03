/**
 * Prints the named daylight-saving cases as JSON, so the same table can be
 * computed on Node, Bun and Deno and compared. Imports only the plugin's
 * dependency-free cron modules, so each runtime runs this file directly.
 *
 * @module
 */
import { compileCron } from '../../src/cron/cron-parser.ts';
import { ZoneClock } from '../../src/cron/time-zone.ts';
import { cronNextInZone } from '../../src/cron/zoned-next.ts';

const CASES: readonly (readonly [zone: string, expression: string, fromIso: string])[] = [
  ['Europe/Berlin', '30 2 * * *', '2025-03-29T12:00:00Z'],
  ['Europe/Berlin', '30 2 * * *', '2025-10-25T12:00:00Z'],
  ['Europe/Berlin', '0 * * * *', '2025-10-25T23:30:00Z'],
  ['America/New_York', '30 2 * * *', '2025-03-08T12:00:00Z'],
  ['America/Santiago', '0 0 * * *', '2024-09-06T12:00:00Z'],
  ['Australia/Lord_Howe', '15 2 * * *', '2025-10-04T00:00:00Z'],
  ['Pacific/Apia', '0 3 * * *', '2011-12-28T00:00:00Z'],
  ['Asia/Kathmandu', '0 9 * * *', '2025-01-15T00:00:00Z'],
];

const table = CASES.map(([zone, expression, fromIso]) => {
  const compiled = compileCron(expression);
  const clock = new ZoneClock(zone);
  const fires: string[] = [];
  let from = Date.parse(fromIso);
  for (let i = 0; i < 4; i++) {
    from = cronNextInZone(compiled, clock, from);
    fires.push(new Date(from).toISOString());
  }
  return { zone, expression, fromIso, fires };
});

// eslint-disable-next-line no-console -- the fixture's output is its result
console.log(JSON.stringify(table));

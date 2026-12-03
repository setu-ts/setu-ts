/**
 * No source comment, README, agent card, guide or `PUBLIC_API.md` still says
 * cron runs in UTC only, or shows the scheduler's `timezone` option, which was
 * renamed `timeZone` when cron jobs gained IANA time zones. The claims were
 * scattered over fifteen places; this scan keeps a missed or new one from
 * shipping. Each pattern carries a sample it must match, so a pattern that
 * stopped matching anything fails here rather than passing vacuously.
 *
 * @module
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Phrases a UTC-only claim or the old option takes, each with a sample it must match. */
const FORBIDDEN: readonly (readonly [pattern: RegExp, sample: string])[] = [
  [/5-field UTC/, 'The 5-field UTC cron parser'],
  [/\bUTC cron\b/, 'Registers a UTC cron job.'],
  [/Only `'UTC'`/, "Only `'UTC'` is supported in this release."],
  [/Non-UTC/, 'Non-UTC timezones are not supported'],
  [
    /\(5-field, UTC\)|cron expression \(UTC\)|\(UTC\)\. Always present/,
    '5-field cron expression (UTC)',
  ],
  [/\btimezone\??:/, "SchedulerPlugin({ timezone: 'UTC' })"],
];

/** Files scanned, relative to the repository root. */
function scannedFiles(): string[] {
  const files = ['PUBLIC_API.md'];
  const walk = (dir: string, keep: (path: string) => boolean): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === 'dist') continue;
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path, keep);
      else if (keep(path)) files.push(path);
    }
  };
  walk('docs', (path) => path.endsWith('.md'));
  walk('packages', (path) =>
    /\/src\/.+\.ts$|\/(README|AGENT_CARD)\.md$/.test(path.split('\\').join('/')),
  );
  return files;
}

describe('scheduler time-zone claims', () => {
  it.each(FORBIDDEN)('pattern %s matches its own sample', (pattern, sample) => {
    expect(pattern.test(sample)).toBe(true);
  });

  it('finds no UTC-only claim or timezone option in sources and docs', () => {
    const files = scannedFiles();
    expect(files.length).toBeGreaterThan(500);
    const found: string[] = [];
    for (const file of files) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, index) => {
        for (const [pattern] of FORBIDDEN) {
          if (pattern.test(line)) found.push(`${file}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(found).toEqual([]);
  });
});

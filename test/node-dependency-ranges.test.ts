/**
 * The optional OpenTelemetry peers must admit the versions other libraries
 * hoist: npm checks an optional peer against whatever is installed, even when
 * nothing uses it, so a range that is too narrow refuses the whole install.
 *
 * @module
 */
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { EXTERNAL_RANGES, PEER_RANGES } from '../scripts/node-dependency-ranges.ts';

/** `[major, minor, patch]`. */
type Version = readonly [number, number, number];

const parse = (text: string): Version => {
  const parts = text.split('.').map(Number);
  return [parts[0] ?? NaN, parts[1] ?? NaN, parts[2] ?? NaN];
};

const compare = (a: Version, b: Version): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** Reads the one shape the peer table uses, `>=a.b.c <d.e.f`, and refuses any other. */
function admits(range: string, version: string): boolean {
  const bounds = /^>=(\d+\.\d+\.\d+) <(\d+\.\d+\.\d+)$/.exec(range);
  if (bounds === null) throw new Error(`unexpected peer range: ${range}`);
  const wanted = parse(version);
  return compare(wanted, parse(bounds[1]!)) >= 0 && compare(wanted, parse(bounds[2]!)) < 0;
}

async function peerOf(member: string, name: string): Promise<string | undefined> {
  const manifest = JSON.parse(
    await readFile(new URL(`../packages/${member}/package.json`, import.meta.url), 'utf8'),
  ) as { peerDependencies: Record<string, string> };
  return manifest.peerDependencies[name];
}

describe('the OpenTelemetry peer ranges', () => {
  // Bigtable 6 hoists `resources` 1.30; Sentry 10 hoists the 2.x SDK with API 1.9.
  const resources = [
    ['1.30.0', '1.30.1', '2.12.2', '3.2.0'],
    ['1.29.0', '4.0.0'],
  ] as const;
  const cases: readonly (readonly [string, string, readonly string[], readonly string[]])[] = [
    ['metrics-plugin', '@opentelemetry/resources', ...resources],
    ['metrics-plugin', '@opentelemetry/sdk-metrics', ...resources],
    ['telemetry-plugin', '@opentelemetry/resources', ...resources],
    ['telemetry-plugin', '@opentelemetry/sdk-trace', ['2.0.0', '2.12.2', '3.2.0'], ['4.0.0']],
    ['telemetry-plugin', '@opentelemetry/api', ['1.9.0', '1.9.1', '1.10.0'], ['1.8.0', '1.11.0']],
  ];

  for (const [member, name, allowed, refused] of cases) {
    it(`${member} accepts ${name} ${allowed.join(', ')}, not ${refused.join(', ')}`, async () => {
      const range = await peerOf(member, name);
      expect(range).toBe(PEER_RANGES[name]);
      for (const v of allowed) expect([v, admits(range!, v)]).toEqual([v, true]);
      for (const v of refused) expect([v, admits(range!, v)]).toEqual([v, false]);
    });
  }

  it('always admits the version this repository builds against', () => {
    for (const [name, range] of Object.entries(PEER_RANGES)) {
      const built = EXTERNAL_RANGES[name]!.replace(/^[~^]/, '');
      expect([name, admits(range, built)]).toEqual([name, true]);
    }
  });
});

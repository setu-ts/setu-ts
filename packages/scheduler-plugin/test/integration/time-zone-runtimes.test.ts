/**
 * Time zones resolve the same way on Node, Bun and Deno: the named
 * daylight-saving table from `test/fixtures/zone-table.ts`, which imports only
 * the plugin's dependency-free cron modules, is computed in a child process
 * per runtime and must equal Node's. Each arm runs when its binary is
 * installed (CI's `node` job installs both). Workers is not an arm:
 * `SchedulerPlugin` refuses to register there.
 *
 * @module
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const fixture = fileURLToPath(new URL('../fixtures/zone-table.ts', import.meta.url));

function installed(binary: string): boolean {
  return spawnSync(binary, ['--version'], { encoding: 'utf8' }).status === 0;
}

function table(command: string, args: readonly string[]): unknown {
  const result = spawnSync(command, [...args, fixture], {
    encoding: 'utf8',
    env: { ...process.env, DENO_NO_PACKAGE_JSON: '1' },
  });
  expect(result.stderr, `${command} stderr`).toBe('');
  expect(result.status, `${command} exit status`).toBe(0);
  return JSON.parse(result.stdout);
}

const nodeTable = table(process.execPath, []);

describe('the zone table on every runtime', () => {
  it('is the expected table on Node', () => {
    expect(nodeTable).toContainEqual({
      zone: 'Europe/Berlin',
      expression: '30 2 * * *',
      fromIso: '2025-03-29T12:00:00Z',
      fires: [
        '2025-03-30T01:00:00.000Z',
        '2025-03-31T00:30:00.000Z',
        '2025-04-01T00:30:00.000Z',
        '2025-04-02T00:30:00.000Z',
      ],
    });
  });

  it.skipIf(!installed('bun'))('is the same on Bun', () => {
    expect(table('bun', [])).toEqual(nodeTable);
  });

  it.skipIf(!installed('deno'))('is the same on Deno', () => {
    expect(table('deno', ['run', '--no-config', '--no-lock'])).toEqual(nodeTable);
  });
});

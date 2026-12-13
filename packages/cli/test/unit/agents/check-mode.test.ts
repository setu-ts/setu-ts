import { describe, expect, it } from 'vitest';
import { runCli } from '../../../src/cli.ts';
import { VERSION } from '../../../src/constants.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';

describe('freshness independent of install and personal instructions', () => {
  it('V12-1 treats formatter whitespace as fresh and leaves its bytes untouched', async () => {
    const fs = createFakeFs({ '/app/package.json': '{}' });
    const output: string[] = [];
    const run = (...args: string[]) =>
      runCli(['agents', ...args], {
        fs,
        cwd: '/app',
        now: () => 0,
        log: (line) => output.push(line),
        error: () => {},
      });
    expect(await run()).toBe(0);
    const formatted = fs.read('/app/AGENTS.md').replace('## Commands', '\n\n##   Commands');
    await fs.writeFile('/app/AGENTS.md', new TextEncoder().encode(formatted));
    expect(await run('--check')).toBe(0);
    expect(await run()).toBe(0);
    expect(fs.read('/app/AGENTS.md')).toBe(formatted);
    expect(output.join('\n')).toContain('unchanged');
  });
  it('ignores personal edits and card presence, but detects manifest and version changes', async () => {
    const fs = createFakeFs({ '/app/package.json': '{"dependencies":{"@setu-ts/common":"1"}}' });
    const errors: string[] = [];
    const run = (...args: string[]) =>
      runCli(['agents', ...args], {
        fs,
        cwd: '/app',
        now: () => 0,
        log: () => {},
        error: (s) => errors.push(s),
      });
    expect(await run('--check')).toBe(1);
    expect(fs.writes).toEqual([]);
    expect(await run()).toBe(0);
    expect(errors.some((s) => s.startsWith('card not found:'))).toBe(true);
    errors.length = 0;
    expect(await run('--check')).toBe(0);
    expect(errors).toEqual([]);
    const brief = fs.read('/app/AGENTS.md');
    await fs.writeFile('/app/AGENTS.md', new TextEncoder().encode('personal\n' + brief + '\nmore'));
    expect(await run('--check')).toBe(0);
    await fs.writeFile(
      '/app/AGENTS.md',
      new TextEncoder().encode(brief.replace('# Setu-TS ', '# Setu-TS old-')),
    );
    // A version stamp alone is not staleness. --check passes and names
    // both versions once; write mode still rewrites the stamp.
    const notices: string[] = [];
    const runNoticed = (...args: string[]) =>
      runCli(['agents', ...args], {
        fs,
        cwd: '/app',
        now: () => 0,
        log: (s) => notices.push(s),
        error: (s) => errors.push(s),
      });
    expect(await runNoticed('--check')).toBe(0);
    expect(errors).toEqual([]);
    expect(notices).toEqual([
      `/app/AGENTS.md: agent brief is stamped for Setu-TS old-${VERSION}; this CLI is ${VERSION} — run setu agents to refresh it`,
    ]);
    expect(await run()).toBe(0);
    expect(fs.read('/app/AGENTS.md')).toContain(`# Setu-TS ${VERSION} — agent brief`);
    await fs.writeFile(
      '/app/package.json',
      new TextEncoder().encode('{"dependencies":{"@setu-ts/cache-plugin":"1"}}'),
    );
    expect(await run('--check')).toBe(1);
  });

  it('adds card presence only when --strict is requested with --check', async () => {
    const fs = createFakeFs({ '/app/package.json': '{"dependencies":{"@setu-ts/common":"1"}}' });
    const errors: string[] = [];
    const run = (...args: string[]) =>
      runCli(['agents', ...args], {
        fs,
        cwd: '/app',
        now: () => 0,
        log: () => {},
        error: (s) => errors.push(s),
      });
    expect(await run()).toBe(0);
    errors.length = 0;
    // Plain --check stays install-independent (C1), so a missing card passes.
    expect(await run('--check')).toBe(0);
    expect(errors).toEqual([]);
    expect(await run('--check', '--strict')).toBe(1);
    expect(errors).toEqual([
      '/app/AGENTS.md: card not found: node_modules/@setu-ts/common/AGENT_CARD.md — run install',
    ]);
    errors.length = 0;
    expect(await run('--strict')).toBe(2);
    expect(errors).toEqual(['--strict requires --check.']);
  });
});

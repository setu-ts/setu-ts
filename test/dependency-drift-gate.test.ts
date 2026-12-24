import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const WORKFLOW = '.github/workflows/drift.yml';

async function readWorkflow(): Promise<string> {
  return await readFile(WORKFLOW, 'utf8');
}

/** The text of one named step, up to the blank line that ends it. */
function stepOf(text: string, name: string): string {
  const start = text.indexOf(`- name: ${name}\n`);
  if (start === -1) throw new Error(`No step named ${name}`);
  return text.slice(start, text.indexOf('\n\n', start));
}

/**
 * The dependency-drift job is the one gate whose own failure looks like its
 * success: the job carries `continue-on-error: true`, so a broken step still
 * reports the run green while filing a "Dependency drift detected" issue that
 * has checked nothing. Issue #216 was exactly that — the very first scheduled
 * run exited 127 on a missing `rg`, and the workflow never once resolved a
 * dependency. These pins are the M53 precedent applied here: assert the wiring,
 * because a regression is a one-word edit that CI reports as passing.
 */
describe('dependency drift gate configuration', () => {
  it('pins the same helm as ci.yml before its tests run', async () => {
    // Issue #575: script-entrypoints renders k8s/chart with `helm template`, and
    // the runner image's helm renders it differently. ci.yml pinned helm (#588);
    // this workflow did not, so every drift run reported a test failure that no
    // dependency caused. Both workflows must pin one version, before the tests.
    const text = await readWorkflow();
    const ci = await readFile('.github/workflows/ci.yml', 'utf8');
    const pin = /uses:\s*azure\/setup-helm@v\d+\n(?:\s+if:[^\n]*\n)?\s+with:\n\s+version:\s*(\S+)/;
    const ciVersion = pin.exec(ci)?.[1];
    expect(ciVersion, 'ci.yml pins helm').toMatch(/^v\d+\.\d+\.\d+$/);
    expect(pin.exec(text)?.[1], 'drift.yml pins helm').toBe(ciVersion);
    expect(text.indexOf('azure/setup-helm@')).toBeLessThan(
      text.indexOf('- name: Test against fresh resolution'),
    );
  });

  it('checks out develop, not the default branch', async () => {
    // Issue #507: a scheduled run checks out `main`, the last release, so the
    // gates reported a test race develop had already fixed. The one checkout
    // in this workflow must name develop explicitly.
    const text = await readWorkflow();
    const checkouts = text.match(/uses:\s*actions\/checkout@/g) ?? [];
    expect(checkouts).toHaveLength(1);
    const step = text.slice(
      text.indexOf('uses: actions/checkout@'),
      text.indexOf('\n\n', text.indexOf('uses: actions/checkout@')),
    );
    expect(step).toMatch(/^\s+ref: develop$/m);
  });

  it('uses only tools the runner image actually provides', async () => {
    // ripgrep is NOT installed on ubuntu-24.04. `rg --files` exited 127 before
    // any resolution ran, and the report step attributed that to drift.
    expect(await readWorkflow()).not.toMatch(/(^|\s)rg\s/m);
  });

  it('resolves every declared range fresh, then installs that lock frozen', async () => {
    // M111e3: one pnpm lock covers every package, app and tooling dependency, so
    // resolving the declared ranges IS the whole graph the gates walk. The
    // committed lock is kept for the report before it is removed, and the
    // fresh lock is installed frozen so the gates run against exactly what the
    // report describes rather than a second, unreported resolution.
    const step = stepOf(await readWorkflow(), 'Resolve every declared range fresh');
    expect(step).toContain('id: resolve');
    expect(step).toContain('continue-on-error: true');
    const order = [
      'cp pnpm-lock.yaml "$RUNNER_TEMP/pnpm-lock.committed.yaml"',
      'rm pnpm-lock.yaml',
      'pnpm install --lockfile-only',
      'pnpm install --frozen-lockfile',
    ];
    let previous = -1;
    for (const command of order) {
      const index = step.indexOf(command);
      expect(index, command).toBeGreaterThan(previous);
      previous = index;
    }
  });

  it('reports drift by comparing the committed lock with the fresh one', async () => {
    const step = stepOf(await readWorkflow(), 'Attribute drift and summarize gates');
    // `--silent`: pnpm's own run banner would otherwise land in the issue body.
    expect(step).toMatch(
      /pnpm --silent run dependency:drift "\$RUNNER_TEMP\/pnpm-lock\.committed\.yaml" \\\n\s+pnpm-lock\.yaml > "\$report"/,
    );
  });

  it('audits the committed website lock and reports a failed audit', async () => {
    const text = await readWorkflow();
    const step = stepOf(text, 'Audit the website lockfile');
    expect(step).toContain('id: website_audit');
    expect(step).toContain('continue-on-error: true');
    expect(step).toContain('run: node scripts/audit.ts website');
    // Before the fresh resolution, so a failed resolve cannot skip it.
    expect(text.indexOf('- name: Audit the website lockfile')).toBeLessThan(
      text.indexOf('- name: Resolve every declared range fresh'),
    );
    // `pnpm run` and `pnpm exec` install missing dependencies first, and the resolve step would then
    // reuse the committed versions instead of resolving the ranges fresh.
    const commands = text
      .slice(0, text.indexOf('- name: Resolve every declared range fresh'))
      .split('\n')
      .filter((line) => !/^\s*#/.test(line) && !line.includes('uses:'))
      .join('\n');
    expect(commands).not.toMatch(/\bpnpm\b/);
    const report = stepOf(text, 'Attribute drift and summarize gates');
    expect(report).toContain('WEBSITE_AUDIT_OUTCOME: ${{ steps.website_audit.outcome }}');
    expect(report).toContain('"| website/pnpm-lock.yaml | $WEBSITE_AUDIT_OUTCOME |"');
    expect(report).toContain('[ "$WEBSITE_AUDIT_OUTCOME" != success ]');
  });

  it('never tests a resolution other than the fresh one', async () => {
    const text = await readWorkflow();
    // `DENO_FLAGS` was inert and made the gates test the COMMITTED lock while
    // their step names claimed the fresh graph (issue #216); an unfrozen
    // install would resolve a second graph the report never describes.
    expect(text).not.toMatch(/^\s*DENO_FLAGS:/m);
    expect(text).not.toContain('--no-frozen-lockfile');
    expect(text).not.toContain('dependency-drift.lock');
  });

  it('keeps the resolve step gating the four reported gates', async () => {
    const text = await readWorkflow();
    // Every gate is conditioned on a successful resolve; without that a failed
    // resolution would report four misleading `success` rows beneath it.
    const guards = text.match(/if: always\(\) && steps\.resolve\.outcome == 'success'\n/g);
    expect(guards?.length).toBe(4);
    for (const name of ['Format check', 'Lint', 'Type check against fresh resolution']) {
      expect(stepOf(text, name)).toContain("if: always() && steps.resolve.outcome == 'success'");
    }
  });
});

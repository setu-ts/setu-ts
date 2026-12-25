import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { findingAnchor } from '../../packages/cli/src/diagnostics/pointers.ts';
import { PACKAGES, readSource } from '../src/lib/repository.ts';

/** The shipped repair guide and the catalog generated from it. */
const skill = readSource('packages/cli/skills/setu-check/SKILL.md');
const findings: ReadonlyArray<{ id: string; docsUrl: string }> = JSON.parse(
  readSource('packages/cli/skills/setu-check/findings.json'),
);

describe('check-repairs page', () => {
  it('is offered for the package that ships the repair guide, the CLI alone', () => {
    for (const pkg of PACKAGES) {
      expect(pkg.repairs, pkg.slug).toBe(pkg.slug === 'cli');
    }
  });

  it('carries one `### <id>` heading per finding id, and the catalog promises its anchor', () => {
    expect(findings.map((finding) => finding.id).sort()).toEqual(
      [...skill.matchAll(/^### (setu\.\S+)$/gm)].map((match) => match[1]).sort(),
    );
    expect(findings.length).toBeGreaterThan(0);
    for (const finding of findings) {
      expect(skill).toContain(`### ${finding.id}`);
      expect(finding.docsUrl).toBe(
        `https://setu-ts.dev/packages/cli/check-repairs/#${findingAnchor(finding.id)}`,
      );
    }
  });

  it('collects the repair guide into the repository collection and routes it beside the agent card', async () => {
    const collection = await readFile(new URL('../src/content.config.ts', import.meta.url), 'utf8');
    expect(collection).toContain("'packages/cli/skills/setu-check/SKILL.md'");
    const page = await readFile(
      new URL('../src/pages/packages/[...slug].astro', import.meta.url),
      'utf8',
    );
    expect(page).toContain('check-repairs');
    expect(page).toContain('Check repairs');
  });
});

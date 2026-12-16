/**
 * The repository's own dependency-age cooldown settings, pinned to the one
 * definition the scaffolds render from.
 *
 * The repository installs from the same registries its scaffolds protect, so a
 * publish from the last minutes must not reach pnpm's own install, the compat
 * suite, or the Deno lane either. Each setting is asserted against
 * {@linkcode MINIMUM_RELEASE_AGE_DAYS} and the renderers, so a changed constant
 * fails here until every consumer is regenerated — and a file someone edits by
 * hand drifts away from what the scaffolds emit.
 *
 * @module
 */

import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  MINIMUM_RELEASE_AGE_DAYS,
  renderReleaseAgeBunInstall,
  renderReleaseAgeNpmrc,
} from '../packages/cli/src/templates/root-settings.ts';

describe("the repository's own dependency-age cooldown settings", () => {
  it('gives the compat suite the exact files the scaffolds emit', async () => {
    expect(await readFile('compat/.npmrc', 'utf8')).toBe(renderReleaseAgeNpmrc());
  });

  it('gives the compat Bun install the exact bunfig lines the scaffolds emit', async () => {
    expect(await readFile('compat/bunfig.toml', 'utf8')).toBe(
      `[install]\n${renderReleaseAgeBunInstall()}`,
    );
  });

  it('gives pnpm the one-day cooldown in minutes, needing no exclusion', async () => {
    // Every @setu-ts dependency in the workspace is a link, so the value needs
    // no exclusion. Anchored on the key — the YAML here is a flat mapping, and
    // compat.test.mjs reads it the same line-scan way.
    const workspace = await readFile('pnpm-workspace.yaml', 'utf8');
    const minutes = /^minimumReleaseAge: (\d+)$/m.exec(workspace)?.[1];
    expect(minutes, 'pnpm-workspace.yaml sets no minimumReleaseAge').toBeDefined();
    expect(Number(minutes)).toBe(MINIMUM_RELEASE_AGE_DAYS * 1440);
  });

  it('gives the Deno lane the one-day ISO duration', async () => {
    const lane = JSON.parse(await readFile('test/deno-lane/lane.config.json', 'utf8')) as {
      minimumDependencyAge?: string;
    };
    expect(lane.minimumDependencyAge).toBe(`P${MINIMUM_RELEASE_AGE_DAYS}D`);
  });
});

import { expect, it } from 'vitest';
import {
  BUNFIG_FILE,
  BUN_WORKSPACE_CONFIG,
  planBunWorkspaceLinker,
} from '../../../src/workspace/library.ts';
import { workspaceRootFiles } from '../../../src/workspace/root-files.ts';
import { workspaceProfile } from '../../../src/workspace/runtime-profile.ts';
import { brokerSpec } from '../../../src/workspace/transport.ts';

it('creates hoisted Bun roots and no configuration for npm or Deno', () => {
  for (const runtime of ['bun', 'node', 'deno'] as const) {
    const files = workspaceRootFiles('acme', 3000, brokerSpec('memory'), workspaceProfile(runtime));
    expect(files.find((file) => file.path === 'bunfig.toml')?.contents).toBe(
      runtime === 'bun' ? BUN_WORKSPACE_CONFIG : undefined,
    );
    const ignored = files.find((file) => file.path === '.gitignore')!.contents;
    expect(ignored).toContain('apps/*/build/');
    if (runtime !== 'deno') expect(ignored).toContain('apps/*/dist/');
  }
});

it('creates the root bunfig.toml when it is missing, carrying the release-age cooldown', () => {
  // The created file is the root's whole config: hoisted layout AND the
  // cooldown, so a member installing from the root inherits both.
  expect(BUN_WORKSPACE_CONFIG).toContain('minimumReleaseAge = 86400');
  expect(planBunWorkspaceLinker(undefined)).toEqual({
    kind: 'update',
    file: {
      path: BUNFIG_FILE,
      contents: BUN_WORKSPACE_CONFIG,
      managed: true,
    },
  });
});

it('treats a root that already carries the release-age cooldown as unchanged', () => {
  // An existing root written by an older CLI has `linker` only; one written by
  // this CLI also has the cooldown lines below it. Both already satisfy the
  // plan, so neither is rewritten.
  expect(planBunWorkspaceLinker(BUN_WORKSPACE_CONFIG)).toEqual({ kind: 'unchanged' });
});

it('plans the four older-workspace cases without rewriting TOML', () => {
  expect(planBunWorkspaceLinker(undefined)).toEqual({
    kind: 'update',
    file: {
      path: 'bunfig.toml',
      contents: BUN_WORKSPACE_CONFIG,
      managed: true,
    },
  });
  for (const source of [
    BUN_WORKSPACE_CONFIG,
    "[install] # layout\nlinker = 'hoisted' # preserve\n[run]\nbun = true\n",
  ]) {
    expect(planBunWorkspaceLinker(source)).toEqual({ kind: 'unchanged' });
  }
  for (const source of [
    '[install]\nlinker = "isolated"',
    '[install]\ncache = true',
    '[run]\nlinker = "hoisted"',
    '[install]\nlinker = "hoisted"\nlinker = "isolated"',
  ]) {
    expect(planBunWorkspaceLinker(source)).toMatchObject({
      kind: 'refused',
      message: expect.stringContaining('linker = "hoisted"'),
    });
  }
  // PR #515 review, superseded by the TOML parser: a multiline string holding
  // an `[install]` / hoisted pair is text, not configuration, and the parser
  // reads it as such — the fake pair no longer poisons the read. The real
  // table decides: one without a linker is refused for that reason, and one
  // carrying the real hoisted linker beside the string is unchanged.
  for (const quote of ['"""', "'''"]) {
    const fake = `note = ${quote}\n[install]\nlinker = "hoisted"\n${quote}\n`;
    expect(planBunWorkspaceLinker(`${fake}[install]\ncache = true\n`)).toMatchObject({
      kind: 'refused',
      message: expect.stringContaining('No install.linker setting found'),
    });
    expect(planBunWorkspaceLinker(`${fake}[install]\nlinker = "hoisted"\n`)).toEqual({
      kind: 'unchanged',
    });
  }
});

it('refuses a bunfig.toml the TOML parser rejects, naming the error', () => {
  expect(planBunWorkspaceLinker('[install\nlinker = "hoisted"\n')).toMatchObject({
    kind: 'refused',
    message: expect.stringContaining('Invalid TOML document'),
  });
});

it.each(['install = 5\n', 'install = 1979-05-27\n', 'install = [{ linker = "hoisted" }]\n'])(
  'refuses an [install] key that is not a table: %j',
  (source) => {
    expect(planBunWorkspaceLinker(source)).toMatchObject({
      kind: 'refused',
      message: expect.stringContaining('The [install] key is not a table.'),
    });
  },
);

it('reads quoted keys and a quoted header the way Bun does', () => {
  expect(planBunWorkspaceLinker('["install"]\n"linker" = "hoisted"\n')).toEqual({
    kind: 'unchanged',
  });
});

it('names the linker it found, whatever its TOML type', () => {
  expect(planBunWorkspaceLinker('[install]\nlinker = true\n')).toMatchObject({
    kind: 'refused',
    message: expect.stringContaining('Found linker = true.'),
  });
  expect(planBunWorkspaceLinker('[install]\nlinker = ["hoisted"]\n')).toMatchObject({
    kind: 'refused',
    message: expect.stringContaining('Found linker = ["hoisted"].'),
  });
  // Tables, inline or dotted, have no prototype once parsed: named, not thrown.
  expect(planBunWorkspaceLinker('[install]\nlinker = { kind = "hoisted" }\n')).toMatchObject({
    kind: 'refused',
    message: expect.stringContaining('Found linker = {"kind":"hoisted"}.'),
  });
  expect(planBunWorkspaceLinker('[install]\nlinker.mode = "isolated"\n')).toMatchObject({
    kind: 'refused',
    message: expect.stringContaining('Found linker = {"mode":"isolated"}.'),
  });
  expect(planBunWorkspaceLinker('[install]\nlinker = 1979-05-27\n')).toMatchObject({
    kind: 'refused',
    message: expect.stringContaining('Found linker = 1979-05-27.'),
  });
});

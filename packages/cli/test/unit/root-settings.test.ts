import { workspaceProfile } from '../../src/workspace/runtime-profile.ts';
import { describe, expect, it } from 'vitest';

import {
  MINIMUM_RELEASE_AGE_DAYS,
  renderReleaseAgeBunInstall,
  renderReleaseAgeNpmrc,
  rootManifestSettings,
} from '../../src/templates/root-settings.ts';
import { FRAMEWORK_PACKAGES } from '../../src/framework-packages.ts';
import { projectFiles, resolveHost } from '../../src/templates/project-files.ts';
import { workspaceRootFiles } from '../../src/workspace/root-files.ts';
import { brokerSpec } from '../../src/workspace/transport.ts';
import { getTemplate } from '../../src/templates/registry.ts';

/** Parses one emitted file's JSON, so an assertion reads keys rather than text. */
function manifestOf(files: readonly { path: string; contents: string }[], path: string) {
  const file = files.find((f) => f.path === path);
  if (!file) throw new Error(`no ${path} in the emitted set`);
  return JSON.parse(file.contents) as Record<string, unknown>;
}

describe('root manifest settings', () => {
  it('opts a generated project out of the dependency-age policy', () => {
    // `setu new` pins a project to the CLI's own version. Deno refuses a
    // dependency published in the last 24 hours, so without this a project
    // scaffolded on the day of a release cannot install the versions it was
    // just pinned to — the failure is total, not a warning.
    expect(rootManifestSettings()['minimumDependencyAge']).toEqual({
      age: 'P1D',
      exclude: ['npm:@setu-ts/*'],
    });
  });

  it('explains the opt-out beside it', () => {
    // A reader who deletes the line should be able to see what it was for.
    expect(String(rootManifestSettings()['//minimumDependencyAge'])).toContain('24 hours');
  });

  it('excludes every generated directory from fmt and lint (V9-11)', () => {
    // The build output AND a toolchain's typegen directory arrive as one list,
    // so a full-stack project does not let `deno fmt` rewrite `.react-router/`.
    const settings = rootManifestSettings(['build', '.react-router']);
    expect(settings['fmt']).toMatchObject({ exclude: ['build', '.react-router'] });
    expect(settings['lint']).toMatchObject({ exclude: ['build', '.react-router'] });
  });

  it('carries the formatting the CLI actually emits', () => {
    // The CLI writes single-quoted source; Deno's default is double. Without
    // this a fresh scaffold fails `deno fmt --check` on files the CLI itself
    // just wrote.
    expect(rootManifestSettings()['fmt']).toEqual({
      proseWrap: 'preserve',
      lineWidth: 100,
      indentWidth: 2,
      singleQuote: true,
      semiColons: true,
    });
  });
});

describe('the npm and Bun dependency-age cooldown files', () => {
  it('renders the .npmrc cooldown exactly', () => {
    // npm 11.17 or later applies both keys (npm 10 silently ignores them), and
    // the minimatch pattern exempts the framework a project is pinned to.
    expect(renderReleaseAgeNpmrc()).toBe(
      '# npm 11.17 or later only: install dependency versions published at least 1 day ago.\n' +
        '# @setu-ts/* is exempt so a project pinned to a framework release installs on release day.\n' +
        'min-release-age=1\n' +
        'min-release-age-exclude[]=@setu-ts/*\n',
    );
  });

  it('renders the bunfig [install] lines exactly, listing every framework package by exact name', () => {
    // Bun matches exclude names exactly — a `"@setu-ts/*"` glob exempts
    // nothing — so the list is asserted by COMPUTING it from
    // FRAMEWORK_PACKAGES, never by pasting one.
    const rendered = renderReleaseAgeBunInstall();
    const listAt = rendered.indexOf('minimumReleaseAgeExcludes = [');
    expect(rendered.slice(0, listAt)).toBe(
      '# Install only dependency versions published at least 1 day ago.\n' +
        '# Bun matches exact names only, so every @setu-ts package is listed: a project pinned\n' +
        '# to a framework release installs on release day.\n' +
        'minimumReleaseAge = 86400\n',
    );
    expect(rendered.slice(listAt)).toBe(
      `minimumReleaseAgeExcludes = [\n${[...FRAMEWORK_PACKAGES]
        .sort()
        .map((name) => `  "@setu-ts/${name}",`)
        .join('\n')}\n]\n`,
    );
  });

  it('renders one cooldown from one constant, so 1 day is P1D is 1 is 86400', () => {
    const days = MINIMUM_RELEASE_AGE_DAYS;
    expect(days).toBe(1);
    expect(`P${days}D`).toBe('P1D');
    expect(days * 86_400).toBe(86_400);
    const npmrc = renderReleaseAgeNpmrc();
    expect(npmrc).toContain(`min-release-age=${days}`);
    expect(npmrc).toContain(`published at least ${days} day ago`);
    const bunfig = renderReleaseAgeBunInstall();
    expect(bunfig).toContain(`minimumReleaseAge = ${days * 86_400}`);
    expect(bunfig).toContain(`published at least ${days} day ago`);
    expect(rootManifestSettings()['minimumDependencyAge']).toEqual({
      age: `P${days}D`,
      exclude: ['npm:@setu-ts/*'],
    });
  });

  it('renders a bunfig block whose shape is the TOML the array grammar parses', () => {
    // The unit suite runs under Node, where Bun.TOML.parse is unavailable, so
    // the emitted block is asserted structurally here; `bun -e
    // 'console.log(Bun.TOML.parse(...))'` is additionally run once by hand on a
    // scaffolded file and its output recorded in the hand-back report.
    const file = `[install]\n${renderReleaseAgeBunInstall()}`;
    const lines = file.split('\n');
    const open = lines.indexOf('minimumReleaseAgeExcludes = [');
    expect(open).toBeGreaterThan(0);
    const close = lines.indexOf(']');
    expect(close).toBe(lines.length - 2);
    expect(lines[lines.length - 1]).toBe('');
    const items = lines.slice(open + 1, close);
    expect(items).toHaveLength(FRAMEWORK_PACKAGES.size);
    for (const item of items) expect(item).toMatch(/^ {2}"@setu-ts\/[a-z-]+",$/);
  });
});

describe('generated imports match the formatter the project ships with', () => {
  /**
   * Renders one config and returns the `@setu-ts/common` import line.
   *
   * @returns The emitted statement, whitespace-collapsed
   */
  function commonImportOf(): string {
    // No shipped template merges extra symbols into this import since M130
    // dropped the full-stack logger/secrets bridge, so the sort is pinned on a
    // host that still names several.
    const host = resolveHost(
      {
        ...getTemplate('full-stack')!,
        packageImports: [
          { pkg: 'common', symbols: ['CAPABILITIES', 'type ILogger', 'type ISecretManager'] },
        ],
      },
      'deno',
    );
    const files = projectFiles('shop', 'deno', host);
    const config = files.find((f) => f.path === 'setu.config.ts')!;
    const match = config.contents.match(/import \{[^}]*\} from '@setu-ts\/common';/s);
    return (match?.[0] ?? '').replace(/\s+/g, ' ');
  }

  it('sorts named specifiers by the symbol, ignoring a leading type', () => {
    // `deno fmt` reorders the bindings inside the braces even on a line short
    // enough to leave alone, so emitting them unsorted makes the formatter
    // rewrite a file the CLI just wrote.
    expect(commonImportOf()).toContain(
      'CAPABILITIES, type ILogger, type IPlugin, type ISecretManager',
    );
  });

  it('orders punctuation by code point, the way dprint does', () => {
    // Measured against `deno fmt`: `$dollar, _under, alpha` — `$` (36) before
    // `_` (95) before the letters. `String.localeCompare` deprioritises
    // punctuation and answers `_under, $dollar, alpha`, which would emit a file
    // failing the project's own `deno fmt --check`.
    const host = {
      ...getTemplate('rest')!,
      localImports: [{ symbols: ['alpha', '_under', 'Zeta', '$dollar'], from: './x.ts' }],
    };
    const resolved = resolveHost(host, 'deno');
    const files = projectFiles('shop', 'deno', resolved);
    const config = files.find((f) => f.path === 'setu.config.ts')!;

    expect(config.contents).toContain(`import { $dollar, _under, alpha, Zeta } from './x.ts';`);
  });
});

describe('where the root settings are emitted', () => {
  it('puts them in a workspace root', () => {
    const manifest = manifestOf(
      workspaceRootFiles('shop', 3000, brokerSpec('memory'), workspaceProfile('deno')),
      'deno.json',
    );

    expect(manifest['minimumDependencyAge']).toEqual({ age: 'P1D', exclude: ['npm:@setu-ts/*'] });
    expect(manifest['fmt']).toBeDefined();
    // The keys the root already carried are untouched.
    expect(manifest['unstable']).toEqual(['no-legacy-abort']);
    // No import map at all (fix 6): the root's build and deploy tasks run the
    // CLI through the exact `npm:` specifier inline and never read one, and
    // framework pins belong to members.
    expect(manifest['imports']).toBeUndefined();
    expect(manifest['workspace']).toEqual(['./apps/*', './libs/*']);
  });

  it('puts them in a standalone project root', () => {
    const host = resolveHost(getTemplate('rest')!, 'deno');
    const manifest = manifestOf(projectFiles('shop', 'deno', host), 'deno.json');

    expect(manifest['minimumDependencyAge']).toEqual({ age: 'P1D', exclude: ['npm:@setu-ts/*'] });
    expect(manifest['fmt']).toBeDefined();
  });

  it('keeps them OUT of a workspace member', () => {
    // A member inherits both from its root, and Deno refuses some root-only
    // settings in a member outright — `nodeModulesDir` is the precedent. The
    // port argument is what marks a member.
    const host = resolveHost(getTemplate('rest')!, 'deno');
    const member = projectFiles('shop', 'deno', host, {
      symbol: 'SERVICE_PORT',
      from: './src/discovery/services.ts',
    });
    const manifest = manifestOf(member, 'deno.json');

    expect(manifest['minimumDependencyAge']).toBeUndefined();
    expect(manifest['fmt']).toBeUndefined();
    expect(manifest['unstable']).toBeUndefined();
  });
});

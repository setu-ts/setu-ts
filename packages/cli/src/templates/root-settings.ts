/**
 * The settings a generated ROOT manifest carries — a standalone project's
 * `deno.json`, or a workspace root's.
 *
 * Both emitters share the formatting, dependency policy, and Deno runtime settings.
 * A workspace member inherits the root settings, and Deno rejects some of these
 * keys in member manifests.
 *
 * @module
 */

import { FRAMEWORK_PACKAGES } from '../framework-packages.ts';
import { exactFrameworkSpecifier } from './framework-specifier.ts';

const CLI_SPECIFIER = exactFrameworkSpecifier('cli');

/** Pins both the package import and Deno's npm executable lookup to one release. */
export const DENO_CLI_IMPORTS: Readonly<Record<string, string>> = {
  '@setu-ts/cli': CLI_SPECIFIER,
  'npm:@setu-ts/cli': CLI_SPECIFIER,
};

/**
 * The formatting a generated project inherits.
 *
 * `GENERATED_LINE_WIDTH` is exported because it is not only a setting — it is the
 * budget every emitter must render within. Three modules had their own
 * `const LINE_WIDTH = 100` beside this one, which is the same value written four
 * times: change it here and a barrel renderer would keep wrapping at the old
 * width and the project would fail its own `deno fmt --check`.
 *
 * These are the framework repo's own `fmt` settings. Emitting them is not a
 * style preference — the CLI writes single-quoted TypeScript while Deno's
 * default is double, so a project scaffolded without this fails
 * `deno fmt --check` on the files the CLI itself just wrote.
 */
export const GENERATED_LINE_WIDTH = 100;

/** The `fmt` settings every generated root `deno.json` carries. */
export const FMT_SETTINGS: {
  readonly proseWrap: 'preserve';
  readonly lineWidth: number;
  readonly indentWidth: number;
  readonly singleQuote: boolean;
  readonly semiColons: boolean;
} = {
  proseWrap: 'preserve',
  lineWidth: GENERATED_LINE_WIDTH,
  indentWidth: 2,
  singleQuote: true,
  semiColons: true,
};

/**
 * The dependency-age cooldown every generated project carries, in DAYS: a
 * dependency version is only installed once it is at least this old, so a
 * publish from the last minutes cannot be resolved by a fresh install. One
 * definition, rendered three ways — Deno's ISO duration in
 * {@linkcode rootManifestSettings}, npm's `min-release-age=<days>` and Bun's
 * `minimumReleaseAge = <seconds>` in the two renderers below — because the
 * three toolchains must agree, and no generated file may state the number by
 * hand where a changed constant would leave it behind.
 */
export const MINIMUM_RELEASE_AGE_DAYS = 1;

/** The one-day cooldown rendered in seconds for Bun, whose key takes seconds. */
const SECONDS_PER_DAY = 86_400;

/**
 * Why the framework alone is excluded from the minimum-dependency-age policy.
 *
 * Emitted as a sibling comment key so the reason travels with the setting: a
 * reader who deletes the line should know what breaks.
 */
const MIN_DEP_AGE_NOTE =
  'setu pins this project to the CLI version that generated it. Deno refuses a ' +
  'dependency published in the last 24 hours. Excluding only @setu-ts/* permits ' +
  'release-day framework installs while third-party dependencies keep the one-day cooldown.';

/**
 * Builds the settings block a generated root manifest carries.
 *
 * @param generatedOutputDirs - A frontend toolchain's generated directories.
 * Excluded from `fmt` and `lint`: both walk the project tree, and a minified
 * bundle or typegen output is neither formattable nor lintable — `deno fmt`
 * reformatting one is what D2 reported.
 * @param options - `cliImports: false` drops the `@setu-ts/cli` import pins.
 * A workspace root's `build` and `deploy` tasks run a ranged `npm:` specifier
 * inline, which Deno's workspace resolution settles to the members' exact
 * pins — the root never resolves a bare specifier through the import map, so
 * the pins would be unused there; a standalone project's `check` task
 * resolves the bare specifier through them and keeps them.
 * @returns The keys to merge into the emitted `deno.json`, in a fixed order so
 * the generated file is byte-identical across runs
 */
export function rootManifestSettings(
  generatedOutputDirs: readonly string[] = [],
  options: { readonly cliImports?: boolean } = {},
): Readonly<Record<string, unknown>> {
  const exclude =
    generatedOutputDirs.length === 0
      ? {}
      : {
          fmt: { ...FMT_SETTINGS, exclude: [...generatedOutputDirs] },
          lint: { exclude: [...generatedOutputDirs] },
        };
  return {
    unstable: ['no-legacy-abort'],
    ...(options.cliImports === false ? {} : { imports: DENO_CLI_IMPORTS }),
    '//minimumDependencyAge': MIN_DEP_AGE_NOTE,
    minimumDependencyAge: {
      age: `P${MINIMUM_RELEASE_AGE_DAYS}D`,
      exclude: ['npm:@setu-ts/*'],
    },
    fmt: FMT_SETTINGS,
    ...exclude,
  };
}

/**
 * Renders the `.npmrc` a standalone Node or Workers project, or a Node
 * workspace root, carries.
 *
 * npm 11.10–11.16 applies `min-release-age` but not `min-release-age-exclude[]`
 * (it warns about the unknown key), so on those versions a framework release is
 * held back for a day; npm 11.17 or later applies both keys; npm 10 silently
 * ignores them. `npm ci` from an existing lockfile is not filtered. npm reads
 * this ROOT file when installing from a workspace member directory, so the file
 * is emitted at a project root or workspace root only, never in a member.
 *
 * @returns The file's contents, ending in a single newline
 */
export function renderReleaseAgeNpmrc(): string {
  return (
    `# npm 11.17 or later only: install dependency versions published at least ${MINIMUM_RELEASE_AGE_DAYS} day ago.\n` +
    '# @setu-ts/* is exempt so a project pinned to a framework release installs on release day.\n' +
    `min-release-age=${MINIMUM_RELEASE_AGE_DAYS}\n` +
    'min-release-age-exclude[]=@setu-ts/*\n'
  );
}

/**
 * Renders the `[install]` lines a standalone Bun project's `bunfig.toml`, or a
 * Bun workspace root's, carries — the lines that go INSIDE the table, with no
 * table header of their own.
 *
 * Bun matches exclude names exactly (no globs, `"@setu-ts/*"` exempts nothing),
 * so every framework package is listed by name; a framework package added
 * later must be added to the list. Bun reads this ROOT file when installing
 * from a workspace member directory.
 *
 * @returns The table's lines, ending in a single newline
 */
export function renderReleaseAgeBunInstall(): string {
  return (
    `# Install only dependency versions published at least ${MINIMUM_RELEASE_AGE_DAYS} day ago.\n` +
    '# Bun matches exact names only, so every @setu-ts package is listed: a project pinned\n' +
    '# to a framework release installs on release day.\n' +
    `minimumReleaseAge = ${MINIMUM_RELEASE_AGE_DAYS * SECONDS_PER_DAY}\n` +
    'minimumReleaseAgeExcludes = [\n' +
    [...FRAMEWORK_PACKAGES]
      .sort()
      .map((name) => `  "@setu-ts/${name}",`)
      .join('\n') +
    '\n]\n'
  );
}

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

const FMT_SETTINGS = {
  proseWrap: 'preserve',
  lineWidth: GENERATED_LINE_WIDTH,
  indentWidth: 2,
  singleQuote: true,
  semiColons: true,
} as const;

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
    minimumDependencyAge: { age: 'P1D', exclude: ['npm:@setu-ts/*'] },
    fmt: FMT_SETTINGS,
    ...exclude,
  };
}

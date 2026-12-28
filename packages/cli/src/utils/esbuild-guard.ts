/**
 * The two guards shared by the three esbuild calls that read project source for
 * `setu check`, `setu add`, module rewiring and workspace rewiring (`setu build`
 * is not guarded, by decision).
 *
 * esbuild copies the whole source line into each warning's text and again into
 * its note, so the memory a parse costs is messages × line length: one crafted
 * 16 KiB line with duplicate JSX attributes peaks at 1.9 GB, and `logLevel:
 * 'silent'` does not stop the `warnings` array being built. A caller here
 * silences every warning ID these calls can raise with `logOverride`, and
 * refuses a file Babel cannot parse before esbuild sees it.
 *
 * Babel's time limit applies before a source reaches esbuild. Esbuild errors
 * have no ID and cannot be silenced, and its output can still inflate, for
 * example when it folds constant enums.
 *
 * @module
 */

import {
  CONFIG_PARSER_OPTIONS,
  ConfigParseTimeoutError,
  type ConfigParseTimeoutReason,
  CONFIG_PARSER_PLUGINS,
  loadConfigParser,
} from '../diagnostics/config-ast.ts';
import type { ConfigParserLoader } from '../diagnostics/config-ast.ts';
import type { ParserOptions } from '@babel/parser';

/**
 * The 43 JavaScript, bundler and source-map warning IDs of esbuild's
 * `internal/logger/msg_ids.go`: 33 syntax warnings, 7 bundler warnings and 3
 * source-map warnings (the page scan asks for a source map, so esbuild reads a
 * page's `sourceMappingURL` comment). Its CSS IDs are left out, as these calls
 * load no CSS for esbuild to parse.
 *
 * Each is a `logOverride` key: silencing by ID stops the message, and the line
 * copy with it, before esbuild builds the `warnings` array.
 */
export const ESBUILD_MESSAGE_IDS: readonly string[] = [
  // JavaScript syntax warnings.
  'assert-to-with',
  'assert-type-json',
  'assign-to-constant',
  'assign-to-define',
  'assign-to-import',
  'bigint',
  'call-import-namespace',
  'class-name-will-throw',
  'commonjs-variable-in-esm',
  'confusing-typescript-cast',
  'delete-super-property',
  'direct-eval',
  'duplicate-case',
  'duplicate-class-member',
  'duplicate-object-key',
  'empty-import-meta',
  'equals-nan',
  'equals-negative-zero',
  'equals-new-object',
  'html-comment-in-js',
  'impossible-typeof',
  'indirect-require',
  'private-name-will-throw',
  'semicolon-after-return',
  'suspicious-boolean-not',
  'suspicious-define',
  'suspicious-logical-operator',
  'suspicious-nullish-coalescing',
  'this-is-undefined-in-esm',
  'unsupported-dynamic-import',
  'unsupported-jsx-comment',
  'unsupported-regexp',
  'unsupported-require-call',
  // Bundler warnings.
  'ambiguous-reexport',
  'different-path-case',
  'empty-glob',
  'ignored-bare-import',
  'ignored-dynamic-import',
  'import-is-undefined',
  'require-resolve-not-external',
  // Source-map warnings.
  'invalid-source-mappings',
  'missing-source-map',
  'unsupported-source-map-comment',
];

/**
 * The `logOverride` the three guarded esbuild calls pass.
 *
 * esbuild attaches the whole source line to every warning and its note, so a
 * crafted line with many warnings costs gigabytes before the call returns.
 * `logLevel: 'silent'` and `logLimit` do not stop the `warnings` array being
 * built; a per-message override does. No caller here reads esbuild warnings.
 */
export const SILENCED_WARNINGS: Readonly<Record<string, 'silent'>> = Object.freeze(
  Object.fromEntries(ESBUILD_MESSAGE_IDS.map((id) => [id, 'silent' as const])),
);

const JSX_PATH = /\.(?:tsx|jsx)$/;
const SCRIPT_PATH = /\.(?:js|cjs|jsx)$/;

/**
 * Whether Babel parses one source without an error.
 *
 * This is the guard the callers run before esbuild sees a file: it refuses a
 * file Babel cannot parse within the shared time limit. It does not bound
 * esbuild's own work: errors have no ID and cannot be silenced, and output can
 * inflate inside esbuild (constant-folded enums).
 *
 * It uses the parser options `setu check` already approved, plus `jsx` for a
 * `.tsx`/`.jsx` path only: a `.ts` file must not get `jsx`, or the type
 * parameter in `<T>(x: T) => x` would be read as an element. `.js`, `.cjs` and
 * `.jsx` parse as `unambiguous` (script when there is no import/export), so
 * sloppy-mode syntax esbuild accepts is not refused; `.mjs`, `.mts` and `.cts`
 * stay modules, with TypeScript and no `jsx` for `.mts`/`.cts`. A load failure
 * propagates exactly as it does for `setu check`; any throw from the parse
 * returns false.
 *
 * @param path - The source's path, which selects the `jsx` plugin and source type
 * @param source - The source text
 * @param loader - Internal test seam; the default loads `@babel/parser` from the CLI
 * @param onTimeout - Reports a timed-out file when the caller needs the reason
 * @returns True when the parse completes without throwing
 */
export async function parsesCleanly(
  path: string,
  source: string,
  loader?: ConfigParserLoader,
  onTimeout?: (path: string, reason: ConfigParseTimeoutReason) => void,
): Promise<boolean> {
  const parser = await loadConfigParser(loader);
  const plugins: NonNullable<ParserOptions['plugins']> = [
    ...CONFIG_PARSER_PLUGINS,
    'decoratorAutoAccessors',
    'deprecatedImportAssert',
  ];
  if (JSX_PATH.test(path)) plugins.push('jsx');
  const sourceType: NonNullable<ParserOptions['sourceType']> = SCRIPT_PATH.test(path)
    ? 'unambiguous'
    : 'module';
  try {
    parser.parse(source, { ...CONFIG_PARSER_OPTIONS, sourceType, plugins });
    return true;
  } catch (error) {
    if (error instanceof ConfigParseTimeoutError) onTimeout?.(path, error.reason);
    return false;
  }
}

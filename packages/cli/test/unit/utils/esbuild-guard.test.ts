/**
 * The shared esbuild guard: the warning-ID table, the `logOverride` it builds,
 * and the parse check that refuses a file Babel cannot read before esbuild sees
 * it.
 *
 * @module
 */
import { build, transform } from 'esbuild';
import type { BuildOptions, Plugin, TransformOptions } from 'esbuild';
import { describe, expect, it } from 'vitest';
import * as cliIndex from '../../../src/index.ts';
import {
  ESBUILD_MESSAGE_IDS,
  parsesCleanly,
  SILENCED_WARNINGS,
} from '../../../src/utils/esbuild-guard.ts';

// The options `lexPage` transforms a page with.
const LEX_OPTIONS = {
  format: 'esm',
  jsx: 'automatic',
  sourcemap: 'external',
  tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
} satisfies TransformOptions;

function lexOptions(loader: 'ts' | 'tsx'): TransformOptions {
  return { ...LEX_OPTIONS, loader };
}

/** A plugin that resolves one small specifier to an empty module. */
const EMPTY_MODULE: Plugin = {
  name: 'empty-module',
  setup(context) {
    context.onResolve({ filter: /^\.\/empty\.js$/ }, () => ({
      path: 'empty',
      namespace: 'empty',
    }));
    context.onLoad({ filter: /.*/, namespace: 'empty' }, () => ({ contents: '', loader: 'js' }));
  },
};

interface IWarningRow {
  readonly id: string;
  readonly source: string;
  readonly loader: 'ts' | 'tsx';
  /** Run through `build` rather than `transform` (a bundler-only warning). */
  readonly bundle?: boolean;
}

/**
 * Runs one warning row with or without the override.
 *
 * @param row - The warning to trigger
 * @param logOverride - The override to pass, if any
 * @returns The esbuild result, whose `warnings` the test reads
 */
function warningRun(row: IWarningRow, logOverride?: typeof SILENCED_WARNINGS) {
  if (row.bundle === true)
    return build({
      stdin: { contents: row.source, loader: row.loader, resolveDir: '/p' },
      bundle: true,
      write: false,
      logLevel: 'silent',
      ...(logOverride === undefined ? {} : { logOverride }),
      plugins: [EMPTY_MODULE],
    } satisfies BuildOptions);
  return transform(row.source, {
    ...lexOptions(row.loader),
    ...(logOverride === undefined ? {} : { logOverride }),
  });
}

/**
 * Calls the guard and holds it to the time bound.
 *
 * @param path - The source's path
 * @param source - The source text
 * @returns What the guard answered
 */
async function timed(path: string, source: string): Promise<boolean> {
  const started = performance.now();
  const result = await parsesCleanly(path, source);
  expect(performance.now() - started).toBeLessThan(1_000);
  return result;
}

describe('the esbuild message IDs', () => {
  it('lists 43 unique IDs and silences each one', () => {
    expect(ESBUILD_MESSAGE_IDS).toHaveLength(43);
    expect(new Set(ESBUILD_MESSAGE_IDS).size).toBe(43);
    for (const id of ESBUILD_MESSAGE_IDS) expect(SILENCED_WARNINGS[id]).toBe('silent');
  });

  // Each snippet is about 200 bytes and reports the row's real warning ID
  // without the override; with it, esbuild builds no warnings array at all.
  it.each<IWarningRow>([
    { id: 'duplicate-object-key', source: 'const f = (o) => o; f({b:1,b:1});', loader: 'ts' },
    { id: 'duplicate-case', source: 'switch(x){case 1:case 1:}', loader: 'ts' },
    { id: 'equals-nan', source: 'x===NaN', loader: 'ts' },
    { id: 'equals-negative-zero', source: 'x===-0', loader: 'ts' },
    { id: 'impossible-typeof', source: 'typeof x=="y"', loader: 'ts' },
    { id: 'assign-to-constant', source: 'const c=1;c=2;', loader: 'ts' },
    { id: 'duplicate-class-member', source: 'class A{a(){}a(){}}', loader: 'ts' },
    { id: 'duplicate-object-key', source: '<a b b/>', loader: 'tsx' },
    {
      id: 'unsupported-source-map-comment',
      source: 'export {};\n//# sourceMappingURL=data:application/json;base64,!!!\n',
      loader: 'ts',
    },
    {
      id: 'import-is-undefined',
      source: "import { missing } from './empty.js';\nconsole.log(missing);",
      loader: 'ts',
      bundle: true,
    },
  ])('silences $id for $source', async (row) => {
    const plain = await warningRun(row);
    expect(plain.warnings.map((warning) => warning.id)).toContain(row.id);
    const silenced = await warningRun(row, SILENCED_WARNINGS);
    expect(silenced.warnings).toHaveLength(0);
  });
});

describe('parsesCleanly', () => {
  it('is not exported from the package index', () => {
    expect(cliIndex).not.toHaveProperty('parsesCleanly');
  });

  it('accepts a valid .ts file, including a generic arrow', async () => {
    await expect(timed('/p/a.ts', 'export const id = <T>(x: T) => x;\n')).resolves.toBe(true);
  });

  it('accepts a valid .tsx file with JSX', async () => {
    await expect(timed('/p/a.tsx', 'export const view = <div>{value}</div>;\n')).resolves.toBe(
      true,
    );
  });

  // esbuild accepts each of these; the guard must not refuse them first.
  it.each([
    ['an accessor field', '/p/a.ts', 'class A { accessor x = 1 }\n', 'ts'],
    [
      'an assert import attribute',
      '/p/a.ts',
      "import j from './a.json' assert { type: 'json' };\n",
      'ts',
    ],
    ['legacy octal in .js', '/p/a.js', 'var n = 010;\n', 'js'],
    ['a generic arrow in .mts', '/p/a.mts', 'const id = <T>(x: T) => x;\n', 'ts'],
  ] as const)('accepts %s, and esbuild transforms it', async (_label, path, source, loader) => {
    await expect(timed(path, source)).resolves.toBe(true);
    await expect(
      transform(source, { loader, format: 'esm', logLevel: 'silent' }),
    ).resolves.toBeDefined();
  });

  // A script with no import or export parses as a script, as esbuild's own
  // parser does before it applies the callers' `format: 'esm'`.
  it('accepts a with statement in a .cjs script', async () => {
    await expect(timed('/p/a.cjs', 'with (o) { x }\n')).resolves.toBe(true);
  });

  it.each([
    ['a syntax error', '/p/a.ts', 'const = ;\n'],
    ['duplicate parameters under strict mode', '/p/a.ts', "function f(a,a){'use strict'}\n"],
    ['a duplicate declaration', '/p/a.ts', 'let a; let a;\n'],
    ['deep JSX nesting', '/p/a.tsx', `${'<a>'.repeat(10_000)}x${'</a>'.repeat(10_000)}`],
  ] as const)('rejects %s', async (_label, path, source) => {
    await expect(timed(path, source)).resolves.toBe(false);
  });
});

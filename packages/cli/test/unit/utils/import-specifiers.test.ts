import { build } from 'esbuild';
import { describe, expect, it, vi } from 'vitest';

import * as cliIndex from '../../../src/index.ts';
import {
  COMPILED_LEXER_MAX_BYTES,
  CONFIG_LEXER_MAX_BYTES,
  hasNonImportBinding,
  lexImportSpecifiers,
  readImportSpecifiers,
  readValueImports,
  SOURCE_LEXER_MAX_BYTES,
} from '../../../src/utils/import-specifiers.ts';
import { SILENCED_WARNINGS } from '../../../src/utils/esbuild-guard.ts';

// Keep the real build, but spy on it: a file the guard refuses must never reach it.
vi.mock('esbuild', async (importOriginal) => {
  const actual = await importOriginal<typeof import('esbuild')>();
  return { ...actual, build: vi.fn(actual.build) };
});

const SOURCE = [
  "import { b } from './b.ts';",
  'import type { T } from "../t.ts";',
  "import { type U, v } from './u.ts';",
  "export { c } from './c.ts';",
  "export * from './d.ts';",
  "export * as e from './e.ts';",
  "export type { F } from './f.ts';",
  "import './side.ts';",
  "import x from 'pkg';",
  "const s = `from './fake.ts' ${b} ${`nested ${v}`}`;",
  "const r = /from '.\\/re.ts'/g;",
  'const half = 1 / 2;',
  "// import { z } from './comment.ts';",
  "/* export * from './block.ts'; */",
  "const lazy = await import('./lazy.ts');",
  'const meta = import.meta.url;',
  'export { s, r, half, lazy, meta, x };',
  'export const y: T | U = {} as T;',
  '',
].join('\n');

/** A token as the reference walk reads it. */
interface IReferenceToken {
  readonly kind: 'word' | 'punct';
  readonly text: string;
}

/**
 * Tokenizes the restricted alphabet the equivalence test generates: words of
 * letters, `_` and `$`, one token per other non-space character. It matches the
 * module's lexer on that alphabet, which has no literals or comments.
 */
function referenceTokens(source: string): readonly IReferenceToken[] {
  const tokens: IReferenceToken[] = [];
  for (let at = 0; at < source.length;) {
    const c = source[at]!;
    if (/\s/.test(c)) {
      at++;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let end = at + 1;
      while (end < source.length && /[\w$]/.test(source[end]!)) end++;
      tokens.push({ kind: 'word', text: source.slice(at, end) });
      at = end;
    } else {
      tokens.push({ kind: 'punct', text: c });
      at++;
    }
  }
  return tokens;
}

describe('readValueImports', () => {
  it('is not exported from the package index', () => {
    expect(cliIndex).not.toHaveProperty('readValueImports');
  });

  it('returns every value pair and namespace for one specifier across all declarations', () => {
    const source = [
      "import Def, { ServiceDiscoveryPlugin as $Discovery, createDefaultDiscoveryHttp as http } from 'pkg';",
      "import { StaticProvider, DiscoveryUnavailableError, ServiceDiscoveryPlugin as Other } from 'pkg';",
      "import * as sd from 'pkg';",
      "import type { ServiceDiscoveryPlugin as TypeOnly } from 'pkg';",
      "import { type ServiceDiscoveryPlugin as InlineType } from 'pkg';",
      "import { ServiceDiscoveryPlugin as WrongPackage } from 'other';",
      "import 'pkg';",
    ].join('\n');
    expect(readValueImports(source, 'pkg')).toEqual({
      pairs: [
        ['default', 'Def'],
        ['ServiceDiscoveryPlugin', '$Discovery'],
        ['createDefaultDiscoveryHttp', 'http'],
        ['StaticProvider', 'StaticProvider'],
        ['DiscoveryUnavailableError', 'DiscoveryUnavailableError'],
        ['ServiceDiscoveryPlugin', 'Other'],
      ],
      namespaces: ['sd'],
    });
  });

  it('returns no values for a type-only or side-effect-only specifier', () => {
    expect(readValueImports("import type { T } from 'pkg';", 'pkg')).toEqual({
      pairs: [],
      namespaces: [],
    });
    expect(readValueImports("import 'pkg';", 'pkg')).toEqual({ pairs: [], namespaces: [] });
    expect(readValueImports("import { T } from 'other';", 'pkg')).toEqual({
      pairs: [],
      namespaces: [],
    });
  });

  it('returns undefined when the file or a matching import clause cannot be classified', () => {
    expect(readValueImports("import { T } from 'pkg';", 'pkg')).toBeDefined();
    expect(readValueImports("import { T } from 'pkg'; /* never closed", 'pkg')).toBeUndefined();
    expect(readValueImports("import { T T } from 'pkg';", 'pkg')).toBeUndefined();
  });
});

describe('lexImportSpecifiers', () => {
  it.each([
    ["import Default from './x.ts'", ['Default'], [], [], [['default', 'Default']]],
    ["import type Default from './x.ts'", ['Default'], [], [], []],
    ["import {} from './x.ts'", [], [], [], []],
    ["import { same as same } from './x.ts'", ['same'], ['same'], [], [['same', 'same']]],
    ["import { type as local } from './x.ts'", ['local'], [], [], [['type', 'local']]],
    ["import { type T } from './x.ts'", ['T'], [], [], []],
    ["import { type T as Alias, A } from './x.ts'", ['Alias', 'A'], ['A'], [], [['A', 'A']]],
    [
      "import Default, * as namespace from './x.ts'",
      ['Default', 'namespace'],
      [],
      ['namespace'],
      [['default', 'Default']],
    ],
    ["import './x.ts'", [], [], [], []],
    ["import { A } from './x.ts' assert { type: 'json' }", ['A'], ['A'], [], [['A', 'A']]],
  ] as const)(
    'reads bindings and value names in %s',
    (source, bindings, named, namespaces, valuePairs) => {
      const lexed = lexImportSpecifiers(source);
      if (lexed.kind !== 'ok') throw new Error(lexed.reason);
      expect(lexed.spans[0]?.declaration).toEqual({
        start: 0,
        end: source.length,
        bindings,
        named,
        namespaces,
        valuePairs,
      });
    },
  );
  it.each([
    "import { a b } from './x.ts'",
    "import { a as } from './x.ts'",
    "import * as namespace, { a } from './x.ts'",
    "import * other from './x.ts'",
    "import Default, other from './x.ts'",
    "import Default { a } from './x.ts'",
    "import { , } from './x.ts'",
    "import { a, from './x.ts'",
    "import { a } extra from './x.ts'",
  ])('withholds declaration metadata for an unreadable clause: %s', (source) => {
    const lexed = lexImportSpecifiers(source);
    expect(lexed.kind === 'ok' && lexed.spans[0]?.declaration).toBeUndefined();
  });
  it.each([
    "import './x.ts' with options",
    "import { a } from './x.ts' with options",
    "import './x.ts' with { type: 'json'",
    "import { a } from './x.ts' assert { type: 'json'",
  ])('refuses incomplete import attributes: %s', (source) => {
    expect(lexImportSpecifiers(source).kind).toBe('unclassifiable');
  });
  it('reports only real import clauses, their local bindings, and complete statement spans', () => {
    const lines = [
      "import Default, { same, other as alias, type T } from './real.ts'",
      "import type { OnlyType } from './types.ts';",
      "import * as namespace from './namespace.ts'",
      "import './side.ts' with { type: 'json' };",
      "import { value } from './data.json' with {\n type: 'json'\n};",
      'const note = "import { fake } from \'./fake.ts\'";',
      'const template = `import { fake } from "./fake.ts" ${import("./lazy.ts")}`;',
      'const regex = /import.*from/;',
      "export { same } from './export.ts';",
    ];
    const source = lines.join('\n');
    const lexed = lexImportSpecifiers(source);
    if (lexed.kind !== 'ok') throw new Error(lexed.reason);
    const declarations = lexed.spans.filter((span) => span.declaration !== undefined);
    expect(
      declarations.map((span) => [span.value, span.declaration!.bindings, span.declaration!.named]),
    ).toEqual([
      ['./real.ts', ['Default', 'same', 'alias', 'T'], ['same']],
      ['./types.ts', ['OnlyType'], []],
      ['./namespace.ts', ['namespace'], []],
      ['./side.ts', [], []],
      ['./data.json', ['value'], ['value']],
    ]);
    expect(
      declarations.map((span) => source.slice(span.declaration!.start, span.declaration!.end)),
    ).toEqual(lines.slice(0, 5));
    expect(lexed.spans.filter((span) => span.kind === 'dynamic').map((span) => span.value)).toEqual(
      ['./lazy.ts'],
    );
  });
  it('finds every specifier with its span, and nothing inside strings, regexes or comments', () => {
    const lexed = lexImportSpecifiers(SOURCE);
    if (lexed.kind !== 'ok') throw new Error(lexed.reason);
    expect(lexed.spans.map(({ value, typeOnly, kind }) => [value, typeOnly, kind])).toEqual([
      ['./b.ts', false, 'static'],
      ['../t.ts', true, 'static'],
      ['./u.ts', false, 'static'],
      ['./c.ts', false, 'static'],
      ['./d.ts', false, 'static'],
      ['./e.ts', false, 'static'],
      ['./f.ts', true, 'static'],
      ['./side.ts', false, 'static'],
      ['pkg', false, 'static'],
      ['./lazy.ts', false, 'dynamic'],
    ]);
    for (const span of lexed.spans)
      expect(SOURCE.slice(span.start + 1, span.end - 1)).toBe(span.value);
  });

  it('reads a regex after a keyword and a division after a value', () => {
    const lexed = lexImportSpecifiers(
      "function f(a: number) { return /x'/.test('y') ? a / 2 : a; }\nimport { g } from './g.ts';\n",
    );
    expect(lexed.kind === 'ok' && lexed.spans.map((span) => span.value)).toEqual(['./g.ts']);
  });

  it('refuses what it cannot read exactly', () => {
    const refused: readonly (readonly [string, string])[] = [
      ['an unterminated string', "import { a } from './a.ts;\n"],
      ['an unterminated comment', '/* never closed\n'],
      ['an unterminated template', 'const t = `x ${y'],
      ['an unterminated regex', 'const r = /abc\n'],
      ['a Unicode escape', 'const \\u0061 = 1;\n'],
      ['a relative require', "const a = require('./a.ts');\n"],
      ['a computed require', 'const a = require(name);\n'],
      ['a computed dynamic import', 'const a = await import(name);\n'],
      ['a template dynamic import', 'const a = await import(`./${name}.ts`);\n'],
      ['an import-equals', "import a = require('./a.ts');\n"],
      ['an import with no from', 'import { a };\n'],
    ];
    for (const [label, source] of refused)
      expect(lexImportSpecifiers(source).kind, label).toBe('unclassifiable');
  });

  it('allows a package require and ignores member access named import', () => {
    const lexed = lexImportSpecifiers(
      "const a = require('pkg');\nconst b = loader.import('./x.ts');\nexport { a, b };\n",
    );
    expect(lexed).toEqual({ kind: 'ok', spans: [], globs: [] });
  });

  it('reads import.meta.glob calls from tokens (M130)', () => {
    const lexed = lexImportSpecifiers(
      [
        "const a = import.meta.glob('./*.tsx');",
        "const b = import.meta.glob(['./a/*.ts', `!./a/x.ts`,], { eager: true, query: { raw: [1, (2)] }, 'base': '/src', });",
        'const c = import.meta.glob(`./c/*.ts`, {});',
      ].join('\n'),
    );
    expect(lexed.kind === 'ok' && lexed.globs).toEqual([
      { start: 10, patterns: ['./*.tsx'] },
      { start: 49, patterns: ['./a/*.ts', '!./a/x.ts'], base: '/src' },
      { start: 165, patterns: ['./c/*.ts'] },
    ]);
  });

  it('reads structure from punctuation only (re-audit P-1)', () => {
    const lexed = lexImportSpecifiers(
      `import.meta.glob('./*/*.service.ts', { eager: true, query: { "}": "}", ")": "}" }, base: "/src/modules" });\n` +
        `import.meta.glob('./*.ts', { query: { a: "}", b: ")" } });`,
    );
    expect(lexed.kind === 'ok' && lexed.globs).toEqual([
      { start: 0, patterns: ['./*/*.service.ts'], base: '/src/modules' },
      expect.objectContaining({ patterns: ['./*.ts'] }),
    ]);
  });

  it('treats import and export object keys as keys (re-audit P-2)', () => {
    const lexed = lexImportSpecifiers(
      "const m = import.meta.glob('./*.tsx', { eager: true, import: 'default' });\nconst o = { export: 1 };",
    );
    expect(lexed).toEqual({
      kind: 'ok',
      spans: [],
      globs: [{ start: 10, patterns: ['./*.tsx'] }],
    });
  });

  it.each([
    ['a non-literal pattern', 'import.meta.glob(p);'],
    ['a template pattern with a substitution', 'import.meta.glob(`./${d}/*.ts`);'],
    ['a non-literal array element', "import.meta.glob(['./a.ts', p]);"],
    ['a missing separator in the array', "import.meta.glob(['./a.ts' './b.ts']);"],
    ['a non-literal base', "import.meta.glob('./*.ts', { base: d });"],
    ['a computed key', "import.meta.glob('./*.ts', { ['base']: '/src' });"],
    ['a shorthand key', "import.meta.glob('./*.ts', { base });"],
    ['an options identifier', "import.meta.glob('./*.ts', o);"],
    ['the function used as a value', 'const g = import.meta.glob;'],
  ])('marks globs unreadable for %s without changing the imports', (_label, source) => {
    expect(lexImportSpecifiers(`import { x } from 'pkg';\n${source}`)).toEqual({
      kind: 'ok',
      spans: [expect.objectContaining({ value: 'pkg' })],
      globs: 'unreadable',
    });
  });

  // The lexer's two inner scans — the `export {` search for a closing brace and
  // the static-import search for a specifier — each restarted from every keyword
  // it met, so N unclosed keywords rescanned the rest of the file N times. The
  // precomputed next-`}` and next-stop tables make both reads linear within the
  // 64 KiB cap, and the spans they produce are byte-identical to the loops they
  // replace; an input over the cap is refused before tokenize.
  it('reads many unclosed bare imports within the 64 KiB cap', () => {
    const source = `${'import '.repeat(9_000)}from 'x';`;
    const started = performance.now();
    const lexed = lexImportSpecifiers(source);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(3_000);
    expect(lexed.kind).toBe('ok');
  });

  it('reads many unclosed export clauses within the 64 KiB cap', () => {
    const source = 'export { '.repeat(7_000);
    const started = performance.now();
    const lexed = lexImportSpecifiers(source);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(3_000);
    expect(lexed.kind).toBe('ok');
  });

  it('reads many unclosed braced imports within the 64 KiB cap', () => {
    const source = `${'import { '.repeat(7_000)}from 'x';`;
    const started = performance.now();
    const lexed = lexImportSpecifiers(source);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(3_000);
    expect(lexed.kind).toBe('ok');
  });

  // An unbalanced option value reads to the end of the file; after the first
  // such call the globs are already unreadable, so later calls are not read.
  it('reads many unbalanced glob calls within the 64 KiB cap', () => {
    const source = "import.meta.glob('a', { b: ( ".repeat(2_000);
    const started = performance.now();
    const lexed = lexImportSpecifiers(source);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(3_000);
    expect(lexed.kind === 'ok' && lexed.globs).toBe('unreadable');
  });
});

describe('the import lexer byte cap', () => {
  // Trailing whitespace is skipped, so padding a readable import to a byte count
  // keeps it classifiable while exercising the byte measurement.
  const paddedTo = (bytes: number, core: string): string => {
    expect(core.length).toBeLessThanOrEqual(bytes);
    return core + ' '.repeat(bytes - core.length);
  };

  it('lexes a source of exactly the 64 KiB config cap', () => {
    const source = paddedTo(CONFIG_LEXER_MAX_BYTES, "import { a } from 'x';\n");
    expect(new TextEncoder().encode(source).length).toBe(CONFIG_LEXER_MAX_BYTES);
    expect(lexImportSpecifiers(source).kind).toBe('ok');
  });

  it('refuses a source one byte over the config cap, naming the byte limit', () => {
    const source = paddedTo(CONFIG_LEXER_MAX_BYTES + 1, "import { a } from 'x';\n");
    const lexed = lexImportSpecifiers(source);
    expect(lexed.kind).toBe('unclassifiable');
    expect(lexed.kind === 'unclassifiable' && lexed.reason).toContain('65536');
  });

  it('measures UTF-8 bytes, not code units', () => {
    // '€' is three UTF-8 bytes but one code unit: the string stays under the cap
    // in length while its byte length is over it, so the refusal is on bytes.
    const source = `import { a } from 'x';\n${'€'.repeat(25_000)}`;
    expect(source.length).toBeLessThan(CONFIG_LEXER_MAX_BYTES);
    expect(new TextEncoder().encode(source).length).toBeGreaterThan(CONFIG_LEXER_MAX_BYTES);
    expect(lexImportSpecifiers(source).kind).toBe('unclassifiable');
  });

  it('reads a 100 KiB source at the 1 MiB source cap', () => {
    const source = paddedTo(100 * 1024, "import { a } from 'x';\n");
    expect(lexImportSpecifiers(source, SOURCE_LEXER_MAX_BYTES).kind).toBe('ok');
  });

  // The item-3 callers (module-switch, module-declaration, barrel-imports,
  // page-imports, diagnose) read project files at this cap; this is the refusal
  // they surface when a file is over it.
  it('refuses a source one byte over the 1 MiB source cap, naming the byte limit', () => {
    const source = paddedTo(SOURCE_LEXER_MAX_BYTES + 1, "import { a } from 'x';\n");
    const lexed = lexImportSpecifiers(source, SOURCE_LEXER_MAX_BYTES);
    expect(lexed.kind).toBe('unclassifiable');
    expect(lexed.kind === 'unclassifiable' && lexed.reason).toContain('1048576');
  });
});

describe('the import lexer at the 64 KiB cap', () => {
  // Each crafted shape is built to the cap; the cap — not the shape — bounds the
  // work, so every one is read within the cap (the bound allows for coverage
  // instrumentation and parallel shards).
  const atCap = (core: string): string => {
    expect(core.length).toBeLessThanOrEqual(CONFIG_LEXER_MAX_BYTES);
    return core + ' '.repeat(CONFIG_LEXER_MAX_BYTES - core.length);
  };
  const timeLex = (source: string): number => {
    const started = performance.now();
    lexImportSpecifiers(source);
    return performance.now() - started;
  };
  const timeBinding = (source: string): number => {
    const started = performance.now();
    hasNonImportBinding(source, ['CUSTOM_METRICS']);
    return performance.now() - started;
  };

  it('reads the crafted lexer worst cases at the cap within the cap', () => {
    const shapes: readonly (readonly [string, string])[] = [
      ['bare imports', 'import '.repeat(9_000)],
      ['export clauses', 'export { '.repeat(7_000)],
      ['braced imports', `${'import { '.repeat(7_000)}from 'x';`],
      ['unbalanced globs', "import.meta.glob('a', { b: ( ".repeat(2_000)],
      [
        'big clause and attributes',
        `import { a, ${'import, '.repeat(7_000)} b } from 'x' with { k0: 'v' }`,
      ],
    ];
    for (const [name, core] of shapes) expect(timeLex(atCap(core)), name).toBeLessThan(3_000);
  });

  it('reads nested globs and import attributes at the cap within the cap', () => {
    const glob = "import.meta.glob('a', { x: ".repeat(2_100) + ' }) '.repeat(2_100);
    const attributes = "import 'x' with { a: ".repeat(2_700) + ' } '.repeat(2_700);
    expect(timeLex(atCap(glob)), 'nested globs').toBeLessThan(3_000);
    expect(timeLex(atCap(attributes)), 'nested attributes').toBeLessThan(3_000);
  });

  it('reads the binding-scan worst cases at the cap within the cap', () => {
    const parens = 32_000;
    const shapes: readonly (readonly [string, string])[] = [
      ['nested parentheses', `${'('.repeat(parens)}${')'.repeat(parens)}`],
      ['nested destructuring', `const { a = ${'('.repeat(parens)}${')'.repeat(parens)} }`],
      ['repeated const', `${'const '.repeat(10_900)};`],
      ['repeated let', `${'let '.repeat(16_000)}a;`],
      // Each `(` group is followed by `:`, so the walk asks every one whether it
      // mentions the name; slicing the tokens per group made this quadratic.
      ['mentions in nested groups', `const z = ${'('.repeat(16_000)}x${'):1'.repeat(16_000)}`],
    ];
    for (const [name, core] of shapes) expect(timeBinding(atCap(core)), name).toBeLessThan(3_000);
  });
});

describe('a module load inside a glob option', () => {
  // The lexer resumes after a readable glob call, so a call whose options load
  // a module must be unreadable: otherwise that load would never be seen.
  it('does not hide an import() in an option', () => {
    const lexed = lexImportSpecifiers(
      "const m = import.meta.glob('./a/*.ts', { query: import('../server/db.ts') });\n",
    );
    expect(lexed.kind).toBe('ok');
    if (lexed.kind !== 'ok') return;
    expect(lexed.globs).toBe('unreadable');
    expect(lexed.spans.map((span) => [span.kind, span.value])).toEqual([
      ['dynamic', '../server/db.ts'],
    ]);
  });

  it('refuses a require() in an option', () => {
    expect(
      lexImportSpecifiers(
        "const m = import.meta.glob('./a/*.ts', { query: require('../server/db.ts') });\n",
      ),
    ).toEqual({ kind: 'unclassifiable', reason: 'a require() call' });
  });

  it('refuses an import() with a non-string argument in an option', () => {
    expect(
      lexImportSpecifiers("const m = import.meta.glob('./a/*.ts', { query: import(name) });\n"),
    ).toEqual({
      kind: 'unclassifiable',
      reason: 'an import() whose argument is not a string',
    });
  });

  it('does not hide a nested import.meta.glob', () => {
    const lexed = lexImportSpecifiers(
      "const m = import.meta.glob('./a/*.ts', { query: import.meta.glob('./b/*.ts') });\n",
    );
    expect(lexed.kind).toBe('ok');
    if (lexed.kind !== 'ok') return;
    expect(lexed.globs).toBe('unreadable');
  });
});

describe('a glob option that names a module without loading it', () => {
  // `query: { import: '' }` and `query: { require: true }` are Vite options:
  // `import`/`require` are property keys here, not module loads. A property
  // call and `import.meta.url` are not loads either.
  it.each([
    "{ query: { import: '' } }",
    '{ query: { require: true } }',
    "{ query: x.import('./a.ts') }",
    '{ query: import.meta.url }',
  ])('reads %s as a glob', (options) => {
    const lexed = lexImportSpecifiers(`const m = import.meta.glob('./a/*.ts', ${options});\n`);
    expect(lexed.kind).toBe('ok');
    if (lexed.kind !== 'ok') return;
    expect(lexed.globs).not.toBe('unreadable');
    if (lexed.globs === 'unreadable') return;
    expect(lexed.globs).toHaveLength(1);
    expect(lexed.globs[0]?.patterns).toEqual(['./a/*.ts']);
  });
});

describe('the import lexer at the 1 MiB source cap', () => {
  // The cap, not the shape, bounds the work: each is built to the cap and must
  // be read within it even with coverage instrumentation and parallel shards.
  const atSourceCap = (core: string): string => {
    expect(core.length).toBeLessThanOrEqual(SOURCE_LEXER_MAX_BYTES);
    return core + ' '.repeat(SOURCE_LEXER_MAX_BYTES - core.length);
  };

  // Nested glob calls make the outer call unreadable (its options hold `import`),
  // after which no later glob call is read; nested attributes are read once,
  // because the lexer resumes after the declaration it read.
  it('reads nested glob calls at the source cap within the cap', () => {
    const core = atSourceCap("import.meta.glob('a', { x: ".repeat(33_825) + ' }) '.repeat(33_825));
    const started = performance.now();
    const lexed = lexImportSpecifiers(core, SOURCE_LEXER_MAX_BYTES);
    const elapsed = performance.now() - started;
    expect(lexed.kind).toBe('ok');
    expect(elapsed).toBeLessThan(3_000);
  });

  it('reads nested import attributes at the source cap within the cap', () => {
    const core = atSourceCap("import 'x' with { a: ".repeat(43_690) + ' } '.repeat(43_690));
    const started = performance.now();
    const lexed = lexImportSpecifiers(core, SOURCE_LEXER_MAX_BYTES);
    const elapsed = performance.now() - started;
    expect(lexed.kind).toBe('ok');
    expect(elapsed).toBeLessThan(3_000);
  });

  // The same shape at the larger cap: one measurement per binding shape. The
  // mention shape follows `const z = ` with nested `(…):1` groups so the walk
  // asks each group whether it mentions the name.
  it('answers every binding shape at the source cap within the cap', () => {
    const shapes: readonly (readonly [string, string])[] = [
      ['nested parentheses', `${'('.repeat(524_280)}${')'.repeat(524_280)}`],
      ['nested destructuring', `const { a = ${'('.repeat(524_280)}${')'.repeat(524_280)} }`],
      ['repeated const', `${'const '.repeat(174_762)};`],
      ['repeated let', `${'let '.repeat(262_143)}a;`],
      [
        'declaration keywords then declarators',
        `let a = ${'b '.repeat(100_000)}; ${'let '.repeat(200_000)}`,
      ],
      ['mentions in nested groups', `const z = ${'('.repeat(262_141)}x${'):1'.repeat(262_141)}`],
    ];
    for (const [name, core] of shapes) {
      const source = atSourceCap(core);
      const started = performance.now();
      expect(hasNonImportBinding(source, ['CUSTOM_METRICS'], SOURCE_LEXER_MAX_BYTES)).toBeDefined();
      expect(performance.now() - started, name).toBeLessThan(3_000);
    }
  });
});

describe('the import lexer at the compiled output cap', () => {
  // A page can compile past the source cap, so the compiled cap sits above the
  // about-9-times JSX figure. A valid module of that size must still be read.
  it('reads a valid module of about 9 MiB at the compiled cap', () => {
    const prefix = "import x from 'y';\n";
    const source = prefix + ' '.repeat(9 * 1024 * 1024 - prefix.length);
    const lexed = lexImportSpecifiers(source, COMPILED_LEXER_MAX_BYTES);
    expect(lexed.kind).toBe('ok');
    if (lexed.kind !== 'ok') return;
    expect(lexed.spans.map((span) => span.value)).toEqual(['y']);
  });

  it('refuses a source one byte over the compiled cap', () => {
    const source = ' '.repeat(COMPILED_LEXER_MAX_BYTES + 1);
    expect(lexImportSpecifiers(source, COMPILED_LEXER_MAX_BYTES)).toEqual({
      kind: 'unclassifiable',
      reason: `larger than the ${COMPILED_LEXER_MAX_BYTES} bytes the import lexer reads`,
    });
  });
});

describe('hasNonImportBinding', () => {
  it.each([
    'function* CUSTOM_METRICS() {}',
    'enum CUSTOM_METRICS { A }',
    'namespace CUSTOM_METRICS {}',
    'const f = CUSTOM_METRICS => CUSTOM_METRICS;',
    'function f(CUSTOM_METRICS: unknown): void {}',
    'const f = (CUSTOM_METRICS) => CUSTOM_METRICS;',
    'try {} catch (CUSTOM_METRICS) {}',
    'const { x: { CUSTOM_METRICS } } = source;',
    'const first = "in", CUSTOM_METRICS = [];',
    'const first = "of", CUSTOM_METRICS = [];',
    'const [other, CUSTOM_METRICS] = source;',
    'using CUSTOM_METRICS = resource;',
    'const value = `${(() => { const CUSTOM_METRICS = []; })()}`;',
  ])('refuses a possible shadowing binding in %s', (source) => {
    expect(hasNonImportBinding(source, ['CUSTOM_METRICS'])).toBe(true);
  });
  it.each([
    "import { CUSTOM_METRICS } from './metrics.ts';",
    'const copy = CUSTOM_METRICS;',
    'let copy: unknown[] = [...CUSTOM_METRICS];',
    'const first = f({ value: CUSTOM_METRICS }), second = [...CUSTOM_METRICS];',
    'const opts = { CUSTOM_METRICS: [] };',
    'const note = "const CUSTOM_METRICS = []"; /* let CUSTOM_METRICS; */',
    'const f = () => CUSTOM_METRICS;',
    '(CUSTOM_METRICS)\n"{";',
  ])('allows an unshadowed reference in %s', (source) => {
    expect(hasNonImportBinding(source, ['CUSTOM_METRICS'])).toBe(false);
  });
  it.each(['const [x = [];', 'const value = {;', 'function f(', 'const s = "unterminated'])(
    'refuses unreadable groups in %s',
    (source) => {
      expect(hasNonImportBinding(source, ['CUSTOM_METRICS'])).toBeUndefined();
    },
  );

  // The rewritten walk reads precomputed tables instead of rescanning. This is
  // the pre-change implementation, copied verbatim apart from its tokenizer
  // (the generated alphabet has no literals or comments), so the randomized
  // test below can prove the two answer alike on arbitrary token strings.
  const referenceHasNonImportBinding = (
    source: string,
    names: readonly string[],
  ): boolean | undefined => {
    const tokens = referenceTokens(source);
    const groupClose: (number | undefined)[] = new Array(tokens.length).fill(undefined);
    {
      const opens: number[] = [];
      const kinds: string[] = [];
      const clean: boolean[] = [];
      for (let q = 0; q < tokens.length; q++) {
        const token = tokens[q]!;
        if (token.kind !== 'punct') continue;
        const close =
          token.text === '('
            ? ')'
            : token.text === '['
              ? ']'
              : token.text === '{'
                ? '}'
                : undefined;
        if (close !== undefined) {
          opens.push(q);
          kinds.push(close);
          clean.push(true);
        } else if (token.text === ')' || token.text === ']' || token.text === '}') {
          if (opens.length === 0) continue;
          const last = opens.length - 1;
          if (kinds[last] !== token.text || !clean[last]) {
            for (let s = 0; s <= last; s++) clean[s] = false;
            opens.pop();
            kinds.pop();
            clean.pop();
          } else {
            groupClose[opens[last]!] = q + 1;
            opens.pop();
            kinds.pop();
            clean.pop();
          }
        }
      }
    }
    const mentions = (start: number, end: number): boolean =>
      tokens.slice(start, end).some((token) => token.kind === 'word' && names.includes(token.text));
    for (let at = 0; at < tokens.length; at++) {
      const token = tokens[at]!;
      if (token.kind === 'word') {
        if (['function', 'class', 'enum', 'namespace'].includes(token.text)) {
          const name = tokens[at + (tokens[at + 1]?.text === '*' ? 2 : 1)];
          if (name?.kind === 'word' && names.includes(name.text)) return true;
        }
        if (
          names.includes(token.text) &&
          tokens[at + 1]?.text === '=' &&
          tokens[at + 2]?.text === '>'
        )
          return true;
        if (!['const', 'let', 'var', 'using'].includes(token.text)) continue;
        let binding = at + 1;
        while (binding < tokens.length) {
          const head = tokens[binding]!;
          if (head.kind === 'word') {
            if (names.includes(head.text)) return true;
            binding++;
          } else if (head.kind === 'punct' && (head.text === '{' || head.text === '[')) {
            const end = groupClose[binding];
            if (end === undefined) return undefined;
            if (mentions(binding, end)) return true;
            binding = end;
          } else break;
          while (binding < tokens.length) {
            const next = tokens[binding]!;
            if (next.kind === 'punct' && ['(', '[', '{'].includes(next.text)) {
              const end = groupClose[binding];
              if (end === undefined) return undefined;
              binding = end;
            } else if (
              (next.kind === 'punct' && [',', ';', ')', '}'].includes(next.text)) ||
              (next.kind === 'word' && ['in', 'of'].includes(next.text))
            )
              break;
            else binding++;
          }
          if (tokens[binding]?.text !== ',') break;
          binding++;
        }
      } else if (token.kind === 'punct' && token.text === '(') {
        const end = groupClose[at];
        if (end === undefined) return undefined;
        const after = tokens[end];
        if (
          after?.kind === 'punct' &&
          (after.text === '{' ||
            after.text === ':' ||
            (after.text === '=' && tokens[end + 1]?.text === '>')) &&
          mentions(at, end)
        )
          return true;
      }
    }
    return false;
  };

  it('answers generated token strings exactly as the pre-change walk did', () => {
    const alphabet = [
      'const',
      'let',
      'var',
      'using',
      'function',
      'in',
      'of',
      'CUSTOM_METRICS',
      'OTHER',
      '(',
      ')',
      '{',
      '}',
      '[',
      ']',
      '=',
      ',',
      ';',
    ];
    let state = 0x9e3779b9;
    const next = (): number => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return state >>> 0;
    };
    for (let run = 0; run < 4_000; run++) {
      const parts: string[] = [];
      const length = next() % 32;
      for (let k = 0; k < length; k++) parts.push(alphabet[next() % alphabet.length]!);
      const source = parts.join(' ');
      const names = run % 5 === 0 ? [] : run % 3 === 0 ? ['OTHER'] : ['CUSTOM_METRICS'];
      expect(referenceHasNonImportBinding(source, names), source).toBe(
        hasNonImportBinding(source, names),
      );
    }
  });
});

describe('readImportSpecifiers', () => {
  it('accepts files on which the lexer and esbuild agree', async () => {
    const result = await readImportSpecifiers(
      new Map([
        ['/p/a.ts', SOURCE],
        ['/p/b.tsx', "import { h } from './h.ts';\nexport const v = <div>{h}</div>;\n"],
      ]),
    );
    if (result.kind !== 'ok') throw new Error(result.reason);
    expect(result.spans.get('/p/a.ts')).toHaveLength(10);
    expect(result.spans.get('/p/b.tsx')?.map((span) => span.value)).toEqual(['./h.ts']);
  });

  it('refuses a file the two readers read differently', async () => {
    // `import type from` is a default import named `type`: the lexer reads it as
    // type-only and esbuild keeps it, so the two disagree and the file is refused.
    const result = await readImportSpecifiers(
      new Map([['/p/a.ts', "import type from './x.ts';\nexport { type };\n"]]),
    );
    expect(result).toEqual({
      kind: 'unclassifiable',
      path: '/p/a.ts',
      reason: 'its imports read differently to the TypeScript parser',
    });
  });

  it('refuses a file that does not parse, and one the lexer refuses', async () => {
    expect(
      await readImportSpecifiers(
        new Map([['/p/a.ts', "import { a } from './a.ts';\nconst = ;\n"]]),
      ),
    ).toEqual({ kind: 'unclassifiable', path: '/p/a.ts', reason: 'it does not parse' });
    expect(
      await readImportSpecifiers(new Map([['/p/b.ts', "const a = require('./a.ts');\n"]])),
    ).toEqual({ kind: 'unclassifiable', path: '/p/b.ts', reason: 'a require() call' });
  });

  it('does not call esbuild for a file that does not parse, and passes it the silent override otherwise', async () => {
    const spy = vi.mocked(build);
    spy.mockClear();

    const refused = await readImportSpecifiers(
      new Map([['/p/a.ts', "import { a } from './a.ts';\nconst = ;\n"]]),
    );
    expect(refused).toEqual({
      kind: 'unclassifiable',
      path: '/p/a.ts',
      reason: 'it does not parse',
    });
    expect(spy).not.toHaveBeenCalled();

    const accepted = await readImportSpecifiers(
      new Map([['/p/b.ts', "import x from 'y';\nexport { x };\n"]]),
    );
    expect(accepted.kind).toBe('ok');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]?.logOverride).toBe(SILENCED_WARNINGS);
  });
});

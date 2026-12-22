/**
 * The setu.E005 mention-shape rule: exclude only positions that never run.
 *
 * Every row is parsed by the real Babel loader and decided the way
 * `wiringFacts` decides it: `registersIn` over `registrationFacts`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { AstNode } from '../../../src/diagnostics/ast.ts';
import { nodeList } from '../../../src/diagnostics/ast.ts';
import { loadConfigParser, parseFile } from '../../../src/diagnostics/config-ast.ts';
import {
  blankComments,
  registersIn,
  registrationFacts,
} from '../../../src/diagnostics/hand-registration.ts';
import type { ParsedFile } from '../../../src/diagnostics/config-ast.ts';

/** The decision `wiringFacts` makes for one symbol. */
function registersByHand(source: string, parsed: ParsedFile | undefined, symbol: string): boolean {
  return registersIn(registrationFacts(source, parsed), symbol);
}

const S = 'SerializableCheckPlugin';
const PLUGIN = './src/plugins/serializable-check.plugin.ts';
const IMPORT_S = `import { ${S} } from '${PLUGIN}';`;
const IMPORT_ALIAS = `import { ${S} as P } from '${PLUGIN}';`;

interface ShapeRow {
  readonly name: string;
  readonly source: string;
  readonly registered: boolean;
}

const SHAPES: readonly ShapeRow[] = [
  {
    name: '1 — app.register(S())',
    source: `export function createApp() { app.register(${S}()); }\n`,
    registered: true,
  },
  {
    name: '2 — plugins: [S()] and [S]',
    source: `const plugins = [${S}(), ${S}];\n`,
    registered: true,
  },
  { name: '3 — shorthand property { S }', source: `const options = { ${S} };\n`, registered: true },
  {
    name: '4 — property value { a: S }',
    source: `const options = { a: ${S} };\n`,
    registered: true,
  },
  {
    name: '5 — import { S as P } then P()',
    source: `${IMPORT_ALIAS}\nexport function createApp() { app.register(P()); }\n`,
    registered: true,
  },
  {
    name: '6 — import { "S" as P } then P()',
    source: `import { "${S}" as P } from '${PLUGIN}';\napp.register(P());\n`,
    registered: true,
  },
  {
    name: '7 — import * as p then p.S()',
    source: `import * as p from '${PLUGIN}';\napp.register(p.${S}());\n`,
    registered: true,
  },
  {
    name: '8 — import * as p then destructured alias P()',
    source: `import * as p from '${PLUGIN}';\n` + `const { ${S}: P } = p;\napp.register(P());\n`,
    registered: true,
  },
  {
    name: '9 — import * as p then destructured S',
    source: `import * as p from '${PLUGIN}';\nconst { ${S} } = p;\n`,
    registered: true,
  },
  {
    name: '10 — Object.freeze then dynamic-import alias',
    source:
      `const options = Object.freeze({});\n` +
      `export async function createApp() {\n` +
      `  const { ${S}: P } = await import('${PLUGIN}');\n` +
      `  app.register(P());\n` +
      `}\n`,
    registered: true,
  },
  {
    name: '10b — dynamic import read by a string key',
    source:
      `export async function createApp() {\n` +
      `  const mod = await import('${PLUGIN}');\n` +
      `  app.register(mod['${S}']());\n` +
      `}\n`,
    registered: true,
  },
  {
    name: '11 — unparsable config mentioning S',
    source: `export const = ;\n// ${S}\n`,
    registered: true,
  },
  { name: '12 — S in a regex literal', source: `const pattern = /${S}/;\n`, registered: true },
  {
    name: '13 — export { S } from the module',
    source: `export { ${S} } from '${PLUGIN}';\n`,
    registered: true,
  },
  { name: '14 — value typeof S', source: `const kind = typeof ${S};\n`, registered: true },
  {
    name: '15 — computed key { [S]: 1 }',
    source: `const options = { [${S}]: 1 };\n`,
    registered: true,
  },
  {
    name: '16 — template substitution ${S}',
    source: `const label = \`\${${S}}\`;\n`,
    registered: true,
  },
  { name: '17 — other.S member', source: `const plugin = other.${S};\n`, registered: true },
  {
    name: '18 — default import S then S()',
    source: `import ${S} from '${PLUGIN}';\n${S}();\n`,
    registered: true,
  },
  {
    name: '19 — line and block comments naming S',
    source: `// ${S}\n/* ${S} */\nexport function createApp() {}\n`,
    registered: false,
  },
  { name: '20 — import { S } never used', source: `${IMPORT_S}\n`, registered: false },
  {
    name: '21 — import type and inline type import',
    source:
      `import type { ${S} as Type } from '${PLUGIN}';\n` +
      `import { type ${S} as Value } from '${PLUGIN}';\n`,
    registered: false,
  },
  { name: '22 — import { S as P } never used', source: `${IMPORT_ALIAS}\n`, registered: false },
  {
    name: '23 — type-only alias used in a type annotation',
    source: `import { type ${S} as P } from '${PLUGIN}';\nlet value: P;\n`,
    registered: false,
  },
  {
    name: '24 — string and template text naming S (a string can read it by key)',
    source: `const first = '${S}';\nconst second = \`${S}\`;\n`,
    registered: true,
  },
  {
    name: '24a — namespace import read by a string key',
    source: `import * as p from '${PLUGIN}';\napp.register(p['${S}']());\n`,
    registered: true,
  },
  {
    name: '24b — namespace read through a string held in a variable',
    source: `import * as p from '${PLUGIN}';\nconst k = '${S}';\napp.register(p[k]());\n`,
    registered: true,
  },
  {
    name: '24c — Reflect.get with a string key',
    source: `import * as p from '${PLUGIN}';\napp.register(Reflect.get(p, '${S}')());\n`,
    registered: true,
  },
  {
    name: '24d — string-keyed destructure of a namespace',
    source: `import * as p from '${PLUGIN}';\nconst { '${S}': P } = p;\napp.register(P());\n`,
    registered: true,
  },
  {
    name: '24e — imported registry object read by a string key',
    source: `import { registry } from './src/registry.ts';\napp.register(registry['${S}']());\n`,
    registered: true,
  },
  {
    name: '24f — default import read by a string key',
    source: `import all from './src/registry.ts';\napp.register(all['${S}']());\n`,
    registered: true,
  },
  {
    name: '24g — aliased require read by a string key',
    source: `const load = require;\napp.register(load('${PLUGIN}')['${S}']());\n`,
    registered: true,
  },
  {
    name: '24h — createRequire read by a string key',
    source:
      `import { createRequire } from 'node:module';\n` +
      `app.register(createRequire(import.meta.url)('${PLUGIN}')['${S}']());\n`,
    registered: true,
  },
  {
    name: '25 — object key and method key named S (Object.keys can read them back)',
    source: `const value = { ${S}: false };\nconst methods = { ${S}() {} };\n`,
    registered: true,
  },
  {
    name: '25a — object key read back through Object.keys',
    source:
      `import * as plugins from '${PLUGIN}';\n` +
      `const enabled = { ${S}: true };\n` +
      `for (const name of Object.keys(enabled)) app.register(plugins[name]());\n`,
    registered: true,
  },
  {
    name: '25b — escaped identifier after an import',
    source: `${IMPORT_S}\napp.register(\\u0053erializableCheckPlugin());\n`,
    registered: true,
  },
  {
    name: '25c — escaped alias use',
    source: `${IMPORT_ALIAS}\napp.register(\\u0050());\n`,
    registered: true,
  },
  {
    name: '25d — escaped string key',
    source: `import * as p from '${PLUGIN}';\napp.register(p['\\u0053erializableCheckPlugin']());\n`,
    registered: true,
  },
  {
    name: '25e — escaped template key',
    source: `import * as p from '${PLUGIN}';\napp.register(p[\`\\u0053erializableCheckPlugin\`]());\n`,
    registered: true,
  },
  {
    name: '25g — escaped imported name with an alias, in a config with import()',
    source:
      `import { \\u0053erializableCheckPlugin as P } from '${PLUGIN}';\n` +
      `app.register(P());\nconst other = await import('./other.ts');\n`,
    registered: true,
  },
  {
    name: '25h — escaped string-named import with an alias, in a config with import()',
    source:
      `import { "\\u0053erializableCheckPlugin" as P } from '${PLUGIN}';\n` +
      `app.register(P());\nconst other = await import('./other.ts');\n`,
    registered: true,
  },
  {
    name: '25i — the artifact as an annotated or optional parameter type is not a registration',
    source: `function f(value: ${S}, x?: ${S}) {}\n`,
    registered: false,
  },
  {
    name: '25f — escaped name in a type position stays excluded',
    source: `let value: \\u0053erializableCheckPlugin;\n`,
    registered: false,
  },
  {
    name: '26 — type-only positions naming S',
    source:
      `interface Value { field: ${S} };\n` +
      `type Alias = typeof ${S};\n` +
      `let annotated: ${S};\n` +
      `const asserted = value as ${S};\n` +
      `const cast = <${S}>value;\n` +
      `const satisfied = value satisfies ${S};\n`,
    registered: false,
  },
  {
    name: '27 — default import never used',
    source: `import ${S} from '${PLUGIN}';\n`,
    registered: false,
  },
  {
    name: '28 — CRLF offsets with excluded and counted mentions',
    source: `const label = '${S}';\r\n// ${S}\r\nconst value = ${S};\r\n`,
    registered: true,
  },
  {
    name: '29 — dollar-sign local alias used in code',
    source: `import { ${S} as $Check } from '${PLUGIN}';\napp.register($Check());\n`,
    registered: true,
  },
] as const;

describe('hand-registration mention shapes', () => {
  it.each(SHAPES)('$name', async ({ source, registered }) => {
    const parsed = parseFile(await loadConfigParser(), source);
    expect(registersByHand(source, parsed, S), source).toBe(registered);
  });

  it('counts an ExportNamedDeclaration, a node type outside the exclusion list', async () => {
    const source = `export { ${S} } from '${PLUGIN}';\n`;
    const parsed = parseFile(await loadConfigParser(), source);
    if (parsed === undefined) throw new Error('expected the export-from source to parse');
    const [declaration] = nodeList(parsed.program.body);
    if (declaration === undefined) throw new Error('expected the program to have a statement');
    expect(declaration.type).toBe('ExportNamedDeclaration');
    expect(registersByHand(source, parsed, S)).toBe(true);
  });

  it('walks a deeply nested config without overflowing the stack', async () => {
    const chain = `const deep = a${'.b'.repeat(5000)};\n`;
    const parser = await loadConfigParser();
    for (const [source, registered] of [
      [chain, false],
      [`${chain}app.register(${S}());\n`, true],
    ] as const) {
      const parsed = parseFile(parser, source);
      if (parsed === undefined) throw new Error('expected the deep chain to parse');
      expect(registersByHand(source, parsed, S)).toBe(registered);
    }
  });

  it('merges a comment span nested inside an excluded type span', async () => {
    const parser = await loadConfigParser();
    for (const [source, registered] of [
      [`let value: /* ${S} */ ${S};\n`, false],
      [`let value: /* ${S} */ Other;\napp.register(${S});\n`, true],
    ] as const) {
      expect(registersByHand(source, parseFile(parser, source), S), source).toBe(registered);
    }
  });

  it('records only escaped identifiers, not annotated or optional ones', async () => {
    const source = `function f(value: Other, x?: Other) {}\nconst \\u0059 = 1;\n`;
    const facts = registrationFacts(source, parseFile(await loadConfigParser(), source));
    expect([...facts.escapedNames]).toEqual(['Y']);
  });

  it('decides every symbol from facts proven once', async () => {
    const source = `${IMPORT_ALIAS}\napp.register(P());\nlet other: Unused;\n`;
    const facts = registrationFacts(source, parseFile(await loadConfigParser(), source));
    expect(registersIn(facts, S)).toBe(true);
    expect(registersIn(facts, 'Unused')).toBe(false);
    expect(registersIn(facts, 'Missing')).toBe(false);
  });

  it('does not count an alias whose only use is excluded text', async () => {
    const source = `${IMPORT_ALIAS}\n// P is the alias\nlet value: P;\n`;
    const parsed = parseFile(await loadConfigParser(), source);
    if (parsed === undefined) throw new Error('expected the alias source to parse');
    expect(registersByHand(source, parsed, S)).toBe(false);
  });

  it('counts a mention when an excluded node has no usable span', () => {
    const source = `app.register(${S});\n`;
    const program: AstNode = {
      type: 'Program',
      body: [
        {
          type: 'ImportDeclaration',
          specifiers: [
            {
              type: 'ImportSpecifier',
              importKind: 'value',
              imported: { type: 'Identifier', name: S },
              local: { type: 'Identifier', name: 'P' },
            },
          ],
        },
        { type: 'StringLiteral', value: S, start: 1, end: 0 },
        {
          type: 'TSAsExpression',
          expression: { type: 'Identifier', name: 'value' },
          typeAnnotation: { type: 'Identifier', name: S },
        },
        { type: 'StringLiteral' },
      ],
    };
    const facts = registrationFacts(source, { program, comments: [{ type: 'CommentLine' }] });
    expect(facts.spans).toEqual([]);
    expect(facts.escapedNames.has(S)).toBe(false);
    expect(registersIn(facts, S)).toBe(true);
  });

  it('treats either Babel dynamic-import shape as a comment-blinded fallback', () => {
    const call = {
      type: 'CallExpression',
      start: 0,
      end: 28,
      callee: { type: 'Import', start: 6, end: 12 },
    };
    expect(
      registersByHand(`// ${S}\napp.register(${S});`, { program: call, comments: [] }, S),
    ).toBe(true);
    const expression = { type: 'ImportExpression', start: 0, end: 28 };
    expect(
      registersByHand(`// ${S}\napp.register(${S});`, { program: expression, comments: [] }, S),
    ).toBe(true);
  });
});

describe('blankComments', () => {
  it('keeps length and line breaks while blanking line and block comments', () => {
    const source = `const a = 1; // ${S}\n` + `/* block\n${S} */\n` + 'const b = 2;\r\n';
    const comments: readonly AstNode[] = [
      { type: 'CommentLine', start: 13, end: 36 },
      { type: 'CommentBlock', start: 37, end: 62 },
    ];
    const blanked = blankComments(source, comments);

    expect(blanked).toHaveLength(source.length);
    expect(blanked.replace(/[^\r\n\u2028\u2029]/g, '')).toBe(
      source.replace(/[^\r\n\u2028\u2029]/g, ''),
    );
    expect(blanked).toContain('const a = 1;');
    expect(blanked).toContain('const b = 2;\r\n');
    expect(blanked).not.toContain(S);
  });

  it('ignores malformed or out-of-order comment spans', () => {
    const source = `const value = ${S}; // kept\n`;
    const comments: readonly AstNode[] = [
      { type: 'CommentLine', start: 37, end: 44 },
      { type: 'CommentLine', start: 1, end: 7 },
      { type: 'CommentLine', start: source.length + 1, end: source.length + 2 },
      { type: 'CommentLine' },
    ];
    const blanked = blankComments(source, comments);
    expect(blanked).toContain(S);
    expect(blanked).not.toContain('// kept');
  });
});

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
import { SHAPES } from './hand-registration-shapes.ts';

/** The decision `wiringFacts` makes for one symbol. */
function registersByHand(source: string, parsed: ParsedFile | undefined, symbol: string): boolean {
  return registersIn(registrationFacts(source, parsed), symbol);
}

const S = 'SerializableCheckPlugin';
const PLUGIN = './src/plugins/serializable-check.plugin.ts';
const IMPORT_ALIAS = `import { ${S} as P } from '${PLUGIN}';`;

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

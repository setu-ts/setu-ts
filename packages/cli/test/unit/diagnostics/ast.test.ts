import { describe, expect, it } from 'vitest';
import {
  field,
  identifierName,
  isNode,
  lineOf,
  nodeList,
  stringLiteral,
  stringValue,
} from '../../../src/diagnostics/ast.ts';

describe('AST shape helpers', () => {
  it('reads a node only from an object with a string type', () => {
    expect(isNode({ type: 'Identifier' })).toBe(true);
    expect(isNode({ type: 1 })).toBe(false);
    expect(isNode([{ type: 'Identifier' }])).toBe(false);
    expect(isNode(null)).toBe(false);
    expect(isNode('Identifier')).toBe(false);
  });

  it('names an identifier and nothing else', () => {
    expect(identifierName({ type: 'Identifier', name: 'app' })).toBe('app');
    expect(identifierName({ type: 'Identifier' })).toBeUndefined();
    expect(identifierName({ type: 'StringLiteral', value: 'app' })).toBeUndefined();
    expect(identifierName(undefined)).toBeUndefined();
  });

  it('reads a string literal and its value', () => {
    const literal = { type: 'StringLiteral', value: './x.ts' };
    expect(stringLiteral(literal)).toBe(literal);
    expect(stringValue(literal)).toBe('./x.ts');
    expect(stringLiteral({ type: 'StringLiteral', value: 1 })).toBeUndefined();
    expect(stringValue({ type: 'Identifier', name: 'x' })).toBeUndefined();
    expect(stringValue(undefined)).toBeUndefined();
  });

  it('keeps only the node entries of a list field', () => {
    const node = { type: 'Identifier' };
    expect(nodeList([node, null, 'x', node])).toEqual([node, node]);
    expect(nodeList(undefined)).toEqual([]);
    expect(nodeList(node)).toEqual([]);
  });

  it('reads a field of a node only', () => {
    expect(field({ type: 'BlockStatement', body: [1] }, 'body')).toEqual([1]);
    expect(field(undefined, 'body')).toBeUndefined();
  });

  it('reads a start line, defaulting to line 1 without a location', () => {
    expect(lineOf({ type: 'Identifier', loc: { start: { line: 7 } } })).toBe(7);
    expect(lineOf({ type: 'Identifier', loc: null })).toBe(1);
    expect(lineOf({ type: 'Identifier', loc: { start: null } })).toBe(1);
    expect(lineOf({ type: 'Identifier' })).toBe(1);
  });
});

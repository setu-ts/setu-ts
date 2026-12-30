import { describe, it, expect } from 'vitest';
import { resolveOptions } from '../../src/options.ts';
import type { McpToolDeclaration } from '../../src/options.ts';
import { declaration } from '../fixtures.ts';
describe('MCP declaration', () => {
  it.each(['a', 'a'.repeat(64), 'A-_.09'])('accepts name %s', (name) => {
    expect(resolveOptions({ tools: [{ ...declaration, name }] }).tools[0]?.name).toBe(name);
  });
  it.each(['', 'a'.repeat(65), 'a'.repeat(128), 'has space', 'has/slash', '💥'])(
    'refuses name %s',
    (name) => {
      expect(() => resolveOptions({ tools: [{ ...declaration, name }] })).toThrow();
    },
  );
  it.each([
    null,
    { name: 1 },
    { description: '' },
    { description: ' ' },
    { title: 4 },
    { route: null },
    { route: { method: 'HEAD', path: '/x' } },
    { route: { method: 'GET', path: 'x' } },
    { route: { method: 'GET', path: '/mcp' } },
    { repeatable: false },
  ])('refuses declaration %j', (bad) => {
    expect(() =>
      resolveOptions({
        tools: [
          (bad === null ? null : { ...declaration, ...bad }) as unknown as McpToolDeclaration,
        ],
      }),
    ).toThrow();
  });
  it('refuses duplicates but names are case sensitive', () => {
    expect(() => resolveOptions({ tools: [declaration, declaration] })).toThrow('Duplicate');
    expect(
      resolveOptions({
        tools: [declaration, { ...declaration, name: 'READ', title: 'Read', repeatable: true }],
      }).tools,
    ).toHaveLength(2);
  });
});

it('preserves an optional string title without adding a non-empty restriction', () => {
  expect(resolveOptions({ tools: [{ ...declaration, title: '' }] }).tools[0]?.title).toBe('');
});

it.each([undefined, true, false] as const)('accepts readOnly %s', (readOnly) => {
  const tool = {
    ...declaration,
    ...(readOnly === undefined ? {} : { readOnly }),
  };
  expect(resolveOptions({ tools: [tool] }).tools[0]).toEqual(tool);
});

it.each([undefined, true, false] as const)('accepts destructive %s', (destructive) => {
  const tool = {
    ...declaration,
    ...(destructive === undefined ? {} : { destructive }),
  };
  expect(resolveOptions({ tools: [tool] }).tools[0]).toEqual(tool);
});

it.each([
  ['readOnly', 'yes', 'a string'],
  ['readOnly', 1, 'a number'],
  ['readOnly', null, 'null'],
  ['readOnly', {}, 'an object'],
  ['readOnly', [], 'a list'],
  ['destructive', 'yes', 'a string'],
  ['destructive', 1, 'a number'],
  ['destructive', null, 'null'],
  ['destructive', {}, 'an object'],
  ['destructive', [], 'a list'],
] as const)('refuses %s %j with its exact message', (field, value, kind) => {
  expect(() =>
    resolveOptions({
      tools: [{ ...declaration, [field]: value } as unknown as McpToolDeclaration],
    }),
  ).toThrow(`GET /items/:id: MCP ${field} must be true or false when present; received ${kind}.`);
});

it('refuses readOnly and destructive both true', () => {
  expect(() =>
    resolveOptions({ tools: [{ ...declaration, readOnly: true, destructive: true }] }),
  ).toThrow('GET /items/:id: MCP readOnly and destructive cannot both be true.');
});

it.each([
  [true, false],
  [false, true],
  [false, false],
] as const)('accepts readOnly %s with destructive %s', (readOnly, destructive) => {
  expect(
    resolveOptions({ tools: [{ ...declaration, readOnly, destructive }] }).tools[0],
  ).toMatchObject({ readOnly, destructive });
});

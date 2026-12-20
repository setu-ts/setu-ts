/**
 * Tests for security/nesting-limit.ts
 *
 * The scan runs on the raw source, outside strings, block strings, and
 * comments, and never recurses.
 */

import { describe, expect, it } from 'vitest';
import { exceedsNesting, variablesExceedNesting } from '../../src/security/nesting-limit.ts';

describe('exceedsNesting', () => {
  it('counts `{` nesting and stops exactly at the limit', () => {
    expect(exceedsNesting('{ a { b } }', 2)).toBe(false);
    expect(exceedsNesting('{ a { b } }', 1)).toBe(true);
  });

  it('counts `[` nesting and list literals', () => {
    expect(exceedsNesting('query { field(arg: [[[1]]]) }', 4)).toBe(false);
    expect(exceedsNesting('query { field(arg: [[[1]]]) }', 3)).toBe(true);
  });

  it('counts `{` and `[` together', () => {
    expect(exceedsNesting('{[{]}', 3)).toBe(false);
    expect(exceedsNesting('{[{', 2)).toBe(true);
  });

  it('ignores braces inside a normal string', () => {
    expect(exceedsNesting('{ field(text: "{ [ { not a level } ] }") }', 1)).toBe(false);
  });

  it('ignores an escaped quote inside a string, so the string does not end early', () => {
    // The `\"` is content; the string runs on to its real closing quote, and
    // the braces after it are covered by the operation's own single level.
    expect(exceedsNesting('{ field(text: "a \\"{ { {\\" b") }', 1)).toBe(false);
  });

  it('ignores braces inside a block string and an escaped triple quote', () => {
    // `\"""` inside a block string is content, not the terminator; the braces
    // are inside the block string and the six-quote run closes it.
    expect(exceedsNesting('""" { { \\""" } } { { """', 1)).toBe(false);
  });

  it('ignores a comment ended by a newline', () => {
    expect(exceedsNesting('# { { {\n{ a }', 1)).toBe(false);
  });

  it('ignores a comment ended by a carriage return', () => {
    expect(exceedsNesting('# { { {\r{ a }', 1)).toBe(false);
  });

  it('treats an unterminated string on one line as running to the end', () => {
    expect(exceedsNesting('" { { {', 2)).toBe(false);
  });

  it.each(['\n', '\r'])(
    'ends an unterminated string at a line break (%j), so later braces count',
    (lineBreak) => {
      // graphql's lexer ends a normal string at a line break; braces after it
      // are document structure, not string content.
      expect(exceedsNesting(`" x${lineBreak}{ { {`, 2)).toBe(true);
    },
  );

  it('treats an unterminated block string as running to the end', () => {
    expect(exceedsNesting('""" { { {', 2)).toBe(false);
  });

  it('handles a 100,000-level document without recursing', () => {
    // A recursive scan would throw `RangeError: Maximum call stack size
    // exceeded` here; the reachable assertion is that it returns `true`.
    expect(() => exceedsNesting('{'.repeat(100_000), 200)).not.toThrow();
    expect(exceedsNesting('{'.repeat(100_000), 200)).toBe(true);
  });

  it('never lets a closing brace drive the depth below zero', () => {
    // The stray `}` characters must not buy back depth: two opens against a
    // limit of one is still over the limit.
    expect(exceedsNesting('}}}{{', 1)).toBe(true);
    expect(exceedsNesting('}}}{{', 2)).toBe(false);
  });
});

/** `{ "v": { "and": [ { "and": [ … ] } ] } }` — an object and an array per level. */
function nestedVariables(levels: number): Record<string, unknown> {
  let value: Record<string, unknown> = {};
  for (let i = 0; i < levels; i++) value = { and: [value] };
  return { v: value };
}

describe('variablesExceedNesting', () => {
  it('counts the variables object itself as level 1', () => {
    expect(variablesExceedNesting({}, 1)).toBe(false);
    expect(variablesExceedNesting({ a: 1 }, 1)).toBe(false);
    expect(variablesExceedNesting({ a: {} }, 1)).toBe(true);
  });

  it('counts objects and arrays alike and stops exactly at the limit', () => {
    // { a: { b: [1] } } is three levels deep.
    expect(variablesExceedNesting({ a: { b: [1] } }, 3)).toBe(false);
    expect(variablesExceedNesting({ a: { b: [1] } }, 2)).toBe(true);
    expect(variablesExceedNesting({ a: [[[]]] }, 3)).toBe(true);
  });

  it('ignores scalars and null at any position', () => {
    expect(variablesExceedNesting({ a: null, b: 'x', c: 1, d: true }, 1)).toBe(false);
    expect(variablesExceedNesting(null, 1)).toBe(false);
    expect(variablesExceedNesting('scalar', 1)).toBe(false);
  });

  it('measures the deepest branch, not the first', () => {
    expect(variablesExceedNesting({ shallow: {}, deep: { a: { b: {} } } }, 3)).toBe(true);
  });

  it('handles 100,000 levels without recursing', () => {
    expect(variablesExceedNesting(nestedVariables(50_000), 200)).toBe(true);
    expect(variablesExceedNesting(nestedVariables(50_000), 100_002)).toBe(false);
  });

  it('refuses a cyclic value built in code at once, whatever the limit', () => {
    // A cycle is infinitely deep; meeting a container again on its own path
    // refuses it immediately, even with a limit no walk could reach.
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(variablesExceedNesting(cyclic, 5)).toBe(true);
    expect(variablesExceedNesting(cyclic, Number.MAX_SAFE_INTEGER)).toBe(true);
    const viaArray: Record<string, unknown> = { list: [] };
    (viaArray.list as unknown[]).push({ back: viaArray });
    expect(variablesExceedNesting(viaArray, Number.MAX_SAFE_INTEGER)).toBe(true);
  });

  it('does not take a shared, acyclic container for a cycle', () => {
    const shared = { leaf: 1 };
    expect(variablesExceedNesting({ a: shared, b: { c: shared } }, 10)).toBe(false);
  });

  it.each([
    ['shallow key first', (d: unknown, s: unknown) => ({ s, d })],
    ['deep key first', (d: unknown, s: unknown) => ({ d, s })],
  ])('measures a shared container at its deepest position (%s)', (_order, build) => {
    // `shared` is 150 levels deep; it sits both at the top and under a
    // 100-level path, so its deepest copy is ~252 levels down.
    let shared: Record<string, unknown> = {};
    for (let i = 0; i < 150; i++) shared = { a: shared };
    let path: Record<string, unknown> = { leaf: shared };
    for (let i = 0; i < 100; i++) path = { b: path };
    expect(variablesExceedNesting(build(path, shared), 200)).toBe(true);
  });
});

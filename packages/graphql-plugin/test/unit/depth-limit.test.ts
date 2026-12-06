/**
 * Tests for depth-limit.ts
 *
 * Every fixture here is a REAL parsed document from `npm:graphql`, never a
 * hand-built `{ kind: 'SelectionSet' }` object: a visitor-path fixture once
 * measured depth 0 and documented a fiction (M51b), and a fragment-chained
 * query in particular has no per-field paths to measure.
 */

import { describe, expect, it } from 'vitest';
import { createDepthLimitRule, operationDepth } from '../../src/security/depth-limit.ts';
import type {
  GraphqlDocumentNodeLike,
  GraphqlGraphQLErrorLike,
  GraphqlSelectionNodeLike,
} from '../../src/interfaces/graphql-runtime.ts';

/**
 * A double for `GraphQLError`, honouring the whole facade rather than the one
 * member this rule happens to read.
 */
class MockGraphQLError extends Error implements GraphqlGraphQLErrorLike {
  constructor(message: string) {
    super(message);
    this.name = 'GraphQLError';
  }
  toJSON(): { message: string } {
    return { message: this.message };
  }
}

// The real parser. The rule reads only `kind`, `name` and `selectionSet`, all
// of which are structural, so a real `DocumentNode` is assignable to the facade.
const { parse, getIntrospectionQuery } = await import('graphql');

function doc(source: string): GraphqlDocumentNodeLike {
  return parse(source) as unknown as GraphqlDocumentNodeLike;
}

/** Drives the rule over one document and collects what it reported. */
function run(maxDepth: number, source: string): string[] {
  const reported: string[] = [];
  const rule = createDepthLimitRule(maxDepth, MockGraphQLError);
  const visitor = rule({ reportError: (e) => reported.push(e.message) });
  visitor.Document?.(doc(source));
  return reported;
}

/** `{ root { child { … { id } } } }` with `children` nesting levels. */
function inlineNested(children: number): string {
  let body = 'id';
  for (let i = 0; i < children; i++) body = `child { ${body} }`;
  return `{ root { ${body} } }`;
}

/**
 * The same nesting through seven chained named fragments:
 * `query { root { ...A } }` with A..G each carrying one `child`.
 */
function fragmentChained(names: readonly string[]): string {
  const parts: string[] = [`query { root { ...${names[0]} } }`];
  for (let i = 0; i < names.length; i++) {
    const next = names[i + 1];
    if (next === undefined) {
      parts.push(`fragment ${names[i]} on Node { child { id } }`);
    } else {
      parts.push(`fragment ${names[i]} on Node { child { ...${next} } }`);
    }
  }
  return parts.join('\n');
}

/**
 * A hand-built selection chain `depth` sets deep, ending in `{ id }`.
 *
 * The real parser is itself recursive and overflows the call stack before 5,000
 * nested selection sets, so a nested shape that deep cannot be produced by
 * `doc()`. Building the facade's own node shape directly is what lets the walk
 * be measured at that depth; the flat fragment chains above stay parsed.
 */
function nestedSelectionSet(
  depth: number,
  kind: 'Field' | 'InlineFragment',
): { selections: GraphqlSelectionNodeLike[] } {
  let set: { selections: GraphqlSelectionNodeLike[] } = {
    selections: [{ kind: 'Field', name: { value: 'id' } }],
  };
  for (let i = 0; i < depth; i++) {
    set = {
      selections: [
        kind === 'Field'
          ? { kind, name: { value: 'a' }, selectionSet: set }
          : { kind, selectionSet: set },
      ],
    };
  }
  return set;
}

describe('createDepthLimitRule', () => {
  it('returns a rule function exposing a Document visitor', () => {
    const rule = createDepthLimitRule(10, MockGraphQLError);
    expect(typeof rule).toBe('function');
    expect(rule({ reportError: () => {} })).toHaveProperty('Document');
  });

  it('reports nothing for a document within the limit', () => {
    expect(run(5, inlineNested(1))).toEqual([]);
  });

  it('reports nothing for a document EXACTLY at the limit', () => {
    expect(run(3, inlineNested(1))).toEqual([]);
    expect(run(3, '{ a { b } }')).toEqual([]);
  });

  it('reports once past the limit, naming both the limit and the depth reached', () => {
    const reported = run(2, inlineNested(1));

    expect(reported).toHaveLength(1);
    expect(reported[0]).toBe('Query is too deep. Maximum depth is 2, but query has depth of 3');
  });

  it('reports at most ONE error per document, not one per field', () => {
    // The depth is computed once, at the document root, rather than per field.
    const reported = run(2, inlineNested(5));
    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain('depth of 7');
  });

  it('disables the rule entirely at maxDepth 0', () => {
    const rule = createDepthLimitRule(0, MockGraphQLError);
    const visitor = rule({ reportError: () => {} });

    // No visitor at all — the rule contributes nothing to validation.
    expect(visitor).toEqual({});
    expect(run(0, inlineNested(10))).toEqual([]);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5])(
    'refuses a maxDepth that is not a non-negative integer (%s)',
    (maxDepth) => {
      expect(() => createDepthLimitRule(maxDepth, MockGraphQLError)).toThrow(RangeError);
      expect(() => createDepthLimitRule(maxDepth, MockGraphQLError)).toThrow(
        /maxDepth must be a non-negative integer/,
      );
    },
  );

  it('returns a rule whose visitor has no Document at maxDepth 0', () => {
    const visitor = createDepthLimitRule(0, MockGraphQLError)({ reportError: () => {} });
    expect(visitor).toEqual({});
    expect(visitor.Document).toBeUndefined();
  });

  it('reports nothing for a document with no operation', () => {
    expect(run(1, 'fragment F on T { a b }')).toEqual([]);
  });
});

describe('operationDepth', () => {
  it('counts a root field plus nested fields', () => {
    expect(operationDepth(doc('{ a { b { c } } }'))).toBe(3);
  });

  it('a leaf field is one level', () => {
    expect(operationDepth(doc('{ a }'))).toBe(1);
  });

  it('an empty or missing selection set is zero', () => {
    // The parser refuses `{ }` at the source level, so a missing selection set
    // can only be reached through the facade — hand-built, the way the
    // max-nodes tests build their one non-parser fixture.
    const emptySelections: GraphqlDocumentNodeLike = {
      kind: 'Document',
      definitions: [{ kind: 'OperationDefinition', selectionSet: { selections: [] } }],
    };
    const missingSelectionSet: GraphqlDocumentNodeLike = {
      kind: 'Document',
      definitions: [{ kind: 'OperationDefinition' }],
    };
    expect(operationDepth(emptySelections)).toBe(0);
    expect(operationDepth(missingSelectionSet)).toBe(0);
  });

  it('counts a seven-child inline nesting as depth 9', () => {
    const source = inlineNested(7);
    expect(operationDepth(doc(source))).toBe(9);
  });

  it('refuses that depth at maxDepth 3, reporting the SAME depth', () => {
    const reported = run(3, inlineNested(7));
    expect(reported).toHaveLength(1);
    expect(reported[0]).toBe('Query is too deep. Maximum depth is 3, but query has depth of 9');
  });

  it('counts the same nesting through seven chained named fragments as depth 9', () => {
    const source = fragmentChained(['A', 'B', 'C', 'D', 'E', 'F', 'G']);
    // Fragments add no level: the chained form is as deep as the inline form.
    expect(operationDepth(doc(source))).toBe(9);
    expect(run(3, source)).toHaveLength(1);
    expect(run(3, source)[0]).toContain('depth of 9');
  });

  it('an inline fragment adds no level', () => {
    // root(1) + inline fragment(0) + child(2) + id(3)
    expect(operationDepth(doc('{ root { ... on Node { child { id } } } }'))).toBe(3);
  });

  it('a named-fragment spread adds no level', () => {
    // root(1) + spread(0) + child(2) + id(3)
    expect(operationDepth(doc('{ root { ...F } } fragment F on Node { child { id } }'))).toBe(3);
  });

  it('a fragment cycle terminates and returns a finite number', () => {
    const source = `
      query { root { ...A } }
      fragment A on Node { child { ...B } }
      fragment B on Node { child { ...A } }
    `;
    const depth = operationDepth(doc(source));
    expect(Number.isFinite(depth)).toBe(true);
    expect(depth).toBe(3);
  });

  it('reports the LARGEST operation, not the sum of all of them', () => {
    const source = 'query A { a { b } } query B { a { b { c { d { e } } } } }';
    expect(operationDepth(doc(source))).toBe(5);
  });

  it('a fragment spread 1000 times at one level returns the right depth', () => {
    // Spreads are memoized; the test completing is the performance assertion.
    const spreads = Array.from({ length: 1000 }, () => '...F').join(' ');
    const source = `{ root { ${spreads} } } fragment F on Node { child { id } }`;
    expect(operationDepth(doc(source))).toBe(3);
  });

  it('walks a 10,000-fragment child chain without overflowing the call stack', () => {
    // F0..F9999 each carry one `child`; the last carries `child { id }`.
    // root(1) + 10,000 child fields + id(1) = 10,002.
    const fragments = Array.from({ length: 10000 }, (_, i) =>
      i === 9999
        ? `fragment F${i} on Node { child { id } }`
        : `fragment F${i} on Node { child { ...F${i + 1} } }`,
    ).join(' ');
    const source = `{ root { ...F0 } } ${fragments}`;
    expect(operationDepth(doc(source))).toBe(10002);
  });

  it('counts 5,000 nested inline fragments as depth 2', () => {
    const document: GraphqlDocumentNodeLike = {
      kind: 'Document',
      definitions: [
        {
          kind: 'OperationDefinition',
          selectionSet: {
            selections: [
              {
                kind: 'Field',
                name: { value: 'root' },
                selectionSet: nestedSelectionSet(5000, 'InlineFragment'),
              },
            ],
          },
        },
      ],
    };
    // root(1) + 5,000 inline fragments(0) + id(1) = 2.
    expect(operationDepth(document)).toBe(2);
  });

  it('walks a spread-only 10,000-fragment chain as depth 1', () => {
    const fragments = Array.from({ length: 10000 }, (_, i) =>
      i === 9999 ? `fragment F${i} on Node { id }` : `fragment F${i} on Node { ...F${i + 1} }`,
    ).join(' ');
    const source = `{ ...F0 } ${fragments}`;
    // Spreads add no level; the chain ends at a single leaf field.
    expect(operationDepth(doc(source))).toBe(1);
  });

  it('counts 5,000 inline-nested fields as depth 5,001', () => {
    const document: GraphqlDocumentNodeLike = {
      kind: 'Document',
      definitions: [
        {
          kind: 'OperationDefinition',
          selectionSet: nestedSelectionSet(5000, 'Field'),
        },
      ],
    };
    expect(operationDepth(document)).toBe(5001);
  });

  it.each([
    ['nested', '{ root { ...F0 } }', 3],
    ['at the top level', '{ ...F0 }', 2],
  ])(
    'a chain of 40 fragments each spreading the next twice is measured once per fragment (%s)',
    (where, operation, expected) => {
      // Without the memo this is 2^40 expansions. The walk is synchronous, so a
      // timeout cannot stop it: each fragment's selection set counts its reads
      // and throws past a bound, which fails the test instead of hanging it.
      const fragments = Array.from({ length: 40 }, (_, i) =>
        i === 39
          ? `fragment F${i} on Node { child { id } }`
          : `fragment F${i} on Node { ...F${i + 1} ...F${i + 1} }`,
      ).join(' ');
      const document = doc(`${operation} ${fragments}`);
      let reads = 0;
      for (const definition of document.definitions) {
        if (definition.kind !== 'FragmentDefinition') continue;
        const selectionSet = definition.selectionSet;
        Object.defineProperty(definition, 'selectionSet', {
          get: () => {
            reads += 1;
            if (reads > 1000) throw new Error('fragment selection sets re-read: memo not applied');
            return selectionSet;
          },
        });
      }
      expect(operationDepth(document), where).toBe(expected);
      expect(reads).toBeLessThanOrEqual(80);
    },
  );

  it('the introspection query is at most depth 1, and nothing reports at maxDepth 10', () => {
    const introspection = doc(getIntrospectionQuery());
    expect(operationDepth(introspection)).toBeLessThanOrEqual(1);
    expect(run(10, getIntrospectionQuery())).toEqual([]);
  });

  it('an alias gains nothing: __schema aliased over application fields is counted', () => {
    const source = '{ __schema: root { child { child { id } } } }';
    expect(operationDepth(doc(source))).toBe(4);
    const reported = run(2, source);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain('depth of 4');
  });

  it('naming the QUERY __schema gains nothing', () => {
    const source = 'query __schema { root { child { child { id } } } }';
    expect(operationDepth(doc(source))).toBe(4);
    const reported = run(2, source);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain('depth of 4');
  });

  it('naming the FRAGMENT __schema gains nothing', () => {
    const source = `
      query { root { ...__schema } }
      fragment __schema on Node { child { child { id } } }
    `;
    expect(operationDepth(doc(source))).toBe(4);
    const reported = run(2, source);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain('depth of 4');
  });

  it('an application field beside a top-level __schema still counts', () => {
    const source = '{ __schema { types { name } } root { child { child { id } } } }';
    expect(operationDepth(doc(source))).toBe(4);
    const reported = run(2, source);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain('depth of 4');
  });

  it('__typename is an ordinary leaf field', () => {
    expect(operationDepth(doc('{ __typename }'))).toBe(1);
  });

  it('__type at the top level is exempt too — and everything under it is skipped', () => {
    // The __type subtree (depth 5 if counted) is deeper than the application
    // branch (depth 3), so the expected 3 holds only if it is skipped.
    const source =
      '{ __type(name: "Query") { fields { type { ofType { name } } } } root { child { id } } }';
    expect(operationDepth(doc(source))).toBe(3);
  });

  it('a top-level inline fragment is reached with the exemption applied', () => {
    // The __schema here is reached through a top-level inline fragment, not a
    // field — it is still exempt.
    const source = '{ ... on Query { __schema { types { name } } root { child { id } } } }';
    expect(operationDepth(doc(source))).toBe(3);
  });

  it('an unresolvable fragment spread counts zero', () => {
    // KnownFragmentNames, which runs in the same validation pass, reports it.
    expect(operationDepth(doc('{ root { ...Missing } }'))).toBe(1);
  });

  it('a spread carrying no name counts zero', () => {
    // The ONE fixture here that is hand-built rather than parsed, and
    // deliberately so: graphql@16's SelectionNode union has a member without
    // a name, so the parser cannot produce this input.
    const handBuilt: GraphqlDocumentNodeLike = {
      kind: 'Document',
      definitions: [
        {
          kind: 'OperationDefinition',
          selectionSet: { selections: [{ kind: 'FragmentSpread' }] },
        },
      ],
    };
    expect(operationDepth(handBuilt)).toBe(0);
  });
});

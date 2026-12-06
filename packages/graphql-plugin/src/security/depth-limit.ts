/**
 * Query depth limiting validation rule.
 *
 * Depth is the number of fields nested beneath an operation's root selection
 * set, counted over the parsed document — not over the visitor path `graphql`
 * hands to a `Field` visitor, which restarts inside a fragment definition and
 * therefore cannot see a query nested through a named-fragment chain. Depth
 * is what bounds nesting; breadth is a different dimension and is bounded by
 * the sibling `maxNodes` rule instead.
 *
 * Depth = nested `Field`s. Fragments add no level of their own: a
 * `FragmentSpread` or an `InlineFragment` contributes nothing beyond the
 * fields it selects. A spread is expanded at each spread site and the result
 * memoized, so a document that spreads one fragment widely is judged in time
 * linear in the document's own size.
 *
 * The result is the MAXIMUM over all `OperationDefinition`s in the document,
 * matching the `maxNodes` sibling: only one operation is ever executed — the
 * one `operationName` selects — so summing would refuse a bundled document
 * whose selected operation is well within budget, which is a false refusal
 * rather than a bound.
 *
 * **Introspection fields at the top level are not counted.** A `Field` named
 * `__schema` or `__type` in the operation's own selection set — or one reached
 * from it through top-level inline fragments and spreads — contributes 0 and
 * everything under it is skipped. These are the introspection-root fields the
 * standard introspection query emits. This rule does not bound their
 * subtrees. `maxTokens` bounds them by default (15000), and `maxNodes` does
 * when set (it is off by default); `0` turns either off. The plugin's
 * `maxNestingDepth` source scan does not reliably: it can also be set to `0`,
 * and it restarts at each fragment definition, so a chain of fragments
 * under `__schema` stays below it. graphql releases whose `specifiedRules`
 * include `MaxIntrospectionDepthRule` (16.9 and newer; 16.6–16.8 lack it) also
 * limit nested introspection lists, though not total field depth.
 *
 * The match is on the field name ONLY — an alias, an operation's name,
 * or a fragment's name of `__schema` or `__type` gains nothing. Below the
 * top level these fields count like any other field: graphql-js admits them
 * wherever the parent type is the query root type (a field returning `Query`),
 * and the exemption does not follow them there. `__typename` is an ordinary
 * leaf field.
 *
 * @module
 */

import type {
  GraphqlDefinitionNodeLike,
  GraphqlDocumentNodeLike,
  GraphqlGraphQLErrorLike,
  GraphqlSelectionNodeLike,
} from '../interfaces/graphql-runtime.ts';

/**
 * One selection set being evaluated, held on an explicit stack. `add` is `1`
 * when the set is a counted `Field`'s selection set — its parent field's level
 * is added when the set completes — and `0` for an operation, an inline
 * fragment, or a fragment definition. `fragment` is set when the frame expands
 * a named fragment's definition, so the memo can be filled when it completes.
 */
interface Frame {
  readonly selections: readonly GraphqlSelectionNodeLike[];
  index: number;
  largest: number;
  readonly topLevel: boolean;
  readonly add: number;
  readonly fragment?: string;
}

/**
 * Counts the depth of the deepest operation in a parsed document.
 *
 * A `Field` contributes `1 + the depth of its selection set` — a leaf field is
 * 1. An `InlineFragment` or a `FragmentSpread` adds no level; an inline
 * fragment contributes whatever it selects, and a spread contributes its
 * definition's depth at each spread site, memoized separately for top-level
 * expansion (the introspection exemption applies) from nested expansion (it
 * does not). An empty or missing selection set is 0, and the result is the
 * MAXIMUM over all `OperationDefinition`s.
 *
 * A fragment re-entered while it is being expanded counts as zero — a cycle is
 * already rejected by graphql's own `NoFragmentCycles` rule, which runs in the
 * same validation pass; the guard exists so this rule terminates on a document
 * that has not reached that rule's report yet. An unknown fragment name counts
 * zero — `KnownFragmentNames` reports it.
 *
 * The walk uses an explicit stack of selection sets and never calls itself,
 * directly or indirectly, so a document's size cannot overflow the call stack.
 *
 * @param document - The parsed document
 * @returns The depth of the document's deepest operation
 */
export function operationDepth(document: GraphqlDocumentNodeLike): number {
  const fragments = new Map<string, GraphqlDefinitionNodeLike>();
  for (const definition of document.definitions) {
    if (definition.kind === 'FragmentDefinition' && definition.name) {
      fragments.set(definition.name.value, definition);
    }
  }

  // Separate memo/guard pairs for the two expansion contexts: a spread at the
  // top level is expanded with the introspection exemption, so it cannot share
  // a cache with a nested spread of the same name.
  const nestedMemo = new Map<string, number>();
  const nestedExpanding = new Set<string>();
  const topMemo = new Map<string, number>();
  const topExpanding = new Set<string>();

  const stack: Frame[] = [];
  let largest = 0;

  // Drain the stack for one operation. Each frame carries its own read cursor
  // and largest child depth; a completed frame folds its result into its
  // parent (or into the operation result when the stack empties).
  const drain = (): void => {
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];

      if (frame.index >= frame.selections.length) {
        stack.pop();
        const result = frame.largest + frame.add;
        // A fragment frame's completion fills the memo for its own context —
        // the selection-set depth WITHOUT the frame's `add` — and clears the
        // cycle guard. The recursive walk did this when its call returned.
        if (frame.fragment !== undefined) {
          const memo = frame.topLevel ? topMemo : nestedMemo;
          const expanding = frame.topLevel ? topExpanding : nestedExpanding;
          memo.set(frame.fragment, frame.largest);
          expanding.delete(frame.fragment);
        }
        if (stack.length === 0) {
          if (result > largest) largest = result;
        } else {
          const parent = stack[stack.length - 1];
          if (result > parent.largest) parent.largest = result;
        }
        continue;
      }

      const selection = frame.selections[frame.index];
      frame.index += 1;

      if (selection.kind === 'Field') {
        const name = selection.name?.value;
        if (frame.topLevel && (name === '__schema' || name === '__type')) {
          // The introspection root: not counted — everything under it is skipped.
          continue;
        }
        // A field contributes 1 plus its selection set; a leaf field has an
        // empty set, which contributes 0, so one push covers both cases.
        stack.push({
          selections: selection.selectionSet?.selections ?? [],
          index: 0,
          largest: 0,
          topLevel: false,
          add: 1,
        });
      } else if (selection.kind === 'InlineFragment') {
        // An inline fragment is not itself a field — only what it selects is,
        // in the SAME context as the set that contains it.
        stack.push({
          selections: selection.selectionSet?.selections ?? [],
          index: 0,
          largest: 0,
          topLevel: frame.topLevel,
          add: 0,
        });
      } else if (selection.kind === 'FragmentSpread') {
        const name = selection.name?.value;
        if (name === undefined) continue;
        const memo = frame.topLevel ? topMemo : nestedMemo;
        const cached = memo.get(name);
        if (cached !== undefined) {
          if (cached > frame.largest) frame.largest = cached;
          continue;
        }
        const expanding = frame.topLevel ? topExpanding : nestedExpanding;
        if (expanding.has(name)) continue;
        const definition = fragments.get(name);
        if (definition === undefined) continue;
        expanding.add(name);
        stack.push({
          selections: definition.selectionSet?.selections ?? [],
          index: 0,
          largest: 0,
          topLevel: frame.topLevel,
          add: 0,
          fragment: name,
        });
      }
    }
  };

  for (const definition of document.definitions) {
    if (definition.kind === 'OperationDefinition') {
      stack.push({
        selections: definition.selectionSet?.selections ?? [],
        index: 0,
        largest: 0,
        topLevel: true,
        add: 0,
      });
      drain();
    }
  }
  return largest;
}

/**
 * Validation rule context interface (subset of GraphQL's ValidationContext).
 */
interface ValidationRuleContext {
  reportError(error: GraphqlGraphQLErrorLike): void;
}

/**
 * The visitor a validation rule hands back to `validate`.
 *
 * `Document` is optional because a disabled rule (`maxDepth <= 0`) returns an
 * empty visitor, which contributes nothing to the traversal.
 */
interface DepthLimitVisitor {
  Document?(node: GraphqlDocumentNodeLike): void;
}

/**
 * Create a validation rule that limits query depth.
 *
 * The depth of the document is computed once, at the document root, via
 * {@linkcode operationDepth}: a document over the limit is refused with a
 * single error naming both the limit and the depth reached. The traversal
 * happens here rather than per `Field` visit, because fragment expansion —
 * which a per-field walk cannot do without re-walking the document for every
 * field it sees — is what makes a fragment-chained query count the same as
 * the same query written inline.
 *
 * The return type is written out rather than inferred: this function is part of
 * the package's public API, and JSR rejects an inferred return type there
 * ("slow types") because it blocks automatic `.d.ts` generation for Node.
 *
 * @param maxDepth - Maximum allowed depth (0 to disable)
 * @param GraphQLError - The GraphQLError constructor to use for creating errors
 * @returns A validation rule function (receives context, returns visitor)
 * @throws {RangeError} If `maxDepth` is not a non-negative integer
 */
export function createDepthLimitRule(
  maxDepth: number,
  GraphQLError: new (message: string) => GraphqlGraphQLErrorLike,
): (context: ValidationRuleContext) => DepthLimitVisitor {
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0) {
    throw new RangeError(
      `createDepthLimitRule: maxDepth must be a non-negative integer, received ${String(maxDepth)}`,
    );
  }

  if (maxDepth === 0) {
    // Return a no-op rule that does nothing
    return (_context: ValidationRuleContext) => ({});
  }

  return (context: ValidationRuleContext) => ({
    Document(node: GraphqlDocumentNodeLike): void {
      const depth = operationDepth(node);
      if (depth > maxDepth) {
        context.reportError(
          new GraphQLError(
            `Query is too deep. Maximum depth is ${maxDepth}, but query has depth of ${depth}`,
          ),
        );
      }
    },
  });
}

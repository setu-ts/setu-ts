/**
 * Query breadth limiting validation rule.
 *
 * Depth and breadth are different dimensions, and `maxDepth` bounds only the
 * first. A document can be two levels deep and still ask for a hundred
 * thousand fields, because every alias is a separate field:
 *
 * ```graphql
 * query { a0: user { id } a1: user { id } ... a99999: user { id } }
 * ```
 *
 * That document has depth 2, so a `maxDepth: 5` limiter sees nothing wrong
 * with it, and the only thing standing between it and the process is the
 * request-body limit. This rule bounds the number of fields an operation would
 * resolve instead, which is a proxy for the WORK rather than for the shape.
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
 * Validation rule context interface (subset of GraphQL's ValidationContext).
 */
interface ValidationRuleContext {
  reportError(error: GraphqlGraphQLErrorLike): void;
}

/**
 * The visitor a validation rule hands back to `validate`.
 *
 * `Document` is optional because a disabled rule (`maxNodes <= 0`) returns an
 * empty visitor, which contributes nothing to the traversal.
 */
interface MaxNodesVisitor {
  Document?(node: GraphqlDocumentNodeLike): void;
}

/**
 * One selection set being evaluated, held on an explicit stack. `total` sums
 * the resolved fields of the selections seen so far; `add` is `1` for a counted
 * `Field`'s selection set (the field itself) and `0` for an operation, an
 * inline fragment, or a fragment definition. `fragment` is set when the frame
 * expands a named fragment's definition, so the memo can be filled when it
 * completes.
 */
interface Frame {
  readonly selections: readonly GraphqlSelectionNodeLike[];
  index: number;
  total: number;
  readonly add: number;
  readonly fragment?: string;
}

/**
 * Counts the fields an operation would resolve, expanding fragment spreads.
 *
 * Three properties are deliberate:
 *
 * - **A fragment spread costs its definition's fields, at every spread site.**
 *   Counting a fragment once per DEFINITION would leave the obvious evasion
 *   open — define a hundred fields once, spread it a thousand times, and a
 *   document of eleven hundred nodes drives a hundred thousand resolutions.
 * - **Expansion is memoized**, so a document nesting fragments can report a
 *   very large count in time linear in the document's own size. Without it the
 *   counter itself would be the denial of service.
 * - **A fragment re-entered while it is being expanded counts as zero.** A
 *   cycle is already rejected by graphql's own `NoFragmentCycles` rule, which
 *   runs in the same pass; the guard exists so this rule terminates on a
 *   document that has not reached that rule's report yet.
 *
 * An unresolvable spread also counts zero — `KnownFragmentNames` reports it.
 *
 * **A document's cost is its LARGEST operation, not the sum of all of them.**
 * Only one operation is ever executed — the one `operationName` selects — so
 * summing would refuse a bundled document whose selected operation is well
 * within budget, which is a false refusal rather than a bound. Taking the
 * maximum states the policy the limit actually wants: no operation in this
 * document may exceed the budget. It also matches the sibling `maxDepth`, which
 * counts each field's own ancestor path and is therefore per-operation already —
 * before this, the two limiters in one package disagreed about what a "query"
 * is, and a two-operation document that `maxDepth` served was refused here.
 *
 * The rule cannot read `operationName`: a validation rule receives the document
 * and the validation cache is keyed on query text alone. The maximum needs
 * neither, so nothing has to be threaded through the executor.
 *
 * The walk uses an explicit stack of selection sets and never calls itself,
 * directly or indirectly, so a document's size cannot overflow the call stack.
 *
 * @param document - The parsed document
 * @returns The number of fields the document's largest operation would resolve
 */
export function countResolvedFields(document: GraphqlDocumentNodeLike): number {
  const fragments = new Map<string, GraphqlDefinitionNodeLike>();
  for (const definition of document.definitions) {
    if (definition.kind === 'FragmentDefinition' && definition.name) {
      fragments.set(definition.name.value, definition);
    }
  }

  const memo = new Map<string, number>();
  const expanding = new Set<string>();

  const stack: Frame[] = [];
  let largest = 0;

  // Drain the stack for one operation. `total` accumulates the counted fields
  // of each selection set; a completed frame folds that total into its parent
  // (or into the operation result when the stack empties). A `Field` frame
  // carries `add: 1` so the field itself is counted when its selection set
  // completes, mirroring the recursive `1 + countSelections(...)`.
  const drain = (): void => {
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];

      if (frame.index >= frame.selections.length) {
        stack.pop();
        const result = frame.total + frame.add;
        // A fragment frame's completion fills the memo with the selection-set
        // sum (WITHOUT the frame's `add`) and clears the cycle guard, exactly
        // as the recursive walk did when its call returned.
        if (frame.fragment !== undefined) {
          memo.set(frame.fragment, frame.total);
          expanding.delete(frame.fragment);
        }
        if (stack.length === 0) {
          if (result > largest) largest = result;
        } else {
          stack[stack.length - 1].total += result;
        }
        continue;
      }

      const selection = frame.selections[frame.index];
      frame.index += 1;

      if (selection.kind === 'FragmentSpread') {
        const name = selection.name?.value;
        if (name === undefined) continue;
        const cached = memo.get(name);
        if (cached !== undefined) {
          frame.total += cached;
          continue;
        }
        if (expanding.has(name)) continue;
        const definition = fragments.get(name);
        if (definition === undefined) continue;
        expanding.add(name);
        stack.push({
          selections: definition.selectionSet?.selections ?? [],
          index: 0,
          total: 0,
          add: 0,
          fragment: name,
        });
      } else if (selection.kind === 'InlineFragment') {
        // An inline fragment is not itself a resolved field — only what it
        // selects is.
        stack.push({
          selections: selection.selectionSet?.selections ?? [],
          index: 0,
          total: 0,
          add: 0,
        });
      } else {
        // A Field. Its alias does not matter here: two aliases of one field
        // are two separate `Field` nodes, which is precisely the breadth this
        // rule exists to bound. The field is counted by its frame's `add`.
        stack.push({
          selections: selection.selectionSet?.selections ?? [],
          index: 0,
          total: 0,
          add: 1,
        });
      }
    }
  };

  for (const definition of document.definitions) {
    if (definition.kind === 'OperationDefinition') {
      stack.push({
        selections: definition.selectionSet?.selections ?? [],
        index: 0,
        total: 0,
        add: 0,
      });
      drain();
    }
  }
  return largest;
}

/**
 * Creates a validation rule that limits the number of fields a document
 * resolves.
 *
 * The return type is written out rather than inferred: this function is part of
 * the package's public API, and JSR rejects an inferred return type there
 * ("slow types") because it blocks automatic `.d.ts` generation for Node.
 *
 * @param maxNodes - Maximum resolved fields (0 or below disables the rule)
 * @param GraphQLError - The GraphQLError constructor used to report a refusal
 * @returns A validation rule function (receives context, returns visitor)
 */
export function createMaxNodesRule(
  maxNodes: number,
  GraphQLError: new (message: string) => GraphqlGraphQLErrorLike,
): (context: ValidationRuleContext) => MaxNodesVisitor {
  if (maxNodes <= 0) {
    // A no-op rule that contributes nothing to the traversal.
    return (_context: ValidationRuleContext) => ({});
  }

  return (context: ValidationRuleContext) => ({
    // Counted once, at the document root, rather than per `Field` visit: the
    // count needs fragment expansion, which a per-field visitor cannot do
    // without re-walking the document for every field it sees.
    Document(node: GraphqlDocumentNodeLike): void {
      const count = countResolvedFields(node);
      if (count > maxNodes) {
        context.reportError(
          new GraphQLError(
            `Query is too large. Maximum node count is ${maxNodes}, ` +
              `but its largest operation resolves ${count} fields`,
          ),
        );
      }
    },
  });
}

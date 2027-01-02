/**
 * The few shape checks every reader of an `@babel/parser` AST shares: `setu check`
 * walks the parsed config, compares parsed CLI-owned files and reads registrar
 * exports through these, so each guard is written and tested once.
 *
 * @module
 */

/** A parsed node, read without trusting more of its shape than `type`. */
export interface AstNode {
  readonly type: string;
  readonly start?: number | null;
  readonly loc?: { readonly start?: { readonly line?: number } | null } | null;
  readonly [key: string]: unknown;
}

/**
 * Whether a value is a node: an object with a string `type`.
 *
 * @param value - Any field of a parsed node
 * @returns Whether it is a node
 */
export function isNode(value: unknown): value is AstNode {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return typeof (value as { readonly type?: unknown }).type === 'string';
}

/**
 * The name of an `Identifier` node.
 *
 * @param value - Any field of a parsed node
 * @returns The name, or undefined when the value is not an identifier with a name
 */
export function identifierName(value: unknown): string | undefined {
  if (!isNode(value) || value.type !== 'Identifier') return undefined;
  return typeof value.name === 'string' ? value.name : undefined;
}

/**
 * A `StringLiteral` node with its value.
 *
 * @param value - Any field of a parsed node
 * @returns The node, or undefined when the value is not a string literal
 */
export function stringLiteral(value: unknown): (AstNode & { readonly value: string }) | undefined {
  if (!isNode(value) || value.type !== 'StringLiteral' || typeof value.value !== 'string')
    return undefined;
  return value as AstNode & { readonly value: string };
}

/**
 * The value of a `StringLiteral` node.
 *
 * @param value - Any field of a parsed node
 * @returns The string, or undefined when the value is not a string literal
 */
export function stringValue(value: unknown): string | undefined {
  return stringLiteral(value)?.value;
}

/**
 * The nodes of a list field (`body`, `specifiers`, `declarations`, …): an
 * absent or non-array field is empty, and an entry that is not a node (an
 * array hole) is skipped.
 *
 * @param value - A list field of a parsed node
 * @returns Its node entries, in order
 */
export function nodeList(value: unknown): readonly AstNode[] {
  return Array.isArray(value) ? value.filter(isNode) : [];
}

/**
 * A field of a node, or undefined when the value is not a node.
 *
 * @param value - Any field of a parsed node
 * @param key - The field to read
 * @returns The field's value
 */
export function field(value: unknown, key: string): unknown {
  return isNode(value) ? value[key] : undefined;
}

/**
 * The 1-based line a node starts on; a node without a location reads as line 1.
 *
 * @param node - A parsed node
 * @returns Its start line
 */
export function lineOf(node: AstNode): number {
  const line = node.loc?.start?.line;
  return typeof line === 'number' ? line : 1;
}

/** Whether a node is a function declaration, function expression or arrow function. */
export function isFunctionNode(node: AstNode): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

/** Wrappers that leave a value as it is: `x as T`, `x satisfies T`, `x!`, `(x)`, `<T>x`. */
export const VALUE_WRAPPERS: ReadonlySet<string> = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'ParenthesizedExpression',
]);

/**
 * The expression a type or non-null wrapper annotates, unwrapped to the
 * innermost expression.
 *
 * @param node - The node to unwrap
 * @returns The innermost expression, or `undefined` when a wrapper holds no node
 */
export function unwrapValue(node: AstNode | undefined): AstNode | undefined {
  let current = node;
  while (isNode(current) && VALUE_WRAPPERS.has(current.type)) {
    const inner = current.expression;
    if (!isNode(inner)) return undefined;
    current = inner;
  }
  return current;
}

/** Fields of a parsed node that hold no child nodes a scan reads. */
const NON_NODE_FIELDS: ReadonlySet<string> = new Set([
  'loc',
  'start',
  'end',
  'leadingComments',
  'innerComments',
  'trailingComments',
]);

/**
 * Visits `node` and every node inside it, depth-first in field order: each
 * field of each node is followed when it is a node or a list of nodes. A scan
 * that needs one shape anywhere in a file (a call, a declaration) walks with
 * this instead of hand-rolling its own recursion. A visitor that answers
 * `false` keeps the walk out of that node.
 *
 * @param node - A parsed node, a field of one, or a list field of one
 * @param visit - Called once per node, the outermost first
 * @since 0.15.0
 */
export function visitNodes(node: unknown, visit: (node: AstNode) => unknown): void {
  // A list of its own, not recursion: a long `a + b + …` nests deeper than the call stack.
  const pending: unknown[] = [node];
  while (pending.length > 0) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index -= 1) pending.push(current[index]);
      continue;
    }
    if (!isNode(current) || visit(current) === false) continue;
    const fields = Object.entries(current).filter(([key]) => !NON_NODE_FIELDS.has(key));
    for (const [, value] of fields.reverse()) pending.push(value);
  }
}

const VALUE_BEARING_TS: ReadonlySet<string> = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'TSInstantiationExpression',
  'TSParameterProperty',
  'TSModuleDeclaration',
  'TSModuleBlock',
  'TSEnumDeclaration',
  'TSEnumBody',
  'TSEnumMember',
  'TSImportEqualsDeclaration',
  'TSExternalModuleReference',
  'TSQualifiedName',
  'TSExportAssignment',
]);

/** Whether a node's whole subtree is type-level (members there are not uses). */
export function isTypeOnlyNode(node: AstNode): boolean {
  return node.type.startsWith('TS') && !VALUE_BEARING_TS.has(node.type);
}

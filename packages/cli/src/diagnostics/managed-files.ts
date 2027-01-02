/** Structural comparison for files the CLI owns and regenerates. @module */
import type { SeamSpec } from '../seams/seam-spec.ts';
import { identifierName, isNode, lineOf, nodeList, type AstNode } from './ast.ts';
import {
  loadConfigParser,
  parseFile,
  reserveConfigParseBytes,
  type ConfigParseBudget,
} from './config-ast.ts';

/** One statement present on only one side of a managed-file comparison. */
export interface ManagedStatementDifference {
  readonly side: 'disk' | 'render';
  readonly line: string;
}

/** The result of comparing one managed file with its rendered replacement. */
export type ManagedFileComparison =
  | { readonly kind: 'same'; readonly removed: readonly string[] }
  | {
      readonly kind: 'edited';
      readonly statements: readonly ManagedStatementDifference[];
      /** What a rewrite loses: see {@linkcode rewriteLosses}. */
      readonly removed: readonly string[];
    }
  | { readonly kind: 'unparsable'; readonly reason: 'too-large' | 'unclassifiable' };

/**
 * What rewriting a managed file with its render loses: each statement on disk
 * beyond the copies the render also has (so a statement only moved is kept),
 * then each comment on disk the render does not carry. Comments never make a
 * file `edited` for `setu check`, but `setu sync` names them before it drops them.
 *
 * @param comparison - The file's comparison
 * @returns The lines a rewrite removes, in source order
 */
export function rewriteLosses(comparison: ManagedFileComparison): readonly string[] {
  return comparison.kind === 'unparsable' ? [] : comparison.removed;
}

/** The units of `left` beyond the copies `right` has, by text, in source order. */
function surplus(left: readonly StatementUnit[], right: readonly StatementUnit[]): string[] {
  const available = new Map<string, number>();
  for (const unit of right) available.set(unit.key, (available.get(unit.key) ?? 0) + 1);
  const out: string[] = [];
  for (const unit of left) {
    const count = available.get(unit.key) ?? 0;
    if (count > 0) available.set(unit.key, count - 1);
    else if (unit.text.length > 0) out.push(unit.text);
  }
  return out;
}

/**
 * Each non-empty comment's trimmed value — the multiset key a comparison counts
 * — beside the comment as written (`//` or the whole block, its inner lines
 * and spacing kept), so a removed comment prints the way the file has it. An
 * empty comment has none.
 */
function commentTexts(comments: readonly AstNode[]): { value: string; source: string }[] {
  return comments.flatMap((comment) => {
    const raw = String(comment.value);
    const value = raw.trim();
    const source = comment.type === 'CommentLine' ? `//${raw}` : `/*${raw}*/`;
    return value === '' ? [] : [{ value, source }];
  });
}

interface StatementUnit {
  readonly key: string;
  readonly line: number;
  readonly text: string;
}

interface ComparedProgram {
  /** Import declarations by key, compared as a set. */
  readonly imports: ReadonlyMap<string, StatementUnit>;
  /** Every import declaration, duplicates kept, for what a rewrite loses. */
  readonly importList: readonly StatementUnit[];
  readonly ordered: readonly StatementUnit[];
}

const OMITTED = new Set([
  'start',
  'end',
  'loc',
  'range',
  'extra',
  'comments',
  'tokens',
  'errors',
  'leadingComments',
  'innerComments',
  'trailingComments',
]);

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (!isNode(value)) return value;
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    if (OMITTED.has(key)) continue;
    normalized[key] = normalize(value[key]);
  }
  if (value.type === 'ImportDeclaration' && Array.isArray(normalized.specifiers))
    normalized.specifiers = normalized.specifiers
      .map((specifier) => JSON.stringify(specifier))
      .sort()
      .map((specifier) => JSON.parse(specifier) as unknown);
  return normalized;
}

/** The source split into lines once per comparison, the way the parser counts them. */
function lineTable(source: string): readonly string[] {
  return source.split(/\r\n|\r|\n|\u2028|\u2029/);
}

/**
 * One compared unit. `scope` keeps a registrar body's statements and directives
 * apart from the module's own, so moving a statement in or out of the body is
 * an edit rather than a match.
 */
function unit(
  lines: readonly string[],
  node: AstNode,
  scope: string,
  value: unknown = node,
): StatementUnit {
  const line = lineOf(node);
  return {
    key: `${scope}\0${JSON.stringify(normalize(value))}`,
    line,
    text: (lines[line - 1] ?? '').trim(),
  };
}

/** A `const NAME = [a, b]` statement, exported or not, whose every element is a plain node. */
function listDeclaration(
  statement: AstNode,
): { readonly name: string; readonly elements: readonly AstNode[] } | undefined {
  const declaration =
    statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
  if (!isNode(declaration) || declaration.type !== 'VariableDeclaration') return undefined;
  const declarators = nodeList(declaration.declarations);
  const init = declarators[0]?.init;
  const name = identifierName(declarators[0]?.id);
  if (declarators.length !== 1 || name === undefined) return undefined;
  if (!isNode(init) || init.type !== 'ArrayExpression') return undefined;
  const elements = nodeList(init.elements);
  // A hole (`[, a]`) is no node: such a list is compared whole.
  return elements.length === (init.elements as readonly unknown[]).length
    ? { name, elements }
    : undefined;
}

/** The statement with a list's own elements left out. */
function withoutElements(value: unknown, elements: ReadonlySet<unknown>): unknown {
  if (Array.isArray(value))
    return value
      .filter((entry) => !elements.has(entry))
      .map((entry) => withoutElements(entry, elements));
  if (!isNode(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      OMITTED.has(key) ? entry : withoutElements(entry, elements),
    ]),
  );
}

/** Whether a node is a function with a `{ … }` body. An arrow's expression is compared whole. */
function hasBlockBody(node: AstNode): node is AstNode & { readonly body: AstNode } {
  return /Function|Method$/.test(node.type) && isNode(node.body)
    ? node.body.type === 'BlockStatement'
    : false;
}

/** The functions in a value, outermost only, in source order. */
function outermostFunctions(value: unknown): readonly (AstNode & { readonly body: AstNode })[] {
  if (Array.isArray(value)) return value.flatMap(outermostFunctions);
  if (!isNode(value)) return [];
  if (hasBlockBody(value)) return [value];
  return Object.entries(value).flatMap(([key, entry]) =>
    OMITTED.has(key) ? [] : outermostFunctions(entry),
  );
}

/** The value with the bodies of its outermost functions emptied. */
function withoutBodies(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutBodies);
  if (!isNode(value)) return value;
  if (hasBlockBody(value))
    return { ...value, body: { type: 'BlockStatement', body: [], directives: [] } };
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      OMITTED.has(key) ? entry : withoutBodies(entry),
    ]),
  );
}

/**
 * A statement without the bodies of its functions, then each line of those
 * bodies, so that only the lines that differ are named.
 */
function statementUnits(
  lines: readonly string[],
  statement: AstNode,
  scope: string,
): StatementUnit[] {
  const named = new Map<string, number>();
  return [
    unit(lines, statement, scope, withoutBodies(statement)),
    ...outermostFunctions(statement).flatMap((fn, index) => {
      const given = identifierName(fn.id) ?? identifierName(fn.key) ?? String(index);
      // A getter and its setter share a name, and so can methods of nested objects.
      const own = fn.kind === 'get' || fn.kind === 'set' ? `${fn.kind} ${given}` : given;
      const earlier = named.get(own) ?? 0;
      named.set(own, earlier + 1);
      const name = earlier === 0 ? own : `${own}#${earlier}`;
      return [...nodeList(fn.body.directives), ...nodeList(fn.body.body)].flatMap((inner) =>
        statementUnits(lines, inner, `${scope}/${name}`),
      );
    }),
  ];
}

function compareProgram(program: AstNode, source: string): ComparedProgram {
  const lines = lineTable(source);
  const imports = new Map<string, StatementUnit>();
  const importList: StatementUnit[] = [];
  // A directive prologue (`'use strict'`, `'use client'`) is a statement a rewrite can drop.
  const ordered: StatementUnit[] = nodeList(program.directives).map((directive) =>
    unit(lines, directive, 'module'),
  );
  for (const statement of nodeList(program.body)) {
    if (statement.type === 'ImportDeclaration') {
      const imported = unit(lines, statement, 'module');
      imports.set(imported.key, imported);
      importList.push(imported);
      continue;
    }
    // Entry by entry, so adding one to a generated list does not read as the list being removed.
    const list = listDeclaration(statement);
    if (list === undefined) ordered.push(...statementUnits(lines, statement, 'module'));
    else {
      const elements = new Set(list.elements);
      ordered.push(unit(lines, statement, 'module', withoutElements(statement, elements)));
      for (const element of list.elements) ordered.push(unit(lines, element, `list:${list.name}`));
    }
  }
  return { imports, importList, ordered };
}

function extras(
  units: readonly StatementUnit[],
  otherCounts: ReadonlyMap<string, number>,
): StatementUnit[] {
  const seen = new Map<string, number>();
  return units.filter((entry) => {
    const index = seen.get(entry.key) ?? 0;
    seen.set(entry.key, index + 1);
    return index >= (otherCounts.get(entry.key) ?? 0);
  });
}

function counts(units: readonly StatementUnit[]): Map<string, number> {
  const result = new Map<string, number>();
  for (const entry of units) result.set(entry.key, (result.get(entry.key) ?? 0) + 1);
  return result;
}

function orderedDifferences(
  actual: readonly StatementUnit[],
  expected: readonly StatementUnit[],
): ManagedStatementDifference[] {
  const expectedByKey = new Map<
    string,
    { readonly unit: StatementUnit; readonly index: number }[]
  >();
  for (const [index, entry] of expected.entries()) {
    const list = expectedByKey.get(entry.key) ?? [];
    list.push({ unit: entry, index });
    expectedByKey.set(entry.key, list);
  }
  const seen = new Map<string, number>();
  const actualByExpected = new Map<number, StatementUnit>();
  const pairs: { readonly actual: StatementUnit; readonly expected: number }[] = [];
  for (const entry of actual) {
    const occurrence = seen.get(entry.key) ?? 0;
    seen.set(entry.key, occurrence + 1);
    const match = expectedByKey.get(entry.key)?.[occurrence];
    if (match === undefined) continue;
    pairs.push({ actual: entry, expected: match.index });
    actualByExpected.set(match.index, entry);
  }
  const differences: ManagedStatementDifference[] = [
    ...extras(actual, counts(expected)).map((entry) => ({
      side: 'disk' as const,
      line: entry.text,
    })),
    ...extras(expected, counts(actual)).map((entry) => ({
      side: 'render' as const,
      line: entry.text,
    })),
  ];
  let greatestExpected = -1;
  for (const pair of pairs) {
    if (pair.expected < greatestExpected) {
      const previous = actualByExpected.get(greatestExpected);
      if (previous !== undefined) differences.push({ side: 'render', line: previous.text });
      differences.push({ side: 'disk', line: pair.actual.text });
    } else greatestExpected = pair.expected;
  }
  return differences;
}

/**
 * Compares two managed sources by parsed statement structure.
 *
 * @param actual - The existing on-disk source
 * @param expected - The renderer's replacement source
 * @param budget - The diagnosis-wide parser budget
 * @param pathOnTimeout - The path to name when either parse times out
 * @returns Same, edited statement lines, or an unparsable/budget result
 */
export async function compareManagedFiles(
  actual: string,
  expected: string,
  budget: ConfigParseBudget,
  pathOnTimeout?: string,
): Promise<ManagedFileComparison> {
  // Windows line ends in a checkout are not an edit.
  actual = actual.replaceAll('\r\n', '\n');
  // Both inputs are charged together, or neither: a refusal leaves the budget as it was.
  if (!reserveConfigParseBytes(budget, `${actual}${expected}`))
    return { kind: 'unparsable', reason: 'too-large' };
  const parser = await loadConfigParser();
  const actualFile = parseFile(parser, actual, false, pathOnTimeout);
  const expectedFile = parseFile(parser, expected, false, pathOnTimeout);
  if (actualFile === undefined || expectedFile === undefined)
    return { kind: 'unparsable', reason: 'unclassifiable' };
  let left: ComparedProgram;
  let right: ComparedProgram;
  try {
    left = compareProgram(actualFile.program, actual);
    right = compareProgram(expectedFile.program, expected);
  } catch (error) {
    // The walk recurses as deep as the AST: a chain the parser accepts can
    // still overflow it, and that file is as unparsable as one Babel refuses.
    if (error instanceof RangeError) return { kind: 'unparsable', reason: 'unclassifiable' };
    throw error;
  }
  const statements: ManagedStatementDifference[] = [
    ...[...left.imports]
      .filter(([key]) => !right.imports.has(key))
      .map(([, entry]) => ({ side: 'disk' as const, line: entry.text })),
    ...[...right.imports]
      .filter(([key]) => !left.imports.has(key))
      .map(([, entry]) => ({ side: 'render' as const, line: entry.text })),
    ...orderedDifferences(left.ordered, right.ordered),
  ];
  const unique = [
    ...new Map(statements.map((entry) => [`${entry.side}\0${entry.line}`, entry])).values(),
  ].filter((entry) => entry.line.length > 0);
  const renderedComments = new Map<string, number>();
  for (const { value } of commentTexts(expectedFile.comments))
    renderedComments.set(value, (renderedComments.get(value) ?? 0) + 1);
  const removed = [
    ...surplus([...left.importList, ...left.ordered], [...right.importList, ...right.ordered]),
    ...commentTexts(actualFile.comments)
      .filter(({ value }) => {
        const count = renderedComments.get(value) ?? 0;
        renderedComments.set(value, count - 1);
        return count <= 0;
      })
      .map(({ source }) => source),
  ];
  return unique.length === 0
    ? { kind: 'same', removed }
    : { kind: 'edited', statements: unique, removed };
}

/** Barrel paths sync must leave alone because their artifact evidence is unsafe or incomplete. */
export function heldSeamBarrels(
  specs: readonly SeamSpec[],
  issues: readonly { readonly path: string; readonly reason: string }[],
): ReadonlySet<string> {
  return new Set(
    specs
      .filter((spec) =>
        issues.some(({ path, reason }) =>
          // `link-refused` sits with the directory reasons on purpose: the walk
          // refuses a link without saying whether it named a file or a
          // directory, so every family relation holds — an artifact file, the
          // barrel itself, or a linked subdirectory whose contents are unknown.
          // `unsafe-name` holds the same way: the walk refused a path the
          // writer refuses on every platform, so the directory's contents are
          // as unknown as behind a refused link.
          [
            'unsafe-directory',
            'depth-limit',
            'unreadable-directory',
            'link-refused',
            'unsafe-name',
          ].includes(reason)
            ? path === spec.dir ||
              spec.dir.startsWith(`${path}/`) ||
              path.startsWith(`${spec.dir}/`)
            : // A file-level reason holds the family when the file is one of
              // its artifacts — or when the file IS the barrel itself, which
              // the family scan refuses before reading (a link that leaves
              // the project) and which sync cannot compare or rewrite.
              path === spec.barrel ||
              (path.startsWith(`${spec.dir}/`) && path.endsWith(spec.suffix)),
        ),
      )
      .map((spec) => spec.barrel),
  );
}

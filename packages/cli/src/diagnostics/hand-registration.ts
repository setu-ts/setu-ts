/**
 * The fail-safe hand-registration decision behind setu.E005.
 *
 * The rule excludes only mentions the parser proves cannot name an artifact at
 * run time: comments, import declarations, plain keys of an object literal, and
 * these type positions — type annotations, type arguments and parameters, type
 * aliases, interfaces, and the type operand of `as`, `satisfies` and `<T>`.
 * Every other mention counts, strings included: a string can read an artifact
 * from any object that holds it (`registry['AuditPlugin']`). A shape this walk
 * does not know is therefore counted, so the worst outcome is a false E005 —
 * never a generated barrel registering an artifact a developer already
 * registers.
 *
 * @module
 */
import type { AstNode } from './ast.ts';
import { identifierName, isNode, nodeList, stringLiteral } from './ast.ts';
import type { ParsedFile } from './config-ast.ts';

/** A half-open `[start, end)` range of offsets in the parsed source string. */
interface Span {
  readonly start: number;
  readonly end: number;
}

/** A node whose whole subtree cannot contain a hand registration. */
const EXCLUDED_SUBTREES = new Set([
  'TSTypeAnnotation',
  'TSTypeParameterInstantiation',
  'TSTypeParameterDeclaration',
  'TSTypeAliasDeclaration',
  'TSInterfaceDeclaration',
]);

/** Assertion node types whose `typeAnnotation` child is a type-only operand. */
const TYPE_ASSERTION_PARENTS = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
]);

/**
 * Replaces every character inside the comments with a space, keeping line
 * terminators so offsets and line numbers do not move.
 *
 * @param source - The module's source text
 * @param comments - The parsed comment nodes, whose `[start, end)` ranges are blanked
 * @returns The source with comment ranges blanked, of the same length
 */
export function blankComments(source: string, comments: readonly AstNode[]): string {
  let result = '';
  let cursor = 0;
  for (const comment of comments) {
    const start = comment.start;
    const end = comment.end;
    if (typeof start !== 'number' || typeof end !== 'number') continue;
    if (start < cursor || end < start || start > source.length) continue;
    const clampedEnd = Math.min(end, source.length);
    result += source.slice(cursor, start);
    result += source.slice(start, clampedEnd).replace(/[^\r\n\u2028\u2029]/g, ' ');
    cursor = clampedEnd;
  }
  return result + source.slice(cursor);
}

/**
 * What one walk of one config proves, reused for every artifact symbol.
 *
 * `text` is the text to match: the raw source, or the comment-blanked source
 * when the config loads a module with `import()`. `spans` are the excluded
 * `[start, end)` ranges, sorted by start and merged, and empty when the config
 * falls back to a text match. `aliases` maps a value-imported name to the local
 * names it is bound to.
 */
export interface RegistrationFacts {
  readonly text: string;
  readonly spans: readonly Span[];
  readonly aliases: ReadonlyMap<string, readonly string[]>;
}

/**
 * Reports whether an offset lies inside one of the sorted, merged spans.
 *
 * @param spans - Excluded spans, sorted by start, not overlapping
 * @param offset - The offset of an occurrence
 * @returns True when a span covers the offset
 */
function insideSpan(spans: readonly Span[], offset: number): boolean {
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const span = spans[middle]!;
    if (offset < span.start) high = middle - 1;
    else if (offset >= span.end) low = middle + 1;
    else return true;
  }
  return false;
}

/**
 * Reports whether a name occurs as a whole identifier outside the spans.
 *
 * `$` is part of an identifier, so the boundaries are explicit rather than
 * regex word boundaries, and the name is escaped before it enters the pattern.
 *
 * @param text - The text to scan
 * @param name - The identifier or imported local name to look for
 * @param spans - The excluded spans, sorted and merged
 * @returns True when an occurrence lies outside every span
 */
function mentionsOutside(text: string, name: string, spans: readonly Span[]): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, 'g');
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text))
    if (!insideSpan(spans, match.index)) return true;
  return false;
}

function spanOf(node: AstNode): Span | undefined {
  const start = node.start;
  const end = node.end;
  return typeof start === 'number' && typeof end === 'number' && end >= start
    ? { start, end }
    : undefined;
}

/**
 * Sorts spans by start and merges overlapping or touching ones.
 *
 * @param spans - Spans in any order
 * @returns Sorted spans with no overlap
 */
function mergeSpans(spans: readonly Span[]): Span[] {
  const merged: Span[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.start <= last.end)
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, span.end) };
    else merged.push(span);
  }
  return merged;
}

/**
 * Records the value-import aliases of one import declaration.
 *
 * The imported name may be an identifier or an arbitrary module-namespace
 * string. A plain import binds the same name, so it is not an alias.
 *
 * @param declaration - The import declaration being walked
 * @param aliases - Imported name to local names, filled in place
 */
function recordAliases(declaration: AstNode, aliases: Map<string, string[]>): void {
  if (declaration.importKind === 'type') return;
  for (const entry of nodeList(declaration.specifiers)) {
    const imported = identifierName(entry.imported) ?? stringLiteral(entry.imported)?.value;
    const local = identifierName(entry.local);
    if (
      entry.type !== 'ImportSpecifier' ||
      entry.importKind === 'type' ||
      imported === undefined ||
      local === undefined ||
      local === imported
    )
      continue;
    const locals = aliases.get(imported) ?? [];
    locals.push(local);
    aliases.set(imported, locals);
  }
}

/** One pending node of the walk, with the parent field it was reached through. */
interface WalkEntry {
  readonly value: unknown;
  readonly parent: AstNode | undefined;
  readonly key: string | undefined;
}

/**
 * Walks one parsed program once, without recursion, so a deeply nested config
 * cannot overflow the call stack.
 *
 * @param program - The parsed program
 * @returns The excluded spans, the aliases, and whether `import()` occurs
 */
function walkProgram(program: AstNode): {
  readonly spans: Span[];
  readonly aliases: Map<string, string[]>;
  readonly dynamicImport: boolean;
} {
  const spans: Span[] = [];
  const aliases = new Map<string, string[]>();
  let dynamicImport = false;
  const exclude = (node: AstNode): void => {
    const span = spanOf(node);
    if (span !== undefined) spans.push(span);
  };
  const pending: WalkEntry[] = [{ value: program, parent: undefined, key: undefined }];
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const { value, parent, key } = entry;
    if (Array.isArray(value)) {
      for (const item of value) pending.push({ value: item, parent, key });
      continue;
    }
    if (!isNode(value)) continue;

    // Both Babel shapes name a dynamic import. Its imports cannot be followed, so
    // the caller falls back to the comment-blinded text rule.
    if (
      value.type === 'ImportExpression' ||
      (value.type === 'CallExpression' && isNode(value.callee) && value.callee.type === 'Import')
    )
      dynamicImport = true;

    if (value.type === 'ImportDeclaration') {
      recordAliases(value, aliases);
      exclude(value);
      continue;
    }

    if (
      (value.type === 'ObjectProperty' || value.type === 'ObjectMethod') &&
      parent?.type === 'ObjectExpression' &&
      value.computed !== true &&
      value.shorthand !== true &&
      isNode(value.key)
    )
      exclude(value.key);

    if (
      (parent !== undefined &&
        TYPE_ASSERTION_PARENTS.has(parent.type) &&
        key === 'typeAnnotation') ||
      EXCLUDED_SUBTREES.has(value.type)
    ) {
      exclude(value);
      continue;
    }

    for (const [field, child] of Object.entries(value))
      pending.push({ value: child, parent: value, key: field });
  }
  return { spans, aliases, dynamicImport };
}

/**
 * Proves, once per parsed config, which mentions cannot be a registration.
 *
 * A config that does not parse is matched as raw text, and one that loads a
 * module with `import()` as text with its comments blanked: neither excludes
 * anything else.
 *
 * @param source - The config's exact source text
 * @param parsed - The parsed program and comments, or `undefined` when it does not parse
 * @returns The facts every symbol is decided from
 */
export function registrationFacts(
  source: string,
  parsed: ParsedFile | undefined,
): RegistrationFacts {
  if (parsed === undefined) return { text: source, spans: [], aliases: new Map() };
  const walk = walkProgram(parsed.program);
  if (walk.dynamicImport)
    return { text: blankComments(source, parsed.comments), spans: [], aliases: new Map() };
  const comments = parsed.comments.flatMap((comment) => {
    const span = spanOf(comment);
    return span === undefined ? [] : [span];
  });
  return { text: source, spans: mergeSpans([...comments, ...walk.spans]), aliases: walk.aliases };
}

/**
 * Reports whether the facts show a hand registration of one artifact symbol.
 *
 * @param facts - The facts from {@linkcode registrationFacts}
 * @param symbol - The artifact's exported symbol
 * @returns True when the config may register the artifact by hand
 */
export function registersIn(facts: RegistrationFacts, symbol: string): boolean {
  if (mentionsOutside(facts.text, symbol, facts.spans)) return true;
  // A value import can bind the artifact under another local name. Its local
  // use is the registration; the import declaration itself never counts.
  return (facts.aliases.get(symbol) ?? []).some((local) =>
    mentionsOutside(facts.text, local, facts.spans),
  );
}

/**
 * Reports whether a parsed config registers an artifact by hand.
 *
 * @param source - The config's exact source text
 * @param parsed - The parsed program and comments, or `undefined` when it does not parse
 * @param symbol - The artifact's exported symbol
 * @returns True when the config may register the artifact by hand
 * @example
 * ```typescript
 * const parsed = parseFile(await loadConfigParser(), source);
 * if (registersByHand(source, parsed, 'AuditPlugin')) skipFromBarrel('audit');
 * ```
 */
export function registersByHand(
  source: string,
  parsed: ParsedFile | undefined,
  symbol: string,
): boolean {
  return registersIn(registrationFacts(source, parsed), symbol);
}

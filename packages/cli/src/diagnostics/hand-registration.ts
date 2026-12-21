/**
 * The fail-safe hand-registration decision behind setu.E005.
 *
 * The rule excludes only mentions the parser proves cannot register an artifact:
 * comments, string and template text, whole imports, type-only syntax, and plain
 * object keys. Every other mention counts. A shape this walk does not know is
 * therefore counted, so the worst outcome is a false E005 — never a generated
 * barrel registering an artifact a developer already registers.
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

/** The field through which an assertion names its type-only operand. */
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
 * Reports whether a name occurs as a whole identifier outside the spans.
 *
 * `$` is part of an identifier, so the boundaries are explicit rather than
 * regex word boundaries, and the name is escaped before it enters the pattern.
 *
 * @param source - The source text to scan
 * @param name - The identifier or imported local name to look for
 * @param excluded - The proven-harmless `[start, end)` spans
 * @returns True when an occurrence lies outside every span
 */
function mentionsOutside(source: string, name: string, excluded: readonly Span[]): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, 'g');
  let match: RegExpExecArray | null = pattern.exec(source);
  while (match !== null) {
    const start = match.index;
    if (!excluded.some((span) => start >= span.start && start < span.end)) return true;
    match = pattern.exec(source);
  }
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
 * Reads the local name of a value `ImportSpecifier` that renames `symbol`.
 *
 * The imported name may be an identifier or an arbitrary module-namespace
 * string. A plain import binds the same name, so it is not an alias.
 *
 * @param declaration - The import declaration being walked
 * @param symbol - The artifact's exported symbol
 * @returns The renamed local names, in source order
 */
function aliasesOfSymbol(declaration: AstNode, symbol: string): readonly string[] {
  if (declaration.type !== 'ImportDeclaration' || declaration.importKind === 'type') return [];
  const aliases: string[] = [];
  for (const entry of nodeList(declaration.specifiers)) {
    const imported = identifierName(entry.imported) ?? stringLiteral(entry.imported)?.value;
    const local = identifierName(entry.local);
    if (
      entry.type === 'ImportSpecifier' &&
      entry.importKind !== 'type' &&
      imported === symbol &&
      local !== undefined &&
      local !== symbol
    )
      aliases.push(local);
  }
  return aliases;
}

/** Mutable facts gathered by one linear walk of one parsed program. */
interface RegistrationWalk {
  readonly excluded: Span[];
  readonly aliases: Set<string>;
  readonly symbol: string;
  dynamicImport: boolean;
}

function walkValue(
  value: unknown,
  parent: AstNode | undefined,
  key: string | undefined,
  state: RegistrationWalk,
): void {
  if (Array.isArray(value)) {
    for (const entry of value) walkValue(entry, parent, key, state);
    return;
  }
  if (!isNode(value)) return;

  // Both Babel shapes name a dynamic import. Its imports cannot be followed, so
  // the caller falls back to the comment-blinded text rule.
  if (
    value.type === 'ImportExpression' ||
    (value.type === 'CallExpression' && isNode(value.callee) && value.callee.type === 'Import')
  )
    state.dynamicImport = true;

  if (value.type === 'ImportDeclaration')
    for (const local of aliasesOfSymbol(value, state.symbol)) state.aliases.add(local);

  if (
    (value.type === 'ObjectProperty' || value.type === 'ObjectMethod') &&
    parent?.type === 'ObjectExpression' &&
    value.computed !== true &&
    value.shorthand !== true &&
    isNode(value.key)
  ) {
    const span = spanOf(value.key);
    if (span !== undefined) state.excluded.push(span);
  }

  if (parent !== undefined && TYPE_ASSERTION_PARENTS.has(parent.type) && key === 'typeAnnotation') {
    const span = spanOf(value);
    if (span !== undefined) state.excluded.push(span);
    return;
  }

  if (value.type === 'StringLiteral' || value.type === 'TemplateElement') {
    const span = spanOf(value);
    if (span !== undefined) state.excluded.push(span);
    return;
  }

  if (EXCLUDED_SUBTREES.has(value.type) || value.type === 'ImportDeclaration') {
    const span = spanOf(value);
    if (span !== undefined) state.excluded.push(span);
    return;
  }

  for (const [field, child] of Object.entries(value)) walkValue(child, value, field, state);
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
  if (parsed === undefined) return mentionsOutside(source, symbol, []);
  const walk: RegistrationWalk = {
    excluded: [],
    aliases: new Set(),
    symbol,
    dynamicImport: false,
  };
  walkValue(parsed.program, undefined, undefined, walk);
  // Only comments are dropped here: a module loaded by `import()` can be read by
  // a string key (`mod['AuditPlugin']`), so strings and keys keep counting.
  if (walk.dynamicImport)
    return mentionsOutside(blankComments(source, parsed.comments), symbol, []);

  const excluded = [
    ...parsed.comments.flatMap((comment) => {
      const span = spanOf(comment);
      return span === undefined ? [] : [span];
    }),
    ...walk.excluded,
  ];
  if (mentionsOutside(source, symbol, excluded)) return true;

  // A value import can bind the artifact under another local name. Its local
  // use is the registration; the import declaration itself never counts.
  return [...walk.aliases].some((local) => mentionsOutside(source, local, excluded));
}

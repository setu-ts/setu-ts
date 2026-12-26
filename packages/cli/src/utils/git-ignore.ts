/**
 * Git's ignore rules, read the way Git reads them: the last rule that matches a
 * path decides, and nothing below an ignored folder can be brought back.
 *
 * @module
 */

/** One piece of a pattern: a `*`, or a test for one character. */
type Piece = 'star' | ((char: string) => boolean);

/** The named sets a bracket expression may hold, `[[:alpha:]]`. */
const NAMED_SETS: ReadonlyMap<string, RegExp> = new Map([
  ['alnum', /[a-z0-9]/i],
  ['alpha', /[a-z]/i],
  ['blank', /[ \t]/],
  ['cntrl', /[^ -\uffff]|\x7f/],
  ['digit', /[0-9]/],
  ['graph', /[!-~]/],
  ['lower', /[a-z]/],
  ['print', /[ -~]/],
  ['punct', /[!-/:-@[-`{-~]/],
  ['space', /[\t-\r ]/],
  ['upper', /[A-Z]/],
  ['xdigit', /[0-9a-f]/i],
]);

/** Reads the bracket expression at `start`, and where it ends; `undefined` when Git refuses it. */
function readSet(
  pattern: string,
  start: number,
): { readonly piece: Piece; readonly end: number } | undefined {
  let at = start + 1;
  const negated = pattern[at] === '!' || pattern[at] === '^';
  if (negated) at++;
  const tests: ((char: string) => boolean)[] = [];
  // Up to here no `[:` starts a name, so a run of them is searched once.
  let unnamedBefore = 0;
  // A `]` that comes first is a member of the set, not its end.
  for (let first = true; first || pattern[at] !== ']'; first = false) {
    if (at >= pattern.length) return undefined;
    if (at >= unnamedBefore && pattern.startsWith('[:', at)) {
      const close = pattern.indexOf(']', at + 2);
      if (close < 0) return undefined;
      // Without its second colon it is no name, and `[` is a member like any other.
      if (close > at + 2 && pattern[close - 1] === ':') {
        const named = NAMED_SETS.get(pattern.slice(at + 2, close - 1));
        if (named === undefined) return undefined;
        tests.push((char) => named.test(char));
        at = close + 1;
        continue;
      }
      unnamedBefore = close;
    }
    if (pattern[at] === '\\') at++;
    const low = pattern[at];
    if (low === undefined) return undefined;
    at++;
    if (pattern[at] === '-' && pattern[at + 1] !== undefined && pattern[at + 1] !== ']') {
      at += pattern[at + 1] === '\\' ? 2 : 1;
      const high = pattern[at];
      if (high === undefined) return undefined;
      at++;
      // Git tries the first character by itself, so a reversed range still holds it.
      tests.push((char) => char === low || (char >= low && char <= high));
    } else tests.push((char) => char === low);
  }
  return { piece: (char) => tests.some((test) => test(char)) !== negated, end: at };
}

/** Splits a pattern into the pieces of each path segment; `undefined` when it matches nothing. */
function segmentsOf(pattern: string): readonly (readonly Piece[])[] | undefined {
  const segments: Piece[][] = [[]];
  for (let at = 0; at < pattern.length; at++) {
    const char = pattern[at]!;
    const segment = segments.at(-1)!;
    if (char === '/' || (char === '\\' && pattern[at + 1] === '/')) {
      segments.push([]);
      if (char === '\\') at++;
    } else if (char === '*') segment.push('star');
    else if (char === '?') segment.push(() => true);
    else if (char === '[') {
      const set = readSet(pattern, at);
      if (set === undefined) return undefined;
      segment.push(set.piece);
      at = set.end;
    } else {
      if (char === '\\') at++;
      const literal = pattern[at];
      // A lone backslash at the end matches nothing.
      if (literal === undefined) return undefined;
      segment.push((found) => found === literal);
    }
  }
  return segments;
}

/**
 * Matches a list with wildcards against a list of items. Only the last wildcard is
 * ever widened, so the work is bounded by the two lengths multiplied, whatever the
 * file holds.
 */
function matchesList<P, T>(
  pattern: readonly P[],
  items: ArrayLike<T>,
  isWildcard: (piece: P) => boolean,
  matches: (piece: P, item: T) => boolean,
): boolean {
  let at = 0;
  let wildcard = -1;
  let resume = 0;
  for (let item = 0; item < items.length;) {
    if (at < pattern.length && isWildcard(pattern[at]!)) {
      wildcard = at++;
      resume = item;
    } else if (at < pattern.length && matches(pattern[at]!, items[item]!)) {
      at++;
      item++;
    } else if (wildcard >= 0) {
      at = wildcard + 1;
      item = ++resume;
    } else return false;
  }
  while (at < pattern.length && isWildcard(pattern[at]!)) at++;
  return at === pattern.length;
}

const isStar = (piece: Piece): boolean => piece === 'star';

/** A segment of two stars or more, which stands for any number of folders. */
const isAnyDepth = (segment: readonly Piece[]): boolean =>
  segment.length > 1 && segment.every(isStar);

/** Whether a pattern matches a path. */
function patternMatches(pattern: string, path: string): boolean {
  const segments = segmentsOf(pattern);
  if (segments === undefined) return false;
  const matchesSegment = (segment: readonly Piece[], name: string): boolean =>
    matchesList(segment, name, isStar, (piece, char) => piece !== 'star' && piece(char));
  const names = path.split('/');
  // At the end it stands for what a folder holds, so for one name at least.
  const inside = segments.length > 1 && isAnyDepth(segments.at(-1)!);
  return matchesList(
    inside ? [...segments, ['star'] satisfies Piece[]] : segments,
    names,
    isAnyDepth,
    matchesSegment,
  );
}

/** Whether one rule matches a path, whichever way it then decides. */
function ruleMatches(rule: string, path: string, directory: boolean): boolean {
  const pattern = rule.replace(/^!/, '');
  if (pattern.endsWith('/') && !directory) return false;
  const bare = pattern.replace(/\/$/, '');
  if (bare === '') return false;
  // A slash before the end anchors the pattern; without one it matches a name at any depth.
  const subject = bare.includes('/') ? path : path.slice(path.lastIndexOf('/') + 1);
  return patternMatches(bare.replace(/^\//, ''), subject);
}

/** Drops the spaces that end a line, but the one a backslash keeps. */
function withoutTrailingSpaces(line: string): string {
  let end = line.length;
  while (line[end - 1] === ' ') end--;
  let slashes = 0;
  while (line[end - 1 - slashes] === '\\') slashes++;
  return line.slice(0, slashes % 2 === 1 ? end + 1 : end);
}

/**
 * The rules of an ignore file, without comments and blank lines.
 *
 * @param text - The file's contents
 * @returns Its rules, in order
 * @since 0.15.0
 */
export function ignoreRulesOf(text: string): readonly string[] {
  return text
    .replace(/^\uFEFF/, '')
    .split('\n')
    .map((line) => withoutTrailingSpaces(line.replace(/\r$/, '')))
    .filter((line) => line !== '' && !line.startsWith('#'));
}

/**
 * The rule that decides for a path when none of its folders is ignored.
 *
 * @param rules - The rules, in order
 * @param path - The path, relative to the ignore file's folder
 * @param directory - Whether the path is a folder
 * @returns The last rule that matches, an exception included, or `undefined`
 * @since 0.15.0
 */
export function decidingRule(
  rules: readonly string[],
  path: string,
  directory = false,
): string | undefined {
  return rules.findLast((rule) => ruleMatches(rule, path, directory));
}

/**
 * The rule that makes Git ignore a folder, or a folder above it.
 *
 * @param rules - The rules, in order
 * @param folder - The folder, relative to the ignore file's
 * @returns The rule, or `undefined` when Git reads the folder
 * @since 0.15.0
 */
export function ruleHidingFolder(rules: readonly string[], folder: string): string | undefined {
  const parts = folder.split('/');
  for (let depth = 1; depth <= parts.length; depth++) {
    const rule = decidingRule(rules, parts.slice(0, depth).join('/'), true);
    if (rule !== undefined && !rule.startsWith('!')) return rule;
  }
  return undefined;
}

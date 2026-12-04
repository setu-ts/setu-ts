/**
 * Finds the module specifiers a TypeScript source imports, with their exact spans.
 *
 * `setu g module --adopt-controllers` moves files and must rewrite every relative
 * import that points into or out of them. An import it misses breaks the project
 * and an edit it misplaces corrupts a file, so the reader is two independent
 * readers that must agree:
 *
 * 1. A small lexer that walks comments, strings, template literals (nested
 *    `${…}` included) and regular expressions, and reports the span of every
 *    specifier after `from` or a bare `import`, plus every `import(…)` and
 *    `require(…)` call.
 * 2. esbuild, which parses the file properly but reports neither positions nor
 *    `import type` declarations (it erases them). With `verbatimModuleSyntax`
 *    it keeps every other import.
 *
 * The lexer's non-type static specifiers must equal esbuild's import records as
 * a multiset, and its dynamic imports must match esbuild's. Any disagreement, a
 * relative `require`, or an `import(…)` whose argument is not a plain string
 * makes the file unclassifiable, and the caller refuses the whole operation.
 *
 * @module
 */
import { build } from 'esbuild';

/** One specifier string literal, located in the source. */
export interface ISpecifierSpan {
  /** Offset of the opening quote. */
  readonly start: number;
  /** Offset just past the closing quote. */
  readonly end: number;
  /** The specifier text between the quotes. */
  readonly value: string;
  /** `import type` / `export type`: erased at runtime but still type-checked. */
  readonly typeOnly: boolean;
  /** A static declaration or an `import('…')` call. */
  readonly kind: 'static' | 'dynamic';
  /** Whether a static declaration imports bindings or only re-exports names. */
  readonly declarationKind?: 'import' | 'export';
  /** Static import declaration and its local bindings; absent for re-exports and dynamic loads. */
  readonly declaration?: {
    readonly start: number;
    readonly end: number;
    readonly bindings: readonly string[];
    /** Value imports whose exported and local names are the same. */
    readonly named: readonly string[];
    /** Every runtime value import as its exported name and local binding. */
    readonly valuePairs: readonly (readonly [string, string])[];
    /** The runtime namespace bindings (`import * as name`). */
    readonly namespaces: readonly string[];
  };
}

/**
 * One `import.meta.glob(…)` call, read from tokens (M130): its literal
 * patterns and its literal `base` option, if any.
 */
export interface IGlobCall {
  /** Offset of the `import` keyword. */
  readonly start: number;
  /** The patterns, in order, including `!` exclusions. */
  readonly patterns: readonly string[];
  /** The literal `base` option, when the call has one. */
  readonly base?: string;
}

/** The lexer's reading of one file. */
export type LexedImports =
  | {
      readonly kind: 'ok';
      readonly spans: readonly ISpecifierSpan[];
      /**
       * Every `import.meta.glob` call, or `unreadable` when one is not a call
       * of literal patterns with an options object of literal keys (a spread,
       * a computed key, a non-literal `base`, or the function used as a value).
       * Kept apart from `kind` so a glob never changes how the file's imports
       * classify for other checks.
       */
      readonly globs: readonly IGlobCall[] | 'unreadable';
    }
  | { readonly kind: 'unclassifiable'; readonly reason: string };

interface IToken {
  readonly kind: 'word' | 'string' | 'template' | 'punct' | 'regex' | 'number';
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** Words after which a `/` begins a regular expression rather than a division. */
const REGEX_AFTER_WORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);

/**
 * Splits source into tokens, skipping comments and whitespace.
 *
 * @param source - TypeScript source
 * @returns The tokens, or undefined when a literal or comment is unterminated
 */
function tokenize(source: string): readonly IToken[] | undefined {
  const tokens: IToken[] = [];
  // Brace depths at which an open template literal resumes after `${ … }`.
  const templates: number[] = [];
  let depth = 0;
  let at = 0;
  const regexAllowed = (): boolean => {
    const last = tokens.at(-1);
    if (last === undefined) return true;
    if (last.kind === 'word') return REGEX_AFTER_WORDS.has(last.text);
    // `</` closes a JSX element; `)`, `]` and `}` end a value.
    if (last.kind === 'punct') return ![')', ']', '}', '<'].includes(last.text);
    return false;
  };
  // Reads a template literal's text from `from` (just past a backtick or `}`).
  const template = (from: number): number | undefined => {
    let i = from;
    while (i < source.length) {
      const c = source[i]!;
      if (c === '\\') i += 2;
      else if (c === '`') return i + 1;
      else if (c === '$' && source[i + 1] === '{') {
        templates.push(depth);
        depth++;
        return i + 2;
      } else i++;
    }
    return undefined;
  };
  while (at < source.length) {
    const c = source[at]!;
    const next = source[at + 1];
    if (/\s/.test(c)) at++;
    else if (c === '/' && next === '/') {
      const end = source.indexOf('\n', at);
      at = end < 0 ? source.length : end;
    } else if (c === '/' && next === '*') {
      const end = source.indexOf('*/', at + 2);
      if (end < 0) return undefined;
      at = end + 2;
    } else if (c === "'" || c === '"') {
      let i = at + 1;
      while (i < source.length && source[i] !== c && source[i] !== '\n')
        i += source[i] === '\\' ? 2 : 1;
      if (source[i] !== c) return undefined;
      tokens.push({ kind: 'string', start: at, end: i + 1, text: source.slice(at + 1, i) });
      at = i + 1;
    } else if (c === '`') {
      const end = template(at + 1);
      if (end === undefined) return undefined;
      tokens.push({ kind: 'template', start: at, end, text: source.slice(at, end) });
      at = end;
    } else if (c === '}' && templates.at(-1) === depth - 1) {
      templates.pop();
      depth--;
      const end = template(at + 1);
      if (end === undefined) return undefined;
      tokens.push({ kind: 'template', start: at, end, text: source.slice(at, end) });
      at = end;
    } else if (c === '/' && regexAllowed()) {
      let i = at + 1;
      let inClass = false;
      while (i < source.length && source[i] !== '\n') {
        const r = source[i]!;
        if (r === '\\') i += 2;
        else {
          if (r === '[') inClass = true;
          else if (r === ']') inClass = false;
          else if (r === '/' && !inClass) break;
          i++;
        }
      }
      if (source[i] !== '/') return undefined;
      i++;
      while (i < source.length && /[a-z]/i.test(source[i]!)) i++;
      tokens.push({ kind: 'regex', start: at, end: i, text: source.slice(at, i) });
      at = i;
    } else if (/[A-Za-z_$]/.test(c)) {
      let i = at + 1;
      while (i < source.length && /[\w$]/.test(source[i]!)) i++;
      tokens.push({ kind: 'word', start: at, end: i, text: source.slice(at, i) });
      at = i;
    } else if (/[0-9]/.test(c)) {
      let i = at + 1;
      while (i < source.length && /[\w.]/.test(source[i]!)) i++;
      tokens.push({ kind: 'number', start: at, end: i, text: source.slice(at, i) });
      at = i;
    } else if (c === '\\') {
      // A Unicode escape can spell `import` without the lexer seeing the word.
      return undefined;
    } else {
      if (c === '{') depth++;
      else if (c === '}') depth--;
      tokens.push({ kind: 'punct', start: at, end: at + 1, text: c });
      at++;
    }
  }
  return templates.length === 0 ? tokens : undefined;
}

/** The global objects a page can call `fetch` through. */
const FETCH_HOSTS: ReadonlySet<string> = new Set(['window', 'globalThis', 'self']);

/** A `fetch` call whose first argument is a literal path under `/api/`. */
export interface IApiFetch {
  /** Offset of the argument's opening quote or backtick. */
  readonly start: number;
  /** The path as written: a string's text, or a template's text up to its first substitution. */
  readonly target: string;
}

/**
 * Finds every `fetch(…)` call whose first argument is a string or template
 * literal starting with `/api/`, called bare or through `window`, `globalThis`
 * or `self`. Reads JavaScript (a page after esbuild has removed its types and
 * JSX). A template literal's `${…}` substitutions are read as code, so a call
 * nested in one is found, and a call written inside a string or a comment is not.
 *
 * @param source - JavaScript source
 * @returns The calls in source order, or undefined when the source cannot be tokenized
 */
export function lexApiFetches(source: string): readonly IApiFetch[] | undefined {
  const tokens = tokenize(source);
  if (tokens === undefined) return undefined;
  const calls: IApiFetch[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind !== 'word' || token.text !== 'fetch' || tokens[i + 1]?.text !== '(') continue;
    if (tokens[i - 1]?.text === '.') {
      // `client.fetch(…)` is another object's method; only the global's counts.
      const host = tokens[i - 2];
      if (host?.kind !== 'word' || !FETCH_HOSTS.has(host.text) || tokens[i - 3]?.text === '.')
        continue;
    }
    const argument = tokens[i + 2];
    if (argument?.kind === 'string' && argument.text.startsWith('/api/'))
      calls.push({ start: argument.start, target: argument.text });
    else if (argument?.kind === 'template' && argument.text.startsWith('`/api/')) {
      const head = argument.text.slice(1);
      calls.push({
        start: argument.start,
        target: head.endsWith('${') ? `${head.slice(0, -2)}\${…}` : head.slice(0, -1),
      });
    }
  }
  return calls;
}

/** A string token's text, or a template's when it has no substitution. */
function literalOf(token: IToken | undefined): string | undefined {
  if (token?.kind === 'string') return token.text;
  if (token?.kind === 'template' && token.text.endsWith('`') && token.text.startsWith('`'))
    return token.text.includes('${') ? undefined : token.text.slice(1, -1);
  return undefined;
}

/** Reads local bindings from the already-tokenized clause before `from`. */
function importBindings(
  tokens: readonly IToken[],
  start: number,
  end: number,
  typeOnly: boolean,
):
  | {
      bindings: readonly string[];
      named: readonly string[];
      valuePairs: readonly (readonly [string, string])[];
      namespaces: readonly string[];
    }
  | undefined {
  const bindings: string[] = [];
  const named: string[] = [];
  const valuePairs: [string, string][] = [];
  const namespaces: string[] = [];
  let at = start + (typeOnly ? 1 : 0);
  if (at < end && tokens[at]?.kind === 'word') {
    const local = tokens[at++]!.text;
    bindings.push(local);
    if (!typeOnly) {
      valuePairs.push(['default', local]);
    }
    if (at < end) {
      if (tokens[at]?.text !== ',') return undefined;
      at++;
    }
  }
  if (at === end) return { bindings, named, valuePairs, namespaces };
  if (
    tokens[at]?.text === '*' &&
    tokens[at + 1]?.text === 'as' &&
    tokens[at + 2]?.kind === 'word'
  ) {
    const local = tokens[at + 2]!.text;
    bindings.push(local);
    if (!typeOnly) {
      namespaces.push(local);
    }
    return at + 3 === end ? { bindings, named, valuePairs, namespaces } : undefined;
  }
  if (tokens[at++]?.text !== '{') return undefined;
  while (at < end && tokens[at]?.text !== '}') {
    const entryType =
      tokens[at]?.text === 'type' &&
      tokens[at + 1]?.kind === 'word' &&
      tokens[at + 1]?.text !== 'as';
    if (entryType) at++;
    const exported = tokens[at++];
    if (exported?.kind !== 'word') return undefined;
    let local = exported;
    if (tokens[at]?.text === 'as') {
      at++;
      const alias = tokens[at++];
      if (alias?.kind !== 'word') return undefined;
      local = alias;
    }
    bindings.push(local.text);
    if (!typeOnly && !entryType) {
      valuePairs.push([exported.text, local.text]);
      if (local.text === exported.text) named.push(local.text);
    }
    if (tokens[at]?.text === ',') at++;
    else if (tokens[at]?.text !== '}') return undefined;
  }
  return tokens[at]?.text === '}' && at + 1 === end
    ? { bindings, named, valuePairs, namespaces }
    : undefined;
}

/** Finishes a static import, including attributes and an optional semicolon. */
function importEnd(tokens: readonly IToken[], literal: number): number | undefined {
  let end = literal + 1;
  if (
    tokens[end]?.kind === 'word' &&
    (tokens[end]?.text === 'with' || tokens[end]?.text === 'assert')
  ) {
    end++;
    if (tokens[end]?.text !== '{') return undefined;
    let depth = 0;
    do {
      if (tokens[end]?.kind === 'punct') {
        if (tokens[end]?.text === '{') depth++;
        else if (tokens[end]?.text === '}') depth--;
      }
      end++;
    } while (depth > 0 && end < tokens.length);
    if (depth !== 0) return undefined;
  }
  return tokens[end]?.text === ';' ? tokens[end]!.end : tokens[end - 1]!.end;
}

/**
 * Reads the `import.meta.glob(…)` call whose `import` is at `i`.
 *
 * @param tokens - The file's tokens
 * @param i - Index of the `import` token
 * @returns The call, or undefined when it is not one the lexer can read
 */
function readGlobCall(tokens: readonly IToken[], i: number): IGlobCall | undefined {
  // Structure is read from punctuation only: a string "}" is not a brace.
  const text = (k: number): string | undefined =>
    tokens[k]?.kind === 'punct' ? tokens[k].text : undefined;
  if (text(i + 5) !== '(') return undefined;
  let j = i + 6;
  const patterns: string[] = [];
  const first = literalOf(tokens[j]);
  if (first !== undefined) {
    patterns.push(first);
    j++;
  } else if (text(j) === '[') {
    j++;
    for (;;) {
      if (text(j) === ']') break;
      const pattern = literalOf(tokens[j]);
      if (pattern === undefined) return undefined;
      patterns.push(pattern);
      j++;
      if (text(j) === ',') j++;
      else if (text(j) !== ']') return undefined;
    }
    j++;
  } else return undefined;
  let base: string | undefined;
  if (text(j) === ',') j++;
  if (text(j) === '{') {
    j++;
    while (text(j) !== '}') {
      const key = tokens[j];
      if (key === undefined || (key.kind !== 'word' && key.kind !== 'string')) return undefined;
      j++;
      if (text(j) !== ':') return undefined;
      j++;
      if (key.text === 'base') {
        base = literalOf(tokens[j]);
        if (base === undefined) return undefined;
        j++;
      } else {
        let depth = 0;
        while (j < tokens.length) {
          const value = text(j);
          if (depth === 0 && (value === ',' || value === '}')) break;
          if (value === '(' || value === '[' || value === '{') depth++;
          else if (value === ')' || value === ']' || value === '}') depth--;
          j++;
        }
      }
      if (text(j) === ',') j++;
      else if (text(j) !== '}') return undefined;
    }
    j++;
    if (text(j) === ',') j++;
  }
  if (text(j) !== ')') return undefined;
  return { start: tokens[i]!.start, patterns, ...(base === undefined ? {} : { base }) };
}

/**
 * Reads the import specifiers of one file with the lexer alone.
 *
 * @param source - TypeScript source
 * @returns Every specifier span, or why the file cannot be classified
 */
export function lexImportSpecifiers(source: string): LexedImports {
  const tokens = tokenize(source);
  if (tokens === undefined)
    return { kind: 'unclassifiable', reason: 'an unterminated literal or comment' };
  const spans: ISpecifierSpan[] = [];
  const globs: IGlobCall[] = [];
  let globsReadable = true;
  const span = (token: IToken, typeOnly: boolean, kind: 'static' | 'dynamic'): ISpecifierSpan => ({
    start: token.start,
    end: token.end,
    value: token.text,
    typeOnly,
    kind,
  });
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind !== 'word') continue;
    const previous = tokens[i - 1];
    // `x.import`, `x.require` and `import.meta` are not module loads.
    if (previous?.kind === 'punct' && previous.text === '.') continue;
    const next = tokens[i + 1];
    if (token.text === 'require' && next?.text === '(') {
      const argument = tokens[i + 2];
      if (argument?.kind !== 'string' || argument.text.startsWith('.'))
        return { kind: 'unclassifiable', reason: 'a require() call' };
      continue;
    }
    if (token.text !== 'import' && token.text !== 'export') continue;
    // `{ import: 'default' }` is an object key, not a declaration.
    if (next?.kind === 'punct' && next.text === ':') continue;
    if (token.text === 'import' && next?.kind === 'punct' && next.text === '.') {
      if (
        tokens[i + 2]?.text === 'meta' &&
        tokens[i + 3]?.text === '.' &&
        tokens[i + 4]?.text === 'glob'
      ) {
        const call = readGlobCall(tokens, i);
        if (call === undefined) globsReadable = false;
        else globs.push(call);
      }
      continue;
    }
    if (token.text === 'import' && next?.text === '(') {
      const argument = tokens[i + 2];
      const close = tokens[i + 3];
      if (argument?.kind !== 'string' || close?.text !== ')')
        return { kind: 'unclassifiable', reason: 'an import() whose argument is not a string' };
      spans.push(span(argument, false, 'dynamic'));
      continue;
    }
    if (token.text === 'import' && next?.kind === 'string') {
      const end = importEnd(tokens, i + 1);
      if (end === undefined)
        return { kind: 'unclassifiable', reason: 'unreadable import attributes' };
      spans.push({
        ...span(next, false, 'static'),
        declarationKind: 'import',
        declaration: {
          start: token.start,
          end,
          bindings: [],
          named: [],
          valuePairs: [],
          namespaces: [],
        },
      });
      continue;
    }
    const typeOnly = next?.kind === 'word' && next.text === 'type';
    if (token.text === 'export') {
      // Only `export … from` re-exports load a module.
      let j = i + 1 + (typeOnly ? 1 : 0);
      const head = tokens[j];
      if (head?.text === '{') {
        while (j < tokens.length && tokens[j]!.text !== '}') j++;
        j++;
      } else if (head?.text === '*') {
        j++;
        if (tokens[j]?.text === 'as') j += 2;
      } else continue;
      if (tokens[j]?.text === 'from' && tokens[j + 1]?.kind === 'string')
        spans.push({ ...span(tokens[j + 1]!, typeOnly, 'static'), declarationKind: 'export' });
      continue;
    }
    // A static import: the specifier is the first string, after `from`.
    let j = i + 1;
    while (j < tokens.length && tokens[j]!.kind !== 'string') {
      const text = tokens[j]!.text;
      if (text === ';' || text === '=' || text === '(') break;
      j++;
    }
    const literal = tokens[j];
    if (literal?.kind !== 'string' || tokens[j - 1]?.text !== 'from')
      return { kind: 'unclassifiable', reason: 'an import declaration it cannot read' };
    const clause = importBindings(tokens, i + 1, j - 1, typeOnly);
    const end = importEnd(tokens, j);
    if (end === undefined)
      return { kind: 'unclassifiable', reason: 'unreadable import attributes' };
    spans.push({
      ...span(literal, typeOnly, 'static'),
      declarationKind: 'import',
      ...(clause === undefined
        ? {}
        : {
            declaration: {
              start: token.start,
              end,
              ...clause,
            },
          }),
    });
  }
  return { kind: 'ok', spans, globs: globsReadable ? globs : 'unreadable' };
}

/**
 * Reads every runtime value import of one module specifier across all of its
 * static import declarations. Type-only declarations and inline type entries
 * are not runtime bindings; namespace imports are returned separately.
 *
 * @param source - The TypeScript source to read
 * @param specifier - The exact module specifier to select
 * @returns The exported/local pairs and namespace bindings, or `undefined` when
 *   the file or a matching import clause cannot be classified
 */
export function readValueImports(
  source: string,
  specifier: string,
):
  | {
      readonly pairs: readonly (readonly [string, string])[];
      readonly namespaces: readonly string[];
    }
  | undefined {
  const parsed = lexImportSpecifiers(source);
  if (parsed.kind !== 'ok') return undefined;
  const pairs: (readonly [string, string])[] = [];
  const namespaces: string[] = [];
  for (const span of parsed.spans) {
    if (span.kind !== 'static' || span.typeOnly || span.value !== specifier) continue;
    // Re-exports have no local binding and are not imports of a value.
    if (span.declarationKind === 'export') continue;
    if (span.declaration === undefined) return undefined;
    pairs.push(...span.declaration.valuePairs);
    namespaces.push(...span.declaration.namespaces);
  }
  return { pairs, namespaces };
}

/** Counts each value, for an order-independent comparison. */
function multiset(values: readonly string[]): string {
  return JSON.stringify([...values].sort());
}

/** The offset after a balanced punctuation group in the lexer's token stream. */
function groupEnd(tokens: readonly IToken[], start: number): number | undefined {
  const closes: string[] = [];
  for (let at = start; at < tokens.length; at++) {
    const token = tokens[at]!;
    if (token.kind !== 'punct') continue;
    const close =
      token.text === '(' ? ')' : token.text === '[' ? ']' : token.text === '{' ? '}' : undefined;
    if (close !== undefined) closes.push(close);
    else if ([')', ']', '}'].includes(token.text) && closes.pop() !== token.text) return undefined;
    if (closes.length === 0) return at + 1;
  }
  return undefined;
}

/**
 * Conservatively checks for bindings that could shadow a reused module import.
 * Any matching declaration anywhere in the file refuses reuse; destructuring and
 * parameter patterns also refuse on a name mention rather than guessing its scope.
 * @param source - TypeScript source
 * @param names - Imported local names to protect
 * @returns Whether a possible non-import binding exists, or undefined for unreadable groups
 */
export function hasNonImportBinding(source: string, names: readonly string[]): boolean | undefined {
  const tokens = tokenize(source);
  if (tokens === undefined) return undefined;
  const mentions = (start: number, end: number): boolean =>
    tokens.slice(start, end).some((token) => token.kind === 'word' && names.includes(token.text));
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at]!;
    if (token.kind === 'word') {
      if (['function', 'class', 'enum', 'namespace'].includes(token.text)) {
        const name = tokens[at + (tokens[at + 1]?.text === '*' ? 2 : 1)];
        if (name?.kind === 'word' && names.includes(name.text)) return true;
      }
      if (
        names.includes(token.text) &&
        tokens[at + 1]?.text === '=' &&
        tokens[at + 2]?.text === '>'
      )
        return true;
      if (!['const', 'let', 'var', 'using'].includes(token.text)) continue;
      let binding = at + 1;
      while (binding < tokens.length) {
        const head = tokens[binding]!;
        if (head.kind === 'word') {
          if (names.includes(head.text)) return true;
          binding++;
        } else if (head.kind === 'punct' && (head.text === '{' || head.text === '[')) {
          const end = groupEnd(tokens, binding);
          if (end === undefined) return undefined;
          if (mentions(binding, end)) return true;
          binding = end;
        } else break;
        // Skip the type and initializer, following only commas between declarators.
        while (binding < tokens.length) {
          const next = tokens[binding]!;
          if (next.kind === 'punct' && ['(', '[', '{'].includes(next.text)) {
            const end = groupEnd(tokens, binding);
            if (end === undefined) return undefined;
            binding = end;
          } else if (
            (next.kind === 'punct' && [',', ';', ')', '}'].includes(next.text)) ||
            (next.kind === 'word' && ['in', 'of'].includes(next.text))
          )
            break;
          else binding++;
        }
        if (tokens[binding]?.text !== ',') break;
        binding++;
      }
    } else if (token.kind === 'punct' && token.text === '(') {
      const end = groupEnd(tokens, at);
      if (end === undefined) return undefined;
      const after = tokens[end];
      if (
        after?.kind === 'punct' &&
        (after.text === '{' ||
          after.text === ':' ||
          (after.text === '=' && tokens[end + 1]?.text === '>')) &&
        mentions(at, end)
      )
        return true;
    }
  }
  return false;
}

/**
 * Reads the import specifiers of every file, refusing any file the two readers
 * disagree on.
 *
 * @param files - Absolute path → source, `.ts` or `.tsx`
 * @returns Each file's spans, or the first file that cannot be classified
 */
export async function readImportSpecifiers(
  files: ReadonlyMap<string, string>,
): Promise<
  | { readonly kind: 'ok'; readonly spans: ReadonlyMap<string, readonly ISpecifierSpan[]> }
  | { readonly kind: 'unclassifiable'; readonly path: string; readonly reason: string }
> {
  const spans = new Map<string, readonly ISpecifierSpan[]>();
  for (const [path, source] of files) {
    const lexed = lexImportSpecifiers(source);
    if (lexed.kind === 'unclassifiable') return { ...lexed, path };
    const records = await esbuildImports(path, source);
    if (records === undefined)
      return { kind: 'unclassifiable', path, reason: 'esbuild cannot parse it' };
    const value = lexed.spans.filter((entry) => !entry.typeOnly);
    if (
      multiset(value.filter((entry) => entry.kind === 'static').map((entry) => entry.value)) !==
        multiset(records.static) ||
      multiset(value.filter((entry) => entry.kind === 'dynamic').map((entry) => entry.value)) !==
        multiset(records.dynamic)
    )
      return {
        kind: 'unclassifiable',
        path,
        reason: 'its imports read differently to the TypeScript parser',
      };
    spans.set(path, lexed.spans);
  }
  return { kind: 'ok', spans };
}

/**
 * Lists one file's import records as esbuild parses them.
 *
 * @param path - The file's path, which picks the `ts` or `tsx` loader
 * @param source - The file's text
 * @returns Static and dynamic specifiers, or undefined when esbuild cannot parse it
 */
async function esbuildImports(
  path: string,
  source: string,
): Promise<
  { readonly static: readonly string[]; readonly dynamic: readonly string[] } | undefined
> {
  try {
    const result = await build({
      stdin: { contents: source, loader: path.endsWith('.tsx') ? 'tsx' : 'ts', sourcefile: path },
      bundle: true,
      write: false,
      metafile: true,
      format: 'esm',
      platform: 'neutral',
      jsx: 'preserve',
      logLevel: 'silent',
      tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
      plugins: [
        {
          name: 'every-import-external',
          setup(context) {
            context.onResolve({ filter: /.*/ }, (args) => ({ path: args.path, external: true }));
          },
        },
      ],
    });
    const imports = Object.values(result.metafile.inputs).flatMap((input) => input.imports);
    return {
      static: imports.filter((entry) => entry.kind === 'import-statement').map((e) => e.path),
      dynamic: imports.filter((entry) => entry.kind === 'dynamic-import').map((e) => e.path),
    };
  } catch {
    return undefined;
  }
}

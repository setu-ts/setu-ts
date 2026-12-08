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

import { parsesCleanly, SILENCED_WARNINGS } from './esbuild-guard.ts';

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

/**
 * The UTF-8 byte bounds the import lexer reads an input at.
 *
 * `setu.config.ts` is the CLI's own file and stays small (the largest measured
 * application's is 15 KB, the full-stack template's 7 KB), so callers that lex it keep the 64 KiB
 * {@linkcode CONFIG_LEXER_MAX_BYTES} default. Callers that lex other project
 * files pass {@linkcode SOURCE_LEXER_MAX_BYTES}, the CLI's 1 MiB file-read
 * bound. An input over its bound is refused before `tokenize`, so the lexer's
 * work is bounded by the cap no matter the shape — nested brackets and repeated
 * keywords included.
 */
export const CONFIG_LEXER_MAX_BYTES: number = 64 * 1024;
export const SOURCE_LEXER_MAX_BYTES: number = 1024 * 1024;
/**
 * The UTF-8 byte bound the lexer reads esbuild's compiled output at.
 *
 * A page's source is held to {@linkcode SOURCE_LEXER_MAX_BYTES} by a stat check
 * before esbuild compiles it, but the about-9-times figure is for JSX (nested
 * fragments); TypeScript enums can grow much further, without a fixed bound:
 * esbuild inlines member values, so an enum whose members repeat a long
 * string member compiles to 30 times its source or more. A page well under the source cap can therefore compile past it.
 * `setu.E017` lexes that output, and reading it at the source cap would report
 * such a page as unreadable (`setu.E018`) for a limit it never exceeded.
 * Compiled output over this bound is still reported unreadable.
 */
export const COMPILED_LEXER_MAX_BYTES: number = 16 * SOURCE_LEXER_MAX_BYTES;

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

/** A static import's end offset, and where the lexer's main loop resumes. */
interface IImportEnd {
  /** Offset just past the declaration (past its `;` when it has one). */
  readonly end: number;
  /** Index of the token after the declaration; the main loop continues there. */
  readonly next: number;
}

/** Finishes a static import, including attributes and an optional semicolon. */
function importEnd(tokens: readonly IToken[], literal: number): IImportEnd | undefined {
  let at = literal + 1;
  if (
    tokens[at]?.kind === 'word' &&
    (tokens[at]?.text === 'with' || tokens[at]?.text === 'assert')
  ) {
    at++;
    if (tokens[at]?.text !== '{') return undefined;
    let depth = 0;
    do {
      if (tokens[at]?.kind === 'punct') {
        if (tokens[at]?.text === '{') depth++;
        else if (tokens[at]?.text === '}') depth--;
      }
      at++;
    } while (depth > 0 && at < tokens.length);
    if (depth !== 0) return undefined;
  }
  return tokens[at]?.text === ';'
    ? { end: tokens[at]!.end, next: at + 1 }
    : { end: tokens[at - 1]!.end, next: at };
}

/** A readable glob call, and where the lexer's main loop resumes after it. */
interface IGlobCallRead {
  readonly call: IGlobCall;
  /** Index of the token after the call's closing `)`; the main loop continues there. */
  readonly next: number;
}

/**
 * Whether the word at `j` loads a module: a `require(…)` or `import(…)` call,
 * or `import.meta.glob`.
 *
 * A property's name and an object key are not loads: `x.import(…)` is a method
 * call on `x`, and `{ import: '' }` is a Vite `query` option. Both are valid
 * inside a glob's options and must not make the call unreadable.
 *
 * @param tokens - The file's tokens
 * @param j - Index of the candidate word
 * @returns Whether the word loads a module
 */
function loadsModule(tokens: readonly IToken[], j: number): boolean {
  const word = tokens[j];
  if (word?.kind !== 'word') return false;
  const previous = tokens[j - 1];
  if (previous?.kind === 'punct' && previous.text === '.') return false;
  const next = tokens[j + 1];
  if (next?.kind === 'punct' && next.text === ':') return false;
  if (word.text === 'require') return next?.kind === 'punct' && next.text === '(';
  if (word.text !== 'import') return false;
  if (next?.kind === 'punct' && next.text === '(') return true;
  return (
    next?.kind === 'punct' &&
    next.text === '.' &&
    tokens[j + 2]?.text === 'meta' &&
    tokens[j + 3]?.text === '.' &&
    tokens[j + 4]?.text === 'glob'
  );
}

/**
 * Reads the `import.meta.glob(…)` call whose `import` is at `i`.
 *
 * @param tokens - The file's tokens
 * @param i - Index of the `import` token
 * @returns The call and the token after its closing `)`, or undefined when it
 *   is not one the lexer can read
 */
function readGlobCall(tokens: readonly IToken[], i: number): IGlobCallRead | undefined {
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
          // An option value that loads a module makes the call unreadable, so
          // the main loop reads those tokens itself instead of resuming after it.
          if (loadsModule(tokens, j)) return undefined;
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
  return {
    call: { start: tokens[i]!.start, patterns, ...(base === undefined ? {} : { base }) },
    next: j + 1,
  };
}

/**
 * Reads the import specifiers of one file with the lexer alone.
 *
 * The source is measured once, before `tokenize`: over `maxBytes` UTF-8 bytes
 * the file is refused unclassifiable, so the lexer's work is bounded by the cap
 * no matter the shape. `setu.config.ts` callers keep the {@linkcode
 * CONFIG_LEXER_MAX_BYTES} default; callers reading other project files pass
 * {@linkcode SOURCE_LEXER_MAX_BYTES}. A readable glob call or a static import
 * resumes the main loop after the block it read, so a chain of nested blocks is
 * read once rather than once per token inside it.
 *
 * @param source - TypeScript source
 * @param maxBytes - The UTF-8 byte bound the source is read at (default: the
 *   config bound)
 * @returns Every specifier span, or why the file cannot be classified
 */
export function lexImportSpecifiers(
  source: string,
  maxBytes: number = CONFIG_LEXER_MAX_BYTES,
): LexedImports {
  if (source.length > maxBytes || new TextEncoder().encode(source).length > maxBytes)
    return {
      kind: 'unclassifiable',
      reason: `larger than the ${maxBytes} bytes the import lexer reads`,
    };
  const tokens = tokenize(source);
  if (tokens === undefined)
    return { kind: 'unclassifiable', reason: 'an unterminated literal or comment' };
  // nextClose[k] is the index of the first `}` at or after token k, or
  // tokens.length when there is none; nextStop[k] the first string token or
  // `;`, `=` or `(` at or after k, or tokens.length. One backward pass fills
  // both, so the two scans that search forward from a keyword — the `export {`
  // clause and the static-import specifier — read a table instead of rescanning
  // to the end of the file once per unclosed keyword.
  const nextClose = new Array<number>(tokens.length + 1).fill(tokens.length);
  const nextStop = new Array<number>(tokens.length + 1).fill(tokens.length);
  for (let k = tokens.length - 1; k >= 0; k--) {
    const token = tokens[k]!;
    nextClose[k] = token.text === '}' ? k : nextClose[k + 1]!;
    nextStop[k] =
      token.kind === 'string' || token.text === ';' || token.text === '=' || token.text === '('
        ? k
        : nextStop[k + 1]!;
  }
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
    if (token.text === 'require' && loadsModule(tokens, i)) {
      const argument = tokens[i + 2];
      if (argument?.kind !== 'string' || argument.text.startsWith('.'))
        return { kind: 'unclassifiable', reason: 'a require() call' };
      continue;
    }
    if (token.text !== 'import' && token.text !== 'export') continue;
    // `{ import: 'default' }` is an object key, not a declaration.
    if (next?.kind === 'punct' && next.text === ':') continue;
    if (token.text === 'import' && next?.kind === 'punct' && next.text === '.') {
      // Once one glob call is unreadable the result reports every glob as
      // unreadable, so later calls are not read: an unbalanced option value
      // scans to the end of the file, and reading each one would be quadratic.
      if (globsReadable && loadsModule(tokens, i)) {
        const read = readGlobCall(tokens, i);
        if (read === undefined) globsReadable = false;
        else {
          globs.push(read.call);
          // `readGlobCall` refuses an option value that loads a module, so a
          // readable call's tokens cannot add a span: resuming after its `)`
          // stops the next `import` in a chain re-reading it.
          i = read.next - 1;
        }
      }
      continue;
    }
    if (token.text === 'import' && loadsModule(tokens, i)) {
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
          end: end.end,
          bindings: [],
          named: [],
          valuePairs: [],
          namespaces: [],
        },
      });
      // An attributes block cannot hold another import, so resuming after the
      // declaration avoids re-reading every nested block in a chain.
      i = end.next - 1;
      continue;
    }
    const typeOnly = next?.kind === 'word' && next.text === 'type';
    if (token.text === 'export') {
      // Only `export … from` re-exports load a module.
      let j = i + 1 + (typeOnly ? 1 : 0);
      const head = tokens[j];
      if (head?.text === '{') {
        j = nextClose[j]!;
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
    const j = nextStop[i + 1]!;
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
              end: end.end,
              ...clause,
            },
          }),
    });
    // As with a side-effect import: the attributes block cannot hold another
    // import, so the main loop resumes after the whole declaration.
    i = end.next - 1;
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
 * @param maxBytes - The UTF-8 byte bound the source is read at (default: the
 *   config bound)
 * @returns The exported/local pairs and namespace bindings, or `undefined` when
 *   the file or a matching import clause cannot be classified
 */
export function readValueImports(
  source: string,
  specifier: string,
  maxBytes: number = CONFIG_LEXER_MAX_BYTES,
):
  | {
      readonly pairs: readonly (readonly [string, string])[];
      readonly namespaces: readonly string[];
    }
  | undefined {
  const parsed = lexImportSpecifiers(source, maxBytes);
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

/**
 * Conservatively checks for bindings that could shadow a reused module import.
 * Any matching declaration anywhere in the file refuses reuse; destructuring and
 * parameter patterns also refuse on a name mention rather than guessing its scope.
 *
 * The source is measured before `tokenize`: over `maxBytes` UTF-8 bytes the
 * answer is `undefined` (cannot tell), which callers already treat as a refusal,
 * so the walk is bounded by the cap no matter the shape. Every table the walk
 * reads is filled in one pass:
 *
 * - `groupClose` matches bracket groups once instead of rescanning a group from
 *   every `(` the walk meets, which nested brackets made quadratic;
 * - `mentionCount` turns a group's name test into two array lookups;
 * - `nextStop` jumps from a declarator to the token that ends its initializer;
 * - `walkResult` memoizes a declarator walk from each first head, so the main
 *   loop's keyword branch reads one entry instead of re-walking the declarators
 *   an earlier `const`/`let`/`var`/`using` already crossed — the repeated-keyword
 *   and nested-destructuring shapes were quadratic in that rescan.
 *
 * @param source - TypeScript source
 * @param names - Imported local names to protect
 * @param maxBytes - The UTF-8 byte bound the source is read at (default: the
 *   config bound)
 * @returns Whether a possible non-import binding exists, or undefined for unreadable groups
 */
export function hasNonImportBinding(
  source: string,
  names: readonly string[],
  maxBytes: number = CONFIG_LEXER_MAX_BYTES,
): boolean | undefined {
  if (source.length > maxBytes || new TextEncoder().encode(source).length > maxBytes)
    return undefined;
  const tokens = tokenize(source);
  if (tokens === undefined) return undefined;
  const protectedNames = new Set(names);
  // mentionCount[k] is the number of word tokens in tokens[0..k) that name a
  // protected binding, so `mentions(start, end)` is two lookups. Slicing the
  // tokens for every nested group was quadratic.
  const mentionCount = new Uint32Array(tokens.length + 1);
  for (let k = 0; k < tokens.length; k++) {
    const token = tokens[k]!;
    mentionCount[k + 1] =
      mentionCount[k]! + (token.kind === 'word' && protectedNames.has(token.text) ? 1 : 0);
  }
  const mentions = (start: number, end: number): boolean =>
    mentionCount[end]! - mentionCount[start]! > 0;
  // groupClose[p] is the offset after the bracket closing the group opened at p,
  // or undefined when that group never closes or holds a closer that does not
  // match its opener — exactly what the old groupEnd returned when it rescanned
  // the group from p. One stack pass fills the table: an open pushes, a matching
  // close records the offset and pops, and a closer that mismatches its opener
  // (or meets an already-broken group) leaves the top and every group enclosing
  // it undefined, since each of them meets that same closer. `brokenDepth` is
  // how many of the bottom opens that mismatch broke, so marking them is one
  // assignment rather than a scan of the whole stack (which repeated mismatches
  // made quadratic). A group opened above the broken ones is clean again.
  const groupClose: (number | undefined)[] = new Array(tokens.length).fill(undefined);
  {
    const opens: number[] = [];
    const kinds: string[] = [];
    let brokenDepth = 0;
    for (let q = 0; q < tokens.length; q++) {
      const token = tokens[q]!;
      if (token.kind !== 'punct') continue;
      const close =
        token.text === '(' ? ')' : token.text === '[' ? ']' : token.text === '{' ? '}' : undefined;
      if (close !== undefined) {
        opens.push(q);
        kinds.push(close);
      } else if (token.text === ')' || token.text === ']' || token.text === '}') {
        // An unmatched closer breaks no open group: any group enclosing it closed
        // before here, so no table entry depends on it.
        if (opens.length === 0) continue;
        const last = opens.length - 1;
        if (kinds[last] !== token.text || last < brokenDepth) {
          opens.pop();
          kinds.pop();
          // Every group still open encloses the broken one, so all are broken.
          brokenDepth = opens.length;
        } else {
          groupClose[opens[last]!] = q + 1;
          opens.pop();
          kinds.pop();
        }
      }
    }
  }
  // nextStop[p] is the index of the first token at or after p that ends a
  // declarator's type or initializer — `,`, `;`, `)`, `}`, or the words
  // `in`/`of` — with every bracket group it meets skipped to just past its
  // close. UNCLOSED means the first such group never closes, where the walk
  // answers undefined.
  const UNCLOSED = -1;
  const nextStop = new Int32Array(tokens.length + 1);
  nextStop[tokens.length] = tokens.length;
  for (let p = tokens.length - 1; p >= 0; p--) {
    const token = tokens[p]!;
    nextStop[p] =
      (token.kind === 'punct' &&
        (token.text === ',' || token.text === ';' || token.text === ')' || token.text === '}')) ||
      (token.kind === 'word' && (token.text === 'in' || token.text === 'of'))
        ? p
        : token.kind === 'punct' && (token.text === '(' || token.text === '[' || token.text === '{')
          ? groupClose[p] === undefined
            ? UNCLOSED
            : nextStop[groupClose[p]!]!
          : nextStop[p + 1]!;
  }
  // walkResult[p] is the outcome of the declarator walk whose first head is
  // token p: a protected name is bound or mentioned, a group required by the
  // walk is unreadable, or the walk finds neither. Each entry reads only later
  // entries (its next stop and the head after the following comma), so one
  // backward pass answers every keyword's walk in constant time.
  const NONE = 0;
  const BOUND = 1;
  const UNREADABLE = 2;
  const walkResult = new Uint8Array(tokens.length + 1);
  for (let p = tokens.length - 1; p >= 0; p--) {
    const head = tokens[p]!;
    let afterHead = p + 1;
    let result: number = NONE;
    if (head.kind === 'word') {
      if (protectedNames.has(head.text)) result = BOUND;
    } else if (head.kind === 'punct' && (head.text === '{' || head.text === '[')) {
      const end = groupClose[p];
      if (end === undefined) result = UNREADABLE;
      else if (mentions(p, end)) result = BOUND;
      if (end !== undefined) afterHead = end;
    } else {
      continue;
    }
    if (result === NONE) {
      const stop = nextStop[afterHead]!;
      if (stop === UNCLOSED) result = UNREADABLE;
      else if (stop < tokens.length && tokens[stop]!.text === ',') result = walkResult[stop + 1]!;
    }
    walkResult[p] = result;
  }
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at]!;
    if (token.kind === 'word') {
      if (['function', 'class', 'enum', 'namespace'].includes(token.text)) {
        const name = tokens[at + (tokens[at + 1]?.text === '*' ? 2 : 1)];
        if (name?.kind === 'word' && protectedNames.has(name.text)) return true;
      }
      if (
        protectedNames.has(token.text) &&
        tokens[at + 1]?.text === '=' &&
        tokens[at + 2]?.text === '>'
      )
        return true;
      if (!['const', 'let', 'var', 'using'].includes(token.text)) continue;
      const declarators = walkResult[at + 1]!;
      if (declarators === BOUND) return true;
      if (declarators === UNREADABLE) return undefined;
    } else if (token.kind === 'punct' && token.text === '(') {
      const end = groupClose[at];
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
 * @param maxBytes - The UTF-8 byte bound each source is read at (default: the
 *   config bound)
 * @returns Each file's spans, or the first file that cannot be classified
 */
export async function readImportSpecifiers(
  files: ReadonlyMap<string, string>,
  maxBytes: number = CONFIG_LEXER_MAX_BYTES,
): Promise<
  | { readonly kind: 'ok'; readonly spans: ReadonlyMap<string, readonly ISpecifierSpan[]> }
  | { readonly kind: 'unclassifiable'; readonly path: string; readonly reason: string }
> {
  const spans = new Map<string, readonly ISpecifierSpan[]>();
  for (const [path, source] of files) {
    const lexed = lexImportSpecifiers(source, maxBytes);
    if (lexed.kind === 'unclassifiable') return { ...lexed, path };
    const records = await esbuildImports(path, source);
    if (records === undefined) return { kind: 'unclassifiable', path, reason: 'it does not parse' };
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
 * @returns Static and dynamic specifiers, or undefined when the file does not parse
 */
async function esbuildImports(
  path: string,
  source: string,
): Promise<
  { readonly static: readonly string[]; readonly dynamic: readonly string[] } | undefined
> {
  if (!(await parsesCleanly(path, source))) return undefined;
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
      logOverride: SILENCED_WARNINGS,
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

/**
 * `setu.E017` page-kernel-value-import (M130 §3.7): a module under `app/` that
 * imports kernel code (`~kernel/…`, or a relative path into `src/`) by value.
 *
 * Pages may import kernel TYPES and token modules only. A type import is erased
 * before bundling, and a `*.token.ts` module holds a string constant; anything
 * else would carry server code into the client bundle. This is the one check
 * every runtime runs: the generated `check` script calls `setu check` on Node,
 * Deno and Bun, and Deno projects have no ESLint.
 *
 * The page is first transformed by esbuild exactly as the bundle sees it (the
 * `tsx` loader with `verbatimModuleSyntax`): JSX and types are gone, `import
 * type` / `export type` are erased, and `import { type A }` survives as the
 * side-effect `import {} from …`. The shared import lexer then reads that plain
 * JavaScript, so JSX text such as \`it's\` cannot be mistaken for a string. Each
 * finding is mapped back to the line of the specifier in the original source. A
 * page that does not parse (checked with Babel first, so a crafted page cannot
 * exhaust esbuild's memory), or that esbuild or the lexer cannot read, is
 * reported rather than passed: a misread is a finding the user can silence,
 * never a silent pass.
 *
 * @module
 */

import { builtinModules } from 'node:module';
import { transform } from 'esbuild';
import type { IFileSystem } from '@setu-ts/common';
import {
  COMPILED_LEXER_MAX_BYTES,
  lexImportSpecifiers,
  type ISpecifierSpan,
  type LexedImports,
} from '../utils/import-specifiers.ts';
import { maskComments } from '../devtool/sources.ts';
import type { ConfigParseTimeoutReason } from './config-ast.ts';
import { parsesCleanly, SILENCED_WARNINGS } from '../utils/esbuild-guard.ts';
import { resolveListedDirectory, type ListedCache } from '../utils/listed-path.ts';
import { memberPath } from '../utils/member-path.ts';
import { pageApiFetches, type PageApiFetch } from './page-fetch.ts';
import { normalizeRelative } from '../utils/artifact-path.ts';
import { joinPath, MAX_EXISTING_FILE_BYTES } from '../utils/file-writer.ts';
import { isMissingPath } from '../utils/filesystem-errors.ts';

/** Why a page import is refused. */
export type PageImportReason =
  | 'value-import'
  | 'inline-type-only'
  | 'export-star'
  | 'dynamic'
  | 'glob'
  | 'shared-import'
  | 'unresolved';

/** One refused import, with the line it starts on. */
export interface PageImportViolation {
  readonly path: string;
  readonly line: number;
  readonly specifier: string;
  readonly reason: PageImportReason;
  /** For a module under `src/shared/`: the page whose import reached it. */
  readonly via?: string;
}

/** The kernel alias every page reaches kernel code through. */
const KERNEL_ALIAS = '~kernel/';

/** The template's page alias, `~/*` → `app/*`; `~/../src/…` climbs out of it. */
const PAGE_ALIAS = '~/';

/**
 * A token module: a value import a page may make from the kernel (as is a data
 * module under `src/shared/`), written with its `.ts` extension, its emitted
 * `.js` one, or none. The last two are
 * accepted only when they resolve to the `.token.ts` file (see
 * {@linkcode TokenResolver}).
 */
const TOKEN_MODULE = /^src\/modules\/[^/]+\/[^/]+\.token(?:\.[jt]s)?$/;

// React Router @react-router/dev 8.5.1 vite.js server-only module rules.
// Its client build refuses imports of these modules before they can enter the browser.
const SERVER_FILE = /\.server(\.[cm]?[jt]sx?)?$/;
const SERVER_DIRECTORY = /\/\.server\//;

/**
 * Reports whether a token import written without `.ts` (`x.token` or
 * `x.token.js`) resolves to `x.token.ts`, as the bundler and type-checker see
 * it. Without one, such an import is accepted on its spelling alone.
 */
export type TokenResolver = (target: string) => Promise<boolean>;

/**
 * Files the bundler tries before `x.token.ts` for each spelling: Vite tries the
 * exact path, then `.mjs`, `.js` and `.mts` before `.ts`; for a `.js` spelling,
 * an existing `.js` file wins over the `.ts` it would otherwise map to.
 */
function tokenShadows(target: string): {
  readonly stem: string;
  readonly before: readonly string[];
} {
  if (target.endsWith('.js')) {
    const stem = target.slice(0, -'.js'.length);
    return { stem, before: [target] };
  }
  return { stem: target, before: [target, `${target}.mjs`, `${target}.js`, `${target}.mts`] };
}

/**
 * The {@linkcode TokenResolver} over a project's filesystem: `x.token.ts` is a
 * file and nothing the bundler tries first exists.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root
 * @returns The resolver
 */
function tokenResolverFor(fs: IFileSystem, dir: string): TokenResolver {
  const kind = async (path: string): Promise<'file' | 'directory' | 'missing' | 'unknown'> => {
    try {
      const stat = await fs.stat(joinPath(dir, path));
      return stat.isFile ? 'file' : stat.isDirectory ? 'directory' : 'unknown';
    } catch (cause) {
      return isMissingPath(cause) ? 'missing' : 'unknown';
    }
  };
  return async (target) => {
    const { stem, before } = tokenShadows(target);
    if ((await kind(`${stem}.ts`)) !== 'file') return false;
    for (const path of before) {
      // A directory is passed over for the next candidate; a file wins, and a
      // path that cannot be read may be one, so either refuses the import.
      const found = await kind(path);
      if (found === 'file' || found === 'unknown') return false;
    }
    return true;
  };
}

/** Files under `app/` a page can be written in, and the esbuild loader for each. */
const PAGE_FILE = /\.(?:[cm]?[jt]sx?)$/;

/** The esbuild loader for a page file. */
function loaderFor(path: string): 'ts' | 'tsx' | 'js' | 'jsx' {
  if (path.endsWith('.tsx')) return 'tsx';
  if (path.endsWith('.jsx')) return 'jsx';
  return /\.[cm]?ts$/.test(path) ? 'ts' : 'js';
}

/**
 * Resolves a specifier to a normalised project-relative path, or undefined for a
 * package specifier. Every spelling the bundler resolves is followed: the
 * `~kernel/` and `~/` aliases, the project's own absolute path (plain or behind
 * Vite's `/@fs`), a root-absolute path (Vite's project root), and a relative
 * path. A `?query` or `#hash` suffix, which Vite strips, is dropped first. The
 * result starts with `..` when the path leaves the project.
 */
function resolveSpecifier(file: string, specifier: string, root?: string): string | undefined {
  let bare = specifier.replace(/[?#][\s\S]*$/, '');
  if (bare.startsWith('/@fs/')) bare = bare.slice('/@fs'.length);
  let path: string;
  if (bare.startsWith(KERNEL_ALIAS)) path = `src/${bare.slice(KERNEL_ALIAS.length)}`;
  else if (bare.startsWith(PAGE_ALIAS)) path = `app/${bare.slice(PAGE_ALIAS.length)}`;
  else if (root !== undefined && (bare === root || bare.startsWith(`${root}/`)))
    path = bare.slice(root.length);
  else if (bare.startsWith('/')) path = bare.slice(1);
  else if (bare.startsWith('./') || bare.startsWith('../')) {
    const base = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
    path = `${base}/${bare}`;
  } else return undefined;
  return normalizeRelative(path);
}

/**
 * Resolves a specifier to its project-relative kernel target, or undefined when
 * it does not reach `src/`. A `~kernel/` specifier always counts as kernel, even
 * one whose dot segments climb out of `src/`: it is reported, never passed.
 *
 * @param file - The importing file, project-relative
 * @param specifier - The import specifier
 * @param root - The project's absolute directory, when known
 * @returns The target under `src/`, or undefined
 */
export function kernelTarget(file: string, specifier: string, root?: string): string | undefined {
  const resolved = resolveSpecifier(file, specifier, root);
  if (resolved === undefined) return undefined;
  if (resolved === 'src' || resolved.startsWith('src/')) return resolved;
  return specifier.startsWith(KERNEL_ALIAS)
    ? `src/${specifier.slice(KERNEL_ALIAS.length)}`
    : undefined;
}

/**
 * Reports whether an `import.meta.glob` pattern can match a file under `src/`:
 * its literal directory prefix, after the call's `base` option, is `src/`,
 * inside it, or an ancestor of it (including any path that leaves the project).
 * A negative (`!`) pattern only excludes files, so it never reaches anything.
 *
 * @param file - The importing file, project-relative
 * @param pattern - One glob pattern
 * @param base - The call's literal `base` option, if any
 * @param root - The project's absolute directory, when known
 * @returns Whether the pattern reaches kernel code
 */
export function globReachesKernel(
  file: string,
  pattern: string,
  base?: string,
  root?: string,
): boolean {
  if (pattern.startsWith('!')) return false;
  const relative = !/^(?:\/|~)/.test(pattern);
  const anchored =
    base !== undefined && relative
      ? `${/^(?:\.\.?\/|\/|~)/.test(base) ? base : `./${base}`}/${pattern}`
      : pattern;
  const wild = anchored.search(/[*?{[]/);
  const literal = wild < 0 ? anchored : anchored.slice(0, wild);
  const dir = literal.includes('/') ? literal.slice(0, literal.lastIndexOf('/') + 1) : './';
  const resolved = resolveSpecifier(file, /^(?:\.\.?\/|\/|~)/.test(dir) ? dir : `./${dir}`, root);
  if (resolved === undefined) return false;
  return (
    resolved === '' ||
    resolved === '..' ||
    resolved.startsWith('../') ||
    resolved === 'src' ||
    resolved.startsWith('src/')
  );
}

/** `import.meta.glob(` texts in the original source, to map a call to its line. */
const GLOB_CALL = /import\.meta\.glob\s*\(\s*/g;

/** The text of the statement a static specifier belongs to, from its keyword. */
function statementHead(source: string, span: ISpecifierSpan): string {
  const before = source.slice(0, span.start);
  const keyword = Math.max(before.lastIndexOf('import'), before.lastIndexOf('export'));
  return keyword < 0 ? '' : before.slice(keyword);
}

/**
 * Classifies one kernel import as it survives into the bundle.
 *
 * @param emitted - The esbuild output
 * @param span - The lexed specifier in that output
 * @param target - Its project-relative kernel target
 * @returns The refusal reason, or undefined when the import is allowed
 */
function classify(
  emitted: string,
  span: ISpecifierSpan,
  target: string,
): PageImportReason | 'token-spelling' | undefined {
  if (span.kind === 'dynamic') return 'dynamic';
  const head = statementHead(emitted, span);
  if (/^export\s*\*/.test(head)) return 'export-star';
  if (TOKEN_MODULE.test(target)) return target.endsWith('.token.ts') ? undefined : 'token-spelling';
  // `import { type A }` is emitted as `import {} from …`: no binding, but the
  // declaration survives and loads the module.
  if (/^import\s*\{\s*\}\s*from\s*$/.test(head)) return 'inline-type-only';
  return 'value-import';
}

/**
 * Finds the line of the `occurrence`-th quoted use of a specifier in one
 * original source, comments masked. Built once per source: it masks once,
 * records where every single- or double-quoted string starts in one pass, and
 * answers each lookup by a binary search over line starts, so a file with many
 * imports costs linear time rather than one rescan per import. Falls back to
 * line 1 when the specifier cannot be found (one esbuild normalised), so a
 * finding is never dropped.
 *
 * @param source - The original source
 * @returns A lookup from a specifier and its occurrence to a 1-based line
 */
export function lineLocator(source: string): (specifier: string, occurrence: number) => number {
  const visible = maskComments(source) ?? source;
  const lineStarts = [0];
  const quoted = new Map<string, number[]>();
  // The end of the current line, advanced as the scan passes it: a quote is
  // matched only within its line, so the search never runs past the newline and
  // the whole pass is linear (a line holds at most one unclosed quote per kind).
  let lineEnd = -1;
  for (let i = 0; i < visible.length; i++) {
    const char = visible[i];
    if (char === '\n') lineStarts.push(i + 1);
    else if (char === "'" || char === '"') {
      if (lineEnd < i) {
        lineEnd = visible.indexOf('\n', i);
        if (lineEnd === -1) lineEnd = visible.length;
      }
      let end = i + 1;
      while (end < lineEnd && visible[end] !== char) end++;
      if (end >= lineEnd) continue;
      const value = visible.slice(i + 1, end);
      const positions = quoted.get(value) ?? [];
      positions.push(i);
      quoted.set(value, positions);
      i = end;
    }
  }
  return (specifier, occurrence) => {
    const position = quoted.get(specifier)?.[occurrence];
    if (position === undefined) return 1;
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lineStarts[middle]! <= position) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
}

/**
 * Reports every refused kernel import in one page source.
 *
 * @param path - The page, project-relative
 * @param source - Its contents
 * @param root - The project's absolute directory, so an absolute import into it resolves
 * @param resolveToken - Checks a token import written without `.ts`
 * @returns The violations, or `unreadable` when esbuild or the lexer refuses the file
 */
export async function scanPageSource(
  path: string,
  source: string,
  root?: string,
  resolveToken?: TokenResolver,
): Promise<readonly PageImportViolation[] | 'unreadable'> {
  const page = await lexPage(path, source);
  return page === 'unreadable' ? page : resolvePage(path, page, root, resolveToken);
}

/** A page as esbuild emits it, with its lexed imports: the path-independent half of a scan. */
interface LexedPage {
  readonly source: string;
  readonly emitted: string;
  /** The emitted code's source-map `mappings`, for W007's original lines. */
  readonly mappings: string;
  readonly lexed: Extract<LexedImports, { kind: 'ok' }>;
}

/**
 * Transforms and lexes one page source. Nothing here depends on where the page
 * sits, only on its loader (its extension) and text, so one result serves every
 * path a symlink gives the same file.
 *
 * @param path - The page, for its loader
 * @param source - Its contents
 * @param onTimeout - Records why a timed-out file could not be read
 * @returns The emitted code and its imports, or `unreadable` when the page does not parse or esbuild
 *   or the lexer refuses it
 */
async function lexPage(
  path: string,
  source: string,
  onTimeout?: (path: string, reason: ConfigParseTimeoutReason) => void,
): Promise<LexedPage | 'unreadable'> {
  if (!(await parsesCleanly(path, source, undefined, onTimeout))) return 'unreadable';
  let emitted: string;
  let mappings: string;
  try {
    const result = await transform(source, {
      loader: loaderFor(path),
      format: 'esm',
      jsx: 'automatic',
      sourcemap: 'external',
      tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
      logOverride: SILENCED_WARNINGS,
    });
    emitted = result.code;
    mappings = (JSON.parse(result.map) as { mappings: string }).mappings;
  } catch {
    return 'unreadable';
  }
  const lexed = lexImportSpecifiers(emitted, COMPILED_LEXER_MAX_BYTES);
  return lexed.kind === 'ok' ? { source, emitted, mappings, lexed } : 'unreadable';
}

/**
 * Resolves a lexed page's imports from one path: the path-dependent half of a scan.
 *
 * @param path - The page as walked, project-relative
 * @param page - Its lexed form
 * @param root - The project's absolute directory
 * @param resolveToken - Checks a token import written without `.ts`
 * @returns The violations, or `unreadable` when a glob call cannot be read
 */
async function resolvePage(
  path: string,
  { source, emitted, lexed }: LexedPage,
  root?: string,
  resolveToken?: TokenResolver,
  reach?: (reached: SharedReach) => void,
): Promise<readonly PageImportViolation[] | 'unreadable'> {
  const violations: PageImportViolation[] = [];
  const lineOf = lineLocator(source);
  const occurrences = new Map<string, number>();
  for (const span of lexed.spans) {
    const target = kernelTarget(path, span.value, root);
    if (target === undefined) continue;
    const occurrence = occurrences.get(span.value) ?? 0;
    occurrences.set(span.value, occurrence + 1);
    const classified = classify(emitted, span, target);
    const reason =
      classified !== 'token-spelling'
        ? classified
        : resolveToken === undefined || (await resolveToken(target))
          ? undefined
          : 'value-import';
    // A data module under src/shared/ is the one place a page may import by
    // value; its own imports are then checked (plan D10).
    if (
      (reason === 'value-import' || reason === 'inline-type-only') &&
      reach !== undefined &&
      isSharedPath(target)
    ) {
      reach({
        target,
        from: path,
        line: lineOf(span.value, occurrence),
        specifier: span.value,
        via: path,
      });
      continue;
    }
    if (reason !== undefined)
      violations.push({
        path,
        line: lineOf(span.value, occurrence),
        specifier: span.value,
        reason,
      });
  }
  if (lexed.globs === 'unreadable') return 'unreadable';
  const calls = [...(maskComments(source) ?? source).matchAll(GLOB_CALL)];
  lexed.globs.forEach((call, index) => {
    const reaching = call.patterns.find((pattern) =>
      globReachesKernel(path, pattern, call.base, root),
    );
    if (reaching !== undefined)
      violations.push({
        path,
        line: globLine(source, calls, index, lexed.globs.length),
        specifier: reaching,
        reason: 'glob',
      });
  });
  return violations;
}

/**
 * The line of the `index`-th glob call. Calls are matched to the original
 * source by position when it shows exactly as many `import.meta.glob(` texts
 * as esbuild's output has calls; otherwise (one mentioned in JSX text, say) the
 * finding is reported on line 1 rather than on a wrong line.
 */
function globLine(
  source: string,
  calls: readonly RegExpExecArray[],
  index: number,
  count: number,
): number {
  if (calls.length !== count) return 1;
  const at = calls[index]!.index;
  let line = 1;
  for (let j = 0; j < at; j++) if (source.charCodeAt(j) === 10) line++;
  return line;
}

/**
 * Directory levels below `app/` the walk descends. Route trees are shallow; the
 * bound exists so a symlinked directory loop ends instead of recursing forever.
 */
const MAX_PAGE_DEPTH = 32;

/**
 * Directories one walk reads, aliases included. Every path a symlink gives a
 * directory is walked unless it closes a cycle, and without `realPath` a cycle
 * cannot be recognised at all, so cross-links can multiply the walk; this bound
 * ends it whatever the links do, reporting the cut-off prefix as unreadable.
 */
const MAX_PAGE_DIRECTORIES = 4096;

/** One walk's state: what it has collected so far. */
interface PageWalk {
  readonly fs: IFileSystem;
  readonly dir: string;
  /** The canonical project root, null on resolution failure, undefined without realPath. */
  readonly projectReal: string | null | undefined;
  /** Each page as walked, with its real path when `realPath` resolved one. */
  readonly pages: { readonly path: string; readonly real?: string }[];
  readonly unreadable: string[];
  directories: number;
  appReal?: string;
}

/** Whether a path below `app/` (starting with `/`) matches React Router's two server-only rules. */
function serverOnlyInApp(inApp: string): boolean {
  return SERVER_FILE.test(inApp) || SERVER_DIRECTORY.test(inApp);
}

/**
 * Whether a page file is a React Router server-only module under both of the
 * ids a bundler may test: its real path (Vite's default) and the path it was
 * reached by (`resolve.preserveSymlinks: true`). A file server-only under only
 * one of them is scanned, so a symlink cannot move a page out of the check.
 *
 * @param walk - The walk, holding the real path of `app/`
 * @param relative - The page's path as walked, starting with `app/`
 * @param real - The page's real path, already confirmed inside `app/`
 * @returns `true` only when both paths are a `.server` file or under a `.server/` directory
 */
function isServerOnly(walk: PageWalk, relative: string, real: string): boolean {
  // realInsideApp records app/'s real path before it confirms any path inside it.
  return (
    serverOnlyInApp(real.slice(walk.appReal!.length)) &&
    serverOnlyInApp(relative.slice('app'.length))
  );
}

/**
 * Whether a canonical path is strictly below the canonical project root. Both
 * sides are normalized first: `realPath` answers in native form (`C:\…` on
 * Windows), and these comparisons are `/`-separated.
 */
function isBelowProject(real: string, projectReal: string): boolean {
  const base = memberPath(projectReal);
  const prefix = base.endsWith('/') ? base : `${base}/`;
  const normalized = memberPath(real);
  return normalized !== base && normalized.startsWith(prefix);
}

/**
 * Resolves a path through `realPath`. The first path is `app/` itself, which
 * must resolve to the project root or a directory inside it. Later paths
 * must stay inside the resolved `app/`. Returns 'missing' for a path that is
 * gone and 'outside' if containment cannot be established.
 */
async function realInsideApp(
  walk: PageWalk,
  realPath: NonNullable<IFileSystem['realPath']>,
  path: string,
): Promise<string | 'missing' | 'outside'> {
  let real: string;
  try {
    // Normalized once here: every comparison below, and the copies the walk
    // keeps (`appReal`, a page's `real`), are `/`-separated, never the native
    // form Windows answers (`C:\…`).
    real = memberPath(await realPath(path));
  } catch (cause) {
    return isMissingPath(cause) ? 'missing' : 'outside';
  }
  const { projectReal } = walk;
  if (projectReal === null || projectReal === undefined) return 'outside';
  if (walk.appReal === undefined) {
    if (real !== projectReal && !isBelowProject(real, projectReal)) return 'outside';
    walk.appReal = real;
  }
  return real === walk.appReal || real.startsWith(`${walk.appReal}/`) ? real : 'outside';
}

/**
 * Collects every page file under `app/` into the walk. Anything the walk cannot
 * read safely is collected as unreadable (E018) rather than read or skipped, so
 * none becomes a silent pass: a page over {@linkcode MAX_EXISTING_FILE_BYTES}, a
 * directory past {@linkcode MAX_PAGE_DEPTH} or beyond
 * {@linkcode MAX_PAGE_DIRECTORIES}, a directory or page a symlink places outside
 * `app/`, an `app/` that cannot be verified inside the project, and an entry
 * whose `stat` or `readdir` fails (`ELOOP`, `EACCES`).
 *
 * Every path a symlink gives a directory is walked, because under
 * `resolve.preserveSymlinks` each is its own module id and resolves relative
 * imports from its own location. With `realPath` available a directory is
 * skipped only when its real path is one of its own ancestors' (a link cycle
 * such as `app/x -> .`); without it the directory bound ends the walk.
 *
 * @param walk - The walk's shared state
 * @param prefix - The directory as walked, starting with `app`
 * @param depth - Directories below `app/`
 * @param ancestors - Real paths of the directories from `app/` down to this one's parent
 */
async function pageFiles(
  walk: PageWalk,
  prefix: string,
  depth = 0,
  ancestors: ReadonlySet<string> = new Set(),
): Promise<void> {
  const { fs, dir } = walk;
  const path = joinPath(dir, prefix);
  if (walk.directories >= MAX_PAGE_DIRECTORIES) {
    walk.unreadable.push(prefix);
    return;
  }
  walk.directories += 1;
  let below = ancestors;
  if (fs.realPath !== undefined) {
    const real = await realInsideApp(walk, fs.realPath.bind(fs), path);
    if (real === 'missing') return;
    if (real === 'outside') {
      walk.unreadable.push(prefix);
      return;
    }
    // Only a cycle is skipped: a second, non-cycle path to a real directory is a
    // second module location under preserveSymlinks, so it is scanned too.
    if (ancestors.has(real)) return;
    below = new Set([...ancestors, real]);
  }
  let entries: readonly string[];
  try {
    entries = await fs.readdir(path);
  } catch (cause) {
    if (!isMissingPath(cause)) walk.unreadable.push(prefix);
    return;
  }
  for (const entry of entries) {
    const relative = `${prefix}/${entry}`;
    let stat: Awaited<ReturnType<IFileSystem['stat']>>;
    try {
      stat = await fs.stat(joinPath(dir, relative));
    } catch {
      walk.unreadable.push(relative);
      continue;
    }
    if (stat.isDirectory) {
      if (depth >= MAX_PAGE_DEPTH) walk.unreadable.push(relative);
      else await pageFiles(walk, relative, depth + 1, below);
    } else if (stat.isFile && PAGE_FILE.test(entry)) {
      // A page file linked from outside `app/` is bundled like any other, so it
      // is resolved too: one that leaves `app/` is reported, never scanned as a page.
      const real =
        fs.realPath === undefined
          ? undefined
          : await realInsideApp(walk, fs.realPath.bind(fs), joinPath(dir, relative));
      const outside = real === 'outside';
      // React Router tests the module id: the real path by default, the walked path
      // under preserveSymlinks. Only a file server-only under both is skipped. A link
      // inside a `.server/` directory that leaves app/ stays reported above.
      if (
        real !== undefined &&
        real !== 'missing' &&
        !outside &&
        isServerOnly(walk, relative, real)
      )
        continue;
      if (outside || stat.size > MAX_EXISTING_FILE_BYTES) walk.unreadable.push(relative);
      else
        walk.pages.push(
          real === undefined || real === 'missing' ? { path: relative } : { path: relative, real },
        );
    }
  }
}

/**
 * Loads shared by several walked paths. A key one path uses is never held; a
 * key several paths use is held from its first take to its last, then dropped,
 * so a project without aliases holds one page at a time.
 *
 * @internal - exported for its unit test, not from the package index
 */
export class SharedLoads<T> {
  readonly #remaining = new Map<string, number>();
  readonly #held = new Map<string, T>();

  /** @param keys - Every key the walk will take, once per path; undefined is never shared */
  constructor(keys: Iterable<string | undefined>) {
    for (const key of keys)
      if (key !== undefined) this.#remaining.set(key, (this.#remaining.get(key) ?? 0) + 1);
  }

  /** Loads currently held. */
  get size(): number {
    return this.#held.size;
  }

  /**
   * The load for one path: the held one for a shared key, else a fresh one.
   *
   * @param key - The path's key, or undefined for a path that is never shared
   * @param load - Starts the load
   * @returns The load
   */
  take(key: string | undefined, load: () => T): T {
    if (key === undefined) return load();
    const left = this.#remaining.get(key)! - 1;
    this.#remaining.set(key, left);
    const held = this.#held.get(key);
    const value = held ?? load();
    if (left === 0) this.#held.delete(key);
    else if (held === undefined) this.#held.set(key, value);
    return value;
  }
}

/** The result of scanning a project's pages. */
export interface PageImportScan {
  readonly violations: readonly PageImportViolation[];
  /** `fetch` calls of the application's own `/api/` (W007). */
  readonly fetches: readonly PageApiFetch[];
  /** Pages the lexer could not read, reported rather than passed. */
  readonly unreadable: readonly string[];
}

/**
 * Scans page modules under `app/` for kernel value imports and for `fetch` calls of
 * the application's own `/api/` (W007), excluding React Router
 * `.server` files and directories only after realpath confirms containment in `app/`.
 * With realPath, the scan reports `app/` as unreadable if the project root cannot
 * be resolved. A project without `app/` has no pages and yields nothing.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root
 * @param onTimeout - Records the reason a timed-out page or shared module could not be read
 * @returns The violations and the unreadable pages
 */
export async function scanPageImports(
  fs: IFileSystem,
  dir: string,
  onTimeout?: (path: string, reason: ConfigParseTimeoutReason) => void,
): Promise<PageImportScan> {
  const violations: PageImportViolation[] = [];
  const fetches: PageApiFetch[] = [];
  const sharedQueue: SharedReach[] = [];
  const sharedReachKeys = new Set<string>();
  let projectReal: string | null | undefined;
  try {
    const real = await fs.realPath?.(dir);
    // Normalized so the walk's comparisons are separator-independent (Windows
    // answers `C:\…`).
    projectReal = real === undefined ? undefined : memberPath(real);
  } catch {
    projectReal = null;
  }
  const walk: PageWalk = { fs, dir, projectReal, pages: [], unreadable: [], directories: 0 };
  await pageFiles(walk, 'app');
  const unreadable = walk.unreadable.sort();
  const decoder = new TextDecoder();
  const resolveToken = tokenResolverFor(fs, dir);
  const root = dir.replace(/\/+$/, '');
  // Every symlink path to a file is scanned, so a file several paths reach is read
  // and lexed once, keyed by loader and real path; only resolving its specifiers
  // happens per path.
  const keyOf = ({ path, real }: { path: string; real?: string }): string | undefined =>
    real === undefined ? undefined : `${loaderFor(path)}\0${real}`;
  const shared = new SharedLoads<Promise<LexedPage | 'unreadable' | undefined>>(
    walk.pages.map(keyOf),
  );
  const load = async (path: string): Promise<LexedPage | 'unreadable' | undefined> => {
    let source: string;
    try {
      source = decoder.decode(await fs.readFile(joinPath(dir, path)));
    } catch {
      return undefined;
    }
    return lexPage(path, source, onTimeout);
  };
  for (const page of walk.pages.sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const loading = shared.take(keyOf(page), () => load(page.path));
    // A page `stat` could see may still fail to read (EACCES, or removed since
    // the walk): it is reported like any other page the check cannot read.
    const lexed = await loading;
    const result =
      lexed === undefined || lexed === 'unreadable'
        ? 'unreadable'
        : await resolvePage(page.path, lexed, root, resolveToken, (reached) => {
            // One reach per page and target: repeats add nothing the walk reports.
            const key = `${reached.from}\0${reached.target}`;
            if (sharedReachKeys.has(key)) return;
            sharedReachKeys.add(key);
            sharedQueue.push(reached);
          });
    if (result === 'unreadable') unreadable.push(page.path);
    else append(violations, result);
    if (lexed !== undefined && lexed !== 'unreadable') {
      // The lexer already read this output for imports, so it cannot refuse it here.
      const calls = pageApiFetches(page.path, lexed.emitted, lexed.mappings);
      if (calls !== 'unreadable') append(fetches, calls);
    }
  }
  const sharedScan = await scanShared(fs, dir, root, projectReal, sharedQueue, onTimeout);
  append(violations, sharedScan.violations);
  append(unreadable, sharedScan.unreadable);
  return { violations, fetches, unreadable };
}

/**
 * Appends one list to another without spreading it into `push`, which takes its
 * items as call arguments and overflows the stack past about 100,000 of them.
 */
function append<T>(target: T[], items: readonly T[]): void {
  for (const item of items) target.push(item);
}

/** The directory a page may import data modules from by value (plan D10). */
const SHARED_DIR = 'src/shared';

/**
 * The most findings one module contributes from the shared walk, refused and
 * missing imports alike; one is enough to fail the check.
 */
export const MAX_FINDINGS_PER_SHARED_FILE = 100;

/** Shared modules one run reads at most; the next is reported unreadable (E018). */
export const MAX_SHARED_FILES = 512;

/**
 * `@setu-ts/*` subpaths a shared module may import: the documented browser-safe
 * entry points. Every other `@setu-ts/*` specifier is server code.
 */
export const BROWSER_SAFE_SUBPATHS: ReadonlySet<string> = new Set([
  '@setu-ts/localization-plugin/format',
]);

/** Specifier prefixes that name runtime modules a browser cannot load. */
const RUNTIME_PREFIXES = ['node:', 'bun:', 'npm:', 'jsr:', 'deno:'];

/**
 * Suffixes tried, in order, for a shared import: the path as written, the
 * extensions the page scan's token resolver tries, then a directory's index.
 */
const SHARED_EXTENSIONS = [
  '',
  '.mjs',
  '.js',
  '.mts',
  '.ts',
  '.tsx',
  '/index.mjs',
  '/index.js',
  '/index.mts',
  '/index.ts',
  '/index.tsx',
];

/** A JSON file a shared module imports: data the bundler inlines, with no imports of its own. */
const JSON_MODULE = /\.json$/;

/** One import that reached a module under `src/shared/`. */
interface SharedReach {
  /** The project-relative module path as written, before extension resolution. */
  readonly target: string;
  /** The file whose import reached it. */
  readonly from: string;
  readonly line: number;
  readonly specifier: string;
  /** The page whose import started the chain. */
  readonly via: string;
}

/** Whether a project-relative path lies under `src/shared/`. */
function isSharedPath(path: string): boolean {
  return path.startsWith(`${SHARED_DIR}/`);
}

/**
 * Whether a bare specifier is one a shared module may import: an npm package
 * that is not a Node builtin, a runtime-prefixed module, or a `@setu-ts/*`
 * package outside {@linkcode BROWSER_SAFE_SUBPATHS}. Whether that npm package
 * runs in a browser is not judged (plan D17).
 *
 * @param specifier - A bare specifier
 * @returns Whether a browser bundle may carry it
 */
export function sharedBareAllowed(specifier: string): boolean {
  if (RUNTIME_PREFIXES.some((prefix) => specifier.startsWith(prefix))) return false;
  if (specifier.startsWith('@setu-ts/')) return BROWSER_SAFE_SUBPATHS.has(specifier);
  const name = specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/')
    : specifier.split('/')[0]!;
  return !builtinModules.includes(name);
}

/**
 * Tries the shared extensions over a normalized target by `stat` alone: the
 * resolution the scan keeps on filesystems without `realPath`, where there is
 * no containment to verify.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root
 * @param normalized - The normalized project-relative target
 * @returns The resolved project-relative file, `missing`, or `unreadable`
 */
async function statSharedExtensions(
  fs: IFileSystem,
  dir: string,
  normalized: string,
): Promise<string | 'missing' | 'unreadable'> {
  for (const extension of SHARED_EXTENSIONS) {
    const path = `${normalized}${extension}`;
    let stat: Awaited<ReturnType<IFileSystem['stat']>>;
    try {
      stat = await fs.stat(joinPath(dir, path));
    } catch (cause) {
      if (isMissingPath(cause)) continue;
      return 'unreadable';
    }
    if (stat.isDirectory) continue;
    if (!stat.isFile || stat.size > MAX_EXISTING_FILE_BYTES) return 'unreadable';
    return path;
  }
  return 'missing';
}

/**
 * Resolves a shared import to the file a bundler would load, trying the
 * extensions the page scan tries. A target whose dot segments climb out of
 * `src/shared/` is `missing` without any filesystem probe, so an existing and
 * a missing file outside the shared directory are reported identically. Over a
 * verified shared root, each directory of the normalized target is entered
 * through a name the verified directory above it lists, and each candidate is
 * resolved through the real path of a listed name checked against that root:
 * the filesystem is only ever asked about names listed inside a directory
 * already verified inside `src/shared/`, so whether a path outside the project
 * exists never changes the answer. A file a symlink places outside
 * `src/shared/` is `outside`. A missing file or shared root is `missing`; an
 * unverified shared root makes the import `unreadable` before any file is
 * probed.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root
 * @param target - The project-relative module a page reached
 * @param sharedReal - The shared root's verified real path, `null` when the
 *   root cannot be verified, `undefined` without realPath
 * @param cache - Directories already listed and verified during this scan
 */
async function resolveSharedFile(
  fs: IFileSystem,
  dir: string,
  target: string,
  sharedReal: string | null | undefined,
  cache: ListedCache,
): Promise<string | 'missing' | 'outside' | 'unreadable'> {
  if (sharedReal === null) return 'unreadable';
  if (sharedReal === 'missing') return 'missing';
  // Dot segments or a `?query` suffix can carry the raw target past the
  // lexical prefix check in the callers: normalizing first refuses a climb out
  // of src/shared/ before any probe, and only the normalized path is used from
  // here on, so a probe never learns whether a path outside the project exists.
  const normalized = normalizeRelative(target);
  if (!isSharedPath(normalized)) return 'missing';
  // Without realPath the shared root cannot be verified, so the lexical scan
  // stays; it probes the normalized path, never the raw target.
  if (sharedReal === undefined || fs.realPath === undefined)
    return statSharedExtensions(fs, dir, normalized);
  const realPath = fs.realPath.bind(fs);
  // Each directory below src/shared/ is entered through a name its verified
  // parent lists and kept only when its real path stays inside the shared
  // root, so listing the next level asks about nothing outside the project
  // (the walk shared with the E015 barrel scan).
  const walked = await resolveListedDirectory(
    fs,
    dir,
    SHARED_DIR,
    sharedReal,
    realPath,
    normalized,
    cache,
  );
  if (walked.kind !== 'ok') return walked.kind;
  // isSharedPath above guarantees at least one segment below src/shared/.
  const stem = normalized.slice(normalized.lastIndexOf('/') + 1);
  const { dir: current, listed } = walked;
  // The file: its verified directory is listed, so try the extensions
  // against the listing, probing only names the listing shows.
  // Reaching an index extension with the stem listed means the earlier
  // extensions resolved the stem to a verified directory — a listed file
  // would already have returned — so listing the stem's directory also asks
  // about nothing outside the project. Its listing serves every index
  // extension, so it is read once.
  let stemListed: readonly string[] | undefined;
  for (const extension of SHARED_EXTENSIONS) {
    const indexed = extension.startsWith('/');
    if (indexed && !listed.includes(stem)) continue;
    let names = listed;
    if (indexed) {
      if (stemListed === undefined) {
        try {
          stemListed = await fs.readdir(joinPath(dir, current, stem));
        } catch {
          return 'unreadable';
        }
      }
      names = stemListed;
    }
    const entry = indexed ? extension.slice(1) : `${stem}${extension}`;
    if (!names.includes(entry)) continue;
    // The entry sits in `current`, or in the stem's directory for an index.
    const candidate = indexed ? `${current}/${stem}/${entry}` : `${current}/${entry}`;
    let real: string;
    try {
      real = await realPath(joinPath(dir, candidate));
    } catch {
      // The name is listed in a verified directory, so a refusal here is a
      // symlink leaving src/shared/ or an unreadable path: either way the
      // answer must not depend on why.
      return 'outside';
    }
    // Normalized for the comparison only: `real` itself stays the native path
    // the filesystem answered, which the stat below opens.
    if (!memberPath(real).startsWith(`${memberPath(sharedReal)}/`)) return 'outside';
    let stat: Awaited<ReturnType<IFileSystem['stat']>>;
    try {
      stat = await fs.stat(real);
    } catch {
      // realPath just resolved the file, so a failure here is a race or a
      // refusal, not a missing extension: fail closed.
      return 'unreadable';
    }
    if (stat.isDirectory) continue;
    if (!stat.isFile || stat.size > MAX_EXISTING_FILE_BYTES) return 'unreadable';
    return `${normalized}${extension}`;
  }
  return 'missing';
}

/**
 * Checks every module under `src/shared/` a page reaches, and every shared
 * module those reach, transitively: each import must stay in `src/shared/`, be
 * a type import (erased before this sees it), or name a bare package
 * {@linkcode sharedBareAllowed} admits. A shared module is read once however
 * many paths reach it, so a cycle ends; past {@linkcode MAX_SHARED_FILES}
 * modules the rest are reported unreadable (E018) rather than passed.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root
 * @param root - The project's absolute directory
 * @param projectReal - The canonical project root, null on failure, undefined without realPath
 * @param reached - The imports pages made into `src/shared/`
 * @param onTimeout - Records why a timed-out shared module could not be read
 * @returns Violations on the shared modules, and the modules it could not read
 */
async function scanShared(
  fs: IFileSystem,
  dir: string,
  root: string,
  projectReal: string | null | undefined,
  reached: readonly SharedReach[],
  onTimeout: ((path: string, reason: ConfigParseTimeoutReason) => void) | undefined,
): Promise<{ readonly violations: PageImportViolation[]; readonly unreadable: string[] }> {
  const violations: PageImportViolation[] = [];
  const unreadable: string[] = [];
  if (reached.length === 0) return { violations, unreadable };
  // One cache for the whole scan: every shared import of one run shares each
  // verified directory's listing, however many imports reach it.
  const listedDirectories: ListedCache = new Map();
  // undefined keeps the lexical scan on adapters without realPath. A missing
  // directory leaves imports unresolved. An unverified root (null) blocks all probes below it.
  let sharedReal: string | null | undefined = projectReal === undefined ? undefined : null;
  if (typeof projectReal === 'string' && fs.realPath !== undefined) {
    try {
      // Normalized: `realPath` answers in native form (`C:\…` on Windows) and
      // the containment comparisons are `/`-separated.
      const real = memberPath(await fs.realPath(joinPath(dir, SHARED_DIR)));
      if (real === projectReal || isBelowProject(real, projectReal)) sharedReal = real;
    } catch (cause) {
      if (isMissingPath(cause)) sharedReal = 'missing';
    }
  }
  // Memory is bounded at the documented limits: the queue holds one entry per
  // importing file and target, distinct targets share the MAX_SHARED_FILES cap
  // (past it a target is reported unreadable, failing closed), and each shared
  // file contributes at most MAX_FINDINGS_PER_SHARED_FILE findings.
  const queue = [...reached];
  const queued = new Set(queue.map((entry) => `${entry.from}\0${entry.target}`));
  const targets = new Set(queue.map((entry) => entry.target));
  const visited = new Set<string>();
  // Modules whose walk stopped at the target cap: each is reported unreadable once.
  const stopped = new Set<string>();
  const enqueue = (entry: SharedReach): void => {
    // The cap is checked before anything is recorded, so names past it cost nothing.
    if (!targets.has(entry.target)) {
      if (targets.size >= MAX_SHARED_FILES) {
        if (!stopped.has(entry.from)) {
          stopped.add(entry.from);
          unreadable.push(entry.from);
        }
        return;
      }
      targets.add(entry.target);
    }
    const key = `${entry.from}\0${entry.target}`;
    if (queued.has(key)) return;
    queued.add(key);
    queue.push(entry);
  };
  // Findings each module contributes, refusals and missing imports alike.
  const findings = new Map<string, number>();
  const report = (violation: PageImportViolation): void => {
    const count = findings.get(violation.path) ?? 0;
    if (count >= MAX_FINDINGS_PER_SHARED_FILE) return;
    findings.set(violation.path, count + 1);
    violations.push(violation);
  };
  const decoder = new TextDecoder();
  // Each target is resolved once: a file importing one module many times costs
  // one set of filesystem probes, not one per import.
  const resolutions = new Map<string, Awaited<ReturnType<typeof resolveSharedFile>>>();
  // Drained with a cursor, not shift(): shift() copies the rest of the queue, so
  // draining one entry per import across many files would be quadratic.
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const next = queue[cursor]!;
    let file = resolutions.get(next.target);
    if (file === undefined) {
      file = await resolveSharedFile(fs, dir, next.target, sharedReal, listedDirectories);
      resolutions.set(next.target, file);
    }
    if (file === 'missing') {
      report({
        path: next.from,
        line: next.line,
        specifier: next.specifier,
        reason: 'unresolved',
        via: next.via,
      });
      continue;
    }
    if (file === 'outside' || file === 'unreadable') {
      unreadable.push(next.target);
      continue;
    }
    // Every visited file resolves from one of at most MAX_SHARED_FILES targets,
    // so the target cap in enqueue also bounds the files read.
    if (visited.has(file)) continue;
    visited.add(file);
    if (JSON_MODULE.test(file)) continue;
    let source: string;
    try {
      source = decoder.decode(await fs.readFile(joinPath(dir, file)));
    } catch {
      unreadable.push(file);
      continue;
    }
    const lexed = await lexPage(file, source, onTimeout);
    if (lexed === 'unreadable' || lexed.lexed.globs === 'unreadable') {
      unreadable.push(file);
      continue;
    }
    // One finding per refused specifier in this file, and at most
    // MAX_FINDINGS_PER_SHARED_FILE of them: one is enough to fail the check.
    const refused = new Set<string>();
    const refuse = (span: ISpecifierSpan, line: number, reason: PageImportReason): void => {
      const key = `${reason}\0${span.value}`;
      if (refused.has(key)) return;
      refused.add(key);
      report({ path: file, line, specifier: span.value, reason, via: next.via });
    };
    const lineOf = lineLocator(source);
    const occurrences = new Map<string, number>();
    for (const span of lexed.lexed.spans) {
      const occurrence = occurrences.get(span.value) ?? 0;
      occurrences.set(span.value, occurrence + 1);
      const line = lineOf(span.value, occurrence);
      if (span.kind === 'dynamic') {
        refuse(span, line, 'dynamic');
        continue;
      }
      const resolved = resolveSpecifier(file, span.value, root);
      if (resolved === undefined) {
        if (!sharedBareAllowed(span.value)) refuse(span, line, 'shared-import');
        continue;
      }
      if (isSharedPath(resolved))
        enqueue({ target: resolved, from: file, line, specifier: span.value, via: next.via });
      else refuse(span, line, 'shared-import');
    }
    if (lexed.lexed.globs.length > 0)
      report({
        path: file,
        line: 1,
        specifier: 'import.meta.glob',
        reason: 'glob',
        via: next.via,
      });
  }
  return { violations, unreadable };
}

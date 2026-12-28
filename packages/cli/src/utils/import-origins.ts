/**
 * Resolves the project file origins of the config's value import bindings,
 * following re-exports through the project's relative modules.
 *
 * Each origin records whether the binding reaches the file as a namespace and
 * the value names it reaches the file under. Reads stay inside the project and
 * are bounded by depth, file count, visit count, a 4 MiB parse budget and a cap
 * on filesystem lookups: each distinct `stat` and link resolution counts once,
 * a file opened through `readRegularFile` on a filesystem with `realPath`
 * counts the real path it is opened at, and no counted lookup runs once the cap
 * is spent. Two kinds are outside the cap: resolving the project root, which
 * each containment check repeats, and the checked `readTextOrEmpty` read of a
 * filesystem without `readRegularFile`.
 * Each `(fromFile, specifier)` lookup is memoized. Each `(file, name)` pair
 * records its smallest depth and is revisited only when reached at a smaller
 * depth, so a cycle ends without hiding a shorter path. A filesystem registered
 * with {@linkcode shareImportOrigins} computes the origins once per project
 * root and config source, so one diagnosis does not repeat the pass per module.
 *
 * @module
 */
import type { IFileSystem, StatResult } from '@setu-ts/common';

import { parseFile, reserveConfigParseBytes } from '../diagnostics/config-ast.ts';
import type { ConfigParser, ConfigParseBudget, ParsedFile } from '../diagnostics/config-ast.ts';
import { nameUsed } from '../diagnostics/hand-registration.ts';
import type { RegistrationFacts } from '../diagnostics/hand-registration.ts';
import { moduleExports, resolveCandidates, valueImports } from '../diagnostics/import-bindings.ts';
import type { ModuleExports } from '../diagnostics/import-bindings.ts';
import {
  assertRealPathInside,
  joinPath,
  MAX_EXISTING_FILE_BYTES,
  normalizeAbsolute,
  readTextOrEmpty,
} from './file-writer.ts';
import type { ICliFileSystem } from './file-writer.ts';
import { isMissingPath } from './filesystem-errors.ts';

/** One file an imported value binding reaches, and the names it reaches it under. */
export interface ImportOrigin {
  /** Whether the binding reaches this file as a namespace import. */
  readonly namespace: boolean;
  /** The value names the binding reaches this file under. */
  readonly names: ReadonlySet<string>;
}

/** Maximum number of re-export levels followed past the imported file. */
const MAX_IMPORT_DEPTH = 8;
/** Maximum number of distinct project files parsed while following imports. */
const MAX_IMPORT_FILES = 32;
/** Maximum number of follow visits processed for one importOrigins call. */
const MAX_IMPORT_VISITS = 256;
/** Total bytes the follow pass may parse. */
const IMPORT_PARSE_BUDGET_BYTES: number = 4 * 1024 * 1024;
/** Maximum number of filesystem lookups (`stat` or link resolution) for one pass. */
const MAX_IMPORT_LOOKUPS = 1024;

/** Origins already computed per filesystem, for filesystems that opted in. */
const SHARED_ORIGINS = new WeakMap<
  IFileSystem,
  Map<string, Promise<ReadonlyMap<string, ImportOrigin>>>
>();

/**
 * Lets every scan through this filesystem object reuse the origins computed for
 * the same project root and config source. A diagnosis builds one filesystem
 * view and scans each module through it, so the pass runs once per diagnosis;
 * a filesystem that was never registered recomputes on every call, because its
 * files may change between scans.
 *
 * @param fs - The filesystem object one diagnosis scans through
 */
export function shareImportOrigins(fs: IFileSystem): void {
  if (!SHARED_ORIGINS.has(fs)) SHARED_ORIGINS.set(fs, new Map());
}

/** Mutable origin accumulator stored while one follow pass runs. */
interface StoredOrigin {
  namespace: boolean;
  readonly names: Set<string>;
}

/** State shared by the follow pass of one importOrigins call. */
interface FollowState {
  readonly fs: ICliFileSystem;
  readonly dir: string;
  readonly parser: ConfigParser;
  readonly budget: ConfigParseBudget;
  readonly origins: Map<string, StoredOrigin>;
  readonly resolved: Map<string, string | undefined>;
  readonly stats: Map<string, Promise<StatResult>>;
  readonly realPaths: Map<string, Promise<string | undefined>>;
  readonly visited: Map<string, number>;
  readonly modules: Map<string, ModuleExports | undefined>;
  filesRead: number;
  visits: number;
  lookups: number;
}

/**
 * Whether the pass has spent its filesystem lookups.
 *
 * @param state - The follow pass state
 * @returns True once no further lookup may run
 */
function lookupsSpent(state: FollowState): boolean {
  return state.lookups >= MAX_IMPORT_LOOKUPS;
}

/**
 * Stats one absolute path once per follow pass, so several specifiers that
 * resolve to the same candidates do not repeat the metadata call.
 *
 * @param state - The follow pass state
 * @param absolute - The absolute path to stat
 * @returns The stat result, rejected as the filesystem rejected it
 */
function statOnce(state: FollowState, absolute: string): Promise<StatResult> {
  let pending = state.stats.get(absolute);
  if (pending === undefined) {
    state.lookups++;
    pending = state.fs.stat(absolute);
    state.stats.set(absolute, pending);
  }
  return pending;
}

/**
 * Resolves one absolute path's real path once per follow pass and checks that it
 * stays inside the project. Without `realPath` the path itself is used.
 *
 * @param state - The follow pass state
 * @param absolute - The absolute path to resolve
 * @returns The real path inside the project, or undefined when it leaves it or fails
 */
function realPathInside(state: FollowState, absolute: string): Promise<string | undefined> {
  if (state.fs.realPath === undefined) return Promise.resolve(absolute);
  let pending = state.realPaths.get(absolute);
  if (pending === undefined) {
    state.lookups++;
    pending = assertRealPathInside(state.fs, state.dir, absolute).catch(() => undefined);
    state.realPaths.set(absolute, pending);
  }
  return pending;
}

/**
 * Records that one binding reaches a project-relative file under a name.
 *
 * @param state - The follow pass state
 * @param file - The project-relative origin file
 * @param name - The imported name, or undefined for a namespace binding
 */
function recordOrigin(state: FollowState, file: string, name: string | undefined): void {
  let origin = state.origins.get(file);
  if (origin === undefined) {
    origin = { namespace: false, names: new Set() };
    state.origins.set(file, origin);
  }
  if (name === undefined) origin.namespace = true;
  else origin.names.add(name);
}

/**
 * Resolves one relative import specifier to the first existing candidate file
 * that is a regular file inside the project, memoized per importing file and
 * specifier for the duration of one follow pass.
 *
 * @param state - The follow pass state
 * @param fromFile - The importing file's project-relative path
 * @param specifier - The module specifier as written
 * @returns The project-relative target path, or undefined when unresolved
 */
async function resolveModuleFile(
  state: FollowState,
  fromFile: string,
  specifier: string,
): Promise<string | undefined> {
  const key = `${fromFile}\0${specifier}`;
  if (state.resolved.has(key)) return state.resolved.get(key);
  let resolved: string | undefined;
  for (const candidate of resolveCandidates(fromFile, specifier)) {
    const absolute = joinPath(state.dir, candidate);
    // Spent lookups leave this specifier unresolved without memoizing it.
    if (!state.stats.has(absolute) && lookupsSpent(state)) return undefined;
    let stat: StatResult;
    try {
      stat = await statOnce(state, absolute);
    } catch (error) {
      if (isMissingPath(error)) continue;
      state.resolved.set(key, undefined);
      return undefined;
    }
    if (!stat.isFile) continue;
    if (!state.realPaths.has(absolute) && lookupsSpent(state)) return undefined;
    if ((await realPathInside(state, absolute)) === undefined) {
      state.resolved.set(key, undefined);
      return undefined;
    }
    resolved = candidate;
    break;
  }
  state.resolved.set(key, resolved);
  return resolved;
}

/**
 * Reads one followed project file's text. When the filesystem offers
 * `readRegularFile`, the file is opened at its real path without following a
 * link, and the size cap is enforced on the open handle, so a file replaced by
 * a link, a FIFO or a larger file after it was checked is refused rather than
 * read. The path opened is the one `realPath` answers, in the filesystem's own
 * form (`C:\proj\src\x.ts` on Windows), and it must still normalize to the real
 * path checked at resolution. With `realPath`, a path that no longer does, or a
 * read after the lookups are spent, is refused. A filesystem without `readRegularFile` uses
 * the checked read of `readTextOrEmpty`, and one without `realPath` opens the
 * project path.
 *
 * @param state - The follow pass state
 * @param file - The project-relative file to read
 * @returns The text, or `''` when it cannot be read or is refused
 */
async function readFollowedText(state: FollowState, file: string): Promise<string> {
  const absolute = joinPath(state.dir, file);
  const readRegularFile = state.fs.readRegularFile;
  if (readRegularFile === undefined) return readTextOrEmpty(state.fs, state.dir, absolute);
  const real = await realPathInside(state, absolute);
  if (real === undefined) return '';
  try {
    let native = absolute;
    if (state.fs.realPath !== undefined) {
      if (lookupsSpent(state)) return '';
      state.lookups++;
      native = await state.fs.realPath(absolute);
      // A link changed since resolution: the checked real path no longer describes it.
      if (normalizeAbsolute(native) !== real) return '';
    }
    return new TextDecoder().decode(
      await readRegularFile.call(state.fs, native, MAX_EXISTING_FILE_BYTES),
    );
  } catch {
    return '';
  }
}

/**
 * Reads and parses one project file for its exports, within the file and byte
 * caps. Failures return undefined and add nothing past that file.
 *
 * @param state - The follow pass state
 * @param file - The project-relative file to read
 * @returns Its exports, or undefined when unreadable, over a cap or unparsable
 */
async function readModule(state: FollowState, file: string): Promise<ModuleExports | undefined> {
  if (state.modules.has(file)) return state.modules.get(file);
  if (state.filesRead >= MAX_IMPORT_FILES) return undefined;
  state.filesRead++;
  const source = await readFollowedText(state, file);
  let exports: ModuleExports | undefined;
  if (source !== '' && reserveConfigParseBytes(state.budget, source)) {
    const parsed = parseFile(state.parser, source, false, file);
    if (parsed !== undefined) exports = moduleExports(parsed.program);
  }
  state.modules.set(file, exports);
  return exports;
}

/**
 * Whether a module exports a name itself: by declaring it or by a named
 * re-export under that name. A star re-export alone does not count here; the
 * chain is followed for it instead.
 *
 * @param exports - The module's exports
 * @param name - The exported name
 * @returns True when the module names the export
 */
function providesName(exports: ModuleExports, name: string): boolean {
  return (
    exports.declared.has(name) || exports.reExports.some((reExport) => reExport.exported === name)
  );
}

/**
 * Follows one re-export chain from a file under one imported name.
 *
 * @param state - The follow pass state
 * @param file - The project-relative module to inspect
 * @param name - The imported name, or undefined for a namespace binding
 * @param depth - Re-export levels already taken from the imported file
 */
async function follow(
  state: FollowState,
  file: string,
  name: string | undefined,
  depth: number,
): Promise<void> {
  if (depth >= MAX_IMPORT_DEPTH) return;
  if (state.visits >= MAX_IMPORT_VISITS || lookupsSpent(state)) return;
  const key = `${file}\0${name ?? ''}`;
  const previousDepth = state.visited.get(key);
  if (previousDepth !== undefined && previousDepth <= depth) return;
  state.visited.set(key, depth);
  state.visits++;
  const exports = await readModule(state, file);
  if (exports === undefined) return;
  // A module's own export of the name hides every star re-export of it.
  const starHidden = name === 'default' || (name !== undefined && providesName(exports, name));
  for (const reExport of exports.reExports) {
    if (state.visits >= MAX_IMPORT_VISITS || lookupsSpent(state)) return;
    if (name === undefined) {
      const target = await resolveModuleFile(state, file, reExport.specifier);
      if (target === undefined) continue;
      recordOrigin(state, target, reExport.imported);
      await follow(state, target, reExport.imported, depth + 1);
      continue;
    }
    if (reExport.exported === undefined) {
      if (starHidden) continue;
      const target = await resolveModuleFile(state, file, reExport.specifier);
      if (target === undefined) continue;
      const targetExports = await readModule(state, target);
      if (targetExports !== undefined && providesName(targetExports, name))
        recordOrigin(state, target, name);
      await follow(state, target, name, depth + 1);
      continue;
    }
    if (reExport.exported !== name) continue;
    const target = await resolveModuleFile(state, file, reExport.specifier);
    if (target === undefined) continue;
    recordOrigin(state, target, reExport.imported);
    await follow(state, target, reExport.imported, depth + 1);
  }
}

/**
 * Computes the project-relative files the config's used value import bindings
 * originate from, following re-exports and recording the names each binding
 * reaches every file under.
 *
 * A binding must be used under its local name in the config's registration
 * facts. Only relative specifiers resolve, and any failure along a chain — a
 * missing file, a link outside the project, an oversized or unparsable file,
 * or a depth, file-count, visit-count, lookup or byte limit — stops that chain.
 * A timeout reports the unreadable file because callers may use the result to
 * rewrite wiring. Every direct import is resolved before any
 * chain is followed, so a long chain cannot spend the lookups a later direct
 * import needs. On a filesystem registered with {@linkcode shareImportOrigins},
 * the result is reused for the same project root and config source.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root (absolute)
 * @param source - The config source the parse came from, keying the shared result
 * @param parsed - The parsed config, or undefined when it does not parse
 * @param facts - The config's registration facts
 * @param parser - The loaded parser used to parse followed modules
 * @returns Origins keyed by project-relative file path
 * @throws {ConfigParseTimeoutError} When a followed module cannot be parsed in time
 */
export function importOrigins(
  fs: ICliFileSystem,
  dir: string,
  source: string,
  parsed: ParsedFile | undefined,
  facts: RegistrationFacts,
  parser: ConfigParser,
): Promise<ReadonlyMap<string, ImportOrigin>> {
  const shared = SHARED_ORIGINS.get(fs);
  if (shared === undefined) return computeImportOrigins(fs, dir, parsed, facts, parser);
  const key = `${dir}\0${source}`;
  let pending = shared.get(key);
  if (pending === undefined) {
    pending = computeImportOrigins(fs, dir, parsed, facts, parser);
    shared.set(key, pending);
  }
  return pending;
}

/**
 * Runs one follow pass: resolves every used direct import first, then follows
 * each one's re-export chain.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root (absolute)
 * @param parsed - The parsed config, or undefined when it does not parse
 * @param facts - The config's registration facts
 * @param parser - The loaded parser used to parse followed modules
 * @returns Origins keyed by project-relative file path
 */
async function computeImportOrigins(
  fs: ICliFileSystem,
  dir: string,
  parsed: ParsedFile | undefined,
  facts: RegistrationFacts,
  parser: ConfigParser,
): Promise<ReadonlyMap<string, ImportOrigin>> {
  const origins = new Map<string, StoredOrigin>();
  if (parsed === undefined) return origins;
  const state: FollowState = {
    fs,
    dir,
    parser,
    budget: { usedBytes: 0, limitBytes: IMPORT_PARSE_BUDGET_BYTES },
    origins,
    resolved: new Map(),
    stats: new Map(),
    realPaths: new Map(),
    visited: new Map(),
    modules: new Map(),
    filesRead: 0,
    visits: 0,
    lookups: 0,
  };
  const direct: { readonly target: string; readonly imported: string | undefined }[] = [];
  for (const binding of valueImports(parsed.program)) {
    if (!nameUsed(facts, binding.local)) continue;
    const target = await resolveModuleFile(state, '', binding.specifier);
    if (target === undefined) continue;
    recordOrigin(state, target, binding.imported);
    direct.push({ target, imported: binding.imported });
  }
  for (const { target, imported } of direct) await follow(state, target, imported, 0);
  return origins;
}

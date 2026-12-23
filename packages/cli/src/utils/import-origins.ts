/**
 * Resolves the project file origins of the config's value import bindings,
 * following re-exports through the project's relative modules.
 *
 * Each origin records whether the binding reaches the file as a namespace and
 * the value names it reaches the file under. Reads stay inside the project, are
 * bounded by depth, file count, visit count and a 4 MiB parse budget, and each
 * `(fromFile, specifier)` lookup is memoized. Each `(file, name)` pair records
 * its smallest depth and is revisited only when reached at a smaller depth, so
 * a cycle ends without hiding a shorter path.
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
import { assertRealPathInside, joinPath, readTextOrEmpty } from './file-writer.ts';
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

/** Mutable origin accumulator stored while one follow pass runs. */
interface StoredOrigin {
  namespace: boolean;
  readonly names: Set<string>;
}

/** State shared by the follow pass of one importOrigins call. */
interface FollowState {
  readonly fs: IFileSystem;
  readonly dir: string;
  readonly parser: ConfigParser;
  readonly budget: ConfigParseBudget;
  readonly origins: Map<string, StoredOrigin>;
  readonly resolved: Map<string, string | undefined>;
  readonly stats: Map<string, Promise<StatResult>>;
  readonly visited: Map<string, number>;
  readonly modules: Map<string, ModuleExports | undefined>;
  filesRead: number;
  visits: number;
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
    pending = state.fs.stat(absolute);
    state.stats.set(absolute, pending);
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
    let stat: StatResult;
    try {
      stat = await statOnce(state, absolute);
    } catch (error) {
      if (isMissingPath(error)) continue;
      state.resolved.set(key, undefined);
      return undefined;
    }
    if (!stat.isFile) continue;
    if (state.fs.realPath !== undefined) {
      try {
        await assertRealPathInside(state.fs, state.dir, absolute);
      } catch {
        state.resolved.set(key, undefined);
        return undefined;
      }
    }
    resolved = candidate;
    break;
  }
  state.resolved.set(key, resolved);
  return resolved;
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
  const source = await readTextOrEmpty(state.fs, state.dir, joinPath(state.dir, file));
  let exports: ModuleExports | undefined;
  if (source !== '' && reserveConfigParseBytes(state.budget, source)) {
    const parsed = parseFile(state.parser, source);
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
  if (state.visits >= MAX_IMPORT_VISITS) return;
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
    if (state.visits >= MAX_IMPORT_VISITS) return;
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
 * or a depth, file-count, visit-count or byte limit — stops that chain without
 * inventing another origin.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root (absolute)
 * @param parsed - The parsed config, or undefined when it does not parse
 * @param facts - The config's registration facts
 * @param parser - The loaded parser used to parse followed modules
 * @returns Origins keyed by project-relative file path
 */
export async function importOrigins(
  fs: IFileSystem,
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
    visited: new Map(),
    modules: new Map(),
    filesRead: 0,
    visits: 0,
  };
  for (const binding of valueImports(parsed.program)) {
    if (!nameUsed(facts, binding.local)) continue;
    const target = await resolveModuleFile(state, '', binding.specifier);
    if (target === undefined) continue;
    recordOrigin(state, target, binding.imported);
    await follow(state, target, binding.imported, 0);
  }
  return origins;
}

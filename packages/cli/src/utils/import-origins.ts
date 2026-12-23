/**
 * Resolves the project file origins of the config's value import bindings,
 * following re-exports through the project's relative modules.
 *
 * The hand-registration module rule counts an artifact as registered by hand
 * when the config uses any value binding it imports from the artifact's own
 * file, directly or through re-exports. Reads stay inside the project, are
 * bounded by depth, file count and a 4 MiB parse budget, and every
 * `(file, name)` pair is visited once so a re-export cycle ends.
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

/** Maximum number of re-export levels followed past the imported file. */
const MAX_IMPORT_DEPTH = 8;
/** Maximum number of distinct project files parsed while following imports. */
const MAX_IMPORT_FILES = 32;
/** Total bytes the follow pass may parse. */
const IMPORT_PARSE_BUDGET_BYTES: number = 4 * 1024 * 1024;

/** State shared by the follow pass of one importOrigins call. */
interface FollowState {
  readonly fs: IFileSystem;
  readonly dir: string;
  readonly parser: ConfigParser;
  readonly budget: ConfigParseBudget;
  readonly origins: Set<string>;
  readonly visited: Set<string>;
  readonly modules: Map<string, ModuleExports | undefined>;
  filesRead: number;
}

/**
 * Resolves one relative import specifier to the first existing candidate file
 * that is a regular file inside the project.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root (absolute)
 * @param fromFile - The importing file's project-relative path
 * @param specifier - The module specifier as written
 * @returns The project-relative target path, or undefined when unresolved
 */
async function resolveModuleFile(
  fs: IFileSystem,
  dir: string,
  fromFile: string,
  specifier: string,
): Promise<string | undefined> {
  for (const candidate of resolveCandidates(fromFile, specifier)) {
    const absolute = joinPath(dir, candidate);
    let stat: StatResult;
    try {
      stat = await fs.stat(absolute);
    } catch (error) {
      if (isMissingPath(error)) continue;
      return undefined;
    }
    if (!stat.isFile) continue;
    if (fs.realPath !== undefined) {
      try {
        await assertRealPathInside(fs, dir, absolute);
      } catch {
        return undefined;
      }
    }
    return candidate;
  }
  return undefined;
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
  const key = `${file}\0${name ?? ''}`;
  if (state.visited.has(key)) return;
  state.visited.add(key);
  const exports = await readModule(state, file);
  if (exports === undefined) return;
  for (const reExport of exports.reExports) {
    if (name === undefined) {
      const target = await resolveModuleFile(state.fs, state.dir, file, reExport.specifier);
      if (target === undefined) continue;
      state.origins.add(target);
      await follow(state, target, reExport.imported, depth + 1);
      continue;
    }
    if (reExport.exported === undefined) {
      if (name === 'default') continue;
      const target = await resolveModuleFile(state.fs, state.dir, file, reExport.specifier);
      if (target === undefined) continue;
      const targetExports = await readModule(state, target);
      if (targetExports !== undefined && targetExports.declared.has(name))
        state.origins.add(target);
      await follow(state, target, name, depth + 1);
      continue;
    }
    if (reExport.exported !== name) continue;
    const target = await resolveModuleFile(state.fs, state.dir, file, reExport.specifier);
    if (target === undefined) continue;
    state.origins.add(target);
    await follow(state, target, reExport.imported, depth + 1);
  }
}

/**
 * Computes the set of project-relative files the config's used value import
 * bindings originate from, following re-exports.
 *
 * A binding must be used under its local name in the config's registration
 * facts. Only relative specifiers resolve, and any failure along a chain — a
 * missing file, a link outside the project, an oversized or unparsable file,
 * or a depth, file-count or byte limit — stops that chain without inventing
 * another origin.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root (absolute)
 * @param parsed - The parsed config, or undefined when it does not parse
 * @param facts - The config's registration facts
 * @param parser - The loaded parser used to parse followed modules
 * @returns The origin file paths, relative to the project root
 */
export async function importOrigins(
  fs: IFileSystem,
  dir: string,
  parsed: ParsedFile | undefined,
  facts: RegistrationFacts,
  parser: ConfigParser,
): Promise<ReadonlySet<string>> {
  const origins = new Set<string>();
  if (parsed === undefined) return origins;
  const state: FollowState = {
    fs,
    dir,
    parser,
    budget: { usedBytes: 0, limitBytes: IMPORT_PARSE_BUDGET_BYTES },
    origins,
    visited: new Set(),
    modules: new Map(),
    filesRead: 0,
  };
  for (const binding of valueImports(parsed.program)) {
    if (!nameUsed(facts, binding.local)) continue;
    const target = await resolveModuleFile(fs, dir, '', binding.specifier);
    if (target === undefined) continue;
    origins.add(target);
    await follow(state, target, binding.imported, 0);
  }
  return origins;
}

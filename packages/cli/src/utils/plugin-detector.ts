/**
 * Detects installed `@setu-ts` packages by reading a project manifest.
 *
 * @module
 */

import type { IFileSystem } from '@setu-ts/common';
import { joinPath } from './file-writer.ts';
import { readJsonManifest } from './manifest-reader.ts';

const SCOPE = '@setu-ts/';

/**
 * Reads and parses a JSON manifest.
 *
 * @param fs - The filesystem to read through
 * @param path - The manifest path
 * @returns The parsed object, or undefined when missing or malformed
 */
async function readManifest(
  fs: IFileSystem,
  path: string,
): Promise<Record<string, unknown> | undefined> {
  const read = await readJsonManifest(fs, path);
  return read.kind === 'ok' && typeof read.value === 'object' && read.value !== null
    ? (read.value as Record<string, unknown>)
    : undefined;
}

/**
 * Collects the bare package names of every `@setu-ts/*` key in a record.
 *
 * @param source - A record whose keys are package specifiers
 * @param into - The set to add to
 */
function collectScoped(source: unknown, into: Set<string>): void {
  if (typeof source !== 'object' || source === null) return;
  for (const key of Object.keys(source)) {
    if (key.startsWith(SCOPE)) {
      const name = key.slice(SCOPE.length);
      if (name !== '' && !name.includes('/')) into.add(name);
    }
  }
}

/**
 * The `@setu-ts` packages a pair of parsed manifests declares.
 *
 * `deno` decides when it declares any scoped package: its `imports` map is then
 * the only source. Otherwise `pkg` decides through `dependencies` and
 * `devDependencies`. The returned set belongs to the caller.
 *
 * @param deno - The parsed `deno.json`/`deno.jsonc` object, or undefined when absent
 * @param pkg - The parsed `package.json` object, or undefined when absent
 * @returns The bare package names, e.g. `auth-plugin`
 */
export function pluginsFromManifests(
  deno: Record<string, unknown> | undefined,
  pkg: Record<string, unknown> | undefined,
): ReadonlySet<string> {
  const plugins = new Set<string>();
  if (deno !== undefined) {
    collectScoped(deno['imports'], plugins);
    if (plugins.size > 0) return plugins;
  }
  if (pkg !== undefined) {
    collectScoped(pkg['dependencies'], plugins);
    collectScoped(pkg['devDependencies'], plugins);
  }
  return plugins;
}

/**
 * Detects the `@setu-ts` packages a directory declares, through a reader the
 * caller supplies.
 *
 * This is the read order `detectPlugins` uses, shared so a command that must
 * refuse an unreadable manifest — instead of folding it into "declares nothing"
 * the way the lenient detector does — takes its facts from the same sequence:
 * `deno.json`, then `deno.jsonc` when the first is absent, then `package.json`
 * only when the Deno manifests declare no package.
 *
 * @param read - Reads one manifest by filename; `undefined` when it is absent
 * @returns The bare package names found (e.g. `auth-plugin`, `cqrs-plugin`)
 */
export async function detectPluginsWith(
  read: (name: string) => Promise<Record<string, unknown> | undefined>,
): Promise<ReadonlySet<string>> {
  const deno = (await read('deno.json')) ?? (await read('deno.jsonc'));
  const fromDeno = pluginsFromManifests(deno, undefined);
  if (fromDeno.size > 0) return fromDeno;
  return pluginsFromManifests(deno, await read('package.json'));
}

/**
 * Detects the `@setu-ts` packages a project depends on.
 *
 * Reads `deno.json` (its `imports` map) and, when that is absent or carries no
 * scoped entries, `package.json` (`dependencies` + `devDependencies`).
 * Detection never boots or imports the target project.
 *
 * JSONC comments and trailing commas are accepted for reads. Writing commands
 * classify the project first and report malformed manifests by path, so an
 * unreadable manifest never turns into a misleading plugin-not-installed gate.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project directory to scan
 * @returns The bare package names found (e.g. `auth-plugin`, `cqrs-plugin`)
 */
export async function detectPlugins(fs: IFileSystem, dir: string): Promise<ReadonlySet<string>> {
  return await detectPluginsWith((name) => readManifest(fs, joinPath(dir, name)));
}

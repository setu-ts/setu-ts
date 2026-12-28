/**
 * Whether a member's `setu.config.ts` reaches a plugin, answered by esbuild: the
 * config is bundled in memory (`bundle`, `write: false`) and never written.
 *
 * The plugin's package — by its name, or through `npm:`/`jsr:` with a version —
 * resolves to a virtual stand-in whose export returns a marker string. esbuild
 * resolves every alias, namespace import, re-export and spread to that one export
 * and tree-shakes what the config's code does not reach, so the marker survives
 * in the output when reachable code references the plugin: in a module the
 * config imports, an exported function nothing calls is dropped while a top-level
 * call is kept. The config's own exports are all kept (they are the bundle's
 * entry), so a reference in any of them counts, called or not. No hand-written
 * scanner reads the modules, so no construct makes the answer "not found" by
 * giving up.
 *
 * Relative imports are read through the CLI's {@link IFileSystem} (the graph is
 * the one the CLI's own reads see, the test filesystem included). The check
 * resolves nothing else itself — package managers and import maps (scopes,
 * overrides, catalogs, workspace links) each have rules of their own — so it
 * fails closed: only builtins, `node:`/`bun:` specifiers and framework
 * `@setu-ts/*` packages that cannot register the plugin (by name or through
 * `npm:`/`jsr:`) stay external unread, and every other import the bundle does not
 * read is reported: a relative or absolute import that names no readable file or
 * leaves the workspace, a module reached through any symbolic link (even one that
 * stays inside), a module that does not parse, a URL import, a framework package
 * that can register the plugin, and any other package (by name or through
 * `npm:`/`jsr:`) or alias. A check that finds no reference cannot rule one
 * out in any of them.
 *
 * @module
 */

import { build } from 'esbuild';
import type { BuildOptions, BuildResult, Loader, Plugin } from 'esbuild';
import type { IFileSystem } from '@setu-ts/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import { builtinModules } from 'node:module';
import {
  assertInsideProject,
  dirName,
  joinPath,
  readExistingText,
  resolveDir,
} from '../utils/file-writer.ts';
import { parsesCleanly, SILENCED_WARNINGS } from '../utils/esbuild-guard.ts';

const BUILTINS = new Set(builtinModules);

/** The esbuild entry, injectable so a test can observe or replace the call. */
export type ConfigBundler = (options: BuildOptions) => Promise<BuildResult>;

/** Whether the config's code reaches the plugin, and what the bundle could not read. */
export interface PluginReach {
  /** True when code reachable from the config references the plugin's export. */
  readonly reached: boolean;
  /**
   * Imports the bundle did not read: a relative or absolute specifier with its
   * importer, a module path marked `(unreadable)` or `(through a symbolic link or
   * not resolvable, not read)`, or a bare specifier marked as a URL import, a
   * package that can register the plugin, or a package or alias.
   */
  readonly unresolved: readonly string[];
}

const NAMESPACE = 'setu-fs';
const PLUGIN_NAMESPACE = 'setu-plugin';
const MARKER = '__setu_plugin_reached__';

/** The extensions a relative specifier is tried with, in TypeScript's order. */
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

/**
 * The loader for a module path, or `empty` for a file esbuild need not parse
 * (a stylesheet, an asset): it cannot reference a plugin.
 *
 * @param path - The module path
 * @returns The esbuild loader
 */
export function loaderFor(path: string): Loader {
  if (/\.(?:ts|mts|cts)$/.test(path)) return 'ts';
  if (path.endsWith('.tsx')) return 'tsx';
  if (path.endsWith('.jsx')) return 'jsx';
  if (/\.(?:js|mjs|cjs)$/.test(path)) return 'js';
  if (path.endsWith('.json')) return 'json';
  return 'empty';
}

/**
 * The files a relative specifier may name, in the order TypeScript resolves them:
 * the path as written, a `.js` family extension swapped for its TypeScript twin,
 * each extension appended, then a directory's `index`.
 *
 * @param base - The specifier resolved against its importer's directory
 * @returns The candidate paths
 */
export function candidatePaths(base: string): readonly string[] {
  const swapped = /\.(m|c)?js$/.test(base)
    ? [
        base
          .replace(/\.js$/, '.ts')
          .replace(/\.mjs$/, '.mts')
          .replace(/\.cjs$/, '.cts'),
      ]
    : [];
  return [
    base,
    ...swapped,
    ...EXTENSIONS.map((extension) => `${base}${extension}`),
    ...EXTENSIONS.map((extension) => joinPath(base, `index${extension}`)),
  ];
}

/**
 * Why a bare specifier is not read, or undefined when it stays external: a
 * builtin, or a framework package that cannot register the plugin, by its name
 * or through `npm:`/`jsr:`. Any other package — through a registry specifier or
 * not — and any alias is reported, and so is a framework package in `registers`.
 *
 * @param specifier - The bare import specifier
 * @param registers - Framework packages that can register the plugin themselves
 * @returns The reason it is not read, or undefined
 */
export function unreadBareImport(
  specifier: string,
  registers: readonly string[] = [],
): string | undefined {
  if (/^(?:node|bun):/.test(specifier)) return undefined;
  const registry = registryPackage(specifier);
  if (registry === undefined && /^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier)) return 'a URL import';
  const name =
    registry ??
    (specifier.startsWith('@')
      ? specifier.split('/').slice(0, 2).join('/')
      : specifier.split('/')[0]!);
  if (registers.includes(name)) return 'a package that can register it';
  if (name.startsWith('@setu-ts/')) return undefined;
  if (registry === undefined && BUILTINS.has(name)) return undefined;
  return 'a package or alias';
}

/**
 * The package a registry specifier names: `npm:` or `jsr:`, then a name, an
 * optional version and an optional subpath.
 *
 * @param specifier - An import specifier
 * @returns The package name, or undefined
 */
export function registryPackage(specifier: string): string | undefined {
  const match = /^(?:npm|jsr):\/?((?:@[^/@]+\/)?[^/@]+)/.exec(specifier);
  return match === null ? undefined : match[1];
}

/**
 * Whether a specifier imports `packageName`: by its name or a subpath of it, or
 * through `npm:`/`jsr:` with a version.
 *
 * @param specifier - An import specifier
 * @param packageName - The package
 * @returns Whether it names that package
 */
export function namesPackage(specifier: string, packageName: string): boolean {
  return (
    specifier === packageName ||
    specifier.startsWith(`${packageName}/`) ||
    registryPackage(specifier) === packageName
  );
}

async function isFile(fs: IFileSystem, path: string): Promise<boolean> {
  try {
    return (await fs.stat(path)).isFile;
  } catch {
    return false;
  }
}

/**
 * Whether code reachable from `configPath` references `symbol` exported by
 * `packageName`.
 *
 * @param fs - The filesystem every project module is read through
 * @param root - The workspace root, which no read leaves: a module reached through
 *   a symbolic link is reported, not read, as the CLI's writes refuse one
 * @param configPath - The member's `setu.config.ts` (absolute)
 * @param packageName - The plugin's package (e.g. `@setu-ts/service-discovery-plugin`)
 * @param symbol - The plugin's export (e.g. `ServiceDiscoveryPlugin`)
 * @param registers - Framework packages that can register the plugin themselves,
 *   which are reported rather than left external
 * @param bundle - The esbuild entry; the real one by default
 * @returns Whether it is reached, and what could not be read
 */
export async function readPluginReach(
  fs: IFileSystem,
  root: string,
  configPath: string,
  packageName: string,
  symbol: string,
  registers: readonly string[] = [],
  bundle: ConfigBundler = build,
): Promise<PluginReach> {
  // esbuild dispatches load callbacks through its shared service. Keep the
  // parser's timeout allowance attached to the command that started this read.
  const parseSource = AsyncLocalStorage.bind(parsesCleanly);
  let unresolved: string[] = [];
  // The package's other exports a module imports: each is added to the stand-in,
  // without the marker, after esbuild names it, and the bundle runs again.
  const others = new Set<string>();
  const inside = (path: string): boolean => path === root || path.startsWith(`${root}/`);
  const plugin: Plugin = {
    name: 'setu-plugin-reach',
    setup(builder) {
      builder.onResolve({ filter: /.*/ }, async (args) => {
        if (args.kind === 'entry-point') return { path: args.path, namespace: NAMESPACE };
        if (namesPackage(args.path, packageName))
          return { path: packageName, namespace: PLUGIN_NAMESPACE };
        // Only `./`, `../` (or `.`/`..` alone) and `/` are paths; `.plugins/x` is a bare
        // specifier an import map may redirect.
        if (!/^(?:\.{1,2}(?:\/|$)|\/)/.test(args.path)) {
          const reason = unreadBareImport(args.path, registers);
          if (reason !== undefined) unresolved.push(`${args.path} (${reason}, not read)`);
          // Stays external either way, as in the production bundle.
          return { path: args.path, external: true };
        }
        const base = resolveDir(args.resolveDir, args.path);
        if (inside(base)) {
          for (const candidate of candidatePaths(base)) {
            if (inside(candidate) && (await isFile(fs, candidate))) {
              return { path: candidate, namespace: NAMESPACE };
            }
          }
        }
        unresolved.push(`${args.path} (imported by ${args.importer})`);
        return { path: args.path, external: true };
      });
      // The plugin's export returns the marker, so a reference to it by any name
      // keeps it in the tree-shaken output.
      builder.onLoad({ filter: /.*/, namespace: PLUGIN_NAMESPACE }, () => ({
        contents: [
          `export function ${symbol}() { return '${MARKER}'; }`,
          ...[...others].map((name) => `export function ${name}() {}`),
        ].join('\n'),
        loader: 'js',
      }));
      builder.onLoad({ filter: /.*/, namespace: NAMESPACE }, async (args) => {
        try {
          // Real path against the real root, as for writes: the path test in
          // `onResolve` cannot see a linked directory above the file.
          await assertInsideProject(fs, root, args.path);
        } catch {
          unresolved.push(`${args.path} (through a symbolic link or not resolvable, not read)`);
          return { contents: '', loader: 'empty' };
        }
        let contents: string | undefined;
        try {
          // The bounded, regular-file-only reader every command uses.
          contents = await readExistingText(fs, args.path);
        } catch {
          contents = undefined;
        }
        if (contents === undefined) {
          unresolved.push(`${args.path} (unreadable)`);
          return { contents: '', loader: 'empty' };
        }
        const loader = loaderFor(args.path);
        const parsesAsSource =
          loader === 'ts' || loader === 'tsx' || loader === 'js' || loader === 'jsx';
        if (parsesAsSource && !(await parseSource(args.path, contents))) {
          unresolved.push(`${args.path} (does not parse, not read)`);
          return { contents: '', loader: 'empty' };
        }
        return { contents, loader, resolveDir: dirName(args.path) };
      });
    },
  };
  let output = '';
  for (let attempt = 0; ; attempt++) {
    unresolved = [];
    try {
      const result = await bundle({
        entryPoints: [configPath],
        plugins: [plugin],
        bundle: true,
        platform: 'node',
        format: 'esm',
        logLevel: 'silent',
        logOverride: SILENCED_WARNINGS,
        write: false,
      });
      output = (result.outputFiles ?? []).map((file) => file.text).join('\n');
      break;
    } catch (cause) {
      const errors = (cause as { errors?: readonly BundleError[] }).errors;
      const missing = missingStandInExports(Array.isArray(errors) ? errors : []).filter(
        (name) => name !== symbol && !others.has(name),
      );
      if (missing.length > 0 && attempt < MAX_STAND_IN_ROUNDS) {
        for (const name of missing) others.add(name);
        continue;
      }
      unresolved.push(...unreadableFiles(Array.isArray(errors) ? errors : [], cause));
      break;
    }
  }
  return { reached: output.includes(MARKER), unresolved };
}

/** One esbuild message, as far as this module reads it. */
interface BundleError {
  readonly text?: string;
  readonly location?: { readonly file?: string } | null;
}

/** How many times the bundle reruns to learn the package's other imported exports. */
const MAX_STAND_IN_ROUNDS = 8;

/**
 * The plugin package's exports esbuild reported missing from the stand-in.
 *
 * @param errors - esbuild's messages
 * @returns The export names, as imported
 */
export function missingStandInExports(errors: readonly BundleError[]): readonly string[] {
  return errors.flatMap((error) => {
    const match = new RegExp(
      `No matching export in "${PLUGIN_NAMESPACE}:[^"]*" for import "([^"]+)"`,
    ).exec(error.text ?? '');
    return match === null ? [] : [match[1]!];
  });
}

/**
 * The files esbuild could not read or parse, each marked unreadable.
 *
 * @param errors - esbuild's messages
 * @param cause - The failure, rethrown when no message names a file
 * @returns The unresolved entries
 */
function unreadableFiles(errors: readonly BundleError[], cause: unknown): readonly string[] {
  const files = [
    ...new Set(
      errors
        .map((error) => error.location?.file)
        .filter((file): file is string => typeof file === 'string' && file !== ''),
    ),
  ];
  if (files.length === 0) throw cause;
  return files.map((file) => `${file.replace(`${NAMESPACE}:`, '')} (unreadable)`);
}

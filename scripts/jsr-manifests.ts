/* eslint-disable no-console -- console output is sanctioned in scripts (AI_GUIDELINES §11.6) */
/**
 * Builds the JSR staging tree: a copy of every published package's sources
 * with a generated `deno.json`, plus a root `deno.json` that lists them as a
 * Deno workspace. `scripts/jsr-publish.ts` publishes from that tree.
 *
 * ```
 * node scripts/jsr-manifests.ts <version> [--out <dir>] [--root <dir>]
 * ```
 *
 * WHY GENERATED. `package.json` is the one place a package's name, exports and
 * dependency ranges are written, so the JSR manifest is derived from it at
 * publish time and cannot drift. The repository has no Deno workspace since
 * the move to Node tooling; this keeps it that way by writing one only under
 * `.tmp/jsr/`, which git ignores. `deno publish --set-version` cannot be used
 * in a workspace, so the version comes from the argument.
 *
 * Each member's `deno.json` carries:
 * - `name` and `license` from package.json, `version` from the argument;
 * - `exports` mapped from package.json `exports` (`./dist/<p>.js` → `./src/<p>.ts`);
 * - `imports`: every `@setu-ts/*` dependency as `jsr:@setu-ts/<n>@^<version>`, every
 *   other dependency and peer dependency as `npm:<n>@<range>`, so a bare
 *   `await import('ioredis')` resolves on JSR as it does from npm. A peer range
 *   an `npm:` specifier cannot hold gives way to the member's devDependency range;
 * - `publish.include`: the package.json `files` entries other than `dist`.
 *
 * The root manifest's `compilerOptions` are read from `tsconfig.base.json`:
 * Deno's type check on publish otherwise runs without `exactOptionalPropertyTypes`
 * and refuses code the repository's own check accepts.
 *
 * @module
 */
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { PUBLISHED_PACKAGES } from './release-packages.ts';

/** The package.json fields the generator reads. */
export interface SourceManifest {
  readonly name?: string;
  readonly license?: string;
  readonly exports?: unknown;
  readonly files?: readonly string[];
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
}

/** A member's generated `deno.json`. */
export interface JsrManifest {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly exports: string | Readonly<Record<string, string>>;
  readonly imports: Readonly<Record<string, string>>;
  readonly publish: { readonly include: readonly string[] };
}

/** The root `deno.json` of the staging tree. */
export interface JsrWorkspaceManifest {
  readonly workspace: readonly string[];
  readonly compilerOptions: Readonly<Record<string, unknown>>;
}

/** The `tsconfig.base.json` options Deno's publish-time type check must share. */
export const SHARED_COMPILER_OPTIONS: readonly string[] = [
  'strict',
  'exactOptionalPropertyTypes',
  'noImplicitOverride',
  'noImplicitReturns',
  'noFallthroughCasesInSwitch',
  'useUnknownInCatchVariables',
  'types',
];

/**
 * How Deno names the Node type definitions it ships: the bare `node` of a
 * tsconfig `types` list does not resolve in Deno, and a versioned
 * `npm:@types/node@<range>` leaves `NodeJS` and `Buffer` unresolved when
 * `deno publish` checks a package's public type output.
 */
export const DENO_NODE_TYPES = 'npm:@types/node';

/** Thrown for a package.json the generator cannot translate; names the member. */
export class JsrManifestError extends Error {
  /**
   * @param dir - The member directory, e.g. `packages/kernel`
   * @param detail - What could not be translated
   */
  constructor(dir: string, detail: string) {
    super(`${dir}: ${detail}`);
    this.name = 'JsrManifestError';
  }
}

/**
 * The `compilerOptions` for the staging root: the shared subset of the
 * repository's options, with `deno.ns` added to `lib` and a `node` types
 * entry spelled {@link DENO_NODE_TYPES}.
 *
 * @param base - `tsconfig.base.json`'s `compilerOptions`
 * @returns The options for the root `deno.json`
 */
export function jsrCompilerOptions(
  base: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  for (const key of SHARED_COMPILER_OPTIONS) {
    if (key in base) options[key] = base[key];
  }
  if (Array.isArray(options['types'])) {
    options['types'] = (options['types'] as unknown[]).map((entry) =>
      entry === 'node' ? DENO_NODE_TYPES : entry,
    );
  }
  const lib = Array.isArray(base['lib']) ? (base['lib'] as unknown[]).map(String) : [];
  options['lib'] = [...lib.filter((entry) => entry !== 'deno.ns'), 'deno.ns'];
  return options;
}

/**
 * Maps one built export target to its source file: `./dist/a/b.js` → `./src/a/b.ts`.
 *
 * @param dir - The member directory, for the error message
 * @param target - The package.json export target
 * @returns The source path relative to the member
 */
export function sourceExport(dir: string, target: string): string {
  const match = /^\.\/dist\/(.+)\.js$/.exec(target);
  if (!match) throw new JsrManifestError(dir, `export target ${target} is not ./dist/<path>.js`);
  return `./src/${match[1]!}.ts`;
}

/** The runtime target of one export entry: a string, or the `default` of a condition map. */
function exportTarget(dir: string, key: string, entry: unknown): string {
  if (typeof entry === 'string') return entry;
  if (entry !== null && typeof entry === 'object') {
    const target = (entry as Record<string, unknown>)['default'];
    if (typeof target === 'string') return target;
  }
  throw new JsrManifestError(dir, `export ${key} has no string or "default" target`);
}

/**
 * The JSR `exports` for a package.json `exports` field. A lone `.` collapses
 * to a string, as JSR's own examples write it.
 *
 * @param dir - The member directory, for error messages
 * @param exportsField - package.json `exports`
 * @returns The JSR exports
 */
export function jsrExports(dir: string, exportsField: unknown): string | Record<string, string> {
  if (typeof exportsField === 'string') return sourceExport(dir, exportsField);
  if (exportsField === null || typeof exportsField !== 'object') {
    throw new JsrManifestError(dir, 'package.json has no exports');
  }
  const mapped: Record<string, string> = {};
  for (const [key, entry] of Object.entries(exportsField as Record<string, unknown>)) {
    mapped[key] = sourceExport(dir, exportTarget(dir, key, entry));
  }
  const keys = Object.keys(mapped);
  if (keys.length === 0) throw new JsrManifestError(dir, 'package.json has no exports');
  return keys.length === 1 && keys[0] === '.' ? mapped['.']! : mapped;
}

/**
 * What Deno refuses in the version of an `npm:` specifier: a comparator, a
 * space (so also a hyphen range and two comparators) and `||`. `^3.1.2`,
 * `~1.10.0`, `6.x` and `3` are accepted.
 */
const NOT_ONE_SPECIFIER_RANGE = /[<>=|\s]/;

/**
 * The JSR import map for a member's dependencies and peer dependencies. A
 * dependency wins over a peer of the same name.
 *
 * A peer range that several majors satisfy cannot be written in an `npm:`
 * specifier, so the member's devDependency range is used for it: the versions
 * the repository builds and tests against.
 *
 * @param dir - The member directory, for error messages
 * @param manifest - The member's package.json
 * @param version - The release version
 * @returns Bare specifier → `jsr:` or `npm:` specifier
 */
export function jsrImports(
  dir: string,
  manifest: SourceManifest,
  version: string,
): Record<string, string> {
  const ranges = { ...manifest.peerDependencies, ...manifest.dependencies };
  const imports: Record<string, string> = {};
  for (const name of Object.keys(ranges).sort()) {
    let range = ranges[name]!;
    if (name.startsWith('@setu-ts/')) {
      if (!range.startsWith('workspace:')) {
        throw new JsrManifestError(dir, `${name} is not a workspace dependency (${range})`);
      }
      imports[name] = `jsr:${name}@^${version}`;
    } else {
      if (range.includes(':')) {
        throw new JsrManifestError(dir, `${name} has a protocol range JSR cannot map (${range})`);
      }
      if (NOT_ONE_SPECIFIER_RANGE.test(range)) {
        const built = manifest.devDependencies?.[name];
        if (built === undefined || built.includes(':') || NOT_ONE_SPECIFIER_RANGE.test(built)) {
          throw new JsrManifestError(
            dir,
            `${name} has a range no npm: specifier can hold (${range}) and no devDependency range to use instead`,
          );
        }
        range = built;
      }
      imports[name] = `npm:${name}@${range}`;
    }
  }
  return imports;
}

/**
 * The `publish.include` globs for a member: its package.json `files` entries
 * other than the build output, a directory as `<dir>/**`.
 *
 * @param files - package.json `files`
 * @param isDirectory - Whether an entry is a directory in the member
 * @returns The globs
 */
export function jsrInclude(
  files: readonly string[],
  isDirectory: (entry: string) => boolean,
): string[] {
  return files
    .filter((entry) => entry !== 'dist')
    .map((entry) => (isDirectory(entry) ? `${entry}/**` : entry));
}

/**
 * The generated manifest for one member.
 *
 * @param dir - The member directory
 * @param manifest - Its package.json
 * @param version - The release version
 * @param isDirectory - Whether a `files` entry is a directory
 * @returns The member's `deno.json`
 */
export function jsrManifest(
  dir: string,
  manifest: SourceManifest,
  version: string,
  isDirectory: (entry: string) => boolean,
): JsrManifest {
  if (!manifest.name?.startsWith('@setu-ts/')) {
    throw new JsrManifestError(dir, `name ${String(manifest.name)} is not in the @setu-ts scope`);
  }
  return {
    name: manifest.name,
    version,
    license: manifest.license ?? 'MIT',
    exports: jsrExports(dir, manifest.exports),
    imports: jsrImports(dir, manifest, version),
    publish: { include: jsrInclude(manifest.files ?? ['src'], isDirectory) },
  };
}

function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/**
 * Writes the staging tree for `version` under `out` and returns the members in
 * the order written. The tree is rebuilt from nothing on every call.
 *
 * @param root - The repository root
 * @param version - The release version
 * @param out - The staging directory
 * @param members - The member directories to stage
 * @returns The staged member directories
 */
export async function generateJsrTree(
  root: string,
  version: string,
  out: string,
  members: readonly string[] = PUBLISHED_PACKAGES,
): Promise<readonly string[]> {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Not a release version: ${version}`);
  }
  const tsconfig = JSON.parse(await readFile(join(root, 'tsconfig.base.json'), 'utf8')) as {
    compilerOptions?: Record<string, unknown>;
  };
  await clearStagingTree(out);
  await mkdir(out, { recursive: true });
  await writeFile(join(out, STAGING_MARKER), 'Generated by scripts/jsr-manifests.ts\n');
  for (const dir of members) {
    const source = join(root, dir);
    const manifest = JSON.parse(
      await readFile(join(source, 'package.json'), 'utf8'),
    ) as SourceManifest;
    const files = manifest.files ?? ['src'];
    for (const entry of files) {
      // A `files` entry is copied as is, so it must stay inside its package.
      if (isAbsolute(entry) || entry.split(/[\\/]/).includes('..')) {
        throw new JsrManifestError(dir, `files entry ${entry} leaves the package`);
      }
    }
    const kinds = new Map<string, boolean>();
    for (const entry of files) {
      const info = await stat(join(source, entry)).catch(() => undefined);
      if (info) kinds.set(entry, info.isDirectory());
    }
    const present = files.filter((entry) => kinds.has(entry));
    const generated = jsrManifest(
      dir,
      { ...manifest, files: present },
      version,
      (entry) => kinds.get(entry) === true,
    );
    const targets =
      typeof generated.exports === 'string'
        ? [generated.exports]
        : Object.values(generated.exports);
    for (const target of targets) {
      if (!(await exists(join(source, target)))) {
        throw new JsrManifestError(dir, `export source ${target} does not exist`);
      }
    }
    const staged = join(out, dir);
    await mkdir(staged, { recursive: true });
    for (const entry of present) {
      if (entry === 'dist') continue;
      await cp(join(source, entry), join(staged, entry), { recursive: true });
    }
    await writeFile(join(staged, 'deno.json'), `${JSON.stringify(generated, null, 2)}\n`);
  }
  const workspace: JsrWorkspaceManifest = {
    workspace: members.map((dir) => `./${dir}`),
    compilerOptions: jsrCompilerOptions(tsconfig.compilerOptions ?? {}),
  };
  await writeFile(join(out, 'deno.json'), `${JSON.stringify(workspace, null, 2)}\n`);
  return members;
}

/**
 * The file that marks a directory as this script's staging tree. It is written
 * before any member is copied, so a run that fails partway still leaves a tree
 * the next run may replace.
 */
export const STAGING_MARKER = '.setu-jsr-staging';

/**
 * Empties `out` for a fresh staging tree, refusing anything that is neither
 * absent, empty, nor marked with {@link STAGING_MARKER}, so a mistyped
 * `--out .` cannot delete a checkout.
 *
 * @param out - The staging directory
 */
export async function clearStagingTree(out: string): Promise<void> {
  const entries = await readdir(out).catch(() => undefined);
  if (entries === undefined || entries.length === 0) return;
  if (!entries.includes(STAGING_MARKER)) {
    throw new Error(`Refusing to replace ${out}: it is not empty and not a JSR staging tree`);
  }
  await rm(out, { recursive: true, force: true });
}

/**
 * The command: `node scripts/jsr-manifests.ts <version> [--out <dir>] [--root <dir>]`.
 *
 * @param argv - The arguments after the script path
 * @param cwd - The directory relative paths resolve against
 * @returns The exit code
 */
export async function main(argv: readonly string[], cwd: string): Promise<number> {
  const usage = (): number => {
    console.error('Usage: node scripts/jsr-manifests.ts <version> [--out <dir>] [--root <dir>]');
    return 2;
  };
  const values: Record<'--out' | '--root', string> = { '--out': '.tmp/jsr', '--root': '.' };
  let version: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--out' || arg === '--root') {
      const value = argv[(index += 1)];
      if (value === undefined) return usage();
      values[arg] = value;
    } else if (arg.startsWith('-') || version !== undefined) return usage();
    else version = arg;
  }
  if (version === undefined) return usage();
  const root = resolve(cwd, values['--root']);
  const out = resolve(cwd, values['--out']);
  try {
    const members = await generateJsrTree(root, version, out);
    console.log(`Staged ${members.length} packages at ${version} in ${out}`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), process.cwd());
}

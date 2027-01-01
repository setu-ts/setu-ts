/**
 * Runtime-independent environment and dotenv source loading.
 *
 * @module
 */
import {
  isMissingFileError,
  parseEnv,
  type IFileSystem,
  type IRuntimeServices,
  type RuntimePlatform,
} from '@setu-ts/common';

import type { EnvSourceObservation } from '../diagnostics/provenance.ts';
import { MAX_OVERRIDDEN_ALIASES } from '../diagnostics/provenance.ts';

/** Internal options for environment loading. */
export interface EnvLoaderOptions {
  /** Dotenv paths ordered from highest to lowest precedence. */
  readonly envFilePath?: string | readonly string[];
  /** When true, a path that does not exist is skipped instead of throwing. */
  readonly envFileOptional?: boolean;
}

/**
 * The provenance policy the merge observes through: the exact approved
 * configuration keys (the ONLY keys ever observed — an unapproved key is
 * merged exactly as before and never recorded, not even transiently), and
 * the exact configured path to approved source-alias map (an unapproved path
 * stays category-only).
 *
 * @internal
 */
export interface EnvProvenanceOptions {
  readonly approvedKeys: Pick<ReadonlySet<string>, 'has'>;
  readonly aliasByPath: ReadonlyMap<string, string>;
}

/**
 * The merged values plus the per-key source observation each final value
 * carries after the merge. Produced only by
 * {@linkcode loadEnvWithProvenance}; plain {@linkcode loadEnv} discards the
 * observations and costs nothing extra.
 *
 * @internal
 */
export interface EnvLoadResult {
  readonly values: Record<string, string>;
  /** Final per-key source observations, keyed by exact configuration key. */
  readonly sources: ReadonlyMap<string, EnvSourceObservation>;
  /**
   * The keys whose winning value came from a file. Always returned, with or
   * without diagnostics: expansion needs it to leave environment values alone.
   */
  readonly fileKeys: ReadonlySet<string>;
}

/**
 * Loads and merges raw configuration sources.
 *
 * Different runtime environment values override dotenv values. Among files,
 * earlier paths override later paths. Expansion deliberately happens after
 * this function so references observe the final values.
 *
 * @param runtime - Runtime services providing environment and optional files
 * @param options - Source-loading options
 * @returns Final merged, unexpanded string values
 * @throws {Error} If configured files cannot be accessed or parsed
 */
export async function loadEnv(
  runtime: IRuntimeServices,
  options: EnvLoaderOptions = {},
): Promise<Record<string, string>> {
  return (await loadEnvWithProvenance(runtime, options)).values;
}

/**
 * Merges files and the environment, with optional provenance. An environment value
 * that matches the runtime's reading of the winning file keeps that file's origin.
 *
 * @param runtime - Runtime services providing environment and optional files
 * @param options - Source-loading options
 * @param diagnostics - Optional provenance aliasing
 * @param expand - Use the file text for values that will be expanded
 * @returns Merged values plus per-key source observations
 * @throws {Error} If configured files cannot be accessed or parsed
 * @internal
 */
export async function loadEnvWithProvenance(
  runtime: IRuntimeServices,
  options: EnvLoaderOptions = {},
  diagnostics?: EnvProvenanceOptions,
  expand = false,
): Promise<EnvLoadResult> {
  const paths = normalizePaths(options.envFilePath);
  const fileSystem = runtime.fs;

  if (paths.length > 0 && fileSystem === undefined) {
    throw new Error('ConfigPlugin: envFilePath requires a runtime with filesystem support.');
  }

  const sources = new Map<string, EnvSourceObservation>();
  const fileKeys = new Set<string>();
  const env = runtime.env;
  const merged =
    fileSystem === undefined || paths.length === 0
      ? {}
      : await loadFiles(
          fileSystem,
          runtime.platform(),
          env,
          paths,
          options.envFileOptional ?? false,
          diagnostics,
          sources,
          fileKeys,
        );
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const fromFile = fileKeys.has(key);
    if (fromFile && expand) continue;
    if (!fromFile && diagnostics !== undefined && diagnostics.approvedKeys.has(key)) {
      recordDisplacement(sources, key, { origin: 'environment' });
    }
    merged[key] = value;
  }
  return diagnostics === undefined
    ? { values: merged, sources: new Map(), fileKeys }
    : { values: merged, sources, fileKeys };
}

/**
 * Replaces a key's source observation with a winning one, appending the
 * displaced source's approved alias (when it had one) to the displacement
 * list, lowest-precedence first, capped at the approved budget.
 *
 * @param sources - The observations being built
 * @param key - The configuration key whose value was displaced
 * @param winner - The winning source without its displacement list
 */
function recordDisplacement(
  sources: Map<string, EnvSourceObservation>,
  key: string,
  winner: { readonly origin: 'environment' | 'file'; readonly sourceAlias?: string },
): void {
  const previous = sources.get(key);
  const displaced =
    previous === undefined
      ? []
      : [
          ...previous.overriddenSourceAliases,
          ...(previous.sourceAlias === undefined ? [] : [previous.sourceAlias]),
        ].slice(-MAX_OVERRIDDEN_ALIASES);
  sources.set(key, {
    origin: winner.origin,
    ...(winner.sourceAlias === undefined ? {} : { sourceAlias: winner.sourceAlias }),
    overriddenSourceAliases: Object.freeze(displaced),
  });
}

function normalizePaths(path: string | readonly string[] | undefined): readonly string[] {
  if (path === undefined) {
    return [];
  }
  return typeof path === 'string' ? [path] : path;
}

async function loadFiles(
  fileSystem: IFileSystem,
  platform: RuntimePlatform,
  env: IRuntimeServices['env'],
  paths: readonly string[],
  optional: boolean,
  diagnostics: EnvProvenanceOptions | undefined,
  sources: Map<string, EnvSourceObservation>,
  fileKeys: Set<string>,
): Promise<Record<string, string>> {
  const merged: Record<string, string> = {};

  // Lowest-precedence file first, so a higher-precedence file's assignment
  // overwrites in place — the existing behaviour — and the displacement is
  // observed as the merge step wins.
  for (let index = paths.length - 1; index >= 0; index--) {
    const path = paths[index];
    const content = await readFile(fileSystem, path, optional);
    if (content === undefined) continue;
    let parsed: Readonly<Record<string, string>>;
    try {
      parsed = parseEnv(content);
    } catch (error) {
      // parseEnv's messages name only a line number, never a value, so the
      // parser's text is safe to carry into the load error.
      const detail = error instanceof Error ? `: ${error.message}` : '.';
      throw new Error(`ConfigPlugin: env file '${path}' failed to parse${detail}`, {
        cause: error,
      });
    }
    const keys = Object.keys(parsed);
    const native = keys.some((key) => Object.hasOwn(env, key))
      ? runtimeFileValues(content, parsed, platform, env)
      : undefined;
    for (const key of keys) {
      const inherited = Object.hasOwn(env, key) ? env[key] : undefined;
      if (inherited === undefined || native?.get(key) === inherited) fileKeys.add(key);
      else fileKeys.delete(key);
    }
    if (diagnostics !== undefined) {
      const sourceAlias = diagnostics.aliasByPath.get(path);
      for (const key of keys) {
        if (!diagnostics.approvedKeys.has(key)) {
          continue;
        }
        recordDisplacement(sources, key, {
          origin: 'file',
          ...(sourceAlias === undefined ? {} : { sourceAlias }),
        });
      }
    }
    Object.assign(merged, parsed);
  }
  return merged;
}

/** Reads the validated file's entries as the runtime's dotenv loader reads them. */
function runtimeFileValues(
  content: string,
  parsed: Readonly<Record<string, string>>,
  platform: RuntimePlatform,
  env: IRuntimeServices['env'],
): Map<string, string> {
  if (platform === 'cloudflare-workers') return new Map(Object.entries(parsed));

  const entries = new Map<string, { value: string; quoted: string | undefined }>();
  for (const line of content.split(/\r?\n/)) {
    const entry = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (entry === null) continue;
    const key = entry[1]!;
    if (platform === 'deno' && entries.has(key)) continue;
    const raw = entry[2]!;
    const quoted = /^(['"`])/.exec(raw)?.[1];
    const close =
      quoted === '"' && platform !== 'node'
        ? /^"(?:[^"\\]|\\.)*"/.exec(raw)?.[0].length
        : undefined;
    const value =
      quoted === undefined
        ? raw.split('#', 1)[0]!.trim()
        : raw.slice(1, close === undefined ? raw.indexOf(quoted, 1) : close - 1);
    entries.set(key, { value: quoted === '"' ? value.replaceAll('\\n', '\n') : value, quoted });
  }

  const values = new Map<string, string>();
  const resolve = (key: string, visiting: Set<string>): string => {
    const entry = entries.get(key);
    if (entry === undefined || visiting.has(key)) return '';
    if (platform === 'node' || (platform === 'deno' && entry.quoted === "'")) return entry.value;
    visiting.add(key);
    const value = entry.value.replace(
      /\\\$|\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g,
      (match: string, braced?: string, bare?: string) => {
        if (match === '\\$') return '$';
        const name = (braced ?? bare)!;
        if (platform === 'deno' && !values.has(name) && entries.has(name)) return '';
        const inherited = Object.hasOwn(env, name) ? env[name] : undefined;
        return inherited ?? values.get(name) ?? (platform === 'bun' ? resolve(name, visiting) : '');
      },
    );
    visiting.delete(key);
    return value;
  };
  for (const key of entries.keys()) values.set(key, resolve(key, new Set()));
  return values;
}

/**
 * Reads one dotenv file.
 *
 * Absence and unreadability are different faults, and an optional file
 * tolerates only the first: a file that cannot be read for any other reason
 * still stops the load.
 *
 * @param fileSystem - The runtime's filesystem
 * @param path - The dotenv path to read
 * @param optional - Whether a file that is not there is skipped
 * @returns The file's text, or `undefined` for a skipped file
 * @throws {Error} When the file cannot be read
 */
async function readFile(
  fileSystem: IFileSystem,
  path: string,
  optional: boolean,
): Promise<string | undefined> {
  try {
    return new TextDecoder().decode(await fileSystem.readFile(path));
  } catch (error) {
    if (optional && isMissingFileError(error)) return undefined;
    const detail = error instanceof Error ? `: ${error.message}` : '';
    throw new Error(`ConfigPlugin: unable to read env file '${path}'${detail}.`, {
      cause: error,
    });
  }
}

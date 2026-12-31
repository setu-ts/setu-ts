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
 * Runtime environment variables override all dotenv files. Among files,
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
 * The one merge implementation, with optional provenance observation. When
 * `diagnostics` is absent the observations map is not built at all — the
 * disabled path does no new work — while `fileKeys` is always tracked, and
 * the merge itself is byte-identical to
 * {@linkcode loadEnv} in both cases: the same loop order, the same
 * assignments, the same errors.
 *
 * As each existing merge step wins for an APPROVED key, the winning source
 * displaces the previous one: the displaced source's approved alias is
 * appended to the key's displacement list (lowest-precedence first, capped
 * at the approved budget) and the record is replaced by the winner. An
 * unapproved key is merged exactly as before and never observed — not even
 * transiently — and an unapproved file path contributes only its category,
 * never the path, its name, or a count.
 *
 * @param runtime - Runtime services providing environment and optional files
 * @param options - Source-loading options
 * @param diagnostics - Optional provenance aliasing
 * @returns Merged values plus per-key source observations
 * @throws {Error} If configured files cannot be accessed or parsed
 * @internal
 */
export async function loadEnvWithProvenance(
  runtime: IRuntimeServices,
  options: EnvLoaderOptions = {},
  diagnostics?: EnvProvenanceOptions,
): Promise<EnvLoadResult> {
  const paths = normalizePaths(options.envFilePath);
  const fileSystem = runtime.fs;

  if (paths.length > 0 && fileSystem === undefined) {
    throw new Error('ConfigPlugin: envFilePath requires a runtime with filesystem support.');
  }

  const sources = new Map<string, EnvSourceObservation>();
  const fileKeys = new Set<string>();
  const merged =
    fileSystem === undefined
      ? {}
      : await loadFiles(
          fileSystem,
          paths,
          options.envFileOptional ?? false,
          diagnostics,
          sources,
          fileKeys,
        );
  for (const [key, value] of Object.entries(runtime.env)) {
    if (value !== undefined) {
      // The environment wins, so the key is no longer file-sourced.
      fileKeys.delete(key);
      if (diagnostics !== undefined && diagnostics.approvedKeys.has(key)) {
        recordDisplacement(sources, key, { origin: 'environment' });
      }
      merged[key] = value;
    }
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
    for (const key of Object.keys(parsed)) {
      fileKeys.add(key);
    }
    if (diagnostics !== undefined) {
      const sourceAlias = diagnostics.aliasByPath.get(path);
      for (const key of Object.keys(parsed)) {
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

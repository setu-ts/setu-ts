/**
 * Typed configuration-section definitions and cached reads.
 *
 * @module
 */

import type { IConfig } from '@setu-ts/common';

import { checkConfigSection } from '../services/read-options.ts';
import { formatValidationIssueDetail } from '../validators/config-validator.ts';
import type { StructuralSchema } from '../validators/config-validator.ts';

/**
 * A typed declaration for a related group of flat configuration keys.
 *
 * `prefix` is prepended to each entry in `keys` before reading the flat
 * configuration snapshot. The schema receives an object whose keys are the
 * prefix-stripped entries from `keys`.
 *
 * @typeParam T - The validated output produced by the section schema
 * @since 0.7.0
 */
export interface ConfigSection<T> {
  /** Prefix prepended to every declared key when reading the configuration. */
  readonly prefix: string;
  /** Prefix-stripped keys that belong to this section. */
  readonly keys: readonly string[];
  /** Schema that validates the selected, prefix-stripped values. */
  readonly schema: StructuralSchema<T>;
}

/** Internal cache entry retaining a section definition/value correlation. */
export interface IConfigSectionCacheEntry<T> {
  readonly definition: ConfigSection<T>;
  readonly value: T;
}

type UnknownConfigSectionCacheEntry = IConfigSectionCacheEntry<unknown>;

const sectionCache = new WeakMap<
  IConfig,
  ReadonlyMap<ConfigSection<unknown>, UnknownConfigSectionCacheEntry>
>();

/** Sections read from a config the loader never saw, each kept after its first valid read. */
const firstUseSections = new WeakMap<
  IConfig,
  Map<ConfigSection<unknown>, UnknownConfigSectionCacheEntry>
>();

interface IConfigSectionFallback {
  readonly raw: Readonly<Record<string, unknown>>;
  readonly outputKeys: ReadonlySet<string>;
}

// Pre-schema values for loader-made snapshots, keyed by the snapshot itself
// so an injected instance keeps its fallback without any visible state.
const sectionFallbacks = new WeakMap<IConfig, IConfigSectionFallback>();

/**
 * Stores the loaded values a schema may have dropped, for section reads.
 *
 * @param config - The loader-made configuration snapshot
 * @param raw - The caller's own copy of the loaded (expanded) values before schema parsing
 * @param output - The schema's parsed output
 * @internal
 */
export function storeConfigSectionFallback(
  config: IConfig,
  raw: Readonly<Record<string, unknown>>,
  output: Readonly<Record<string, unknown>>,
): void {
  sectionFallbacks.set(config, {
    raw,
    outputKeys: new Set(Object.keys(output)),
  });
}

/**
 * Declares a typed section over flat configuration keys.
 *
 * Every entry in `keys` is read as `prefix + key`; the schema receives those
 * values under their prefix-stripped names. For example, `prefix:
 * 'DATABASE_'` and `keys: ['URL']` read `DATABASE_URL` and pass `{ URL }` to
 * the schema. The returned declaration is an immutable snapshot, so later
 * mutations to the caller-owned definition cannot change a cached section.
 *
 * @typeParam T - The validated output produced by `schema`
 * @param definition - The flat-key prefix, declared keys, and schema
 * @returns A reusable section definition for `ConfigPluginOptions.sections`
 * @throws {TypeError} When a member of the definition has the wrong type
 * @example
 * ```typescript
 * const database = defineConfigSection({
 *   prefix: 'DATABASE_',
 *   keys: ['URL'],
 *   schema: { parse: (input) => input },
 * });
 * ```
 * @since 0.7.0
 */
export function defineConfigSection<T>(definition: ConfigSection<T>): ConfigSection<T> {
  checkConfigSection('definition', definition);
  return Object.freeze({
    ...definition,
    keys: Object.freeze([...definition.keys]),
  });
}

/**
 * Reads a configuration section.
 *
 * For a loader-made snapshot the value is the exact output of the section
 * schema that validated it during loading. For a config that never went
 * through the loader, the section validates on first call and a successful
 * result is kept for that object.
 *
 * @typeParam T - The validated section value
 * @param config - The configuration snapshot to read from
 * @param definition - The section declaration to validate or read
 * @returns The validated section value
 * @throws {Error} If a loader-made snapshot did not validate the definition,
 * or if a first-use validation fails
 * @since 0.7.0
 */
export function getConfigSection<T>(config: IConfig, definition: ConfigSection<T>): T {
  const cached = sectionCache.get(config);
  if (cached !== undefined) {
    const entry = cached.get(definition);
    if (entry !== undefined && isEntryForDefinition(entry, definition)) {
      // The cache is populated only with this definition's schema.parse() output.
      return entry.value;
    }
    throw new Error(`Configuration section "${definition.prefix}" was not validated at startup.`);
  }

  // A config that never went through the loader has no startup record, so
  // each section is validated on first use and only a success is kept.
  let firstUse = firstUseSections.get(config);
  if (firstUse === undefined) {
    // Stored before the schema runs, so a schema that reads another section shares it.
    firstUse = new Map<ConfigSection<unknown>, UnknownConfigSectionCacheEntry>();
    firstUseSections.set(config, firstUse);
  }
  const kept = firstUse.get(definition);
  if (kept !== undefined && isEntryForDefinition(kept, definition)) return kept.value;
  try {
    const selected = selectConfigSectionValues(config, definition);
    const value = definition.schema.parse(selected);
    firstUse.set(definition, createConfigSectionCacheEntry(definition, value));
    return value;
  } catch (error) {
    // No cause: the caught error may carry values.
    throw sectionFailure(definition.prefix, error);
  }
}

/**
 * Builds the error of a failed section: the settings at fault, never a value,
 * and never the caught error as its cause.
 *
 * @param prefix - The section's prefix
 * @param error - What the section's schema threw
 * @returns The error to throw
 * @internal
 */
export function sectionFailure(prefix: string, error: unknown): Error {
  const detail = formatValidationIssueDetail(error, prefix);
  return new Error(
    `Configuration section "${prefix}" validation failed${detail === undefined ? '' : `: ${detail}`}.`,
  );
}

/** Reads an own member; a name such as `constructor` is absent unless it was loaded. */
function ownValue(values: Readonly<Record<string, unknown>>, key: string): unknown {
  return Object.hasOwn(values, key) ? values[key] : undefined;
}

/** Selects declared prefix-plus-key values for startup validation. */
export function selectConfigSectionValues(
  config: IConfig,
  definition: ConfigSection<unknown>,
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  const fallback = sectionFallbacks.get(config);

  for (const key of definition.keys) {
    const fullKey = `${definition.prefix}${key}`;
    // The schema's output wins when it owns the key; otherwise the loaded
    // text a schema dropped is still visible to the section.
    const value =
      fallback !== undefined && !fallback.outputKeys.has(fullKey)
        ? ownValue(fallback.raw, fullKey)
        : config.get<unknown>(fullKey);
    if (value !== undefined) {
      values[key] = value;
    }
  }

  return values;
}

/** Replaces every cached section for one configuration snapshot atomically. */
export function replaceConfigSectionCache(
  config: IConfig,
  entries: ReadonlyMap<ConfigSection<unknown>, UnknownConfigSectionCacheEntry>,
): void {
  sectionCache.set(config, entries);
}

/** Creates an internally-correlated cache entry from one schema parse result. */
export function createConfigSectionCacheEntry<T>(
  definition: ConfigSection<T>,
  value: T,
): IConfigSectionCacheEntry<T> {
  return { definition, value };
}

function isEntryForDefinition<T>(
  entry: UnknownConfigSectionCacheEntry,
  definition: ConfigSection<T>,
): entry is IConfigSectionCacheEntry<T> {
  return entry.definition === definition;
}

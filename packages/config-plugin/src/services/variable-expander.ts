/**
 * Variable expansion for a fully merged configuration snapshot.
 *
 * Only file-sourced values are expanded unless `expandEnvironment` is set;
 * environment values are leaves inserted exactly as set. File values are
 * scanned once, left to right, so `\$` unescapes to `$` without starting a
 * reference and a filled-in value is never scanned again.
 *
 * @module
 */

/** The reference grammar, matched at a scan position. */
const REFERENCE_AT_POSITION = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/y;

/**
 * The optional expansion observation: `onExpanded` is called exactly once per
 * OBSERVED key whose already-loaded raw string contained an unescaped
 * `${NAME}` reference, with the DISTINCT reference names in
 * first-occurrence order. Only a key in `keys` (the approved set) and only a
 * value that was actually expanded is ever scanned — an unexpanded key's
 * string is left alone and never inspected for provenance. It observes
 * grammar only — never a value — and a reference that fails to resolve
 * throws before the observer's result can matter, because a failed load
 * stores no provenance at all.
 *
 * @internal
 */
export interface ExpansionObserver {
  /** The exact approved keys; no other key is scanned or reported. */
  readonly keys: Pick<ReadonlySet<string>, 'has'>;
  /** Receives one observed key's distinct reference names. */
  readonly onExpanded: (key: string, references: readonly string[]) => void;
}

/**
 * Which merged values expansion may rewrite.
 *
 * @internal
 */
export interface ExpandVariablesOptions {
  /**
   * The keys whose winning value came from a file. Omitted, every key is
   * treated as file-sourced. A key not in the set is a leaf: its text is
   * inserted exactly as set and never scanned, unless `expandEnvironment`
   * is set, in which case it is scanned for references but never unescaped.
   */
  readonly fileKeys?: Pick<ReadonlySet<string>, 'has'>;
  /** When true, environment-sourced values are expanded too. */
  readonly expandEnvironment?: boolean;
}

/**
 * Expands recursive `${NAME}` references against the final merged values.
 *
 * A reference names a file key (expanded recursively) or any other merged
 * key (inserted as set). A reference to a name that is not an own key of
 * `values` — inherited names such as `constructor` included — is unknown.
 *
 * @param values - Final unexpanded configuration values
 * @param observer - Optional grammar observer (provenance evidence)
 * @param options - Which values are expandable
 * @returns A new record containing expanded values
 * @throws {Error} If a reference is missing or cyclic, naming the holding key
 */
export function expandVariables(
  values: Readonly<Record<string, string>>,
  observer?: ExpansionObserver,
  options?: ExpandVariablesOptions,
): Record<string, string> {
  const fileKeys = options?.fileKeys;
  const expandEnvironment = options?.expandEnvironment ?? false;
  const expanded = new Map<string, string>();
  const resolving: string[] = [];

  const isExpandable = (key: string): boolean =>
    fileKeys === undefined || expandEnvironment || fileKeys.has(key);
  // Unescaping is a file-value rule; with no file set, every key is a file key.
  const unescapes = (key: string): boolean => fileKeys === undefined || fileKeys.has(key);

  const resolve = (key: string, holder?: string): string => {
    const cached = expanded.get(key);
    if (cached !== undefined) {
      return cached;
    }

    const cycleStart = resolving.indexOf(key);
    if (cycleStart !== -1) {
      const cycle = [...resolving.slice(cycleStart), key].join(' -> ');
      throw new Error(
        `ConfigPlugin: '${holder ?? key}' refers to '${key}', which is part of a circular ` +
          `reference: ${cycle}.`,
      );
    }

    // Own keys only: inherited names (`constructor`, `toString`,
    // `__proto__`) are unknown unless the merged record owns them.
    if (!Object.hasOwn(values, key)) {
      const from = holder ?? key;
      throw new Error(
        `ConfigPlugin: '${from}' refers to '${key}', which is not set.` +
          (unescapes(from) ? " Set it, or write '\\$' for a dollar sign." : ''),
      );
    }

    const raw = values[key] as string;
    if (!isExpandable(key)) {
      expanded.set(key, raw);
      return raw;
    }

    resolving.push(key);
    try {
      const references: string[] = [];
      let result = '';
      let index = 0;
      while (index < raw.length) {
        if (unescapes(key) && raw[index] === '\\' && raw[index + 1] === '$') {
          result += '$';
          index += 2;
          continue;
        }
        REFERENCE_AT_POSITION.lastIndex = index;
        const match = REFERENCE_AT_POSITION.exec(raw);
        if (match !== null) {
          const reference = match[1] as string;
          if (!references.includes(reference)) {
            references.push(reference);
          }
          result += resolve(reference, key);
          index += match[0].length;
          continue;
        }
        result += raw[index];
        index += 1;
      }
      expanded.set(key, result);
      if (observer !== undefined && observer.keys.has(key) && references.length > 0) {
        observer.onExpanded(key, references);
      }
      return result;
    } finally {
      resolving.pop();
    }
  };

  const output: Record<string, string> = {};
  for (const key of Object.keys(values)) {
    // `__proto__` must stay an ordinary own key, not a prototype write.
    Object.defineProperty(output, key, {
      value: resolve(key),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return output;
}

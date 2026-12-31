/**
 * Keeps the level, time and message of a line the framework's own. The data
 * given to a log call is often a request body, so its fields may have any name.
 *
 * This helper is internal; it is not re-exported from `index.ts`.
 *
 * @module
 * @since 0.15.0
 */

/** The fields each line carries besides its data. */
const RESERVED = ['level', 'time', 'msg'] as const;

/**
 * Renames data fields that have the name of a line's own field: `level`
 * becomes `_level`. A field that already has the new name is kept, and the
 * renamed one gets one more underscore.
 *
 * @param data - The redacted data of the line
 * @returns The same object when nothing had to be renamed, else a copy
 */
export function keepReservedFields(
  data: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  let out: Record<string, unknown> | undefined;
  for (const name of RESERVED) {
    if (!Object.hasOwn(data, name)) continue;
    out ??= { ...data };
    let renamed = `_${name}`;
    while (Object.hasOwn(out, renamed)) renamed = `_${renamed}`;
    out[renamed] = out[name];
    delete out[name];
  }
  return out ?? data;
}

/** A redaction path that starts with a reserved name: `time.x`, `time[0]` or `["time"].x`. */
const RESERVED_PATH = new RegExp(
  `^(?:(${RESERVED.join('|')})(?=$|[.[])|\\[(["'\`])(${RESERVED.join('|')})\\2\\])`,
);

/**
 * Adds the renamed form of each redaction path that starts with a reserved
 * name, so that a masked field stays masked under its new name. The second form
 * is for data that already has a field with the first new name.
 *
 * @param paths - The configured redaction paths
 * @returns The paths, each once
 */
export function withRenamedPaths(paths: readonly string[]): string[] {
  const all = new Set(paths);
  for (const path of paths) {
    const match = RESERVED_PATH.exec(path);
    if (match === null) continue;
    const renamed = `_${match[1] ?? match[3]}${path.slice(match[0].length)}`;
    all.add(renamed).add(`_${renamed}`);
  }
  return [...all];
}

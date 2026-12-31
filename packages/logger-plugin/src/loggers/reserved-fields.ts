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

/** The first segment of a redaction path, found and unquoted as pino does it. */
const FIRST_SEGMENT = /[^.[\]]+|\[([^[\]]*?)\]/;
const QUOTED = /^["'`](.*)["'`]$/;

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
    const match = FIRST_SEGMENT.exec(path);
    const name = match?.[1]?.replace(QUOTED, '$1') ?? match?.[0];
    if (match === null || !RESERVED.some((reserved) => reserved === name)) continue;
    // Pino also takes `[[time]]`: the second closing bracket belongs to the name.
    const rest = path.slice(match.index + match[0].length).replace(/^\]+/, '');
    const renamed = `_${name}${rest === '' || /^[.[]/.test(rest) ? '' : '.'}${rest}`;
    all.add(renamed).add(`_${renamed}`);
  }
  return [...all];
}

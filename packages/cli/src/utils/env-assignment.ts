/** What a dotenv file assigns, as every command that writes one reads it. @module */

/**
 * The value a dotenv file assigns to a variable, or `undefined` when it does
 * not assign it.
 *
 * A line scan, not a regular expression built from the name: nothing here can
 * backtrack, whatever a developer's file holds. A leading BOM is ignored, a
 * commented-out assignment counts unless `commented` is false, an `export`
 * prefix is stripped, and the first assignment wins. An assignment with no
 * value answers the empty string.
 *
 * @param text - The current file contents
 * @param name - The variable to look for
 * @param commented - Whether a commented-out assignment counts, so that a command
 *   leaves alone what the developer switched off
 * @returns The assigned value, or `undefined` when unassigned
 */
export function assignedEnvValue(text: string, name: string, commented = true): string | undefined {
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    let rest = line.trimStart();
    if (rest.startsWith('#')) {
      if (!commented) continue;
      rest = rest.slice(1).trimStart();
    }
    if (/^export[ \t]/.test(rest)) rest = rest.slice('export'.length).trimStart();
    if (rest.startsWith(name) && rest.slice(name.length).trimStart().startsWith('=')) {
      return rest.slice(rest.indexOf('=') + 1).trim();
    }
  }
  return undefined;
}

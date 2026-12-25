/**
 * Git's ignore rules, read the way Git reads them: the last rule that matches a
 * path decides, and nothing below an ignored folder can be brought back.
 *
 * @module
 */

/** Turns one pattern, without its `!` and outer slashes, into the expression Git's match equals. */
function expressionOf(pattern: string): RegExp | undefined {
  let expression = '';
  for (let at = 0; at < pattern.length; at++) {
    const char = pattern[at]!;
    const rest = pattern.slice(at);
    if ((at === 0 || pattern[at - 1] === '/') && /^\*\*(?:\/|$)/.test(rest)) {
      // Any number of folders, or, at the end, everything inside one.
      expression += rest.length === 2 ? '.+' : '(?:.*/)?';
      at += 2;
    } else if (char === '*') {
      if (pattern[at + 1] !== '*') expression += '[^/]*';
    } else if (char === '?') expression += '[^/]';
    else if (char === '[') {
      const set = /^\[(!|\^)?(\]?(?:\\.|[^\]\\])*)\]/.exec(rest);
      if (set === null) return undefined;
      expression += `(?!/)[${set[1] === undefined ? '' : '^'}${set[2]!.replace(/^\]/, '\\]').replaceAll('[', '\\[')}]`;
      at += set[0].length - 1;
    } else {
      if (char === '\\') at++;
      const literal = pattern[at];
      // A lone backslash at the end matches nothing.
      if (literal === undefined) return undefined;
      expression += literal.replace(/[\\^$.*+?()[\]{}|/]/, '\\$&');
    }
  }
  try {
    return new RegExp(`^${expression}$`);
  } catch {
    return undefined;
  }
}

/** Whether one rule matches a path, whichever way it then decides. */
function ruleMatches(rule: string, path: string, directory: boolean): boolean {
  const pattern = rule.replace(/^!/, '');
  if (pattern.endsWith('/') && !directory) return false;
  const bare = pattern.replace(/\/$/, '');
  if (bare === '') return false;
  // A slash before the end anchors the pattern; without one it matches a name at any depth.
  const subject = bare.includes('/') ? path : path.slice(path.lastIndexOf('/') + 1);
  return expressionOf(bare.replace(/^\//, ''))?.test(subject) === true;
}

/**
 * The rules of an ignore file, without comments and blank lines.
 *
 * @param text - The file's contents
 * @returns Its rules, in order
 * @since 0.15.0
 */
export function ignoreRulesOf(text: string): readonly string[] {
  return text
    .replace(/^\uFEFF/, '')
    .split('\n')
    .map((line) => line.replace(/\r$/, '').replace(/(?<!\\) +$/, ''))
    .filter((line) => line !== '' && !line.startsWith('#'));
}

/**
 * The rule that decides for a path when none of its folders is ignored.
 *
 * @param rules - The rules, in order
 * @param path - The path, relative to the ignore file's folder
 * @param directory - Whether the path is a folder
 * @returns The last rule that matches, an exception included, or `undefined`
 * @since 0.15.0
 */
export function decidingRule(
  rules: readonly string[],
  path: string,
  directory = false,
): string | undefined {
  return rules.findLast((rule) => ruleMatches(rule, path, directory));
}

/**
 * The rule that makes Git ignore a folder, or a folder above it.
 *
 * @param rules - The rules, in order
 * @param folder - The folder, relative to the ignore file's
 * @returns The rule, or `undefined` when Git reads the folder
 * @since 0.15.0
 */
export function ruleHidingFolder(rules: readonly string[], folder: string): string | undefined {
  const parts = folder.split('/');
  for (let depth = 1; depth <= parts.length; depth++) {
    const rule = decidingRule(rules, parts.slice(0, depth).join('/'), true);
    if (rule !== undefined && !rule.startsWith('!')) return rule;
  }
  return undefined;
}

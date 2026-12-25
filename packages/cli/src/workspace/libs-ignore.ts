/**
 * Which of a project's own `.dockerignore` rules reach inside its `libs/` folder.
 *
 * `setu adopt` moves a project under `apps/<member>/` and its rules with it, but a
 * `libs/` folder stays at the root, where every member's image copies it. A rule
 * that kept a file of that folder out has to be written for the root folder too.
 */
import { LIBS_DIR } from './library.ts';
import { dockerignoreLineProblem } from './manifest.ts';

/** The rule for a `libs/` folder that was left out whole. */
export const WHOLE_LIBS_RULE = '**';

/** Whether a rule relative to `libs/` leaves nothing in the folder. */
export function leavesNothing(rule: string): boolean {
  return /^(?:\*\*\/)*(?:\*+|\?\*|\*\?)$/.test(rule);
}

/**
 * Whether a rule uses pattern syntax this CLI cannot carry to another folder.
 *
 * Docker reads `^` as text in some rules and as an anchor in others, and a folder written before
 * the rule can change which. A slash inside a set or after a backslash hides where the first
 * folder ends, so `rulesInsideLibs` could miss a rule that reaches `libs/`.
 *
 * @param rule - The rule, relative to the project
 * @returns Whether `setu adopt` has to refuse it
 */
export function cannotBeCarried(rule: string): boolean {
  const outside = rule.replace(/\\([^])|\[\^?([^\]]*)\]/g, (_, escaped?: string, set?: string) => {
    const unclear =
      escaped === undefined ? set === '' || /[\\/]|\[:/.test(set ?? '') : /[*/]/.test(escaped);
    return unclear ? '^' : '';
  });
  return outside.includes('^');
}

/** Every start of the folder's name, the empty one and the whole one included. */
const LIBS_STARTS = Array.from({ length: LIBS_DIR.length + 1 }, (_, end) => LIBS_DIR.slice(0, end));

/** Matches text without a slash against a Docker pattern without `**`. */
function matches(pattern: string, text: string): boolean {
  const source = pattern.replace(
    /(\\.)|\[(\^?)([^\]]+)\]|([*?])|([.+^${}()|[\]\\])/g,
    (...found) => {
      const [, escape, negated, set, wildcard, plain] = found as (string | undefined)[];
      // Docker hands an escape to its regular expressions as it stands, so `\w` is a class.
      if (escape !== undefined) return escape;
      if (set !== undefined) return `[${negated}${set.replace(/\[/g, '\\[')}]`;
      if (wildcard !== undefined) return wildcard === '*' ? '[^/]*' : '[^/]';
      return `\\${plain}`;
    },
  );
  try {
    return new RegExp(`^(?:${source})$`).test(text);
  } catch {
    // A set such as `[z-a]` is a pattern Docker refuses the build for as well.
    return false;
  }
}

/** The rules below `libs/` for one rule; `''` stands for the whole folder. */
function inside(rule: string, atStart: boolean): readonly string[] {
  const stars = rule.indexOf('**');
  const slash = rule.indexOf('/');
  if (stars === -1 || (slash !== -1 && slash < stars)) {
    const first = slash === -1 ? rule : rule.slice(0, slash);
    return matches(first, LIBS_DIR) ? [slash === -1 ? '' : rule.slice(slash + 1)] : [];
  }
  const head = rule.slice(0, stars);
  const tail = rule.slice(stars + 2);
  const reaches = LIBS_STARTS.some((start) => matches(head, start));
  if (tail === '' || tail === '/') return reaches ? [''] : [];
  if (atStart && head === '' && !/^\/|[*?[\]\\]/.test(tail)) {
    // `**.key`: with nothing but text after it, a leading `**` means "ends with".
    return [`**/*${tail}`, ...inside(`*${tail}`, false)];
  }
  // Anywhere else `**` is any number of whole folders, none included, whether or
  // not a slash follows it: `lib**s/x` matches `libs/s/x` and `libs/x`.
  const rest = tail.replace(/^\//, '');
  return [...(reaches ? [`**/${rest}`] : []), ...inside(`${head}${rest}`, false)];
}

/**
 * Rewrites a rule for the project's root as rules for its `libs/` folder.
 *
 * Follows Docker's matching, checked against real builds: a pattern is anchored to
 * the root, and a matched folder takes its contents with it.
 *
 * @param rule - The rule, relative to the project
 * @returns The rules, relative to `libs/`; none when it cannot match in there
 */
export function rulesInsideLibs(rule: string): readonly string[] {
  const clean = rule
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/');
  const found = inside(clean, true);
  if (found.includes('')) return [WHOLE_LIBS_RULE];
  return [...new Set(found)].map((line) =>
    // `libs/#x` is a rule, but on its own `#x` reads as a comment; Docker drops the `./`.
    dockerignoreLineProblem(line) === undefined ? line : `./${line}`,
  );
}

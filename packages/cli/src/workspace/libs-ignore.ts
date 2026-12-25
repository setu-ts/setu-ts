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
  return /^(?:\*\*\/)*(?:\*+|\*?\?\*+|\*\*+\?\*+|\*\?)$/.test(rule);
}

/**
 * Whether a rule uses pattern syntax this CLI cannot carry to another folder.
 *
 * A rule with none of `* ? [ ] \` is plain text to Docker, and stays so. In the others `^` is text in some
 * rules and an anchor in others, and a folder written before the rule can change which. A slash inside a set or after a backslash hides where the first
 * folder ends, and an escaped letter other than `\d`, `\s` and `\w` can be an anchor. `|`, `{` and
 * `}` are operators. `rulesInsideLibs` could miss a rule that
 * reaches `libs/` through any of these.
 *
 * @param rule - The rule, relative to the project
 * @returns Whether `setu adopt` has to refuse it
 */
export function cannotBeCarried(rule: string): boolean {
  if (!/[*?[\]\\]/.test(rule)) return false;
  const outside = rule.replace(/\\([^])|\[\^?([^\]]*)\]/g, (_, escaped?: string, set?: string) => {
    const unclear =
      escaped === undefined
        ? set === '' || /[\\/]|\[:/.test(set ?? '')
        : /[^\W_dsw]|[*/]/.test(escaped);
    return unclear ? '^' : '';
  });
  return /[\^|{}]/.test(outside);
}

/**
 * Spells a rule so that it means the same once a folder is written before it.
 *
 * With nothing but text after it, a leading `**` means "ends with": `**.key` matches
 * `config/tls.key`. After a folder, as in `apps/shop/**.key`, it is whole folders only and
 * matches a file named `.key`.
 *
 * @param rule - The rule, relative to the folder it is written for
 * @returns The rule to write after that folder
 */
export function spelledForFolder(rule: string): string {
  return rule.replace(/^((?:\.?\/)*)\*\*([^*?[\]\\/][^*?[\]\\]*)$/, '$1**/*$2');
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

/**
 * The rules below `libs/` when a set stands for the slash after it.
 *
 * `*` and `?` stop at a slash in Docker, but a set does not: `libs[^a]x` matches `libs/x`.
 */
function acrossSets(rule: string): readonly string[] {
  const [first] = rule.split(/\/|\*\*/, 1);
  return [...first.matchAll(/\[\^?[^\]]+\]/g)].flatMap(({ 0: set, index }) => {
    const rest = rule.slice(index + set.length);
    // No file's path ends in a slash or holds two in a row.
    if (rest === '' || rest.startsWith('/') || !setMatchesSlash(set)) return [];
    return matches(first.slice(0, index), LIBS_DIR) ? [rest] : [];
  });
}

/** Whether a set such as `[^a]` or `[+-9]` holds a slash. */
function setMatchesSlash(set: string): boolean {
  try {
    return new RegExp(set.replace(/(?!^)\[/g, '\\[')).test('/');
  } catch {
    return false;
  }
}

/** The rules below `libs/` for one rule; `''` stands for the whole folder. */
function inside(rule: string): readonly string[] {
  return [...acrossSets(rule), ...insideFolders(rule)];
}

/** `inside` for the slashes the rule writes. */
function insideFolders(rule: string): readonly string[] {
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
  // Here `**` is any number of whole folders, none included, whether or
  // not a slash follows it: `lib**s/x` matches `libs/s/x` and `libs/x`.
  const rest = tail.replace(/^\//, '');
  return [...(reaches ? [`**/${rest}`] : []), ...inside(`${head}${rest}`)];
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
  // `**./x` can leave a `.` for a folder's name, which no file has and Docker would drop.
  const found = inside(spelledForFolder(clean))
    // `libs/**.key` is whole folders and then `.key`; cut off its folder, it would mean "ends with".
    .map((line) => line.replace(/^\*\*(?=[^*/])/, '**/'))
    .filter((line) => !line.split('/').includes('.'));
  if (found.includes('')) return [WHOLE_LIBS_RULE];
  return [...new Set(found)].map((line) =>
    // `libs/#x` is a rule, but on its own `#x` reads as a comment; Docker drops the `./`.
    dockerignoreLineProblem(line) === undefined ? line : `./${line}`,
  );
}

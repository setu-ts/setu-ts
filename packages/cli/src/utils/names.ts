/**
 * Name normalization utilities. Derives multiple naming conventions from a single input.
 *
 * @module
 */

/**
 * The five naming forms derived from an input string.
 */
export interface DerivedNames {
  /** The raw input as provided by the user. */
  readonly raw: string;
  /** kebab-case: lowercase with hyphens (e.g., user-profile). */
  readonly kebab: string;
  /** camelCase: lowercase first letter, no separators (e.g., userProfile). */
  readonly camel: string;
  /** PascalCase: uppercase first letter, no separators (e.g., UserProfile). */
  readonly pascal: string;
  /** SCREAMING_SNAKE_CASE: uppercase with underscores (e.g., USER_PROFILE). */
  readonly screaming: string;
}

/**
 * Derive all five naming forms from a raw input string.
 *
 * @param raw - The input string (e.g., "user-profile", "UserProfile", "user profile")
 * @returns A DerivedNames object containing all five variants
 */
export function deriveNames(raw: string): DerivedNames {
  // First, normalize all separators (spaces, hyphens, underscores) to hyphens
  let normalized = raw.replace(/[\s_-]+/g, '-');

  // Then, split camelCase/PascalCase by inserting hyphens before uppercase letters
  // that are followed by lowercase letters (to avoid splitting acronyms incorrectly)
  normalized = normalized.replace(/([A-Z])([a-z])/g, '-$1$2');

  // Finally, split by hyphens and filter empty strings
  const wordsRaw = normalized.split('-').filter((w) => w.length > 0);

  // Lowercase version for word processing
  const words = wordsRaw.map((w) => w.toLowerCase());

  if (words.length === 0) {
    return { raw, kebab: '', camel: '', pascal: '', screaming: '' };
  }

  // kebab-case: lowercase with hyphens
  const kebab = words.join('-');

  // camelCase: first word lowercase, subsequent words capitalized (first upper, rest lower)
  const camel =
    words[0] +
    words
      .slice(1)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
      .join('');

  // PascalCase: all words capitalized (first upper, rest lower)
  const pascal = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join('');

  // SCREAMING_SNAKE_CASE: all uppercase with underscores
  const screaming = words.map((w) => w.toUpperCase()).join('_');

  return {
    raw,
    kebab,
    camel,
    pascal,
    screaming,
  };
}

/**
 * Reports whether a disk name can enter generated imports without normalization.
 *
 * @param name - The existing artifact or module's base name
 * @returns Whether the name is already kebab-case and derives safe identifiers
 */
export function isKebabIdentifier(name: string): boolean {
  const names = deriveNames(name);
  return names.kebab === name && isIdentifierSafe(names);
}

/**
 * Reports whether these names are safe to use as both a TypeScript identifier
 * and a single filesystem path segment.
 *
 * Every name-taking verb that GENERATES source uses the derived forms in two
 * ways at once: schematics interpolate them into declarations
 * (`class <Pascal>Service`, `<camel>Middleware`, `<SCREAMING>_EVENT`) and into
 * string literals (`@Injectable({ token: '<kebab>-service' })`), and the
 * commands join the kebab into a filesystem path — a workspace member
 * (`generate app`, `adopt`), a library, or an artifact file name
 * (`src/controllers/<kebab>.controller.ts`). `setu new` joins the kebab into a path
 * and a manifest and never into an identifier, so it runs
 * {@linkcode isPathSegmentSafe} alone — a project may be called `3d-shop`.
 *
 * Beyond the path rules:
 *
 * - every derived form must be an ASCII identifier: Pascal and camel
 *   `[A-Za-z][A-Za-z0-9]*`, SCREAMING `[A-Z][A-Z0-9_]*`. That refuses a leading
 *   digit (`2fa` would emit `class 2faService`) and every punctuation character
 *   `deriveNames` carries through: `a:b` emitted `class A:bService`, and `x'y`
 *   closed the `@Injectable` token literal early, which is source injection from
 *   argv. Non-ASCII letters (`café`) are refused: the scanners `setu check` and
 *   `setu sync` read barrels with are ASCII, and npm and Docker refuse such names
 *   (see {@linkcode asciiNameHint} for the suggestion a refusal prints);
 * - the kebab must carry an ASCII letter — the refusals around this have always
 *   said "must contain a letter", and `setu adopt` derives its member name from a
 *   directory, where `--dir .` once produced `apps/.`.
 *
 * Reserved words (`class`, `new`) are NOT rejected: every schematic prefixes or
 * suffixes the derived form, so `class` yields the perfectly valid
 * `ClassService`, and the route schematic renders it as the path `/class`.
 *
 * @param names - The derived naming forms to test
 * @returns True when the names are safe as identifiers and as one path segment
 */
export function isIdentifierSafe(names: DerivedNames): boolean {
  return (
    /[a-zA-Z]/.test(names.kebab) &&
    IDENTIFIER.test(names.pascal) &&
    IDENTIFIER.test(names.camel) &&
    SCREAMING_IDENTIFIER.test(names.screaming) &&
    isPathSegmentSafe(names)
  );
}

/**
 * Reports whether the derived kebab is one portable path segment.
 *
 * The rule every name-taking verb shares, because every one of them joins the
 * kebab into a path, and `setu new` also writes it into manifests as a string
 * (`wrangler.toml`'s `name = "<kebab>"`). It is an allowlist rather than a list
 * of refusals: the kebab starts with an ASCII letter or digit and holds only
 * ASCII letters, digits, `.` and `-`, in at most {@linkcode MAX_COMPONENT_BYTES},
 * and lower-cased it is a valid image-name component (`.` and `-` only between
 * letters or digits), since the generated README tags the image with it.
 * That refuses, by construction:
 *
 * - an empty segment (`___` normalizes to nothing) and `.`/`..` or any leading
 *   dot, which make `joinPath(dir, kebab)` name a directory that is not a new one
 *   (or a hidden one);
 * - `/`, and `\` (a separator Deno honours on Windows) — `deriveNames` preserves
 *   both verbatim, so `deriveNames('../sibling').kebab` is `../sibling`, and
 *   joining it wrote the scaffold into an ancestor;
 * - every control character, and every quote or other punctuation, which broke
 *   the string it was written into;
 * - an over-long name, which the filesystem refused mid-write
 *   (`File name too long`) as an uncaught rejection rather than a refusal.
 * - a non-ASCII letter (`café`), which npm refuses in a package name and
 *   Docker in an image name, and which the barrel scanners do not read;
 * - `a..b`, `x.-y` or a trailing `-`, which Docker refuses as an image name.
 *
 * The check looks at the derived kebab, not the raw input: a raw `a\r\nb`
 * normalizes the CR/LF away into `a-b`, which is harmless. A verb that APPENDS
 * to the kebab (an artifact file name, a library's test file) checks the
 * planned file names too, with {@linkcode overlongComponent} — a kebab at this
 * bound plus `.controller.ts` is over it.
 *
 * @param names - The derived naming forms to test
 * @returns True when the kebab is safe as one path segment
 */
export function isPathSegmentSafe(names: DerivedNames): boolean {
  return (
    PATH_SEGMENT.test(names.kebab) &&
    IMAGE_COMPONENT.test(names.kebab.toLowerCase()) &&
    !names.kebab.endsWith('.') &&
    !WINDOWS_DEVICE.test(names.kebab) &&
    utf8ByteLength(names.kebab) <= MAX_COMPONENT_BYTES
  );
}

/**
 * The rule a generating verb's name refusal states, shared so the five
 * commands that print it cannot drift from {@linkcode isIdentifierSafe}.
 */
export const IDENTIFIER_NAME_RULE: string =
  'it must contain a letter, must not start with a digit, and ' +
  'may hold only ASCII letters, digits and the separators `-`, `_` and space — no path separator, ' +
  'quote or other punctuation, since each form becomes a TypeScript identifier and a file ' +
  'name — and not a Windows device name (`con`, `nul`, `com1`, …), in at most 255 bytes.';

/** The rule `setu new`'s project-name refusal states; see {@linkcode isPathSegmentSafe}. */
export const PROJECT_NAME_RULE: string =
  'It must start with an ASCII letter or digit and hold only ASCII letters, ' +
  'digits, `.` and `-` (a space or `_` becomes `-`), with `.` and `-` only between ' +
  'letters or digits once the name is in kebab case, so `My.App` (`my.-app`) is refused ' +
  '(it becomes a Docker image name) — no path separator, control character, ' +
  'quote or other punctuation — not a Windows device name (`con`, `nul`, `com1`, …, with or ' +
  'without an extension), in at most 255 bytes.';

/** The rule `setu new --runtime cloudflare-workers` states for its project name. */
export const WORKER_NAME_RULE: string =
  'wrangler accepts only lowercase letters, digits and -, at most 63 characters.';

/**
 * Reports whether a derived kebab is a name wrangler accepts.
 *
 * `setu new` writes the kebab into `wrangler.toml` as `name`, and wrangler
 * refuses anything outside `[a-z0-9-]` (no leading or trailing `-`) or longer
 * than 63 characters. The project-name path rule is deliberately wider — it
 * admits `.` — so a target that reaches wrangler carries
 * this check as well.
 *
 * @param kebab - The derived kebab-case project name
 * @returns Whether wrangler will accept it as a Worker name
 */
export function isWorkerNameSafe(kebab: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(kebab) && kebab.length <= 63;
}

/** A Pascal or camel form: an ASCII letter, then ASCII letters and digits. */
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9]*$/;

/** A SCREAMING form: an ASCII capital, then capitals, digits and `_`. */
const SCREAMING_IDENTIFIER = /^[A-Z][A-Z0-9_]*$/;

/** A portable segment: ASCII letters, digits, `.` and `-`, not dot-led. */
const PATH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;

/**
 * One path component of a container image reference, per the Distribution
 * reference grammar Docker uses: lowercase alphanumeric runs joined by one `.`,
 * one `_`, `__`, or a run of `-`. The README's `docker build -t <name>` uses the
 * kebab as that component, so a name it refuses (`a..b`, `x.-y`) is refused here.
 */
const IMAGE_COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;

/**
 * A Windows reserved device name, case-insensitive, with or without an
 * extension: Windows resolves `con`, `con.txt` and `CON.service.ts` alike to the
 * device, so a project or file named that cannot be created there, and a
 * repository holding one cannot be checked out. The superscript digits `¹²³` are
 * reserved alongside `0`–`9` for `COM` and `LPT`.
 */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/iu;

/**
 * Returns the first path segment over {@linkcode MAX_COMPONENT_BYTES}, if any.
 *
 * For a verb whose planned file names extend the kebab: the name guard bounds
 * the kebab, and the suffix a schematic appends can still carry a file name past
 * the ceiling, which the filesystem refuses mid-write.
 *
 * @param paths - The planned file paths, `/`-separated
 * @returns The first over-long segment, or undefined when every one fits
 */
export function overlongComponent(paths: readonly string[]): string | undefined {
  for (const path of paths) {
    for (const segment of path.split('/')) {
      if (utf8ByteLength(segment) > MAX_COMPONENT_BYTES) return segment;
    }
  }
  return undefined;
}

/** The portable per-component filename ceiling: NAME_MAX on Linux, and the
 * same 255 on NTFS and APFS. A component over it is refused with a usage error
 * instead of surfacing mid-write as `File name too long (os error 36)`. */
export const MAX_COMPONENT_BYTES = 255;

const UTF8 = new TextEncoder();

/** The kebab's length in UTF-8 bytes, the unit filesystems measure names in. */
function utf8ByteLength(text: string): number {
  return UTF8.encode(text).length;
}

/**
 * Renders a raw name safely inside a refusal message.
 *
 * Refusals quote the name the user typed. A name carrying a newline or a
 * carriage return would break out of the quoted line and forge a standalone
 * line in the rendered message, so every control character — and the two
 * Unicode line and paragraph separators, and the bidirectional format
 * characters that could reorder the quote as displayed — is rendered as its
 * `\uXXXX` escape instead — the quote stays one line and still shows exactly
 * what was typed. Everything else passes through verbatim.
 *
 * @param raw - The raw name as the user typed it
 * @returns The same name, safe to interpolate into a single-line message
 */
export function escapeName(raw: string): string {
  return raw.replace(CONTROL, escapeChar);
}

/**
 * Renders a whole output line safely for a terminal or a log.
 *
 * The backstop behind {@linkcode escapeName}: the CLI's `log` and `error`
 * sinks pass every message through it, so a value that reaches output by a
 * path no call site escaped still cannot move the cursor, redraw the line, or
 * hide text behind a carriage return. It leaves the line feed and the tab
 * alone, because the CLI's own multi-line and indented output uses both — which
 * is why an argv value is still escaped where it is quoted, and why a flag
 * value carrying a control character is refused before any command runs.
 *
 * @param text - A message about to be written
 * @returns The message with every other control character, and the two
 *   Unicode line and paragraph separators, rendered as `\uXXXX`
 */
export function escapeTerminalControls(text: string): string {
  return text.replace(CONTROL, (char) =>
    char === '\n' || char === '\t' ? char : escapeChar(char),
  );
}

/**
 * Whether a value carries a control character or a Unicode line or paragraph
 * separator — the characters {@linkcode escapeName} escapes.
 *
 * @param value - The value to test
 * @returns `true` when at least one such character is present
 */
export function hasControlCharacter(value: string): boolean {
  return CONTROL_TEST.test(value);
}

// Control characters, the two Unicode line and paragraph separators, and the
// bidirectional format characters (ALM, LRM/RLM, the embeddings and overrides,
// and the isolates), which can reorder a line as it is displayed.
const CONTROL = /[\p{Cc}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;
const CONTROL_TEST = /[\p{Cc}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

/** One character as its `\uXXXX` escape. */
function escapeChar(char: string): string {
  return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
}

/**
 * The extra sentence a name refusal prints when the name holds non-ASCII
 * characters: the first such character and, when dropping accents
 * (`normalize('NFKD')` without combining marks) yields an ASCII name the rules
 * accept, that name to try instead (`café` → `cafe`). Empty for an ASCII name.
 *
 * @param raw - The name as the user typed it
 * @param accepts - The rule the refusing command applies to the suggestion
 * @returns A sentence starting with a space, or the empty string
 */
export function asciiNameHint(raw: string, accepts: (names: DerivedNames) => boolean): string {
  const offending = [...raw].find((char) => char.codePointAt(0)! > 0x7f);
  if (offending === undefined) return '';
  // A combining mark, a format character or a non-ASCII space is invisible on
  // its own, so it is named by its code point.
  const shown = /^[\p{M}\p{Cf}\p{Z}]$/u.test(offending)
    ? `U+${offending.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`
    : escapeName(offending);
  const stripped = raw.normalize('NFKD').replace(/\p{M}/gu, '');
  const suggestion = /^[\x20-\x7e]+$/.test(stripped) ? deriveNames(stripped) : undefined;
  return (
    ` \`${shown}\` is not ASCII` +
    (suggestion !== undefined && accepts(suggestion) ? `; try \`${suggestion.kebab}\`.` : '.')
  );
}

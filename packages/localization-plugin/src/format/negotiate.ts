/**
 * Locale negotiation — `Accept-Language` parsing and matching a client's
 * preferences against the application's supported set.
 *
 * Pure and import-free, so the server middleware and a browser (over
 * `navigator.languages`) negotiate with the same rules. Every candidate is
 * matched against the SUPPORTED set only: client text never selects a locale
 * the application did not configure, and a malformed tag is "no match", never
 * a thrown error.
 *
 * @module
 * @since 0.9.0
 */
import type { AcceptLanguage } from './types.ts';

/**
 * The header is sliced to this many characters BEFORE it is split, so an
 * oversized header costs one slice rather than one parse per range — a bound
 * applied after the split would already have paid the cost it exists to
 * prevent.
 */
const MAX_HEADER_LENGTH = 1024;

/** At most this many ranges are considered; any real browser sends fewer. */
const MAX_RANGES = 16;

/**
 * BCP 47's practical maximum for a well-formed tag; a longer range or
 * candidate is dropped. Exported so configuration validation refuses a
 * supported tag no client could ever select.
 */
export const MAX_RANGE_LENGTH = 35;

/** RFC 9110 §12.4.2 qvalue: `0`–`1` with at most three decimals. */
const QVALUE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

/** An empty parse, shared so a missing header allocates nothing. */
const EMPTY: AcceptLanguage = Object.freeze({
  preferred: Object.freeze([]),
  excluded: Object.freeze([]),
});

/**
 * Reads one range's `q` parameter. A missing or malformed value counts as
 * `1`: a client that wrote an unparseable weight still sent the range.
 */
function qualityOf(params: readonly string[]): number {
  for (const raw of params) {
    const param = raw.trim();
    if (param.length > 2 && (param[0] === 'q' || param[0] === 'Q') && param[1] === '=') {
      const value = param.slice(2);
      return QVALUE.test(value) ? Number(value) : 1;
    }
  }
  return 1;
}

/**
 * Parses an `Accept-Language` header under a bound.
 *
 * The value is sliced to 1024 characters before splitting, at most 16 ranges
 * are read, and a range longer than 35 characters is dropped. Ranges with
 * `q=0` are returned in `excluded`; the rest in `preferred`, ordered by `q`
 * descending and stable on ties.
 *
 * @param value - The raw header value (`null` or empty when absent)
 * @returns The ordered preferences and the explicit exclusions
 * @example
 * ```typescript
 * parseAcceptLanguage('fr;q=0.5, de, en;q=0');
 * // { preferred: ['de', 'fr'], excluded: ['en'] }
 * ```
 * @since 0.9.0
 */
export function parseAcceptLanguage(value: string | null | undefined): AcceptLanguage {
  if (value === null || value === undefined || value.length === 0) {
    return EMPTY;
  }
  const parts = value.slice(0, MAX_HEADER_LENGTH).split(',', MAX_RANGES);
  const ranked: { readonly tag: string; readonly q: number }[] = [];
  const excluded: string[] = [];
  for (const part of parts) {
    const segments = part.split(';');
    // `split` always yields at least one element, so `segments[0]` is a string.
    const tag = segments[0].trim();
    if (tag.length === 0 || tag.length > MAX_RANGE_LENGTH) {
      continue;
    }
    const q = qualityOf(segments.slice(1));
    if (q === 0) {
      excluded.push(tag);
    } else {
      ranked.push({ tag, q });
    }
  }
  // Array.prototype.sort is stable, so equal weights keep header order.
  ranked.sort((a, b) => b.q - a.q);
  return { preferred: ranked.map((entry) => entry.tag), excluded };
}

/**
 * Canonicalizes a tag, answering `undefined` instead of throwing.
 *
 * `Intl.getCanonicalLocales` throws `RangeError` on a malformed tag (`en_US`,
 * an empty string, an over-long subtag), and the input is client-controlled,
 * so the throw is caught here and means "no match".
 */
function canonical(tag: string): string | undefined {
  try {
    return Intl.getCanonicalLocales(tag)[0];
  } catch {
    return undefined;
  }
}

/**
 * The canonical form of each supported tag, computed once per supported
 * array. The middleware hands the same array on every request, so this is
 * registration-time work after the first call.
 */
const canonicalSupported = new WeakMap<readonly string[], readonly (string | undefined)[]>();

function canonicalOf(supported: readonly string[]): readonly (string | undefined)[] {
  let entry = canonicalSupported.get(supported);
  if (entry === undefined) {
    entry = supported.map(canonical);
    canonicalSupported.set(supported, entry);
  }
  return entry;
}

/** Whether an excluded range covers a supported tag — exactly or as a prefix. */
function excludes(range: string, tag: string): boolean {
  if (range === '*') {
    return true;
  }
  const r = range.toLowerCase();
  const t = tag.toLowerCase();
  return t === r || t.startsWith(`${r}-`);
}

/**
 * The language and script a canonical tag stands for, with the script `Intl`
 * knows for its region: `zh-TW` is `zh-Hant`, `en-GB` is `en-Latn`. `undefined`
 * for a tag without a language, which would otherwise become English.
 */
function writtenForm(tag: string): string | undefined {
  if (/^und(?:-|$)/i.test(tag)) {
    return undefined;
  }
  const { language, script } = new Intl.Locale(tag).maximize();
  return `${language}-${script ?? ''}`;
}

/** The region a canonical tag stands for: `en` is `US`, as `Intl` knows it. */
function regionOf(tag: string): string | undefined {
  return new Intl.Locale(tag).maximize().region;
}

/** A candidate as a canonical tag, or `''`, which no supported tag equals. */
function namedTag(candidate: string): string {
  return candidate.length > MAX_RANGE_LENGTH ? '' : (canonical(candidate) ?? '');
}

/** The written form of each supported tag, computed once as the canonical tags are. */
const writtenSupported = new WeakMap<readonly string[], readonly (string | undefined)[]>();

function writtenOf(
  supported: readonly string[],
  canonicalTags: readonly (string | undefined)[],
): readonly (string | undefined)[] {
  let entry = writtenSupported.get(supported);
  if (entry === undefined) {
    entry = canonicalTags.map((tag) => (tag === undefined ? undefined : writtenForm(tag)));
    writtenSupported.set(supported, entry);
  }
  return entry;
}

/**
 * Picks the first supported locale a client's candidates select.
 *
 * Each candidate is canonicalized (a malformed one is skipped) and matched in
 * this order:
 *
 * 1. exactly;
 * 2. with subtags stripped right-to-left (`de-Latn-AT` → `de-Latn` → `de`),
 *    when the shorter tag is in the same script;
 * 3. a supported locale of the same language and script that no `excluded`
 *    range names (`en-GB` → `en-US`, `zh-TW` → `zh-Hant`): of several, one a
 *    later candidate names, then one of the same region, then the first;
 * 4. with subtags stripped, in another script.
 *
 * A `*` candidate selects the first supported locale that no `excluded` range
 * covers.
 *
 * @param candidates - Client preferences, highest first
 * @param supported - The application's supported tags, default first
 * @param excluded - Ranges the client marked `q=0`
 * @returns The matched supported tag, or `undefined` when nothing matched
 * @example
 * ```typescript
 * negotiateLocale(['de-AT', 'en'], ['en', 'de']); // 'de'
 * negotiateLocale(['pt'], ['en', 'pt-BR']);       // 'pt-BR'
 * negotiateLocale(['*'], ['en', 'fr'], ['en']);   // 'fr'
 * ```
 * @since 0.9.0
 */
export function negotiateLocale(
  candidates: readonly string[],
  supported: readonly string[],
  excluded: readonly string[] = [],
): string | undefined {
  const canonicalTags = canonicalOf(supported);
  for (const candidate of candidates) {
    if (candidate === '*') {
      const index = supported.findIndex((tag) => !excluded.some((range) => excludes(range, tag)));
      if (index >= 0) {
        return supported[index];
      }
      continue;
    }
    // The same cap the header parse applies, so a query value or cookie of any
    // size costs one length check, never a canonicalization.
    if (candidate.length > MAX_RANGE_LENGTH) {
      continue;
    }
    const wanted = canonical(candidate);
    if (wanted === undefined) {
      continue;
    }
    let found = -1;
    for (let tag = wanted; tag !== '' && found < 0;) {
      found = canonicalTags.indexOf(tag);
      tag = tag.slice(0, Math.max(0, tag.lastIndexOf('-')));
    }
    if (canonicalTags[found] !== wanted) {
      const written = writtenOf(supported, canonicalTags);
      const form = writtenForm(wanted);
      if (form !== undefined && (found < 0 || written[found] !== form)) {
        const near = supported
          .map((_tag, index) => index)
          .filter(
            (index) =>
              written[index] === form &&
              !excluded.some((range) => range !== '*' && excludes(range, supported[index]!)),
          );
        if (near.length > 0) {
          // Of several, the variant the visitor names later, or the one of the same region.
          const named = candidates.map((tag) => canonicalTags.indexOf(namedTag(tag)));
          const region = regionOf(wanted);
          found =
            named.find((index) => near.includes(index)) ??
            near.find((index) => regionOf(canonicalTags[index]!) === region) ??
            near[0]!;
        }
      }
    }
    if (found >= 0) {
      return supported[found];
    }
  }
  return undefined;
}

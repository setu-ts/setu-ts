/**
 * The two search sections, shared by the page markup, the modal component and the
 * API graft so the names, the filter key and the weight exist in exactly one place.
 */

/** The Guides section: everything the site renders itself. */
export const GUIDES_SECTION = 'Guides';

/** The API section: the grafted reference pages. */
export const API_SECTION = 'API';

/** The sections in display order; the first is where every opening of the dialog starts. */
export const SEARCH_SECTIONS = [GUIDES_SECTION, API_SECTION] as const;

/** The Pagefind filter key the section radios drive. */
export const SECTION_FILTER_KEY = 'section';

/**
 * The Pagefind weight of an API page's text. It lowers that text, so guides tend to
 * rank higher in a search that covers both sections. Result counts do not change;
 * the order inside API can.
 */
export const API_SEARCH_WEIGHT = '0.2';

/** Pagefind's own test for an exact-phrase search. */
const EXACT_PHRASE = /^\s*".+"\s*$/;

/**
 * The result count per section, or nothing when the library reports no totals, as
 * for a search with only symbols. It counts the other section before it applies an
 * exact phrase, so for such a search only the shown section's count is known.
 */
export function sectionCounts(
  term: string,
  selected: string,
  shown: number,
  totals: Readonly<Record<string, number>> | undefined,
): Readonly<Record<string, number>> | undefined {
  if (totals === undefined) return undefined;
  return { ...(EXACT_PHRASE.test(term) ? {} : totals), [selected]: shown };
}

/** Builds one option's label; the count shows only with a search term and a known count. */
export function sectionOptionLabel(name: string, term: string, count: number | undefined): string {
  return term !== '' && count !== undefined ? `${name} (${count})` : name;
}

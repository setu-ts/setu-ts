/**
 * The two search sections, shared by the page markup, the modal component and the
 * API graft so the names, the filter key and the weight exist in exactly one place.
 */

/** The Guides section: everything the site renders itself. */
export const GUIDES_SECTION = 'Guides';

/** The API section: the grafted reference pages. */
export const API_SECTION = 'API';

/** The sections in display order; the first is where every search starts. */
export const SEARCH_SECTIONS = [GUIDES_SECTION, API_SECTION] as const;

/** The Pagefind filter key the section radios drive. */
export const SECTION_FILTER_KEY = 'section';

/**
 * The Pagefind weight of an API page's text. A search in one section is not
 * affected; when a search covers both, guides rank above the reference pages.
 */
export const API_SEARCH_WEIGHT = '0.2';

/** Builds one option's label; the count shows only with a search term and a known count. */
export function sectionOptionLabel(name: string, term: string, count: number | undefined): string {
  return term !== '' && count !== undefined ? `${name} (${count})` : name;
}

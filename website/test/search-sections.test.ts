import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  API_SEARCH_WEIGHT,
  API_SECTION,
  GUIDES_SECTION,
  SEARCH_SECTIONS,
  SECTION_FILTER_KEY,
  sectionCounts,
  sectionOptionLabel,
} from '../src/lib/search-sections.ts';

function readWebsiteFile(path: string): Promise<string> {
  return readFile(new URL(`../${path}`, import.meta.url), 'utf8');
}

describe('sectionOptionLabel', () => {
  it('shows the count when a search term is present and the count is known', () => {
    expect(sectionOptionLabel(GUIDES_SECTION, 'tenant', 80)).toBe('Guides (80)');
    expect(sectionOptionLabel(API_SECTION, 'tenant', 12)).toBe('API (12)');
  });

  it('shows the bare name when there is no search term', () => {
    expect(sectionOptionLabel(GUIDES_SECTION, '', 80)).toBe('Guides');
  });

  it('shows a known zero count, so an empty section is visible', () => {
    expect(sectionOptionLabel(GUIDES_SECTION, 'tenant', 0)).toBe('Guides (0)');
  });

  it('shows the bare name when the count is unknown', () => {
    expect(sectionOptionLabel(API_SECTION, 'tenant', undefined)).toBe('API');
  });
});

describe('sectionCounts', () => {
  const totals = { Guides: 100, API: 26 };

  it('counts both sections for a plain search', () => {
    expect(sectionCounts('dependency injection', GUIDES_SECTION, 100, totals)).toEqual(totals);
  });

  it.each(['"dependency injection"', ' "dependency injection" '])(
    'counts only the shown section for the exact phrase %j',
    (term) => {
      expect(sectionCounts(term, GUIDES_SECTION, 14, totals)).toEqual({ Guides: 14 });
    },
  );

  it.each(['"dependency injection', 'dependency "injection"', '"dependency injection" x'])(
    'counts both sections for %s, which is not an exact phrase',
    (term) => {
      expect(sectionCounts(term, GUIDES_SECTION, 100, totals)).toEqual(totals);
    },
  );

  it('counts nothing when the library reports no totals', () => {
    expect(sectionCounts('x', API_SECTION, 0, undefined)).toBeUndefined();
  });
});

describe('shared search constants', () => {
  it('offers Guides first and API second', () => {
    expect(SEARCH_SECTIONS).toEqual(['Guides', 'API']);
    expect(SECTION_FILTER_KEY).toBe('section');
    expect(API_SEARCH_WEIGHT).toBe('0.2');
  });

  it('Base.astro filters the main content through the constants, never a literal copy', async () => {
    const base = await readWebsiteFile('src/layouts/Base.astro');
    expect(base).toContain("from '../lib/search-sections'");
    expect(base).toContain('${SECTION_FILTER_KEY}:${GUIDES_SECTION}');
    expect(base).not.toContain(`section:${GUIDES_SECTION}`);
  });

  it('graft.mjs marks the API container through the constants, never a literal copy', async () => {
    const graft = await readWebsiteFile('scripts/graft.mjs');
    expect(graft).toContain("from '../src/lib/search-sections.ts'");
    expect(graft).toContain('${SECTION_FILTER_KEY}:${API_SECTION}');
    expect(graft).toContain('data-pagefind-weight="${API_SEARCH_WEIGHT}"');
    expect(graft).not.toContain(`section:${API_SECTION}`);
    expect(graft).not.toContain(`data-pagefind-weight="${API_SEARCH_WEIGHT}"`);
  });
});

describe('SearchModal', () => {
  it('keeps the default modal content and adds the section radios under the input', async () => {
    const modal = await readWebsiteFile('src/components/SearchModal.astro');
    for (const tag of [
      'pagefind-modal-header',
      'pagefind-input',
      'pagefind-modal-body',
      'pagefind-summary',
      'pagefind-results',
      'pagefind-modal-footer',
      'pagefind-keyboard-hints',
    ]) {
      expect(modal, tag).toContain(`<${tag}`);
    }
    expect(modal).toContain('<legend class="visually-hidden">Search in</legend>');
    expect(modal).toContain('type="radio"');
    expect(modal).toContain('SEARCH_SECTIONS.map');
    expect(modal).toContain('reset-on-close');
  });

  it('sets the start filter by assignment, searches for the typed text on change and resets on close', async () => {
    const modal = await readWebsiteFile('src/components/SearchModal.astro');
    expect(modal).toContain('instance.searchFilters =');
    expect(modal).toContain('triggerSearchWithFilters(input?.value ?? instance.searchTerm');
    expect(modal).not.toContain('triggerFilters(');
    expect(modal).toMatch(/addEventListener\(\s*'close'/);
    expect(modal).toContain('GUIDES_SECTION');
    expect(modal).toContain('sectionOptionLabel');
    expect(modal).toContain('class="search-sections" hidden>');
    expect(modal).toMatch(/\.search-sections\[hidden\] \{\s*display: none;/);
  });

  it('Base.astro gives the search dialog the site theme, at load and on every switch', async () => {
    const base = await readWebsiteFile('src/layouts/Base.astro');
    const site = base.match(/documentElement\.dataset\.theme = (\w+);/g) ?? [];
    const search = base.match(/documentElement\.dataset\.pfTheme = (\w+);/g) ?? [];
    expect(site).toHaveLength(2);
    expect(search).toEqual(site.map((line) => line.replace('.theme', '.pfTheme')));
  });

  it('Base.astro renders the component instead of a bare modal', async () => {
    const base = await readWebsiteFile('src/layouts/Base.astro');
    expect(base).toContain('<SearchModal />');
    expect(base).not.toContain('<pagefind-modal ');
  });
});

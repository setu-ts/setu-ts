import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { rewriteHref, resolvedMdToRoute } from '../src/lib/docs-links.ts';
import { siteSection } from '../src/lib/site-section.ts';

function readWebsiteFile(path: string): Promise<string> {
  return readFile(new URL(`../${path}`, import.meta.url), 'utf8');
}

describe('SECURITY.md routing', () => {
  it('rewriteHref routes SECURITY.md links to /security/', () => {
    expect(rewriteHref('../SECURITY.md', 'docs')).toBe('/security/');
    expect(rewriteHref('SECURITY.md', '')).toBe('/security/');
  });

  it('rewriteHref keeps the anchor on the security route', () => {
    expect(rewriteHref('../SECURITY.md#supported-versions', 'docs')).toBe(
      '/security/#supported-versions',
    );
  });

  it('resolvedMdToRoute maps the resolved SECURITY.md path', () => {
    expect(resolvedMdToRoute('/SECURITY.md')).toBe('/security/');
  });

  it('siteSection marks /security/ as docs', () => {
    expect(siteSection('/security/')).toBe('docs');
    expect(siteSection('/security')).toBe('docs');
  });

  it('the repository collection renders SECURITY.md at /security/', async () => {
    const config = await readWebsiteFile('src/content.config.ts');
    expect(config).toContain("'SECURITY.md'");
    const page = await readWebsiteFile('src/pages/[reference].astro');
    expect(page).toContain("'SECURITY'");
  });

  it('the footer links Security right after Changelog', async () => {
    const base = await readWebsiteFile('src/layouts/Base.astro');
    expect(base).toMatch(
      /<a href="\/changelog\/">Changelog<\/a>\s*<a href="\/security\/">Security<\/a>/,
    );
  });
});

import { describe, expect, it } from 'vitest';
import { siteUrl } from '../../../src/utils/repository-links.ts';

describe('siteUrl', () => {
  it('names the rendered site, with a trailing slash for the home page', () => {
    expect(siteUrl('')).toBe('https://setu-ts.dev/');
    expect(siteUrl('docs/cli/')).toBe('https://setu-ts.dev/docs/cli/');
    expect(siteUrl('/docs/cli/')).toBe('https://setu-ts.dev/docs/cli/');
  });

  it('names a package page the way the site routes one', () => {
    expect(siteUrl('packages/database-plugin/')).toBe(
      'https://setu-ts.dev/packages/database-plugin/',
    );
    expect(siteUrl('packages/full-stack-starter/')).toBe(
      'https://setu-ts.dev/packages/full-stack-starter/',
    );
  });

  it('keeps an anchor on the page it names', () => {
    expect(siteUrl('packages/database-plugin/#drizzle-pool-setup')).toBe(
      'https://setu-ts.dev/packages/database-plugin/#drizzle-pool-setup',
    );
    expect(siteUrl('packages/database-plugin/#migrations-and-readiness')).toBe(
      'https://setu-ts.dev/packages/database-plugin/#migrations-and-readiness',
    );
  });
});

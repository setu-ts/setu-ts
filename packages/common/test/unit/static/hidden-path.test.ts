import { describe, expect, it } from 'vitest';

import { isHiddenPath } from '../../../src/index.ts';

describe('isHiddenPath', () => {
  it.each([
    '.env',
    '/.env',
    '.git/config',
    'docs/.hidden',
    'docs/.hidden/page.html',
    'docs\\.hidden',
    '.well-known/.env',
    '.well-known-old/x',
    '.WELL-KNOWN/x',
    'docs/.well-known/x',
    './robots.txt',
  ])('counts %s as hidden', (path) => {
    expect(isHiddenPath(path)).toBe(true);
  });

  it.each([
    '',
    '/',
    'robots.txt',
    '/assets/app.js',
    'a.b/c.d.txt',
    'trailing.',
    '.well-known',
    '.well-known/security.txt',
    '/.well-known/acme-challenge/token',
  ])('does not count "%s"', (path) => {
    expect(isHiddenPath(path)).toBe(false);
  });
});

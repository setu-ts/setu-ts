/** Every problem type the packages write has a page on the website. */
import { readFile } from 'node:fs/promises';
import { globSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DATABASE_PROBLEM_TYPES, ERROR_TYPE_BASE } from '@setu-ts/common';
import { STATUS_TITLES } from '@setu-ts/exceptions';
import {
  NAMED_PROBLEM_TYPES,
  PROBLEM_TYPE_NAVIGATION,
  PROBLEM_TYPES,
  STATUS_PROBLEM_TYPES,
} from '../website/src/lib/problem-types.ts';

const sources = globSync('packages/{*,starters/*}/src/**/*.ts');
const WRITTEN = /(?:\$\{ERROR_TYPE_BASE\}|https:\/\/setu-ts\.dev\/errors)\/([a-z0-9-]+)/g;

/** Slug → the files that write it. */
async function writtenTypes(): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  for (const file of sources) {
    for (const [, slug] of (await readFile(file, 'utf8')).matchAll(WRITTEN)) {
      found.set(slug!, [...(found.get(slug!) ?? []), file]);
    }
  }
  return found;
}

/** The rows of the guard's own status table, which the plugin does not export. */
async function featureFlagTitles(): Promise<Record<string, string>> {
  const file = 'packages/feature-flags-plugin/src/middleware/feature-flag-middleware.ts';
  const table = /const STATUS_TITLES[^{]*\{([^}]*)\}/.exec(await readFile(file, 'utf8'))![1]!;
  return Object.fromEntries(
    [...table.matchAll(/(\d{3}): '([^']+)'/g)].map(([, status, title]) => [status, title]),
  );
}

describe('the website error pages', () => {
  it('cover exactly the named types the sources write', async () => {
    const written = await writtenTypes();
    // Proof that the scan sees each of the ways a source spells a type.
    expect([...written.keys()]).toEqual(
      expect.arrayContaining([
        'validation',
        'not-acceptable',
        'version-conflict',
        'check-violation',
      ]),
    );
    expect(NAMED_PROBLEM_TYPES.map(({ slug }) => slug).sort()).toEqual([...written.keys()].sort());
  });

  it('repeat the title of each database type', () => {
    for (const [slug, { type, title }] of Object.entries(DATABASE_PROBLEM_TYPES)) {
      expect(type).toBe(`${ERROR_TYPE_BASE}/${slug}`);
      expect(NAMED_PROBLEM_TYPES.find((page) => page.slug === slug)).toMatchObject({ title });
    }
  });

  it('cover exactly the statuses of the two title tables, with their titles', async () => {
    const guard = await featureFlagTitles();
    expect(guard).toMatchObject({ 410: 'Gone', 451: 'Unavailable For Legal Reasons' });
    expect(
      Object.fromEntries(STATUS_PROBLEM_TYPES.map(({ slug, title }) => [slug, title])),
    ).toEqual({ ...guard, ...STATUS_TITLES });
    for (const { slug, status } of STATUS_PROBLEM_TYPES) expect(slug).toBe(String(status));
  });

  it('have one page and one menu entry each', () => {
    const slugs = PROBLEM_TYPES.map(({ slug }) => slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(PROBLEM_TYPE_NAVIGATION.flatMap(({ items }) => items.map(({ href }) => href))).toEqual(
      slugs.map((slug) => `/errors/${slug}/`),
    );
  });
});

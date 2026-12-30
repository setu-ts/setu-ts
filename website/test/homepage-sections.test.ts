import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

function readHomepage(): Promise<string> {
  return readFile(new URL('../src/pages/index.astro', import.meta.url), 'utf8');
}

describe('homepage choose and support sections', () => {
  it('adds both sections after the quick example, in order', async () => {
    const page = await readHomepage();
    const example = page.indexOf('id="example-heading"');
    const choose = page.indexOf('id="choose-heading"');
    const support = page.indexOf('id="support-heading"');
    expect(example).toBeGreaterThan(-1);
    expect(choose).toBeGreaterThan(example);
    expect(support).toBeGreaterThan(choose);
    expect(page).toContain('When to choose Setu-TS, and when not to');
    expect(page).toContain('It fits well when');
    expect(page).toContain('Look elsewhere when');
    expect(page).toContain('Security and support');
  });

  it('states the pre-1.0 and single-maintainer limits plainly', async () => {
    const page = await readHomepage();
    expect(page).toContain(
      'You need a frozen API. Before 1.0, a minor version can still include an unavoidable breaking change.',
    );
    expect(page).toContain('One person maintains Setu-TS.');
    expect(page).toContain('A small router is less to learn.');
  });

  it('links both migration guides without naming another framework in visible text', async () => {
    const page = await readHomepage();
    expect(page).toContain(
      '<a href="/docs/migration-nestjs/">applications built from modules and decorators</a>',
    );
    expect(page).toContain(
      '<a href="/docs/migration-fastify/">applications built from routes and plugins</a>',
    );
    const visible = page.replace(/<[^>]*>/g, ' ');
    const otherFrameworks = [
      'nestjs',
      'nest.js',
      'fastify',
      'express',
      'koa',
      'hapi',
      'next.js',
      'nextjs',
      'nuxt',
      'remix',
      'sveltekit',
      'svelte',
      'angular',
      'vue',
      'adonis',
      'loopback',
      'sails',
      'meteor',
    ];
    for (const name of otherFrameworks) {
      const pattern = new RegExp(`\\b${name.replace(/\./g, '\\.')}\\b`, 'i');
      expect(visible, `visible text names ${name}`).not.toMatch(pattern);
    }
  });

  it('links the security policy, discussions, issues and upgrade notes', async () => {
    const page = await readHomepage();
    expect(page).toContain('href="/security/"');
    expect(page).toContain('https://github.com/setu-ts/setu-ts/discussions');
    expect(page).toContain('https://github.com/setu-ts/setu-ts/issues');
    expect(page).toContain('href="/docs/upgrading/"');
    expect(page).toContain('Found a vulnerability? Report it privately.');
  });
});

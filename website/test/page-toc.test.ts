import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

it('the contents list starts closed between the phone and wide layouts', async () => {
  const toc = await readFile(new URL('../src/components/PageToc.astro', import.meta.url), 'utf8');
  const layout = await readFile(
    new URL('../src/layouts/DocsLayout.astro', import.meta.url),
    'utf8',
  );
  const css = await readFile(new URL('../src/styles/global.css', import.meta.url), 'utf8');
  expect(toc).not.toMatch(/\bopen\b/);
  expect(layout).not.toMatch(/<PageToc[^>]*\bopen\b/);
  expect(css).not.toMatch(/open\s+box/);
});

import { readFile } from 'node:fs/promises';
import { decodeString } from 'micromark-util-decode-string';
import { expect, it } from 'vitest';

it('landing page foregrounds that Setu-TS is built on Hono', async () => {
  const pageUrl = new URL('../src/pages/index.astro', import.meta.url);
  const page = await readFile(pageUrl, 'utf8');

  expect(page).toContain('Built on Hono');
  expect(page).toContain("Hono's performance and runtime portability");
  expect(page).toContain('npm create @setu-ts');
});

it('landing page counts its packages from the published list, never a literal', async () => {
  const pageUrl = new URL('../src/pages/index.astro', import.meta.url);
  const page = await readFile(pageUrl, 'utf8');

  expect(page).toContain('{PACKAGES.length} published packages');
  expect(page).not.toMatch(/\b\d+ published packages/);
  expect(page).not.toMatch(/\b\d+ plugins\b/);
});

it('names every @setu-ts package of the quick example in both existing-app install commands', async () => {
  const pageUrl = new URL('../src/pages/index.astro', import.meta.url);
  const page = await readFile(pageUrl, 'utf8');
  const exampleMarkup = page.match(/<pre class="code-editor-code"><code>([\s\S]*?)<\/code>/)?.[1];
  expect(exampleMarkup).toBeDefined();
  const example = decodeString(
    (exampleMarkup ?? '').replace(/<span class="line-number">\d+<\/span>|<\/?span\b[^>]*>/g, ''),
  );
  const imports = Array.from(
    example.matchAll(
      /\bimport\s*(?:(?:[^'";]*?\bfrom|\()\s*)?['"](@setu-ts\/[\w-]+)(?:\/[^'"]*)?['"]/g,
    ),
    ([, specifier]) => specifier,
  );
  expect(imports.length).toBeGreaterThan(0);

  const installCommands = Array.from(
    page.matchAll(
      /<div class="label">Existing app — (Node|Deno)<\/div>\s*<pre><code>([^<]+)<\/code>/g,
    ),
  );
  expect(installCommands.map(([, runtime]) => runtime).sort()).toEqual(['Deno', 'Node']);
  for (const [, runtime, command] of installCommands) {
    const packages = (command ?? '').split(/\s+/).map((arg) => arg.replace(/^npm:/, ''));
    for (const specifier of imports) {
      expect(packages, `${runtime} install command is missing ${specifier}`).toContain(specifier);
    }
  }
});

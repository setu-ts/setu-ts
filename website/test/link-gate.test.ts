import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkBuiltLinks, checkLlmsLinks, checkRepairAnchors } from '../scripts/check-links.mjs';
import { markdownLinks } from '../src/lib/link-gate.ts';
import { rewriteDocsHtml } from '../src/lib/docs-links.ts';
import { readSource } from '../src/lib/repository.ts';

const scratch = resolve('../.tmp/site-link-gate');
afterEach(() => rm(scratch, { recursive: true, force: true }));
it('does not treat highlighted source text as a real link', () => {
  const code = '<code><span>href="</span><span style="color:red">text</span></code>';
  expect(rewriteDocsHtml(code, 'docs')).toBe(code);
});
it('rewrites single-quoted raw HTML reading links', () => {
  expect(rewriteDocsHtml("<a href='../CHANGELOG.md'>Changes</a>", 'docs')).toBe(
    "<a href='/changelog/'>Changes</a>",
  );
});
it('extracts links outside code fences, including reference definitions and HTML', () => {
  expect(
    markdownLinks(
      '[inline](./a.md)\n[ref]: ./b.md\n<a href="./c.md">c</a>\n<https://example.com>\n```md\n[code](./ignore.md)\n```',
    ),
  ).toEqual(['./a.md', './b.md', './c.md', 'https://example.com']);
});
it('strips fences by CommonMark rules: longer closers and indented fences', () => {
  expect(
    markdownLinks(
      [
        '```md',
        '[in-code](./x.md)',
        '````',
        '[between](./between.md)',
        '  ~~~',
        '  [indented-code](./y.md)',
        '  ~~~',
        '``` not`a`fence [inline](./z.md)',
      ].join('\n'),
    ),
  ).toEqual(['./between.md', './z.md']);
});
it('checks emitted routes and rejects missing routes and rendered reading left on GitHub', async () => {
  await mkdir(scratch, { recursive: true });
  const dist = await mkdtemp(`${scratch}/dist-`);
  await mkdir(`${dist}/packages/kernel`, { recursive: true });
  await writeFile(
    `${dist}/packages/kernel/index.html`,
    '<h2 id="heading">Kernel</h2><a href="/">Home</a>',
  );
  await writeFile(
    `${dist}/index.html`,
    '<a href="/packages/kernel/?q=1#heading">Kernel</a><a href="https://example.com">Outside</a>' +
      // A non-HTML build artifact linked for download, and package source kept on GitHub.
      '<a href="/llms-full.txt">Full index</a>' +
      '<a href="https://github.com/setu-ts/setu-ts/blob/main/packages/kernel/other.ts">Source</a>',
  );
  await writeFile(`${dist}/llms-full.txt`, 'index');
  expect(await checkBuiltLinks(dist)).toBe(2);
  await writeFile(`${dist}/index.html`, '<a href="/packages/missing/">Missing</a>');
  await expect(checkBuiltLinks(dist)).rejects.toThrow('missing internal target');
  await writeFile(`${dist}/index.html`, '<h2 id="here">Here</h2><a href="#here">ok</a>');
  expect(await checkBuiltLinks(dist)).toBe(2);
  await writeFile(`${dist}/index.html`, '<a href="#nowhere">Dead</a>');
  await expect(checkBuiltLinks(dist)).rejects.toThrow('missing in-page target #nowhere');
  await writeFile(
    `${dist}/index.html`,
    '<a href="https://github.com/setu-ts/setu-ts/blob/main/packages/kernel/README.md">Reading</a>',
  );
  await expect(checkBuiltLinks(dist)).rejects.toThrow('reading target left on GitHub');
  await writeFile(
    `${dist}/index.html`,
    '<a href="https://github.com/setu-ts/setu-ts/tree/main/apps/minimal/setu.config.ts">Example source</a>',
  );
  await expect(checkBuiltLinks(dist)).rejects.toThrow('reading target left on GitHub');
});
it('checks a cross-page fragment against the target page, and same-page behaviour is unchanged', async () => {
  await mkdir(scratch, { recursive: true });
  const dist = await mkdtemp(`${scratch}/dist-`);
  await mkdir(`${dist}/packages/kernel`, { recursive: true });
  await writeFile(
    `${dist}/packages/kernel/index.html`,
    '<h2 id="heading">Kernel</h2><a href="#heading">Same page</a>',
  );
  await writeFile(`${dist}/index.html`, '<a href="/packages/kernel/#heading">Kernel</a>');
  expect(await checkBuiltLinks(dist)).toBe(2);
  await writeFile(`${dist}/index.html`, '<a href="/packages/kernel/#nowhere">Kernel</a>');
  await expect(checkBuiltLinks(dist)).rejects.toThrow(
    'missing cross-page fragment /packages/kernel/#nowhere',
  );
  await writeFile(`${dist}/packages/kernel/index.html`, '<h2>Kernel</h2>');
  await expect(checkBuiltLinks(dist)).rejects.toThrow('missing cross-page fragment');
});

it('checks fragments on direct .html targets, exempts /api/, and reports a malformed escape', async () => {
  await mkdir(scratch, { recursive: true });
  const dist = await mkdtemp(`${scratch}/dist-`);
  await mkdir(`${dist}/api`, { recursive: true });
  await writeFile(`${dist}/page.html`, '<h2 id="here">Page</h2>');
  await writeFile(`${dist}/api/index.html`, '<h2>API</h2>');
  await writeFile(
    `${dist}/index.html`,
    '<a href="/page.html#here">Page</a><a href="/api/#any-member">API</a>',
  );
  expect(await checkBuiltLinks(dist)).toBe(3);
  await writeFile(`${dist}/index.html`, '<a href="/page.html#gone">Page</a>');
  await expect(checkBuiltLinks(dist)).rejects.toThrow(
    'missing cross-page fragment /page.html#gone',
  );
  await writeFile(`${dist}/index.html`, '<a href="/page.html#%E0%A4%A">Page</a>');
  await expect(checkBuiltLinks(dist)).rejects.toThrow('missing cross-page fragment');
  await writeFile(`${dist}/index.html`, '<a href="/bad%E0%A4%A/">Bad</a>');
  await expect(checkBuiltLinks(dist)).rejects.toThrow('malformed internal link /bad%E0%A4%A/');
});

describe('checkLlmsLinks', () => {
  it('checks setu-ts.dev URLs in both llms files against dist, fragments included', async () => {
    await mkdir(scratch, { recursive: true });
    const dist = await mkdtemp(`${scratch}/dist-`);
    await mkdir(`${dist}/docs/getting-started`, { recursive: true });
    await writeFile(`${dist}/docs/getting-started/index.html`, '<h2 id="section">S</h2>');
    await writeFile(
      `${dist}/llms.txt`,
      'Full at [llms-full.txt](https://setu-ts.dev/llms-full.txt).\n- [A](https://setu-ts.dev/docs/getting-started/): d\n',
    );
    await writeFile(
      `${dist}/llms-full.txt`,
      '[s](https://setu-ts.dev/docs/getting-started/#section)\n',
    );
    expect(await checkLlmsLinks(dist)).toBe(3);
  });

  it('ignores quoted identifiers, such as the problem-type base, and fences', async () => {
    await mkdir(scratch, { recursive: true });
    const dist = await mkdtemp(`${scratch}/dist-`);
    await writeFile(
      `${dist}/llms.txt`,
      'The base is `https://setu-ts.dev/errors`, an identifier that need not resolve.\n',
    );
    await writeFile(
      `${dist}/llms-full.txt`,
      'Quoted `https://setu-ts.dev/errors/version-conflict` stays unchecked.\n\n```md\n[fenced](https://setu-ts.dev/docs/in-a-fence/)\n```\n',
    );
    expect(await checkLlmsLinks(dist)).toBe(0);
  });

  it('fails when an llms file is missing from dist', async () => {
    await mkdir(scratch, { recursive: true });
    const dist = await mkdtemp(`${scratch}/dist-`);
    await expect(checkLlmsLinks(dist)).rejects.toThrow(
      'llms.txt is missing from dist — run scripts/llms.mjs before the link check',
    );
  });

  it('fails on a missing target, a missing fragment, and a fragment into a non-page', async () => {
    await mkdir(scratch, { recursive: true });
    const dist = await mkdtemp(`${scratch}/dist-`);
    await mkdir(`${dist}/docs/getting-started`, { recursive: true });
    await writeFile(`${dist}/docs/getting-started/index.html`, '<h2 id="section">S</h2>');
    await writeFile(`${dist}/llms.txt`, '');
    await writeFile(`${dist}/llms-full.txt`, '[gone](https://setu-ts.dev/docs/missing/)\n');
    await expect(checkLlmsLinks(dist)).rejects.toThrow('missing target for');
    await writeFile(
      `${dist}/llms-full.txt`,
      '[s](https://setu-ts.dev/docs/getting-started/#nope)\n',
    );
    await expect(checkLlmsLinks(dist)).rejects.toThrow(
      'missing fragment https://setu-ts.dev/docs/getting-started/#nope',
    );
    await writeFile(`${dist}/llms-full.txt`, '[s](https://setu-ts.dev/llms-full.txt#nope)\n');
    await expect(checkLlmsLinks(dist)).rejects.toThrow('fragment target is not a page');
  });

  it('resolves a no-slash route through the .html fallback and reports a malformed escape', async () => {
    await mkdir(scratch, { recursive: true });
    const dist = await mkdtemp(`${scratch}/dist-`);
    await mkdir(`${dist}/docs/getting-started`, { recursive: true });
    await writeFile(`${dist}/docs/getting-started/index.html`, '<h2 id="section">S</h2>');
    await writeFile(`${dist}/page.html`, '<h2 id="here">P</h2>');
    await writeFile(`${dist}/llms.txt`, '');
    await writeFile(
      `${dist}/llms-full.txt`,
      ['[p](https://setu-ts.dev/page)', '[bad](https://setu-ts.dev/docs/bad%E0%A4%A/)'].join('\n') +
        '\n',
    );
    await expect(checkLlmsLinks(dist)).rejects.toThrow(
      'llms: malformed URL https://setu-ts.dev/docs/bad%E0%A4%A/',
    );
    await writeFile(`${dist}/llms-full.txt`, '[p](https://setu-ts.dev/page#here)\n');
    expect(await checkLlmsLinks(dist)).toBe(1);
  });

  it('reports a fragment whose target page cannot be read for ids', async () => {
    await mkdir(scratch, { recursive: true });
    const dist = await mkdtemp(`${scratch}/dist-`);
    await mkdir(`${dist}/docs/weird/index.html`, { recursive: true });
    await writeFile(`${dist}/llms.txt`, '');
    await writeFile(`${dist}/llms-full.txt`, '[s](https://setu-ts.dev/docs/weird/#section)\n');
    await expect(checkLlmsLinks(dist)).rejects.toThrow(
      'missing fragment https://setu-ts.dev/docs/weird/#section',
    );
  });
});

describe('checkRepairAnchors', () => {
  const findings: ReadonlyArray<{ id: string; docsUrl: string }> = JSON.parse(
    readSource('packages/cli/skills/setu-check/findings.json'),
  );
  const anchors = findings.map((finding) => new URL(finding.docsUrl).hash.slice(1));

  function repairPage(ids: readonly string[]): string {
    return ids.map((id) => `<h3 id="${id}">x</h3>`).join('');
  }

  it('verifies every finding anchor the catalog promises on the built page', async () => {
    await mkdir(scratch, { recursive: true });
    const dist = await mkdtemp(`${scratch}/dist-`);
    await mkdir(`${dist}/packages/cli/check-repairs`, { recursive: true });
    await writeFile(`${dist}/packages/cli/check-repairs/index.html`, repairPage(anchors));
    expect(await checkRepairAnchors(dist)).toBe(findings.length);
    await writeFile(`${dist}/packages/cli/check-repairs/index.html`, repairPage(anchors.slice(1)));
    await expect(checkRepairAnchors(dist)).rejects.toThrow(
      `check-repairs: ${findings[0]?.id} anchor #${anchors[0]} missing from the built page`,
    );
    await expect(checkRepairAnchors(await mkdtemp(`${scratch}/dist-`))).rejects.toThrow(
      'check-repairs page is missing from dist',
    );
  });

  it('refuses a catalog entry whose docsUrl carries no fragment', async () => {
    await mkdir(scratch, { recursive: true });
    const dist = await mkdtemp(`${scratch}/dist-`);
    await mkdir(`${dist}/packages/cli/check-repairs`, { recursive: true });
    await writeFile(`${dist}/packages/cli/check-repairs/index.html`, repairPage(anchors));
    const catalog = `${dist}/catalog.json`;
    await writeFile(
      catalog,
      JSON.stringify([
        { id: 'setu.E001', docsUrl: 'https://setu-ts.dev/packages/cli/check-repairs/' },
      ]),
    );
    await expect(checkRepairAnchors(dist, catalog)).rejects.toThrow(
      'check-repairs: setu.E001 docsUrl has no fragment',
    );
  });
});

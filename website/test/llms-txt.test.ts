import { afterEach, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { readFile, rm } from 'node:fs/promises';
import {
  assertAbsoluteLinks,
  absoluteSiteUrl,
  assertDescriptionsComplete,
  buildLlmsFull,
  buildLlmsIndex,
  docsPageSlug,
  docsPageRoute,
  docsPageTitle,
  exampleEntry,
  markdownLinkTargets,
  orderDocsPages,
  renderedDocPages,
  rewriteMarkdownLinks,
  writeLlmsFiles,
} from '../scripts/llms.mjs';
import { DOCS_DESCRIPTIONS, DOCS_NAV } from '../src/lib/docs-nav.ts';
import { APPS, EXAMPLE_FILES, PACKAGES, TRACKED_FILES, readSource } from '../src/lib/repository.ts';

const scratch = resolve('../.tmp/site-llms');
afterEach(() => rm(scratch, { recursive: true, force: true }));

/** A docs page fixture with the source path the slugging rules produce. */
function page(slug: string, markdown: string): { slug: string; file: string; markdown: string } {
  const file = `docs/${slug === 'readme' ? 'README' : slug}.md`;
  return { slug, file, markdown };
}

describe('docsPageSlug and docsPageRoute', () => {
  it('slugs pages the way the loader ids are and routes the hub at /docs/', () => {
    expect(docsPageSlug('docs/getting-started.md')).toBe('getting-started');
    expect(docsPageSlug('docs/README.md')).toBe('readme');
    expect(docsPageRoute('getting-started')).toBe('/docs/getting-started/');
    expect(docsPageRoute('readme')).toBe('/docs/');
  });
});

describe('renderedDocPages', () => {
  it('lists every tracked docs page except the release runbook, sorted by slug', () => {
    const pages = renderedDocPages([
      'docs/webhooks.md',
      'docs/releasing.md',
      'docs/README.md',
      'docs/cli.md',
      'packages/cli/README.md',
    ]);
    expect(pages).toEqual([
      { slug: 'cli', file: 'docs/cli.md' },
      { slug: 'readme', file: 'docs/README.md' },
      { slug: 'webhooks', file: 'docs/webhooks.md' },
    ]);
  });
});

describe('docsPageTitle', () => {
  it('prefers the navigation label, then the first H1', () => {
    expect(docsPageTitle('# Page H1\n', 'Nav label')).toBe('Nav label');
    expect(docsPageTitle('intro\n\n# Page H1\nbody')).toBe('Page H1');
    expect(docsPageTitle('no heading')).toBe('');
  });
});

describe('assertDescriptionsComplete', () => {
  it('passes a complete map and refuses a missing, blank or stale entry by slug', () => {
    expect(() => assertDescriptionsComplete(['a', 'b'], { a: 'one', b: 'two' })).not.toThrow();
    expect(() => assertDescriptionsComplete(['a', 'b'], { a: 'one' })).toThrow(
      'rendered docs pages without a DOCS_DESCRIPTIONS entry: b',
    );
    expect(() => assertDescriptionsComplete(['a'], { a: '   ' })).toThrow(
      'rendered docs pages without a DOCS_DESCRIPTIONS entry: a',
    );
    expect(() => assertDescriptionsComplete(['a'], { a: 'one', gone: 'stale' })).toThrow(
      'DOCS_DESCRIPTIONS names pages that are not rendered: gone',
    );
  });

  it('covers exactly the rendered pages of this repository', () => {
    const slugs = renderedDocPages(TRACKED_FILES).map((entry) => entry.slug);
    expect(() => assertDescriptionsComplete(slugs, DOCS_DESCRIPTIONS)).not.toThrow();
    expect(Object.keys(DOCS_DESCRIPTIONS)).toHaveLength(slugs.length);
    expect(slugs).not.toContain('releasing');
    expect(slugs).toContain('readme');
    expect(slugs).toContain('cli');
  });
});

describe('buildLlmsIndex', () => {
  const nav = [
    {
      label: 'Getting started',
      items: [{ slug: 'getting-started', label: 'Installation & first app' }],
    },
    {
      label: 'Core concepts',
      items: [
        { slug: 'mvc', label: 'MVC pattern' },
        { slug: 'pages', label: 'Pages and actions' },
      ],
    },
  ];
  const descriptions = {
    'getting-started': 'First app.',
    mvc: 'Views.',
    pages: 'Loaders.',
    webhooks: 'Verify deliveries.',
    readme: 'The hub.',
  };
  const packages = [
    { name: '@setu-ts/cli', slug: 'cli', description: 'The CLI.', card: true, repairs: true },
    {
      name: '@setu-ts/kernel',
      slug: 'kernel',
      description: 'The kernel.',
      card: true,
      repairs: false,
    },
    {
      name: '@setu-ts/testing',
      slug: 'testing',
      description: 'Testing helpers.',
      card: false,
      repairs: false,
    },
  ];

  function fixtureIndex(): string {
    const pages = [
      page('getting-started', '# Install\n'),
      page('mvc', '# MVC\n'),
      page('pages', '# Pages\n'),
      page('webhooks', '# Inbound webhooks\n'),
      page('readme', '# Setu-TS Framework Documentation\n'),
    ];
    const { grouped, more } = orderDocsPages(pages, nav);
    return buildLlmsIndex({
      grouped,
      examples: [{ app: 'minimal', title: 'Minimal example', description: 'One route.' }],
      more,
      descriptions,
      packages,
      checkRepairs: { title: 'Repairing `setu check` findings' },
    });
  }

  it('follows the llmstxt shape: H1, blockquote, pointer, nav groups in order, More, Packages', () => {
    expect(fixtureIndex().split('\n')).toEqual([
      '# Setu-TS',
      '',
      expect.stringMatching(/^> Setu-TS is a TypeScript framework/),
      '',
      'The complete content of every docs page in this index is available at [llms-full.txt](https://setu-ts.dev/llms-full.txt).',
      '',
      '## Getting started',
      '',
      '- [Installation & first app](https://setu-ts.dev/docs/getting-started/): First app.',
      '',
      '## Core concepts',
      '',
      '- [MVC pattern](https://setu-ts.dev/docs/mvc/): Views.',
      '- [Pages and actions](https://setu-ts.dev/docs/pages/): Loaders.',
      '',
      '## Examples',
      '',
      '- [Minimal example](https://setu-ts.dev/examples/minimal/): One route.',
      '',
      '## More',
      '',
      '- [Setu-TS Framework Documentation](https://setu-ts.dev/docs/): The hub.',
      '- [Inbound webhooks](https://setu-ts.dev/docs/webhooks/): Verify deliveries.',
      '',
      '## Packages',
      '',
      '- [@setu-ts/cli](https://setu-ts.dev/packages/cli/): The CLI.',
      '- [@setu-ts/cli agent card](https://setu-ts.dev/packages/cli/agent-card/): Guidance for coding agents working with this package, rendered from its AGENT_CARD.md.',
      '- [Repairing `setu check` findings](https://setu-ts.dev/packages/cli/check-repairs/): How to repair every `setu check` finding id, rendered from the repair guide the CLI package ships.',
      '- [@setu-ts/kernel](https://setu-ts.dev/packages/kernel/): The kernel.',
      '- [@setu-ts/kernel agent card](https://setu-ts.dev/packages/kernel/agent-card/): Guidance for coding agents working with this package, rendered from its AGENT_CARD.md.',
      '- [@setu-ts/testing](https://setu-ts.dev/packages/testing/): Testing helpers.',
      '',
    ]);
  });

  it('refuses an entry without a description or a nameable H1', () => {
    const pages = [page('webhooks', '# Inbound webhooks\n')];
    const { grouped, more } = orderDocsPages(pages, nav);
    expect(() =>
      buildLlmsIndex({
        grouped,
        examples: [],
        more,
        descriptions: {},
        packages: [],
        checkRepairs: { title: 'x' },
      }),
    ).toThrow('docs page webhooks has no description for the index');
    const headed = orderDocsPages([page('webhooks', 'no heading\n')], nav);
    expect(() =>
      buildLlmsIndex({
        grouped: headed.grouped,
        examples: [],
        more: headed.more,
        descriptions,
        packages: [],
        checkRepairs: { title: 'x' },
      }),
    ).toThrow('docs page webhooks has no H1 to name in the index');
  });

  it('keeps DOCS_NAV order and lists every rendered page exactly once for this repository', () => {
    const pages = renderedDocPages(TRACKED_FILES).map((entry) => ({
      ...entry,
      markdown: readSource(entry.file),
    }));
    const { grouped, more } = orderDocsPages(pages, DOCS_NAV);
    const text = buildLlmsIndex({
      grouped,
      examples: APPS.map((app) =>
        exampleEntry(app, readSource(`apps/${app}/README.md`), EXAMPLE_FILES),
      ),
      more,
      descriptions: DOCS_DESCRIPTIONS,
      packages: PACKAGES,
      checkRepairs: { title: docsPageTitle(readSource('packages/cli/skills/setu-check/SKILL.md')) },
    });
    const headings = [...text.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
    expect(headings).toEqual([
      ...DOCS_NAV.map((group) => group.label),
      'Examples',
      'More',
      'Packages',
    ]);
    // Every walkthrough page once, on one line, with something to say and no relative link.
    const examples = text.slice(text.indexOf('## Examples'), text.indexOf('## More')).trim();
    const entries = examples.split('\n').slice(2);
    expect(entries).toHaveLength(APPS.length);
    entries.forEach((entry, index) => {
      expect(entry).toMatch(
        new RegExp(`^- \\[.+\\]\\(https://setu-ts\\.dev/examples/${APPS[index]}/\\): .{20,}$`),
      );
      expect(entry).not.toMatch(/<!--|\]\((?!https?:)/);
    });
    // An example's description may link into a docs page too; the index of them is the rest.
    const docUrls = [
      ...text.replace(examples, '').matchAll(/\((https:\/\/setu-ts\.dev\/docs[^)]*)\)/g),
    ].map((match) => match[1]);
    expect(docUrls.sort()).toEqual(
      renderedDocPages(TRACKED_FILES)
        .map((entry) => docsPageSlug(entry.file))
        .map((slug) => `https://setu-ts.dev${slug === 'readme' ? '/docs/' : `/docs/${slug}/`}`)
        .sort(),
    );
    expect(text).not.toContain('releasing');
    expect(text).toContain('https://setu-ts.dev/packages/cli/check-repairs/');
  });
});

describe('exampleEntry', () => {
  it('reads the first heading and paragraph, past comments, joined and with absolute links', () => {
    const readme = [
      '\uFEFF<!-- # Not the title -->',
      '',
      '<!--',
      'Not the paragraph either.',
      '-->',
      '',
      '# The `teams` example',
      '',
      '<!-- a note for editors -->',
      '',
      '> A quote is not the first paragraph.',
      '',
      'Roles per team, as the',
      '  [CLI guide](../../docs/cli.md) and [below](#run) say.  ',
      'See [the site](https://example.com/x).',
      '',
      'A second paragraph.',
      '',
    ].join('\r\n');
    expect(exampleEntry('teams', readme)).toEqual({
      app: 'teams',
      title: 'The `teams` example',
      description:
        'Roles per team, as the [CLI guide](https://setu-ts.dev/docs/cli/) and [below](https://setu-ts.dev/examples/teams/#run) say. See [the site](https://example.com/x).',
    });
  });

  it.each(['no heading\n', '# Only a title\n', '#\n\nText.\n', '## Two\n\nText.\n'])(
    'refuses %j by the README it cannot name',
    (readme) => {
      expect(() => exampleEntry('teams', readme)).toThrow(
        'llms: apps/teams/README.md has no H1 and paragraph to name in the index',
      );
    },
  );
});

describe('rewriteMarkdownLinks', () => {
  it('rewrites links as CommonMark reads them, and only those', () => {
    const cases = [
      ['`a` and [l](./cli.md) and `b`', '`a` and [l](https://setu-ts.dev/docs/cli/) and `b`'],
      [
        '[`x`](./cli.md) and [a `]` b](./cli.md)',
        '[`x`](https://setu-ts.dev/docs/cli/) and [a `]` b](https://setu-ts.dev/docs/cli/)',
      ],
      ['[![b](./img.png)](./guide.md)', '[![b](./img.png)](https://setu-ts.dev/docs/guide/)'],
      ['[a](./guide(x).md "T")', '[a](https://setu-ts.dev/docs/guide(x)/ "T")'],
      ['\\`[x](./cli.md)`', '\\`[x](https://setu-ts.dev/docs/cli/)`'],
      // Not links: a code span over two lines, indented code, an escaped bracket.
      ['wrap `[x](./cli.md)\ncontinues` end', 'wrap `[x](./cli.md)\ncontinues` end'],
      ['para\n\n    [x](./cli.md)\n', 'para\n\n    [x](./cli.md)\n'],
      ['\\[x](./cli.md)', '\\[x](./cli.md)'],
      ['[e]() <https://a.b>', '[e]() <https://a.b>'],
      ['\uFEFF[a](./cli.md)', '[a](https://setu-ts.dev/docs/cli/)'],
      ['![i][r]\n\n[r]: ./cli.md', '![i][r]\n\n[r]: https://setu-ts.dev/docs/cli/'],
      ['> [a](\n> ./cli.md)', '> [a](\n> https://setu-ts.dev/docs/cli/)'],
      ['[a \n ](./cli.md)', '[a \n ](https://setu-ts.dev/docs/cli/)'],
      ['[a\\]:b]: ./cli.md', '[a\\]:b]: https://setu-ts.dev/docs/cli/'],
      ['> [r]:\n> ./cli.md', '> [r]:\n> https://setu-ts.dev/docs/cli/'],
      [
        '| a |\n| - |\n| `x` [l](./cli.md) |',
        '| a |\n| - |\n| `x` [l](https://setu-ts.dev/docs/cli/) |',
      ],
    ];
    for (const [source, expected] of cases) {
      expect(rewriteMarkdownLinks(source, 'docs', {}, '/docs/x/').markdown).toBe(expected);
    }
  });

  it('judges a target written with a character reference or an escape by its decoded form', () => {
    for (const source of [
      '[a](./cli&#46;md)',
      '[a](./c\\_li.md)',
      '[a](https://github.com/setu-ts/setu-ts/blob/main/docs/cli&#46;md)',
      '[a](https://github.com/setu-ts/setu-ts/tree/main/docs/cli&#46;md)',
      '[a](https://github.com/setu-ts/setu-ts/tree/main/README&#46;md)',
    ]) {
      expect(() => rewriteMarkdownLinks(source, 'docs', {}, '/docs/x/')).toThrow(
        'holds a character reference or an escape; write it plainly',
      );
    }
    expect(rewriteMarkdownLinks('[q](https://e.x/?a=1&b=2)', 'docs', {}, '/docs/x/').markdown).toBe(
      '[q](https://e.x/?a=1&b=2)',
    );
    const plain = '[s](https://github.com/setu-ts/setu-ts/blob/main/src/a&#46;ts)';
    expect(rewriteMarkdownLinks(plain, 'docs', {}, '/docs/x/').markdown).toBe(plain);
    expect(
      rewriteMarkdownLinks('[q](./cli.md?a=1&b=2)', 'docs', {}, '/docs/x/').markdown,
    ).not.toContain('./cli.md');
  });

  it('counts the link and definition targets of the source, images and autolinks aside', () => {
    const source = '[a](./cli.md) ![i](./i.png) <https://a.b>\n\n[r]: ./guide.md\n';
    expect(rewriteMarkdownLinks(source, 'docs', {}, '/docs/x/').count).toBe(2);
    expect(rewriteMarkdownLinks('`[x](./cli.md)`', 'docs', {}, '/docs/x/').count).toBe(0);
  });

  it('refuses a rewrite that left a link relative or lost one', () => {
    // The count `buildLlmsFull` hands over: the source's, from the rewrite.
    const linkCount = (source: string) =>
      rewriteMarkdownLinks(source, 'docs', {}, '/docs/x/').count;
    expect(() =>
      assertAbsoluteLinks(linkCount('See [a](./guide.md).'), 'See [a](./guide.md).', 'docs/x.md'),
    ).toThrow('llms: docs/x.md:1: the link target ./guide.md was not rewritten to an absolute URL');
    expect(() => assertAbsoluteLinks(linkCount('[d]: ./x.md'), '[d]: ./x.md', 'docs/y.md')).toThrow(
      'docs/y.md:1',
    );
    expect(() =>
      assertAbsoluteLinks(
        linkCount('a\n\n<a href="./x.md">x</a>'),
        'a\n\n<a href="./x.md">x</a>',
        'docs/h.md',
      ),
    ).toThrow('llms: docs/h.md:3: the link target ./x.md');
    expect(() =>
      assertAbsoluteLinks(linkCount('[a](./x.md)'), '[a] (./x.md)', 'docs/c.md'),
    ).toThrow('llms: docs/c.md: the rewrite changed the link count from 1 to 0');
    expect(() =>
      assertAbsoluteLinks(
        linkCount('See [a](./cli.md).'),
        'See [a] https://setu-ts.dev/docs/cli/ (./cli.md).',
        'docs/m.md',
      ),
    ).toThrow('llms: docs/m.md: the rewrite changed the link count from 1 to 0');
    // An unquoted value and an upper-case name are raw HTML links too.
    for (const html of [
      '<a href=x.md>x</a>',
      '<A HREF="x.md">x</A>',
      '<svg><a xlink:href="x.md">x</a></svg>',
    ]) {
      expect(() => assertAbsoluteLinks(linkCount(html), html, 'docs/h.md')).toThrow(
        'the link target x.md',
      );
    }
    // href text that is not an attribute is not a link; a character reference is decoded.
    for (const html of [
      '<a data-href="./x.md" href="https://e.x">x</a>',
      '<span title="use href=x.md">t</span>',
      '<!-- href="./x.md" -->',
    ]) {
      expect(() => assertAbsoluteLinks(linkCount(html), html, 'docs/h.md')).not.toThrow();
    }
    expect(() =>
      assertAbsoluteLinks(
        linkCount('<a href="&#46;/z.md">z</a>'),
        '<a href="&#46;/z.md">z</a>',
        'f',
      ),
    ).toThrow('the link target ./z.md');
    const encoded = '[m](mailto&#58;a@b.c)';
    expect(() => assertAbsoluteLinks(linkCount(encoded), encoded, 'f')).not.toThrow();
    // A raw-HTML href is judged as the HTML parser decoded it, never decoded twice.
    const twice = '<a href="x&amp;#58;y">x</a>';
    expect(() => assertAbsoluteLinks(linkCount(twice), twice, 'f')).toThrow(
      'the link target x&#58;y',
    );
    const fine = '![i](./img.png), [e]() and [ok](https://e.x)\n\n[d]: mailto:a@b.c';
    expect(() => assertAbsoluteLinks(linkCount(fine), fine, 'f')).not.toThrow();
  });

  it('rewrites inline and reference links and leaves fences untouched', () => {
    const markdown = [
      'See [the CLI guide](./cli.md) and [sec](./cli.md#wiring).',
      '',
      '[ref]: ./webhooks.md',
      '[bare]:<./mvc.md>',
      '',
      '```md',
      '[in code](./untouched.md)',
      '```',
      '~~~',
      '[in tilde code](./also-untouched.md)',
      '~~~',
      '',
      '![image kept](./picture.png) [external kept](https://example.com) [fragment kept](#local)',
    ].join('\n');
    expect(rewriteMarkdownLinks(markdown, 'docs', {}, '/docs/mvc/').markdown).toBe(
      [
        'See [the CLI guide](https://setu-ts.dev/docs/cli/) and [sec](https://setu-ts.dev/docs/cli/#wiring).',
        '',
        '[ref]: https://setu-ts.dev/docs/webhooks/',
        '[bare]:<https://setu-ts.dev/docs/mvc/>',
        '',
        '```md',
        '[in code](./untouched.md)',
        '```',
        '~~~',
        '[in tilde code](./also-untouched.md)',
        '~~~',
        '',
        '![image kept](./picture.png) [external kept](https://example.com) [fragment kept](https://setu-ts.dev/docs/mvc/#local)',
      ].join('\n'),
    );
  });

  it('rewrites a bare fragment to the page URL plus fragment, and refuses without a route', () => {
    const markdown = [
      'See [the wiring](#wiring) and [another section](#shapes).',
      '[angled](<#angled-inline>), [titled](<#titled> "Title") and [page](<./guide.md>).',
      '',
      '[also]: #reference-target',
      '[wrapped]:<#angled>',
      '',
      '```md',
      '[in code](#untouched)',
      '```',
    ].join('\n');
    expect(rewriteMarkdownLinks(markdown, 'docs', {}, '/docs/cli/').markdown).toBe(
      [
        'See [the wiring](https://setu-ts.dev/docs/cli/#wiring) and [another section](https://setu-ts.dev/docs/cli/#shapes).',
        '[angled](<https://setu-ts.dev/docs/cli/#angled-inline>), [titled](<https://setu-ts.dev/docs/cli/#titled> "Title") and [page](<https://setu-ts.dev/docs/guide/>).',
        '',
        '[also]: https://setu-ts.dev/docs/cli/#reference-target',
        '[wrapped]:<https://setu-ts.dev/docs/cli/#angled>',
        '',
        '```md',
        '[in code](#untouched)',
        '```',
      ].join('\n'),
    );
    expect(() => rewriteMarkdownLinks('[a](#x)', 'docs', {})).toThrow(
      'cannot rewrite the in-page link #x without the page route',
    );
  });

  it('maps hub, root-reading and unrendered targets the way the rendered pages do', () => {
    expect(absoluteSiteUrl('../README.md', 'docs', {})).toBe('https://setu-ts.dev/');
    expect(absoluteSiteUrl('../CHANGELOG.md', 'docs', {})).toBe('https://setu-ts.dev/changelog/');
    expect(absoluteSiteUrl('../packages/kernel/other.ts', 'docs', {})).toBe(
      'https://github.com/setu-ts/setu-ts/blob/main/packages/kernel/other.ts',
    );
    expect(absoluteSiteUrl('/docs/cli/', 'docs', {})).toBe('https://setu-ts.dev/docs/cli/');
    expect(absoluteSiteUrl('#local', 'docs', {}, '/docs/mvc/')).toBe(
      'https://setu-ts.dev/docs/mvc/#local',
    );
    expect(() => absoluteSiteUrl('#local', 'docs', {})).toThrow(
      'cannot rewrite the in-page link #local without the page route',
    );
    expect(absoluteSiteUrl('https://example.com', 'docs', {})).toBe('https://example.com');
  });
});

/**
 * The two tests that build from every docs page parse about 1.7 MB of Markdown (2026-12-18),
 * which grows with the docs; Vitest's 5 s default leaves too little room.
 */
const LLMS_BUILD_TIMEOUT_MS = 30_000;

describe('buildLlmsFull', () => {
  it('precedes each page with its source comment, separates pages with ---, and rewrites links', () => {
    const full = buildLlmsFull(
      [
        {
          slug: 'a',
          file: 'docs/a.md',
          markdown:
            'Guide [cli](./cli.md) and [the hub](../README.md).\n\n[ref]: ./b.md\n\n```md\n[x](./in-code.md)\n```',
        },
        { slug: 'b', file: 'docs/b.md', markdown: '# B\n' },
      ],
      {},
    );
    expect(full).toBe(
      [
        '<!-- docs/a.md -->',
        'Guide [cli](https://setu-ts.dev/docs/cli/) and [the hub](https://setu-ts.dev/).',
        '',
        '[ref]: https://setu-ts.dev/docs/b/',
        '',
        '```md',
        '[x](./in-code.md)',
        '```',
        '',
        '---',
        '',
        '<!-- docs/b.md -->',
        '# B',
        '',
        '',
      ].join('\n'),
    );
  });

  it(
    'holds every rendered page of this repository in index order with only absolute links',
    () => {
      const docPages = renderedDocPages(TRACKED_FILES);
      const pages = docPages.map((entry) => ({ ...entry, markdown: readSource(entry.file) }));
      const { grouped, more } = orderDocsPages(pages, DOCS_NAV);
      const ordered = [...grouped.flatMap((group) => group.items), ...more];
      const full = buildLlmsFull(ordered, EXAMPLE_FILES);
      const comments = [...full.matchAll(/<!-- (docs\/[^>]+) -->/g)].map((match) => match[1]);
      expect(comments).toEqual(ordered.map((entry) => entry.file));
      expect(new Set(comments)).toEqual(new Set(docPages.map((entry) => entry.file)));
      // Every link outside a fence carries a scheme, a fragment, or a site-absolute path;
      // anything filesystem-relative would be a rewriting gap.
      // One parse of the whole file serves both checks.
      const targets = markdownLinkTargets(full);
      const relative = targets.filter((href) => !/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(href));
      expect(relative).toEqual([]);
      // No bare in-page link survives either: each fragment names its own page, so the link
      // check can verify the fragment on it.
      expect(targets.filter((href) => href.startsWith('#'))).toEqual([]);
      // A nav page is concatenated before the pages outside the navigation.
      expect(full.indexOf('<!-- docs/getting-started.md -->')).toBeLessThan(
        full.indexOf('<!-- docs/authorization.md -->'),
      );
    },
    LLMS_BUILD_TIMEOUT_MS,
  );
});

describe('writeLlmsFiles', () => {
  it(
    'writes both files into dist and names them',
    async () => {
      const dist = `${scratch}/write`;
      const files = await writeLlmsFiles({ dist });
      expect(files).toEqual([resolve(dist, 'llms.txt'), resolve(dist, 'llms-full.txt')]);
      const index = await readFile(`${dist}/llms.txt`, 'utf8');
      const full = await readFile(`${dist}/llms-full.txt`, 'utf8');
      expect(index).toMatch(/^# Setu-TS\n/);
      expect(full).toMatch(/^<!-- docs\//);
      expect(index).toContain('- [CLI — setu](https://setu-ts.dev/docs/cli/)');
      expect(full).toContain('<!-- docs/README.md -->');
    },
    LLMS_BUILD_TIMEOUT_MS,
  );
});

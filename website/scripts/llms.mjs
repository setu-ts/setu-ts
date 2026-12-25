/**
 * Builds `dist/llms.txt` and `dist/llms-full.txt` after the Astro build.
 *
 * `llms.txt` follows the https://llmstxt.org shape: an H1, a one-line blockquote summary, a
 * pointer to the full file, one `## <group>` section per DOCS_NAV group in order, an
 * `## Examples` section listing every example walkthrough, the rendered
 * docs pages outside the navigation under `## More`, and a `## Packages` section listing every
 * package page, its agent card, and the `setu check` check-repairs page. `llms-full.txt`
 * concatenates the docs pages' Markdown in the same order, each preceded by an HTML comment
 * naming its source file, with repository-relative links rewritten to absolute site URLs
 * through the same `rewriteHref` the rendered pages use, and each page's in-page links
 * rewritten to that page's own absolute URL so every fragment stays verifiable.
 *
 * The pure builders are exported for website/test/llms-txt.test.ts. The main below reads the
 * canonical docs/ tree and the package manifests, refuses an incomplete DOCS_DESCRIPTIONS map
 * (exit 1, naming the slug), and writes both files.
 */
/* eslint-disable no-console -- a build step reports its result and its refusals on the console. */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromHtml } from 'hast-util-from-html';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { parse, postprocess, preprocess } from 'micromark';
import { gfm } from 'micromark-extension-gfm';
import { decodeString } from 'micromark-util-decode-string';
import { rewriteHref } from '../src/lib/docs-links.ts';
import { DOCS_DESCRIPTIONS, DOCS_NAV } from '../src/lib/docs-nav.ts';
import { APPS, EXAMPLE_FILES, PACKAGES, readSource, TRACKED_FILES } from '../src/lib/repository.ts';

/** The production origin every generated URL is written against. */
export const SITE_BASE = 'https://setu-ts.dev';

/** The docs file the build never renders: the maintainers' release runbook. */
const UNRENDERED_DOC = 'docs/releasing.md';

/** The one-line framework summary, the blockquote under the llms.txt H1. */
const SUMMARY =
  'Setu-TS is a TypeScript framework for building web applications and services from capability-token plugins that run unchanged on Node.js, Deno, Bun, and Cloudflare Workers.';

/** The line pointing readers at the concatenated full file. */
const FULL_INDEX_LINE = `The complete content of every docs page in this index is available at [llms-full.txt](${SITE_BASE}/llms-full.txt).`;

/** The note under every agent card entry in the Packages section. */
const AGENT_CARD_NOTE =
  'Guidance for coding agents working with this package, rendered from its AGENT_CARD.md.';

/** The note under the check-repairs entry in the Packages section. */
const CHECK_REPAIRS_NOTE =
  'How to repair every `setu check` finding id, rendered from the repair guide the CLI package ships.';

/**
 * The slug of a rendered docs page: the file name without its extension, lowercased the way
 * the content loader's ids are. `docs/README.md` becomes `readme`, `docs/getting-started.md`
 * becomes `getting-started`.
 *
 * @param {string} file - A docs file path relative to the repository root, for example
 *   `docs/getting-started.md`.
 * @returns {string} The page slug used in URLs and `DOCS_DESCRIPTIONS`.
 * @since 0.14.0
 */
export function docsPageSlug(file) {
  const base = file.split('/').at(-1) ?? file;
  return base.replace(/\.md$/i, '').toLowerCase();
}

/**
 * The site route of a rendered docs page; the hub (`readme`) renders at `/docs/` itself.
 *
 * @param {string} slug - A docs page slug, as produced by {@link docsPageSlug}.
 * @returns {string} The route the docs page emits, for example `/docs/cli/`.
 * @since 0.14.0
 */
export function docsPageRoute(slug) {
  return slug === 'readme' ? '/docs/' : `/docs/${slug}/`;
}

/**
 * The entry title of a docs page: the fixed navigation label where one exists, otherwise the
 * page's own first `# ` heading.
 *
 * @param {string} markdown - The page's Markdown source.
 * @param {string} [navLabel] - The DOCS_NAV label to prefer, when the page is in the nav.
 * @returns {string} The title, or an empty string when the page has no `# ` heading and no
 *   navigation label (the index builder refuses that shape).
 * @since 0.14.0
 */
export function docsPageTitle(markdown, navLabel) {
  if (navLabel !== undefined) return navLabel;
  const match = /^# (.+)$/m.exec(markdown);
  return match === null ? '' : match[1].trim();
}

/**
 * Every rendered docs page among the tracked files: `docs/*.md` minus the unrendered release
 * runbook, as `{ slug, file }` sorted by slug — the same set the docs collection renders.
 *
 * @param {readonly string[]} trackedFiles - Tracked repository paths (`git ls-files` output,
 *   as exposed by `TRACKED_FILES`).
 * @returns {Array<{ slug: string, file: string }>} One entry per rendered docs page.
 * @since 0.14.0
 */
export function renderedDocPages(trackedFiles) {
  return trackedFiles
    .filter((file) => /^docs\/[^/]+\.md$/.test(file) && file !== UNRENDERED_DOC)
    .map((file) => ({ slug: docsPageSlug(file), file }))
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * Refuses an incomplete `DOCS_DESCRIPTIONS` map, naming the slugs at fault: every rendered
 * page needs a non-empty description, and every description must name a rendered page.
 *
 * @param {readonly string[]} slugs - The rendered docs slugs.
 * @param {Record<string, string>} descriptions - The `DOCS_DESCRIPTIONS` map.
 * @returns {void}
 * @throws {Error} Naming the pages without an entry, or the entries without a page.
 * @since 0.14.0
 */
export function assertDescriptionsComplete(slugs, descriptions) {
  const rendered = new Set(slugs);
  const missing = slugs.filter((slug) => {
    const description = descriptions[slug];
    return description === undefined || description.trim() === '';
  });
  if (missing.length > 0) {
    throw new Error(
      `llms: rendered docs pages without a DOCS_DESCRIPTIONS entry: ${missing.join(', ')}`,
    );
  }
  const stale = Object.keys(descriptions).filter((slug) => !rendered.has(slug));
  if (stale.length > 0) {
    throw new Error(
      `llms: DOCS_DESCRIPTIONS names pages that are not rendered: ${stale.join(', ')}`,
    );
  }
}

/**
 * The index order: each DOCS_NAV group with its pages (titled from the nav), then the
 * rendered pages outside the navigation sorted by slug, under `More`. A nav item whose page
 * is not rendered is skipped here; the Astro build refuses that state first.
 *
 * @param {Array<{ slug: string, file: string, markdown: string }>} pages - Every rendered
 *   docs page with its Markdown source.
 * @param {Array<{ label: string, items: Array<{ slug: string, label: string }> }>} nav - The
 *   `DOCS_NAV` groups.
 * @returns {{ grouped: Array<{ label: string, items: Array<object> }>, more: Array<object> }}
 *   The pages in index order, grouped then ungrouped.
 * @since 0.14.0
 */
export function orderDocsPages(pages, nav) {
  const bySlug = new Map(pages.map((page) => [page.slug, page]));
  const grouped = nav.map((group) => ({
    label: group.label,
    items: group.items.flatMap((item) => {
      const page = bySlug.get(item.slug);
      return page === undefined ? [] : [{ ...page, title: item.label }];
    }),
  }));
  const inNav = new Set(grouped.flatMap((group) => group.items.map((item) => item.slug)));
  const more = pages
    .filter((page) => !inNav.has(page.slug))
    .map((page) => ({ ...page, title: docsPageTitle(page.markdown) }))
    .sort((a, b) => a.slug.localeCompare(b.slug));
  return { grouped, more };
}

/**
 * Rewrites one Markdown link target the way the rendered pages rewrite theirs
 * (`rewriteHref`), then absolutizes site routes against the production origin. A bare
 * fragment target is rewritten to the page's own absolute URL plus the fragment, so the
 * link still names its page inside the concatenated `llms-full.txt` and the link check can
 * verify the fragment on it.
 *
 * @param {string} href - The link target as written in the Markdown source.
 * @param {string} sourceDirectory - The source file's directory, as `rewriteHref` expects.
 * @param {Readonly<Record<string, readonly string[]>>} exampleFiles - The example reading
 *   lists, as `rewriteHref` expects.
 * @param {string} [pageRoute] - The docs route of the page the Markdown belongs to, as
 *   `docsPageRoute` produces. Required to rewrite a bare-fragment target; without it the
 *   target cannot be attributed to a page and the rewrite refuses.
 * @returns {string} An absolute site URL for a rendered route, the page's own absolute URL
 *   for a fragment, or the unchanged external or GitHub target.
 * @since 0.14.0
 */
export function absoluteSiteUrl(href, sourceDirectory, exampleFiles, pageRoute) {
  if (href.startsWith('#')) {
    if (pageRoute === undefined) {
      throw new Error(`llms: cannot rewrite the in-page link ${href} without the page route`);
    }
    return `${SITE_BASE}${pageRoute}${href}`;
  }
  const rewritten = rewriteHref(href, sourceDirectory, exampleFiles);
  return rewritten.startsWith('/') ? `${SITE_BASE}${rewritten}` : rewritten;
}

/** Calls `visit` on every node of a parsed Markdown tree, depth first. */
function walk(node, visit) {
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}

/**
 * Parses Markdown into a tree the way the rendered pages read it: CommonMark with the GFM
 * extensions (tables, autolink literals, strikethrough) the site's Markdown pipeline enables.
 */
function parseMarkdown(markdown) {
  return fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
}

/**
 * The source ranges of every link and definition target as written, read from the parser's
 * own destination tokens, so a target that wraps a line, sits in a block quote or follows
 * escaped brackets is located exactly. Image targets, a link's own included, are skipped.
 *
 * @returns {Array<[number, number]>} Each target's start and end offsets, angle brackets excluded.
 */
function linkTargetRanges(markdown) {
  const events = postprocess(
    parse({ extensions: [gfm()] })
      .document()
      .write(preprocess()(markdown, undefined, true)),
  );
  const ranges = [];
  const open = [];
  for (const [kind, token] of events) {
    if (token.type === 'link' || token.type === 'image') {
      if (kind === 'enter') open.push(token.type);
      else open.pop();
    } else if (
      kind === 'enter' &&
      (token.type === 'definitionDestinationString' ||
        (token.type === 'resourceDestinationString' && open.at(-1) === 'link'))
    ) {
      ranges.push([token.start.offset, token.end.offset]);
    }
  }
  return ranges;
}

/**
 * A leading byte-order mark, which the parser drops before it counts offsets, so text with
 * one would be spliced a character off.
 */
const BYTE_ORDER_MARK = '\uFEFF';

/** The Markdown without a leading byte-order mark. */
function withoutByteOrderMark(markdown) {
  return markdown.startsWith(BYTE_ORDER_MARK) ? markdown.slice(1) : markdown;
}

/**
 * The `href` (and SVG `xlink:href`) values of the elements in a raw-HTML fragment, read by an
 * HTML parser: any case,
 * quoted or not, character references decoded. `href=` text inside another attribute's value
 * or a comment is not an attribute and is not read.
 */
function htmlHrefs(html) {
  const hrefs = [];
  walk(fromHtml(html, { fragment: true }), (node) => {
    if (node.type !== 'element') return;
    for (const name of ['href', 'xLinkHref']) {
      if (typeof node.properties[name] === 'string') hrefs.push(node.properties[name]);
    }
  });
  return hrefs;
}

/**
 * Collects the link targets of Markdown as the rendered pages read them (CommonMark with
 * GFM, so a bare URL is an autolink literal): inline links,
 * autolinks, reference definitions and `href` attributes in raw HTML. Link syntax quoted in
 * code spans, fenced or indented code, or escaped is not a link and is not collected.
 *
 * @param {string} markdown - The Markdown to read.
 * @returns {string[]} Every link target, in document order.
 * @since 0.14.0
 */
export function markdownLinkTargets(markdown) {
  const targets = [];
  walk(parseMarkdown(markdown), (node) => {
    if (node.type === 'link' || node.type === 'definition') targets.push(node.url);
    if (node.type === 'html') {
      targets.push(...htmlHrefs(node.value));
    }
  });
  return targets;
}

/**
 * Rewrites the links of a docs page's Markdown to absolute site URLs. The page is parsed as
 * CommonMark with GFM, the same way the rendered pages read it, so link syntax quoted in code spans,
 * fenced or indented code, or escaped with a backslash is left as written. Each inline
 * `[text](target)` link and `[ref]: target` definition has its written target replaced in
 * place, angle brackets and title kept; an inline image target, an autolink and an external
 * target are left as they are (a GitHub link to a rendered page becomes the page's site URL),
 * and a definition is rewritten whether a link or an image uses it. A target written with a
 * character reference or a backslash escape is judged by its decoded form, as the site reads
 * it: left as written when that needs no rewrite, refused when it does. A leading byte-order mark is dropped. A bare-fragment target (`#section`) is rewritten to the page's own
 * absolute URL plus the fragment.
 *
 * @param {string} source - The page's Markdown source.
 * @param {string} sourceDirectory - The source file's directory, for example `docs`.
 * @param {Readonly<Record<string, readonly string[]>>} exampleFiles - The example reading lists.
 * @param {string} [pageRoute] - The docs route of the page the Markdown belongs to, as
 *   `docsPageRoute` produces. Required when the Markdown holds in-page links.
 * @returns {{ markdown: string, count: number }} The Markdown with rendered-route links
 *   absolutized, and how many link and definition targets the source holds, which
 *   `assertAbsoluteLinks` checks the rewrite against.
 * @since 0.14.0
 */
export function rewriteMarkdownLinks(source, sourceDirectory, exampleFiles, pageRoute) {
  const markdown = withoutByteOrderMark(source);
  const ranges = linkTargetRanges(markdown);
  const edits = [];
  for (const range of ranges) {
    const href = markdown.slice(...range);
    // The site reads a target decoded, so an encoded one is judged by its decoded form: left
    // alone when that needs no rewrite, refused when it does.
    const decoded = decodeString(href);
    if (decoded !== href) {
      if (absoluteSiteUrl(decoded, sourceDirectory, exampleFiles, pageRoute) === decoded) continue;
      throw new Error(
        `llms: the link target ${href} holds a character reference or an escape; write it plainly`,
      );
    }
    const absolute = absoluteSiteUrl(href, sourceDirectory, exampleFiles, pageRoute);
    if (absolute !== href) edits.push({ range, absolute });
  }
  let rewritten = markdown;
  for (const { range, absolute } of edits.sort((a, b) => b.range[0] - a.range[0])) {
    rewritten = `${rewritten.slice(0, range[0])}${absolute}${rewritten.slice(range[1])}`;
  }
  return { markdown: rewritten, count: ranges.length };
}

/**
 * The index entry of an example walkthrough page, read from the README it renders: its first
 * `# ` heading and its first paragraph, which the page itself opens with. Comments and
 * everything else before the paragraph are skipped, its lines are joined, and its links are
 * made absolute the way the rendered page's are.
 *
 * @param {string} app - The example's directory name under `apps/`.
 * @param {string} markdown - The example's README.
 * @param {Readonly<Record<string, readonly string[]>>} [exampleFiles] - The example reading
 *   lists; defaults to none, as tests pass.
 * @returns {{ app: string, title: string, description: string }} The entry.
 * @throws {Error} Naming the example whose README has no such heading or paragraph.
 * @since 0.15.0
 */
export function exampleEntry(app, markdown, exampleFiles = {}) {
  const source = withoutByteOrderMark(markdown);
  const blocks = parseMarkdown(source).children;
  const text = (node, from = node) =>
    source.slice(from.position.start.offset, node.position.end.offset);
  const heading = blocks.find((node) => node.type === 'heading' && node.depth === 1);
  const paragraph = blocks.find((node) => node.type === 'paragraph');
  if (heading === undefined || heading.children.length === 0 || paragraph === undefined) {
    throw new Error(`llms: apps/${app}/README.md has no H1 and paragraph to name in the index`);
  }
  const rewritten = rewriteMarkdownLinks(
    text(paragraph),
    `apps/${app}`,
    exampleFiles,
    exampleRoute(app),
  );
  assertAbsoluteLinks(rewritten.count, rewritten.markdown, `apps/${app}/README.md`);
  return {
    app,
    title: text(heading.children.at(-1), heading.children[0]),
    description: rewritten.markdown.replace(/\s*\n\s*/g, ' '),
  };
}

/** The site route of an example's walkthrough page. */
function exampleRoute(app) {
  return `/examples/${app}/`;
}

/** Renders one `- [Title](url): description` line, refusing an unnameable page. */
function indexEntry(page, descriptions) {
  const description = descriptions[page.slug];
  if (description === undefined || description.trim() === '') {
    throw new Error(`llms: docs page ${page.slug} has no description for the index`);
  }
  if (page.title === '') {
    throw new Error(`llms: docs page ${page.slug} has no H1 to name in the index`);
  }
  return `- [${page.title}](${SITE_BASE}${docsPageRoute(page.slug)}): ${description.trim()}`;
}

/**
 * Renders the `llms.txt` index text: the H1, the summary blockquote, the pointer to the full
 * file, one section per nav group in order, `## Examples`, `## More`, and `## Packages`.
 *
 * @param {object} input - The inputs.
 * @param {Array<{ label: string, items: Array<object> }>} input.grouped - The nav groups in
 *   order, from {@link orderDocsPages}.
 * @param {Array<{ app: string, title: string, description: string }>} input.examples - The
 *   example walkthroughs, from {@link exampleEntry}.
 * @param {Array<object>} input.more - The pages outside the nav, from {@link orderDocsPages}.
 * @param {Record<string, string>} input.descriptions - The `DOCS_DESCRIPTIONS` map.
 * @param {Array<{ name: string, slug: string, description: string, card: boolean, repairs: boolean }>}
 *   input.packages - The published packages, in release order.
 * @param {{ title: string }} input.checkRepairs - The check-repairs entry title, taken from
 *   the repair guide's H1. Used by the package that carries `repairs`.
 * @returns {string} The full `llms.txt` content, newline-terminated.
 * @throws {Error} When a page lacks a description or a nameable H1.
 * @since 0.14.0
 */
export function buildLlmsIndex({ grouped, examples, more, descriptions, packages, checkRepairs }) {
  const lines = ['# Setu-TS', '', `> ${SUMMARY}`, '', FULL_INDEX_LINE, ''];
  for (const group of grouped) {
    lines.push(`## ${group.label}`, '');
    for (const page of group.items) lines.push(indexEntry(page, descriptions));
    lines.push('');
  }
  lines.push('## Examples', '');
  for (const { app, title, description } of examples)
    lines.push(`- [${title}](${SITE_BASE}${exampleRoute(app)}): ${description}`);
  lines.push('');
  lines.push('## More', '');
  for (const page of more) lines.push(indexEntry(page, descriptions));
  lines.push('');
  lines.push('## Packages', '');
  for (const pkg of packages) {
    lines.push(`- [${pkg.name}](${SITE_BASE}/packages/${pkg.slug}/): ${pkg.description}`);
    if (pkg.card) {
      lines.push(
        `- [${pkg.name} agent card](${SITE_BASE}/packages/${pkg.slug}/agent-card/): ${AGENT_CARD_NOTE}`,
      );
    }
    if (pkg.repairs) {
      lines.push(
        `- [${checkRepairs.title}](${SITE_BASE}/packages/${pkg.slug}/check-repairs/): ${CHECK_REPAIRS_NOTE}`,
      );
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * Refuses a rewrite that lost a link or left one relative, so a link the rewrite mishandled
 * fails the build instead of shipping. The written targets of links and definitions are read
 * from the parser's destination tokens on both sides: the rewrite must hold exactly as many
 * as its source, each absolute (a mangled link leaves no destination token, so a bare URL it
 * leaves behind cannot stand in for it). Every `href` in raw HTML must be absolute too,
 * since raw HTML is not rewritten. Inline image targets are not checked; an empty target is
 * allowed.
 *
 * @param {number} before - How many link and definition targets the page's Markdown held
 *   before the rewrite, as `rewriteMarkdownLinks` returns it in `count`.
 * @param {string} markdown - The rewritten Markdown.
 * @param {string} file - The source file, named in the error.
 * @throws {Error} Naming the file, and the line and target of the first relative link.
 * @since 0.14.0
 */
export function assertAbsoluteLinks(before, markdown, file) {
  const text = withoutByteOrderMark(markdown);
  const targets = linkTargetRanges(text);
  if (targets.length !== before) {
    throw new Error(
      `llms: ${file}: the rewrite changed the link count from ${before} to ${targets.length}`,
    );
  }
  const absolute = (url) => url === '' || /^[a-z][a-z0-9+.-]*:/i.test(url);
  const lineOf = (offset) => text.slice(0, offset).split('\n').length;
  for (const [start, end] of targets) {
    const url = text.slice(start, end);
    // A Markdown target is judged decoded, as the site reads it; the error names it as
    // written. Raw-HTML hrefs below arrive already decoded by the HTML parser.
    if (!absolute(decodeString(url))) {
      throw new Error(
        `llms: ${file}:${lineOf(start)}: the link target ${url} was not rewritten to an absolute URL`,
      );
    }
  }
  walk(parseMarkdown(text), (node) => {
    if (node.type !== 'html') return;
    const relative = htmlHrefs(node.value).find((url) => !absolute(url));
    if (relative !== undefined) {
      throw new Error(
        `llms: ${file}:${node.position.start.line}: the link target ${relative} was not rewritten to an absolute URL`,
      );
    }
  });
}

/**
 * Concatenates the ordered pages' Markdown for `llms-full.txt`: each page preceded by an HTML
 * comment naming its source file (`<!-- docs/<file>.md -->`), pages separated by a `---`
 * rule, links — including each page's own in-page links — rewritten to absolute site URLs.
 *
 * @param {Array<{ slug: string, file: string, markdown: string }>} pages - The pages in index
 *   order (nav groups first, then `More`).
 * @param {Readonly<Record<string, readonly string[]>>} [exampleFiles] - The example reading
 *   lists; defaults to none, as tests pass.
 * @returns {string} The full `llms-full.txt` content, newline-terminated.
 * @since 0.14.0
 */
export function buildLlmsFull(pages, exampleFiles = {}) {
  return (
    pages
      .map((page) => {
        const { markdown, count } = rewriteMarkdownLinks(
          page.markdown,
          'docs',
          exampleFiles,
          docsPageRoute(page.slug),
        );
        assertAbsoluteLinks(count, markdown, page.file);
        return `<!-- ${page.file} -->\n${markdown}`;
      })
      .join('\n\n---\n\n') + '\n'
  );
}

/**
 * Reads the canonical docs tree, validates `DOCS_DESCRIPTIONS` against it, and writes
 * `dist/llms.txt` and `dist/llms-full.txt`.
 *
 * @param {object} options - The options.
 * @param {string} options.dist - The build output directory to write both files into.
 * @returns {Promise<Array<string>>} The two absolute file paths written.
 * @throws {Error} When `DOCS_DESCRIPTIONS` is incomplete (from
 *   {@link assertDescriptionsComplete}), or a page or an example cannot be named.
 * @since 0.14.0
 */
export async function writeLlmsFiles({ dist }) {
  const docPages = renderedDocPages(TRACKED_FILES);
  assertDescriptionsComplete(
    docPages.map((page) => page.slug),
    DOCS_DESCRIPTIONS,
  );
  const pages = docPages.map((page) => ({ ...page, markdown: readSource(page.file) }));
  const { grouped, more } = orderDocsPages(pages, DOCS_NAV);
  const repairSkill = readSource('packages/cli/skills/setu-check/SKILL.md');
  const llmsTxt = buildLlmsIndex({
    grouped,
    examples: APPS.map((app) =>
      exampleEntry(app, readSource(`apps/${app}/README.md`), EXAMPLE_FILES),
    ),
    more,
    descriptions: DOCS_DESCRIPTIONS,
    packages: PACKAGES,
    checkRepairs: { title: docsPageTitle(repairSkill) },
  });
  const ordered = [...grouped.flatMap((group) => group.items), ...more];
  const llmsFull = buildLlmsFull(ordered, EXAMPLE_FILES);
  await mkdir(dist, { recursive: true });
  const files = [resolve(dist, 'llms.txt'), resolve(dist, 'llms-full.txt')];
  await writeFile(files[0], llmsTxt);
  await writeFile(files[1], llmsFull);
  return files;
}

if (import.meta.main) {
  try {
    const files = await writeLlmsFiles({
      dist: resolve(dirname(fileURLToPath(import.meta.url)), '../dist'),
    });
    console.log(
      `llms: wrote ${files.map((file) => file.split('/').slice(-2).join('/')).join(' and ')}.`,
    );
  } catch (error) {
    console.error(`llms: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

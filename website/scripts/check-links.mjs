/* eslint-disable no-console -- a build step reports its result and its refusals on the console. */
import { readdir, readFile, stat } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { htmlLinks } from '../src/lib/link-gate.ts';
import { rewriteHref } from '../src/lib/docs-links.ts';
import { EXAMPLE_FILES } from '../src/lib/repository.ts';
import { markdownLinkTargets, SITE_BASE } from './llms.mjs';

/** Decodes a URL component, or `null` for a malformed `%` escape the gate should report. */
function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/** Checks the files actually emitted, after the TypeDoc graft. */
export async function checkBuiltLinks(dist) {
  const files = [];
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith('.html')) files.push(path);
    }
  };
  await walk(dist);
  const failures = [];
  /** Ids of an emitted page, read once per target. */
  const idsByFile = new Map();
  const idsOf = htmlIdsOf(idsByFile);
  for (const file of files) {
    const html = await readFile(file, 'utf8');
    // In-page fragments must name an element on the page. TypeDoc's generated pages are its own.
    if (!file.startsWith(resolve(dist, 'api'))) {
      const ids = new Set([...html.matchAll(/\sid=(["'])(.*?)\1/g)].map((match) => match[2]));
      for (const href of htmlLinks(html)) {
        if (href.startsWith('#') && href.length > 1 && !ids.has(safeDecode(href.slice(1))))
          failures.push(`${file}: missing in-page target ${href}`);
      }
    }
    for (const href of htmlLinks(html)) {
      if (/^https:\/\/github\.com\/setu-ts\/setu-ts\/(blob|tree)\/main\//.test(href)) {
        const rewritten = rewriteHref(href, '', EXAMPLE_FILES);
        if (rewritten.startsWith('/'))
          failures.push(`${file}: reading target left on GitHub: ${href}`);
      }
      const url = new URL(
        href.replaceAll('&amp;', '&'),
        `https://setu-ts.dev/${file.slice(dist.length + 1)}`,
      );
      if (url.origin !== 'https://setu-ts.dev') continue;
      const pathname = safeDecode(url.pathname);
      if (pathname === null) {
        failures.push(`${file}: malformed internal link ${href}`);
        continue;
      }
      const target = resolve(dist, `.${pathname}`);
      let targetFile = null;
      try {
        const info = await stat(target);
        if (info.isDirectory()) {
          targetFile = resolve(target, 'index.html');
          await stat(targetFile);
        } else if (target.endsWith('.html')) {
          targetFile = target;
        }
      } catch {
        try {
          targetFile = `${target.replace(/\/$/, '')}.html`;
          await stat(targetFile);
        } catch {
          failures.push(`${file}: missing internal target ${href}`);
          continue;
        }
      }
      // A cross-page fragment must name an id on the page it points at, not just
      // an existing file. TypeDoc's generated pages carry their own ids, and a
      // same-page fragment is checked above.
      if (
        targetFile !== null &&
        url.hash.length > 1 &&
        !href.startsWith('#') &&
        !url.pathname.startsWith('/api/')
      ) {
        const id = safeDecode(url.hash.slice(1));
        if (id === null || !(await idsOf(targetFile)).has(id)) {
          failures.push(`${file}: missing cross-page fragment ${href}`);
        }
      }
    }
  }
  if (failures.length) throw new Error(failures.join('\n'));
  return files.length;
}

/** Collects the ` id="…"` attribute values of one HTML file, caching per target. */
function htmlIdsOf(idsByFile) {
  return async (file) => {
    if (!idsByFile.has(file)) {
      let ids;
      try {
        const html = await readFile(file, 'utf8');
        ids = new Set([...html.matchAll(/\sid=(["'])(.*?)\1/g)].map((match) => match[2]));
      } catch {
        ids = new Set();
      }
      idsByFile.set(file, ids);
    }
    return idsByFile.get(file);
  };
}

/**
 * Checks the two llms files the build writes: every `https://setu-ts.dev/…` URL they LINK
 * (read as the rendered pages read them: Markdown links, bare URLs as GFM autolink
 * literals, and raw-HTML `href`s) must resolve inside `dist` — an existing page, file, or
 * `<path>.html` — and a fragment must name an id on the target page. Text in code spans and
 * code blocks is not a link and is not checked. Fails when either file is
 * missing — run `scripts/llms.mjs` before this check, as the build chain does.
 *
 * @param {string} dist - The build output directory.
 * @returns {Promise<number>} How many distinct linked URLs were checked.
 * @throws {Error} Naming every missing file, target or fragment.
 * @since 0.14.0
 */
export async function checkLlmsLinks(dist) {
  const failures = [];
  const urls = new Set();
  for (const name of ['llms.txt', 'llms-full.txt']) {
    let content;
    try {
      content = await readFile(resolve(dist, name), 'utf8');
    } catch {
      failures.push(`${name} is missing from dist — run scripts/llms.mjs before the link check`);
      continue;
    }
    // Link positions only, code excluded — the same thing the HTML gate reads via href
    // attributes. An identifier quoted in code, such as the RFC 9457 type base
    // `https://setu-ts.dev/errors` in problem-types.md, is not a link and must not resolve.
    for (const href of markdownLinkTargets(content)) {
      if (href.startsWith(`${SITE_BASE}/`)) urls.add(href);
    }
  }
  const idsByFile = new Map();
  const idsOf = htmlIdsOf(idsByFile);
  for (const url of urls) {
    const parsed = new URL(url);
    const pathname = safeDecode(parsed.pathname);
    if (pathname === null) {
      failures.push(`llms: malformed URL ${url}`);
      continue;
    }
    const target = resolve(dist, `.${pathname}`);
    let targetFile;
    try {
      const info = await stat(target);
      if (info.isDirectory()) {
        targetFile = resolve(target, 'index.html');
        await stat(targetFile);
      } else {
        targetFile = target;
      }
    } catch {
      try {
        targetFile = `${target.replace(/\/$/, '')}.html`;
        await stat(targetFile);
      } catch {
        failures.push(`llms: missing target for ${url}`);
        continue;
      }
    }
    if (parsed.hash.length > 1) {
      if (!targetFile.endsWith('.html')) {
        failures.push(`llms: fragment target is not a page: ${url}`);
        continue;
      }
      const id = safeDecode(parsed.hash.slice(1));
      if (id === null || !(await idsOf(targetFile)).has(id)) {
        failures.push(`llms: missing fragment ${url}`);
      }
    }
  }
  if (failures.length) throw new Error(failures.join('\n'));
  return urls.size;
}

/**
 * Reads a finding catalog, returning one `{ id, anchor }` per finding, where `anchor` is the
 * `#setue001`-style fragment its `docsUrl` promises.
 *
 * @param {string} catalog - Path of the catalog JSON to read.
 * @returns {Promise<Array<{ id: string, anchor: string }>>} One entry per finding id.
 * @throws {Error} When a finding's `docsUrl` carries no fragment.
 */
async function repairAnchors(catalog) {
  const findings = JSON.parse(await readFile(catalog, 'utf8'));
  return findings.map((finding) => {
    const anchor = new URL(finding.docsUrl).hash.slice(1);
    if (anchor === '') throw new Error(`check-repairs: ${finding.id} docsUrl has no fragment`);
    return { id: finding.id, anchor };
  });
}

/**
 * Checks the built check-repairs page against the generated finding catalog: every id's
 * promised anchor must be an id on the page. Fails when the page is missing — the repository
 * collection must include the shipped repair skill for the page to exist.
 *
 * @param {string} dist - The build output directory.
 * @param {string} [catalog] - The finding catalog to read; defaults to the committed
 *   `packages/cli/skills/setu-check/findings.json`.
 * @returns {Promise<number>} How many finding anchors were verified.
 * @throws {Error} Naming every id whose anchor the page does not carry.
 * @since 0.14.0
 */
export async function checkRepairAnchors(dist, catalog) {
  const page = resolve(dist, 'packages/cli/check-repairs/index.html');
  const findings = await repairAnchors(
    catalog ??
      resolve(
        dirname(fileURLToPath(import.meta.url)),
        '../../packages/cli/skills/setu-check/findings.json',
      ),
  );
  let html;
  try {
    html = await readFile(page, 'utf8');
  } catch {
    throw new Error(
      'check-repairs page is missing from dist — the repository collection must include packages/cli/skills/setu-check/SKILL.md',
    );
  }
  const ids = new Set([...html.matchAll(/\sid=(["'])(.*?)\1/g)].map((match) => match[2]));
  const failures = findings
    .filter(({ anchor }) => !ids.has(anchor))
    .map(({ id, anchor }) => `check-repairs: ${id} anchor #${anchor} missing from the built page`);
  if (failures.length) throw new Error(failures.join('\n'));
  return findings.length;
}

if (import.meta.main) {
  const dist = resolve(dirname(fileURLToPath(import.meta.url)), '../dist');
  const pages = await checkBuiltLinks(dist);
  const urls = await checkLlmsLinks(dist);
  const anchors = await checkRepairAnchors(dist);
  console.log(
    `check-links: ${pages} HTML pages, ${urls} setu-ts.dev URLs in the llms files, ${anchors} check-repair anchors verified.`,
  );
}

/**
 * The public site link a published CLI prints.
 *
 * Guidance printed by an installed CLI used to name `develop`, which moves under
 * a reader who is on a release: the line could stop resolving, or resolve to a
 * file that no longer exists at that revision. The links now name the rendered
 * site, which carries the same guides as pages, works for a reader with no
 * GitHub access (X93-7). Callers name a package README by its package page,
 * `packages/<pkg>/` with any `#anchor` (starters without the `starters/`
 * segment), so a package's guidance is one stable route per package;
 * `siteUrl` only joins the path to the site.
 *
 * @module
 */

/**
 * Builds a URL on the public site for a rendered page or file.
 *
 * @param path - The site-relative path, for example `docs/cli/`; empty for the home page
 * @returns The absolute site URL, with a trailing slash when `path` is empty
 */
export function siteUrl(path: string): string {
  return `https://setu-ts.dev/${path.replace(/^\/+/, '')}`;
}

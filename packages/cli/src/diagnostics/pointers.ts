/**
 * Where a `setu check` finding's repair is described: the rendered page on the
 * site and the section of the skill file `@setu-ts/cli` ships. One source for
 * the text pointer lines, `setu check --json` and the generated catalog.
 *
 * @module
 */
import { siteUrl } from '../utils/repository-links.ts';

/** The repair skill's path inside the installed `@setu-ts/cli` package. */
export const REPAIR_SKILL_FILE = 'skills/setu-check/SKILL.md';

/**
 * The heading anchor of an id's repair section: the GitHub-style slug of its
 * `### setu.E001` heading, which the site's Markdown renderer also produces.
 *
 * @param id - A finding id, for example `setu.E001`
 * @returns The anchor without `#`, for example `setue001`
 * @since 0.14.1
 */
export function findingAnchor(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

/**
 * The site URL of an id's repair section.
 *
 * @param id - A finding id
 * @returns `https://setu-ts.dev/packages/cli/check-repairs/#<anchor>`
 * @since 0.14.1
 */
export function findingDocsUrl(id: string): string {
  return siteUrl(`packages/cli/check-repairs/#${findingAnchor(id)}`);
}

/**
 * The project-relative path of an id's repair section in the installed CLI,
 * using the same `node_modules` path the agent brief prints.
 *
 * @param id - A finding id
 * @param member - Whether the project is a workspace member (its modules are two levels up)
 * @returns For example `node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue001`
 * @since 0.14.1
 */
export function findingRepairPath(id: string, member: boolean): string {
  return `${member ? '../../' : ''}node_modules/@setu-ts/cli/${REPAIR_SKILL_FILE}#${findingAnchor(id)}`;
}

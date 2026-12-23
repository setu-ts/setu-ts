/**
 * Whether a project has a package, and the addable packages a brief lists as not installed: one
 * predicate for the corrections, the rules, the list and the rule.
 */
import { ADDABLE, RUNTIME_RESTRICTIONS } from '../commands/add.ts';
import { STARTER_ARMS } from '../utils/starter-arms.ts';
import type { ProjectFacts } from './facts.ts';

/**
 * Whether a project has a package: declared in its manifest, or provided by the starter its
 * manifest names. An arm the starter registers only once it is configured counts, because the
 * brief's _Provided by_ list names it too. `facts.installed` alone answers the first half only.
 *
 * @param facts - The project facts the brief is rendered from
 * @param pkg - The bare package name, such as `cache-plugin`
 * @returns `true` when the package is a direct dependency or comes with the project's starter
 */
export function hasPackage(facts: ProjectFacts, pkg: string): boolean {
  if (facts.installed.has(pkg)) return true;
  const starter = STARTER_ARMS.find((entry) => facts.installed.has(entry.pkg));
  return starter?.arms.has(pkg) === true;
}

/**
 * Lists `[addName, package]` for each addable package the project does not have and that is
 * allowed on its runtime, in `ADDABLE` order.
 *
 * @param facts - The project facts the brief is rendered from
 * @returns The add name and package of every package the brief lists as not installed
 */
export function notInstalledAddables(facts: ProjectFacts): readonly (readonly [string, string])[] {
  const absent: (readonly [string, string])[] = [];
  for (const [name, { pkg }] of ADDABLE) {
    const restriction = RUNTIME_RESTRICTIONS.get(pkg);
    if (hasPackage(facts, pkg)) continue;
    if (restriction !== undefined && !restriction.runtimes.includes(facts.runtime)) continue;
    absent.push([name, pkg]);
  }
  return absent;
}

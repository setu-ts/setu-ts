/**
 * Registrations an earlier CLI wrote that `setu sync` can no longer render.
 *
 * A barrel is regenerated from the files its family admits, so a rewrite drops
 * whatever the family stopped admitting. Two such leftovers still work today and
 * would stop working silently: a `.routes.ts` registrar (0.10 and earlier), and
 * a class-based module index without a registrar, which the application barrel
 * would then import. Both hold the barrel and name the one manual step.
 *
 * @module
 */
import type { IFileSystem } from '@setu-ts/common';

import { maskComments, maskSourceCode } from '../devtool/sources.ts';
import { exportsSymbol } from '../seams/seam-spec.ts';
import { MODULE_INDEX_MARKER, registerModuleSymbol } from '../seams/modules.ts';
import { joinPath } from '../utils/file-writer.ts';
import { evidenceAt, MODULES_DIR } from '../utils/module-scanner.ts';
import { deriveNames } from '../utils/names.ts';
import { declarationSpecifiers, readBarrel } from './barrel-drift.ts';

/** The suffix function controllers had before they shared `.controller.ts`. */
export const RETIRED_ROUTES_SUFFIX = '.routes.ts';

/** A barrel that registers files under the retired suffix. */
export interface RetiredSuffixFinding {
  readonly kind: 'retired-suffix';
  /** The barrel, relative to the project root. */
  readonly path: string;
  /** The files it registers under the retired suffix, sorted. */
  readonly files: readonly [string, ...string[]];
}

/** A module index that lacks the registrar the application barrel imports. */
export interface ModuleRegistrarFinding {
  readonly kind: 'module-registrar-missing';
  /** The index, relative to the project root. */
  readonly path: string;
  /** The registrar the application barrel imports from it. */
  readonly symbol: string;
}

/** A leftover registration a rewrite would drop or break. */
export type LegacyRegistrationFinding = RetiredSuffixFinding | ModuleRegistrarFinding;

/**
 * Finds the retired-suffix files a barrel registers.
 *
 * Only a file that exists counts: an import of a missing one is broken already,
 * and rewriting the barrel is its repair.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root (absolute)
 * @param barrel - The barrel, relative to the root
 * @returns The finding, or undefined when none is found in the barrel's own folder
 */
export async function findRetiredRegistrations(
  fs: IFileSystem,
  dir: string,
  barrel: string,
): Promise<RetiredSuffixFinding | undefined> {
  const read = await readBarrel(fs, dir, joinPath(dir, barrel));
  if (read.kind !== 'source') return undefined;
  // Text the masker cannot classify is read as it is. An import in a comment or a template
  // string may then hold the barrel until it is removed, and one with a comment before or
  // inside it can be missed.
  const source = maskComments(read.source) ?? read.source;
  const code = maskSourceCode(read.source) ?? read.source;
  const home = barrel.slice(0, barrel.lastIndexOf('/'));
  const files = new Set<string>();
  for (const specifier of declarationSpecifiers(source, code)) {
    if (!specifier.startsWith('./') || !specifier.endsWith(RETIRED_ROUTES_SUFFIX)) continue;
    const path = `${home}/${specifier.slice(2)}`;
    if (path.split('/').some((segment) => ['', '.', '..'].includes(segment))) continue;
    if ((await evidenceAt(fs, dir, joinPath(dir, path))).kind !== 'absent') files.add(path);
  }
  const [first, ...rest] = [...files].sort();
  return first === undefined
    ? undefined
    : { kind: 'retired-suffix', path: barrel, files: [first, ...rest] };
}

/**
 * Finds a class-based module whose own index cannot be imported by the barrel.
 *
 * Only an index without the CLI's marker counts: `setu sync` rewrites a marked
 * one and never an unmarked one, so the barrel would import a missing export.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root (absolute)
 * @param module - A module with its own `<m>.module.ts`
 * @returns The finding, or undefined when the index can be imported or is not there
 */
export async function findMissingModuleRegistrar(
  fs: IFileSystem,
  dir: string,
  module: string,
): Promise<ModuleRegistrarFinding | undefined> {
  const path = `${MODULES_DIR}/${module}/index.ts`;
  const read = await readBarrel(fs, dir, joinPath(dir, path));
  if (read.kind !== 'source' || read.source.startsWith(MODULE_INDEX_MARKER)) return undefined;
  const symbol = registerModuleSymbol(deriveNames(module));
  // `export * from` may carry the registrar, and only the type checker can tell. In text the
  // masker cannot classify, only a line that starts with one counts, which leaves out most
  // comments and strings.
  const code = maskSourceCode(read.source);
  const reexports =
    code === undefined
      ? /^[ \t]*export\s*\*\s*from\b/m.test(read.source)
      : /\bexport\s*\*\s*from\b/.test(code);
  return exportsSymbol(read.source, symbol) || reexports
    ? undefined
    : { kind: 'module-registrar-missing', path, symbol };
}

/**
 * The leftovers that stop a command from writing one of its files.
 *
 * @param findings - The project's findings
 * @param paths - The project-relative files the command would write or remove
 * @returns The findings that hold one of them
 */
export function blockingLegacyRegistrations<F extends { readonly kind: string }>(
  findings: readonly F[],
  paths: readonly string[],
): readonly Extract<F, LegacyRegistrationFinding>[] {
  return findings.filter(
    (finding): finding is Extract<F, LegacyRegistrationFinding> =>
      (finding.kind === 'retired-suffix' || finding.kind === 'module-registrar-missing') &&
      'path' in finding &&
      typeof finding.path === 'string' &&
      (paths.includes(finding.path) ||
        (finding.kind === 'module-registrar-missing' && paths.includes(`${MODULES_DIR}/index.ts`))),
  );
}

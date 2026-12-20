/**
 * Discovery of the domain modules already present in a target project.
 *
 * The `module` schematic renders an aggregate barrel listing every module, and a
 * schematic is a pure function that performs no I/O. So the read happens here,
 * at the command layer, and the result is handed in through
 * `SchematicOptions.modules` — the same route `plugin-detector.ts` already takes
 * for the detected plugin set.
 *
 * @module
 */

import { walkArtifactFiles, type IUnreadableDirectory } from './artifact-walk.ts';
import type { IFileSystem } from '@setu-ts/common';

import {
  assertInsideProject,
  assertRealPathInside,
  dirName,
  joinPath,
  MAX_EXISTING_FILE_BYTES,
  PathEscapesProjectError,
} from './file-writer.ts';
import {
  MODULE_SERVICE_ARTIFACTS,
  registerModuleSymbol,
  renderFunctionalModuleIndex,
} from '../seams/modules.ts';
import type { SeamSpec } from '../seams/seam-spec.ts';
import { deriveNames, isKebabIdentifier } from './names.ts';
import { isMissingPath } from './filesystem-errors.ts';
import { exportsSymbol } from '../seams/seam-spec.ts';
import type { GeneratorMode } from './generator-mode.ts';
import { CONTROLLERS_SEAM, FUNCTIONAL_CONTROLLERS_SEAM } from '../seams/http.ts';
import { scanArtifacts, type ArtifactScanAll } from './artifact-scanner.ts';

/** Where `setu generate module` places domain modules, relative to the project root. */
export const MODULES_DIR = 'src/modules';

/** A feature directory missing the declaration or registrar needed for activation. */
export interface SkippedModule {
  /** A migratable legacy declaration or a file that cannot supply its export. */
  readonly kind: 'legacy' | 'missing-export';
  /** The legacy module directory name. */
  readonly name: string;
  /** The directory relative to the project root. */
  readonly path: string;
  /** The file required to admit this module. */
  readonly missing: string;
}

/**
 * Why one piece of module recognition evidence was refused, or one directory
 * left unscanned. `outside-link` is kept for the module's own activation file
 * (its `index.ts` or class-based `.module.ts`), whose link is refused before
 * any read; the other reasons come from the evidence probe and the walk it
 * shares with the artifact scans.
 */
type ScanRefusal =
  | 'unsafe-directory'
  | 'outside-link'
  | 'depth-limit'
  | 'unreadable-directory'
  | 'link-refused'
  | 'unsafe-name'
  | 'not-a-file'
  | 'unclassifiable';

/** The usable modules plus legacy generated modules that need migration. */
export interface ModuleScan {
  /** Valid module directory names, sorted. */
  readonly names: readonly string[];
  /** Candidate modules missing their declaration or exported registrar. */
  readonly skipped: readonly SkippedModule[];
  /** Functional candidates whose CLI-owned index.ts is absent. */
  readonly indexMissing: readonly string[];
  /**
   * Module-shaped directories whose name is not a kebab-case identifier, as
   * `src/modules/<name>` paths. They are never admitted: the barrel interpolates
   * the name into an import binding and a path, so `q'y` would emit source that
   * does not compile and a name carrying a line feed would forge output lines.
   */
  readonly rejected: readonly string[];
  /** Directories that could not be safely scanned. */
  readonly unreadable?: readonly {
    readonly path: string;
    readonly reason: ScanRefusal;
  }[];
  /**
   * Modules kept listed because a link refused a piece of their recognition
   * evidence — the activation file itself, a controller or token beside it, or
   * the walk below it — so their activation is unknown. Each refused path is
   * in {@linkcode ModuleScan.unreadable}; while any module is here, the
   * aggregate activation barrel holds back from planning and rewriting.
   */
  readonly recognitionRefused?: readonly string[];
}

/** Evidence about a file the activation barrel would import. */
type ExportStatus = 'exported' | 'missing-export';

/**
 * How one piece of module recognition evidence exists at its path.
 */
export type Evidence =
  | { readonly kind: 'absent' }
  | { readonly kind: 'file' }
  | {
      readonly kind: 'refused';
      /** `link-refused` cannot be resolved inside the project; the others describe a listed name that is not a readable regular file. */
      readonly reason: 'link-refused' | 'not-a-file' | 'unclassifiable';
    };

/**
 * Classifies one piece of module recognition evidence at its path.
 *
 * Absence is decided by the evidence directory's own listing, so a committed
 * link whose target is gone is NOT absence: the name is listed, and the probe
 * refuses it — whether a module is recognised never turns on whether a link's
 * target exists. A listed name is resolved through {@linkcode
 * assertRealPathInside}, so a link that leaves the project, dangles or cannot
 * be resolved is refused without being read or followed further; one that
 * resolves inside the project is then `stat`ed, and only a regular file is
 * evidence a barrel can import. A directory, a FIFO, and a listed name that
 * cannot be probed are refused too, never answered as absent.
 *
 * The probes answer existence and file-or-directory facts only: a refused
 * path is never opened, and no directory outside the project is listed.
 *
 * Shared with the barrel hold rule — `diagnostics/barrel-hold.ts`'s
 * `planBarrel` — whose activation probe must answer exactly as the scan does.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root (absolute), which the evidence must stay inside
 * @param path - The absolute evidence path, inside the project
 * @returns How the evidence exists
 */
export async function evidenceAt(fs: IFileSystem, dir: string, path: string): Promise<Evidence> {
  const parent = dirName(path);
  const leaf = path.slice(parent === '/' ? 1 : parent.length + 1);
  let listed: readonly string[];
  try {
    listed = await fs.readdir(parent);
  } catch (cause) {
    // The evidence directory is inside the project and was verified when its
    // entry was taken; failing to list it leaves the name's existence unknown,
    // which is a refusal, never absence.
    if (isMissingPath(cause)) return { kind: 'absent' };
    return { kind: 'refused', reason: 'unclassifiable' };
  }
  if (!listed.includes(leaf)) return { kind: 'absent' };
  try {
    await assertRealPathInside(fs, dir, path);
  } catch {
    // A listed name whose real path cannot be confirmed inside the project:
    // a link that leaves the project, one whose target is gone, one that
    // cannot be resolved at all, or a filesystem that cannot resolve links.
    // One answer whatever it points at.
    return { kind: 'refused', reason: 'link-refused' };
  }
  try {
    return (await fs.stat(path)).isFile
      ? { kind: 'file' }
      : { kind: 'refused', reason: 'not-a-file' };
  } catch {
    // Listed and contained, yet unreadable: refuse rather than answer absent.
    return { kind: 'refused', reason: 'unclassifiable' };
  }
}

/**
 * Reads a file the evidence probe already classified as a regular file inside
 * the project, and reports whether it declares the export the barrel needs.
 *
 * @param fs - The filesystem to read through
 * @param path - The absolute path to read, classified by {@linkcode evidenceAt}
 * @param symbol - The export the file must declare
 * @returns Whether the symbol is exported or the file's evidence is unusable
 */
async function exportStatus(fs: IFileSystem, path: string, symbol: string): Promise<ExportStatus> {
  let stat;
  try {
    stat = await fs.stat(path);
  } catch {
    // The evidence was there when it was classified; a refusal since is a race,
    // answered as unusable rather than re-probed.
    return 'missing-export';
  }
  if (!stat.isFile || stat.size > MAX_EXISTING_FILE_BYTES) return 'missing-export';
  try {
    const source = new TextDecoder().decode(await fs.readFile(path));
    return exportsSymbol(source, symbol) ? 'exported' : 'missing-export';
  } catch {
    return 'missing-export';
  }
}

/**
 * Whether a module directory holds a `*.controller.ts` file anywhere the
 * artifact scan reads (`controllers/tracking.controller.ts` included), so a
 * module whose index was deleted is still recognised. It walks through
 * {@linkcode walkArtifactFiles}, so the same depth bound applies and no link
 * is followed.
 *
 * A non-empty `refused` list is recognition evidence in itself: the walk could
 * not see everything below the module, so whether a controller exists is
 * unknown rather than answered no.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root (absolute)
 * @param module - The module directory name
 * @returns Whether a controller file was found, and every path the walk refused
 */
async function hasControllerBelow(
  fs: IFileSystem,
  dir: string,
  module: string,
): Promise<{ readonly found: boolean; readonly refused: readonly IUnreadableDirectory[] }> {
  const walk = await walkArtifactFiles(fs, dir, `${MODULES_DIR}/${module}`);
  return {
    found: walk.files.some((file) => file.endsWith('.controller.ts')),
    refused: walk.unreadable,
  };
}

/**
 * Lists the domain modules under `src/modules/`.
 *
 * Class-based modules require an exported module declaration. Functional modules
 * require an index exporting the registrar named by registerModuleSymbol. Neither
 * depends on the location of its controllers or services. Unrelated directories
 * such as shared helpers are never admitted in either mode: one whose name is not
 * a kebab identifier is reported for renaming only when a regular file recognises
 * it — an index or declaration, a controller, a token, or a controller the walk
 * finds below it — while one whose only recognition evidence is refused prints
 * those refusals and no rename finding.
 *
 * Sorted, because `readdir` enumeration order is filesystem-defined: without a
 * sort the regenerated barrel could differ byte-for-byte between two machines
 * that hold exactly the same modules, turning a no-op regeneration into a diff.
 *
 * A missing or unreadable `src/modules/` yields an empty list rather than
 * throwing — a project that has never generated a module is the common case, not
 * an error.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project's root directory (absolute)
 * @param mode - The project's generator style
 * @returns Valid module directory names and legacy generated module diagnostics
 */
export async function scanModules(
  fs: IFileSystem,
  dir: string,
  mode: GeneratorMode = 'class-based',
): Promise<ModuleScan> {
  const root = joinPath(dir, MODULES_DIR);

  const unreadable: { readonly path: string; readonly reason: ScanRefusal }[] = [];
  const recognitionRefused: string[] = [];
  try {
    await assertInsideProject(fs, dir, root);
  } catch (cause) {
    if (!(cause instanceof PathEscapesProjectError)) throw cause;
    return {
      names: [],
      skipped: [],
      rejected: [],
      indexMissing: [],
      unreadable: [{ path: MODULES_DIR, reason: 'unsafe-directory' }],
    };
  }

  let entries: readonly string[];
  try {
    entries = await fs.readdir(root);
  } catch {
    // No `src/modules/` yet, or it is unreadable: there are no modules to list.
    return { names: [], skipped: [], rejected: [], indexMissing: [] };
  }

  const names: string[] = [];
  const skipped: SkippedModule[] = [];
  const rejected: string[] = [];
  const indexMissing: string[] = [];
  for (const entry of entries) {
    try {
      await assertInsideProject(fs, dir, joinPath(root, entry));
    } catch (cause) {
      if (!(cause instanceof PathEscapesProjectError)) throw cause;
      unreadable.push({ path: `${MODULES_DIR}/${entry}`, reason: 'unsafe-directory' });
      continue;
    }
    let stat;
    try {
      stat = await fs.stat(joinPath(root, entry));
    } catch {
      // Vanished or unreadable between the listing and the probe — skip it
      // rather than failing the whole command over one entry.
      continue;
    }
    if (!stat.isDirectory) continue;

    const base = joinPath(root, entry, entry);
    const kebab = isKebabIdentifier(entry);
    if (mode === 'functional') {
      const indexPath = joinPath(root, entry, 'index.ts');
      const index = await evidenceAt(fs, dir, indexPath);
      if (index.kind === 'file') {
        if (!kebab) {
          rejected.push(`${MODULES_DIR}/${entry}`);
          continue;
        }
        const symbol = registerModuleSymbol(deriveNames(entry));
        const status = await exportStatus(fs, indexPath, symbol);
        if (status === 'exported') names.push(entry);
        else
          skipped.push({
            kind: 'missing-export',
            name: entry,
            path: `${MODULES_DIR}/${entry}`,
            missing: symbol,
          });
        continue;
      }
      // The index is absent or refused: recognition falls to the controller
      // beside the module, the walk below it, and the module's token, probed
      // in that order and stopped at the first file found, as before. Every
      // probe is classified by one rule — the evidence helper above — so a
      // refused probe is recorded wherever it sits: a link may name the
      // controller, token or controller tree that admits it, so the module
      // keeps its place in the barrel with its activation unknown instead of
      // dropping out of it.
      const refused = new Map<string, ScanRefusal>();
      if (index.kind === 'refused') {
        // The module's own activation file keeps the `outside-link` reason:
        // its finding says the file does not resolve to a file inside the
        // project. A non-regular file at the path is reported as what it is.
        refused.set(
          `${MODULES_DIR}/${entry}/index.ts`,
          index.reason === 'link-refused' ? 'outside-link' : index.reason,
        );
      }
      const controller = await evidenceAt(fs, dir, `${base}.controller.ts`);
      if (controller.kind === 'refused')
        refused.set(`${MODULES_DIR}/${entry}/${entry}.controller.ts`, controller.reason);
      const walk =
        controller.kind === 'file' ? undefined : await hasControllerBelow(fs, dir, entry);
      const walkFound = controller.kind === 'file' || walk?.found === true;
      // The token is probed only while no controller has recognised the
      // module: once one has, a refused token is not recognition evidence,
      // exactly as before the token could recognise on its own.
      const token = walkFound ? undefined : await evidenceAt(fs, dir, `${base}.token.ts`);
      if (token?.kind === 'refused')
        refused.set(`${MODULES_DIR}/${entry}/${entry}.token.ts`, token.reason);
      // A regular FILE that recognises the module — the controller beside it,
      // the token beside it, or one the walk finds below it — settles
      // recognition, so a refusal the walk reports under it cannot make its
      // activation unknown: a listable module keeps its missing-index finding
      // (E007) and the refusal reports through the artifact scan, which walks
      // every admitted module. A non-kebab directory is never admitted and
      // never walked by the artifact scan, so the scanner reports its walk
      // refusals itself, below. Only when no file has recognised the module
      // does a walk refusal count as recognition evidence.
      const fileRecognised = walkFound || token?.kind === 'file';
      // The walk refusals not already refused directly. They join `refused` —
      // and so `recognitionRefused` — only while no file has recognised the
      // module: a listable module whose file recognises it drops them from the
      // barrel's view, a non-kebab directory still reports them.
      const walkRefused = (walk?.refused ?? []).filter((issue) => !refused.has(issue.path));
      if (!fileRecognised) for (const issue of walkRefused) refused.set(issue.path, issue.reason);
      // Refused evidence recognises the module by the same rule a found file
      // does, so a refused link can never drop it from the barrel.
      if (refused.size === 0 && !fileRecognised) continue;
      if (!kebab) {
        // The name can never be listed, so the rename finding stands only when
        // a regular file recognises the directory; refusals alone print as
        // findings, never as a rename. The walk refusals are findings here
        // whatever recognises the directory: the artifact scan never walks a
        // directory the barrel cannot list, so nothing else would report them.
        for (const [path, reason] of refused) unreadable.push({ path, reason });
        if (fileRecognised) {
          for (const issue of walkRefused)
            unreadable.push({ path: issue.path, reason: issue.reason });
          rejected.push(`${MODULES_DIR}/${entry}`);
        }
        continue;
      }
      names.push(entry);
      if (refused.size > 0) {
        // Refused evidence keeps the module listed with no missing-index
        // finding (E007): its activation is unknown, not absent. One refusal
        // per refused path, and the module joins recognitionRefused — the
        // signal the aggregate barrel holds back on.
        for (const [path, reason] of refused) unreadable.push({ path, reason });
        recognitionRefused.push(entry);
        continue;
      }
      indexMissing.push(entry);
      continue;
    }
    const declaration = await evidenceAt(fs, dir, `${base}.module.ts`);
    if (declaration.kind === 'file') {
      if (!kebab) {
        rejected.push(`${MODULES_DIR}/${entry}`);
        continue;
      }
      const pascal = deriveNames(entry).pascal;
      const status = await exportStatus(fs, `${base}.module.ts`, `${pascal}Module`);
      if (status === 'exported') names.push(entry);
      else
        skipped.push({
          kind: 'missing-export',
          name: entry,
          path: `${MODULES_DIR}/${entry}`,
          missing: `${pascal}Module`,
        });
      continue;
    }
    // The declaration is absent or refused: the legacy controller/service pair
    // beside it is the remaining recognition evidence, probed in the order the
    // pair requires. Refused evidence is recorded and recognises the module by
    // the same rule as the functional scan.
    const refused = new Map<string, ScanRefusal>();
    if (declaration.kind === 'refused') {
      // The module's own declaration keeps the `outside-link` reason, exactly
      // like a refused functional index.
      refused.set(
        `${MODULES_DIR}/${entry}/${entry}.module.ts`,
        declaration.reason === 'link-refused' ? 'outside-link' : declaration.reason,
      );
    }
    const controller = await evidenceAt(fs, dir, `${base}.controller.ts`);
    if (controller.kind === 'refused') {
      // The controller is refused, so whether a service beside it exists is
      // unknown: the module may still be the legacy pair, so the service probe
      // is not taken.
      refused.set(`${MODULES_DIR}/${entry}/${entry}.controller.ts`, controller.reason);
    }
    let legacyPair = false;
    if (controller.kind === 'file') {
      const service = await evidenceAt(fs, dir, `${base}.service.ts`);
      if (service.kind === 'file') legacyPair = true;
      else if (service.kind === 'refused')
        refused.set(`${MODULES_DIR}/${entry}/${entry}.service.ts`, service.reason);
    }
    // Refused evidence recognises the module by the same rule the pair does,
    // so a refused link can never drop it from the barrel.
    if (refused.size === 0 && !legacyPair) continue;
    if (!kebab) {
      // The name can never be listed, so the rename finding stands only when
      // a regular file recognises the directory — the declaration or the
      // legacy controller/service pair; refusals alone print as findings,
      // never as a rename.
      for (const [path, reason] of refused) unreadable.push({ path, reason });
      if (legacyPair) rejected.push(`${MODULES_DIR}/${entry}`);
      continue;
    }
    if (refused.size > 0) {
      names.push(entry);
      for (const [path, reason] of refused) unreadable.push({ path, reason });
      recognitionRefused.push(entry);
      continue;
    }
    // Retain diagnostics for pre-declaration generated modules without making
    // their old controller/service locations part of modern module identity.
    skipped.push({
      kind: 'legacy',
      name: entry,
      path: `${MODULES_DIR}/${entry}`,
      missing: `${entry}.module.ts`,
    });
  }

  return {
    names: names.sort(),
    skipped: skipped.sort((a, b) => a.path.localeCompare(b.path)),
    rejected: rejected.sort(),
    indexMissing: indexMissing.sort(),
    ...(unreadable.length === 0 ? {} : { unreadable }),
    ...(recognitionRefused.length === 0 ? {} : { recognitionRefused: recognitionRefused.sort() }),
  };
}

/**
 * The request-bound service family of one module (M130 §3.4): the module's own
 * `<m>.token.ts` exporting `<SCREAMING>`. No `exports`, so the scanner never
 * reports it as adopted or hand-wired, and barrel drift skips it; the index
 * renderer reads the admitted name instead.
 *
 * @param module - The module's kebab name
 * @returns The family's seam spec
 */
export function moduleServiceSeam(module: string): SeamSpec {
  const moduleDir = `${MODULES_DIR}/${module}`;
  return {
    schematic: MODULE_SERVICE_ARTIFACTS,
    dir: moduleDir,
    suffix: '.token.ts',
    importSymbols: (names) => [names.screaming],
    barrel: `${moduleDir}/index.ts`,
    exports: [],
    renderBarrel: (artifacts) => renderFunctionalModuleIndex(deriveNames(module), artifacts),
  };
}

/** Options for {@linkcode scanModuleArtifacts}. */
export interface ModuleArtifactScanOptions {
  /** Admit the module's request-bound service token (full-stack functional projects). */
  readonly moduleServices?: boolean;
}

/**
 * Scans controllers inside one admitted feature using the project's controller
 * shape, plus the module's request-bound service token when asked.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project's root directory
 * @param module - The module's kebab name
 * @param mode - The project's generator mode
 * @param options - Which optional families to scan
 * @returns The module's admitted families
 */
export async function scanModuleArtifacts(
  fs: IFileSystem,
  dir: string,
  module: string,
  mode: GeneratorMode = 'functional',
  options: ModuleArtifactScanOptions = {},
): Promise<ArtifactScanAll> {
  const moduleDir = `${MODULES_DIR}/${module}`;
  const controllers: SeamSpec = {
    ...(mode === 'class-based'
      ? {
          ...CONTROLLERS_SEAM,
          alternative: { ...CONTROLLERS_SEAM.alternative!, onlyShapeInBarrel: true },
        }
      : FUNCTIONAL_CONTROLLERS_SEAM),
    dir: moduleDir,
    barrel: `${moduleDir}/index.ts`,
  };
  const withServices = options.moduleServices === true && mode === 'functional';
  const scan = await scanArtifacts(
    fs,
    dir,
    withServices ? [controllers, moduleServiceSeam(module)] : [controllers],
  );
  if (!withServices) return scan;
  // Only the module's own token registers; any other `*.token.ts` is the
  // developer's, so it is neither listed nor reported as skipped, unreadable,
  // adopted or hand-wired.
  const ownToken = `${moduleDir}/${module}.token.ts`;
  const keep = (entry: { readonly path: string }): boolean =>
    !entry.path.endsWith('.token.ts') || entry.path === ownToken;
  const own = (scan.artifacts[MODULE_SERVICE_ARTIFACTS] ?? []).filter((name) => name === module);
  return {
    artifacts: { ...scan.artifacts, [MODULE_SERVICE_ARTIFACTS]: own },
    skipped: scan.skipped.filter(keep),
    adopted: scan.adopted.filter(keep),
    manual: scan.manual.filter(keep),
    unreadable: scan.unreadable.filter(keep),
  };
}

/**
 * Lists valid module names for callers that need no migration diagnostics.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project's root directory
 * @returns Valid module directory names, sorted
 */
export async function readModuleNames(fs: IFileSystem, dir: string): Promise<readonly string[]> {
  return (await scanModules(fs, dir)).names;
}

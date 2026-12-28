/**
 * The one hold rule every writer of a module barrel decides through.
 *
 * `setu sync` plans the aggregate activation barrel (`src/modules/index.ts`)
 * and each module's own `index.ts`; `setu g module` plans the aggregate beside
 * the new module; `setu g route/controller/sse --module` and
 * `setu add view --module` plan a module's own index. Every one of them asks
 * {@linkcode planBarrel} what it may write, so a generator can never drop an
 * entry `setu sync` would keep, a barrel is held for the same reasons
 * everywhere, and the per-writer hold checks stay deleted.
 *
 * @module
 */

import type { IFileSystem } from '@setu-ts/common';

import type { UnreadableArtifact } from '../utils/artifact-scanner.ts';
import type { SeamArtifacts } from '../seams/seam-spec.ts';
import type { GeneratorMode } from '../utils/generator-mode.ts';
import { field, identifierName, nodeList, stringValue } from './ast.ts';
import {
  createConfigParseBudget,
  loadConfigParser,
  parseFile,
  reserveConfigParseBytes,
  type ConfigParseBudget,
} from './config-ast.ts';
import { joinPath } from '../utils/file-writer.ts';
import { evidenceAt, MODULES_DIR } from '../utils/module-scanner.ts';
import { deriveNames, escapeName } from '../utils/names.ts';
import { registerModuleSymbol } from '../seams/modules.ts';
import { readBarrel, type UnreadableReason } from './barrel-drift.ts';
import {
  blockingLegacyRegistrations,
  type LegacyRegistrationFinding,
} from './legacy-registrations.ts';

/** The aggregate activation barrel that lists every module. */
export const AGGREGATE_MODULE_BARREL: string = `${MODULES_DIR}/index.ts`;

/**
 * Why one path holds a barrel back: the reasons the check findings use, plus
 * `missing-index` for an activation file this run neither writes nor finds.
 */
export type BarrelHoldCause =
  | UnreadableArtifact['reason']
  | 'outside-link'
  | 'missing-index'
  | LegacyRegistrationFinding['kind'];

/** One path that blocks a barrel rewrite, and why it blocks. */
export interface BarrelHoldReason {
  /** The path, relative to the project root. */
  readonly path: string;
  /** Why the path blocks the barrel, in the check finding's vocabulary. */
  readonly cause: BarrelHoldCause;
  /**
   * For a `missing-index` reason: whether `setu sync` restores the file in
   * the same run it plans a barrel — true for a module index whose own plan
   * is a rewrite, which is decided by the same test `planBarrel` applies to
   * it (no refused path under its module). Absent when sync would hold that
   * index back, and for a `<m>.module.ts`, which sync never writes.
   */
  readonly syncRestores?: true;
}

/**
 * Whether a hold cause is one of the read reasons a barrel finding names. The
 * only causes the aggregate's own path can hold with — every one of them means
 * the barrel's bytes themselves could not be read or parsed, so the hold
 * renders as a `barrel-unreadable` finding with that reason.
 *
 * @param cause - The hold cause to classify
 * @returns True when the cause is a read reason
 */
export function isBarrelReadReason(cause: BarrelHoldCause): cause is UnreadableReason {
  return (
    cause === 'not-a-file' ||
    cause === 'too-large' ||
    cause === 'unclassifiable' ||
    cause === 'symbolic-link'
  );
}

/** The check findings a barrel decision reads: refused paths, skipped modules and leftovers. */
export type BarrelPlanFinding =
  | LegacyRegistrationFinding
  | {
      readonly kind: 'artifact-unreadable';
      readonly path: string;
      readonly reason: UnreadableArtifact['reason'] | 'outside-link';
    }
  | {
      readonly kind: 'module-skipped';
      readonly path: string;
      readonly missing: string;
      readonly legacy: boolean;
      readonly mode: GeneratorMode;
    };

/** The diagnosis facts one barrel decision reads. */
export interface BarrelPlanInput {
  /** The project's generator style. */
  readonly mode: GeneratorMode;
  /** The admitted module names, sorted. */
  readonly modules: readonly string[];
  /** Modules kept listed because refused evidence leaves their activation unknown. */
  readonly recognitionRefused: readonly string[];
  /**
   * The check findings the rule reads. A live view over the scan's findings
   * array is welcome: a per-module scan that reports a refusal after this
   * input was built is still seen by the later calls.
   */
  readonly findings: readonly BarrelPlanFinding[];
  /** Each admitted module's scanned families, as its own index would list them. */
  readonly moduleArtifacts: ReadonlyMap<string, SeamArtifacts>;
  /** Barrel paths that exist, as `stat` answered. */
  readonly presentBarrels: ReadonlySet<string>;
}

/** What a barrel writer may write, or why it must leave the barrel alone. */
export type BarrelPlan =
  | {
      readonly kind: 'rewrite-aggregate';
      /**
       * Every module name the rewritten barrel lists — the entries `setu sync`
       * would keep (the admitted modules, the functional indexes it restores,
       * and the skipped modules whose index this run rewrites or whose
       * registrar the barrel on disk already imports from the module's
       * index), plus this run's additions.
       */
      readonly modules: readonly string[];
      /** The legacy module names a class-based barrel lists beside them. */
      readonly legacyModules: readonly string[];
    }
  /** A module's own index may be rewritten; it lists the module's scanned families. */
  | { readonly kind: 'rewrite-index' }
  | { readonly kind: 'hold'; readonly reasons: readonly BarrelHoldReason[] }
  /**
   * No barrel is warranted: none exists and no module would be listed. Write
   * nothing and print nothing — `setu sync` in a project with no modules. A
   * generator always adds a module, so it never sees this.
   */
  | { readonly kind: 'skip' };

/** The activation files the aggregate barrel imports for one module. */
export function moduleActivationImports(mode: GeneratorMode, module: string): readonly string[] {
  return [
    `${MODULES_DIR}/${module}/index.ts`,
    ...(mode === 'class-based' ? [`${MODULES_DIR}/${module}/${module}.module.ts`] : []),
  ];
}

/** Matches a module's own index barrel and captures its module name. */
const MODULE_INDEX_BARREL = /^src\/modules\/([^/]+)\/index\.ts$/;

/**
 * Decides one module barrel through the rule `setu sync` plans with: a barrel
 * may be rewritten only when every entry it would keep is vouched for — its
 * recognition evidence is readable, its path verifiable, and every activation
 * file it imports a readable regular file inside the project or one this run
 * plans to write. Anything else holds the barrel with one reason per blocking
 * path, and a writer that holds leaves the barrel byte-for-byte unchanged.
 *
 * A functional barrel imports `src/modules/<m>/index.ts`; a class-based one
 * imports both `<m>/<m>.module.ts` and `<m>/index.ts`, so both are checked.
 * The activation probe classifies each path exactly as the module scan does —
 * listed by its directory, then resolved and contained before any `stat` — so
 * a refused path is never opened and nothing outside the project is named or
 * probed.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project's root directory (absolute)
 * @param input - The diagnosis facts the rule reads
 * @param barrelPath - The barrel to decide: the aggregate
 *   `src/modules/index.ts` or one module's own `src/modules/<m>/index.ts`
 * @param options - What this run contributes: the paths it already plans to
 *   write, and the modules it adds to the aggregate barrel
 * @returns The plan: rewrite with the entries, hold with one reason per
 *   blocking path, or skip a barrel no project state warrants
 * @throws {Error} When `barrelPath` is neither the aggregate barrel nor one
 *   module's own index
 */
export function planBarrel(
  fs: IFileSystem,
  dir: string,
  input: BarrelPlanInput,
  barrelPath: string,
  options?: {
    /** Project-relative paths this run already plans to write. */
    readonly planned?: ReadonlySet<string>;
    /** The modules this run adds to the aggregate barrel. */
    readonly addModules?: readonly string[];
    /** The diagnosis-wide parse budget; a fresh one when absent. */
    readonly parseBudget?: ConfigParseBudget;
  },
): Promise<BarrelPlan> {
  if (barrelPath === AGGREGATE_MODULE_BARREL) return planAggregateBarrel(fs, dir, input, options);
  const module = MODULE_INDEX_BARREL.exec(barrelPath)?.[1];
  if (module === undefined)
    throw new Error(`planBarrel decides a module barrel only, not ${escapeName(barrelPath)}`);
  const reasons = [...refusedUnder(input, module), ...legacyHolds(input, barrelPath)];
  if (reasons.length > 0) return Promise.resolve({ kind: 'hold', reasons });
  return Promise.resolve({ kind: 'rewrite-index' });
}

/**
 * Every refused path under one module's directory, in finding order — the
 * holds a module's own index and, for a listed module, the aggregate barrel.
 *
 * @param input - The diagnosis facts the rule reads
 * @param module - The module directory name
 * @returns One reason per refused path under the module
 */
function refusedUnder(input: BarrelPlanInput, module: string): readonly BarrelHoldReason[] {
  const reasons: BarrelHoldReason[] = [];
  for (const finding of input.findings) {
    if (finding.kind !== 'artifact-unreadable') continue;
    if (!finding.path.startsWith(`${MODULES_DIR}/${module}/`)) continue;
    reasons.push({ path: finding.path, cause: finding.reason });
  }
  return reasons;
}

/**
 * The leftover registrations that hold one barrel, one reason per file.
 *
 * @param input - The diagnosis facts the rule reads
 * @param barrel - The barrel being decided
 * @returns One reason per file a rewrite would drop, or index it cannot import
 */
function legacyHolds(input: BarrelPlanInput, barrel: string): readonly BarrelHoldReason[] {
  return blockingLegacyRegistrations(input.findings, [barrel]).flatMap((finding) =>
    (finding.kind === 'retired-suffix' ? finding.files : [finding.path]).map((path) => ({
      path,
      cause: finding.kind,
    })),
  );
}

/**
 * Decides the aggregate barrel: the entries `setu sync` would keep — the
 * admitted modules, the functional indexes it restores, and the functional
 * modules {@linkcode retainedModules} keeps listed (those whose index this
 * run rewrites, or whose registrar the barrel on disk already imports from
 * the module's index) — plus this run's additions, held back by refused
 * recognition evidence, a module entry whose path cannot be verified, or an
 * activation file the barrel would import that is neither present nor
 * planned.
 *
 * A refused link under an admitted module whose index is present or planned is
 * not a hold: it cannot change recognition, so it reports `setu.E013` and
 * holds only that module's own index back.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project's root directory (absolute)
 * @param input - The diagnosis facts the rule reads
 * @param options - What this run contributes
 * @returns The plan for `src/modules/index.ts`
 */
async function planAggregateBarrel(
  fs: IFileSystem,
  dir: string,
  input: BarrelPlanInput,
  options?: {
    readonly planned?: ReadonlySet<string>;
    readonly addModules?: readonly string[];
    readonly parseBudget?: ConfigParseBudget;
  },
): Promise<BarrelPlan> {
  // One reason per path, the first cause recorded for a path standing — the
  // same rule the check's one-finding-per-path report applies, so a path the
  // scan already refused keeps its finding's cause over the probe's plainer
  // one.
  const byPath = new Map<string, BarrelHoldReason>();
  const record = (reason: BarrelHoldReason): void => {
    if (!byPath.has(reason.path)) byPath.set(reason.path, reason);
  };
  // Refused recognition evidence of a listed module: the module stays listed,
  // so the barrel holds rather than rewriting an activation it cannot verify.
  for (const module of input.recognitionRefused)
    for (const reason of refusedUnder(input, module)) record(reason);
  // A module entry whose path cannot be verified: what the barrel would drop
  // is unknown, so it holds.
  for (const finding of input.findings) {
    if (finding.kind !== 'artifact-unreadable' || finding.reason !== 'unsafe-directory') continue;
    if (finding.path !== MODULES_DIR && !finding.path.startsWith(`${MODULES_DIR}/`)) continue;
    record({ path: finding.path, cause: 'unsafe-directory' });
  }
  for (const reason of legacyHolds(input, AGGREGATE_MODULE_BARREL)) record(reason);
  const planned = options?.planned;
  const retained =
    input.mode === 'functional'
      ? await retainedModules(
          fs,
          dir,
          input,
          planned,
          options?.parseBudget ?? createConfigParseBudget(),
          record,
        )
      : [];
  const entries = [
    ...new Set([...input.modules, ...retained, ...(options?.addModules ?? [])]),
  ].sort();
  // A barrel no project state warrants is not created: `setu sync` writes
  // nothing and prints nothing for a project with no modules and no barrel.
  if (!input.presentBarrels.has(AGGREGATE_MODULE_BARREL) && entries.length === 0)
    return { kind: 'skip' };
  for (const module of entries)
    for (const path of moduleActivationImports(input.mode, module)) {
      if (planned?.has(path) === true) continue;
      const evidence = await evidenceAt(fs, dir, joinPath(dir, path));
      if (evidence.kind === 'file') continue;
      const cause: BarrelHoldCause =
        evidence.kind === 'absent'
          ? 'missing-index'
          : evidence.reason === 'link-refused'
            ? 'outside-link'
            : evidence.reason;
      record({
        path,
        cause,
        // Whether sync restores a missing index is the same test its
        // per-module plan applies: a rewrite only when no refused path sits
        // under the module. A hold there means sync leaves the missing
        // index missing, so the hold line must promise no restore. A
        // missing `<m>.module.ts` never restores: sync's declaration edit
        // only rewrites a declaration that already exists.
        ...(cause === 'missing-index' &&
        path === `${MODULES_DIR}/${module}/index.ts` &&
        refusedUnder(input, module).length === 0
          ? { syncRestores: true }
          : {}),
      });
    }
  if (byPath.size === 0)
    return {
      kind: 'rewrite-aggregate',
      modules: entries,
      legacyModules: legacyModuleNames(input),
    };
  return { kind: 'hold', reasons: [...byPath.values()] };
}

/**
 * The functional modules a skipped (missing-export) finding names whose place
 * in the aggregate entries the rule keeps. One is kept only when the rewrite
 * cannot invent an import that fails to compile:
 *
 * - this run rewrites the module's own index (`planned`), as `setu sync` does
 *   for a CLI-marked index whose registrar export it restores in the same
 *   run; or
 * - the aggregate barrel on disk already imports the module's registrar from
 *   the module's index by value — the exact entry the rewrite renders — so
 *   leaving it out would be a drop, which the rule never does. A bare
 *   `import './m/index.ts'`, a type-only import or specifier, and an import
 *   of any other name do not count: the entry the rewrite renders would
 *   import a registrar the skipped module's index does not export.
 *
 * Anything else is not added: a skipped module is one `setu.E007` names as
 * unlistable, so an entry for it would import a registrar it does not export.
 * The barrel on disk is read through the contained reader — never a raw read,
 * which could follow a link out of the project. Its listed specifiers come
 * from the same Babel parse {@linkcode compareManagedFiles} — `setu sync`'s
 * comparator — runs on that file, so anything sync can compare, the rule can
 * read; the parse is charged to the diagnosis-wide budget like every other
 * managed-file parse. A barrel that cannot be read, parsed, or parsed within
 * the budget holds instead of guessing: whether a rewrite would drop one of
 * its entries is unknown.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root directory (absolute)
 * @param input - The diagnosis facts the rule reads
 * @param planned - Project-relative paths this run already plans to write
 * @param budget - The diagnosis-wide parser budget
 * @param record - Records one hold reason against the aggregate decision
 * @returns The retained module names, unordered (the caller sorts them)
 */
async function retainedModules(
  fs: IFileSystem,
  dir: string,
  input: BarrelPlanInput,
  planned: ReadonlySet<string> | undefined,
  budget: ConfigParseBudget,
  record: (reason: BarrelHoldReason) => void,
): Promise<readonly string[]> {
  const candidates: string[] = [];
  for (const finding of input.findings)
    if (finding.kind === 'module-skipped' && !finding.legacy)
      candidates.push(finding.path.slice(MODULES_DIR.length + 1));
  if (candidates.length === 0) return [];
  const read = await readBarrel(fs, dir, joinPath(dir, AGGREGATE_MODULE_BARREL));
  const retained: string[] = [];
  if (read.kind === 'unreadable') {
    record({ path: AGGREGATE_MODULE_BARREL, cause: read.reason });
  } else if (read.kind === 'source') {
    // Charged together with the parse or not at all, exactly as the comparator
    // charges its two inputs: a refusal leaves the budget as it was.
    if (!reserveConfigParseBytes(budget, read.source))
      record({ path: AGGREGATE_MODULE_BARREL, cause: 'too-large' });
    else {
      const parsed = parseFile(
        await loadConfigParser(),
        read.source,
        false,
        AGGREGATE_MODULE_BARREL,
      );
      if (parsed === undefined) record({ path: AGGREGATE_MODULE_BARREL, cause: 'unclassifiable' });
      else {
        // The registrar each import on disk pulls by value, keyed by its
        // module specifier. Only an import counts that the rewrite would
        // keep exactly as it is: a value import that names the module's
        // registrar from the module's index. A bare `import './m/index.ts'`
        // names no binding, a type-only import or specifier imports no
        // value, and an import of another name binds something else — none
        // of them proves the registrar the rewrite renders exists, and the
        // skipped module's index is one the E007 finding says does not
        // export it.
        const valueImports = new Map<string, Set<string>>();
        for (const statement of nodeList(parsed.program.body)) {
          if (statement.type !== 'ImportDeclaration') continue;
          if (field(statement, 'importKind') === 'type') continue;
          const specifier = stringValue(field(statement, 'source'));
          if (specifier === undefined) continue;
          for (const entry of nodeList(field(statement, 'specifiers'))) {
            if (field(entry, 'importKind') === 'type') continue;
            const imported = identifierName(field(entry, 'imported'));
            if (imported === undefined) continue;
            const names = valueImports.get(specifier);
            if (names === undefined) valueImports.set(specifier, new Set([imported]));
            else names.add(imported);
          }
        }
        for (const module of candidates)
          if (
            valueImports
              .get(`./${module}/index.ts`)
              ?.has(registerModuleSymbol(deriveNames(module))) === true
          )
            retained.push(module);
      }
    }
  }
  // An index this run rewrites (sync's restore of a CLI-marked index) keeps its
  // module listed whether or not the barrel on disk imports it — including
  // when there is no barrel yet, so the barrel sync creates lists the module it
  // repairs. A barrel that could not be read or parsed is still held above:
  // the hold wins and nothing is written.
  for (const module of candidates)
    if (!retained.includes(module) && planned?.has(`${MODULES_DIR}/${module}/index.ts`) === true)
      retained.push(module);
  return retained;
}

/**
 * The legacy module names a class-based barrel lists beside the declared ones,
 * from the scan's skipped-module findings.
 *
 * @param input - The diagnosis facts the rule reads
 * @returns The legacy module names, sorted and unique
 */
function legacyModuleNames(input: BarrelPlanInput): readonly string[] {
  const legacy: string[] = [];
  for (const finding of input.findings)
    if (finding.kind === 'module-skipped' && finding.legacy)
      legacy.push(finding.path.slice(MODULES_DIR.length + 1));
  return [...new Set(legacy)].sort();
}

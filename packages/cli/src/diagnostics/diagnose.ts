/** The read-only owner of generated-project diagnostics. @module */
import { scanPageImports, type PageImportReason } from './page-imports.ts';
import type { IFileSystem } from '@setu-ts/common';
import type { ArtifactScanAll, UnreadableArtifact } from '../utils/artifact-scanner.ts';
import { DuplicateArtifactNameError, scanArtifacts } from '../utils/artifact-scanner.ts';
import {
  CONFIG_LEXER_MAX_BYTES,
  lexImportSpecifiers,
  SOURCE_LEXER_MAX_BYTES,
} from '../utils/import-specifiers.ts';
import { normalizeRelative } from '../utils/artifact-path.ts';
import { scanModuleArtifacts, scanModules } from '../utils/module-scanner.ts';
import { generatorMode, type GeneratorMode } from '../utils/generator-mode.ts';
import { listSeamSpecs, scanSeamSpecs } from '../seams/registry.ts';
import {
  CONTROLLERS_SEAM,
  FUNCTION_CONTROLLER_ARTIFACTS,
  FUNCTIONAL_CONTROLLERS_SEAM,
} from '../seams/http.ts';
import { legacyRegistrarNotice, readLegacyHttpFiles } from '../utils/legacy-layout.ts';
import { joinPath } from '../utils/file-writer.ts';
import { diagnoseBarrels, readBarrel, type UnreadableReason } from './barrel-drift.ts';
import { moduleActive, moduleDeclarationFindings, moduleSymbol } from './modules.ts';
import {
  MODULE_INDEX_MARKER,
  registerModuleSymbol,
  renderFunctionalModuleBarrel,
  renderModuleIndex,
} from '../seams/modules.ts';
import { renderModuleBarrel } from '../schematics/module-barrel.ts';
import { exportsSymbol } from '../seams/seam-spec.ts';
import { deriveNames } from '../utils/names.ts';
import { createConfigParseBudget, parseConfigAst, type ConfigParseBudget } from './config-ast.ts';
import { compareManagedFiles, heldSeamBarrels, rewriteLosses } from './managed-files.ts';
import { workspaceMemberOf } from '../app-loader.ts';
import { memberTransportModule } from '../workspace/rewire.ts';
import { TRANSPORT_MODULE } from '../workspace/transport-module.ts';
import { findUnlistedRegistrars } from './unlisted-registrars.ts';
import {
  duplicatePluginFindings,
  installedProviderPackages,
  unregisteredPluginFindings,
  wiringFinding,
  wiringSites,
} from './wiring.ts';
import { flatArtifactFiles, projectLayout, type ProjectLayout } from '../utils/project-layout.ts';
import { composingStarter } from '../utils/starter-arms.ts';

/** Typed findings carry facts; renderers own prose and exit policy. */
export type Finding =
  | {
      readonly kind: 'plugin-unregistered';
      readonly pkg: string;
      readonly symbol: string;
      /** Set when a starter composes the app: the gated arm left unset. */
      readonly starterArm?: { readonly arm: string; readonly starter: string };
      /** Set when every call of this factory is provably discarded. */
      readonly line?: number;
    }
  | {
      readonly kind: 'plugin-registered-twice';
      readonly pkg: string;
      readonly symbol: string;
      readonly line: number;
      readonly starter: string;
      readonly arm: string;
    }
  | { readonly kind: 'module-rejected' | 'artifact-invalid'; readonly path: string }
  | {
      readonly kind: 'module-skipped';
      readonly path: string;
      readonly missing: string;
      readonly legacy: boolean;
      readonly mode: GeneratorMode;
      /** A missing index `setu sync` holds back, because a file in the module cannot be read. */
      readonly held?: true;
    }
  | {
      readonly kind: 'artifact-skipped' | 'artifact-unlisted';
      readonly path: string;
      readonly missing: readonly string[];
      readonly reason?: never;
    }
  | {
      readonly kind: 'artifact-unlisted';
      readonly path: string;
      readonly missing: readonly [];
      readonly reason: 'unlisted-registrar';
      /** The route registrars the file plainly defines, in source order; at least one. */
      readonly registrars: readonly [string, ...string[]];
    }
  | {
      readonly kind: 'manual-registration';
      readonly path: string;
      readonly symbol: string;
      readonly wiredIn: string;
    }
  | { readonly kind: 'legacy-layout'; readonly files: readonly string[] }
  | { readonly kind: 'legacy-registrar' }
  | {
      readonly kind: 'barrel-drift';
      readonly barrel: string;
      readonly unlisted: readonly string[];
      readonly stale: readonly string[];
      readonly uncalled: readonly string[];
      readonly edited?: readonly {
        readonly side: 'disk' | 'render';
        readonly line: string;
      }[];
    }
  | {
      readonly kind: 'barrel-unreadable';
      readonly barrel: string;
      readonly reason: UnreadableReason;
    }
  | {
      readonly kind: 'unwired';
      readonly barrel: string;
      readonly symbols: readonly string[];
      readonly site: string;
      readonly outcome: 'unwired' | 'unclassifiable';
      readonly starter?: string;
      readonly unusedImports?: readonly string[];
      readonly stop?: { readonly reason: string; readonly line: number; readonly offset?: number };
      readonly uncheckedProviders?: readonly string[];
    }
  | {
      readonly kind: 'module-inactive';
      readonly module: string;
      readonly symbol: string;
      readonly mode: GeneratorMode;
    }
  | {
      readonly kind: 'module-declaration-missing';
      /** The decorated artifact file, relative to the project root. */
      readonly path: string;
      readonly className: string;
      readonly property: 'providers' | 'controllers';
      /** The module declaration file the class belongs in, relative to the root. */
      readonly moduleFile: string;
    }
  | { readonly kind: 'no-config'; readonly barrels: readonly string[] }
  | {
      readonly kind: 'artifact-unreadable';
      readonly path: string;
      readonly reason: UnreadableArtifact['reason'];
    }
  | {
      readonly kind: 'config-unreadable';
      readonly path: string;
      readonly reason: UnreadableReason;
    }
  | { readonly kind: 'check-config-invalid'; readonly path: string; readonly entry: string }
  | { readonly kind: 'mixed-layout'; readonly files: readonly string[] }
  | { readonly kind: 'unresolved-import'; readonly path: string; readonly specifier: string }
  | {
      readonly kind: 'page-kernel-value-import';
      readonly path: string;
      readonly line: number;
      readonly specifier: string;
      readonly reason: PageImportReason;
      /** For a module under `src/shared/`: the page whose import reached it. */
      readonly via?: string;
    }
  | { readonly kind: 'page-unreadable'; readonly path: string }
  | {
      readonly kind: 'page-fetches-own-api';
      readonly path: string;
      readonly line: number;
      readonly target: string;
    }
  | { readonly kind: 'duplicate-name'; readonly family: string; readonly paths: readonly string[] }
  | {
      /** The brief's AGENTS.md, relative to the checked project (setu.W008). */
      readonly kind: 'agent-brief-stale';
      readonly path: string;
    }
  | { readonly kind: 'silence-unmatched'; readonly entry: string };

/**
 * A workspace member's CLI-owned transport module as `setu sync` renders it, or
 * undefined outside a workspace. An unreadable manifest reads as "not a member"
 * ({@linkcode workspaceMemberOf}), exactly as it does for `setu sync`; any other
 * failure is not swallowed, so check and sync cannot disagree about the module.
 */
async function transportModuleRender(fs: IFileSystem, dir: string): Promise<string | undefined> {
  const found = await workspaceMemberOf(fs, dir);
  return found === undefined
    ? undefined
    : (await memberTransportModule(fs, found.root, found.manifest, found.member)).contents;
}

/** Raw generator inputs plus read-only diagnostics and legacy reporting projections. */
export interface ProjectDiagnosis {
  readonly layout: ProjectLayout;
  readonly starter?: NonNullable<ReturnType<typeof composingStarter>>;
  readonly artifacts: ArtifactScanAll['artifacts'];
  readonly adopted: ArtifactScanAll['adopted'];
  readonly modules: readonly string[];
  readonly legacyModules: readonly string[];
  readonly mode: GeneratorMode;
  readonly findings: readonly Finding[];
  readonly generateFindings: readonly Finding[];
  readonly generateWiring: readonly Finding[];
  readonly moduleWiring: readonly Finding[];
  readonly moduleArtifacts: ReadonlyMap<string, ArtifactScanAll['artifacts']>;
  readonly presentBarrels: ReadonlySet<string>;
  readonly hasSeams: boolean;
  /**
   * What `setu sync` writes, by project-relative path: each CLI-owned file the
   * check compares, rendered from this scan. A module index appears only when it
   * is absent or starts with the CLI's marker line; a held family is absent.
   */
  readonly managedRenders: ReadonlyMap<string, string>;
  /**
   * For each file in {@linkcode managedRenders} that exists: what rewriting it
   * loses — statements on disk and nowhere in the render, then dropped comments.
   */
  readonly rewriteLosses: ReadonlyMap<string, readonly string[]>;
}

/** Scans a project without writing, formatting, printing or booting it. */
export async function diagnoseProject(
  fs: IFileSystem,
  dir: string,
  installed: ReadonlySet<string>,
  options?: { readonly module?: string; readonly parseBudget?: ConfigParseBudget },
): Promise<ProjectDiagnosis> {
  // Read with the barrels' bounded reader so an unreadable config (a directory,
  // a FIFO, a link to a device, over 1 MiB, no permission) stays distinct from
  // an absent one: treating it as absent would drop every wiring finding.
  const configRead = await readBarrel(fs, dir, joinPath(dir, 'setu.config.ts'));
  const config = configRead.kind === 'source' ? configRead.source : '';
  // The existing scanners own admission and hand-registration detection. Supply
  // their config reads from this bounded snapshot, including module scans, so
  // every finding in one diagnosis sees the same wiring and opens it only once.
  const configPath = joinPath(dir, 'setu.config.ts');
  const configBytes = new TextEncoder().encode(config);
  const scanFs: IFileSystem = {
    ...fs,
    stat: (path) =>
      path === configPath
        ? Promise.resolve({ isFile: true, isDirectory: false, size: configBytes.length })
        : fs.stat(path),
    readFile: (path) => (path === configPath ? Promise.resolve(configBytes) : fs.readFile(path)),
  };
  const parseBudget = options?.parseBudget ?? createConfigParseBudget();
  const configAst = await parseConfigAst(config, parseBudget);
  const mode = generatorMode(installed);
  const modules = await scanModules(fs, dir, mode);
  // Generate/add keep the placement view without index-less candidates: a module with no index
  // is a check finding, not a reason to refuse a flat generate.
  const layoutModules = {
    ...modules,
    names: modules.names.filter((module) => !modules.indexMissing.includes(module)),
  };
  const layout = await projectLayout(fs, dir, layoutModules);
  const diagnosticLayout =
    modules.indexMissing.length === 0 ? layout : await projectLayout(fs, dir, modules);
  const specs = scanSeamSpecs(installed);
  // M130: a full-stack module's request-bound service registers from its index.
  const moduleScanOptions = { moduleServices: installed.has('react-router-plugin') };
  const duplicates: Finding[] = [];
  // Two files of one family with one base name would bind one symbol twice. The
  // scan refuses rather than alias them; the diagnosis reports it as E016 and
  // carries an empty scan, so generate and sync refuse instead of writing a
  // barrel that would drop a file.
  const guarded = async (read: () => Promise<ArtifactScanAll>): Promise<ArtifactScanAll> => {
    try {
      return await read();
    } catch (cause) {
      if (!(cause instanceof DuplicateArtifactNameError)) throw cause;
      duplicates.push({ kind: 'duplicate-name', family: cause.family, paths: cause.paths });
      return { artifacts: {}, skipped: [], adopted: [], manual: [], unreadable: [] };
    }
  };
  const scan = await guarded(() =>
    options?.module === undefined
      ? scanArtifacts(scanFs, dir, specs)
      : scanModuleArtifacts(scanFs, dir, options.module, mode, moduleScanOptions),
  );
  const findings: Finding[] = [
    ...modules.rejected.map((path) => ({ kind: 'module-rejected' as const, path })),
    ...modules.indexMissing.map((module) => ({
      kind: 'module-skipped' as const,
      path: `src/modules/${module}`,
      missing: 'index.ts',
      legacy: false,
      mode,
    })),
    ...modules.skipped.map((skip) => ({
      kind: 'module-skipped' as const,
      path: skip.path,
      missing: skip.missing,
      legacy: skip.kind === 'legacy',
      mode,
    })),
  ];
  const addScan = (value: ArtifactScanAll): void => {
    for (const skip of value.skipped)
      findings.push(
        skip.invalidName === true
          ? { kind: 'artifact-invalid', path: skip.path }
          : {
              kind: skip.listingOnly === true ? 'artifact-unlisted' : 'artifact-skipped',
              path: skip.path,
              missing: skip.missing,
            },
      );
    for (const manual of value.manual) findings.push({ kind: 'manual-registration', ...manual });
    for (const unreadable of value.unreadable)
      findings.push({ kind: 'artifact-unreadable', ...unreadable });
  };
  addScan(scan);
  for (const issue of modules.unreadable ?? [])
    findings.push({ kind: 'artifact-unreadable', ...issue });
  const legacy = await readLegacyHttpFiles(fs, dir);
  if (legacy.length > 0) findings.push({ kind: 'legacy-layout', files: legacy });
  if (legacyRegistrarNotice(config).length > 0) findings.push({ kind: 'legacy-registrar' });
  // Without the widened candidate rule, a same-named controller with no index was reported to
  // generate as a missing registrar. Preserve that pre-write report, in its
  // original position, without leaking the new check-only index.ts finding.
  const legacyMissingRegistrars = new Set<string>();
  for (const module of modules.indexMissing) {
    try {
      if ((await fs.stat(joinPath(dir, `src/modules/${module}/${module}.controller.ts`))).isFile)
        legacyMissingRegistrars.add(module);
    } catch {
      // Other-controller and page-only modules were never generate candidates.
    }
  }
  // File-read failures remain check's; incomplete directory walks are also
  // reported by generate, so a skipped subfolder never disappears silently.
  const generateFindings: Finding[] = findings.flatMap((finding) => {
    if (finding.kind === 'module-skipped' && finding.missing === 'index.ts') {
      const module = finding.path.slice('src/modules/'.length);
      return legacyMissingRegistrars.has(module)
        ? [
            {
              kind: 'module-skipped' as const,
              path: finding.path,
              missing: registerModuleSymbol(deriveNames(module)),
              legacy: false,
              mode,
            },
          ]
        : [];
    }
    if (
      finding.kind === 'artifact-unreadable' &&
      !['unsafe-directory', 'depth-limit', 'unreadable-directory'].includes(finding.reason)
    )
      return [];
    return [finding];
  });
  const barrelFindings: Finding[] = [...(await diagnoseBarrels(fs, dir, specs, scan.artifacts))];
  const presentBarrels = new Set<string>();
  let hasSeams = false;
  for (const path of new Set([
    ...specs.flatMap((spec) => [spec.barrel, spec.dir]),
    'src/modules',
    'src/modules/index.ts',
  ])) {
    try {
      await fs.stat(joinPath(dir, path));
      hasSeams = true;
      presentBarrels.add(path);
    } catch {
      /* Absent seam: an ordinary fresh project. */
    }
  }
  const generateWiring: Finding[] = [];
  for (const [barrel, site] of wiringSites(installed, true)) {
    if (config === '') continue;
    const finding = wiringFinding(config, configAst, barrel, site.symbols, site.site);
    if (finding !== undefined) generateWiring.push(finding);
  }
  const wiredBarrels: string[] = [];
  for (const [barrel, site] of wiringSites(installed, false)) {
    if (!presentBarrels.has(barrel)) continue;
    wiredBarrels.push(barrel);
    if (config === '') continue;
    const finding = wiringFinding(config, configAst, barrel, site.symbols, site.site);
    if (finding !== undefined) findings.push(finding);
  }
  // A class-based module index registers the module's function controllers,
  // so a class-based config needs registerModules beside MODULES.
  if (mode === 'class-based' && config !== '' && presentBarrels.has('src/modules/index.ts')) {
    const finding = wiringFinding(
      config,
      configAst,
      'src/modules/index.ts',
      ['registerModules'],
      'registerModules',
    );
    if (finding !== undefined) findings.push(finding);
  }
  if (configRead.kind === 'unreadable')
    findings.push({ kind: 'config-unreadable', path: 'setu.config.ts', reason: configRead.reason });
  else if (config === '' && wiredBarrels.length > 0)
    findings.push({ kind: 'no-config', barrels: wiredBarrels });
  const activation = await readBarrel(fs, dir, joinPath(dir, 'src/modules/index.ts'));
  const moduleArtifacts = new Map<string, ArtifactScanAll['artifacts']>();
  const moduleWiring: Finding[] = [];
  for (const module of modules.names) {
    const symbol = moduleSymbol(module, mode);
    if (activation.kind !== 'source' || !moduleActive(activation.source, symbol, mode))
      findings.push({ kind: 'module-inactive', module, symbol, mode });
    else if (config !== '' && options?.module === module) {
      // A class-based config needs both: MODULES for the class controllers and
      // registerModules for each module's function controllers.
      const required: readonly (readonly [symbol: string, site: string])[] =
        mode === 'class-based'
          ? [
              ['MODULES', 'modules'],
              ['registerModules', 'registerModules'],
            ]
          : [['registerModules', 'registerModules']];
      for (const [symbol, site] of required) {
        const finding = wiringFinding(config, configAst, 'src/modules/index.ts', [symbol], site);
        if (finding !== undefined) moduleWiring.push(finding);
      }
    }
    // A class-based module's decorated artifacts belong in its @Module arrays;
    // a functional module registers through its index, so it has no declaration.
    // One push per finding: a crafted module can declare more unlisted classes
    // than one call's argument list can carry.
    if (mode === 'class-based')
      for (const finding of await moduleDeclarationFindings(fs, dir, module, parseBudget))
        findings.push(finding);
    const internal = await guarded(() =>
      scanModuleArtifacts(scanFs, dir, module, mode, moduleScanOptions),
    );
    if (options?.module === undefined) {
      addScan(internal);
      for (const issue of internal.unreadable)
        if (['unsafe-directory', 'depth-limit', 'unreadable-directory'].includes(issue.reason))
          generateFindings.push({ kind: 'artifact-unreadable', ...issue });
    }
    moduleArtifacts.set(module, internal.artifacts);
    const moduleDir = `src/modules/${module}`;
    // A class-based index lists only the module's function controllers; its
    // class controllers are listed by the module's own `@Module` declaration.
    const family =
      mode === 'functional'
        ? FUNCTIONAL_CONTROLLERS_SEAM
        : { ...CONTROLLERS_SEAM, schematic: FUNCTION_CONTROLLER_ARTIFACTS };
    const moduleIndex = await readBarrel(fs, dir, joinPath(dir, moduleDir, 'index.ts'));
    const marked =
      moduleIndex.kind === 'source' && moduleIndex.source.startsWith(MODULE_INDEX_MARKER);
    // An index without the CLI's marker line is the developer's file: setu sync
    // never rewrites it, so the check does not compare it either (D16).
    if (moduleIndex.kind !== 'source' || marked)
      for (const finding of await diagnoseBarrels(
        fs,
        dir,
        [{ ...family, dir: moduleDir, barrel: `${moduleDir}/index.ts` }],
        internal.artifacts,
      ))
        barrelFindings.push(finding);
  }
  const managed = new Map<string, { readonly expected: string; readonly force: boolean }>();
  const unreadableIssues = findings.flatMap((finding) =>
    finding.kind === 'artifact-unreadable' ? [finding] : [],
  );
  const held = heldSeamBarrels(specs, unreadableIssues);
  // A deleted index whose module has a file setu cannot read is not restored by
  // setu sync (below), so its finding says that file comes first.
  for (const [index, finding] of findings.entries())
    if (
      finding.kind === 'module-skipped' &&
      finding.missing === 'index.ts' &&
      unreadableIssues.some(({ path }) => path.startsWith(`${finding.path}/`))
    )
      findings[index] = { ...finding, held: true };
  for (const spec of specs) {
    if (held.has(spec.barrel)) continue;
    if (presentBarrels.has(spec.barrel) || (scan.artifacts[spec.schematic]?.length ?? 0) > 0)
      managed.set(spec.barrel, { expected: spec.renderBarrel(scan.artifacts), force: false });
  }
  const retainedModules: string[] = [];
  if (mode === 'functional')
    for (const skipped of modules.skipped) {
      if (skipped.kind !== 'missing-export') continue;
      try {
        if ((await fs.stat(joinPath(dir, `src/modules/${skipped.name}/index.ts`))).isFile)
          retainedModules.push(skipped.name);
      } catch {
        // A missing or unreadable index is not evidence that the module stays listed.
      }
    }
  const activationModules =
    mode === 'functional'
      ? [...new Set([...modules.names, ...retainedModules])].sort()
      : modules.names;
  if (
    (presentBarrels.has('src/modules/index.ts') || activationModules.length > 0) &&
    !unreadableIssues.some(
      ({ path, reason }) =>
        reason === 'unsafe-directory' &&
        (path === 'src/modules' || path.startsWith('src/modules/')),
    )
  )
    managed.set('src/modules/index.ts', {
      expected:
        mode === 'class-based'
          ? renderModuleBarrel(
              modules.names,
              modules.skipped
                .filter((module) => module.kind === 'legacy')
                .map((module) => module.name),
            )
          : renderFunctionalModuleBarrel(activationModules),
      force: false,
    });
  for (const [module, artifacts] of moduleArtifacts) {
    if (unreadableIssues.some(({ path }) => path.startsWith(`src/modules/${module}/`))) continue;
    const path = `src/modules/${module}/index.ts`;
    const read = await readBarrel(fs, dir, joinPath(dir, path));
    // An absent index is CLI-owned and restored by sync (§3.7); an index without
    // the marker line is the developer's and never rewritten (D16).
    // Class-based identity is the `.module.ts` declaration, so any admitted
    // class-based module whose index is gone gets it back too.
    if (
      read.kind === 'absent' &&
      (mode === 'class-based' || modules.indexMissing.includes(module))
    ) {
      managed.set(path, {
        expected: renderModuleIndex(mode, deriveNames(module), artifacts),
        force: false,
      });
      continue;
    }
    if (read.kind !== 'source' || !read.source.startsWith(MODULE_INDEX_MARKER)) continue;
    managed.set(path, {
      expected: renderModuleIndex(mode, deriveNames(module), artifacts),
      force: !exportsSymbol(read.source, registerModuleSymbol(deriveNames(module))),
    });
  }
  if (mode === 'functional')
    for (const skipped of modules.skipped) {
      if (skipped.kind !== 'missing-export') continue;
      const path = `src/modules/${skipped.name}/index.ts`;
      const read = await readBarrel(fs, dir, joinPath(dir, path));
      if (read.kind !== 'source' || !read.source.startsWith(MODULE_INDEX_MARKER)) continue;
      const internal = await guarded(() =>
        scanModuleArtifacts(scanFs, dir, skipped.name, mode, moduleScanOptions),
      );
      // Held back, as for a listed module: say why, since E007's hint promises
      // the rewrite and this module is in no other scan's report.
      if (internal.unreadable.length > 0) {
        for (const issue of internal.unreadable)
          findings.push({ kind: 'artifact-unreadable', ...issue });
        continue;
      }
      managed.set(path, {
        expected: renderModuleIndex(mode, deriveNames(skipped.name), internal.artifacts),
        force: true,
      });
    }
  const transport = await transportModuleRender(fs, dir);
  if (transport !== undefined) managed.set(TRANSPORT_MODULE, { expected: transport, force: false });
  const rewriteLossesByPath = new Map<string, readonly string[]>();
  for (const [barrel, { expected, force }] of managed) {
    const read = await readBarrel(fs, dir, joinPath(dir, barrel));
    if (read.kind === 'absent') continue;
    // Compared whatever else the check finds, so `setu sync` can name what a
    // rewrite loses even when the file also has set drift.
    const comparison =
      read.kind === 'source'
        ? await compareManagedFiles(read.source, expected, parseBudget)
        : undefined;
    if (comparison !== undefined) {
      const losses = rewriteLosses(comparison);
      if (losses.length > 0) rewriteLossesByPath.set(barrel, losses);
    }
    const existing = barrelFindings.find(
      (finding): finding is Extract<Finding, { kind: 'barrel-drift' }> =>
        finding.kind === 'barrel-drift' && finding.barrel === barrel,
    );
    if (
      !force &&
      existing !== undefined &&
      (existing.unlisted.length > 0 || existing.stale.length > 0 || existing.uncalled.length > 0)
    )
      continue;
    for (let i = barrelFindings.length - 1; i >= 0; i--) {
      const finding = barrelFindings[i]!;
      if (
        (finding.kind === 'barrel-drift' || finding.kind === 'barrel-unreadable') &&
        finding.barrel === barrel
      )
        barrelFindings.splice(i, 1);
    }
    if (read.kind === 'unreadable') {
      barrelFindings.push({ kind: 'barrel-unreadable', barrel, reason: read.reason });
      continue;
    }
    if (comparison === undefined || comparison.kind === 'same') continue;
    if (comparison.kind === 'unparsable') {
      barrelFindings.push({
        kind: 'barrel-unreadable',
        barrel,
        reason: comparison.reason === 'too-large' ? 'too-large' : 'unclassifiable',
      });
      continue;
    }
    barrelFindings.push({
      kind: 'barrel-drift',
      barrel,
      unlisted: [],
      stale: [],
      uncalled: [],
      edited: comparison.statements,
    });
  }
  const unlistedModules = [
    ...new Set([...modules.names, ...modules.skipped.map((module) => module.name)]),
  ];
  // Findings grow with the project's bytes, so each is pushed on its own: one
  // spread call with more than ~125,000 arguments overflows the stack.
  for (const finding of barrelFindings) findings.push(finding);
  for (const finding of await findUnlistedRegistrars(
    fs,
    dir,
    unlistedModules,
    listSeamSpecs().map((spec) => spec.suffix),
    parseBudget,
    configRead.kind === 'unreadable' ? undefined : config,
  ))
    findings.push(finding);
  if (diagnosticLayout === 'mixed') {
    const mixed: Finding = { kind: 'mixed-layout', files: await flatArtifactFiles(fs, dir) };
    findings.push(mixed);
    // Generate still refuses a genuinely mixed legacy layout, not a mixed view
    // introduced only by check's index-missing candidates.
    if (layout === 'mixed') generateFindings.push(mixed);
  }
  for (const finding of duplicates) findings.push(finding);
  for (const finding of await unresolvedImports(fs, dir, modules.names, mode, config))
    findings.push(finding);
  // M130 §3.7: a page may import kernel types and token modules only.
  const pages = await scanPageImports(fs, dir);
  for (const violation of pages.violations)
    findings.push({ kind: 'page-kernel-value-import', ...violation });
  for (const path of pages.unreadable) findings.push({ kind: 'page-unreadable', path });
  // M142 §3.12: a page writes through its action, not through the app's own /api.
  for (const call of pages.fetches) findings.push({ kind: 'page-fetches-own-api', ...call });
  const reexportedCreateApp = configAst.reexportedCreateApp;
  if (configRead.kind === 'source' && reexportedCreateApp === undefined) {
    for (const finding of duplicatePluginFindings(configAst)) findings.push(finding);
    for (const finding of unregisteredPluginFindings(configAst, installed)) findings.push(finding);
  }
  const starter = composingStarter(config);
  if (reexportedCreateApp !== undefined) {
    const uncheckedProviders = installedProviderPackages(installed);
    const collapse = (group: Finding[], always: boolean): void => {
      const wiring = group.filter((finding) => finding.kind === 'unwired');
      if (!always && wiring.length === 0) return;
      for (let i = group.length - 1; i >= 0; i--)
        if (group[i]!.kind === 'unwired') group.splice(i, 1);
      group.push({
        kind: 'unwired',
        barrel: 'setu.config.ts',
        symbols: [
          ...new Set(
            wiring.flatMap((finding) => (finding.kind === 'unwired' ? finding.symbols : [])),
          ),
        ].sort(),
        site: 'config',
        outcome: 'unclassifiable',
        stop: {
          reason: `re-exported createApp from ${reexportedCreateApp.specifier}`,
          line: reexportedCreateApp.line,
        },
        uncheckedProviders,
      });
    };
    collapse(findings, true);
    collapse(generateWiring, true);
    collapse(moduleWiring, false);
  } else if (configAst.undecidable !== undefined) {
    const isUncertain = (f: Finding): boolean =>
      f.kind === 'unwired' && f.outcome === 'unclassifiable';
    const stop = configAst.undecidable;
    // check gets ONE warning naming only what check requires. generate keeps its
    // per-barrel findings, each stamped with the stop: it prints only the barrels
    // the run generated (or the --module group), so the warning never names a
    // site the run does not touch (review fix round 2, M-a).
    const collapse = (sources: readonly Finding[][], target: Finding[]): void => {
      const uncertain = sources.flat().filter(isUncertain);
      if (uncertain.length === 0) return;
      for (const group of sources)
        for (let i = group.length - 1; i >= 0; i--) if (isUncertain(group[i]!)) group.splice(i, 1);
      target.push({
        kind: 'unwired',
        barrel: 'setu.config.ts',
        symbols: [
          ...new Set(uncertain.flatMap((f) => (f.kind === 'unwired' ? f.symbols : []))),
        ].sort(),
        site: 'config',
        outcome: 'unclassifiable',
        stop,
      });
    };
    collapse([findings], findings);
    for (const group of [generateWiring, moduleWiring])
      for (let i = 0; i < group.length; i++) {
        const finding = group[i]!;
        if (finding.kind === 'unwired' && finding.outcome === 'unclassifiable')
          group[i] = { ...finding, stop };
      }
  }
  return {
    ...(starter === undefined ? {} : { starter }),
    mode,
    layout,
    artifacts: scan.artifacts,
    adopted: scan.adopted,
    modules: modules.names,
    legacyModules: modules.skipped
      .filter((skip) => skip.kind === 'legacy')
      .map((skip) => skip.name),
    findings,
    generateFindings,
    generateWiring,
    moduleWiring,
    moduleArtifacts,
    presentBarrels,
    hasSeams,
    managedRenders: new Map([...managed].map(([path, { expected }]) => [path, expected])),
    rewriteLosses: rewriteLossesByPath,
  };
}

/**
 * Finds relative imports the CLI wrote that no longer resolve (E015): in the
 * barrels and module indexes it owns, in class-based module declarations it
 * edits, and in the config's registration lines. A moved or deleted file
 * otherwise surfaces only as a type error or a failed boot.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root
 * @param modules - The admitted modules
 * @param mode - The project's generator mode
 * @param config - The config text, empty when absent
 * @returns One finding per unresolved specifier
 */
async function unresolvedImports(
  fs: IFileSystem,
  dir: string,
  modules: readonly string[],
  mode: GeneratorMode,
  config: string,
): Promise<readonly Finding[]> {
  const files = [
    'src/controllers/index.ts',
    'src/services/index.ts',
    'src/modules/index.ts',
    ...modules.flatMap((module) => [
      `src/modules/${module}/index.ts`,
      ...(mode === 'class-based' ? [`src/modules/${module}/${module}.module.ts`] : []),
    ]),
  ];
  const findings: Finding[] = [];
  const check = async (
    path: string,
    source: string,
    only?: RegExp,
    maxBytes: number = CONFIG_LEXER_MAX_BYTES,
  ): Promise<void> => {
    const lexed = lexImportSpecifiers(source, maxBytes);
    if (lexed.kind !== 'ok') return;
    const base = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    for (const span of lexed.spans) {
      if (!span.value.startsWith('./') && !span.value.startsWith('../')) continue;
      if (only !== undefined && !only.test(span.value)) continue;
      try {
        await fs.stat(joinPath(dir, normalizeRelative(`${base}/${span.value}`)));
      } catch {
        findings.push({ kind: 'unresolved-import', path, specifier: span.value });
      }
    }
  };
  for (const path of files) {
    const read = await readBarrel(fs, dir, joinPath(dir, path));
    if (read.kind === 'source') await check(path, read.source, undefined, SOURCE_LEXER_MAX_BYTES);
  }
  // Only the registration lines: the barrels under src/ the CLI wires in.
  if (config !== '') await check('setu.config.ts', config, /^\.\/src\/.*\/index\.ts$/);
  return findings;
}

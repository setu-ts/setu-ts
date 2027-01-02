/** The read-only owner of generated-project diagnostics. @module */
import { scanPageImports, type PageImportReason } from './page-imports.ts';
import type { IFileSystem } from '@setu-ts/common';
import {
  blocksWalk,
  type ArtifactScanAll,
  type UnreadableArtifact,
} from '../utils/artifact-scanner.ts';
import { DuplicateArtifactNameError, scanArtifacts } from '../utils/artifact-scanner.ts';
import {
  CONFIG_LEXER_MAX_BYTES,
  lexImportSpecifiers,
  SOURCE_LEXER_MAX_BYTES,
} from '../utils/import-specifiers.ts';
import { normalizeRelative } from '../utils/artifact-path.ts';
import { resolveListedDirectory, type ListedCache } from '../utils/listed-path.ts';
import { memberPath } from '../utils/member-path.ts';
import { scanModuleArtifacts, scanModules } from '../utils/module-scanner.ts';
import {
  AGGREGATE_MODULE_BARREL,
  isBarrelReadReason,
  planBarrel,
  type BarrelPlanFinding,
  type BarrelPlanInput,
} from './barrel-hold.ts';
import { generatorMode, type GeneratorMode } from '../utils/generator-mode.ts';
import { listSeamSpecs, scanSeamSpecs } from '../seams/registry.ts';
import {
  CONTROLLERS_SEAM,
  FUNCTION_CONTROLLER_ARTIFACTS,
  FUNCTIONAL_CONTROLLERS_SEAM,
} from '../seams/http.ts';
import { legacyRegistrarNotice, readLegacyHttpFiles } from '../utils/legacy-layout.ts';
import { joinPath, type ICliFileSystem } from '../utils/file-writer.ts';
import { shareImportOrigins } from '../utils/import-origins.ts';
import type { MemberUnwiredFinding } from '../workspace/member-wiring.ts';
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
import {
  ConfigParseTimeoutError,
  createConfigParseBudget,
  parseConfigAst,
  type ConfigParseBudget,
  type ConfigParseTimeoutReason,
} from './config-ast.ts';
import {
  findMissingModuleRegistrar,
  findRetiredRegistrations,
  type LegacyRegistrationFinding,
} from './legacy-registrations.ts';
import { compareManagedFiles, heldSeamBarrels, rewriteLosses } from './managed-files.ts';
import { workspaceMemberOf } from '../app-loader.ts';
import { hasMessagingSeam, readMessagingHost, type MessagingHost } from './messaging-host.ts';
import { memberTransportModule } from '../workspace/rewire.ts';
import { TRANSPORT_MODULE } from '../workspace/transport-module.ts';
import { findUnlistedRegistrars } from './unlisted-registrars.ts';
import {
  readProjectSources,
  registeredInAnotherFile,
  unlistedGateways,
} from './project-sources.ts';
import { drizzleTables, type DrizzleTables } from './drizzle-tables.ts';
import { unknownRepositoryFindings } from './unknown-repository.ts';
import { workersPluginFindings } from './workers-plugins.ts';
import {
  composedElsewhere,
  duplicatePluginFindings,
  installedProviderPackages,
  registersProvider,
  unregisteredPluginFindings,
  wiringFinding,
  wiringSites,
} from './wiring.ts';
import { flatArtifactFiles, projectLayout, type ProjectLayout } from '../utils/project-layout.ts';
import { findUnlistedRouteFiles } from './route-file-unlisted.ts';
import { composingStarter, GATED_STARTER_ARMS } from '../utils/starter-arms.ts';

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
      readonly kind: 'plugin-unsupported';
      readonly symbol: string;
      readonly line: number;
      readonly reason: string;
      readonly instead: string;
    }
  | {
      readonly kind: 'gateway-unlisted';
      readonly path: string;
      readonly symbol: string;
      readonly line: number;
    }
  | {
      /** A `getRepository` call naming an entry the Drizzle table map lacks. */
      readonly kind: 'unknown-repository';
      /** The project-relative file holding the call. */
      readonly path: string;
      readonly line: number;
      /** The name the call asks for. */
      readonly name: string;
      /** Every table name the map was read to hold, sorted. */
      readonly known: readonly string[];
      /** Where the known names were read: the config's map, or the schema module's exports. */
      readonly origin: 'map' | 'schema';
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
      readonly kind: 'artifact-skipped';
      readonly path: string;
      readonly missing: readonly string[];
    }
  | {
      readonly kind: 'artifact-unlisted';
      readonly path: string;
      /** The route registrars the file plainly defines, in source order; at least one. */
      readonly registrars: readonly [string, ...string[]];
    }
  | {
      readonly kind: 'manual-registration';
      readonly path: string;
      readonly symbol: string;
      readonly wiredIn: string;
    }
  | LegacyRegistrationFinding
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
      /** `outside-link` marks a module's own index or `.module.ts` refused for a link. */
      readonly reason: UnreadableArtifact['reason'] | 'outside-link';
    }
  | {
      readonly kind: 'config-unreadable';
      readonly path: string;
      readonly reason: UnreadableReason;
    }
  | {
      readonly kind: 'config-unreadable';
      readonly path: string;
      readonly reason: ConfigParseTimeoutReason;
      readonly timedOut: true;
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
  | {
      readonly kind: 'page-unreadable';
      readonly path: string;
      readonly reason?: ConfigParseTimeoutReason;
    }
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
  | MemberUnwiredFinding
  | { readonly kind: 'route-file-unlisted'; readonly path: string }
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
  /** Modules kept listed because refused evidence leaves their activation unknown. */
  readonly recognitionRefused: readonly string[];
  readonly legacyModules: readonly string[];
  readonly mode: GeneratorMode;
  readonly findings: readonly Finding[];
  readonly generateFindings: readonly Finding[];
  readonly generateWiring: readonly Finding[];
  readonly moduleWiring: readonly Finding[];
  readonly moduleArtifacts: ReadonlyMap<string, ArtifactScanAll['artifacts']>;
  readonly presentBarrels: ReadonlySet<string>;
  readonly hasSeams: boolean;
  /** Whether the project has messaging, and whether the CLI owns its barrel. */
  readonly messaging: MessagingHost;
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

/**
 * Answers a bounded regular-file read from an in-memory snapshot, refusing it
 * when the snapshot is larger than the bound. A config re-encoded from invalid
 * UTF-8 can grow past the bytes on disk, so this can refuse a snapshot whose
 * file the real reader would accept.
 *
 * @param bytes - The snapshot
 * @param path - The path the caller asked for, named in the refusal
 * @param maxBytes - The caller's bound
 * @returns The snapshot, or a rejection when it exceeds the bound
 */
export function readSnapshot(
  bytes: Uint8Array,
  path: string,
  maxBytes: number,
): Promise<Uint8Array> {
  return bytes.length > maxBytes
    ? Promise.reject(new Error(`${path}: expected a regular file at most ${maxBytes} bytes`))
    : Promise.resolve(bytes);
}

/** Scans a project without writing, formatting, printing or booting it. */
export async function diagnoseProject(
  fs: ICliFileSystem,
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
  // The import walk opens a followed file at the path `realPath` answers, so a chain that
  // reaches the config through a linked project root is answered from the snapshot too.
  const realConfigPath =
    fs.realPath === undefined ? undefined : await fs.realPath(configPath).catch(() => undefined);
  const isConfig = (path: string): boolean => path === configPath || path === realConfigPath;
  const readRegularFile = fs.readRegularFile;
  const scanFs: ICliFileSystem = {
    ...fs,
    stat: (path) =>
      path === configPath
        ? Promise.resolve({ isFile: true, isDirectory: false, size: configBytes.length })
        : fs.stat(path),
    readFile: (path) => (path === configPath ? Promise.resolve(configBytes) : fs.readFile(path)),
    ...(readRegularFile === undefined
      ? {}
      : {
          readRegularFile: (path: string, maxBytes: number) =>
            isConfig(path)
              ? readSnapshot(configBytes, path, maxBytes)
              : readRegularFile.call(fs, path, maxBytes),
        }),
  };
  // Every scan of this diagnosis goes through this one view, so the module rule follows the
  // config's imports once instead of once per module scan.
  shareImportOrigins(scanFs);
  const parseBudget = options?.parseBudget ?? createConfigParseBudget();
  const configAst = await parseConfigAst(config, parseBudget);
  const configTimeout = configAst.undecidable?.timeout;
  const timeouts = new Map<string, ConfigParseTimeoutReason>();
  if (configTimeout !== undefined) timeouts.set('setu.config.ts', configTimeout);
  const recordTimeout = (cause: unknown): readonly [] => {
    if (!(cause instanceof ConfigParseTimeoutError) || cause.path === undefined) throw cause;
    if (!timeouts.has(cause.path)) timeouts.set(cause.path, cause.reason);
    return [];
  };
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
  const messaging = await readMessagingHost(
    fs,
    dir,
    installed,
    configRead.kind === 'unreadable' ? undefined : configAst,
  );
  // A `src/messaging/index.ts` without the CLI's marker line is the project's own:
  // it is neither compared nor called unwired, and nothing beside it is scanned.
  const messagingSeam = hasMessagingSeam(messaging);
  const specs = scanSeamSpecs(installed, messagingSeam);
  // M130: a full-stack module's request-bound service registers from its index.
  const moduleScanOptions = { moduleServices: installed.has('react-router-plugin') };
  const duplicates: Finding[] = [];
  // Two files of one family with one base name would bind one symbol twice. The
  // scan refuses rather than alias them; the diagnosis reports it as E016 and
  // carries an empty scan, so generate and sync refuse instead of writing a
  // barrel that would drop a file.
  const emptyScan: ArtifactScanAll = {
    artifacts: {},
    skipped: [],
    adopted: [],
    manual: [],
    unreadable: [],
  };
  let wiringReadable = configTimeout === undefined;
  const guarded = async (read: () => Promise<ArtifactScanAll>): Promise<ArtifactScanAll> => {
    if (!wiringReadable) return emptyScan;
    try {
      return await read();
    } catch (cause) {
      if (cause instanceof DuplicateArtifactNameError)
        duplicates.push({ kind: 'duplicate-name', family: cause.family, paths: cause.paths });
      else {
        recordTimeout(cause);
        wiringReadable = false;
      }
      return emptyScan;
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
              kind: 'artifact-skipped',
              path: skip.path,
              missing: skip.missing,
            },
      );
    for (const manual of value.manual) findings.push({ kind: 'manual-registration', ...manual });
    for (const unreadable of value.unreadable) pushUnreadable(unreadable);
  };
  // One E013 per unreadable path: the module scan's refusal of a linked index
  // or `.module.ts` and a family walk's refusal of the same link are one fact,
  // so the first reason reported for a path stands and no path is named twice.
  const reportedUnreadable = new Set<string>();
  const pushUnreadable = (issue: {
    readonly path: string;
    readonly reason: UnreadableArtifact['reason'] | 'outside-link';
  }): void => {
    if (reportedUnreadable.has(issue.path)) return;
    reportedUnreadable.add(issue.path);
    findings.push({ kind: 'artifact-unreadable', ...issue });
  };
  // Module scan refusals first, so a module file a link places outside keeps
  // its `outside-link` reason when the module's own family walk refuses the
  // same link with the walk's neutral one.
  for (const issue of modules.unreadable ?? []) pushUnreadable(issue);
  addScan(scan);
  const legacy = await readLegacyHttpFiles(fs, dir);
  if (legacy.length > 0) findings.push({ kind: 'legacy-layout', files: legacy });
  if (configTimeout === undefined && legacyRegistrarNotice(config).length > 0)
    findings.push({ kind: 'legacy-registrar' });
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
  // File-read failures remain check's; incomplete directory walks and refused
  // links are also reported by generate, so a skipped subfolder or a linked
  // artifact never disappears silently behind a barrel rewrite.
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
    if (finding.kind === 'artifact-unreadable' && !blocksWalk(finding.reason)) return [];
    return [finding];
  });
  // Paths generate already reports, so the per-module scans below never print
  // the same refused link twice (once from the module scan, once from theirs).
  const generateUnreadable = new Set(
    generateFindings.flatMap((finding) =>
      finding.kind === 'artifact-unreadable' ? [finding.path] : [],
    ),
  );
  const barrelFindings: Finding[] = wiringReadable
    ? [...(await diagnoseBarrels(fs, dir, specs, scan.artifacts))]
    : [];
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
  for (const [barrel, site] of wiringSites(installed, true, messagingSeam)) {
    if (config === '' || configTimeout !== undefined) continue;
    const finding = wiringFinding(config, configAst, barrel, site.symbols, site.site);
    if (finding !== undefined) generateWiring.push(finding);
  }
  const wiredBarrels: string[] = [];
  for (const [barrel, site] of wiringSites(installed, false, messagingSeam)) {
    if (!presentBarrels.has(barrel)) continue;
    wiredBarrels.push(barrel);
    if (config === '' || configTimeout !== undefined) continue;
    const finding = wiringFinding(config, configAst, barrel, site.symbols, site.site);
    if (finding !== undefined) findings.push(finding);
  }
  // A class-based module index registers the module's function controllers,
  // so a class-based config needs registerModules beside MODULES.
  if (
    mode === 'class-based' &&
    configTimeout === undefined &&
    config !== '' &&
    presentBarrels.has('src/modules/index.ts')
  ) {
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
    else if (wiringReadable && config !== '' && options?.module === module) {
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
      for (const finding of await moduleDeclarationFindings(
        fs,
        dir,
        module,
        parseBudget,
        undefined,
        recordTimeout,
      ).catch(recordTimeout))
        findings.push(finding);
    const internal = await guarded(() =>
      scanModuleArtifacts(scanFs, dir, module, mode, moduleScanOptions),
    );
    if (options?.module === undefined) {
      addScan(internal);
      for (const issue of internal.unreadable) {
        if (!blocksWalk(issue.reason)) continue;
        if (generateUnreadable.has(issue.path)) continue;
        generateUnreadable.add(issue.path);
        generateFindings.push({ kind: 'artifact-unreadable', ...issue });
      }
    }
    if (!wiringReadable) continue;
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
    // never rewrites it, so the check does not compare it either (D16). An
    // index the module scan refused for a link is already one E013 naming the
    // link; a barrel finding here would say restore-and-sync, which cannot fix
    // a link, and the dedup below would drop the E013 in its favour.
    if (
      (moduleIndex.kind !== 'source' || marked) &&
      !reportedUnreadable.has(`${moduleDir}/index.ts`)
    )
      for (const finding of await diagnoseBarrels(
        fs,
        dir,
        [{ ...family, dir: moduleDir, barrel: `${moduleDir}/index.ts` }],
        internal.artifacts,
      ))
        barrelFindings.push(finding);
  }
  const managed = new Map<string, { readonly expected: string; readonly force: boolean }>();
  // One input for every barrel decision below, over the live findings array:
  // a per-module scan that reports a refusal after this point is still seen by
  // the later calls, so every hold reads the same facts.
  const barrelInput: BarrelPlanInput = {
    mode,
    modules: modules.names,
    recognitionRefused: modules.recognitionRefused ?? [],
    get findings(): readonly BarrelPlanFinding[] {
      return findings.filter((finding): finding is BarrelPlanFinding =>
        BARREL_PLAN_FINDINGS.has(finding.kind),
      );
    },
    moduleArtifacts,
    presentBarrels,
  };
  const unreadableIssues = findings.flatMap((finding) =>
    finding.kind === 'artifact-unreadable' ? [finding] : [],
  );
  // Leftovers of an earlier layout come before every barrel decision: a rewrite
  // would drop a registration that still works, or import one that is not there.
  // A module index without the CLI's marker is never rewritten, so what it
  // registers is safe there.
  const legacyRegistrations: LegacyRegistrationFinding[] = [];
  for (const barrel of new Set(specs.map((spec) => spec.barrel))) {
    const retired = await findRetiredRegistrations(fs, dir, barrel);
    if (retired !== undefined) legacyRegistrations.push(retired);
  }
  for (const module of new Set([
    ...modules.names,
    ...modules.skipped.map((skipped) => skipped.name),
  ])) {
    const missing =
      mode === 'class-based' && modules.names.includes(module)
        ? await findMissingModuleRegistrar(fs, dir, module)
        : undefined;
    if (missing !== undefined) legacyRegistrations.push(missing);
    const index = `src/modules/${module}/index.ts`;
    const read = await readBarrel(fs, dir, joinPath(dir, index));
    if (
      missing === undefined &&
      !(read.kind === 'source' && read.source.startsWith(MODULE_INDEX_MARKER))
    )
      continue;
    const retired = await findRetiredRegistrations(fs, dir, index);
    if (retired !== undefined) legacyRegistrations.push(retired);
  }
  for (const finding of legacyRegistrations) findings.push(finding);
  const held = new Set([
    ...heldSeamBarrels(specs, unreadableIssues),
    ...legacyRegistrations.map((finding) => finding.path),
  ]);
  // A deleted index whose module has a file setu cannot read is not restored by
  // setu sync (below), so its finding says that file comes first.
  for (const [index, finding] of findings.entries())
    if (
      finding.kind === 'module-skipped' &&
      finding.missing === 'index.ts' &&
      unreadableIssues.some(({ path }) => path.startsWith(`${finding.path}/`))
    )
      findings[index] = { ...finding, held: true };
  for (const spec of wiringReadable ? specs : []) {
    if (held.has(spec.barrel)) continue;
    if (presentBarrels.has(spec.barrel) || (scan.artifacts[spec.schematic]?.length ?? 0) > 0)
      managed.set(spec.barrel, { expected: spec.renderBarrel(scan.artifacts), force: false });
  }
  // The per-module index plans come first, so the aggregate barrel below can
  // tell an index this run writes from one it does not. Each decides through
  // the shared hold rule: a path under the module that cannot be read holds
  // its index back, since the rewrite could drop a registrar it hides.
  for (const [module, artifacts] of moduleArtifacts) {
    if (!wiringReadable) break;
    const path = `src/modules/${module}/index.ts`;
    if ((await planBarrel(fs, dir, barrelInput, path)).kind !== 'rewrite-index') continue;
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
  if (wiringReadable && mode === 'functional')
    for (const skipped of modules.skipped) {
      if (skipped.kind !== 'missing-export') continue;
      const path = `src/modules/${skipped.name}/index.ts`;
      const read = await readBarrel(fs, dir, joinPath(dir, path));
      if (read.kind !== 'source' || !read.source.startsWith(MODULE_INDEX_MARKER)) continue;
      const internal = await guarded(() =>
        scanModuleArtifacts(scanFs, dir, skipped.name, mode, moduleScanOptions),
      );
      // Held back, as for a listed module: say why, since E007's hint promises
      // the rewrite and this module is in no other scan's report. The refusal
      // is pushed before the hold is decided, so the shared rule sees it.
      for (const issue of internal.unreadable) pushUnreadable(issue);
      if (!wiringReadable) break;
      if ((await planBarrel(fs, dir, barrelInput, path)).kind !== 'rewrite-index') continue;
      managed.set(path, {
        expected: renderModuleIndex(mode, deriveNames(skipped.name), internal.artifacts),
        force: true,
      });
    }
  // The aggregate barrel decides through the shared hold rule too: the entries
  // are the modules `setu sync` would keep — the admitted ones plus the
  // functional indexes it restores — and a hold leaves it out of the plan, so
  // `setu sync` leaves the file byte-for-byte unchanged.
  const aggregatePlan = wiringReadable
    ? await planBarrel(fs, dir, barrelInput, AGGREGATE_MODULE_BARREL, {
        planned: new Set(managed.keys()),
        parseBudget,
      }).catch((cause: unknown) => {
        recordTimeout(cause);
      })
    : undefined;

  if (aggregatePlan?.kind === 'rewrite-aggregate')
    managed.set('src/modules/index.ts', {
      expected:
        mode === 'class-based'
          ? renderModuleBarrel(aggregatePlan.modules, aggregatePlan.legacyModules)
          : renderFunctionalModuleBarrel(aggregatePlan.modules),
      force: false,
    });
  if (aggregatePlan?.kind === 'hold')
    for (const reason of aggregatePlan.reasons)
      if (reason.path === AGGREGATE_MODULE_BARREL && isBarrelReadReason(reason.cause)) {
        // The hold is against the barrel's own bytes — the read or parse the
        // rewrite could not do. The same `barrel-unreadable` finding the
        // managed loop pushes for a barrel it cannot read names it, so the
        // hold never hides the barrel's own setu.E004 behind a skipped
        // module's setu.E007.
        barrelFindings.push({
          kind: 'barrel-unreadable',
          barrel: AGGREGATE_MODULE_BARREL,
          reason: reason.cause,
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
        ? await compareManagedFiles(read.source, expected, parseBudget, barrel).catch(
            (cause: unknown) => {
              recordTimeout(cause);
            },
          )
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
    configRead.kind === 'unreadable' || configTimeout !== undefined ? undefined : config,
  ).catch(recordTimeout))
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
  const pageTimeouts = new Map<string, ConfigParseTimeoutReason>();
  const pages = await scanPageImports(
    fs,
    dir,
    (path, reason) => void pageTimeouts.set(path, reason),
  );
  for (const violation of pages.violations)
    findings.push({ kind: 'page-kernel-value-import', ...violation });
  for (const path of pages.unreadable) {
    const reason = pageTimeouts.get(path);
    findings.push({ kind: 'page-unreadable', path, ...(reason === undefined ? {} : { reason }) });
  }
  // M142 §3.12: a page writes through its action, not through the app's own /api.
  for (const call of pages.fetches) findings.push({ kind: 'page-fetches-own-api', ...call });
  for (const path of await findUnlistedRouteFiles(fs, dir, parseBudget).catch(recordTimeout))
    findings.push({ kind: 'route-file-unlisted', path });
  const elsewhere = composedElsewhere(configAst);
  if (configRead.kind === 'source') {
    for (const finding of duplicatePluginFindings(configAst)) findings.push(finding);
    for (const finding of workersPluginFindings(configAst)) findings.push(finding);
    const unregistered = unregisteredPluginFindings(configAst, installed);
    // The repository check asks for the sources only when the configuration
    // alone answers its one database registration's table map; the other two
    // checks name their own conditions, and one walk serves all three.
    let tables: DrizzleTables = { kind: 'unknown' };
    if (elsewhere === undefined)
      tables = await drizzleTables(config, configAst, parseBudget).catch((cause: unknown) => {
        recordTimeout(cause);
        return { kind: 'unknown' } as const;
      });
    if (
      tables.kind === 'map' ||
      tables.kind === 'schema' ||
      unregistered.length > 0 ||
      mode === 'class-based'
    ) {
      const sources = await readProjectSources(fs, dir);
      for (const finding of unregistered)
        if (!(await registeredInAnotherFile(finding, sources, parseBudget))) findings.push(finding);
      if (mode === 'class-based')
        for (const finding of await unlistedGateways(sources, config, parseBudget).catch(
          recordTimeout,
        ))
          findings.push(finding);
      for (const finding of await unknownRepositoryFindings(tables, sources, parseBudget).catch(
        recordTimeout,
      ))
        findings.push(finding);
    }
  }
  for (const [path, reason] of timeouts)
    if (!pageTimeouts.has(path))
      findings.push({ kind: 'config-unreadable', path, reason, timedOut: true });
  const starter = configTimeout === undefined ? composingStarter(config) : undefined;
  if (elsewhere !== undefined) {
    // What this file registers itself, and what a starter used here registers, an
    // optional arm when a call of the starter itself sets it or hides it. The rest
    // may be registered over there.
    // Without such a call, a plugin the starter always registers counts as registered.
    const unsetArm = (pkg: string): boolean =>
      (GATED_STARTER_ARMS.has(pkg) || configAst.starterCalls.length > 0) &&
      configAst.starterCalls.every((call) => {
        const state = call.arms.get(pkg)?.state;
        return GATED_STARTER_ARMS.has(pkg)
          ? state !== 'set' && state !== 'unknown'
          : state === 'off';
      });
    const registeredHere = (pkg: string): boolean =>
      registersProvider(configAst, pkg) ||
      (configAst.starterOwnedPackages.has(pkg) && !unsetArm(pkg));
    const uncheckedProviders = installedProviderPackages(installed).filter(
      (name) => elsewhere.whole || !registeredHere(name.slice('@setu-ts/'.length)),
    );
    const collapse = (group: Finding[], always: boolean): void => {
      const wiring = group.filter((finding) => finding.kind === 'unwired');
      // Nothing the other module could hide: the file itself answers every question.
      const hidden = always && (elsewhere.whole || uncheckedProviders.length > 0);
      if (!hidden && wiring.length === 0) return;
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
        stop: { reason: elsewhere.reason, line: elsewhere.line },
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
  // One finding per CLI-owned barrel linked outside the project: the walk's
  // refusal of the barrel file and diagnoseBarrels' refusal of the read report
  // the same path, and E004 is the finding that says what to do about it. The
  // holds and managed decisions above ran on the unfiltered list, so `setu
  // sync` still leaves such a barrel alone; only the duplicate E013 goes. If
  // no E004 exists for the path, the E013 stays — an unreadable path is never
  // reported by nothing.
  const unreadableBarrels = new Set(
    findings.flatMap((finding) => (finding.kind === 'barrel-unreadable' ? [finding.barrel] : [])),
  );
  const reportedFindings: Finding[] = findings.filter(
    (finding) => !(finding.kind === 'artifact-unreadable' && unreadableBarrels.has(finding.path)),
  );
  // A leftover's own finding carries the only remedy that keeps the routes, so
  // the ones that would send the reader to `setu sync` for the same file go.
  const leftoverFiles = new Set(
    legacyRegistrations.flatMap((finding) => [
      finding.path,
      ...(finding.kind === 'retired-suffix' ? finding.files : []),
    ]),
  );
  for (let i = reportedFindings.length - 1; i >= 0; i--) {
    const finding = reportedFindings[i]!;
    const file =
      finding.kind === 'barrel-drift'
        ? finding.barrel
        : finding.kind === 'module-inactive'
          ? `src/modules/${finding.module}/index.ts`
          : finding.kind === 'artifact-unlisted'
            ? finding.path
            : undefined;
    if (file !== undefined && leftoverFiles.has(file)) reportedFindings.splice(i, 1);
  }
  return {
    ...(starter === undefined ? {} : { starter }),
    mode,
    layout,
    artifacts: scan.artifacts,
    adopted: scan.adopted,
    modules: modules.names,
    recognitionRefused: modules.recognitionRefused ?? [],
    legacyModules: modules.skipped
      .filter((skip) => skip.kind === 'legacy')
      .map((skip) => skip.name),
    findings: reportedFindings,
    generateFindings,
    generateWiring,
    moduleWiring,
    moduleArtifacts,
    presentBarrels,
    hasSeams,
    messaging,
    managedRenders: new Map([...managed].map(([path, { expected }]) => [path, expected])),
    rewriteLosses: rewriteLossesByPath,
  };
}

/** The finding kinds {@linkcode planBarrel} decides with. */
const BARREL_PLAN_FINDINGS: ReadonlySet<Finding['kind']> = new Set<BarrelPlanFinding['kind']>([
  'artifact-unreadable',
  'module-skipped',
  'retired-suffix',
  'module-registrar-missing',
]);

/**
 * The barrel-plan input a finished diagnosis projects: the same facts the
 * shared hold rule reads, typed for it. `findings` is a filtered snapshot — a
 * finished diagnosis reports nothing later.
 *
 * @param diagnosis - The project's diagnosis
 * @returns The input {@linkcode planBarrel} decides through
 */
export function barrelPlanInput(diagnosis: ProjectDiagnosis): BarrelPlanInput {
  return {
    mode: diagnosis.mode,
    modules: diagnosis.modules,
    recognitionRefused: diagnosis.recognitionRefused,
    findings: diagnosis.findings.filter((finding): finding is BarrelPlanFinding =>
      BARREL_PLAN_FINDINGS.has(finding.kind),
    ),
    moduleArtifacts: diagnosis.moduleArtifacts,
    presentBarrels: diagnosis.presentBarrels,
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
  // E015 answers only from barrels and config text it has read. Without
  // realPath the containment check inside `readBarrel` refuses every existing
  // file before it is opened, so no barrel source can ever reach the checks
  // below: the whole scan is skipped rather than half-answered, and the
  // E004s the reads report already say what to fix.
  const realPath = fs.realPath?.bind(fs);
  if (realPath === undefined) return findings;
  // E015 must not tell a pull request whether a path outside the project
  // exists, so a relative specifier is answered only through the real paths of
  // the project and src/, resolved at most once per call: if either cannot be
  // resolved, or src/ sits outside the project, every specifier is reported
  // without probing — the same answer a missing file would get.
  let verified: Promise<string | null> | undefined;
  // One cache for the whole call: every barrel, index and registration import
  // shares each directory's listing and verified state, so a family reached by
  // many imports is walked once.
  const listedDirectories: ListedCache = new Map();
  const srcReal = (canonicalize: NonNullable<IFileSystem['realPath']>): Promise<string | null> =>
    (verified ??= (async () => {
      // `realPath` answers in native form (`C:\proj\src` on Windows), so both
      // sides of every comparison are normalized to `/` separators first.
      let projectReal: string;
      try {
        projectReal = memberPath(await canonicalize(dir));
      } catch {
        return null;
      }
      let real: string;
      try {
        real = memberPath(await canonicalize(joinPath(dir, 'src')));
      } catch {
        return null;
      }
      return real === projectReal || real.startsWith(`${projectReal}/`) ? real : null;
    })());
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
      // Dot segments or a `?query` suffix can carry the raw specifier past a
      // lexical prefix check, so only the normalized path is resolved: one
      // that leaves src/ is reported without any filesystem call, and no
      // probe ever learns whether a path outside the project exists.
      const normalized = normalizeRelative(`${base}/${span.value}`);
      if (normalized !== 'src' && !normalized.startsWith('src/')) {
        findings.push({ kind: 'unresolved-import', path, specifier: span.value });
        continue;
      }
      const srcRoot = await srcReal(realPath);
      if (srcRoot === null) {
        findings.push({ kind: 'unresolved-import', path, specifier: span.value });
        continue;
      }
      // `src` itself is the verified root: nothing below it to resolve.
      if (normalized === 'src') continue;
      // The path sits under src/ lexically, so it is resolved through names
      // its verified directories list (the walk shared with the E017 shared
      // scan): the final name must be listed, and its real path must stay
      // inside src/. A refusal there is a link leaving src/ or an unreadable
      // path; either way the specifier is reported, so the answer never
      // depends on whether a target outside the project exists.
      const walked = await resolveListedDirectory(
        fs,
        dir,
        'src',
        srcRoot,
        realPath,
        normalized,
        listedDirectories,
      );
      const stem = normalized.slice(normalized.lastIndexOf('/') + 1);
      if (walked.kind !== 'ok' || !walked.listed.includes(stem)) {
        findings.push({ kind: 'unresolved-import', path, specifier: span.value });
        continue;
      }
      let real: string;
      try {
        real = memberPath(await realPath(joinPath(dir, `${walked.dir}/${stem}`)));
      } catch {
        // The name is listed in a verified directory, so a refusal here is a
        // dangling link or an unreadable path: reported, never passed.
        findings.push({ kind: 'unresolved-import', path, specifier: span.value });
        continue;
      }
      // Equality means the listed name links back at src/ itself: contained,
      // and an existing directory today's stat accepted, so not reported.
      if (real !== srcRoot && !real.startsWith(`${srcRoot}/`)) {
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

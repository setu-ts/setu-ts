/**
 * Discovery of the generated artifacts already present in a target project.
 *
 * Each wired schematic renders a barrel listing every artifact of its family, and a
 * schematic is a pure function that performs no I/O. So the read happens here, at the
 * command layer, and the result is handed in through `SchematicOptions.artifacts` —
 * the same route `plugin-detector.ts` takes for the detected plugin set and
 * `module-scanner.ts` takes for domain modules.
 *
 * @module
 */

import type { IFileSystem } from '@setu-ts/common';

import type { SeamArtifacts, SeamSpec } from '../seams/seam-spec.ts';
import { exportsSymbol } from '../seams/seam-spec.ts';
import { escapeName, hasControlCharacter, isKebabIdentifier } from './names.ts';
import { joinPath, MAX_EXISTING_FILE_BYTES, readTextOrEmpty } from './file-writer.ts';
import { isMissingPath } from './filesystem-errors.ts';
import { artifactNames } from './artifact-path.ts';
import { walkArtifactFiles, type IUnreadableDirectory } from './artifact-walk.ts';
import type { UnreadableReason } from '../diagnostics/barrel-drift.ts';
import {
  loadConfigParser,
  parseFile,
  type ConfigParser,
  type ConfigParserLoader,
  type ParsedFile,
} from '../diagnostics/config-ast.ts';
import {
  registersIn,
  registrationFacts,
  type RegistrationFacts,
} from '../diagnostics/hand-registration.ts';
import { importOrigins } from './import-origins.ts';

/**
 * A file the barrel is claiming that the CLI did not generate.
 *
 * The seam scanner admits any file matching a family's suffix and exports, so a
 * hand-written `src/controllers/admin.controller.ts` becomes the CLI's on the next
 * unrelated `setu generate`. That was survivable while a duplicate route merely
 * overwrote; since M68 refuses one, an adopted file that is ALSO wired by hand stops
 * the application booting, and the error names the developer's file rather than the
 * barrel that changed (register rows X4-4 and F2).
 *
 * Adoption itself is not refused — it is usually what the developer wants — so it is
 * REPORTED, once, at the moment it happens: only into a barrel that registers
 * something ({@linkcode SeamSpec.exports} non-empty, the same rule as
 * {@linkcode ManuallyWiredArtifact}), and by `setu generate` only when that barrel is
 * one the command writes. Membership in the existing barrel is the
 * signal: a file the barrel already names was claimed on some earlier run and is not
 * news. That needs no marker in the artifact, which matters because no artifact the
 * CLI has ever emitted carries one; requiring a marker would un-wire every artifact
 * in every existing project.
 */
export interface AdoptedArtifact {
  /** The artifact's path, relative to the project root. */
  readonly path: string;
  /** The barrel that is claiming it, relative to the project root. */
  readonly barrel: string;
}

/**
 * A candidate the scan left out because the project already registers it by hand.
 *
 * The precise detector for the case that breaks the boot. `setu.config.ts` is the one
 * wiring home the CLI's own architecture defines (M34b), and a GENERATED artifact's
 * symbol never appears there — a registration barrel exports an AGGREGATE
 * (`registerGeneratedRoutes`, `GENERATED_PLUGINS`, …), never the per-artifact symbol —
 * so a match means a hand registration and nothing else. The same holds for a value the
 * config imports from the artifact's own file under one of its registered symbols, as its
 * default export or as a namespace (`WiringFacts.usesFile`), whatever the local name.
 *
 * That reasoning holds only for a barrel that IS a registration site, which is why the
 * check is gated on {@linkcode SeamSpec.exports} being non-empty. The functional
 * services barrel is the one seam with no exports, because it re-exports each service
 * for convenience and registers nothing — and its own header tells the developer to
 * `import { describeThing } from './src/services/index.ts'`. Reading that import as a
 * hand registration dropped the service from the barrel, so the import the CLI itself
 * documented stopped resolving and the project failed to compile, from a command that
 * reported success.
 */
export interface ManuallyWiredArtifact {
  /** The artifact's path, relative to the project root. */
  readonly path: string;
  /**
   * The symbol found already registered, or, when only the import of the artifact's file
   * matched, its first registered symbol.
   */
  readonly symbol: string;
  /** The file the hand registration was found in, relative to the project root. */
  readonly wiredIn: string;
}

/** The project's own wiring module, read once per scan. */
export interface ProjectWiring {
  /** Path relative to the project root, for the report. */
  readonly path: string;
  /** The module's source text. */
  readonly source: string;
}

/**
 * The project's wiring module with its parsed hand-registration facts.
 *
 * Built once by {@linkcode wiringFacts}, so a scan across many families and a
 * module scan across many modules parse the same config once.
 */
export interface WiringFacts {
  /** Path relative to the project root, for the report. */
  readonly path: string;
  /**
   * Applies the fail-safe hand-registration rule to one artifact symbol.
   *
   * @param symbol - The artifact's exported symbol
   * @returns True when the wiring may register it by hand
   */
  registers(symbol: string): boolean;
  /**
   * Reports whether a used config value binding reaches the artifact's own
   * module as a namespace, as `default`, or under one of the artifact's
   * registered symbols, directly or through re-exports.
   *
   * @param path - The artifact's path relative to the project root
   * @param symbols - The symbols the barrel would import from the artifact
   * @returns True when the module rule counts the artifact as hand-registered
   */
  usesFile(path: string, symbols: readonly string[]): boolean;
}

/** One candidate the scan rejected, and what it was missing. */
export interface SkippedArtifact {
  /** The path, relative to the project root. */
  readonly path: string;
  /** The symbols the barrel would have imported but the module does not export. */
  readonly missing: readonly string[];
  /** The base name cannot safely enter an import or identifier. */
  readonly invalidName?: true;
}

/**
 * A candidate whose contents could not be read, so its exports are unknown.
 *
 * Kept apart from {@linkcode SkippedArtifact}: the file may be a perfectly good
 * artifact, so `setu generate` leaves it out of the barrel as before, while
 * `setu check` reports it and `setu sync` refuses to rewrite its barrel — dropping
 * an import it cannot verify is not a repair (M118 audit F7).
 */
export interface UnreadableArtifact {
  /** The path, relative to the project root. */
  readonly path: string;
  /** Why it could not be read. */
  readonly reason: UnreadableReason | IUnreadableDirectory['reason'];
}

/**
 * The unreadable reasons {@linkcode blocksWalk} accepts: one list, so the type
 * and the predicate cannot drift apart.
 */
const WALK_BLOCKING_REASONS = [
  'unsafe-directory',
  'depth-limit',
  'unreadable-directory',
  'link-refused',
  'unsafe-name',
  'outside-link',
] as const;

/** One of the unreadable reasons {@linkcode blocksWalk} accepts. */
export type WalkBlockingReason = (typeof WALK_BLOCKING_REASONS)[number];

/**
 * Whether an unreadable reason marks a path no walk can verify — a link, an
 * unreadable or unsafe directory, an unsafe name, or an outside link — or one
 * held out by policy past the scan's depth limit, as opposed to a content
 * refusal (`not-a-file`, `too-large`, `unclassifiable`) or a `symbolic-link`
 * file, which only the readers refuse. The rule `setu generate` reports by:
 * it prints only the walk-blocking reasons per module family, while
 * `setu check` reports every reason and `setu sync` holds a module out of
 * declaration relocation for every reason.
 *
 * @param reason - Why a path could not be read
 * @returns Whether the reason blocks a walk
 * @since 0.14.1
 */
export function blocksWalk(
  reason: UnreadableArtifact['reason'] | 'outside-link',
): reason is WalkBlockingReason {
  return (WALK_BLOCKING_REASONS as readonly string[]).includes(reason);
}

/** One family's scan result. */
export interface ArtifactScan {
  /** The admitted artifact names, sorted. */
  readonly names: readonly string[];
  /** Paths admitted by the family's alternative export shape, when present. */
  readonly alternativeNames?: readonly string[];
  /** Candidates matching the suffix that were rejected, in listing order. */
  readonly skipped: readonly SkippedArtifact[];
  /** Admitted candidates the existing barrel did not already name. */
  readonly adopted: readonly AdoptedArtifact[];
  /** Candidates left out because the project registers them by hand. */
  readonly manual: readonly ManuallyWiredArtifact[];
  /** Candidates whose contents could not be read. */
  readonly unreadable: readonly UnreadableArtifact[];
}

/** Every family's scan result. */
export interface ArtifactScanAll {
  /** Admitted names, keyed by schematic name — the `SchematicOptions.artifacts` value. */
  readonly artifacts: SeamArtifacts;
  /** Every rejected candidate across every family. */
  readonly skipped: readonly SkippedArtifact[];
  /** Every newly-claimed candidate across every family. */
  readonly adopted: readonly AdoptedArtifact[];
  /** Every hand-registered candidate across every family. */
  readonly manual: readonly ManuallyWiredArtifact[];
  /** Every candidate whose contents could not be read, across every family. */
  readonly unreadable: readonly UnreadableArtifact[];
}

/**
 * Reads the project's wiring module, for the manual-registration check.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project's root directory (absolute)
 * @returns The wiring module, or `undefined` when the project has none
 */
export async function readProjectWiring(
  fs: IFileSystem,
  dir: string,
): Promise<ProjectWiring | undefined> {
  const source = await readTextOrEmpty(fs, dir, joinPath(dir, CONFIG_MODULE));
  return source === '' ? undefined : { path: CONFIG_MODULE, source };
}

/** The application wiring module every scaffolded project exports `createApp` from. */
const CONFIG_MODULE = 'setu.config.ts';

/**
 * Reports whether raw barrel source names a symbol as a whole word.
 *
 * A generated barrel lists its symbols in imports or exports, so plain text is
 * the membership check. Every symbol passed in is a `deriveNames` identifier,
 * so it contains no regular-expression metacharacter.
 *
 * @param source - The raw barrel source text
 * @param symbol - The identifier to look for
 * @returns True when the identifier appears
 */
function mentionsSymbol(source: string, symbol: string): boolean {
  return new RegExp(`\\b${symbol}\\b`).test(source);
}

interface CachedParsedWiring {
  readonly source: string;
  readonly loader: ConfigParserLoader | undefined;
  readonly parser: ConfigParser;
  readonly parsed: ParsedFile | undefined;
  readonly facts: RegistrationFacts;
}

/** One entry is enough: a module scan passes the same unchanged config in a row. */
let lastParsedWiring: CachedParsedWiring | undefined;

/**
 * Parses one wiring module and exposes the fail-safe registration decision.
 *
 * The previous parse, and the facts proven from it, are reused for the same
 * source and parser loader, so a scan per module parses and walks the config
 * once. A source that does not parse stays in the memo too: its raw-text
 * answer is deterministic. When `files` is supplied, the module rule's import
 * origins are computed per call, because intermediate files may change between
 * scans, unless the filesystem was registered with `shareImportOrigins`: a
 * diagnosis registers the one view it scans through, so its module scans reuse
 * one pass.
 *
 * @param read - The wiring module read from the project
 * @param loader - Internal parser-loader seam for tests
 * @param files - Filesystem and project root for following relative imports
 * @returns The wiring path and its per-symbol registration tests
 * @throws {ConfigParseTimeoutError} When a registration source cannot be parsed in time
 */
export async function wiringFacts(
  read: ProjectWiring,
  loader?: ConfigParserLoader,
  files?: { readonly fs: IFileSystem; readonly dir: string },
): Promise<WiringFacts> {
  let cached = lastParsedWiring;
  if (cached === undefined || cached.source !== read.source || cached.loader !== loader) {
    const parser = await loadConfigParser(loader);
    const parsed = parseFile(parser, read.source, false, read.path);
    cached = {
      source: read.source,
      loader,
      parser,
      parsed,
      facts: registrationFacts(read.source, parsed),
    };
    lastParsedWiring = cached;
  }
  const { path } = read;
  const { facts } = cached;
  const origins =
    files === undefined || cached.parsed === undefined
      ? undefined
      : await importOrigins(files.fs, files.dir, read.source, cached.parsed, facts, cached.parser);
  return {
    path,
    registers: (symbol: string) => registersIn(facts, symbol),
    usesFile: (file: string, symbols: readonly string[]) => {
      const origin = origins?.get(file);
      return (
        origin !== undefined &&
        (origin.namespace ||
          origin.names.has('default') ||
          symbols.some((symbol) => origin.names.has(symbol)))
      );
    },
  };
}

/**
 * Lists one family's artifact names.
 *
 * A directory entry is admitted only when all three hold:
 *
 * 1. its name ends in the spec's suffix, with a non-empty remainder;
 * 2. it is a FILE — a directory cannot be imported;
 * 3. it EXPORTS every symbol of a supported shape the barrel can import.
 *
 * The third is the one that is easy to leave out, and leaving it out was a defect. The
 * suffix says what a file claims to be; only its exports say what the barrel can name.
 * A project that generated a `middleware` or a `metric` before those artifacts gained a
 * second export had exactly this shape — the regenerated barrel imported a constant its
 * own file did not have, so the project stopped compiling from a command that reported
 * success. The same rule keeps a hand-written module in a scanned directory out of the
 * barrel, which is the flat-family form of the precondition `readModuleNames` applies to
 * a module directory.
 *
 * A rejected candidate is RETURNED rather than dropped, so the command layer can say so:
 * silently omitting it would leave the artifact unwired with no diagnostic, which is the
 * failure this milestone exists to end.
 *
 * Sorted, because `readdir` enumeration order is filesystem-defined: without a sort the
 * regenerated barrel could differ byte-for-byte between two machines holding exactly the
 * same artifacts, turning a no-op regeneration into a diff.
 *
 * A missing root yields an empty result. Unreadable, linked or over-depth
 * directories are reported so callers can preserve an incomplete barrel. Names
 * retain their paths relative to the family root; symbols use the base filename.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project's root directory (absolute)
 * @param spec - The family to scan for
 * @param wiring - The project's parsed wiring facts, when it has one — supplied by
 *   {@linkcode scanArtifacts} so it is read and parsed once rather than once per family
 * @returns The admitted names, the rejected candidates, the newly-claimed files and
 *   the hand-registered ones
 * @throws {DuplicateArtifactNameError} When two admitted paths share a base name
 */
export async function readArtifactNames(
  fs: IFileSystem,
  dir: string,
  spec: SeamSpec,
  wiring?: WiringFacts,
): Promise<ArtifactScan> {
  const root = joinPath(dir, spec.dir);

  const walk = await walkArtifactFiles(fs, dir, spec.dir);
  const entries = walk.files;

  const barrelSource = await readTextOrEmpty(fs, dir, joinPath(dir, spec.barrel));
  const decoder = new TextDecoder();
  const names: string[] = [];
  const alternativeNames: string[] = [];
  const byBase = new Map<string, string>();
  const skipped: SkippedArtifact[] = [];
  const adopted: AdoptedArtifact[] = [];
  const manual: ManuallyWiredArtifact[] = [];
  const unreadable: UnreadableArtifact[] = [...walk.unreadable];

  for (const entry of entries) {
    if (!entry.endsWith(spec.suffix)) continue;
    const name = entry.slice(0, -spec.suffix.length);
    if (name === '') continue;
    // Only the filename supplies identifiers. Folder names may contain spaces,
    // capitals or underscores, but must remain safe in a single-quoted import.
    if (
      !isKebabIdentifier(name.slice(name.lastIndexOf('/') + 1)) ||
      name.includes("'") ||
      hasControlCharacter(name)
    ) {
      skipped.push({ path: joinPath(spec.dir, entry), missing: [], invalidName: true });
      continue;
    }

    const path = joinPath(root, entry);
    let source: string;
    try {
      const stat = await fs.stat(path);
      // A directory named like an artifact is unrelated and never was one; only a
      // file-like entry the scanner cannot read (a FIFO, a device link, an oversized
      // file) leaves an artifact's wiring unknown.
      if (stat.isDirectory) continue;
      if (!stat.isFile || stat.size > MAX_EXISTING_FILE_BYTES) {
        unreadable.push({
          path: joinPath(spec.dir, entry),
          reason: stat.isFile ? 'too-large' : 'not-a-file',
        });
        continue;
      }
      source = decoder.decode(await fs.readFile(path));
    } catch (cause) {
      // Vanished between the listing and the read: the filesystem moved under us,
      // and there is nothing to report. Anything else is a file that exists and
      // could not be read, which is reported rather than silently left out.
      if (!isMissingPath(cause))
        unreadable.push({ path: joinPath(spec.dir, entry), reason: 'unclassifiable' });
      continue;
    }

    let symbols = spec.importSymbols(artifactNames(name));
    const relative = joinPath(spec.dir, entry);
    const missing = symbols.filter((symbol) => !exportsSymbol(source, symbol));
    const alternative = spec.alternative?.importSymbols(artifactNames(name));
    const useAlternative =
      missing.length > 0 &&
      alternative !== undefined &&
      alternative.every((symbol) => exportsSymbol(source, symbol));
    if (useAlternative) symbols = alternative;
    if (missing.length > 0 && !useAlternative) {
      // Nothing is lost when a file is left out of a barrel that only re-exports.
      if (spec.listingOnly === true) continue;
      skipped.push({
        path: relative,
        missing:
          alternative === undefined
            ? missing
            : [`${missing.join(', ')} or ${alternative.join(', ')}`],
      });
      continue;
    }

    const base = artifactNames(name).kebab;
    const previous = byBase.get(base);
    if (previous !== undefined)
      throw new DuplicateArtifactNameError(spec.schematic, [
        joinPath(spec.dir, `${previous}${spec.suffix}`),
        joinPath(spec.dir, `${name}${spec.suffix}`),
      ]);
    byBase.set(base, name);

    // Registered by hand already: listing it in the barrel too would register it
    // twice, which the kernel refuses at boot. The developer's wiring wins — it is
    // the one they wrote — and the report says the barrel stepped aside.
    //
    // Only for a barrel that registers something. A re-export barrel has no
    // registration to duplicate, and the symbol in the config is the developer
    // consuming the barrel exactly as its header documents.
    const wired =
      wiring === undefined || spec.exports.length === 0
        ? undefined
        : (symbols.find((symbol) => wiring.registers(symbol)) ??
          (wiring.usesFile(relative, symbols) ? symbols[0] : undefined));
    if (wired !== undefined) {
      manual.push({ path: relative, symbol: wired, wiredIn: wiring!.path });
      continue;
    }

    // Reported only into a barrel that registers something. The report exists for
    // the double-registration hazard above, and a re-export barrel has none — its
    // "now registered" wording would be false, and since a fresh functional scaffold
    // never writes that barrel, the claim repeated on every generate.
    if (
      spec.exports.length > 0 &&
      (useAlternative || spec.alternative?.onlyShapeInBarrel !== true) &&
      !symbols.some((symbol) => mentionsSymbol(barrelSource, symbol))
    ) {
      adopted.push({ path: relative, barrel: spec.barrel });
    }
    names.push(name);
    if (useAlternative) alternativeNames.push(name);
  }

  return {
    names: names.sort(),
    skipped,
    adopted,
    manual,
    unreadable,
    ...(alternativeNames.length === 0 ? {} : { alternativeNames: alternativeNames.sort() }),
  };
}

/** Refuses ambiguous bindings instead of silently aliasing duplicate base names. */
export class DuplicateArtifactNameError extends Error {
  readonly family: string;
  readonly paths: readonly string[];

  constructor(family: string, paths: readonly string[]) {
    super(
      `Duplicate ${escapeName(family)} base name: ${paths.map(escapeName).join(', ')}. Rename one file before generating or syncing.`,
    );
    this.name = 'DuplicateArtifactNameError';
    this.family = family;
    this.paths = paths;
  }
}

/**
 * Scans every wired family in one pass.
 *
 * Unconditional, like `detectPlugins` and `readModuleNames`: branching on the
 * schematic name here would put a second dispatch beside the seam registry, and the
 * cost is one bounded walk per family against paths that usually do not exist.
 *
 * Families sharing a directory (`command-handler` and `query-handler` both live in
 * `src/cqrs/`) are still scanned once each, because they are told apart by suffix
 * rather than by location.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project's root directory (absolute)
 * @param specs - The families to scan
 * @param loader - Internal parser-loader seam for tests
 * @returns Admitted names by schematic name, plus every rejected, newly-claimed and
 *   hand-registered candidate
 */
export async function scanArtifacts(
  fs: IFileSystem,
  dir: string,
  specs: readonly SeamSpec[],
  loader?: ConfigParserLoader,
): Promise<ArtifactScanAll> {
  const artifacts: Record<string, readonly string[]> = {};
  const skipped: SkippedArtifact[] = [];
  const adopted: AdoptedArtifact[] = [];
  const manual: ManuallyWiredArtifact[] = [];
  const unreadable: UnreadableArtifact[] = [];
  // Read and parse once for the whole scan: ten families would otherwise re-read
  // and re-parse one file ten times against a path that is the same for all of
  // them. The one-entry memo in wiringFacts reuses the result across module scans
  // of the same unchanged config.
  const read = await readProjectWiring(fs, dir);
  const wiring = read === undefined ? undefined : await wiringFacts(read, loader, { fs, dir });
  for (const spec of specs) {
    const scan = await readArtifactNames(fs, dir, spec, wiring);
    artifacts[spec.schematic] = scan.names;
    if (spec.alternative !== undefined && scan.alternativeNames !== undefined)
      artifacts[spec.alternative.artifactsKey] = scan.alternativeNames;
    // One push per entry: these grow with the files in a folder, and a spread call
    // with more than ~125,000 arguments overflows the stack.
    for (const entry of scan.skipped) skipped.push(entry);
    for (const entry of scan.adopted) adopted.push(entry);
    for (const entry of scan.manual) manual.push(entry);
    for (const entry of scan.unreadable) unreadable.push(entry);
  }
  return { artifacts, skipped, adopted, manual, unreadable };
}

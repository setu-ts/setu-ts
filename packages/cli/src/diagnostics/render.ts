/** Plain diagnostic rendering; generate's historic stderr stays pinned. @module */
import type { Finding, ProjectDiagnosis } from './diagnose.ts';
import { findingId, findingPath } from './ids.ts';
import { STARTER_SEAMS, starterSeamLiteral } from '../templates/seam.ts';
import { STARTER_ARMS } from '../utils/starter-arms.ts';
import { deriveNames, escapeName } from '../utils/names.ts';
import { legacyLayoutNotice, legacyRegistrarNotice } from '../utils/legacy-layout.ts';
import { routeRegistrarSymbol } from '../seams/http.ts';

/**
 * The pointer an E001 or E005 on a global middleware prints: a middleware used
 * on some routes or pages only (`pagePolicies`) does not belong in the global
 * seam, where the barrel adds it to every request.
 */
function policyHint(path: string): readonly string[] {
  return path.startsWith('src/middleware/')
    ? [
        '  A middleware used per route or per page (pagePolicies) belongs in src/policies/: run setu generate policy <name>.',
      ]
    : [];
}

function lines(finding: Finding): readonly string[] {
  const f = finding;
  switch (f.kind) {
    case 'module-rejected':
      return [
        `Skipped ${escapeName(f.path)}: its name is not a kebab-case identifier, so it cannot be listed in the activation barrel. Rename the directory.`,
      ];
    case 'module-skipped':
      if (f.missing === 'index.ts')
        return [
          `${escapeName(f.path)} is missing its CLI-owned index.ts; run setu sync to restore it.`,
          ...(f.held === true
            ? [
                '  A file in it cannot be read (setu.E013), so setu sync holds the index back until that file is fixed.',
              ]
            : []),
        ];
      return [
        `Skipped ${escapeName(f.path)}: it is missing ${escapeName(f.missing)}, so it cannot be listed in the ${f.mode === 'class-based' ? 'MODULES' : 'registerModules'} activation barrel.`,
        f.legacy || f.mode === 'class-based'
          ? `  Add ${escapeName(f.missing)}${f.legacy ? ' with @Module(...)' : ' as an export'} or delete and regenerate the module.`
          : `  Add ${escapeName(f.missing)} as an export, or run setu sync to rewrite the index when it starts with setu's CLI-owned marker line.`,
      ];
    case 'artifact-invalid':
      return [
        `Skipped ${escapeName(f.path)}: its name is not a kebab-case identifier, so it cannot be listed in the barrel. Rename the file.`,
      ];
    case 'artifact-skipped':
      return [
        `Skipped ${escapeName(f.path)}: it does not export ${escapeName(f.missing.join(', '))}, so it cannot be listed in the generated barrel and nothing registers it.`,
        '  Add that export to the file — or rename an existing one — or delete the file and run this schematic again.',
        ...policyHint(f.path),
      ];
    case 'artifact-unlisted':
      if (f.reason === 'unlisted-registrar') return [unlistedRegistrarLine(f.path, f.registrars)];
      return [
        `${escapeName(f.path)} is not re-exported from src/services/index.ts: it does not export ${escapeName(f.missing.join(', '))}.`,
      ];
    case 'manual-registration':
      return [
        `Skipped ${escapeName(f.path)}: ${escapeName(f.symbol)} is already registered by hand in ${escapeName(f.wiredIn)}, so listing it in the generated barrel would register it twice.`,
        '  Remove the manual registration to let the barrel own it, or leave it as it is.',
        ...policyHint(f.path),
      ];
    case 'legacy-layout':
      return legacyLayoutNotice(f.files);
    case 'legacy-registrar':
      return legacyRegistrarNotice('registerGeneratedRoutes(app.router)');
    case 'module-inactive':
      return [
        `Module "${escapeName(f.module)}" is not activated in src/modules/index.ts, so its routes are unreachable; add:`,
        f.mode === 'class-based'
          ? `  import { ${f.symbol} } from './${f.module}/${f.module}.module.ts';`
          : `  import { ${f.symbol} } from './${f.module}/index.ts';`,
        f.mode === 'class-based' ? `  ${f.symbol} in MODULES` : `  ${f.symbol}(router, services);`,
      ];
    case 'module-declaration-missing':
      return [
        `${escapeName(f.path)}: ${escapeName(f.className)} is not listed in @Module({ ${f.property} }) in ${escapeName(f.moduleFile)}; add it there.`,
      ];
    case 'unwired': {
      const symbol = f.symbols.join(', ');
      if (f.stop !== undefined && f.uncheckedProviders !== undefined)
        return [
          `setu.config.ts has ${escapeName(f.stop.reason)} at line ${f.stop.line}; ` +
            (f.symbols.length === 0
              ? ''
              : `setu check cannot tell whether it registers ${escapeName(symbol)}, and `) +
            (f.uncheckedProviders.length === 0
              ? 'setu check cannot check its installed provider wiring.'
              : `setu check cannot check installed providers ${escapeName(f.uncheckedProviders.join(', '))}.`),
        ];
      if (f.stop !== undefined)
        return [
          `could not classify setu.config.ts at line ${f.stop.line} (\`${escapeName(f.stop.reason)}\`); setu check cannot tell whether it registers ${escapeName(symbol)}`,
        ];
      if (f.unusedImports !== undefined) {
        const unused = f.unusedImports;
        const other = f.symbols.filter((name) => !unused.includes(name));
        return [
          `setu.config.ts imports ${escapeName(unused.join(', '))} but never uses it${other.length === 0 ? '' : `; it does not use ${escapeName(other.join(', '))} outside imports`}; ${f.site === 'registerModules' ? 'call registerModules(app.router, app.services)' : 'consume the barrel exports'}.`,
        ];
      }
      if (f.site === 'registerModules')
        return [
          'setu.config.ts does not call registerModules; add:',
          "  import { registerModules } from './src/modules/index.ts';",
          '  registerModules(app.router, app.services);',
        ];
      const seam = STARTER_SEAMS.find((entry) => entry.barrel === f.barrel);
      const owner = STARTER_ARMS.find((entry) => entry.symbol === f.starter);
      const starterAdvice =
        seam !== undefined && owner?.arms.has(seam.plugin) === true
          ? [
              `${f.starter} owns ${seam.plugin === 'queue-plugin' ? 'QueuePlugin' : seam.plugin === 'events-plugin' ? 'EventsPlugin' : 'CqrsPlugin'}; merge the barrel into its ${seam.arm} arm:`,
              `  ${seam.arm}: ${starterSeamLiteral(seam)}`,
            ]
          : undefined;
      const result =
        starterAdvice ??
        (f.site === 'processors'
          ? [`Pass the barrel to QueuePlugin: QueuePlugin({ processors: [...${symbol}] })`]
          : f.site === 'config'
            ? [`setu.config.ts does not reference ${symbol}; consume the barrel exports:`]
            : f.starter !== undefined && f.site !== 'modules'
              ? [
                  `${f.starter} owns DecoratorPlugin; merge the barrel into its decorators arm:`,
                  `  decorators: { ${f.site}: [...${symbol}] }`,
                ]
              : [
                  `setu.config.ts does not reference ${symbol}; add it to DecoratorPlugin:`,
                  `  ${f.site}: [...${symbol}]`,
                ]);
      return [...result, `  import { ${symbol} } from './${f.barrel}';`];
    }
    case 'barrel-drift':
      if (f.edited !== undefined)
        return [
          `${escapeName(f.barrel)} differs from what setu sync writes:`,
          ...f.edited.map(
            (edit) => `  ${edit.side === 'disk' ? '+' : '-'} ${escapeName(edit.line)}`,
          ),
        ];
      return [
        `${escapeName(f.barrel)} has barrel drift: unlisted ${escapeName(f.unlisted.join(', ')) || '(none)'}; stale ${escapeName(f.stale.join(', ')) || '(none)'}.`,
        ...f.uncalled.map(
          (symbol) => `  imports ${escapeName(symbol)} but never registers it; run setu sync`,
        ),
        `  Run \`setu sync\` to rewrite ${escapeName(f.barrel)} from ${escapeName(f.barrel.slice(0, f.barrel.lastIndexOf('/')))}.`,
      ];
    case 'barrel-unreadable':
      return [
        `Cannot check ${escapeName(f.barrel)}: ${f.reason}.`,
        '  Restore a regular, classifiable barrel under 1 MiB, then run `setu sync`.',
      ];
    case 'artifact-unreadable':
      if (['unsafe-directory', 'depth-limit', 'unreadable-directory'].includes(f.reason))
        return [
          `Skipped directory ${escapeName(f.path)}: ${f.reason === 'unsafe-directory' ? 'its path cannot be verified without following a link inside the project' : f.reason === 'depth-limit' ? 'it exceeds the scan limit of 8 subdirectories' : 'it cannot be read'}.`,
          '  Restore an ordinary readable directory within the scan limit; `setu sync` preserves its barrel until then.',
        ];
      return [
        `Cannot read ${escapeName(f.path)}: ${f.reason}, so whether it is wired cannot be checked.`,
        '  Restore a regular, readable file under 1 MiB; `setu sync` will not rewrite its barrel until then.',
      ];
    case 'config-unreadable':
      return [
        `Cannot read ${escapeName(f.path)}: ${f.reason}, so its wiring cannot be checked.`,
        '  Restore a regular, readable setu.config.ts under 1 MiB.',
      ];
    case 'no-config':
      return [
        `No setu.config.ts; cannot check wiring for ${escapeName(f.barrels.join(', '))}.`,
        '  Import and consume these barrels in your application wiring.',
      ];
    case 'check-config-invalid':
      return [`Invalid ${escapeName(f.path)}: ${escapeName(f.entry)}. Nothing was silenced.`];
    case 'mixed-layout':
      return [
        `This project has modules and also keeps controllers or services outside them: ${escapeName(f.files.join(', '))}.`,
        '  A project keeps them in one place: move them into a module, then run `setu sync`.',
      ];
    case 'page-kernel-value-import':
      if (f.reason === 'unresolved')
        return [
          `${escapeName(f.path)}:${f.line} imports ${escapeName(f.specifier)}, which resolves to no file under src/shared/.`,
        ];
      if (f.via !== undefined && f.via !== f.path)
        return [
          `${escapeName(f.path)}:${f.line} imports ${escapeName(f.specifier)} ${PAGE_IMPORT_REASONS[f.reason]}; ${escapeName(f.via)} reaches this shared module, so it would enter the browser bundle.`,
          '  A module under src/shared/ imports only other src/shared/ modules, type imports, npm packages that are not Node builtins, and @setu-ts/localization-plugin/format.',
        ];
      return [
        `${escapeName(f.path)}:${f.line} imports ${escapeName(f.specifier)} ${PAGE_IMPORT_REASONS[f.reason]}, which would carry kernel code into the browser bundle.`,
        f.reason === 'inline-type-only'
          ? '  Write `import type { … }`: braces of `type` bindings still leave a side-effect import.'
          : '  A page imports kernel code only as `import type`, a `*.token.ts` module, or a data module under src/shared/; reach the service with getService(context, TOKEN).',
      ];
    case 'plugin-unregistered':
      if (f.line !== undefined)
        return [`${escapeName(f.symbol)} is called but its result is never used (line ${f.line})`];
      if (f.starterArm !== undefined)
        return [
          `Installed @setu-ts/${escapeName(f.pkg)} is not composed: ${escapeName(f.starterArm.starter)} registers ${escapeName(f.symbol)} only when its \`${escapeName(f.starterArm.arm)}\` option is set, and setu.config.ts does not set it.`,
          `  Set \`${escapeName(f.starterArm.arm)}\` in the starter's options. If registered in another module, silence setu.W006 in .setu-ts/check.json.`,
        ];
      return [
        `Installed @setu-ts/${escapeName(f.pkg)} has no ${escapeName(f.symbol)} call in setu.config.ts.`,
        `  Add ${escapeName(f.symbol)}({ … }) in that config factory. If registered in another module, silence setu.W006 in .setu-ts/check.json.`,
      ];
    case 'plugin-registered-twice':
      return [
        `${escapeName(f.symbol)} is registered by hand at line ${f.line}, and ${escapeName(f.starter)} already registers it through its \`${escapeName(f.arm)}\` option; configure it there instead (a second registration is a "Duplicate plugin name" error at startup).`,
      ];
    case 'page-fetches-own-api':
      return [
        `${escapeName(f.path)}:${f.line} fetches ${escapeName(f.target)}, the application's own API.`,
        '  A page writes through its action and reads through its loader; `/api` routes are for callers outside the app. If this page calls an API it also publishes on purpose, silence setu.W007 in .setu-ts/check.json.',
      ];
    case 'page-unreadable':
      return [
        `Cannot read the imports of ${escapeName(f.path)}, so whether it imports kernel code by value cannot be checked.`,
        '  It is over 1 MiB, cannot be parsed or read, sits past 32 directory levels or 4096 directories, or is reached through a symlink leaving app/. Fix that, or silence this finding in .setu-ts/check.json.',
      ];
    case 'unresolved-import':
      return [
        `${escapeName(f.path)} imports ${escapeName(f.specifier)}, which does not exist.`,
        '  Run `setu sync` to rewrite it from the files present, or restore the file.',
      ];
    case 'duplicate-name':
      return [
        `Two ${escapeName(f.family)} files share a base name and would bind one symbol: ${escapeName(f.paths.join(', '))}.`,
        '  Rename one of them.',
      ];
    case 'agent-brief-stale':
      return [
        `${escapeName(f.path)} holds a stale setu agents section; this CLI renders different content.`,
        '  Run `setu agents` to rewrite it.',
      ];
    case 'silence-unmatched':
      return [
        `Silence entry ${escapeName(f.entry)} matched no finding.`,
        '  Remove the stale entry from .setu-ts/check.json.',
      ];
  }
}

/** How each refused page import is described. */
const PAGE_IMPORT_REASONS = {
  'value-import': 'by value',
  'inline-type-only': 'with inline `type` bindings only',
  'export-star': 'with `export *`',
  dynamic: 'with a dynamic import()',
  glob: 'through an import.meta.glob pattern',
  'shared-import': 'by value',
  unresolved: 'by value',
} as const;

/** Renders the generator's pre-write reports or its planned-barrel/module notices. */
export function renderGenerateFindings(
  diagnosis: ProjectDiagnosis,
  error: (line: string) => void,
  options?: {
    readonly generated?: readonly string[];
    readonly module?: string;
    readonly dryRun?: boolean;
  },
): void {
  if (options === undefined) {
    for (const finding of diagnosis.generateFindings) {
      if (
        [
          'module-rejected',
          'module-skipped',
          'artifact-invalid',
          'artifact-skipped',
          'artifact-unlisted',
          'artifact-unreadable',
          'manual-registration',
          'legacy-layout',
          'legacy-registrar',
          'mixed-layout',
        ].includes(finding.kind)
      )
        for (const line of lines(finding)) error(line);
    }
    return;
  }
  const selected: Finding[] = [];
  {
    // Functional module wiring has always preceded the decorator/jobs sites. A dry
    // run reports only a config it could not read; its wiring notices wait for the
    // write, as before.
    const findings = diagnosis.generateWiring.filter(
      (f) =>
        'barrel' in f &&
        options.generated?.includes(f.barrel) === true &&
        (options.dryRun !== true || (f.kind === 'unwired' && f.stop !== undefined)),
    );
    // One push per finding: a spread call overflows the stack on a crafted project.
    for (const f of findings)
      if (f.kind === 'unwired' && f.site === 'registerModules') selected.push(f);
    for (const f of findings)
      if (f.kind !== 'unwired' || f.site !== 'registerModules') selected.push(f);
  }
  if (options.module !== undefined) {
    const inactive = diagnosis.findings.find(
      (f) => f.kind === 'module-inactive' && f.module === options.module,
    );
    for (const f of inactive === undefined ? diagnosis.moduleWiring : [inactive]) selected.push(f);
    // Every class artifact in the module that the declaration does not list is
    // reported here, like the module's own activation (E009) — not only one
    // this run wrote, and a silenced finding too: generate does not read
    // `.setu-ts/check.json`, which `setu check` and `setu sync` apply. One
    // push per finding: a crafted module can carry more than one call's
    // argument list can hold.
    for (const f of diagnosis.findings)
      if (
        f.kind === 'module-declaration-missing' &&
        f.path.startsWith(`src/modules/${options.module}/`)
      )
        selected.push(f);
  }
  // An unreadable config is one fact: every site this run touches shares one line
  // naming all their symbols, where the first of them stood.
  const stops = selected.filter(
    (f): f is Extract<Finding, { kind: 'unwired' }> => f.kind === 'unwired' && f.stop !== undefined,
  );
  const first = stops[0];
  const merged: Finding | undefined =
    first === undefined
      ? undefined
      : { ...first, symbols: [...new Set(stops.flatMap((f) => f.symbols))].sort() };
  // generate and --module can report the same site; print each finding once.
  const printed = new Set<string>();
  for (const finding of selected) {
    const shown =
      finding === first ? merged : stops.includes(finding as never) ? undefined : finding;
    if (shown === undefined) continue;
    const block = lines(shown);
    const key = block.join('\n');
    if (printed.has(key)) continue;
    printed.add(key);
    for (const line of block) error(line);
  }
}

/** Prints sorted check findings and returns the effective error/warning counts. */
export function renderCheckFindings(
  findings: readonly Finding[],
  error: (line: string) => void,
  strict = false,
): { readonly errors: number; readonly warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const finding of [...findings].sort(
    (a, b) => findingPath(a).localeCompare(findingPath(b)) || a.kind.localeCompare(b.kind),
  )) {
    const id = findingId(finding);
    const severity = id.startsWith('setu.E') ? 'error' : 'warning';
    if (severity === 'error' || strict) errors++;
    else warnings++;
    const rendered = lines(finding);
    error(
      `${severity} ${id}: ${rendered[0]}${finding.kind === 'unwired' && finding.stop === undefined ? ` (${finding.barrel})` : ''}`,
    );
    for (const line of rendered.slice(1)) error(line);
  }
  return { errors, warnings };
}

/**
 * Prints the duplicate-name refusal a writing command stops on, in the words the
 * scan used before it became a finding.
 *
 * @param diagnosis - The project's diagnosis
 * @param error - The command's error channel
 * @returns True when a duplicate was found and the command must stop
 */
export function refuseDuplicateNames(
  diagnosis: ProjectDiagnosis,
  error: (line: string) => void,
): boolean {
  let found = false;
  for (const finding of diagnosis.findings)
    if (finding.kind === 'duplicate-name') {
      found = true;
      error(
        `Duplicate ${escapeName(finding.family)} base name: ${finding.paths.map(escapeName).join(', ')}. Rename one file before generating or syncing.`,
      );
    }
  return found;
}

/**
 * Warns, before `setu sync` or `setu generate` rewrites a CLI-owned file, which
 * statements and comments the rewrite removes (plan §3.6): each statement on disk
 * that appears nowhere in the render, then each comment the render lacks. A file
 * whose rewrite only restores or reorders statements gets no warning: nothing of
 * the developer's is lost.
 *
 * @param losses - The diagnosis's `rewriteLosses`, by project-relative path
 * @param dir - The project root the planned paths are under
 * @param paths - The absolute paths about to be written
 * @param sink - Where the warning lines go
 */
export function renderEditWarnings(
  losses: ReadonlyMap<string, readonly string[]>,
  dir: string,
  paths: readonly string[],
  sink: (line: string) => void,
): void {
  const root = dir.replace(/\/+$/, '');
  for (const path of paths) {
    const relative = path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
    const removed = losses.get(relative);
    if (removed === undefined || removed.length === 0) continue;
    sink(
      `warning: ${escapeName(relative)} differs from what setu sync writes; rewriting it removes:`,
    );
    for (const line of removed) sink(`    ${escapeName(line)}`);
  }
}

/**
 * W005 for a file that plainly defines route registrars but is not a `.controller.ts`
 * file. A controller file lists exactly one registrar, named from the file by
 * {@linkcode routeRegistrarSymbol}: several registrars ask for a split; one gets
 * the file name that maps back to it (split at its own word breaks, so
 * `OrdersV2` is `orders-v2`), and the export rename too when it cannot (some
 * all-capitals runs, such as `HTTP`, do not survive).
 *
 * @param path - The file, relative to the project root
 * @param registrars - The registrars it plainly defines
 * @returns The finding's line
 */
function unlistedRegistrarLine(path: string, registrars: readonly [string, ...string[]]): string {
  const head = `${escapeName(path)} is not a \`.controller.ts\` file, so no barrel lists it;`;
  if (registrars.length > 1)
    return `${head} it exports ${registrars.length} route registrars (${registrars.map(escapeName).join(', ')}), and a controller file lists one, so split it into one \`.controller.ts\` file per registrar.`;
  const registrar = registrars[0];
  const core = registrar.slice('register'.length, -'Routes'.length);
  // A capital after a lowercase letter or digit starts a word: `OrdersV2` is
  // `orders-v2`, which maps back exactly; some all-capitals runs (`HTTP`) cannot.
  const names = deriveNames(core.replace(/([a-z0-9])([A-Z])/g, '$1-$2'));
  const file = `${names.kebab}.controller.ts`;
  const listed = routeRegistrarSymbol(names);
  return listed === registrar
    ? `${head} rename it to \`${escapeName(file)}\`, the file name its export ${escapeName(registrar)} matches.`
    : `${head} rename it to \`${escapeName(file)}\` and its export ${escapeName(registrar)} to ${escapeName(listed)}, the name that file's barrel entry imports.`;
}

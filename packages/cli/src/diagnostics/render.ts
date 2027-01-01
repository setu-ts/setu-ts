/** Plain diagnostic rendering; generate's historic stderr stays pinned. @module */
import type { BarrelHoldReason } from './barrel-hold.ts';
import { blockingLegacyRegistrations } from './legacy-registrations.ts';
import type { Finding, ProjectDiagnosis } from './diagnose.ts';
import { findingId, findingPath } from './ids.ts';
import { findingDocsUrl, findingRepairPath } from './pointers.ts';
import { DATABASE_SCHEMA_PATH } from '../templates/database-module.ts';
import { MESSAGING_BARREL } from '../seams/messaging.ts';
import { STARTER_SEAMS, starterSeamLiteral } from '../templates/seam.ts';
import { STARTER_ARMS } from '../utils/starter-arms.ts';
import { deriveNames, escapeName } from '../utils/names.ts';
import { suggestName } from '../flags.ts';
import { legacyLayoutNotice, legacyRegistrarNotice } from '../utils/legacy-layout.ts';
import { routeRegistrarSymbol } from '../seams/http.ts';

/** How many known names a repository finding lists before it counts the rest. */
const MAX_KNOWN_NAMES = 10;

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

/**
 * Appended to setu.W001 when the stop is `Object`. The check treats every use of
 * `Object` as reflection, which can change an options object without the source
 * showing it, so `Object.freeze` and `Object.assign` stop classification too; a
 * literal does not.
 */
const OBJECT_STOP_HINT =
  '. setu check treats the name `Object` in code as reflection, which can change an object without the source showing it; write an `Object.freeze` or `Object.assign` value as a plain literal, such as `{ … } as const`, and rename a key or member called `Object`';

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
      return [unlistedRegistrarLine(f.path, f.registrars)];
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
          `could not classify setu.config.ts at line ${f.stop.line} (\`${escapeName(f.stop.reason)}\`); setu check cannot tell whether it registers ${escapeName(symbol)}` +
            (f.stop.reason === 'Object' ? OBJECT_STOP_HINT : ''),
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
      if (f.barrel === MESSAGING_BARREL)
        return [
          `setu.config.ts does not register ${symbol}(), so no generated subscription or responder runs; add:`,
          `  import { ${symbol} } from './${f.barrel}';`,
          f.starter === undefined
            ? `  ${symbol}(),  // in the plugins array`
            : `  app.register(${symbol}());  // before createApp() returns app`,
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
      // One rendering for every link the walk refuses — an existing file, an
      // existing directory or a dangling name — so the text never says which:
      // that would tell a pull request whether its outside target exists and
      // what it is. The wording stays true for an inside directory link too,
      // which this reason also covers, and names no command: `check`,
      // `generate` and `sync` all print this finding.
      if (f.reason === 'link-refused')
        return [
          `Skipped ${escapeName(f.path)}: it is a link, so it is not read.`,
          '  Replace the link with the file or directory it points at, or silence this finding in .setu-ts/check.json.',
        ];
      // A name the writer refuses on every platform (one containing a
      // backslash below the project root) is the path itself, not a link.
      if (f.reason === 'unsafe-name')
        return [
          `Skipped ${escapeName(f.path)}: its path contains a backslash, which names a different file on each platform, so it is not read.`,
          '  Rename it without the backslash, or silence this finding in .setu-ts/check.json.',
        ];
      // Only a module's own index or `.module.ts` carries `outside-link`: its
      // read is refused before it is opened, and one wording covers every
      // refused target — an outside file, an outside directory or a dangling
      // name — so the line never says which and says nothing false about a
      // link whose target is gone.
      if (f.reason === 'outside-link')
        return [
          `Skipped ${escapeName(f.path)}: it is a link that does not resolve to a file inside the project, so it is not read.`,
          '  Replace the link with the file or directory it points at, or silence this finding in .setu-ts/check.json.',
        ];
      // Module evidence that is listed but cannot be classified: one readable
      // sentence per reason, naming no command — check, generate and add all
      // print this finding.
      if (f.reason === 'not-a-file' && f.path.startsWith('src/modules/'))
        return [
          `Skipped ${escapeName(f.path)}: it is not a regular file, so whether it wires the module cannot be checked.`,
          '  Restore a regular file at that path, or silence this finding in .setu-ts/check.json.',
        ];
      if (f.reason === 'unclassifiable' && f.path.startsWith('src/modules/'))
        return [
          `Skipped ${escapeName(f.path)}: it cannot be inspected, so whether it wires the module cannot be checked.`,
          '  Restore a readable file at that path, or silence this finding in .setu-ts/check.json.',
        ];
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
      if ('timedOut' in f) return [`Cannot read ${escapeName(f.path)}: ${f.reason}.`];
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
          `  Set \`${escapeName(f.starterArm.arm)}\` in the starter's options. If a package outside src/ registers it, silence setu.W006 in .setu-ts/check.json.`,
        ];
      return [
        `Installed @setu-ts/${escapeName(f.pkg)} has no ${escapeName(f.symbol)} call in setu.config.ts.`,
        `  Add ${escapeName(f.symbol)}({ … }) in that config factory. If a package outside src/ registers it, silence setu.W006 in .setu-ts/check.json.`,
      ];
    case 'plugin-unsupported':
      return [
        `${escapeName(f.symbol)} (line ${f.line}) cannot work on Cloudflare Workers: ${f.reason}.`,
        `  Use ${f.instead}.`,
      ];
    case 'gateway-unlisted':
      return [
        `${escapeName(f.path)}:${f.line} declares the gateway ${escapeName(f.symbol)}, and no other file names it, so it is never served.`,
        '  Move it to an `.ingress.ts` file of its own (`setu generate ws-route <name>`), or add it to `DecoratorPlugin({ ingress: [...] })`.',
      ];
    case 'unknown-repository': {
      const head = `${escapeName(f.path)}:${f.line} asks for the repository ${escapeName(f.name)}, and the Drizzle table map has no such entry.`;
      if (f.known.length === 0)
        return [
          head,
          f.origin === 'schema'
            ? `  No table is exported from ${DATABASE_SCHEMA_PATH} yet.`
            : '  The table map is empty.',
        ];
      const shown = f.known.slice(0, MAX_KNOWN_NAMES);
      const rest = f.known.length - shown.length;
      const nearest = suggestName(f.name, f.known, false);
      return [
        head,
        `  ${f.origin === 'schema' ? `${DATABASE_SCHEMA_PATH} exports` : 'Known names'}: ${shown.map(escapeName).join(', ')}${rest > 0 ? `, and ${rest} more` : ''}.` +
          (nearest === undefined ? '' : ` Did you mean ${escapeName(nearest)}?`),
      ];
    }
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
      if (f.reason !== undefined) return [`Cannot read ${escapeName(f.path)}: ${f.reason}.`];
      return [
        `Cannot read the imports of ${escapeName(f.path)}, so whether it imports kernel code by value cannot be checked.`,
        '  It is over 1 MiB, cannot be parsed or read, sits past 32 directory levels or 4096 directories, is reached through a symlink leaving app/, or app/ itself resolves outside the project (or the real path of the project cannot be resolved); the named file may be a shared module that is past the 512th, placed outside src/shared/ by a symlink, or under a src/shared/ that resolves outside the project. Fix that, or silence this finding in .setu-ts/check.json.',
      ];
    case 'unresolved-import':
      return [
        `${escapeName(f.path)} imports ${escapeName(f.specifier)}, which does not resolve to a file inside src/.`,
        `  ${unresolvedImportRemedy(f.path)}`,
      ];
    case 'duplicate-name':
      return [
        `Two ${escapeName(f.family)} files share a base name and would bind one symbol: ${escapeName(f.paths.join(', '))}.`,
        '  Rename one of them.',
      ];
    case 'retired-suffix': {
      const one = f.files.length === 1;
      return [
        `${escapeName(f.path)} registers ${escapeName(f.files.join(', '))}, and setu no longer lists \`.routes.ts\` files: rewriting it would drop ${one ? 'its routes' : 'their routes'}.`,
        `  Rename ${one ? 'it' : 'each'} to \`.controller.ts\`, keeping its export — or move its routes there when that file exists — then run \`setu sync\`.`,
      ];
    }
    case 'module-registrar-missing':
      return [
        `${escapeName(f.path)} does not export ${escapeName(f.symbol)}, which src/modules/index.ts imports from it.`,
        '  Delete that index and run `setu sync` to write it again; code that imported anything else from it imports those files instead.',
      ];
    case 'member-unwired':
      return [
        f.transport
          ? `${f.path} imports nothing from src/transport/index.ts, so \`setu workspace broker\`, and \`setu workspace rpc\` for this member or one it calls, can refuse; add:`
          : `${f.path} still registers an empty static service map, so this member finds no other member; change:`,
        ...(f.transport && f.discovery
          ? ['  Its static service map is empty too, so this member finds no other member.']
          : []),
        ...f.lines.map((line) => `    ${line}`),
      ];
    case 'route-file-unlisted':
      return [
        `${escapeName(f.path)} is not read by app/routes.ts, so it never becomes a route.`,
        '  Move it into app/routes/_app/ or app/routes/_auth/, or name it in app/routes.ts. A component that is not a page belongs outside app/routes/.',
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

/**
 * The remedy for an unresolved import (setu.E015), by the kind of file that
 * holds it: `setu sync` never edits `setu.config.ts`, only re-points a
 * class-based declaration's controller or service that moved within its
 * module, and rewrites a module index only while it starts with the CLI-owned
 * marker line. Which unreadable paths hold a barrel back differs by barrel
 * (barrel-hold.ts, managed-files.ts), so the remedy does not list them: the
 * setu.E013 or setu.E004 printed beside it names the path.
 *
 * @param path - The project-relative file holding the import
 * @returns The remedy line, without its indent
 */
function unresolvedImportRemedy(path: string): string {
  if (path === 'setu.config.ts')
    return 'Restore the file it names — `setu sync` writes a missing barrel while its family has files, unless a setu.E013 or setu.E004 printed with it names a path it cannot read — or point it at a file inside src/; sync never edits setu.config.ts.';
  if (path.endsWith('.module.ts'))
    return 'Point it at a file inside src/; `setu sync` re-points only a controller or service that moved within the module, and none while a path in the module cannot be read or the new path has a quote, backslash or line break an import cannot carry (it names that path).';
  if (/^src\/modules\/[^/]+\/index\.ts$/.test(path))
    return "Run `setu sync` to rewrite it from the files present if it starts with setu's CLI-owned marker line, or point it at a file inside src/; sync leaves it as it is while a path it depends on cannot be read, and the setu.E013 or setu.E004 printed with it names that path.";
  return 'Run `setu sync` to rewrite it from the files present, or point it at a file inside src/; sync leaves it as it is while a path it depends on cannot be read, and the setu.E013 or setu.E004 printed with it names that path.';
}

/** Reports incomplete parse results when a command needs its diagnosis. */
export function refuseParseTimeout(
  diagnosis: ProjectDiagnosis,
  error: (line: string) => void,
): boolean {
  const timedOut = diagnosis.findings.filter(
    (finding) => finding.kind === 'config-unreadable' && 'timedOut' in finding,
  );
  for (const finding of timedOut) for (const line of lines(finding)) error(line);
  return timedOut.length > 0;
}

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

/**
 * One check finding prepared for output: its identity, its effective severity
 * and its rendered lines split into the message and the fix hints. The text
 * and `--json` paths share this preparation, so they sort, count and word
 * every finding identically.
 *
 * @since 0.14.1
 */
export interface ICheckFindingView {
  /** The finding this view renders. */
  readonly finding: Finding;
  /** The stable identity, for example `setu.E001`. */
  readonly id: string;
  /** The effective severity; `--strict` promotes warnings to errors. */
  readonly severity: 'error' | 'warning';
  /**
   * The first rendered line, with the ` (<barrel>)` suffix an unwired finding
   * without `stop` carries.
   */
  readonly message: string;
  /** The remaining rendered lines: the fix hints. */
  readonly lines: readonly string[];
}

/**
 * Sorts check findings and computes each one's identity, severity and rendered
 * lines plus the effective error/warning counts — the one sort and
 * severity/count computation behind `renderCheckFindings` and `setu check
 * --json`.
 *
 * @param findings - The findings to prepare, in any order
 * @param strict - Whether warnings count as errors
 * @returns The sorted views and the effective error/warning counts
 * @since 0.14.1
 */
export function prepareCheckFindings(
  findings: readonly Finding[],
  strict: boolean,
): {
  readonly views: readonly ICheckFindingView[];
  readonly errors: number;
  readonly warnings: number;
} {
  let errors = 0;
  let warnings = 0;
  const views: ICheckFindingView[] = [];
  for (const finding of [...findings].sort(
    (a, b) => findingPath(a).localeCompare(findingPath(b)) || a.kind.localeCompare(b.kind),
  )) {
    const id = findingId(finding);
    const severity = id.startsWith('setu.E') || strict ? 'error' : 'warning';
    if (severity === 'error') errors++;
    else warnings++;
    const rendered = lines(finding);
    views.push({
      finding,
      id,
      severity,
      message: `${rendered[0]}${finding.kind === 'unwired' && finding.stop === undefined ? ` (${finding.barrel})` : ''}`,
      lines: rendered.slice(1),
    });
  }
  return { views, errors, warnings };
}

/**
 * Prints sorted check findings and returns the effective error/warning counts.
 * With `pointers`, the first finding of an id not yet in `pointers.seen` is
 * followed by its `Docs:` and `Repair:` lines and its id is added to the set,
 * so one invocation prints each id's pointers once across every project it
 * checks. Omitted, the output is exactly the historic transcript.
 *
 * @param findings - The findings to print, in any order
 * @param error - The command's error channel
 * @param strict - Whether warnings count as errors
 * @param pointers - The invocation's shared seen-id set, and whether the repair path takes the workspace-member form
 * @returns The effective error/warning counts
 */
export function renderCheckFindings(
  findings: readonly Finding[],
  error: (line: string) => void,
  strict = false,
  pointers?: { readonly seen: Set<string>; readonly member: boolean },
): { readonly errors: number; readonly warnings: number } {
  const { views, errors, warnings } = prepareCheckFindings(findings, strict);
  for (const view of views) {
    error(`${view.severity} ${view.id}: ${view.message}`);
    for (const line of view.lines) error(line);
    if (pointers !== undefined && !pointers.seen.has(view.id)) {
      pointers.seen.add(view.id);
      error(`  Docs: ${findingDocsUrl(view.id)}`);
      error(`  Repair: ${findingRepairPath(view.id, pointers.member)}`);
    }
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
 * Refuses a command that targets a module whose recognition evidence is
 * refused: the module stays listed with its activation unknown, so nothing
 * may be written into it or named after it. The module's own refused paths
 * print in the words the check finding prints — one wording, no new one.
 *
 * @param diagnosis - The project's diagnosis
 * @param module - The module the command targets
 * @param error - The command's error channel
 * @returns True when the module is held and the command must stop
 */
export function refuseHeldModule(
  diagnosis: ProjectDiagnosis,
  module: string,
  error: (line: string) => void,
): boolean {
  if (!diagnosis.recognitionRefused.includes(module)) return false;
  error(
    `Module "${escapeName(module)}" is held: its recognition evidence is refused (setu.E013), so whether it is activated cannot be checked.`,
  );
  const moduleDir = `src/modules/${module}`;
  for (const finding of diagnosis.findings)
    if (
      finding.kind === 'artifact-unreadable' &&
      (finding.path === moduleDir || finding.path.startsWith(`${moduleDir}/`))
    )
      for (const line of lines(finding)) error(line);
  error('Nothing was written.');
  return true;
}

/**
 * Refuses a command whose files include a barrel an earlier layout holds
 * (setu.E021, setu.E022), before anything is written.
 *
 * A generated file its barrel cannot list would answer 404, and a second run
 * after the repair would stop at that file, so nothing is written first.
 *
 * @param diagnosis - The project's diagnosis
 * @param paths - The project-relative files the command would write or remove
 * @param error - The command's error channel
 * @returns True after reporting a refusal
 */
export function refuseLegacyRegistrations(
  diagnosis: ProjectDiagnosis,
  paths: readonly string[],
  error: (line: string) => void,
): boolean {
  const blocking = blockingLegacyRegistrations(diagnosis.findings, paths);
  for (const finding of blocking) for (const line of lines(finding)) error(line);
  if (blocking.length > 0) error('Nothing was written.');
  return blocking.length > 0;
}

/**
 * How one hold cause reads in a generator's hold line: the check finding's own
 * wording for the same cause, so no second wording exists for it.
 *
 * @param reason - The blocking path and its cause
 * @returns The phrase naming the path and why it blocks
 */
function holdReasonPhrase(reason: BarrelHoldReason): string {
  const path = escapeName(reason.path);
  switch (reason.cause) {
    case 'missing-index':
      // The planner records on the reason whether `setu sync` restores the
      // file in the same run it plans a barrel (`syncRestores`): a module
      // index whose own plan is a rewrite — no refused path under its
      // module. A held index is not restored, and sync never writes a
      // `<m>.module.ts`, so neither says "restores".
      return reason.syncRestores === true
        ? `${path} is missing; setu sync restores it`
        : `${path} is missing`;
    case 'retired-suffix':
      return `${path} has the retired suffix .routes.ts, so a rewrite would drop it`;
    case 'module-registrar-missing':
      return `${path} does not export its module's registrar`;
    case 'not-a-file':
      return `${path} is not a regular file`;
    case 'unclassifiable':
      return `${path} cannot be inspected`;
    case 'link-refused':
    case 'symbolic-link':
      return `${path} is a link, so it is not read`;
    case 'outside-link':
      return `${path} is a link that does not resolve to a file inside the project, so it is not read`;
    case 'unsafe-name':
      return `${path} contains a backslash, which names a different file on each platform, so it is not read`;
    case 'unsafe-directory':
      return `${path} cannot be verified without following a link inside the project`;
    case 'depth-limit':
      return `${path} exceeds the scan limit of 8 subdirectories`;
    case 'unreadable-directory':
      return `${path} cannot be read`;
    case 'too-large':
      return `${path} is over the 1 MiB read limit`;
  }
}

/**
 * Prints the one line a generator prints when the shared hold rule leaves a
 * module barrel unchanged: the barrel, each blocking path and why, that the
 * new module, route or view is not active yet, and the next step. The refused
 * evidence itself also prints through the check findings it belongs to.
 * `setu sync` prints its own findings and no such line.
 *
 * @param barrel - The barrel the writer left unchanged, relative to the root
 * @param reasons - One reason per blocking path, from the shared hold rule
 * @param added - What the run generated: the schematic kind and its name
 * @param error - The command's error channel
 * @param at - The ` --dir=…` the advised command needs, or `''`
 */
export function renderHeldBarrel(
  barrel: string,
  reasons: readonly BarrelHoldReason[],
  added: { readonly kind: string; readonly name: string },
  error: (line: string) => void,
  at = '',
): void {
  const phrases = reasons.map(holdReasonPhrase);
  error(
    `Held ${escapeName(barrel)}: ${phrases.join('; ')}. The new ${escapeName(
      added.kind,
    )} "${escapeName(added.name)}" is not active yet: run setu sync${at} after fixing the named path.`,
  );
}

/**
 * Warns, before `setu sync` or `setu generate` rewrites a CLI-owned file, which
 * statements and comments the rewrite removes (plan §3.6): each statement on disk
 * that appears nowhere in the render, then each comment the render lacks. A file
 * whose rewrite only restores or reorders statements gets no warning: nothing of
 * the developer's is lost. A multi-line entry prints one indented line per source
 * line, so a removed block comment stays readable instead of escaping its
 * newlines; every piece still passes `escapeName`, which escapes the other
 * control characters (terminal escape injection from file contents).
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
    for (const entry of removed)
      for (const piece of entry.split(/\r?\n/)) sink(`    ${escapeName(piece)}`);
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

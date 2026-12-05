# Milestone 143g — `setu check` and CLI-owned files (`@setu-ts/cli`)

> **Status:** Planning. Branch: `feat/m143g-setu-check-cli-owned-files`. `develop` and `main` are
> protected; all work (implementation and fixes) stays on this one branch until it merges through a
> single PR into `develop`. **Implemented only after M143d merges** (CLI lane order b, d, g, e, f,
> k, j). The twelve design decisions D1–D12 were **decided by the maintainer on 2026-11-29: option A
> for each** ("Yes, all twelve"); §10 keeps the option tables as the record. Nothing is implemented
> until M143d merges and the maintainer names the implementer of each piece (§5.1). Plan review 2
> (2026-11-29) raised five further questions, **D13–D17, decided by the maintainer on 2026-11-29:
> option A for each** ("Yes, all five"; §3.16, §10). Revised after independent plan reviews 1 and 2
> (2026-11-29).

## 0. Objective & scope

`setu check` is the gate every later CLI letter tests against (ROADMAP "Order between lanes": M143g
runs before M143e and M143f so each wiring fix there has a failing `setu check` as its test). Today
it passes real mis-wiring (a plugin a starter already registers, a module service registration
removed from its CLI-owned index, a plugin factory called but never registered) and fails correctly
wired applications (a computed `pagePolicies` key, a re-exported `createApp`, a data-only module a
page shares, a page-policy middleware). `setu sync` drops a module and hand edits without saying so.
This letter makes the check's answer match what the application does at boot, and makes every
rewrite of a CLI-owned file say what it removes.

- **In scope:** V12-130 (remaining half), V13-146, V13-7, V13-47, V13-48, V13-49, V13-157, V13-158,
  V13-162, V13-194 — all `packages/cli`, its tests, its README, and the shared files every letter
  touches (`CHANGELOG.md`, `docs/upgrading.md`, `docs/cli.md`, the ROADMAP Progress row, the
  `CLAUDE.md` status line).
- **NOT this milestone:**
  - `add` wiring that is incomplete — M143e (it will use the gates fixed here as its tests).
  - `generate` output that is wrong or unwired — M143f, except what V13-194 needs (§3.12: one
    schematic or one schematic change, D11 A: a new `setu g policy`).
  - Agent-brief text (`src/agents/rules.ts`) — M143k (V13-189 owns the brief's `pagePolicies` rule).
  - Documentation outside `packages/cli` and `docs/cli.md` — M143n.
  - Anything in `packages/react-router-plugin`, `starters` or `kernel` (other lanes). The kernel's
    `Duplicate plugin name` message (`packages/kernel/src/registry/plugin-resolver.ts:112`) is read,
    not changed.

### Rows, as registered (`smoke/DEFECTS.md`) and the finding they leave

| Row     | Registered defect (short)                                                                                                                                                      | What the source shows today                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V12-130 | E017 refuses server-only modules; no shared data-module place. Partial: `.server` half fixed; a data-only module under `src/` imported by value from `app/lib/` is still E017. | `page-imports.ts:60` `TOKEN_MODULE` is the only value-import exemption; `.server` files and directories are skipped (`:64-65`, `:423-445`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| V13-146 | `sync` drops a module from `src/modules/index.ts` when the module's `index.ts` is deleted; exits 1 but writes; routes 404.                                                     | Functional mode: `module-scanner.ts:172-177` makes a dir a candidate only if it has `index.ts` or `<m>.controller.ts`; with the index deleted a controller module is `skipped` (E007, `:179-191`) and a page-only module from `g module --page` (token, service, no controller, `schematics/module-full-stack.ts:619-623`) is not a candidate at all — no finding. `sync.ts:150-163` renders the activation barrel from `diagnosis.modules`, so both are dropped. Class-based mode is not affected: identity is `<m>.module.ts` (`:194-226`) and `sync.ts:164-169` already re-renders a deleted index.                                                                                  |
| V13-7   | One computed key in `setu.config.ts` (`pagePolicies: { [ROUTE_ID]: … }`) makes check give up on the whole config (W001).                                                       | `devtool/sources.ts:430-450` `indexesValue` stops on a computed key directly after `{` or `,` (deliberate, "audit round 6 and 7", `:462-466`); `sources.ts:633` returns the stop; `diagnose.ts:330-358` collapses the unwired/unclassifiable findings into one W001.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| V13-47  | check passes a starter-owned plugin registered again by hand; boot fails "Duplicate plugin name".                                                                              | `wiring.ts:138-186` only asks "is an installed plugin registered at all"; nothing asks "registered twice". `starter-arms.ts` knows which arms a starter always registers (every arm not in `GATED_STARTER_ARMS`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| V13-48  | Removing a module's service registration from its CLI-owned `index.ts` passes check; every route answers 500.                                                                  | `barrel-drift.ts:146-219` compares import specifier sets and route-registrar calls only. The service registration (`seams/modules.ts:64-74`, `services.register(TOKEN, requestService(factory))`) is never compared.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| V13-49  | W006 counts any call of a plugin factory as a registration (`const v = ViewPlugin()` never registered passes).                                                                 | `wiring.ts:152-164`: `calledOutsideImports(config, name) === false` is the whole test.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| V13-157 | Non-ASCII names accepted (`names.ts:202` `\p{ID_Start}`) but barrels and Docker break.                                                                                         | ASCII identifier classes or `\b` symbol regexes in seven files: `barrel-drift.ts:35-36,203`, `wiring.ts:15,25,36,45,97,123`, `modules.ts:28,49,68,70`, `artifact-scanner.ts:196`, `reference-mask.ts:128,153-155`, `devtool/sources.ts:474,480,625,873,1089,1313,1326`, `utils/import-specifiers.ts:185-187`. README `docker build -t ${projectName}` (`templates/project-files.ts:2259`). The Unicode acceptance is deliberate (`names.ts:100-106`, `177938a2d`).                                                                                                                                                                                                                      |
| V13-158 | Hand edits inside a CLI-owned listing are dropped silently by the next generate or sync; a route file outside the generated barrel passes check.                               | `writeFiles` rewrites a `managed` file without comparing (`file-writer.ts:351-383`, `findExisting` skips managed paths); barrel checks are set comparisons only; files not matching a family suffix are never read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| V13-162 | A `setu.config.ts` that re-exports `createApp` gets E006 (exit 1) instead of W001.                                                                                             | `wiring.ts:49-58` `classifyWiring`: a classifiable config with no reference is `unwired`, and `wiringFinding` (`:85-108`) reports it; nothing recognises `export { createApp } from …`. The same config also gets W006 for every installed provider today (`:152-164`, `calledOutsideImports` is `false`, not `undefined`).                                                                                                                                                                                                                                                                                                                                                             |
| V13-194 | No generated home for a page-policy middleware; a non-global one in `src/middleware/` fails check (E005 if referenced in config, E001 if it lacks the barrel's export).        | `seams/middleware.ts:36-38` requires `<NAME>_MIDDLEWARE_PRIORITY` and `<camel>Middleware`; `artifact-scanner.ts:327-342` reports E005 on any mention in config. `setu g guard` writes `src/guards/<kebab>.guard.ts`, but only with `auth-plugin` installed (`schematics/registry.ts:164`) and its body is always `requirePermission('<kebab>')` (`schematics/guard.ts:61-63`); the full-stack template installs no plugins (`templates/full-stack.ts:240`). The template's own guard is React Router route middleware, `app/server/require-user.server.ts` (`templates/full-stack-app-files.ts:258,564`), which is where the reporter moved theirs (`smoke/X112-FINDINGS.md`, V13-194). |

## 1. Contracts verified from SOURCE (not names)

All paths under `packages/cli/src/` unless marked. Line numbers are `origin/develop` at `20c13363a`;
§5.2 says which move when M143d lands.

| Reference                    | Source (file:line)                                                                                                                                                        | Verified surface / fact                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Finding ids                  | `diagnostics/ids.ts:5-30`                                                                                                                                                 | Append-only map `kind → id`; last error `E018`, last warning `W007`. "Ids are never reused" (`docs/cli.md`, paragraph after the id table). New kinds take `E019+` / `W008+`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `Finding` union              | `diagnostics/diagnose.ts:27-113`                                                                                                                                          | Typed facts; renderers own prose (`render.ts`). `barrel-drift` carries `unlisted`/`stale`/`uncalled`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `diagnoseProject`            | `diagnostics/diagnose.ts:134-384`                                                                                                                                         | Read-only; reads `setu.config.ts` once through `readBarrel` (1 MiB bound, `barrel-drift.ts:14-32`); collapse `:330-365` folds only `unwired` findings with outcome `unclassifiable`; calls `unregisteredPluginFindings` whenever the config is a readable source (`:328`), so W006 is not collapsed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Tolerant reference mask      | `diagnostics/reference-mask.ts:6-178`; `devtool/sources.ts:550-642`, `:430-450`                                                                                           | Hand-written lexer; `maskSourceDiagnosis` stops on any word in `UNDECIDABLE_IDENTIFIERS` (`sources.ts:142-164`, 19 entries: `Object`, `Reflect`, `Proxy`, `constructor`, `prototype`, `__proto__`, `setPrototypeOf`, `defineProperty`, `defineProperties`, `__defineGetter__`, `__defineSetter__`, `__lookupGetter__`, `__lookupSetter__`, `globalThis`, `self`, `window`, `eval`, `Function`, `require`; no `with`), on a computed bracket (`:633`), on `import(` and on an unreadable specifier (`:634-642`).                                                                                                                                                                                                                                                                                          |
| Strict lexer                 | `diagnostics/wiring.ts:34-46`                                                                                                                                             | `strictlyCalledOutsideImports` / `strictlyReferencedOutsideImports` for automatic edits (`setu workspace broker\|rpc`). Unchanged by this letter.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Wiring classification        | `diagnostics/wiring.ts:13-26`, `:49-58`, `:85-108`                                                                                                                        | `referencedOutsideImports`, `calledOutsideImports`, `classifyWiring` → `wired`/`unwired`/`unclassifiable` by regex over the masked, import-stripped config; `wiringFinding` builds E006/W001.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| W006                         | `diagnostics/wiring.ts:138-186`; `importedCallNames` `:115-128`                                                                                                           | Candidates = `ZERO_CONFIG_WIRINGS` ∪ `CONFIGURED_PROVIDERS`; skips starter arms; quiet only when `calledOutsideImports` is `undefined` (unclassifiable).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Starter arms                 | `utils/starter-arms.ts` (`REST_ARMS`, `MICROSERVICE_ARMS`, `FULL_STACK_ARMS`, `GATED_STARTER_ARMS`, `composingStarter`)                                                   | Arms not in `GATED_STARTER_ARMS` are always registered by the starter. `starterArmSet` (`commands/starter-options.ts:181-200`) reads the arm through `maskSourceCode`. `test/unit/starter-arm-wiring.test.ts` keeps the gated list in step with the starters' sources.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Named plugin instances       | `packages/cache-plugin/src/plugin/cache-plugin.ts:80`; `packages/messaging-plugin/src/plugin/messaging-plugin.ts:200-208`; `packages/database-plugin/src/plugin/*.ts:117` | Each derives its plugin name from an optional `name` option (`options?.name ?? 'default'`, `createPluginName(instanceName)`), so `CachePlugin({ name: 'sessions' })` beside a starter's cache is a second, valid plugin.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Kernel duplicate refusal     | `packages/kernel/src/registry/plugin-resolver.ts:112`                                                                                                                     | Startup throws `Duplicate plugin name '<name>'`, naming the starters. A duplicate is a boot failure, the shape `setu check` exists to catch before boot.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Barrel comparison            | `diagnostics/barrel-drift.ts:78-143`, `:146-219`                                                                                                                          | Linear specifier parser (M118 audit F1); set comparison by family suffix; registrar "uncalled" via `referencedOutsideImports`; `isIdentifierSafe` gates the registrar check (`:195`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Module index renderer        | `seams/modules.ts:42-146`                                                                                                                                                 | `renderRegistrar` writes the marker line, the imports, the optional service registration (`:64-74`) and one call per controller.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Activation barrel renderer   | `seams/modules.ts:149-157`; `schematics/module-barrel.ts` (`renderModuleBarrel`)                                                                                          | Rendered from `diagnosis.modules`; a skipped or non-candidate module is absent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Module scan                  | `utils/module-scanner.ts:122-233`                                                                                                                                         | Functional candidates `:172-177`; kebab admission by `isKebabIdentifier` (`:178`, `:194`, E008); class-based identity `<m>.module.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Full-stack module files      | `schematics/module-full-stack.ts:619-648`                                                                                                                                 | `<m>.types.ts`, `<m>.service.ts`, `<m>.token.ts`, `<m>.controller.ts` only with `--api`, `index.ts`, tests.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `sync`                       | `commands/sync.ts:53-222`                                                                                                                                                 | Refuses duplicate names (`:83`); writes nothing but the transport module on E012 (`:87-117`); plans every managed barrel, formats with the project's Prettier (`formatForTarget`), writes with `writeFiles`, re-diagnoses, exits 1 on any error. Holds a family back only for E013 (`:122-148`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Managed writes               | `utils/file-writer.ts:90-104`, `:351-383`                                                                                                                                 | `managed: true` skips the collision check; `ownedMarker` refuses a file that no longer starts with the marker. No comparison of contents.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| E017 page scan               | `diagnostics/page-imports.ts:57-65`, `:229-241`, `:619-663`                                                                                                               | Pages are transformed by esbuild, then lexed; exemptions: `import type`, `TOKEN_MODULE`, React Router `.server` rules (lexical and real path). E018 cap: 4,096 directories walked (`docs/cli.md` E018 row).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Localization browser subpath | `packages/localization-plugin/README.md:15-18`; `package.json` `exports` `['.', './format']`                                                                              | `@setu-ts/localization-plugin/format` is the documented import-free browser subpath; the package root is the server plugin.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Middleware seam              | `seams/middleware.ts:22-48`                                                                                                                                               | Barrel imports `<SCREAMING>_MIDDLEWARE_PRIORITY` and `<camel>Middleware` and adds each to the global pipeline; the priority export exists to detect a pre-seam middleware (`:26-31`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Guard schematic              | `schematics/guard.ts:17-65`; `schematics/registry.ts:164`; `seams/registry.ts:10-17`                                                                                      | Requires `auth-plugin`; `src/guards/<kebab>.guard.ts`, `require<Pascal>(): MiddlewareFunction` returning `requirePermission('<kebab>')`; deliberately not a seam.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `PagePolicy`                 | `packages/react-router-plugin/src/interfaces/index.ts:93-98`                                                                                                              | `{ middleware: readonly MiddlewareFunction[]; on?: 'action' \| 'all' }` — kernel middleware `(ctx, next)`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Names                        | `utils/names.ts:117-123`, `:155-163`, `:168-179`, `:202-205`                                                                                                              | `isIdentifierSafe` (Unicode identifier forms, ASCII letter in kebab), `isPathSegmentSafe` (`\p{L}\p{N}` segments), `IDENTIFIER_NAME_RULE`, `PROJECT_NAME_RULE`. Callers beyond the generators: `module-scanner.ts:178,194`, `artifact-scanner.ts:266`, `barrel-drift.ts:195`, `commands/add.ts:2344`, `workspace/manifest.ts:346-349`. Refusal texts: `commands/new.ts:750`, `generate.ts:280,353`, `app.ts:550`, `adopt.ts:217`, `library.ts:137`, `examples/new.ts:139`. `deriveNames` is public (`src/index.ts:44`).                                                                                                                                                                                                                                                                                  |
| Docker tag in README         | `templates/project-files.ts:2259-2260`                                                                                                                                    | `docker build -t ${projectName} .` and `docker run … ${projectName}` with the raw project name.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Parsers in reach             | `packages/cli/package.json` (`prettier ^3.9.10`); `pnpm-lock.yaml` (`@babel/parser@7.29.14`, transitive); `utils/prettier-format.ts:42-50`                                | Measured 2026-11-29 on this machine, ~1 MiB of distinct `const` lines: direct `@babel/parser` (`plugins: ['typescript']`) 180 ms; Prettier's bundled `babel-ts` 455 ms; Prettier's `typescript` 28.8 s (quadratic). A real `apps/*/setu.config.ts` (5 KB) parses in 7 ms. Prettier's `babel-ts` accepted a redeclared `const a` that `@babel/parser` refused (Prettier parses with error recovery). `@babel/parser` (2.1 MB) depends on `@babel/types` (3.1 MB) and two helpers (`pnpm-lock.yaml:10016-10018`), about 4.8 MB in all. Babel overflows at about 500 nested brackets (300 parses, 500 throws). Without the `decorators` plugin it refuses TC39 decorators. Prettier is loaded by bare `await import('prettier')` from the CLI's own module, so it resolves from the CLI, never the project. |
| Dependency ranges            | `scripts/node-dependency-ranges.ts:26` (`EXTERNAL_RANGES`)                                                                                                                | Every external dependency of a published package needs a range here, or the generator refuses.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `forEachProject`             | `commands/check.ts:75`                                                                                                                                                    | M143d adds a trailing `command` parameter (§5.2); every M143g call site passes it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                                                                          | Resolution (picked side)                                                                                                    | Doc deliverable (same PR)                                                                                                                                          |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C1  | `docs/cli.md` id table says W006 is "an installed plugin has no call in `setu.config.ts`", which is the V13-49 behaviour, while the ROADMAP outcome says the check fails "a factory call that registers nothing". | The ROADMAP outcome (§3.4).                                                                                                 | `docs/cli.md` W006 row and `packages/cli/README.md` `setu check` section reworded to the registration rule §3.4 settles.                                           |
| C2  | `docs/cli.md` says an unclassifiable config gives W001, while a re-exported `createApp` gives E006 (V13-162).                                                                                                     | The docs (§3.2): a config whose wiring lives elsewhere is not "unwired".                                                    | `docs/cli.md` W001 row names the re-export case and says W006/E019 are not reported for it.                                                                        |
| C3  | `docs/cli.md` "Barrels are compared as sets of names" versus V13-48/V13-158 (a service registration and a hand edit are not names).                                                                               | The rows (§3.5): a CLI-owned file is compared by structure; formatting, quotes and import order still pass.                 | The paragraph after the id table rewritten to the §3.5 rule, **stating that reordering or editing the statements inside a registrar now fails E003**; new id rows. |
| C4  | `docs/cli.md` E017 paragraph: "A page may import kernel code only as `import type` or from a `*.token.ts` module", against the localization README's advice that a hydrated component shares a catalogue.         | D10 A (decided 2026-11-29, §3.11): `src/shared/` is the shared place, checked transitively; the E017 row states it exactly. | `docs/cli.md` E017 row and paragraph; the `module-full-stack.ts` page JSDoc text (`:225-228`) that repeats the rule.                                               |
| C5  | `docs/cli.md:1236-1243` "Computed access, reflection, dynamic execution/imports and ambiguous syntax still stop classification".                                                                                  | §3.1: a computed key in an object literal and a literal-keyed access classify; the undecidable list is the one in §3.1.     | That paragraph rewritten to the §3.1 list.                                                                                                                         |
| C6  | `docs/cli.md:1245-1253` "It cannot fix a finding that is not a barrel (… an inactive module)".                                                                                                                    | §3.7: `sync` now restores a deleted module index.                                                                           | The sync paragraph names the restore and the hand-edit warning (§3.6).                                                                                             |
| C7  | `docs/cli.md:1256` "its parsers are linear in the size of what they read".                                                                                                                                        | Still true with `@babel/parser` (measured linear), plus the 16 MiB total bound (§3.1).                                      | The sentence names the parser and both bounds.                                                                                                                     |
| C8  | ROADMAP M143g outcome: "`setu check` fails on … a factory call that registers nothing", while W006 is a warning.                                                                                                  | W006 stays a warning (D4 A).                                                                                                | ROADMAP M143g outcome reworded in this PR: "warns on a factory call whose result is discarded".                                                                    |

## 3. Design decisions

Each subsection states the chosen mechanism and the test that asserts it. Every decision marked Dn
was put to the maintainer with its option table (§10) and decided on 2026-11-29: option A for each
of D1–D12.

### 3.1 A parser for `setu.config.ts` and for CLI-owned files — decided (D1 A, maintainer 2026-11-29)

- **Decision (A, maintainer 2026-11-29):** `setu check` parses `setu.config.ts` and the CLI-owned
  files it compares with `@babel/parser`, added as a direct dependency of `@setu-ts/cli` at the
  version the lockfile already holds (`7.29.14`), with an `EXTERNAL_RANGES` entry in
  `scripts/node-dependency-ranges.ts` **and** an `OVERRIDES` entry (`package: 'packages/cli'`,
  `kind: 'regular-dependency'`, with its reason) beside Prettier's
  (`node-dependency-ranges.ts:162-168`): the manifest generator classifies a dependency reached only
  by a dynamic `import()` as an optional peer (`scripts/node-manifests.ts:19-22`), which a project's
  `npx @setu-ts/cli` would not install. Then `node scripts/node-manifests.ts --write`,
  `pnpm install`, and `node scripts/node-manifests.ts --check`. Options: `sourceType: 'module'`,
  `errorRecovery: false`,
  `plugins: ['typescript', 'decorators', 'sourcePhaseImports', 'deferredImportEvaluation']`
  (`decorators` is the TC39 form the framework uses since M76; the probe refused `@D() class A {}`
  without it). Any other syntax Babel refuses is W001. It is loaded through an internal seam
  `loadConfigParser()` in a new module `diagnostics/config-ast.ts`, by a literal
  `await import('@babel/parser')` awaited inside a `try` (CLAUDE.md "a lazily-loaded optional dep
  must ACTUALLY load"), so the specifier resolves from the CLI's own module, never from the checked
  project.
- **What moves onto the parser, by function:** `classifyWiring` and `wiringFinding`
  (`wiring.ts:49-58`, `:85-108`) — so **both** `check`'s findings and `generate`'s
  `generateWiring`/`moduleWiring` (`diagnose.ts:238-243`, `:264-277`), which are built by the same
  `wiringFinding`, read the AST (D14 A, decided 2026-11-29); `unregisteredPluginFindings` (W006);
  E019's arm lookup; the W001 collapse's stop, which becomes the AST's first undecidable node (its
  `reason` and line) instead of `referenceDiagnosis`'s stop (`diagnose.ts:329-336`). **What stays
  lexical, unchanged:** E005 hand-registration (`artifact-scanner.ts:327-342`), the legacy-registrar
  notice, E015 (`lexImportSpecifiers`), `moduleActive` (`modules.ts:65-71`), `composingStarter`,
  `starterArmSet` (used by `add`/`generate` edits), and the strict lexer for automatic edits. The
  tolerant mask (`reference-mask.ts`) then has no read-only caller left in `diagnose.ts` except
  E005's config read, which uses `mentionsSymbol` on the raw text.
- **Undecidable constructs** stay W001, as data, each with a parity row:
  - every name in `UNDECIDABLE_IDENTIFIERS` (`sources.ts:142-164`, 19 entries) used as an identifier
    or a property name;
  - a computed member access whose key is not a string or numeric literal (`barrels[name]`). A
    literal key that is not itself one of those 19 names stays decidable, as today
    (`env['JWT_SECRET']`, `argv[2]`; `check-wiring.test.ts:104-115`);
  - `import(` with any argument;
  - an import specifier `isRecognizedSpecifier` refuses (`sources.ts:230-242`: anything but a
    relative path or a known `@setu-ts/*` package), as the mask does today (audit rounds 5 and 6) —
    kept (D13 A, decided 2026-11-29);
  - a `with` statement (Babel refuses it in module code anyway).
- **Computed keys (V13-7):** a computed property key in an object literal is an expression like any
  other; its identifiers are references. `{ [ROUTE_ID]: policy }` references `ROUTE_ID` and `policy`
  and is classifiable.
- **Bounds and failure:** the 1 MiB read limit per file stays; the total bytes parsed per run are
  bounded at 16 MiB (config plus every CLI-owned file compared), and files past the bound are E004
  `too-large`. The parse is synchronous, so no time limit is enforced at run time; the measured cost
  (0.18 s at 1 MiB) is asserted in a test. Babel overflows the stack at about 500 nested brackets
  (measured 2026-11-29: 300 parses, 500 throws `RangeError`); the parse **and** every walk over its
  AST (`config-ast.ts`, `managed-files.ts`) run inside one `try` that turns a `SyntaxError` or a
  `RangeError` into W001 on the config (construct `could not parse: <message>`, Babel's line) or
  E004 on a CLI-owned file; never a pass.
- **Why:** V13-7 is the second patch to the same hand-written classifier (V12-32 was the first), and
  the review history for this area says to stop at the second fix and use a parser (setu-review
  RULES §3, 2026-11-12, #582). V13-47, V13-49 and V13-162 ask structural questions a regex over a
  mask answers only approximately.
- **Test home:** `test/unit/diagnostics/config-ast.test.ts` (new): a parity table built from every
  construct today's tests cover — `test/unit/check-wiring.test.ts`, `starter-arm-wiring.test.ts`,
  `plugin-wirings.test.ts`, `seam-wiring.test.ts`, the `transportPlugins` and Workers `waitUntil`
  cases in `wiring.ts:146-154` — plus every `UNDECIDABLE_IDENTIFIERS` entry (iterated from the set)
  and every refused specifier shape; a second table of the answers D1 changes **on purpose**
  (computed object keys, the D2 re-export spellings), each with the old and new answer; decorators
  and `import source`/`import defer` parse; a syntax error, a 500-deep nesting inside the parse and
  a deep AST inside a walk each yield W001 with a line; the 16 MiB total bound; the measured cost
  (minimum of interleaved samples); the seam with an injected parser for the load-failure branch,
  plus one guarded real `import('@babel/parser')` test. `test/unit/generate-command.test.ts`: on a
  V13-7 config and a V13-162 config, `setu g controller x` prints no "could not classify" and no
  "not wired" notice. Scaffold gate: §3.13.

### 3.2 V13-162 — a re-exported `createApp` is W001, not E006 — decided (D2 A, maintainer 2026-11-29)

- **Decision (A, maintainer 2026-11-29):** the config is treated as one whose wiring lives elsewhere
  when `createApp` is exported from another module, in any of these spellings:
  `export { createApp } from '<spec>'`, `export { x as createApp } from '<spec>'`,
  `export { default as createApp } from '<spec>'`, `import { createApp } from '<spec>'` (or
  `import { x as createApp }`) followed by `export { createApp }`, and `export * from '<spec>'`
  **only when the config declares no local `createApp`**. Then every config wiring finding (E006,
  W001) collapses into the one W001 (`diagnose.ts:330-358`) with the construct
  `re-exported createApp from <spec>` and its line, and **W006 and E019 are not computed for that
  config** (the W001 text names the installed providers it cannot check, as it names barrels today).
  The check does not follow the re-export. `--strict` turns it into a failure as it does every W001.
  A config with a local `createApp` and an unrelated `export *` is checked normally.
- **Why:** it is the documented behaviour (C2). Under D1 A the re-export config parses cleanly with
  no starter import, so without the explicit rule every installed provider would get W006 (it
  already does today).
- **Test home:** `test/unit/diagnose.test.ts`: the five spellings each give one W001 with the
  construct, no E006, **no W006** with providers installed, no E019; `export *` beside a local
  `createApp` is checked normally; a config that re-exports something else and still wires its
  barrels is unchanged.

### 3.3 V13-47 — a plugin registered twice is an error — decided (D3 A, maintainer 2026-11-29)

- **Decision (A, maintainer 2026-11-29):** new finding `plugin-registered-twice`, id
  **`setu.E019`**, error, on `setu.config.ts`. Inputs:
  - **Which factory each arm stands for:** a new table `STARTER_ARM_FACTORIES` in
    `utils/starter-arms.ts`, package → factory symbol, for **every** arm of the three starters
    (today `GATED_STARTER_ARMS` names only the gated ones; `ConfigPlugin`, `LoggerPlugin`,
    `HttpSecurityPlugin`, `DecoratorPlugin` and the other always-registered arms are in no table).
    `test/unit/starter-arm-wiring.test.ts` reads the starters' sources
    (`packages/starters/*/src/app.ts`, `from-config.ts`) and keeps the table in step, as it does for
    the gated list.
  - **Registered, provably:** unlike W006 (§3.4), E019 counts a hand call only when its value
    provably reaches a registration: it is an argument of a `.register(…)` call, or bound to a
    `const` that is (one hop), or an element of an array literal passed to `.register(…)`. A call
    whose fate the reader cannot follow is not counted, so an unused helper never raises the error.
    Factories are matched through named imports, aliases and namespace imports
    (`import * as cache from '@setu-ts/cache-plugin'; cache.CachePlugin()`). The package need not be
    in `installed`: an import of it is enough.
  - **Reported** when such a call exists and the config composes through a starter whose arm for
    that package is always registered, or is gated and set (read from the starter call's options
    object through `config-ast.ts`).
  - **Exempt — named instances.** The packages whose plugin name derives from a `name` option are
    kept as data with each one's default: `cache-plugin` (`'default'`, `cache-plugin.ts:80`),
    `database-plugin` (`'default'`, `database-plugin` `:117`), `messaging-plugin` (unset or empty,
    `messaging-plugin.ts:200-208`), `queue-plugin` (unset or empty, `queue-plugin.ts:170`). The hand
    call is exempt when its options carry a `name` that is not a literal equal to that default (a
    non-literal `name` is exempt), when its argument is opaque (a variable, a spread, a call), or
    when the starter's own arm options carry a `name` that is not the default (then the starter's
    instance is the named one and a nameless hand call is the default). A literal default name
    (`CachePlugin({ name: 'default' })`, `QueuePlugin({ name: '' })`) is reported.
  - Two inline registrations of the same factory are not reported (D3 B was not chosen). The text
    names the starter, the arm and the line, and says to configure it through the arm (matching the
    kernel's message). Silenceable by bare id or by path `setu.config.ts`.
- **Test home:** `test/unit/check-wiring.test.ts`: a table over every always-registered arm of each
  starter (from `STARTER_ARM_FACTORIES`); one set gated arm and one unset gated arm (no finding);
  named, aliased and namespace imports; the named-instance table iterated: a non-default literal
  name (exempt), the default literal name (reported), a non-literal name (exempt), a starter arm
  that carries a name (nameless hand call exempt); an opaque argument (no finding); a factory
  returned from an uncalled helper (no finding). `test/unit/starter-arm-wiring.test.ts`: the table
  matches the starters' sources. Scaffold gate: §3.13 row V13-47.

### 3.4 V13-49 — W006 warns on a factory call whose result is discarded — decided (D4 A, maintainer 2026-11-29)

- **Decision (A, maintainer 2026-11-29), made precise:** D4 A says unknown flow counts as
  registered, so W006 warns only when the call's result is **provably discarded**:
  1. the call is an expression statement (`ViewPlugin();`), or
  2. the call initialises a `const` binding that is never read anywhere in the config. Every other
     shape counts as registered: a `register(…)` argument, an array element (including the starters'
     own conditional-spread idiom `...(cond ? [X()] : [])`), a ternary, a `let`, two or more `const`
     hops, a helper's return value, an object property. That is the "one `const` hop" of D4 A for
     the discard case, and the whole of "unknown flow counts as registered" otherwise. The text is
     "is called but its result is never used" with the line. The existing "no call at all" W006 is
     unchanged.
- **Test home:** `test/unit/check-wiring.test.ts`: the V13-49 case (rule 2); a bare `ViewPlugin();`
  (rule 1); a `const` read by a later `register` (no finding); the conditional-spread idiom, a
  ternary, a `let`, two hops, a helper return (no finding each); `ZERO_CONFIG_WIRINGS` and
  `CONFIGURED_PROVIDERS` iterated as data.

### 3.5 V13-48 and V13-158 (check half) — a CLI-owned file is compared with what `sync` would write — decided (D5 A, maintainer 2026-11-29)

- **Decision (A, maintainer 2026-11-29):** for every CLI-owned file `sync` renders — each seam
  barrel, each module `index.ts`, `src/modules/index.ts`, and in a workspace member the transport
  module `src/transport/index.ts` (`sync.ts:121`) — the check renders the expected contents from the
  same inputs `sync` uses and compares the two **parsed** files (§3.1 parser): `loc`, `range`,
  `start`, `end`, `extra` and comments removed, so formatting, quote style, parentheses and trailing
  commas do not count; import declarations compared as a set; every other top-level statement and
  every statement in a registrar body compared **in order**, so reordering calls inside a registrar
  fails (C3 says so).
- **Which files are compared:** only files that exist. A family `sync` holds back (E013, or an
  unsafe directory, `sync.ts:122-148`) is not compared. An absent barrel is not compared: the
  existing E003 `unlisted` already reports its artifacts.
- **What counts as an edit:** the existing set comparison (`stale`, `unlisted`, `uncalled`) runs
  first. `edited` is computed only when all three are empty, so a deleted artifact's leftover import
  or call is reported once, as `stale`, never as a hand edit too. Then a difference is
  `barrel-drift` (E003) with a new field `edited`, listing each statement present on one side only,
  printed as its first source line. A CLI-owned file that does not parse is E004
  (`reason: 'unclassifiable'`), as an unreadable barrel is today. The comparison never normalizes
  across statement boundaries (the #582 class).
- **Test home:** `test/unit/diagnostics/managed-files.test.ts` (new): Prettier- and `deno fmt`-
  formatted renders pass; import order and quotes pass; removed service registration fails (V13-48);
  one added statement fails (V13-158); two calls swapped fail; two statements joined on one line are
  compared as two; an unparsable file is E004; a held-back family and an absent barrel are not
  compared; a deleted artifact gives `stale` only, no `edited`; a hand-edited transport module is
  `edited`. `test/unit/barrel-drift.test.ts`: the `edited` field and that existing set cases are
  unchanged. Scaffold gate: §3.13 rows V13-48 and V13-158.

### 3.6 V13-158 (write half) — `sync` and `generate` say what they drop — decided (D6 A, maintainer 2026-11-29)

- **Decision (A, maintainer 2026-11-29):** before `sync` or `generate` rewrites a CLI-owned file
  that §3.5 finds `edited`, it prints `warning: <file> had hand edits; rewriting it removes:` and
  each removed statement's first line, then writes as today. `--dry-run` prints the same lines. No
  refusal: the file's first line says it is CLI-owned. A file that does not start with the CLI's
  marker line is not CLI-owned and is never rewritten by this path (§3.15, D16).
- **Test home:** `test/unit/sync-command.test.ts` and `test/unit/generate-command.test.ts`: the
  warning names the removed line; an unedited file prints no warning; dry run prints it and writes
  nothing.

### 3.7 V13-146 — `sync` regenerates a deleted functional module `index.ts` — decided (D7 A, maintainer 2026-11-29)

- **Decision (A, maintainer 2026-11-29), functional mode only:** the candidate rule at
  `module-scanner.ts:172-177` widens to: a kebab directory under `src/modules/` holding `index.ts`,
  **any** `*.controller.ts`, or `<m>.token.ts` (a page-only module, `module-full-stack.ts:619-623`).
- **Scan result:** `ModuleScan` gains `indexMissing: readonly string[]` — the candidates whose
  `index.ts` is **absent**. Such a module is also in `names` (so `diagnosis.modules`,
  `moduleArtifacts` and the activation barrel keep it) and gets an E007 finding (`module-skipped`,
  `missing: 'index.ts'`, `legacy: false`) with the hint `run setu sync to restore it`. `sync`
  renders the missing index with `renderModuleIndex` from the module's admitted artifacts. A present
  index without the registrar export is §3.15.
- **Class-based mode** needs no fix (`sync.ts:164-169` already restores the index); its test is a
  regression guard and is not one of the failing-first tests.
- **Test home:** `test/unit/sync-command.test.ts`: deleted index restored and still activated for a
  controller module, a module whose only controller is not `<m>.controller.ts`, and a page-only
  module from `g module --page` (failing first on unfixed source for all three); check before the
  sync reports E007 with the hint; class-based regression guard.
  `test/unit/diagnostics-modules.test.ts`: `indexMissing` contents. Scaffold gate: §3.13 row
  V13-146.

### 3.8 V13-158 (second half) — a route file no barrel lists — decided (D8 A, maintainer 2026-11-29)

- **Decision (A, maintainer 2026-11-29):** scope is the controller families only: `src/controllers/`
  (flat layout) and each `src/modules/<m>/` directory. A `.ts` file there that matches no family
  suffix, is not `index.ts` and is not a test file (`*.test.ts`), is read with the §3.1 parser; if
  it exports a function declaration or `const` named `register<Pascal>Routes`, and no file in that
  directory imports it, it is reported as `artifact-unlisted` (W005, warning) with a new payload
  field `reason: 'unlisted-registrar'` and the text "is not a `.controller.ts` file, so no barrel
  lists it; rename it to `<name>.controller.ts`". Reading counts toward the §3.1 total bound.
- **Interpretation note:** the smoke row (X111 NC4) has no repro text beyond the sentence; the
  maintainer chose this reading (D8 A, 2026-11-29).
- **Amended in review (maintainer, 2026-12-04).** Review rounds showed that judging re-export and
  import shapes either missed unlisted routes or advised renames that register routes twice. The
  maintainer settled the rule in three steps. Only a registrar the file plainly defines counts: a
  function declaration, or a `const` holding a function or arrow expression, exported directly or by
  name (option D′; classes dropped by the maintainer on 2026-12-05, since the barrel calls a
  registrar and calling a class throws). A file that `setu.config.ts` or any scanned file reaches,
  in the forms below, is used (option D, widened in review to every scanned directory and to
  `import()`; an unreadable config or scanned file reports nothing). A file that names another route
  file is an aggregator and is not reported. A route file is a `.controller.ts` file or a scanned
  file exporting a `register…Routes` name; naming covers any import that runs, `export … from`,
  `export *` and a string-literal `import()`, while a type-only import does not count. A registrar
  defined indirectly, an aggregator, and one reached only through an unlisted re-export chain are
  documented gaps, chosen over advice that would register routes twice. Further shapes go to the gap
  list, not into code.
- **Test home:** `test/unit/diagnose.test.ts`: the registrar shape warned (flat and module layout);
  a helper file with no registrar export not warned; a file imported by a sibling not warned; a test
  file not read; the W005 text for both reasons in `test/unit/check-command.test.ts`.

### 3.9 V13-157 — non-ASCII names — decided (D9 A, maintainer 2026-11-29)

- **Decision (A, maintainer 2026-11-29):** every name the CLI admits is ASCII: generating verbs,
  `setu new`, `generate app`, `adopt`, `library`, and the readers that admit modules, artifacts and
  workspace members (§1 "Names" callers). `isIdentifierSafe` requires the derived forms to match
  `[A-Za-z][A-Za-z0-9]*` (Pascal and camel) and `[A-Z][A-Z0-9_]*` (SCREAMING) — exactly the shapes
  `deriveNames` produces from an ASCII kebab, so no leading `_` or `$` is newly admitted.
  `isPathSegmentSafe` requires an ASCII segment `[A-Za-z0-9][A-Za-z0-9.-]*` for the kebab, and must
  be a valid Docker reference component, `[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*` after
  lower-casing (D15 A, decided 2026-11-29), so `a..b` and `x.-y` are refused with the rule. The
  refusal names the refused character and, when `normalize('NFKD')` with combining marks dropped
  yields an ASCII kebab, suggests it (`café` → `cafe`); otherwise it suggests nothing (`日本`). One
  helper in `names.ts` builds the refusal text for all six sites. `IDENTIFIER_NAME_RULE` and
  `PROJECT_NAME_RULE` say "ASCII letters". `deriveNames` is unchanged (public).
- **What else changes:** an existing non-ASCII module directory becomes E008
  (`module-scanner.ts:178,194`), a non-ASCII artifact file E002 (`artifact-scanner.ts:266`),
  `add --module` refuses it (`add.ts:2344`), and a non-ASCII workspace member name is refused when
  the manifest is read (`workspace/manifest.ts:346-349`; M143d's new manifest `name` field already
  uses an ASCII grammar, `PROJECT_NAME_PATTERN`). Per the maintainer's "no existing users" rule
  there is no migration; CHANGELOG and `docs/upgrading.md` name the change.
- **Test home:** `test/unit/names.test.ts`: `café`, `naïve-cart` refused with the character and the
  suggestion; `日本` refused with no suggestion; `_x`, `$x` refused; `a..b` and `x.-y` refused with
  the Docker rule (D15 A); ASCII forms unchanged; both rule texts. One non-ASCII refusal row each in
  `new-command.test.ts`, `generate-command.test.ts`, `app-command.test.ts`, `adopt-command.test.ts`,
  `library-command.test.ts`, `examples.test.ts`; `workspace/manifest.test.ts`: a non-ASCII member
  refused with the rule; `diagnostics-modules.test.ts` and the artifact-scanner test: a non-ASCII
  module is E008, artifact E002. Scaffold gate: §3.13 row V13-157.

### 3.10 V13-157 — the Docker tag in the generated README — follows D9 A and D15 A

- Under D9 A the README prints `docker build -t <kebab>`; `deriveNames` already lower-cases the
  kebab (`MyApp` → `my-app`, checked 2026-11-29). An ASCII kebab Docker would refuse (`a..b`,
  `x.-y`) is refused at `setu new` (D15 A, decided 2026-11-29), so the README tag is always the
  kebab.
- **Test home:** `test/unit/templates/project-files.test.ts`: the README tag matches the
  Distribution reference component grammar (`[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*`, kept as test
  data) for a table of names including the D15 cases.

### 3.11 V12-130 — a data-only module pages and the kernel share — decided (D10 A, maintainer 2026-11-29)

- **Decision (A, maintainer 2026-11-29):** a named shared directory, `src/shared/`. A page may
  import a module under `src/shared/` by value (through `~kernel/shared/…` or a relative path). E017
  then checks the shared module's own imports, transitively within `src/shared/`. Each import must
  be: `import type`; another `src/shared/` module; a `@setu-ts/*` subpath in an allowlist of
  documented browser-safe subpaths kept as data (today one entry:
  `@setu-ts/localization-plugin/format`, §1); or a bare npm package specifier that is not a
  `@setu-ts/*` specifier and not a Node builtin. Refused: every name in `node:module`'s
  `builtinModules` with or without `node:` (`fs`, `path`, `node:fs`), `bun:*`, `npm:*`, `jsr:*`,
  `deno:*`, any other `@setu-ts/*` specifier, any path that leaves `src/shared/`, a dynamic
  `import()` (reason `dynamic`, as pages), and an `export * from` that resolves outside
  `src/shared/`. A server-only npm package (`pg`, `ioredis`) is allowed, and the E017 docs say the
  check does not judge npm packages (D17 A, decided 2026-11-29).
- **Resolution** follows the page scan's rules (`page-imports.ts:138-160` and the token resolver's
  extension order, `:79-122`): `~kernel/shared/x` tries `x`, `x.mjs`, `x.js`, `x.mts`, `x.ts`,
  `x.tsx`; a shared import that resolves to nothing is E017 (fails closed). Bound: at most 512
  shared files read per run, each through the same 1 MiB reader and esbuild transform; over the
  bound is E018 on the next file. The localization README's catalogue case then lives at
  `src/shared/i18n/catalogues.ts`.
- **Test home:** `test/unit/diagnostics/page-imports.test.ts`: page → shared data module passes;
  shared → `@setu-ts/localization-plugin/format` passes; shared → `@setu-ts/localization-plugin`
  (root) fails; shared → `~kernel/services/x` fails on the shared file; shared → shared → `node:fs`
  fails; bare `fs`, `bun:sqlite`, and npm- and jsr-prefixed specifiers fail; extensionless
  resolution; an unresolved shared import fails; dynamic `import()` fails; `export *` inside shared
  followed; a cycle terminates; a symlink out of `src/shared/` is refused under both its lexical and
  real path; the 512-file bound.

### 3.12 V13-194 — the home for a page-policy middleware — decided (D11 A, maintainer 2026-11-29)

- **Decision (A, maintainer 2026-11-29):** a new, un-gated schematic `setu g policy <name>` writing
  `src/policies/<name>.policy.ts`, exporting `<camel>Policy(): MiddlewareFunction` with a
  pass-through body `(ctx, next) => next()` and JSDoc showing the `pagePolicies` entry
  (`{ on: 'action', middleware: [<camel>Policy()] }`) and the kernel-route use
  (`RouteDefinition.middleware`). `src/policies/` is not a seam: no barrel, no E001/E005. The E005
  and E001 texts for a file under `src/middleware/` add "a middleware used per route or per page
  (`pagePolicies`) belongs in `src/policies/` (`setu g policy <name>`)"; `setu g middleware --help`
  and its success line say it writes a **global** middleware and point to `g policy`.
- **Test home:** `test/unit/schematics/policy.test.ts` (new): file path, export, body, JSDoc;
  `test/unit/schematics/registry.test.ts`: `policy` registered with no `requiresPlugin`;
  `test/unit/check-command.test.ts` (texts); `test/unit/generate-command.test.ts` (`--help`, success
  line). Scaffold gate: §3.13 row V13-194.

### 3.13 Generated output and the scaffold-and-boot gate

The milestone gate requires, for each CLI row, a row in `test/e2e/scaffold-runs-e2e.test.ts` that
fails on unfixed source. Each row scaffolds, applies the row's setup and edit, runs the project's
own `check` script, and where the row's defect is a runtime failure, boots and requests the route.
The REST template is flat (`templates/rest-showcase.ts:59-60`), so module rows run `setu g module`
first; W006 reads installed packages only, so the V13-49 row installs the package first.

| Row     | Template / runtime | Setup, then edit                                                                       | Expected                                                                                    |
| ------- | ------------------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| V13-7   | full-stack / Node  | `pagePolicies: { [ROUTE_ID]: … }` with a `const ROUTE_ID`                              | `check` exits 0, no W001.                                                                   |
| V13-47  | full-stack / Node  | add `@setu-ts/cache-plugin` as a direct dependency; `app.register(CachePlugin())`      | `check` exits 1 with E019; booted without the check, start fails "Duplicate plugin name".   |
| V13-48  | full-stack / Node  | `setu g module orders --page`; delete the `services.register` line from its index      | `check` exits 1 with E003 `edited`; booted without the check, the module page answers 500.  |
| V13-49  | rest / Node        | `setu add view`; then replace its registration with `const v = ViewPlugin();`          | W006 printed with the line.                                                                 |
| V13-146 | rest / Node        | `setu g module orders`; delete `src/modules/orders/index.ts`; `check`; `sync`          | `check` E007 with the hint; after `sync` the file is restored, boot, `/orders` answers 200. |
| V13-158 | rest / Node        | `setu g module orders`; add a statement to its index; `check`; `sync`                  | `check` exits 1 (E003 `edited`); `sync` warning names the line.                             |
| V13-162 | rest / Node        | move `createApp` to `src/app.ts`, re-export it from `setu.config.ts`                   | `check` exits 0 with one W001 and no W006; `--strict` exits 1.                              |
| V13-157 | rest / Node        | `setu new café`                                                                        | refused, suggestion `cafe`.                                                                 |
| V12-130 | full-stack / Node  | add `src/shared/catalogue.ts`; a page imports it through `~kernel/shared/catalogue.ts` | `check` exits 0; the client bundle contains no `src/modules` path.                          |
| V13-194 | full-stack / Node  | `setu g policy rate`; body answers 429; reference it from `pagePolicies` on an action  | `check` exits 0; boot; a POST to the action answers 429, a GET answers 200.                 |

Deno and Bun lanes: a project's `check` script runs the CLI through `deno run -A --no-lock npm:` on
Deno and `bunx` on Bun (`templates/project-files.ts:74-78`), so the parser is loaded by those
runtimes too. Rows V13-7, V13-47 and V13-146 run on Deno and on Bun as well, and the §3.14 negative
control (a project-local `@babel/parser` that throws) runs on all three.

### 3.14 Design security review

`setu check` is documented as safe to run in CI on an unreviewed pull request (`docs/cli.md`, "Run
`setu check` on code you have not reviewed"), and §3.1, §3.5, §3.8 and §3.11 add readers of files
the pull request controls. The milestone is therefore **security-audited on the committed tree
before it merges**, by a freshly spawned agent, following `.roo/skills/security-audit/SKILL.md`.
Obligations the audit probes:

- **Bounded work.** Every new reader stays under the 1 MiB per-file bound and the 16 MiB per-run
  total; the measured parse cost stays linear: a 1 MiB adversarial config (long template chains,
  many `export * from`, many statements) and a 1 MiB barrel. Positive control: the same inputs
  through Prettier's `typescript` parser are quadratic (shows the probe measures). The §3.11 walk
  stops at 512 files and a cycle terminates.
- **Executes nothing.** No new code path imports, evaluates or `require`s a project file; the parser
  is a literal `await import('@babel/parser')` from the CLI's own module. Negative control on Node,
  Deno and Bun: a project `node_modules/@babel/parser` that throws on load does not change the
  result.
- **Fails closed.** A `SyntaxError` or `RangeError` from the parse or from any walk over its AST
  (500-deep nesting is enough) is W001 (config) or E004 (CLI-owned file), never a pass; a symlink
  from `src/shared/` out of the project is refused as pages' are (E018).
- **Writes.** §3.6, §3.7 and §3.15 write only paths `sync` already owns (module `index.ts` files,
  `src/modules/index.ts`, seam barrels, the transport module), through `writeFiles` under the
  project lock, and never a file without the CLI's marker line (§3.15).

### 3.15 An existing module `index.ts` that lost its registrar — decided (D12 A, maintainer 2026-11-29)

Plan review 1 found §3.6 and the first draft of §3.7 contradicted each other; D12 A resolved it.
Plan review 2 found that a module directory holding only a hand-written `index.ts` would be
overwritten.

- **Decision (A, maintainer 2026-11-29), with the marker guard:** an index that exists, **starts
  with the CLI's marker line** (`seams/modules.ts:80`), and no longer exports the registrar is an
  edited CLI-owned file: if the module is otherwise a candidate (§3.7), `sync` regenerates it under
  §3.6's warning and keeps the module activated; `check` reports E003 `edited` plus E007. `sync`'s
  module index writes set `ownedMarker` to that line (`file-writer.ts:98-104`), so the writer itself
  refuses a file without it. An index **without** the marker is left byte-for-byte, reported E007,
  and the module stays listed (D16 A, decided 2026-11-29).
- **Test home:** `test/unit/sync-command.test.ts`: a marked index with the registrar renamed is
  rewritten, the warning names the removed line, the module stays in `src/modules/index.ts`, the
  route works; an unmarked hand-written index is left byte-for-byte (D16 A).

### 3.16 Questions plan review 2 raised — decided (D13–D17 A, maintainer 2026-11-29)

Plan review 2 (2026-11-29) raised five questions the D1–D12 answers do not settle. Each was put to
the maintainer with its option table (§10) and decided on 2026-11-29: option A for each ("Yes, all
five"). The sections above state the chosen behaviour:

- **D13** — import specifiers `isRecognizedSpecifier` refuses, once the config is parsed (§3.1).
- **D14** — whether `generate`'s wiring notices move onto the parser with `check`'s (§3.1).
- **D15** — ASCII names Docker still refuses as a tag (`a..b`) (§3.9, §3.10).
- **D16** — a module `index.ts` without the CLI's marker line (§3.15).
- **D17** — server-only npm packages imported from `src/shared/` (§3.11).

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none. `packages/cli/src/index.ts` is unchanged. Behaviour changes a
project meets (ship in minor `0.14.0`, listed in `CHANGELOG.md` and `docs/upgrading.md`): new
finding E019 and the `edited` E003 can fail a `check` that passed on `0.13.0`; W006 can warn on a
call it used to count; non-ASCII names, modules, artifacts and members are refused (D9 A).

| Exported symbol | Kind | Consumer / real code path that READS it                                             |
| --------------- | ---- | ----------------------------------------------------------------------------------- |
| None added      | —    | Every new symbol is internal to `packages/cli/src` and named in §5 with its caller. |

### 4.1 Options — every option names its consumer

| Option                               | Consumer                                          | Behavior (per implementation)                                                                                      |
| ------------------------------------ | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| No new CLI flag                      | —                                                 | §3.6 adds output to the existing `sync`/`generate` and `--dry-run`; §3.2 uses the existing `--strict`.             |
| `.setu-ts/check.json` id `setu.E019` | `diagnostics/silence.ts` (reads `FINDING_IDS`)    | Silenceable by bare id or by path `setu.config.ts`, like E005; the id table in `ids.ts` is the one list both read. |
| `setu g policy <name>` (D11 A)       | `schematics/registry.ts` → `commands/generate.ts` | A new schematic name; no options beyond the shared `--dry-run`/`--dir`.                                            |

## 5. Implementation files

| File (under `packages/cli/`)                                                                                                          | Purpose                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `src/index.ts`                                                                                                                        | Unchanged.                                                                                                                       |
| `package.json`; `scripts/node-dependency-ranges.ts` (repo root)                                                                       | `@babel/parser` dependency, its `EXTERNAL_RANGES` entry and its `regular-dependency` `OVERRIDES` entry (D1 A); `pnpm-lock.yaml`. |
| `src/diagnostics/config-ast.ts` (new, internal)                                                                                       | §3.1 parser seam and the config questions. Callers: `diagnose.ts`, `wiring.ts`, `managed-files.ts`.                              |
| `src/diagnostics/managed-files.ts` (new, internal)                                                                                    | §3.5 render-and-compare. Callers: `diagnose.ts` (check), `commands/sync.ts` and `commands/generate.ts` (§3.6 warning).           |
| `src/diagnostics/wiring.ts`                                                                                                           | §3.1 classification on the AST; §3.2 suppression; §3.3 E019; §3.4 W006 rule.                                                     |
| `src/diagnostics/diagnose.ts`, `src/diagnostics/ids.ts`, `src/diagnostics/render.ts`                                                  | New kinds and fields, collapse for §3.2, texts for §3.3, §3.5, §3.7, §3.8, §3.12.                                                |
| `src/diagnostics/barrel-drift.ts`                                                                                                     | `edited` field from `managed-files.ts`; §3.8 unlisted registrar shape.                                                           |
| `src/diagnostics/page-imports.ts`                                                                                                     | §3.11 shared directory walk and subpath allowlist.                                                                               |
| `src/utils/starter-arms.ts`                                                                                                           | `STARTER_ARM_FACTORIES` (§3.3).                                                                                                  |
| `src/utils/module-scanner.ts`                                                                                                         | §3.7 widened candidates; `indexMissing`.                                                                                         |
| `src/commands/sync.ts`, `src/commands/generate.ts`                                                                                    | §3.6 warning; §3.7 and D12 restore.                                                                                              |
| `src/utils/names.ts`; refusal sites `src/commands/new.ts`, `generate.ts`, `app.ts`, `adopt.ts`, `library.ts`, `src/examples/new.ts`   | §3.9 (D9 A) rules, refusal text and suggestion.                                                                                  |
| `src/templates/project-files.ts`                                                                                                      | §3.10 README tag.                                                                                                                |
| `src/schematics/policy.ts` (new), `src/schematics/registry.ts`, `src/schematics/middleware.ts`, `src/schematics/module-full-stack.ts` | §3.12 (D11 A); C4 JSDoc.                                                                                                         |
| `README.md`; `docs/cli.md`                                                                                                            | C1–C4; id rows E019 and the E003/E007/W005/W006 wording; `g policy`.                                                             |
| `CHANGELOG.md`, `docs/upgrading.md`, `ROADMAP.md`, `CLAUDE.md`                                                                        | One letter entry each; status flip; the plan moved with `git mv` to `plans/archive/` in the same PR (develop's CLAUDE.md rule).  |

### 5.1 Pieces and implementers

The maintainer names the implementer of each piece before it starts (CLAUDE.local.md). The pieces
are cut so each can be briefed alone; 1 comes first because 2–4 build on it.

| Piece | Sections             | Kind                                          |
| ----- | -------------------- | --------------------------------------------- |
| 1     | §3.1, §3.2           | design-heavy (parser seam, W001 parity table) |
| 2     | §3.3, §3.4           | settled once 1 lands (rules on the AST)       |
| 3     | §3.5–§3.8, §3.15     | design-heavy (comparison, sync behaviour)     |
| 4     | §3.9–§3.12           | mostly mechanical once D9–D11 are answered    |
| 5     | §3.13, docs, entries | mechanical (scaffold rows, doc rows)          |

### 5.2 Overlap with M143d and the rebase

M143d is `feat/m143d-adopt-workspace-output` at `352ada0eb` (23 commits over `origin/develop` on
2026-11-29, checked again after plan review 2; worktree
`.claude/worktrees/m143d-adopt-workspace-output-646cdc`; steps 12–16 still to come). Files both
letters change:

| File                                                                                                                                         | M143d change                                                                                                    | M143g change                                                                                  | How M143g lands on it                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `src/commands/sync.ts`                                                                                                                       | symlinked-member refusal before planning; root `regenerateRootManagedFiles`; `forEachProject(..., 'setu sync')` | §3.6, §3.7, D12 in the per-member callback                                                    | M143g edits only the per-member callback body; re-read after the rebase.                         |
| `src/commands/check.ts`                                                                                                                      | `forEachProject` gains `command`; `logicalCwd` on `ICheckDependencies`                                          | none expected                                                                                 | Call sites already pass `command` after the rebase.                                              |
| `src/commands/generate.ts`                                                                                                                   | symlinked-member refusal                                                                                        | §3.6 warning; §3.9 refusal text (`:280,353`)                                                  | Different hunks; re-read.                                                                        |
| `src/commands/new.ts`, `src/commands/adopt.ts`, `src/commands/app.ts`                                                                        | Workers refusal (adopt), name/slug and transport changes (+10, +177, +33 lines)                                 | §3.9 refusal text (`new.ts:750`, `adopt.ts:217`, `app.ts:550`)                                | Re-locate each refusal site after the rebase; the D9 text goes through one helper in `names.ts`. |
| `src/commands/add.ts`                                                                                                                        | broker/transport wiring, `name:` line (+89 lines)                                                               | §3.9 `add --module` admission (`:2344`) behaves through `isKebabIdentifier`; no edit expected | Re-read `:2344` after the rebase.                                                                |
| `src/workspace/manifest.ts`                                                                                                                  | `deploy`, `name`, `workspaceProjectSlug` (+327 lines)                                                           | §3.9 member admission (`:346-349`) behaves through `isIdentifierSafe`; no edit expected       | Re-read; D9 B would not reuse `workspaceProjectSlug` (§3.10).                                    |
| `src/templates/project-files.ts`                                                                                                             | `.dockerignore` kind argument at `:2288`                                                                        | §3.10 Docker line at `:2259`                                                                  | Adjacent hunks.                                                                                  |
| `src/utils/file-writer.ts`                                                                                                                   | exports `canonicalPath`                                                                                         | none expected                                                                                 | —                                                                                                |
| `test/unit/sync-command.test.ts`, `test/unit/adopt-command.test.ts`, `test/unit/app-command.test.ts`, `test/unit/workspace/manifest.test.ts` | their cases                                                                                                     | §3.6, §3.7, §3.9 cases                                                                        | Append new `describe` blocks.                                                                    |
| `docs/cli.md`, `README.md`, `CHANGELOG.md`, `docs/upgrading.md`, `ROADMAP.md`, `CLAUDE.md`                                                   | their letter's entries                                                                                          | this letter's entries                                                                         | Keep both sides (lane rule).                                                                     |

M143d does not touch `src/diagnostics/`, `src/utils/names.ts`, `src/utils/module-scanner.ts`,
`src/schematics/` or `page-imports.ts` (its `git diff --stat` against `origin/develop`). Procedure:
when M143d merges, `git fetch && git rebase origin/develop` this branch (it holds only this plan),
re-check every `file:line` in §1 and §5.2 for the files above, record the moved lines in this plan,
then start piece 1.

#### The V13-194 scaffold row as built

The §3.13 row registers the generated policy with `on: 'all'` on the products page and asserts that
a GET there answers 429 while `/login` answers 200, instead of `on: 'action'` with a POST. The row's
job is the policy's home and its wiring through `pagePolicies`: `check` exits 0 and the booted app
runs the policy. Which requests `on: 'action'` selects is the React Router plugin's behaviour,
already pinned by its `page-policies` unit, conformance and kernel tests, so the row does not prove
it a second time.

#### After the rebase (2026-12-04)

M143d merged into `develop` as `67820a88b` (one squashed commit, `f0cf72933`) on GitLab `origin`.
This branch was rebased onto it: two conflicts, both resolved toward this plan — `diagnose.ts`
(M143d's `sourceLine` helper sits on the mask path §3.1 removes) and `check-wiring.test.ts` (both
sides' tests kept). `develop` had also gained a gated `localization` starter arm, so
`STARTER_ARM_FACTORIES` gained `localization-plugin → LocalizationPlugin`. Lines that moved, on the
rebased tree:

| Reference                        | Before (`20c13363a`)                                                                                       | Now                                                                                                        |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `sync.ts` duplicate-name refusal | `:83`                                                                                                      | `:175`                                                                                                     |
| `sync.ts` E012 branch            | `:87-117`                                                                                                  | `:179`                                                                                                     |
| `sync.ts` `plan()`               | `:118-120`                                                                                                 | `:210-213`                                                                                                 |
| `sync.ts` held families          | `:122-148`                                                                                                 | `:221`                                                                                                     |
| `sync.ts` module index renders   | `:164-169`                                                                                                 | `:256`                                                                                                     |
| `check.ts` `forEachProject`      | `:75`                                                                                                      | `:81` (takes `command`)                                                                                    |
| `project-files.ts` Docker line   | `:2259`                                                                                                    | `:2259` (`.dockerignore` caller `:2290`)                                                                   |
| D9 refusal sites                 | `new.ts:750`, `generate.ts:280,353`, `app.ts:550`, `adopt.ts:217`, `library.ts:137`, `examples/new.ts:139` | `new.ts:747,760`, `generate.ts:380`, `app.ts:562`, `adopt.ts:229`, `library.ts:140`, `examples/new.ts:140` |
| `add.ts` `--module` admission    | `:2344`                                                                                                    | `:2401`                                                                                                    |
| `manifest.ts` member admission   | `:346-349`                                                                                                 | `:454`; `workspaceProjectSlug` `:473`                                                                      |

`apps/data-retention` (added by M145, `b23d2423c`) already fails `setu check` on `develop` (E006,
E007, E005: a hand-written class-based modules barrel and a hand-registered seam plugin); §3.5 adds
an E003 `edited` on the same barrel. That app is out of this letter's rows; it is reported to the
maintainer, not changed here.

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

Every test that proves a fix is written failing first against unfixed source and the failing run is
kept for the PR (the class-based §3.7 case is a regression guard, named as such). Tables iterate
data (starter arms, provider lists, undecidable identifiers, named-instance packages, subpath
allowlist), never a prose list.

| Test file (under `packages/cli/test/`)                                                                                                                                           | src covered                                                                                           | Key assertions                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unit/diagnostics/config-ast.test.ts` (new)                                                                                                                                      | `diagnostics/config-ast.ts`                                                                           | §3.1 parity table; undecidable set iterated; computed keys; `SyntaxError`/`RangeError` → W001 line; time bound; injected-parser seam; guarded real import. |
| `unit/diagnostics/managed-files.test.ts` (new)                                                                                                                                   | `diagnostics/managed-files.ts`                                                                        | §3.5 cases including call order and joined statements; unparsable → E004.                                                                                  |
| `unit/check-wiring.test.ts`                                                                                                                                                      | `diagnostics/wiring.ts`                                                                               | §3.3 table, `name` exemptions, opaque argument; §3.4 counted and uncounted shapes; aliases.                                                                |
| `unit/diagnose.test.ts`                                                                                                                                                          | `diagnostics/diagnose.ts`, `diagnostics/ids.ts`                                                       | §3.2 three spellings with no W006/E019; §3.8 unlisted registrar; E019 id.                                                                                  |
| `unit/barrel-drift.test.ts`                                                                                                                                                      | `diagnostics/barrel-drift.ts`                                                                         | `edited` field; existing set cases unchanged; registrar shape detection.                                                                                   |
| `unit/check-command.test.ts`                                                                                                                                                     | `diagnostics/render.ts`, `commands/check.ts`                                                          | Texts for E019, E003 `edited`, E007 hint, §3.12 hints; exit codes; `--strict` on the §3.2 W001.                                                            |
| `unit/sync-command.test.ts`                                                                                                                                                      | `commands/sync.ts`, `utils/module-scanner.ts`                                                         | §3.6 warning and dry run; §3.7 three functional shapes and the class-based guard; D12.                                                                     |
| `unit/generate-command.test.ts`                                                                                                                                                  | `commands/generate.ts`                                                                                | §3.6 warning; §3.9 refusal; §3.12 `--help` and success line.                                                                                               |
| `unit/diagnostics/page-imports.test.ts`                                                                                                                                          | `diagnostics/page-imports.ts`                                                                         | §3.11 walk, allowlist, transitive refusal, cycle, symlink, bound.                                                                                          |
| `unit/names.test.ts`                                                                                                                                                             | `utils/names.ts`                                                                                      | §3.9 refusals, suggestion, rule texts; ASCII unchanged.                                                                                                    |
| `unit/new-command.test.ts`, `unit/app-command.test.ts`, `unit/adopt-command.test.ts`, `unit/library-command.test.ts`, `unit/examples.test.ts`, `unit/workspace/manifest.test.ts` | `commands/new.ts`, `app.ts`, `adopt.ts`, `library.ts`, `examples/new.ts` (and the manifest admission) | One non-ASCII refusal row each.                                                                                                                            |
| `unit/templates/project-files.test.ts`                                                                                                                                           | `templates/project-files.ts`                                                                          | §3.10 README tag is a valid reference.                                                                                                                     |
| `unit/schematics/policy.test.ts` (new), `unit/schematics/registry.test.ts`, `unit/schematics/middleware.test.ts`, `unit/schematics/module-full-stack.test.ts`                    | `schematics/policy.ts`, `registry.ts`, `middleware.ts`, `module-full-stack.ts`                        | §3.12; C4 JSDoc.                                                                                                                                           |
| `unit/finding-ids.test.ts`, `fixtures/check-findings.ts`                                                                                                                         | `diagnostics/ids.ts`                                                                                  | 26 ids (E019 added); the fixture gains an E019 and an `edited` E003 finding.                                                                               |
| `unit/starter-arm-wiring.test.ts`                                                                                                                                                | `utils/starter-arms.ts`                                                                               | `STARTER_ARM_FACTORIES` matches the starters' sources for every arm.                                                                                       |
| `unit/diagnostics-modules.test.ts`                                                                                                                                               | `utils/module-scanner.ts`                                                                             | §3.7 `indexMissing`; widened candidates; non-ASCII module E008 (§3.9).                                                                                     |
| `unit/generate-command.test.ts` (D14 A)                                                                                                                                          | `commands/generate.ts`                                                                                | V13-7 and V13-162 configs print no wiring notice on `g controller`.                                                                                        |
| `release:verify` / `release:publish --dry-run` (the manifest gates that read `scripts/node-manifests.ts`)                                                                        | `scripts/node-dependency-ranges.ts`                                                                   | The packed CLI manifest carries the `@babel/parser` range.                                                                                                 |
| `e2e/scaffold-runs-e2e.test.ts`                                                                                                                                                  | generated projects                                                                                    | §3.13 rows, each failing on unfixed source.                                                                                                                |

Review-history lessons applied to the tests (`classes_for.py --paths packages/cli`, 2026-11-29):

- **Hand-written parser** (#582, 8 recent misses): the parity table runs every construct the mask
  handled; template substitutions are code (a `${GENERATED_PLUGINS}` reference counts).
- **Normalising before comparing** (#582): `managed-files.test.ts` compares two statements joined on
  one line as two.
- **Docs promise a refusal the scanner cannot see** (#582): every refusal C1–C4 name has a test row;
  a registration through a value the reader cannot follow is a documented pass.
- **Exemption decided from a resolved path** (#593): §3.11 symlink cases use lexical and real paths.
- **Timing gates** (#604): the time bound compares minima of interleaved samples.
- **Writers into user-owned files** (#582): §3.6, §3.7 and D12 write only files `sync` owns.

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m143g-setu-check-cli-owned-files
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test                    # through setu-suite-queue, never two suites at once
pnpm test:coverage           # ANSI-stripped per-file table; ≥90% branch/function/line every src file
pnpm run test:deno-lane
pnpm run release:publish --dry-run
pnpm run release:verify 0.14.0
```

Plus the scaffold-and-boot rows (§3.13), the milestone verification ritual, code review and
docs-claims on the branch, and the security audit (§3.14) on the exact merge commit.

## 8. Risks & mitigations

- **Moving the read-only classifier to a parser changes answers on configs that pass today.** → the
  §3.1 parity table runs every existing `check-wiring` case; every `apps/*` example and every
  template's scaffolded config is checked before and after, and any difference is listed in the PR.
- **Babel's TypeScript grammar lags the TypeScript compiler.** → a syntax Babel refuses is W001
  (fails closed); the scaffold gate runs on every template.
- **§3.5 false drift on a formatter we do not run.** → the comparison is on the AST, and the test
  covers Prettier and `deno fmt` renders.
- **M143d changes `sync.ts` and the refusal sites again in steps 12–16.** → implementation waits for
  its merge (§5.2).
- **Interpretation of V13-158's second half (§3.8).** → D8 put to the maintainer; A decided
  2026-11-29.
- **D13–D17** were raised late (plan review 2) and decided 2026-11-29 (A each); each has its test
  rows in §6.

## 9. Out of scope

- Following a re-exported `createApp` into another file (D2 B) — a later CLI letter, if chosen.
- Nothing of `generate`'s wiring report is deferred (D14 A).
- Agent-brief `pagePolicies` wording (V13-189) — M143k.
- Any change to the kernel's duplicate-plugin message — Core lane.

## 10. Decisions (decided by the maintainer 2026-11-29: A for each of D1–D17)

The maintainer chose option A in every table D1–D12 on 2026-11-29 ("Yes, all twelve"). D13–D17 (plan
review 2) were decided the same day, option A for each ("Yes, all five"). Each table: one row per
option, the chosen one first. "Tools" cite primary sources fetched 2026-11-29; a claim the fetch
could not confirm is marked so, and "no compared tool" means none of the surveyed tools has an
analogue. Developer impact was checked against the `packages/cli` source cited in §0 and §1.

### D1 — how `setu check` reads the config (§3.1)

| Option                                                                        | What tools do                                                                                                                                                                                                                                                             | Developer impact                                                                                                                                                                   | Cost                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A (decided 2026-11-29): `@babel/parser` as a direct dependency**            | `@babel/parser` documents `parse(code, options)` with the `typescript` and `estree` plugins as a public API ([babeljs.io/docs/babel-parser](https://babeljs.io/docs/babel-parser)). ESLint and Prettier analyse source through a parser, not a mask.                      | Any config that is valid TypeScript classifies (computed keys, re-exports, aliases); only the undecidable list warns. Strict: a real syntax error is W001, not silently recovered. | Largest code change (new module, rules moved, parity table). About 4.8 MB with `@babel/types` and two helpers, all already in the lockfile transitively; 0.18 s at 1 MiB; an `EXTERNAL_RANGES` entry. |
| B: Babel as Prettier bundles it (`prettier/plugins/babel`, parser `babel-ts`) | Prettier documents a plugin parser's `parse(text, options)` only as part of the formatting contract ([prettier.io/docs/plugins](https://prettier.io/docs/plugins)); nothing promises the bundled output outside formatting. `@babel/parser`'s options do not apply to it. | Same classification as A, but Prettier parses with error recovery (measured: a redeclared `const` passed), so some invalid configs would classify instead of failing closed.       | No new dependency; 0.45 s at 1 MiB; coupled to Prettier's internal parser build.                                                                                                                      |
| C: extend the tolerant mask (accept `{ [Identifier]: … }` in `indexesValue`)  | No surveyed tool classifies JS with a hand mask; the repo's own history: V12-32, then V13-7.                                                                                                                                                                              | Fixes V13-7 only. V13-47, V13-49, V13-162 stay regex questions. Reopens the audit round 6/7 refusal (`sources.ts:462-466`) for the read-only path.                                 | Small now; each later shape is another patch (RULES §3: "stop patching at the second fix").                                                                                                           |
| D: the TypeScript compiler API (`typescript` as a dependency)                 | The TypeScript compiler API is what type-aware linters build on.                                                                                                                                                                                                          | Same as A with the exact TypeScript grammar.                                                                                                                                       | A large new runtime dependency of the CLI (size not measured); not measured (the quadratic measurement is of Prettier's TypeScript plugin, not the compiler API).                                     |

### D2 — a re-exported `createApp` (§3.2)

| Option                                                                                | What tools do                                                                    | Developer impact                                                                                                                                                                               | Cost                                                    |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| **A (decided 2026-11-29): one W001 naming the re-export; W006 and E019 not computed** | No surveyed tool has this case. Matches our own docs (C2).                       | The app passes `check`/`build` with one warning (today it fails with E006 and also gets W006 per installed provider); `--strict` CI fails until silenced (`setu.W001`, path `setu.config.ts`). | Small on the D1 AST.                                    |
| B: follow the re-export one hop and check that file                                   | Bundlers follow re-exports; no surveyed check tool reads a second file for this. | Full checking for this layout.                                                                                                                                                                 | Medium: a second file read, E015 and path rules for it. |
| C: keep E006 and word it                                                              | —                                                                                | A correctly wired app still fails `check` and `build` (the row).                                                                                                                               | Smallest; leaves the defect.                            |

### D3 — a plugin registered twice (§3.3)

| Option                                                                                                                                | What tools do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Developer impact                                                                                                                                                                                   | Cost   |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| **A (decided 2026-11-29): E019 error, starter-owned arms only (always-registered and set gated), `name` and opaque arguments exempt** | Fastify fails at startup on a duplicate decorator (`FST_ERR_DEC_ALREADY_PRESENT`, [fastify.dev/docs/latest/Reference/Errors](https://fastify.dev/docs/latest/Reference/Errors/)); `fastify-plugin` declares `name` and dependencies ([github.com/fastify/fastify-plugin](https://github.com/fastify/fastify-plugin)); Spring Boot's `spring.main.allow-bean-definition-overriding` defaults to `false` ([docs.spring.io](https://docs.spring.io/spring-boot/appendix/application-properties/index.html)). All at startup; none statically. | The V13-47 app fails `check` instead of boot, with the arm to use. A named second instance (`CachePlugin({ name: 'sessions' })`) passes. A duplicate passed through a variable still reaches boot. | Small. |
| B: A, plus two inline calls of one factory with no `name`                                                                             | Same sources.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Also catches `app.register(X()); app.register(X())`; any package whose instances differ by an option other than `name` would be a false error.                                                     | Small. |
| C: warning (W008) instead of error                                                                                                    | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `check` passes; the app still fails at boot. Contradicts "the gate fails on mis-wiring".                                                                                                           | Small. |

### D4 — what W006 counts as registered (§3.4)

| Option                                                                                                            | What tools do                                                                                                                                                                                                                                                                                                                                                                                                 | Developer impact                                                                                                                                                                                                                                    | Cost                 |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| **A (decided 2026-11-29): value reaches a registration site, one `const` hop; unknown flow counts as registered** | No surveyed tool detects a constructed-but-unregistered component. ESLint `no-unused-vars` reports a variable that is only declared or assigned, so `const v = ViewPlugin()` with `v` never read is reported; a bare `ViewPlugin();` statement or a `v` read somewhere other than a registration is not ([eslint.org/docs/latest/rules/no-unused-vars](https://eslint.org/docs/latest/rules/no-unused-vars)). | The V13-49 case and the bare-call case warn with the line; helper-based configs keep passing. A Node project's own ESLint (generated `eslint.config.js`) may already report the V13-49 binding; a Deno project has no ESLint (`page-imports.ts:9`). | Small on the D1 AST. |
| B: keep "has a call" and document it                                                                              | Matches the current doc text.                                                                                                                                                                                                                                                                                                                                                                                 | V13-49 stays open (restored as an improvement by the maintainer, 2026-11-20); Node projects rely on ESLint for the binding case only.                                                                                                               | Docs only.           |
| C: only a direct `register(X())` or array element counts                                                          | —                                                                                                                                                                                                                                                                                                                                                                                                             | False W006 on `const x = X(); app.register(x)`, a common shape.                                                                                                                                                                                     | Small.               |

### D5 — how a CLI-owned file is compared (§3.5)

| Option                                                                                         | What tools do                                                                                                                                                                                                                                                                                                                     | Developer impact                                                                                                                                           | Cost                                           |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| **A (decided 2026-11-29): render, parse both, compare statements in order (imports as a set)** | Nx recommends `nx sync:check` in CI so CI fails when sync generators would change files ([nx.dev/concepts/sync-generators](https://nx.dev/concepts/sync-generators)); `sqlc diff` compares generated files with those on disk ([docs.sqlc.dev/en/latest/reference/cli.html](https://docs.sqlc.dev/en/latest/reference/cli.html)). | V13-48 and V13-158 fail with the line; formatter, quote and import-order changes still pass; reordering calls inside a registrar now fails (C3 states it). | Medium: one comparison module, renders reused. |
| B: add the service registration to the set comparison only                                     | —                                                                                                                                                                                                                                                                                                                                 | V13-48 fixed; other hand edits (V13-158) still pass silently.                                                                                              | Small.                                         |
| C: byte compare after formatting with the project's Prettier                                   | `sqlc diff` and similar compare files as written.                                                                                                                                                                                                                                                                                 | `check` would load the project's `prettier.config.*`, which runs project code — breaks "check executes nothing" (`docs/cli.md`).                           | Small code; a security regression.             |
| D: a marker or signed header                                                                   | Go marks generated files with `// Code generated … DO NOT EDIT.` ([pkg.go.dev/cmd/go](https://pkg.go.dev/cmd/go#hdr-Generate_Go_files_by_processing_source)) — a marker for humans, no content check. A hash-signed header (Meta's `@generated SignedSource`) could not be confirmed from a primary page.                         | A hash: any reformat by another formatter (Deno's) reads as an edit. A marker alone: no detection (the CLI already writes one).                            | Small; false positives on Deno.                |

### D6 — `sync`/`generate` rewriting an edited CLI-owned file (§3.6)

| Option                                                                | What tools do                                                                                                                                                                                                                                                                                                                             | Developer impact                                                                            | Cost    |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------- |
| **A (decided 2026-11-29): warn with the removed lines, then rewrite** | Go's generated-file marker warns humans and `go generate` rewrites ([pkg.go.dev/cmd/go](https://pkg.go.dev/cmd/go#hdr-Generate_Go_files_by_processing_source)); Nx sync generators rewrite their files ([nx.dev/concepts/sync-generators](https://nx.dev/concepts/sync-generators)).                                                      | Nothing is lost silently; the lines are on screen to move elsewhere. No command is blocked. | Small.  |
| B: refuse to rewrite an edited file without `--force`                 | Angular CLI `--force` "Force overwriting of existing files", default false ([angular.dev/cli/generate](https://angular.dev/cli/generate)); Rails `-f/--force` and `-s/--skip` ([guides.rubyonrails.org/generators.html](https://guides.rubyonrails.org/generators.html)). Both concern files a run would create, not files the tool owns. | One edited index blocks every `generate` until `--force`; a new flag across verbs.          | Medium. |
| C: keep the edit (merge)                                              | No surveyed tool merges into a file it owns.                                                                                                                                                                                                                                                                                              | Edits survive but the file is no longer what the CLI can reason about.                      | Large.  |

### D7 — a deleted functional module `index.ts` (§3.7)

| Option                                                                                                         | What tools do                                                                                                                    | Developer impact                                                                                                                        | Cost   |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| **A (decided 2026-11-29): widen the candidate rule; `sync` regenerates the index; the module stays activated** | Nx `sync` regenerates the files its generators own ([nx.dev/concepts/sync-generators](https://nx.dev/concepts/sync-generators)). | Deleting the CLI-owned file and running `sync` restores the app, including a page-only module, which today drops with no finding.       | Small. |
| B: `sync` keeps the activation import and writes nothing else                                                  | —                                                                                                                                | Type check and E015 fail loudly; the developer runs `g module` again.                                                                   | Small. |
| C: `sync` refuses to rewrite `src/modules/index.ts` while a module is skipped                                  | —                                                                                                                                | Nothing dropped, nothing fixed; exits 1 naming the module. A page-only module still needs the widened candidate rule to be seen at all. | Small. |

### D8 — "a route file outside the generated barrel" (§3.8)

| Option                                                                                                  | What tools do                                                 | Developer impact                                                         | Cost   |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------ | ------ |
| **A (decided 2026-11-29): W005 for a file exporting the registrar shape under a name no family admits** | No surveyed tool; Nx and sqlc check only files they generate. | A misnamed controller is named with the rename; helpers are not flagged. | Small. |
| B: W005 for any unreferenced `.ts` in a seam or module directory                                        | —                                                             | Flags every helper file a module keeps; silencing per path.              | Small. |
| C: document that only suffixed files are scanned                                                        | —                                                             | Row stays as behaviour; docs change only.                                | Docs.  |

### D9 — non-ASCII names (§3.9, §3.10)

| Option                                                                                          | What tools do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Developer impact                                                                                                                                                                                                                                                                                                                           | Cost                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A (decided 2026-11-29): ASCII only wherever a name is admitted, with a transliteration hint** | npm: new package names may not contain uppercase or non-URL-safe characters ([docs.npmjs.com … package-json#name](https://docs.npmjs.com/cli/v10/configuring-npm/package-json#name)); crates.io allows only ASCII, though Cargo itself accepts Unicode alphanumerics ([doc.rust-lang.org/cargo … #the-name-field](https://doc.rust-lang.org/cargo/reference/manifest.html#the-name-field)); Docker names references by the Distribution grammar ([docs.docker.com … image/tag](https://docs.docker.com/reference/cli/docker/image/tag/); the grammar page [pkg.go.dev/github.com/distribution/reference](https://pkg.go.dev/github.com/distribution/reference) not fetched). | `setu new café` and `g service crème` refused with `cafe`/`creme` suggested. Also: an existing non-ASCII module becomes E008, artifact E002, `add --module` refuses it, and a non-ASCII workspace member is refused when the manifest is read. Reverses the deliberate Unicode acceptance (`177938a2d`). No migration (no existing users). | Medium: two predicates, two rule texts, one shared refusal helper used at six sites, a test row per site, and the admission tests for modules, artifacts and members. |
| B: keep Unicode; make every scanner Unicode-aware; a Docker-valid slug for the README tag       | Cargo accepts Unicode names locally (same page).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `café` works through check; the README tag is slugged (a new slug: M143d's Compose slug turns `café` into `caf` and can end in `-`); npm publish still refuses the package name.                                                                                                                                                           | Large: the regex sites in seven files (§0), each with tests, plus the slug; high regression risk; partly moot once D1 A moves the config rules onto the parser.       |
| C: A for project and member names, B for artifact names                                         | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | The project builds an image; Unicode identifiers inside still need B's scanner work.                                                                                                                                                                                                                                                       | Large (B's scanner work).                                                                                                                                             |

### D10 — a data-only module pages and the kernel share (§3.11)

| Option                                                                                                             | What tools do                                                                                                                                                                                                                                                                                                                               | Developer impact                                                                                                                                                                                                       | Cost                                         |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| **A (decided 2026-11-29): `src/shared/`, its imports checked transitively, with a browser-safe subpath allowlist** | SvelteKit: `.server` files and `server` directories are server-only and a client import of them is an error; other `$lib` code is shared ([svelte.dev/docs/kit/server-only-modules](https://svelte.dev/docs/kit/server-only-modules)). Nuxt documents a `shared/` directory for both sides (its page returned 404 on fetch; not confirmed). | Catalogues and other data live in one named place and stay checked; `@setu-ts/localization-plugin/format` works there; a shared module that reaches kernel code, `node:*` or a server package root fails on that file. | Medium: a bounded walk in `page-imports.ts`. |
| B: no named place; check what any imported `src/` module imports, transitively                                     | Next.js `server-only`: a module importing it fails the build when it reaches a Client Component ([nextjs.org … server-and-client-components](https://nextjs.org/docs/app/getting-started/server-and-client-components)) — the poison is in the module, not the folder.                                                                      | Any data-only module anywhere under `src/` passes; the rule is about content, not place; the same allowlist is needed.                                                                                                 | Medium-large: walk over all of `src/`.       |
| C: document a folder outside `src/` (Mohor's `i18n/`)                                                              | —                                                                                                                                                                                                                                                                                                                                           | Works today, but E017 no longer inspects those imports at all (the row's complaint).                                                                                                                                   | Docs only.                                   |

### D11 — the home for a page-policy middleware (§3.12)

| Option                                                                                                                           | What tools do                                                                                                                                                                                                                       | Developer impact                                                                                                                                                                                                                                                                     | Cost                                      |
| -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| **A (decided 2026-11-29): new un-gated `setu g policy <name>` → `src/policies/<name>.policy.ts`, pass-through body, not a seam** | NestJS keeps guards separate from middleware and binds them per controller or method with `@UseGuards()` ([docs.nestjs.com/guards](https://docs.nestjs.com/guards)).                                                                | Works on a stock full-stack scaffold (no plugin needed); named after `pagePolicies`; check and `g middleware` point to it. The word "policy" is also auth-plugin's authorization-policy term (`requirePolicy`), which may confuse.                                                   | Small-medium: one schematic, texts, docs. |
| B: un-gate `setu g guard` and give it a neutral body when `auth-plugin` is absent                                                | Same NestJS source.                                                                                                                                                                                                                 | Reuses `src/guards/`; but `g guard` then writes two different bodies depending on what is installed, and with `auth-plugin` it still writes `requirePermission('<kebab>')`, not a rate limit or upload check.                                                                        | Small.                                    |
| C: React Router route middleware in `app/server/<name>.server.ts` (the template's `require-user.server.ts` shape)                | React Router route modules export `middleware` (the template's `export const middleware = [requireUser]`, `full-stack-app-files.ts:319`).                                                                                           | Already works today (the reporter's fix); no CLI change but text. It is React Router middleware, not kernel middleware: no `ctx.services`, and it does not run for the `pagePolicies` matcher's request shapes the README lists, so it is a different mechanism from `pagePolicies`. | Docs and texts only.                      |
| D: `src/middleware/` holds both; a file without the priority export is per-route, not E001, and a config reference is not E005   | Laravel: global middleware is appended in `bootstrap/app.php`, route middleware attached with `->middleware()`, classes under `app/Http/Middleware` ([laravel.com/docs/11.x/middleware](https://laravel.com/docs/11.x/middleware)). | One directory; loses E001's detection of a pre-seam global middleware (`seams/middleware.ts:26-31`).                                                                                                                                                                                 | Medium: scanner and two finding rules.    |

### D12 — an existing module `index.ts` that lost its registrar (§3.15)

| Option                                                                                                   | What tools do                            | Developer impact                                                                                                                          | Cost   |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| **A (decided 2026-11-29): treat it as an edited CLI-owned file — warn (D6), regenerate, keep activated** | As D6 A (Go, Nx rewrite files they own). | One rule for every CLI-owned file; the module keeps working; the warning names what was removed.                                          | Small. |
| B: keep the module listed in the activation barrel but leave its index alone; exit 1 with E007           | —                                        | Nothing rewritten; the wrong edit becomes a type error (the barrel imports a missing export), never a silent 404. Inconsistent with D6 A. | Small. |
| C: today's behaviour (drop the module from the activation barrel)                                        | —                                        | Silent 404 — the defect class V13-146 names.                                                                                              | None.  |

### D13 — import specifiers the audited rule refuses, under the parser (§3.1) — decided (A, maintainer 2026-11-29)

Today any import other than a relative path or a known `@setu-ts/*` package makes the config W001
(`sources.ts:230-242`, `:634-642`; audit rounds 5 and 6: a bare specifier "can be remapped by an
import map to anything").

| Option                                                                                              | What tools do                                                                                                                                                                                                                                                           | Developer impact                                                                                                                                                                                               | Cost                    |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| **A (decided 2026-11-29): keep the rule — such a config stays W001**                                | Import maps let a project remap any bare specifier ([WICG import maps](https://github.com/WICG/import-maps); Deno reads an import map from `deno.json` `imports` — Deno page not fetched). No surveyed check tool classifies registrations through an arbitrary import. | No change from today for configs that import `zod`, `node:*` or another package: they keep one W001 (and fail `--strict`). Scaffolded configs import only relative and `@setu-ts/*` modules, so they classify. | None (parity row only). |
| B: classify through any import (a binding is a binding)                                             | ESLint and TypeScript treat every import as an opaque binding.                                                                                                                                                                                                          | More configs classify; a remapped `@setu-ts/x` alias could hide a registration and pass. Reverses an audit decision.                                                                                           | Small; re-audit needed. |
| C: classify, but W001 only when a refused import's binding is used inside a registration expression | —                                                                                                                                                                                                                                                                       | Most configs classify; the audit's case still warns.                                                                                                                                                           | Medium.                 |

### D14 — `generate`'s wiring notices (§3.1) — decided (A, maintainer 2026-11-29)

| Option                                                                             | What tools do                                                                                                                                             | Developer impact                                                                                                                                                            | Cost                                                |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| **A (decided 2026-11-29): move them with `check` (both built by `wiringFinding`)** | No surveyed tool; the repo's own rule: "One capability, one implementation — every entry point honors the same config" (CLAUDE.md self-review checklist). | `setu g` and `setu check` agree on every config; V13-7 and V13-162 configs stop printing a "could not classify"/"not wired" notice on `generate`. §9's deferral is dropped. | Small extra: the same function, one more call path. |
| B: keep the mask for `generate`; document that `generate` and `check` may disagree | —                                                                                                                                                         | A V13-7 config passes `check` but `generate` still prints "could not classify"; two answers for one config.                                                                 | None now; a later letter.                           |

### D15 — ASCII names Docker refuses as a tag (§3.9, §3.10) — decided (A, maintainer 2026-11-29)

The kebab grammar admits `.` and `-` runs (`a..b`, `x.-y`); the Distribution reference component
grammar is `[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*`.

| Option                                                                                             | What tools do                                                                                                                                                                                                                                                                           | Developer impact                                                                                  | Cost                           |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------ |
| **A (decided 2026-11-29): tighten the project-name rule so the kebab is a valid Docker component** | npm forbids a leading `.` or `_` ([docs.npmjs.com … package-json#name](https://docs.npmjs.com/cli/v10/configuring-npm/package-json#name)); Docker's tag reference grammar is the stricter one ([docs.docker.com … image/tag](https://docs.docker.com/reference/cli/docker/image/tag/)). | `setu new a..b` is refused with the rule; every accepted name builds an image as the README says. | Small: one regex, one message. |
| B: keep the names; slug the README tag to the grammar                                              | —                                                                                                                                                                                                                                                                                       | The name works; the image tag differs from the project name.                                      | Small: one slug function.      |

### D16 — a module `index.ts` without the CLI's marker line (§3.15) — decided (A, maintainer 2026-11-29)

| Option                                                                           | What tools do                                                                                                                                                                                                                                                                            | Developer impact                                                                                             | Cost   |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------ |
| **A (decided 2026-11-29): leave it byte-for-byte; E007; keep the module listed** | The repo's own writer refuses a managed file that no longer starts with its marker (`file-writer.ts:98-104`, `ownedMarker`); Go regenerates only files carrying its `Code generated` header ([pkg.go.dev/cmd/go](https://pkg.go.dev/cmd/go#hdr-Generate_Go_files_by_processing_source)). | A hand-written index is never overwritten; a missing registrar is a type error and E007, never a silent 404. | Small. |
| B: rewrite it anyway under the D6 warning                                        | —                                                                                                                                                                                                                                                                                        | The developer's file is replaced; the warning shows what was removed.                                        | Small. |

### D17 — server-only npm packages in `src/shared/` (§3.11) — decided (A, maintainer 2026-11-29)

| Option                                                                             | What tools do                                                                                                                                                                                                                                                                                                                                                      | Developer impact                                                                                                                                                                               | Cost                                                 |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| **A (decided 2026-11-29): accept npm packages and say so in the E017 docs**        | SvelteKit decides server-only by path, not by package ([svelte.dev/docs/kit/server-only-modules](https://svelte.dev/docs/kit/server-only-modules)); Next.js leaves it to a package importing `server-only` ([nextjs.org … server-and-client-components](https://nextjs.org/docs/app/getting-started/server-and-client-components)). Neither inspects npm packages. | A shared module may use `zod` or `date-fns`; a server-only package (`pg`) passes the check and fails in the browser bundle or at run time; the docs say the check does not judge npm packages. | Docs only.                                           |
| B: a denylist of known server packages (drivers, Node-only SDKs), kept as data     | —                                                                                                                                                                                                                                                                                                                                                                  | Common mistakes caught; the list is never complete.                                                                                                                                            | Small, plus upkeep.                                  |
| C: only an allowlist of browser-safe packages, configured in `.setu-ts/check.json` | —                                                                                                                                                                                                                                                                                                                                                                  | Every npm import in `src/shared/` must be listed first; strict but noisy.                                                                                                                      | Medium: a new config key, validation, E011 handling. |

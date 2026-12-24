# setu check — an artifact imported from its own file counts as a hand registration (`@setu-ts/cli`)

> **Status:** Approved 2026-12-22 (D1–D4 as recommended; D5 DeepSeek, then GLM 5.4); D1 amended to
> option A 2026-12-23. Implementation starts after the soak run on this machine ends (after 12:30
> IST, 2026-12-23). Branch: `fix/e005-module-import-check` (a defect in merged `develop`: E005
> misses a registration the config makes under another name). No ROADMAP entry: off-roadmap work has
> no number.

## 0. Objective & scope

`setu.E005` reports an artifact (plugin, controller, …) that `setu.config.ts` registers by hand, and
the scan then leaves it out of the generated barrel so it is not registered twice. Since PR #638 the
decision is a NAME rule (`registersIn`,
`packages/cli/src/diagnostics/hand-registration.ts:346-354`): a mention of the artifact's symbol, or
of a local alias of it, outside comments, import declarations and type positions. It misses a
registration whose code never spells the symbol: a name computed at run time
(`p['Audit' + 'Plugin']`), an opaque use of a namespace (`Object.values(p)`), a default import under
another name, and a binding re-exported by another module under another name. Each miss is a double
registration and a boot failure.

This change adds a MODULE rule as a union: an artifact also counts as registered when the config
uses, in code, any value binding it imports from the artifact's own file, directly or through
re-exports in other project files. The name rule is untouched and still decides every case it
decides today; the module rule can only add positives.

- **In scope:** the module rule (new `import-bindings.ts`, new `import-origins.ts`), its wiring into
  `wiringFacts`/`readArtifactNames` (`artifact-scanner.ts`), the E005 section of
  `packages/cli/skills/setu-check/SKILL.md`, the E005 entry of `docs/cli-check.md`, one CHANGELOG
  line.
- **NOT this change:** non-relative specifiers (tsconfig `paths`, package `imports`, bare packages);
  re-exports written as assignments (`export const X = Imported`); following `import()` targets;
  W001 classification (`wiring.ts`).

## 1. Contracts verified from SOURCE (not names)

| Reference                     | Source (file:line)                                             | Verified surface / fact                                                                                                                      |
| ----------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `registersIn`                 | `packages/cli/src/diagnostics/hand-registration.ts:346-354`    | Name rule: `usedIn(symbol)`, escaped string text, then value-import aliases of `symbol` used                                                 |
| `usedIn`                      | `packages/cli/src/diagnostics/hand-registration.ts:330-332`    | Not exported; mention outside `facts.spans` in `facts.text`, or in `facts.escapedNames`                                                      |
| `RegistrationFacts.spans`     | `packages/cli/src/diagnostics/hand-registration.ts:309-319`    | Excludes whole `ImportDeclaration`s and comments; EMPTY in the `import()` fallback, where `text` is the whole comment-blanked source         |
| `wiringFacts` / `WiringFacts` | `packages/cli/src/utils/artifact-scanner.ts:96-108,289-305`    | `{ path, registers(symbol) }`; one-entry memo on `(source, loader)`; no `fs` or `dir`                                                        |
| `readArtifactNames` decision  | `packages/cli/src/utils/artifact-scanner.ts:443-451`           | `wired = symbols.find((s) => wiring.registers(s))`, skipped when `spec.exports` is empty; `relative = joinPath(spec.dir, entry)`             |
| `scanArtifacts`               | `packages/cli/src/utils/artifact-scanner.ts:510-541`           | Has `fs` and `dir`; reads the wiring once and calls `wiringFacts(read, loader)`                                                              |
| `readTextOrEmpty`             | `packages/cli/src/utils/artifact-scanner.ts:215-233`           | `assertRealPathInside` when `fs.realPath` exists, regular file under `MAX_EXISTING_FILE_BYTES`, else `''`                                    |
| `joinPath`                    | `packages/cli/src/utils/file-writer.ts:159-168`                | Drops empty segments; does NOT resolve `.` or `..`                                                                                           |
| `parseFile` / parser          | `packages/cli/src/diagnostics/config-ast.ts:1145-1158`         | `{ program, comments }` or `undefined` on `SyntaxError`/`RangeError`; same `CONFIG_PARSER_OPTIONS` for any TS module                         |
| Parse budget                  | `packages/cli/src/diagnostics/config-ast.ts:175-217`           | `ConfigParseBudget { usedBytes, limitBytes }`, `reserveConfigParseBytes(budget, source)`                                                     |
| Registering barrels           | `packages/cli/src/seams/plugins.ts:47-73`, `http.ts:192-215`   | A registering barrel IMPORTS each artifact and exports only aggregates (`GENERATED_PLUGINS`, `registerGeneratedRoutes`); it re-exports none  |
| Re-exporting barrels          | `packages/cli/src/seams/services.ts:151,185`, `modules.ts:130` | Functional services barrel re-exports services but has `exports: []` (E005 skipped); a class module index re-exports `XModule`, not a family |
| Module scans                  | `packages/cli/src/utils/module-scanner.ts:542-546`             | Call `scanArtifacts` with the same `fs`/`dir`, so they get the module rule too                                                               |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                   | Resolution (picked side) | Doc deliverable (same PR)               |
| --- | ---------------------------------------------------------------------------------------------------------- | ------------------------ | --------------------------------------- |
| C1  | SKILL.md's E005 section lists only name mentions as a registration; the module rule adds imported bindings | This plan                | Add the module rule to SKILL.md's E005  |
| C2  | `docs/cli-check.md` E005 entry does not say how a hand registration is found                               | This plan                | One sentence on both rules in the entry |

## 3. Design decisions

### 3.1 What counts (D1)

- **Decision:** the artifact `A` at project-relative path `F` counts as registered by hand when the
  name rule says so (unchanged), and also when the config has a value import binding `b` whose
  origin set (3.3) contains `F` and `b`'s local name is used — `nameUsed(facts, local)`, the
  existing `usedIn` exported under that name. A value import binding is an `ImportDefaultSpecifier`,
  `ImportNamespaceSpecifier` or `ImportSpecifier` (identifier or string imported name) in an
  `ImportDeclaration` whose `importKind` is not `type` and whose specifier's `importKind` is not
  `type`. **Amended 2026-12-23 (option A, after the code review):** the binding counts only when it
  reaches `F` under one of `A`'s registered symbols (the `importSymbols` the barrel imports), as
  `default`, or as a namespace, directly or through re-exports (3.3 records the name each origin is
  reached under). A helper or constant from `F` does not count: under the first D1 it dropped
  `EmbeddingsPlugin` from `apps/semantic-search` (its config imports only `embeddingDimensions`) and
  every job processor whose config imports `<NAME>_JOB`/`run<Name>Job` as
  `schematics/job.ts:133-160` documents. A namespace binding counts on any use (`p.X`, `p[k]`,
  `Object.values(p)`, `const { X: P } = p`).
- **Why:** a false E005 drops a registration the barrel owns, as severe as a double registration.
- **Test home:** `artifact-scanner-module-rule.test.ts` rows M1–M14, M30–M31, M35–M38.

### 3.2 Resolving a specifier (D2)

- **Decision:** `resolveCandidates(fromFile, specifier): readonly string[]` (pure). Only a specifier
  starting with `./` or `../` resolves; any other (bare, `/`, `file:`, `#`, `@alias/…`) gives `[]`.
  The specifier is joined to `fromFile`'s directory (the config's is the project root, `''`) and `.`
  and `..` segments are normalized; a path that climbs above the root gives `[]`. Candidates, in
  TypeScript's order (handbook, see D2 table): a specifier ending `.ts`, `.tsx`, `.mts` or `.cts` →
  itself; `.js` → `.ts`, `.tsx`; `.jsx` → `.tsx`; `.mjs` → `.mts`; `.cjs` → `.cts`; anything else →
  `<p>.ts`, `<p>.tsx`, `<p>/index.ts`, `<p>/index.tsx`. `import-origins.ts` takes the FIRST
  candidate that `fs.stat` reports as a regular file inside the project (`assertRealPathInside` when
  `fs.realPath` exists). No existing candidate, a link out of the project, or a stat error → the
  binding is unresolved: it adds no positive, and the name rule still applies.
- **Why:** matches how the project's own TypeScript resolves relative imports; refusing everything
  else keeps a wrong resolution from inventing a positive.
- **Test home:** `import-bindings.test.ts` (candidates table), rows M15–M21.

### 3.3 Following re-exports (D3)

- **Decision:** the origin set of a binding imported from file `F` under name `n` (`n` absent for a
  namespace) is `{F}` plus `follow(F, n)`. `follow` reads `F` through the scanner's `fs`
  (`readTextOrEmpty` semantics), parses it with the config parser and takes
  `moduleExports(program)`:
  - `declared`: names `F` exports from its own declarations
    (`export const|let|var|function|class|enum`, `export default <not an imported binding>`,
    `export { local }` of a non-import local);
  - `reExports`: `{ specifier, exported?, imported? }` for `export { a as b } from 'm'`
    (`exported: b, imported: a`), `export * from 'm'` (both absent), `export * as ns from 'm'`
    (`exported: ns`, `imported` absent), and a local re-export of an imported value binding
    (`import { a } from 'm'; export { a as b }`, `export default a`). `export type …` and type-only
    specifiers are skipped.

  For a named `n`: each re-export with `exported === n` adds its target `T` and
  `follow(T, imported)`; each `export *` adds `T` only when `n` is in `T`'s `declared`, plus
  `follow(T, n)`, and never for `n === 'default'`. For a namespace: every re-export adds its target
  and follows it as a namespace (`export * as ns`) or by its imported name. Limits: depth 8, 32
  files read, 4 MiB parsed through its own `ConfigParseBudget`, and at most 256 `follow` visits in
  total (amended after the code review, which measured a million `stat` calls from 64 KiB of
  source). Each `(fromFile, specifier)` lookup is resolved once per call and memoized. A
  `(file, name)` pair is visited again only when reached at a smaller depth than before, so a long
  first path cannot hide a shorter one, and a cycle still ends. Each origin is recorded with the
  name it is reached under (absent for a namespace), for 3.1. A file that is missing, unreadable,
  over a limit or unparsable contributes nothing past itself.

- **Why:** these are every re-export form TypeScript has besides an assignment; a generated
  registering barrel imports artifacts rather than re-exporting them, so importing its aggregate
  never reaches an artifact.
- **Test home:** `import-origins.test.ts`; rows M22–M29.

### 3.4 A namespace of a re-exporting module (D4)

- **Decision:** `import * as all from './src/plugins/all.ts'` counts every artifact `all.ts`
  re-exports (named or `export *`) on ANY use of `all`, member accesses not tracked.
- **Why:** one rule for every namespace (3.1); tracking members would be a parsed-reference
  decision, the kind rounds 3–5 of PR #638 got wrong. The cost is a false E005 when the config reads
  only a non-artifact member, which `setu check` reports by name.
- **Test home:** rows M27–M28.

### 3.5 Wiring (one config parse, origins per scan)

- **Decision:** `WiringFacts` gains `usesFile(path: string): boolean`.
  `wiringFacts(read, loader?, files?: { fs: IFileSystem; dir: string })` keeps its memo for the
  parse and facts, and when `files` is given computes
  `importOrigins(fs, dir, parsed, facts, parser)` for each call (not memoized: intermediate files
  may change between scans). Without `files`, or when the config does not parse, `usesFile` is
  false. `scanArtifacts` passes `{ fs, dir }`. `readArtifactNames` decides
  `wired = symbols.find((s) => wiring.registers(s)) ?? (wiring.usesFile(relative) ? symbols[0] : undefined)`,
  still only when `spec.exports` is non-empty. In the `import()` fallback `nameUsed` sees the import
  declarations, so any static value import from the artifact file counts, as the name rule there
  already counts the declaration's own text.
- **Why:** the name rule stays first and unchanged; a module-rule positive reports the artifact's
  first symbol, which is what the barrel would have imported.
- **Test home:** `artifact-scanner-module-rule.test.ts`, the existing memo test, `check-command`
  rows.

### 3.6 Who implements (D5)

- **Decision:** DeepSeek (`opencode/deepseek-v4.1-flash-free`) implements; if its free usage runs
  out, GLM 5.4 (`console-z-ai/glm-5.4`) resumes the same opencode session for the rest (maintainer,
  2026-12-22). Review, verification and the develop-failure proof stay with the reviewing session.
- **Why:** the split saves the maintainer's Claude tokens.
- **Test home:** not applicable.

## 4. Exported surface — every symbol names its consumer

All internal to `packages/cli`; nothing new in `src/index.ts`.

**Breaking for implementors:** none

| Exported symbol                              | Kind      | Consumer / real code path that READS it                 |
| -------------------------------------------- | --------- | ------------------------------------------------------- |
| `nameUsed`                                   | function  | `registersIn` (renamed `usedIn`) and `importOrigins`    |
| `valueImports`, `ValueImport`                | fn / type | `importOrigins` for the config and for local re-exports |
| `moduleExports`, `ModuleExports`, `ReExport` | fn / type | `follow` in `import-origins.ts`                         |
| `resolveCandidates`                          | function  | `import-origins.ts`, per binding and per re-export      |
| `importOrigins`                              | function  | `wiringFacts`                                           |
| `WiringFacts.usesFile`                       | method    | `readArtifactNames`                                     |

### 4.1 Options — every option names its consumer

| Option                   | Consumer        | Behavior (per implementation)                                                     |
| ------------------------ | --------------- | --------------------------------------------------------------------------------- |
| `files` on `wiringFacts` | `importOrigins` | Absent → `usesFile` false (direct test callers); `scanArtifacts` always passes it |

## 5. Implementation files

| File                                                | Purpose                                                                    |
| --------------------------------------------------- | -------------------------------------------------------------------------- |
| `packages/cli/src/diagnostics/import-bindings.ts`   | New, pure: `valueImports`, `moduleExports`, `resolveCandidates` (3.2, 3.3) |
| `packages/cli/src/utils/import-origins.ts`          | New: `importOrigins`, `follow`, limits (3.2–3.4)                           |
| `packages/cli/src/diagnostics/hand-registration.ts` | `usedIn` exported as `nameUsed`; nothing else changes                      |
| `packages/cli/src/utils/artifact-scanner.ts`        | `WiringFacts.usesFile`, `wiringFacts(files)`, decision (3.5)               |
| `packages/cli/skills/setu-check/SKILL.md`           | E005 section (C1)                                                          |
| `docs/cli-check.md`                                 | E005 entry (C2)                                                            |
| `CHANGELOG.md`                                      | One line under Unreleased                                                  |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

The decision table is DATA in `test/unit/utils/artifact-scanner-module-rule.test.ts`, run through
`scanArtifacts(createFakeFs(files), dir, [PLUGINS_SEAM])` with the artifact
`src/plugins/serializable-check.plugin.ts` exporting `SerializableCheckPlugin` (S) and
`SERIALIZABLE_DEFAULTS`; "E005" means `manual` names the artifact and `artifacts.plugin` omits it.
`develop` is the answer on `origin/develop`; every row whose two columns differ must fail on develop
(shown by restoring develop's `src/` and running the file) and pass with the change.

| #   | Config (and extra project files)                                                                                                                                              | develop | new  |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ---- |
| M1  | known miss: `import * as p from './src/plugins/serializable-check.plugin.ts'; app.register(p['Serializable' + 'CheckPlugin']())`                                              | no      | E005 |
| M2  | known miss: `import * as p from '…plugin.ts'; for (const f of Object.values(p)) app.register(f())`                                                                            | no      | E005 |
| M3  | known miss: `all.ts`: `export { SerializableCheckPlugin as Check } from './serializable-check.plugin.ts'`; config `import { Check as C } from './src/plugins/all.ts'; C()`    | no      | E005 |
| M4  | named `import { S } from '…plugin.ts'; S()`                                                                                                                                   | E005    | E005 |
| M5  | `import { S as Y } …; Y()`                                                                                                                                                    | E005    | E005 |
| M6  | `import { "S" as Y } …; Y()`                                                                                                                                                  | E005    | E005 |
| M7  | default `import Check from '…plugin.ts'; app.register(Check())`                                                                                                               | no      | E005 |
| M8  | `import * as p …; p.S()`                                                                                                                                                      | E005    | E005 |
| M9  | `import * as p …; const k = pick(); p[k]()`                                                                                                                                   | no      | E005 |
| M10 | `import * as p …; const { S: P } = p; P()`                                                                                                                                    | E005    | E005 |
| M11 | `import { SERIALIZABLE_DEFAULTS as D } …; use(D)` (a helper binding; option A)                                                                                                | no      | no   |
| M12 | type-only: `import type * as p …; let x: p.S`; `import type { S as Y } …; let y: Y`; `import { type S as Z } …; let z: Z`                                                     | no      | no   |
| M13 | value imports never used: namespace, default and `{ S as Y }`                                                                                                                 | no      | no   |
| M14 | `import { S as Y } …` and `Y` only in a comment and a type annotation                                                                                                         | no      | no   |
| M15 | `.js` specifier: `import Check from './src/plugins/serializable-check.plugin.js'; Check()`                                                                                    | no      | E005 |
| M16 | extensionless: `import Check from './src/plugins/serializable-check.plugin'; Check()`                                                                                         | no      | E005 |
| M17 | normalized: `import Check from './src/other/../plugins/serializable-check.plugin.ts'; Check()`                                                                                | no      | E005 |
| M18 | bare specifier: `import Check from '@app/plugins/serializable-check.plugin.ts'; Check()` (unresolved)                                                                         | no      | no   |
| M19 | bare specifier, name rule still applies: `import { S } from '@app/plugins/serializable-check.plugin.ts'; S()`                                                                 | E005    | E005 |
| M20 | climbs out: `import Check from '../x/src/plugins/serializable-check.plugin.ts'; Check()`                                                                                      | no      | no   |
| M21 | directory index: `src/plugins/bundle/index.ts` re-exports S as `Check`; config `import { Check as C } from './src/plugins/bundle'; C()`                                       | no      | E005 |
| M22 | `export *`: `all.ts`: `export * from './serializable-check.plugin.ts'`; config `import { S as C } from './src/plugins/all.ts'; C()`                                           | E005    | E005 |
| M23 | `export *` does not invent: `all.ts` star-re-exports the artifact and `export { Other } from './other.ts'`; config `import { Other as O } …all.ts; O()`                       | no      | no   |
| M24 | two hops: `a.ts` → `b.ts` → artifact, renamed at each hop; config uses the last name                                                                                          | no      | E005 |
| M25 | local re-export: `all.ts`: `import { S as X } from './serializable-check.plugin.ts'; export { X as Check }`; config `import { Check as C } …; C()`                            | no      | E005 |
| M26 | `export default` of an import: `all.ts`: `import X from './serializable-check.plugin.ts'; export default X`; config `import D from './src/plugins/all.ts'; D()`               | no      | E005 |
| M27 | namespace of a re-exporter: `import * as all from './src/plugins/all.ts'; Object.values(all)` (all.ts re-exports S)                                                           | no      | E005 |
| M28 | `export * as ns`: `all.ts`: `export * as ns from './serializable-check.plugin.ts'`; config `import { ns as n } …; n.S()`                                                      | E005    | E005 |
| M29 | `export type { S as Check } from …` in all.ts; config `import { Check as C } …; let c: C` (type-only re-export)                                                               | no      | no   |
| M30 | generated barrel: `import { GENERATED_PLUGINS } from './src/plugins/index.ts'; plugins: [...GENERATED_PLUGINS]` (barrel imports S)                                            | no      | no   |
| M31 | generated barrel namespace: `import * as gen from './src/plugins/index.ts'; gen.GENERATED_PLUGINS`                                                                            | no      | no   |
| M32 | listing-only seam: functional services barrel re-exports a service; config imports it under another name and uses it                                                          | no      | no   |
| M33 | unparsable config with a value import of the artifact under another name (module rule off; raw text)                                                                          | no      | no   |
| M34 | config with `import()`: `import Check from '…plugin.ts'` unused, plus `await import('./x.ts')` (3.5 fallback)                                                                 | no      | E005 |
| M35 | helper only, plugin from the barrel: `import { GENERATED_PLUGINS } from './src/plugins/index.ts'; import { SERIALIZABLE_DEFAULTS } from '…plugin.ts'`, both used              | no      | no   |
| M36 | job guidance (`JOBS_SEAM`): `import { NIGHTLY_JOB, runNightlyJob } from './src/jobs/nightly.job.ts'` used in a scheduler job; `createNightlyJobProcessor` stays in the barrel | no      | no   |
| M37 | helper through a renamed re-export: `all.ts`: `export { SERIALIZABLE_DEFAULTS as D } from …`; config `import { D } …all.ts; use(D)`                                           | no      | no   |
| M38 | namespace of the artifact file used only for a helper: `import * as p …; use(p.SERIALIZABLE_DEFAULTS)` (namespace counts on any use)                                          | no      | E005 |
| M39 | direct default import of the artifact after a namespace of a 300-name barrel that uses up the 256 visits                                                                      | no      | E005 |
| M40 | `export *` into an artifact file that re-exports its own symbol, reached through a renamed hop                                                                                | no      | E005 |
| M41 | `export *` of the artifact hidden by the module declaring the same name                                                                                                       | no      | none |
| M42 | `export *` of the artifact hidden by a named re-export of the same name                                                                                                       | no      | none |

Every row of the existing `SHAPES` table (`hand-registration.test.ts`, rows 1–29 with lettered rows)
also runs through `scanArtifacts` with the artifact file present and must give the same answer as
through `registersIn`; the table moves to `test/unit/diagnostics/hand-registration-shapes.ts` and
both files import it.

| Test file                                                    | src covered                           | Key assertions (and the signature each call type-checks against)                                                                                                                                                                                |
| ------------------------------------------------------------ | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/unit/utils/artifact-scanner-module-rule.test.ts` (new) | `artifact-scanner.ts`, both new files | M1–M34 and the SHAPES parity through `scanArtifacts(fs, dir, [PLUGINS_SEAM])`; a module scan (`scanModuleArtifacts`) row with an aliased default import of a module controller                                                                  |
| `test/unit/diagnostics/import-bindings.test.ts` (new)        | `import-bindings.ts`                  | `valueImports` per specifier kind and type-only skips; `moduleExports` per export form (declared, every re-export, `export type` skipped); `resolveCandidates` table incl. `..` above root, every extension mapping, non-relative → `[]`        |
| `test/unit/utils/import-origins.test.ts` (new)               | `import-origins.ts`                   | depth 8 stops; 32-file cap; 4 MiB budget; cycle `a ↔ b` ends; link out of the project (fake `realPath`), oversized, directory and unparsable intermediate add nothing past themselves; first existing candidate wins (`x.ts` over `x/index.ts`) |
| `test/unit/diagnostics/hand-registration.test.ts`            | `hand-registration.ts`                | Unchanged assertions, importing `SHAPES` from the fixture; `nameUsed` export                                                                                                                                                                    |
| `test/unit/check-command.test.ts`                            | E005 end to end                       | `setu check` reports E005 for M2, M3 and M7, and not for M30                                                                                                                                                                                    |

## 7. Verification gates

```bash
git branch --show-current   # fix/e005-module-import-check
pnpm run check:plan
pnpm run fmt
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run check:docs
SETU_TEST_MEMBER=packages/cli pnpm exec vitest run <touched test files>
setu-handback-gate          # full: CLI shards with per-file coverage ≥ 90% branch/function/line
```

The CLI member is never run unsharded. The develop-failure proof: restore `origin/develop`'s
`hand-registration.ts` and `artifact-scanner.ts`, delete the two new `src/` files, run the
module-rule test file, record which rows fail (exactly those whose columns differ), restore with
`git checkout`.

## 8. Risks & mitigations

- **A false E005 from an over-wide origin** (a namespace of the artifact file or of a re-exporter,
  row M38). The barrel then omits a wanted artifact. Mitigation: `setu check` reports E005 naming
  the artifact and the config, and the fix is to import the helper by name. Helper bindings no
  longer count (option A).
- **Reading project files beyond the config.** Mitigation: only files the config's relative imports
  reach, each link-checked at resolution and read through `readRegularFile` (no-follow open, size
  checked on the handle) where the filesystem offers it, else through the capped, link-checked
  `readTextOrEmpty` read, within depth, file, byte and lookup limits.
- **Slower scans.** Mitigation: each specifier is resolved and each file parsed at most once per
  scan, within the 256-visit and 1,024-lookup budgets, and one diagnosis runs the pass once.

## 9. Out of scope

- tsconfig `paths` and package `imports` specifiers: unresolved, name rule only (documented).
- Assignment re-exports (`export const X = Imported`) and `import()` targets.
- W001 alias handling in `wiring.ts`.

## 10. Design security review

Added after the first committed-tree audit (on `58ceeb059`) found this plan had none; the maintainer
chose to add it here and re-audit the fix head (2026-12-24). It records the review the audit checks
against.

**Reviewed flow.** `setu check`, `setu sync` and every generator that plans a barrel call
`diagnoseProject`, which scans the artifact folders and module indexes. For E005 the scan parses
`setu.config.ts`, takes each value import whose local name the config uses, resolves its relative
specifier to a project file, and follows that file's re-exports (`export { … } from`, `export *`,
`export * as`, an imported binding exported again) through further project files. Each followed file
is read, parsed with the loaded config parser, and reduced to its declared and re-exported names.
The only output is a set of origins (file and names) that decides whether an artifact counts as
registered by hand: an E005 finding, and the barrel `setu sync` writes. No followed file's text
appears in any finding, log or written file.

**Assets.** The machine running the CLI: files outside the project, CPU, memory and wall time of a
`setu check` run in CI. The barrel the CLI writes: a wrong origin drops a registration (false E005)
or keeps a double registration (missed E005).

**Attackers.** The author of a pull request against a project that runs `setu check` in CI: they
control every file in the tree, including `setu.config.ts`, symlinks, special files and any number
of re-export chains, but not the CLI or the machine. Not in scope: a local user who can already run
code as the CI user, and a process rewriting the tree during the run (reduced, below, where the
filesystem allows it).

**Approved budgets, per follow pass.** 8 re-export levels; 32 parsed files; 4 MiB of parsed source;
1 MiB per file; 256 follow visits; 1,024 filesystem lookups (each `stat` and each real-path
resolution of a distinct path counts once, each file read through `readRegularFile` on a filesystem
with `realPath` adds the real-path answer it is opened at, and no counted lookup runs once the cap
is spent; resolving the project root on each containment check, and the checked read of a filesystem
without `readRegularFile`, are outside the cap). One pass per diagnosis when the scans share a
filesystem view (`shareImportOrigins`); a filesystem that is not shared recomputes per call.

**Obligations the implementation audit must meet.**

1. No read outside the project: absolute, `file:`, `..`-climbing, NUL-bearing and bare specifiers; a
   symlinked file, intermediate file or directory pointing outside; a link to `/dev/zero` or a FIFO.
   Each is refused with nothing recorded and nothing quoted.
2. Every budget above holds when reached, each shown with a negative control (raising or removing it
   makes the probe exceed it): the visit and lookup caps stop the whole pass, the depth limit stops
   that chain, the file cap stops further parsing, and the byte cap skips any file that would exceed
   it.
3. A hostile tree (many missing star targets, many spellings of one path, deep nesting, a parser
   blow-up input) stays within the lookup and parse budgets, and a diagnosis with several modules
   runs the pass once.
4. Where the filesystem offers `readRegularFile`, a followed file is opened without following a
   link, with the size checked on the open handle, so a file swapped for a link, a special file or
   an oversized file between check and read is refused, and so is a path whose real path changed
   between resolution and the read. A directory swapped for a link between that last real-path
   answer and the open, or one regular file swapped for another, is not; that needs a writer inside
   the project during the run, and nothing read is quoted.
5. Names taken from followed files (`__proto__`, `constructor`) cannot change any object the scanner
   reads, and no followed text reaches a finding.

**Findings table.**

| Threat                                                      | Resolution                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Path escape through a specifier or link                     | Relative specifiers only; `assertRealPathInside` on every resolved file, memoized per path; failure records nothing                                                                                                                                                                                                     |
| Lookup amplification (missing star targets, path spellings) | 1,024-lookup cap per pass, checked before every counted lookup (root resolution and the no-`readRegularFile` read are outside it); resolution and its real path memoized per path, one more real-path answer per file read; direct imports resolved before any chain                                                    |
| Repetition per module scan                                  | `shareImportOrigins` on the diagnosis's scan view; one pass per root and config source                                                                                                                                                                                                                                  |
| Parse cost                                                  | 32 files, 4 MiB and 1 MiB per file, through its own 4 MiB parse budget per pass                                                                                                                                                                                                                                         |
| Check-then-read swap                                        | `readRegularFile` (no-follow open, handle size check) on the real path when available, the config itself answered from the diagnosis snapshot; else the checked `readTextOrEmpty` read. A real path that changed since resolution is refused; a directory swapped between the last real-path answer and the open is not |
| Prototype keys in names                                     | Names held in `Set` and `Map`, never as object keys                                                                                                                                                                                                                                                                     |

# setu check — which mentions of an artifact count as a hand registration (`@setu-ts/cli`)

> **Status:** Approved 2026-12-21 (D1 exclusion rule, D2 GLM 5.3 Flash implements). Branch:
> `fix/release-plain-tests-and-check-gaps` (the post-0.14.0 fix batch; the user chose to build this
> on it, 2026-12-21). No ROADMAP entry: off-roadmap work has no number.

## 0. Objective & scope

`setu.E005` reports an artifact (plugin, controller, …) that `setu.config.ts` registers by hand, and
the scan then leaves it out of the generated barrel so it is not registered twice. Today any
whole-word mention of the artifact's export outside a comment counts (`readArtifactNames`,
`packages/cli/src/utils/artifact-scanner.ts:436-439`). So a leftover import, an `import type`, a
string, an object key or a type raises a false E005 and keeps a wanted artifact out of the barrel.

This change removes only the mentions the parser PROVES are not a registration, and counts every
other mention. An import shape the rule does not know still counts, so the worst outcome is a false
E005, never a double registration (the failure that every reference-list attempt on this branch,
`f13e87677` and `13b7bdbc8`, produced). The same import facts let `classifyWiring` see an aliased
`registerModules` or barrel symbol.

- **In scope:** the E005 decision (`artifact-scanner.ts`), alias facts in `config-ast.ts`, aliases
  in `classifyWiring` (`packages/cli/src/diagnostics/wiring.ts:46-53`), the E005 section of
  `packages/cli/skills/setu-check/SKILL.md`, a CHANGELOG line.
- **NOT this change:** resolving import paths to the artifact's file (a re-export module that
  bundles the artifact under another name stays unseen, exactly as on `develop`); W001
  classification; the second config parse in `setu check` (`diagnose.ts` and the scanner each parse,
  both capped at 1 MiB).

## 1. Contracts verified from SOURCE (not names)

| Reference                  | Source (file:line)                                      | Verified surface / fact                                                                                                              |
| -------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `readArtifactNames`        | `packages/cli/src/utils/artifact-scanner.ts:339-468`    | Takes `wiring?: ProjectWiring` (`{ path, source }`); `wired = symbols.find((s) => mentionsSymbol(wiring.source, s))` at 436-439      |
| `scanArtifacts`            | `packages/cli/src/utils/artifact-scanner.ts:507-542`    | Reads the wiring once per call, blanks comments through `visibleWiringSource` (one-entry memo), passes it to every family            |
| Callers of the two readers | `grep -rn "readArtifactNames(\|readProjectWiring(" src` | Only `artifact-scanner.ts` itself; tests call `readArtifactNames` directly                                                           |
| `parseFile` / `ParsedFile` | `packages/cli/src/diagnostics/config-ast.ts:1111-1139`  | `{ program, comments }`; returns `undefined` on `SyntaxError`/`RangeError`; nodes carry `start`/`end` offsets                        |
| `loadConfigParser`         | `packages/cli/src/diagnostics/config-ast.ts:221-230`    | Lazy `@babel/parser`, optional loader seam for tests                                                                                 |
| Import walk                | `packages/cli/src/diagnostics/config-ast.ts:556-570`    | Reads `entry.imported`/`entry.local` with `identifierName`, which returns `undefined` for a `StringLiteral` imported name            |
| `identifierName`           | `packages/cli/src/diagnostics/ast.ts:34-37`             | `Identifier` only                                                                                                                    |
| Dynamic import stop        | `packages/cli/src/diagnostics/config-ast.ts:576,620`    | `recordStop` keeps only the FIRST stop, so `undecidable.reason` cannot tell whether `import()` occurs; this change detects it itself |
| `classifyWiring`           | `packages/cli/src/diagnostics/wiring.ts:46-53`          | `registerModules` wired only by `ast.calls.has(symbol)`; others by `ast.references.has(symbol)`; no alias handling                   |
| `ConfigAst.calls`          | `packages/cli/src/diagnostics/config-ast.ts:577-585`    | Holds a called identifier and a non-computed member's property (`m.registerModules(app)` already counts)                             |
| `CLI src/index.ts` exports | `packages/cli/src/index.ts`                             | None of the symbols touched here is exported                                                                                         |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                | Resolution (picked side) | Doc deliverable (same PR)                |
| --- | ------------------------------------------------------------------------------------------------------- | ------------------------ | ---------------------------------------- |
| C1  | SKILL.md E005 says a leftover import, `import type`, string or object key counts; the new rule says not | The new rule (this plan) | Rewrite the E005 paragraph in `SKILL.md` |

`docs/cli-check.md:136` describes E005 only as "registered both by its barrel and by hand" and stays
true.

## 3. Design decisions

### 3.1 The E005 rule: exclude proven-harmless mentions (D1, approved 2026-12-21)

New internal module `packages/cli/src/diagnostics/hand-registration.ts` exports
`registersByHand(source: string, parsed: ParsedFile | undefined, symbol: string): boolean`:

1. `parsed === undefined` (the config does not parse): whole-word match over the raw source.
2. The program contains an `ImportExpression`, or a `CallExpression` whose callee is `Import`, at
   any depth: whole-word match over the source with comments blanked (today's rule).
3. Otherwise collect EXCLUDED spans `[start, end)`:
   - every comment;
   - every `ImportDeclaration`, whole (imports are handled by step 5);
   - type-only subtrees: `TSTypeAnnotation`, `TSTypeParameterInstantiation`,
     `TSTypeParameterDeclaration`, `TSTypeAliasDeclaration`, `TSInterfaceDeclaration`, and the
     `typeAnnotation` child of `TSAsExpression`, `TSSatisfiesExpression` and `TSTypeAssertion`;
   - the key of an `ObjectProperty` or `ObjectMethod` whose parent is an `ObjectExpression`, when
     `computed` is false and `shorthand` is false.
4. Registered when the raw source has a whole-word occurrence of `symbol` outside every excluded
   span.
5. Registered when a value import binds `symbol` under another local name that occurs outside every
   excluded span: an `ImportSpecifier` in an `ImportDeclaration` whose `importKind` is not `type`,
   whose own `importKind` is not `type`, whose imported name (an `Identifier` name, or a
   `StringLiteral` value) is `symbol`, and whose local name differs.

Every node type not listed in step 3 counts; that is the fail-safe direction. The whole-word test
for a local name uses `(?<![\w$])name(?![\w$])` with `$` escaped, since a local may contain `$`.

### 3.2 One parse per config, reused across module scans

`scanArtifacts` parses the wiring once through a one-entry memo keyed on source and loader
(replacing the comment-blanking memo of `visibleWiringSource`) and passes `readArtifactNames` a
`WiringFacts` value: `{ path: string; registers(symbol: string): boolean }`, built by an exported
`wiringFacts(read: ProjectWiring, loader?: ConfigParserLoader): Promise<WiringFacts>`.
`readArtifactNames` takes `wiring?: WiringFacts` and calls `wiring.registers(symbol)`.
`mentionsSymbol` stays for the barrel check (line 452), and `blankComments` stays for step 2.

### 3.3 Alias facts for `classifyWiring`

`ConfigAst` gains `importLocals: ReadonlyMap<string, ReadonlySet<string>>`: for every value
`ImportSpecifier` (same `importKind` rules as 3.1 step 5), imported name (an `Identifier` name, or a
`StringLiteral` value) to its local names. Namespace and default imports are absent. `failedAst`
returns an empty map. `classifyWiring` checks `[symbol, ...importLocals.get(symbol) ?? []]`: wired
when any of them is in `ast.calls` (for `registerModules`) or `ast.references` (for the rest). The
`unusedImports` list in `wiringFinding` is unchanged: an alias imported and never used is still
reported as an unused import of the imported name.

### 3.4 Amendment after the round-5 review (approved 2026-12-21)

Strings and template text COUNT. A string can read the artifact from any object that holds it: a
namespace (`p['S']`), an imported registry or default export, a `require`d module, or through a
variable (`const k = 'S'; p[k]`). No rule about where a string sits is safe, and a list of
module-loading forms that triggers a text fallback misses the registry and default-export cases. The
cost is a false E005 for a string that only mentions the artifact, as before this change. The same
review made the walk iterative (a 5,000-deep member chain overflowed the recursive walk) and proves
the excluded spans and aliases once per parse (`registrationFacts`), searched by binary search over
sorted, merged spans (`registersIn`).

### 3.5 Amendment after the round-6 review (approved 2026-12-21)

Object keys COUNT: a key read back through `Object.keys` or `for…in` selects the artifact as a
string does. A name written with a unicode escape (`\u0041uditPlugin`) is decided by the value the
parser decoded: the walk records every identifier and string, outside the excluded positions, whose
source text differs from its decoded value, and `registersIn` checks those beside the text match.
The excluded positions are now only those that never run: comments, import declarations and the
listed type positions. `registersByHand` is removed; `wiringFacts` and the tests call `registersIn`
over `registrationFacts`.

## 4. Exported surface — every symbol names its consumer

All symbols are internal to `packages/cli` (nothing new in `src/index.ts`).

**Breaking for implementors:** none

| Exported symbol          | Kind     | Consumer / real code path that READS it                |
| ------------------------ | -------- | ------------------------------------------------------ |
| `registrationFacts`      | function | `wiringFacts` in `artifact-scanner.ts`, once per parse |
| `registersIn`            | function | `WiringFacts.registers`                                |
| `RegistrationFacts`      | type     | the parse memo in `artifact-scanner.ts`                |
| `wiringFacts`            | function | `scanArtifacts`; tests of `readArtifactNames`          |
| `WiringFacts`            | type     | `readArtifactNames`'s `wiring` parameter               |
| `ConfigAst.importLocals` | field    | `classifyWiring` in `wiring.ts`                        |

### 4.1 Options — every option names its consumer

| Option                      | Consumer                        | Behavior (per implementation)                    |
| --------------------------- | ------------------------------- | ------------------------------------------------ |
| `loader` on `scanArtifacts` | the parse memo in `wiringFacts` | Test seam: counts parses; production passes none |

## 5. Implementation files

| File                                                | Purpose                                                       |
| --------------------------------------------------- | ------------------------------------------------------------- |
| `packages/cli/src/diagnostics/hand-registration.ts` | New: `registrationFacts`, `registersIn` (3.1, 3.4, 3.5)       |
| `packages/cli/src/utils/artifact-scanner.ts`        | `WiringFacts`, `wiringFacts`, memo, `readArtifactNames` (3.2) |
| `packages/cli/src/diagnostics/config-ast.ts`        | `importLocals` (3.3)                                          |
| `packages/cli/src/diagnostics/wiring.ts`            | Aliases in `classifyWiring` (3.3)                             |
| `packages/cli/skills/setu-check/SKILL.md`           | E005 paragraph (C1)                                           |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

The shape table is DATA in `hand-registration.test.ts`: one row per shape, iterated through
`registersByHand` with a real parse. Each config below imports the artifact
`SerializableCheckPlugin` (S) from `./src/plugins/serializable-check.plugin.ts` unless the row says
otherwise.

| #   | Shape                                                                              | Registered |
| --- | ---------------------------------------------------------------------------------- | ---------- |
| 1   | `app.register(S())`                                                                | yes        |
| 2   | `plugins: [S()]` and `[S]`                                                         | yes        |
| 3   | shorthand property `{ S }`                                                         | yes        |
| 4   | property value `{ a: S }`                                                          | yes        |
| 5   | `import { S as P }` then `P()`                                                     | yes        |
| 6   | `import { "S" as P }` then `P()`                                                   | yes        |
| 7   | `import * as p` then `p.S()`                                                       | yes        |
| 8   | `import * as p` then `const { S: P } = p; P()`                                     | yes        |
| 9   | `import * as p` then `const { S } = p`                                             | yes        |
| 10  | `Object.freeze({})` first, then `const { S: P } = await import('…'); P()`          | yes        |
| 11  | an unparsable config that mentions S                                               | yes        |
| 12  | S in a regular-expression literal                                                  | yes        |
| 13  | `export { S } from '…'`                                                            | yes        |
| 14  | `const t = typeof S` (value `typeof`)                                              | yes        |
| 15  | computed key `{ [S]: 1 }`                                                          | yes        |
| 16  | template `` `${S}` ``                                                              | yes        |
| 17  | `other.S` (member of a non-namespace object)                                       | yes        |
| 18  | `import S from '…'` (default) then `S()`                                           | yes        |
| 19  | line comment and block comment naming S                                            | no         |
| 20  | `import { S }` never used                                                          | no         |
| 21  | `import type { S }` and `import { type S }`                                        | no         |
| 22  | `import { S as P }` with P never used                                              | no         |
| 23  | `import { type S as P }` then `let x: P`                                           | no         |
| 24  | string `'S'` and template text `` `S` `` (amended: counts, see 3.4)                | yes        |
| 25  | object key `{ S: false }` and method key `{ S() {} }` (amended: count, see 3.5)    | yes        |
| 26  | `let t: S`, `x as S`, `x satisfies S`, `type T = typeof S`, `interface I { a: S }` | no         |
| 27  | `import S from '…'` (default) never used                                           | no         |

| Test file                                               | src covered            | Key assertions (and the signature each call type-checks against)                                                                                                                                                   |
| ------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `test/unit/diagnostics/hand-registration.test.ts` (new) | `hand-registration.ts` | The 27-row table through `registersByHand(source, parseFile(await loadConfigParser(), source), 'SerializableCheckPlugin')`; a `$` local name; a fixed import-only row with a node type outside step 3 still counts |
| `test/unit/utils/artifact-scanner-adoption.test.ts`     | `artifact-scanner.ts`  | Through `scanArtifacts`: rows 5, 8, 10, 20, 21, 25 decide barrel membership and `manual`; the memo test parses once and reparses a changed source                                                                  |
| `test/unit/check-command.test.ts`                       | E005 end to end        | `setu check` exits 0 without E005 for rows 19–22, 24, 25; reports E005 for rows 1, 5, 8, 11                                                                                                                        |
| `test/unit/diagnostics/config-ast.test.ts`              | `config-ast.ts`        | `importLocals` for a plain import, an alias, a string-named alias, two aliases of one name, type-only (absent), namespace and default (absent)                                                                     |
| `test/unit/check-wiring.test.ts`                        | `wiring.ts`            | `import { registerModules as rm }; rm(app)` wired; `{ "registerModules" as rm }` wired; alias never called unwired with the unused-import note; `{ GENERATED_PLUGINS as P }` spread wired; type-only alias unwired |

Rows 5, 6, 8 and 10 must fail with the matcher of `13b7bdbc8`; the alias rows in
`check-wiring.test.ts` must fail on `adb267097`. The implementer shows both (revert, run, restore)
in the report.

## 7. Verification gates

- Narrow runs: `SETU_TEST_MEMBER=packages/cli pnpm exec vitest run <touched files>`; the CLI member
  is never run unsharded.
- `pnpm run fmt`, `pnpm run fmt:check`, `pnpm run lint`, `pnpm run check`, `pnpm run check:docs`.
- The implementer ends with `setu-handback-gate --no-suites`; the reviewer runs the full
  `setu-handback-gate` (CLI coverage per file at least 90% on branch, function and line).
- code-review and docs-claims on the range, then the CodeRabbit CLI on the same commit.

## 8. Risks & mitigations

- **A shape the table misses.** Mitigation: step 3 lists only excluded positions; anything else
  counts, so a missed shape gives a false E005 with an obvious fix (delete the mention), never a
  double registration.
- **Offsets after a BOM or CRLF.** Babel offsets index the same string the regex scans; one test row
  uses CRLF line endings.
- **A large config.** Reads stay capped at 1 MiB (`MAX_EXISTING_FILE_BYTES`); the walk is linear.

## 9. Out of scope

Following imports into other modules (a re-export module that bundles the artifact); the second
config parse in `setu check`; W001.

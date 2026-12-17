# Milestone 144 — Agent guidance: finding repairs, corrections and `llms.txt` (`@setu-ts/cli`, `website/`)

> **Status:** Decided (D1–D9 A, 2026-12-17); implementing. Branch: `feat/m144-agent-guidance`.
> `develop` and `main` are protected — all work (implementation + fixes) stays on this one branch
> until it merges via a single merge request.

## 0. Objective & scope

Setu-TS is built for coding agents, so what an agent is told when something is wrong is part of the
product. Today a `setu check` finding prints its id and, for some ids, a fix line; the only
description of an id is one table in `docs/cli.md`; the output is text only; the agent brief states
rules but never shows the wrong shape beside the right one; and an assistant without the project
installed has no index of the docs to fetch. This milestone ships one repair section per finding id
inside `@setu-ts/cli`, a generated JSON catalog beside it, two pointer lines on the first finding of
each id, `setu check --json`, a corrections section in the brief, and `/llms.txt` plus
`/llms-full.txt` on the website. The boundary: no finding changes what it detects or its exit
status; the 53 agent cards stay cards.

- **In scope:** the repair file and generated catalog (`packages/cli`); the pointer lines and
  `--json` in `setu check`; a corrections section in `renderBrief`; `/llms.txt` and `/llms-full.txt`
  written by the website build and covered by its link check; `docs/cli.md`, `PUBLIC_API.md` (CLI
  section), `CHANGELOG.md` and `docs/upgrading.md` entries; the manifest generator listing the new
  shipped folder.
- **NOT this milestone:** converting the agent cards to skills (ROADMAP "Not in scope", permanent);
  a second primer (permanent); new finding kinds or changed detection (each owning milestone); the
  re-run of the guarded-writes agent build, which is a measurement on the `0.14.0` release
  candidate, recorded by the release smoke run, not a gate of this merge request; the documentation
  letter M143n (starts after M150).

## 1. Contracts verified from SOURCE (not names)

| Reference                                       | Source (file:line)                                                                                                            | Verified surface / fact                                                                                                                                                                                                                                                                        |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FINDING_IDS`                                   | `packages/cli/src/diagnostics/ids.ts:5-33`                                                                                    | 28 ids, not the 25 ROADMAP names: `setu.E001`–`setu.E020` and `setu.W001`–`setu.W008`. Keyed by finding `kind`; `unwired` maps to two ids by `outcome` (`E006`, `W001`). The id letter is the severity.                                                                                        |
| `findingId`, `findingPath`                      | `packages/cli/src/diagnostics/ids.ts:36-51`                                                                                   | Pure lookups from a `Finding`; `findingPath` gives the project-relative location used for sorting and silences.                                                                                                                                                                                |
| `renderCheckFindings`                           | `packages/cli/src/diagnostics/render.ts:415-436`                                                                              | Sorts by path then kind, prints `<severity> <id>: <first line>` then the remaining lines to the `error` sink (stderr), returns `{ errors, warnings }`; `strict` counts warnings as errors. Exported, called by `check.ts` twice and by unit tests directly.                                    |
| `lines(finding)`                                | `packages/cli/src/diagnostics/render.ts:25-…`                                                                                 | Per-kind wording; some kinds return one line, some add indented fix lines (`policyHint` for E001/E005 under `src/middleware/` — the V13-194 fix already shipped in M143g).                                                                                                                     |
| `runCheckCommand`                               | `packages/cli/src/commands/check.ts:263-326`                                                                                  | Flags today: `--dir`, `--strict`, `--no-silence`; findings go to `deps.error`, the summary line to `deps.log`; workspace runs prefix each line with the member name through `forEachProject`; the root's own brief is checked by `workspaceRootBrief`. Exit: `0`, `1` any error, `2` usage.    |
| `readSilence`                                   | `packages/cli/src/diagnostics/silence.ts`                                                                                     | Filters findings by id and path before rendering; returns `{ findings, silenced }`.                                                                                                                                                                                                            |
| `renderBrief`, `RULE_BLOCKS`                    | `packages/cli/src/agents/render.ts:87-164`, `rules.ts:33-153`                                                                 | The brief: introduction (Rule 0 names `node_modules/@setu-ts/<package>/AGENT_CARD.md`, or `../../node_modules` for a member), Commands, Schematics, Rules (numbered, filtered by `applies(facts)`), Project map, Installed packages, starter arms, Not installed.                              |
| Brief byte budget                               | `packages/cli/test/unit/agents/budget.test.ts:62-69`                                                                          | 13,824 bytes for `renderBrief(facts)` and `renderBrief(facts, true)`. **Measured 2026-12-17 on this branch's base: largest is 13,820 (deno/functional/all addable packages)** — 4 bytes of headroom. Raised before: 12,288 → 13,312 (M133) → 13,568 → 13,824 (M143g).                          |
| Installed CLI path, every runtime               | `packages/cli/src/templates/project-files.ts:1964,2543`; `root-settings.ts:18-21`                                             | Node, Bun and Workers projects list `@setu-ts/cli` in `devDependencies`; Deno projects map it in `deno.json` `imports` with `nodeModulesDir: "auto"`. **Probed 2026-12-17 (Deno 2.9.6):** `deno install` on that shape creates `node_modules/@setu-ts/cli` (a link into `node_modules/.deno`). |
| `siteUrl`                                       | `packages/cli/src/utils/repository-links.ts:22-24`                                                                            | `https://setu-ts.dev/<path>`; the one helper CLI output uses for site links.                                                                                                                                                                                                                   |
| CLI manifest `files`                            | `scripts/node-manifests.ts:480`; `packages/cli/package.json` `files`                                                          | Every member gets `['dist','src','README.md','LICENSE','AGENT_CARD.md']`; a new shipped folder needs a per-member entry in the generator (as `BIN_ENTRIES`, `scripts/node-manifests.ts:446`), else the next manifest regeneration drops it.                                                    |
| Website docs collection                         | `website/src/content.config.ts:19-26`                                                                                         | `docs/*.md` except `releasing.md`, rendered in place at `/docs/<name>/`; no frontmatter on tracked docs (titles from the first H1).                                                                                                                                                            |
| Website build and link check                    | `website/package.json` `build`; `website/scripts/check-links.mjs:18-`                                                         | Build: API docs → `astro build` → `graft.mjs` → `pagefind` → `check-links.mjs`. The link check walks emitted `.html` files only.                                                                                                                                                               |
| Fence compiler                                  | `test/fixtures/snippets/fence-engine.ts`                                                                                      | `extractFences`, `classify`, `compileFence` over Markdown text; classifications compile-complete / compile-fragment with a committed prelude. Reusable on any Markdown string, including a rendered brief.                                                                                     |
| `PagePolicy.intent`                             | `packages/react-router-plugin/src/interfaces/index.ts:99-105`                                                                 | A page policy can be limited to named action intents (M143l), so a framework guard can apply to one intent of a page's action — the shape the corrections section shows.                                                                                                                       |
| `rateLimitMiddleware`, `createUploadMiddleware` | `packages/auth-plugin/src/middleware/rate-limit-middleware.ts`; `packages/storage-plugin/src/middleware/upload-middleware.ts` | The framework guards the X115 builders re-implemented (smoke `X112-FINDINGS.md`, X115: 0 of 4 used them).                                                                                                                                                                                      |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                                     | Resolution (picked side)                                                                                                          | Doc deliverable (same PR)                                                           |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| C1  | ROADMAP M144 says `setu check` has 25 ids (`E001`–`E018`, `W001`–`W007`); source has 28 (`E019`, `E020`, `W008` added by M143g/M143k).                                       | Source wins: every id in `FINDING_IDS` gets a section; the catalog test enumerates `FINDING_IDS`, so a later id cannot be missed. | ROADMAP M144 "The problem" bullet corrected to 28 ids.                              |
| C2  | ROADMAP M144 cites V13-194 as a finding with no repair line; M143g shipped `policyHint` (`render.ts:16-22`), which now points at `src/policies/` and `setu generate policy`. | Source wins: the E001/E005 repair sections name `setu generate policy` and `src/policies/`; V13-194 stays the motivation only.    | ROADMAP M144 sentence notes the M143g line exists.                                  |
| C3  | ROADMAP says the brief "stays within its size budget"; the budget has 4 bytes of headroom, so any corrections section exceeds it.                                            | Decided by D7.                                                                                                                    | `docs/cli.md` "Agent briefs" states the budget the test enforces, if D7 changes it. |

## 3. Design decisions

Each decision below is the option the maintainer chose on 2026-12-17 (A for D1–D9); the comparison
tables are in §10, put to the maintainer before implementation. A decision the maintainer changes is
rewritten here before any piece starts.

### 3.1 The repair file: location and format (D1)

- **Decision (D1 A, decided by the maintainer 2026-12-17):**
  `packages/cli/skills/setu-check/SKILL.md`, frontmatter `name: setu-check` and `description` only
  (≤1,024 characters, no XML tags); H2 groups, then one `### setu.E001` section per id whose first
  sentence is the repair (D2 extracts it), followed by what `setu check` saw and any detail.
  `skills` joins `@setu-ts/cli`'s `files` and `"tanstack-intent"` its `keywords`, both through
  `scripts/node-manifests.ts`.
- **Why:** SolidJS 2.0's `reactivity-diagnostics` skill has exactly this shape and is found by skill
  tools; TanStack Intent discovers `skills/<name>/SKILL.md` locally and the keyword feeds its
  registry. package root when the package has a `name` and a `repository` (`@setu-ts/cli` has both);
  a root-level file is found by none.
- **Test home:** `packages/cli/test/unit/diagnostics/repair-catalog.test.ts`.

### 3.2 The catalog: generated, committed, drift-tested (D2)

- **Decision (D2 A, decided by the maintainer 2026-12-17):** `scripts/generate-finding-catalog.ts`
  (`pnpm run generate:finding-catalog`, `--check` exits 1 when stale) reads three hand-kept sources
  — ids from `FINDING_IDS`, `trigger` from the id's `docs/cli.md` table row, `repair` from the first
  sentence of its skill section — and writes the committed
  `packages/cli/skills/setu-check/findings.json`: a bare array sorted by id of
  `{ id, severity, trigger, repair, docsUrl }`, severity from the id letter. The tooling test
  asserts the three sources name the same ids, every id has a repair sentence, and the committed
  file equals the generator output.
- **Why:** Solid's generator and `diagnostics-catalog.spec.ts` do exactly this, built because its
  three hand-kept lists had drifted; using the table as a source means it cannot drift from the
  catalog. is derived, so it cannot drift silently. The precedent is the generated package-exports
  table checked by a drift test.
- **Test home:** `test/finding-catalog.test.ts` (tooling).

### 3.3 The docs anchor (D3)

- **Decision (D3 A, decided by the maintainer 2026-12-17):** the website renders the shipped
  `skills/setu-check/SKILL.md` at `/packages/cli/check-repairs/` through the same route mechanism as
  agent cards; `docsUrl` is `https://setu-ts.dev/packages/cli/check-repairs/#setue001`; the link
  check verifies every id anchor.
- **Why:** like Solid's per-code docs page, the web pointer shows the repair itself and is readable
  without GitHub; rendering the shipped file avoids Solid's manual docs copy. change that gives
  every id a stable URL, and the full repair text is already one pointer away in the installed file.
- **Test home:** `test/finding-catalog.test.ts`; website link check.

### 3.4 The installed repair path (D4)

- **Decision (D4 A, decided by the maintainer 2026-12-17):** a fixed path with the id anchor,
  `  Repair: node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue001`, and
  `../../node_modules/…` for a workspace member (the same `findBriefWorkspace` check the brief
  uses).
- **Why:** Solid prints the same fixed `node_modules/solid-js/skills/…#<code>` string; every
  scaffolded project installs the CLI locally on all four runtimes. on all four runtimes (§1, probed
  for Deno), and the output stays deterministic for tests and CI logs.
- **Test home:** `packages/cli/test/unit/check-command.test.ts`; `check-e2e.test.ts` (resolves on
  disk).

### 3.4a The anchor spelling

- **Decision:** an id's anchor is the GitHub-style slug of its `### setu.E001` heading, `setue001`
  (`findingAnchor` in `packages/cli/src/diagnostics/pointers.ts`), not the `setu-e001` the D3/D4
  tables showed as examples: the site's Markdown renderer gives the heading that id natively, so no
  custom heading ids are needed and a Markdown viewer of the installed file resolves the same
  anchor. Solid's anchors are its codes lowercased, which equal their slugs for the same reason.
- **Why:** one anchor, produced by the renderer, for both pointers.
- **Test home:** `packages/cli/test/unit/diagnostics/pointers.test.ts`;
  `website/test/check-repairs-page.test.ts`.

### 3.5 When the pointer lines print

- **Decision:** the first finding of each id in one invocation is followed by exactly two indented
  lines, `  Docs: <docsUrl>` and `  Repair: <path>#<anchor>` (D5). "One invocation" spans every
  member of a workspace run and the root brief, through one `Set<string>` of ids created in
  `runCheckCommand` and passed to every `renderCheckFindings` call. A silenced finding prints
  nothing, so it does not consume its id's pointer. `renderCheckFindings` gains an optional
  `pointers?: Set<string>` parameter; omitted, nothing is added (the generate path's
  `renderGenerateFindings` is untouched — its output is pinned, `render.ts` module comment).
- **Why:** ROADMAP item 3 fixes "first finding of each id in a run". A member prefix still precedes
  each line, so a pointer reads under the finding it belongs to.
- **Test home:** `check-command.test.ts`: two findings of one id print the pointer once; two ids in
  two members print one pointer each; a silenced first finding leaves the pointer to the next one.

### 3.6 `setu check --json` (D6)

- **Decision (D6 A, decided by the maintainer 2026-12-17):** one JSON document on stdout, written
  once at the end of the run:
  `{ "version": 1, "projects": [ { "dir": string, "member"?: string, "errors": n, "warnings": n, "silenced": n, "findings": [ { "id", "severity", "path", "message", "lines", "docs", "repair" } ] } ] }`.
  `message` is the first rendered line, `lines` the remaining rendered lines (fix hints), `severity`
  is the effective one (`error` under `--strict`), and `docsUrl`/`repair` are on every finding. The
  workspace root's brief is its own project entry. Refusals that stop a member before it is checked
  (a linked member, an unreadable manifest) stay as text on stderr; the summary lines and the
  "nothing to check" line are not printed. Exit status is computed exactly as without `--json`.
- **Why:** a workspace run covers several projects, so a per-project envelope keeps each member's
  counts; a `version` field lets the shape grow; stderr refusals keep stdout parseable.
- **Test home:** `check-command.test.ts` (shape per finding kind, `--strict`, exit codes);
  `check-e2e.test.ts` (one real run parsed with `JSON.parse`).

### 3.7 Corrections in the brief, and the byte budget (D7)

- **Decision (D7 A, decided by the maintainer 2026-12-17):** a `## Corrections` section after Rules,
  one line per applying pair, `- Wrong: <prose or code span>. Right: <code span>`. Pairs are data in
  `src/agents/corrections.ts`; a tooling test compiles every `right` through the fence engine's
  fragment prelude. The budget in `budget.test.ts` rises from 13,824 to 15,360 bytes, with the
  reason in the test.
- **Why:** Solid's primer uses this one-line Wrong/Right shape; keeping pairs as data lets us
  compile the right side and enforce the budget, both of which Solid lacks (its primer grew past an
  unenforced 8 KB). Four pairs at ~300 bytes plus the index sentence need ~1.3 KB; the budget has
  been raised this way three times before.
- **Test home:** `render-brief.test.ts`, `budget.test.ts`, and `test/brief-fence-compiler.test.ts`
  (tooling) compiling every "right" example of a rendered brief through the fence engine.

### 3.8 The correction pairs (D8)

- **Decision (D8 A, decided by the maintainer 2026-12-17):** four pairs from what the agent builds
  measured (smoke X112–X115), each shown only where it applies:
  1. **Rate limit** (applies: `auth-plugin` installed). Wrong: a `Map` of attempt times in a service
     or action. Right: `rateLimitMiddleware` — on a page, through `pagePolicies` with `intent`;
     elsewhere as route middleware.
  2. **Upload check** (applies: `storage-plugin` installed). Wrong: hand-written size and type
     checks. Right: `createUploadMiddleware` with `maxSize` and `allowedMimeTypes`, the same two
     placements.
  3. **Module-level cache** (applies: always). Wrong: a module-level `Map` as a cache. Right:
     `ICache` via `CAPABILITIES.CACHE` when `cache-plugin` is installed, else `setu add cache`.
  4. **A page calling its own `/api`** (applies: `react-router-plugin` installed). Wrong:
     `fetch('/api/…')` from a page. Right: the page's `action` and `getService(context, TOKEN)`.
- **Why:** these are the four shapes X113–X115 recorded (0 of 4 builders used the framework's
  limiter or upload check); gating keeps a project's brief to the pairs it can use.
- **Test home:** `render-brief.test.ts` (each pair renders where it applies, and only there).

### 3.9 `llms.txt` and `llms-full.txt` (D9)

- **Decision (D9 A, decided by the maintainer 2026-12-17):** `website/scripts/llms.mjs` runs after
  `astro build` and writes `dist/llms.txt`: `# Setu-TS`, a one-line blockquote, then one H2 per
  `DOCS_NAV` group (pages outside the navigation under `## More`), each page as
  `- [Title](https://setu-ts.dev/docs/<slug>/): description`. Descriptions come from a committed
  `DOCS_DESCRIPTIONS` map in `website/src/lib/docs-nav.ts`, one line per rendered page.
  `dist/llms-full.txt` concatenates the same pages' Markdown in the same order, each preceded by
  `<!-- docs/<file>.md -->`. The script fails the build when a rendered docs page has no description
  or no entry, and `check-links.mjs` checks every URL in both files against `dist/`.
- **Why:** measured first sentences are not usable descriptions for several pages
  (`react-router-dev.md` opens "Create a full-stack project:"); a committed map forced complete by
  the build is the only source that stays meaningful. HTML links keep one URL per page; per-page
  `.md` copies are out of scope.
- **Test home:** `website/test/llms-txt.test.ts`; the build's link check.

### 3.10 The brief names the index

- **Decision:** the introduction's Rule 0 paragraph gains one sentence naming
  `https://setu-ts.dev/llms.txt` for packages that are not installed. It is counted inside the D7
  budget.
- **Why:** ROADMAP item 6 ("The brief names the index"); an agent that reads only the brief learns
  where the rest is.
- **Test home:** `render-brief.test.ts`.

### 3.11 Generated output and the scaffold gate

- **Decision:** a scaffolded project's brief changes (corrections, index sentence), so the
  `scaffold-runs*` e2e gate runs (CLAUDE.md: a milestone that changes what `packages/cli` generates
  also boots a scaffolded project). It already runs each project's own `check` script; one case
  additionally asserts that the `Repair:` path printed for a planted finding exists on disk after
  install.
- **Why:** the ROADMAP gate "a scaffolded project passes its own `check` script", and the only proof
  that the installed path resolves on a real install.
- **Test home:** `scaffold-runs-cases.ts`.

### 3.12 Design security review

- **Decision:** no committed-tree security audit. The change adds no network input, credential,
  authorization, tenancy or diagnostics path: `--json` serializes the same findings the text output
  already prints, and its strings pass through `JSON.stringify` (no terminal escapes are interpreted
  in JSON). The text pointer lines carry only constants and an id. The website files are generated
  from committed `docs/`. One obligation: a finding message already passes through `escapeName` for
  control characters; `--json` keeps the escaped text, so a file name cannot inject a second JSON
  field or a terminal sequence.
- **Why:** CLAUDE.md requires the audit only when the plan names one or the diff crosses a trust
  boundary.
- **Test home:** `check-command.test.ts`: a finding whose path holds a control character and a quote
  round-trips through `JSON.parse` with the escaped text.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none. `@setu-ts/cli`'s barrel (`src/index.ts`) does not change; the
new surface is the `--json` flag, the output lines and the shipped files, documented in
`docs/cli.md` and `PUBLIC_API.md`.

| Exported symbol                                                 | Kind                     | Consumer / real code path that READS it                                                                                                                               |
| --------------------------------------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| None from `src/index.ts`                                        | —                        | The barrel is unchanged (checked: `packages/cli/src/index.ts`).                                                                                                       |
| `skills/setu-check/SKILL.md`, `skills/setu-check/findings.json` | files in the npm tarball | Skill loaders and agents (the `Repair:` pointer); `--json` consumers read `docsUrl`/`repair`; the catalog test; the website `/packages/cli/check-repairs/` page (D3). |
| `/llms.txt`, `/llms-full.txt`                                   | website files            | Assistants fetching the site; the brief's Rule 0 sentence names `/llms.txt`.                                                                                          |

### 4.1 Options — every option names its consumer

| Option                                                   | Consumer                                | Behavior (per implementation)                                                     |
| -------------------------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------- |
| `--json`                                                 | `runCheckCommand`                       | Per D6. Valueless; a value is a usage error (exit 2), as `--no-silence` is today. |
| `pointers` (internal parameter of `renderCheckFindings`) | `runCheckCommand`, `workspaceRootBrief` | §3.5. Not exported from the barrel.                                               |

## 5. Implementation files

| File                                                                          | Purpose                                                                                  |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `packages/cli/src/index.ts`                                                   | Unchanged.                                                                               |
| `packages/cli/skills/setu-check/SKILL.md`                                     | One section per finding id, frontmatter `name`/`description`.                            |
| `packages/cli/skills/setu-check/findings.json`                                | Generated JSON catalog.                                                                  |
| `packages/cli/src/diagnostics/pointers.ts`                                    | Pure: id → docs URL and repair path line (D3, D4); one source for text and `--json`.     |
| `packages/cli/src/diagnostics/render.ts`                                      | `renderCheckFindings` prints the pointer lines (§3.5).                                   |
| `packages/cli/src/diagnostics/json.ts`                                        | Pure: findings → the `--json` document (D6).                                             |
| `packages/cli/src/commands/check.ts`                                          | `--json`, the shared pointer set, usage text.                                            |
| `packages/cli/src/agents/corrections.ts`                                      | The correction pairs and their `applies` (D8).                                           |
| `packages/cli/src/agents/render.ts`                                           | Renders the corrections section and the index sentence.                                  |
| `scripts/generate-finding-catalog.ts`                                         | Writes the catalog from `FINDING_IDS` and the repair file (D2).                          |
| `scripts/node-manifests.ts`                                                   | Lists the new folder in `@setu-ts/cli`'s `files`.                                        |
| `packages/cli/package.json`                                                   | Regenerated `files`.                                                                     |
| `website/scripts/llms.mjs`                                                    | Writes `dist/llms.txt` and `dist/llms-full.txt` (D9).                                    |
| `website/src/pages/packages/[...slug].astro`, `website/src/content.config.ts` | Render `packages/cli/skills/setu-check/SKILL.md` at `/packages/cli/check-repairs/` (D3). |
| `website/scripts/check-links.mjs`                                             | Covers both files.                                                                       |
| `website/package.json`                                                        | Build step order.                                                                        |
| `docs/cli.md`                                                                 | `--json`, pointer lines, repair file, corrections section, budget.                       |
| `PUBLIC_API.md`, `CHANGELOG.md`, `docs/upgrading.md`                          | CLI section; one line each.                                                              |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                   | src covered                           | Key assertions                                                                                                                                                         |
| ----------------------------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/cli/test/unit/diagnostics/pointers.test.ts`       | `pointers.ts`                         | Every id in `FINDING_IDS` yields a docs URL and a repair line; member and project forms (D4).                                                                          |
| `packages/cli/test/unit/diagnostics/check-json.test.ts`     | `json.ts`                             | One finding per kind serializes to the documented shape, field by field, forbidden fields absent; severity under `--strict`; escaped text round-trips.                 |
| `packages/cli/test/unit/check-command.test.ts`              | `check.ts`, `render.ts`               | §3.5 pointer rules; `--json` exit codes equal the text run's for the same project; `--json=x` exits 2; workspace JSON lists every member.                              |
| `packages/cli/test/unit/diagnostics/repair-catalog.test.ts` | repair file (read as text)            | Every id has exactly one section; no section without an id; frontmatter `name`/`description` present and within the D1 limits.                                         |
| `test/finding-catalog.test.ts` (tooling)                    | `scripts/generate-finding-catalog.ts` | The committed catalog equals a regeneration; id set and severity equal the `docs/cli.md` table; an id missing from the table, the file or `FINDING_IDS` fails.         |
| `packages/cli/test/unit/agents/render-brief.test.ts`        | `render.ts`, `corrections.ts`         | The corrections section and the index sentence render; each pair appears only where its `applies` holds.                                                               |
| `packages/cli/test/unit/agents/budget.test.ts`              | `render.ts`                           | The D7 budget over the existing composition matrix.                                                                                                                    |
| `test/brief-fence-compiler.test.ts` (tooling)               | rendered brief                        | Every "right" fence of a brief rendered with every pair applying compiles through `fence-engine.ts`; a controlled break (a misspelled option) fails it.                |
| `packages/cli/test/e2e/check-e2e.test.ts`                   | `check.ts`                            | A real run on a project with each finding kind: both pointer lines present and the `Repair:` section exists in the file on disk; `--json` parses and validates.        |
| `packages/cli/test/e2e/scaffold-runs-cases.ts`              | generated output                      | §3.11.                                                                                                                                                                 |
| `website/test/llms-txt.test.ts`                             | `website/scripts/llms.mjs`            | Every rendered docs page is listed once with a description; `releasing.md` absent; a page missing from the index fails the build function; full file holds every page. |
| `website/test/check-repairs-page.test.ts`                   | the D3 route                          | The page exists for `@setu-ts/cli` and carries an `id` for every `FINDING_IDS` value.                                                                                  |
| `test/manifest*.test.ts` (existing node-manifest tests)     | `scripts/node-manifests.ts`           | `@setu-ts/cli` `files` lists the new folder; no other member changes.                                                                                                  |

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m144-agent-guidance
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm run ci:local --shard cli      # never the cli member unsharded
pnpm test:coverage <touched non-cli members>   # per-file ≥90% read ANSI-stripped
pnpm run release:publish --dry-run
pnpm run release:verify 0.13.0     # package.json changes (files)
(cd website && pnpm install && pnpm run build)   # website.yml paths touched
```

Plus the merge gate in CLAUDE.md (full `ci:local --include compat --include node-build`,
`check:versions`, `audit:ci`, `check:browser`, CodeRabbit CLI, code-review and docs-claims passes).

## 8. Risks & mitigations

- **Test churn from the pointer lines** — every unit test asserting a full `setu check` transcript
  gains two lines per first id. → The pointer parameter is optional; tests that call
  `renderCheckFindings` directly keep their output; only command-level transcripts are updated, in
  one piece.
- **The brief budget becomes the bottleneck for every later rule** → D7 states the new budget and
  the reason in the test; later milestones raise it the same way, never silently.
- **`llms-full.txt` size** (36 docs, `cli.md` alone is large) → measured at build; stated in
  `docs/`; no truncation (a truncated file is a lie about "the docs as one file").
- **Website overlap with M150 / the GitHub move** → only `website/scripts` and one build line
  change; merged by hand.

## 9. Out of scope

- Converting agent cards to skills — permanent (ROADMAP).
- The guarded-writes agent re-run — measured on the `0.14.0` release candidate by the release smoke
  run.
- Per-finding repair commands (`setu fix`) — no milestone; not proposed.
- A `--format` flag with more than JSON — no milestone; `--json` only.

## 10. Decisions

Put to the maintainer 2026-12-17 (second round, with SolidJS 2.0 — the reference this milestone came
from — as the first comparison); decided 2026-12-17: A for each of D1–D9.

Solid sources below are pinned to the `solid-js@2.0.5` tag (commit `c6b68980`) and the `solid-docs`
`v2-rebuild` branch (commit `c32486fb`), as read 2026-12-17.

### D1 — where the repair file lives and in what format (§3.1)

**Decision:** where `@setu-ts/cli` ships the repair section per finding id, its section format, and
how it is discovered. **Context:** `packages/cli` ships no guidance file; its `files` and manifest
come from `scripts/node-manifests.ts:480`, which emits no `keywords`. The ROADMAP asks for
`name`/`description` frontmatter so skill loaders find it.

| Option              | What it does                                                                                                                                                                                                                                                                                                                                                                 | What frameworks do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Developer impact and way out                                                                                                                                                   | Cost and effect                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| **A (recommended)** | `skills/setu-check/SKILL.md`, frontmatter `name: setu-check` + `description` only; H2 groups (barrels, modules, config, pages, brief), one `### setu.E001` section each, whose **first sentence is the repair** (extracted by D2), then what `setu check` saw and the detail; `skills` added to `files` and `"tanstack-intent"` to `keywords` through the manifest generator | **Solid:** `skills/reactivity-diagnostics/SKILL.md`, `name`+`description` only, H2 categories, bare `### CODE` headings, first sentence load-bearing (extracted as `repair`), `files` includes `skills`, `keywords` include `tanstack-intent` ([skill](https://github.com/solidjs/solid/blob/c6b68980dfd19825eb7e5a072a4fd91ce436ace1/packages/solid/skills/reactivity-diagnostics/SKILL.md), [package.json](https://github.com/solidjs/solid/blob/c6b68980dfd19825eb7e5a072a4fd91ce436ace1/packages/solid/package.json)); Agent Skills spec: `name` matches its directory ([spec](https://agentskills.io/specification)); TanStack Intent finds `node_modules/<pkg>/skills/<name>/SKILL.md` locally, the keyword feeds its registry ([registry](https://tanstack.com/intent/latest/docs/registry)) | Skill loaders and `npx skills add` find it (Solid's PR notes nothing was found until frontmatter was added) · projects change nothing · way out: every finding prints the path | one file, 28 sections, one generator entry · Solid's layout, discoverable locally and by registry |
| B                   | Same file, but each section has two labelled parts ("What `setu check` saw", "What to change") instead of a first-sentence rule                                                                                                                                                                                                                                              | Spec uses labelled Valid/Invalid blocks ([spec](https://agentskills.io/specification)); Solid does not label                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Easier to read for people · the catalog generator parses labels instead of a sentence                                                                                          | same size · diverges from the model without a measured reason                                     |
| C                   | `REPAIRS.md` at the package root, no keyword                                                                                                                                                                                                                                                                                                                                 | Next.js keeps agent docs at `node_modules/next/dist/docs/` with no skill format ([guide](https://nextjs.org/docs/app/guides/ai-agents))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Found only through the pointer                                                                                                                                                 | same size · no loader or registry finds it                                                        |

**Why A:** it is Solid's shape exactly, which is the one shown to be found by skill tools.

### D2 — how the JSON catalog is produced (§3.2)

**Decision:** the catalog's sources, shape and drift test. **Context:** ids in `FINDING_IDS`
(`packages/cli/src/diagnostics/ids.ts:5`); trigger text already in the `docs/cli.md` table
(`docs/cli.md:1524-1553`); repair prose in the D1 file.

| Option              | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | What frameworks do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Developer impact and way out                                                                                              | Cost and effect                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **A (recommended)** | `scripts/generate-finding-catalog.ts` (`--check` exits 1 when stale) reads three hand-kept sources — ids from `FINDING_IDS`, `trigger` from the `docs/cli.md` table row, `repair` from the section's first sentence — and writes a committed `skills/setu-check/findings.json`: a bare array sorted by id of `{id, severity, trigger, repair, docsUrl}`. A tooling test asserts all three name the same ids, every id has a repair sentence, and the committed file equals the generator's output | **Solid:** `scripts/generate-diagnostics-json.mjs` with `--check`, three sources (code union in `dev.ts`, the docs quick-reference table for severity/trigger, the skill's first sentence for repair), bare sorted array `{code, kind, severity, category, trigger, repair, guideUrl}`; `diagnostics-catalog.spec.ts` checks the four agree and the file is byte-identical ([generator](https://github.com/solidjs/solid/blob/c6b68980dfd19825eb7e5a072a4fd91ce436ace1/scripts/generate-diagnostics-json.mjs), [test](https://github.com/solidjs/solid/blob/c6b68980dfd19825eb7e5a072a4fd91ce436ace1/packages/solid/test/diagnostics-catalog.spec.ts)) — built because their three lists had drifted (PR #4098) | A new id needs its table row and section or the test names what is missing · way out: `pnpm run generate:finding-catalog` | one script + one test · the `docs/cli.md` table stops being able to drift, as it is a source |
| B                   | Same generator, but `trigger` also lives in the skill file; the test only compares the table's id/severity set                                                                                                                                                                                                                                                                                                                                                                                    | ESLint generates its rules page from rule metadata (no analogue for a three-source check)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Trigger text written twice (table and skill)                                                                              | similar size · two copies of each trigger to keep in step                                    |
| C                   | A TypeScript table as the single source, generating the skill and the JSON                                                                                                                                                                                                                                                                                                                                                                                                                        | no analogue found (Solid keeps prose in Markdown)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Repair prose edited inside TS strings                                                                                     | larger generator · the readable file becomes output                                          |

**Why A:** it is Solid's three-source generator and agreement test, and it makes the existing
`docs/cli.md` table a source rather than a copy.

### D3 — what the docs pointer links to (§3.3)

**Decision:** the URL the docs pointer and the catalog's `docsUrl` name. **Context:** the
`docs/cli.md` table rows have no per-id anchors; the website already renders each package's
`AGENT_CARD.md` at `/packages/<slug>/agent-card/` (`website/src/pages/packages/[...slug].astro:10`).
Readers may not reach GitHub, so every docs link must resolve on the website.

| Option              | What it does                                                                                                                                                                                                                                        | What frameworks do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Developer impact and way out                                                                                   | Cost and effect                                                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| **A (recommended)** | The website renders the shipped `skills/setu-check/SKILL.md` at `/packages/cli/check-repairs/` (same route mechanism as agent cards); `docsUrl` is `https://setu-ts.dev/packages/cli/check-repairs/#setue001`; the link check verifies every anchor | **Solid:** the first line points at a per-code docs page generated from `diagnostics.json` + the skill (why it fires / how to fix), the second at the installed skill and its GitHub copy ([footer](https://github.com/solidjs/solid/blob/c6b68980dfd19825eb7e5a072a4fd91ce436ace1/packages/solid/src/console-footer.ts), [extract-diagnostics](https://github.com/solidjs/solid-docs/blob/c32486fb8e61a75d698648064822d54777d77138/scripts/extract-diagnostics.mjs)); Next.js `Learn more:` opens a per-error fix page ([messages](https://nextjs.org/docs/messages/blocking-prerender-dynamic.md)) | The web link shows the repair itself, readable without GitHub · way out: the installed path is the second line | one more page route + anchor check · web and installed pointers show the same text, with no copy step (Solid's docs sync is manual) |
| B                   | An inline `<a id="setue001">` per `docs/cli.md` table row; `docsUrl` is `/docs/cli/#setue001`                                                                                                                                                       | Ruff and Biome link a code to its rule page ([ruff](https://raw.githubusercontent.com/astral-sh/ruff/main/crates/ruff_db/src/diagnostic/render/concise.rs))                                                                                                                                                                                                                                                                                                                                                                                                                                          | The web link shows only the trigger, not the repair                                                            | 28 anchors · cheapest, weaker pointer                                                                                               |
| C                   | One per-id page each (28 pages) generated from the catalog                                                                                                                                                                                          | Solid's per-code pages                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Same content as A, split                                                                                       | 28 routes, more link-check work · no gain over anchors on one page                                                                  |

**Why A:** like Solid, the web pointer shows how to fix it; rendering the shipped file avoids
Solid's unchecked docs copy.

### D4 — which installed path the repair pointer prints (§3.4)

**Decision:** how `setu check` names where the repair section is on disk. **Context:** the brief
prints `node_modules/@setu-ts/<pkg>/…` (`../../node_modules` in a member,
`packages/cli/src/agents/render.ts:88`); every scaffold installs the CLI locally on all four
runtimes (Deno probed 2026-12-17).

| Option              | What it does                                                                                                                                 | What frameworks do                                                                                                                                                                                                                                                                                                                                                       | Developer impact and way out                                                                        | Cost and effect                                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| **A (recommended)** | A fixed path with the id anchor: `Repair: node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue001`; member form `../../node_modules/…` | **Solid:** fixed string `node_modules/solid-js/skills/reactivity-diagnostics/SKILL.md#<code lowercased>`, not resolved ([footer](https://github.com/solidjs/solid/blob/c6b68980dfd19825eb7e5a072a4fd91ce436ace1/packages/solid/src/console-footer.ts)); Next.js and Convex name fixed `node_modules` doc paths ([Next.js](https://nextjs.org/docs/app/guides/ai-agents)) | A run through `npx` without a local install names a missing path · way out: the docs URL line above | small, pure · deterministic output, Solid's form           |
| B                   | The running CLI's own location, absolute outside the project                                                                                 | no analogue found (Solid does not resolve)                                                                                                                                                                                                                                                                                                                               | Always resolves · machine-specific paths in CI logs                                                 | injected CLI root in every test · output varies by machine |

**Why A:** Solid's fixed form, and it exists on every scaffolded project.

### D5 — when the pointer lines print (§3.5)

**Decision:** which findings carry the two pointer lines. **Context:** ROADMAP item 3 says "the
first finding of each id in a run"; a workspace run checks several members
(`packages/cli/src/commands/check.ts:96`).

| Option              | What it does                                                                                                                                       | What frameworks do                                                                                                                                                                                                                                                                                                                                                       | Developer impact and way out                                                       | Cost and effect                         |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | --------------------------------------- |
| **A (recommended)** | First finding of each id per invocation, across members and the root brief (one shared `Set`); a silenced finding does not use up its id's pointer | **Solid:** `footeredCodes` set; the footer goes on the first console report of each code only ([dev.ts](https://github.com/solidjs/solid/blob/c6b68980dfd19825eb7e5a072a4fd91ce436ace1/packages/signals/src/core/dev.ts)); rustc lists explained codes once per run ([lib.rs](https://raw.githubusercontent.com/rust-lang/rust/master/compiler/rustc_errors/src/lib.rs)) | Long runs stay readable · way out: `--json` carries both pointers on every finding | one set threaded through · Solid's rule |
| B                   | Pointers on every finding                                                                                                                          | Ruff/Biome hyperlink every code ([biome](https://raw.githubusercontent.com/biomejs/biome/main/crates/biome_diagnostics/src/display.rs))                                                                                                                                                                                                                                  | Repetitive output on drift-heavy runs                                              | trivial · noisier                       |

**Why A:** it is the ROADMAP's rule and Solid's.

### D6 — the shape of `setu check --json` (§3.6)

**Decision:** what `--json` writes and where. **Context:** findings print to stderr and the summary
to stdout today (`check.ts:300-318`); a workspace run covers several projects.

| Option              | What it does                                                                                                                                                                                                                  | What frameworks do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Developer impact and way out                                         | Cost and effect                                |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------- |
| **A (recommended)** | One document on stdout: `{version:1, projects:[{dir, member?, errors, warnings, silenced, findings:[{id, severity, path, message, lines, docsUrl, repair}]}]}`; pre-check refusals stay text on stderr; exit status unchanged | **Solid:** no CLI; dev builds expose a structured stream, `OBSERVE.diagnostics.subscribe((event) => …)` with `{sequence, code, kind, severity, message, ownerPath?, loc?, data?}`, pointers kept in the catalog, not the event ([dev.ts](https://github.com/solidjs/solid/blob/c6b68980dfd19825eb7e5a072a4fd91ce436ace1/packages/signals/src/core/dev.ts)); ESLint `json` is per-file results with counts ([formatters](https://eslint.org/docs/latest/use/formatters/)); Ruff puts `url` on every diagnostic ([json.rs](https://raw.githubusercontent.com/astral-sh/ruff/main/crates/ruff_db/src/diagnostic/render/json.rs)); none changes exit status | One document per run · way out: `version` marks a later shape change | one serializer + flag · per-member counts kept |
| B                   | Findings only, `{id, severity, path, message}`, pointers looked up in `findings.json`                                                                                                                                         | Solid's event-plus-catalog split                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Consumers join two files · no counts                                 | smaller · more work for each consumer          |
| C                   | One JSON object per line                                                                                                                                                                                                      | rustc `--error-format=json` ([docs](https://doc.rust-lang.org/rustc/json.html))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Consumers split lines                                                | same size · no single document                 |

**Why A:** the ROADMAP asks for both pointers in the data, and a workspace run needs per-project
counts.

### D7 — corrections in the brief, and its byte budget (§3.7)

**Decision:** the format of the wrong/right pairs and the brief's budget (13,820 of 13,824 bytes
today, `budget.test.ts:62-69`). **Context:** the brief is CLI-generated per project, so it cannot
drift from a hand-kept copy; the ROADMAP requires every right example to be compiled.

| Option              | What it does                                                                                                                                                                                                                                                                                | What frameworks do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Developer impact and way out                                                        | Cost and effect                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **A (recommended)** | `## Corrections` after Rules, one line per applying pair: `- Wrong: <prose or code span>. Right: <code span>`. Pairs are data in `src/agents/corrections.ts`; a tooling test compiles every `right` through the fence engine's fragment prelude. Budget raised to 15,360 bytes and enforced | **Solid:** the primer's 3 rules are Wrong/Right bullet pairs with inline code, plus a 23-row Wrong/Right table; nothing type-checks them, and the "under 8 KB" budget is unenforced and now exceeded (10 KB); the primer is hand-copied into template `AGENTS.md` and `llms-small` and one copy has drifted ([primer](https://github.com/solidjs/solid/blob/c6b68980dfd19825eb7e5a072a4fd91ce436ace1/packages/solid/skills/solid-2.0/SKILL.md), [build-llms](https://github.com/solidjs/solid-docs/blob/c32486fb8e61a75d698648064822d54777d77138/scripts/build-llms.mjs)) | Agents see wrong beside right in the brief they read · up to ~1.1 KB more per brief | budget +1.5 KiB, one test · Solid's compact shape, plus the compile check and enforced budget Solid lacks |
| B                   | Each pair as a `ts` fence (wrong in prose, right fenced)                                                                                                                                                                                                                                    | Svelte pairs `// do this` / `// don't do this` fences ([best practices](https://svelte.dev/docs/svelte/best-practices))                                                                                                                                                                                                                                                                                                                                                                                                                                                   | More readable code · ~2 KB more per brief                                           | budget to ~16 KiB · larger brief                                                                          |
| C                   | Pairs in a separate shipped primer skill, one pointer line in the brief                                                                                                                                                                                                                     | Solid's separate `solid-2.0` primer skill                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | One more file the agent must open; the X115 builders skipped cards the brief named  | ~100 bytes · guidance behind a hop, and a second primer the ROADMAP rules out                             |

**Why A:** Solid's one-line pair shape keeps the brief small, and data-driven pairs let us compile
what Solid leaves untested.

### D8 — which correction pairs ship (§3.8)

**Decision:** the pairs, and when each renders. **Context:** smoke X113–X115
(`smoke/X112-FINDINGS.md`): 0 of 4 builders used `rateLimitMiddleware` or `createUploadMiddleware`;
V13-190 module-level `Map`; pages calling their own `/api` in the API-shaped build.
`PagePolicy.intent` (M143l) lets a guard apply to one intent.

| Option              | What it does                                                                                                                                                                                                                                  | What frameworks do                                                                                                                                                                                                                                                                                                                                                                  | Developer impact and way out                                                              | Cost and effect                                                      |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| **A (recommended)** | Four pairs, each gated: rate limit (`auth-plugin`), upload check (`storage-plugin`), module-level cache (always; `ICache` or `setu add cache`), page calling its own `/api` (`react-router-plugin`); page forms use `pagePolicies` + `intent` | **Solid:** pairs come from measured migration mistakes (1.x → 2.0) and repairs tell agents what not to do ("do not wrap the read in `untrack()` to make the warning go away") ([skill](https://github.com/solidjs/solid/blob/c6b68980dfd19825eb7e5a072a4fd91ce436ace1/packages/solid/skills/reactivity-diagnostics/SKILL.md)); every reader gets all pairs, as Solid is one package | Each project sees only the pairs it can apply · way out: Rule 0 still points at the cards | four entries with `applies` · covers every shape the builds measured |
| B                   | All four, always                                                                                                                                                                                                                              | Solid shows every pair to every reader                                                                                                                                                                                                                                                                                                                                              | A REST project reads about pages                                                          | larger worst case · simpler                                          |
| C                   | Only the two X115 measured at 0 of 4                                                                                                                                                                                                          | no analogue found                                                                                                                                                                                                                                                                                                                                                                   | Cache and `/api` stay rules only                                                          | smallest · drops two measured shapes                                 |

**Why A:** Solid's principle (pairs from measured agent mistakes) applied to our measurements, gated
because our packages are optional.

### D9 — how `llms.txt` and `llms-full.txt` are built (§3.9)

**Decision:** structure, link targets and the source of each page's description. **Context:** docs
render at `/docs/<slug>/` from `docs/*.md` minus `releasing.md`, with no frontmatter
(`website/src/content.config.ts:19-26`); some first sentences are fragments (`react-router-dev.md`:
"Create a full-stack project:"); docs use repository-relative links that the site rewrites for HTML
(`website/src/lib/docs-links.ts`).

| Option              | What it does                                                                                                                                                                                                                                                                                                                                                                                                                              | What frameworks do                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Developer impact and way out                                                                   | Cost and effect                                                                                 |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| **A (recommended)** | `website/scripts/llms.mjs` after `astro build`: `# Setu-TS`, `>` summary, pointer line to `llms-full.txt`, one H2 per `DOCS_NAV` group, `- [Title](https://setu-ts.dev/docs/<slug>/): description` from a committed `DOCS_DESCRIPTIONS` map; `llms-full.txt` concatenates each page under `# Title` / `Source:` separated by `---`, with links rewritten to site URLs; the build fails on a page without an entry; link check covers both | **Solid:** `build-llms.mjs` after `vite build`: H1, summary, pointers to full/small, H2 sections, `- [Title](…/<path>.md): description` from page frontmatter; `llms-full.txt` concatenates pages under `# Title` / `Source:` / `---`; a hand-kept `llms-small` primer copy has drifted ([build-llms](https://github.com/solidjs/solid-docs/blob/c32486fb8e61a75d698648064822d54777d77138/scripts/build-llms.mjs)); llmstxt.org format ([spec](https://llmstxt.org/)) | A new doc needs one description line or the build names it · way out: the error names the slug | one script, a ~35-line map, one test · Solid's structure, without an `llms-small` copy to drift |
| B                   | A plus `.md` copies of every page at `/docs/<slug>.md`, linked from `llms.txt`                                                                                                                                                                                                                                                                                                                                                            | Solid links `.md` pages; Next.js and Cloudflare serve them ([Next.js](https://nextjs.org/docs/llms.txt))                                                                                                                                                                                                                                                                                                                                                              | Clean Markdown per page · 35 more files, each needing its links rewritten                      | more build and link-check work · beyond ROADMAP item 6                                          |
| C                   | A plus `llms-small.txt`                                                                                                                                                                                                                                                                                                                                                                                                                   | Solid ships one, built from a copied primer that drifted                                                                                                                                                                                                                                                                                                                                                                                                              | A third copy of guidance to keep in step                                                       | small file · the drift Solid shows, and the "no second primer" rule                             |

**Why A:** it is Solid's generator shape, minus the two parts that drifted or the ROADMAP rules out.

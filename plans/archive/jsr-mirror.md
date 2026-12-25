# JSR mirror — every release published to JSR as well as npm

> **Status:** Planning — decisions D1–D9 approved as recommended by the maintainer 2026-12-22.
> Branch: `chore/jsr-mirror` (off-roadmap, no milestone number; `chore/` approved by the maintainer
> 2026-12-22 for this cross-cutting release concern). `develop` and `main` are protected — all work
> (implementation + fixes) stays on this one branch until it merges via a single PR. This plan is
> off-roadmap, so it lives at `plans/archive/jsr-mirror.md` from the start
> (`scripts/plan-lint.ts:50` admits only numbered plans at `plans/` root) and is linted by path:
> `node scripts/plan-lint.ts plans/archive/jsr-mirror.md`.

## 0. Objective & scope

npm refused `@setu-ts/database-plugin@0.14.0` with an unexplained 403 from both OIDC CI and a local
publish, leaving `v0.14.0` published for 12 of 55 packages
(`side-session-notes/…/release-v0.14.0/state.md`). The maintainer decided to mirror every release to
JSR as a standing hedge, following Hono: on each `v*` tag a JSR job publishes all 55 packages to
`jsr:@setu-ts/*` from the same reviewed tree, without depending on npm's job. The boundary: the
release pipeline, a PR gate that keeps the JSR graph publishable, the one source change Deno's type
check needs, and the documentation that today says JSR is sunset. No package's public API changes.

- **In scope:** a manifest generator (package.json → per-member `deno.json` in a staging tree); a
  JSR publisher that publishes in dependency order and resumes; a `jsr` job in `release.yml`; a PR
  `jsr-dry-run` job; the six missing JSR packages created and linked; the
  `packages/runtime/src/worker/task-port.ts` Deno type fix; `docs/releasing.md` and the install docs
  per D6; and, if D9 says so, `0.14.0` on JSR from the existing tag.
- **NOT this work:** JSR versions 0.9.0–0.13.x (D3); a CLI install-source switch (D4, unless the
  maintainer picks B — then a separate CLI change); a JSR arm in the weekly `compat.yml` (named in
  §9); restructuring the `CapabilityServices` augmentation (D8 B — would be its own milestone).

## 1. Contracts verified from SOURCE (not names)

Probe evidence: a staging tree of all 55 members with generated `deno.json` files, run through Deno
2.9.6 `deno publish --dry-run` on 2026-12-22 (generator and logs at
`/tmp/claude-1000/s/885159702222/scratchpad/jsrprobe/`; scratch, re-run by the implementer).

| Reference                    | Source (file:line)                                                                                                                                                                                           | Verified surface / fact                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Package inventory            | `scripts/release-packages.ts` (`PUBLISHED_PACKAGES`), `packages/*/package.json`                                                                                                                              | 55 published members; none has a `deno.json` or `jsr.json`                                                                                                                                                                                                                                                                                                                                                                                                 |
| Package exports              | `packages/common/package.json` `exports`                                                                                                                                                                     | every subpath maps `./dist/<p>.js` → source `./src/<p>.ts` (common: `.`, `./breaker-window`, `./retry-delay`, `./trace-headers`; also cli, runtime, localization, validation have subpaths)                                                                                                                                                                                                                                                                |
| Internal deps                | `packages/kernel/package.json` `dependencies`                                                                                                                                                                | `@setu-ts/*` as `workspace:^`; third-party deps and optional `peerDependencies` declared in package.json                                                                                                                                                                                                                                                                                                                                                   |
| Optional peers               | `packages/cache-plugin/src/stores/redis-store.ts:33`                                                                                                                                                         | loaded as bare `await import('ioredis')`; at v0.8.0 the same import was `npm:ioredis@5.x` inline (`git show v0.8.0:packages/cache-plugin/src/stores/redis-store.ts:21`), so the import map must now carry peers                                                                                                                                                                                                                                            |
| v0.8.0 JSR manifest          | `git show v0.8.0:packages/kernel/deno.json`                                                                                                                                                                  | `name`, `version`, `license`, `exports: ./src/index.ts`, `imports` mapping `@setu-ts/common` → `jsr:@setu-ts/common@^0.8.0`                                                                                                                                                                                                                                                                                                                                |
| v0.8.0 JSR publish           | `git show v0.8.0:.github/workflows/release.yml:338-363`                                                                                                                                                      | published one package at a time in dependency order; "JSR rejects a package whose dependency version does not yet exist"; packages must pre-exist (`deno publish` cannot create them non-interactively); OIDC, no token                                                                                                                                                                                                                                    |
| JSR scope state              | `node scripts/verify-jsr-repos.ts` + `api.jsr.io/scopes/setu-ts/packages/<n>` (2026-12-22)                                                                                                                   | 49 packages exist, latest 0.8.0, linked to `setu-ts/setu-ts`, score 100; MISSING: agent-runs-plugin, create, idempotency-plugin, localization-plugin, mcp-plugin, vector-store-plugin                                                                                                                                                                                                                                                                      |
| JSR descriptions             | same API reads (kernel, common, cli, database-plugin)                                                                                                                                                        | descriptions are the original text; the sunset's npm pointer was never applied (`docs/releasing.md` "JSR sunset" describes a run that did not happen)                                                                                                                                                                                                                                                                                                      |
| JSR tooling kept             | `scripts/create-jsr-packages.ts`, `scripts/link-jsr-repos.ts`, `scripts/verify-jsr-repos.ts`                                                                                                                 | API-driven, idempotent, iterate `PUBLISHED_PACKAGES` — reusable for the six new names as they are                                                                                                                                                                                                                                                                                                                                                          |
| `jsr-metadata.ts` consumers  | `scripts/node-manifests.ts`, `scripts/npm-placeholders.ts`                                                                                                                                                   | still the npm description source; NOT sunset-only, must stay                                                                                                                                                                                                                                                                                                                                                                                               |
| Sunset-only tooling          | `scripts/jsr-sunset.ts`, `scripts/set-jsr-metadata.ts`, `test/unit/jsr-sunset.test.ts`, `test/unit/set-jsr-metadata.test.ts`, `test/set-jsr-metadata-dry-run.test.ts`, `package.json` `release:set-metadata` | the 49-name inventory and the never-run description rewrite                                                                                                                                                                                                                                                                                                                                                                                                |
| Slow types                   | dry run (probe), all 55 members                                                                                                                                                                              | no explicit-type errors (`isolatedDeclarations` in `tsconfig.base.json` holds); 4 `unsupported-ambient-module` errors: `declare module '@setu-ts/common'` at `cloudflare-plugin/src/bindings/binding-registry.ts:268`, `database-plugin/src/interfaces/index.ts:1709`, `messaging-plugin/src/interfaces/index.ts:1606`, `static-plugin/src/interfaces/index.ts:107`; passes with `--allow-slow-types`                                                      |
| Unanalyzable dynamic imports | probe warnings                                                                                                                                                                                               | `decorator-plugin/src/discovery/controller-discovery.ts:167`, `react-router-plugin/src/handler/server-build.ts:169` — runtime paths by design; warnings, not errors                                                                                                                                                                                                                                                                                        |
| Deno type check              | probe with `compilerOptions` copied from `tsconfig.base.json`                                                                                                                                                | 1 error: `runtime/src/worker/task-port.ts:63` (`MessagePort` vs `NodePortLike.postMessage` transfer-list type under Deno's Node types). Without the copied options there are 4 errors (exactOptionalPropertyTypes-dependent) — the root manifest must carry them                                                                                                                                                                                           |
| `.js` imports                | `runtime/src/adapters/shared/address-policy.ts:22`, `cli/src/templates/project-files.ts:723`                                                                                                                 | the npm package `ipaddr.js` and a generated-template string — not relative imports                                                                                                                                                                                                                                                                                                                                                                         |
| Deno lane                    | `scripts/test-deno-lane.ts:20`                                                                                                                                                                               | passes `--config test/deno-lane/lane.config.json` explicitly                                                                                                                                                                                                                                                                                                                                                                                               |
| Scaffold specifiers          | `packages/cli/src/templates/framework-specifier.ts:21-35`                                                                                                                                                    | Deno projects pin `npm:@setu-ts/<pkg>@^V`; npm projects `^V`                                                                                                                                                                                                                                                                                                                                                                                               |
| Release jobs                 | `.github/workflows/release.yml:25,567,598,620`                                                                                                                                                               | `gates` (10 shards) → `cli-coverage` → `publish` (env `npm`, `id-token: write`) → `release`; dispatch is rehearsal-only                                                                                                                                                                                                                                                                                                                                    |
| PR CI                        | `.github/workflows/ci.yml:847` `publish-dry-run`                                                                                                                                                             | npm dry run + `release:verify` + `check:versions`; no JSR job                                                                                                                                                                                                                                                                                                                                                                                              |
| Root tooling coverage        | `scripts/script-targets.ts`                                                                                                                                                                                  | the frozen script inventory the `tooling` member measures — new scripts are added there                                                                                                                                                                                                                                                                                                                                                                    |
| `.tmp/`                      | `.gitignore:45`                                                                                                                                                                                              | ignored; a staging tree under `.tmp/jsr/` is never committed                                                                                                                                                                                                                                                                                                                                                                                               |
| JSR facts (external)         | jsr.io/docs/{package-configuration, publishing-packages, quotas-and-limits, packages, about-slow-types, npm-compatibility}; docs.deno.com/runtime/reference/cli/publish                                      | config in jsr.json or deno.json (`name`/`version`/`exports`); OIDC needs `id-token: write` and a per-package GitHub link; `--set-version` "cannot be used in a workspace"; 20 new packages / 7 days, 1000 publishes / 7 days; delete only <24 h and <10 downloads, else yank; slow-type bypass is per package and degrades npm-compat types and consumer type-check speed; npm users install `@jsr/setu-ts__<name>` via `@jsr:registry=https://npm.jsr.io` |
| Name length                  | jsr.io/docs/packages (58) vs jsr.io/docs/publishing-packages (20)                                                                                                                                            | the six new names are 6–19 characters, under both limits                                                                                                                                                                                                                                                                                                                                                                                                   |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                                                                      | Resolution (picked side)                            | Doc deliverable (same PR)                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| C1  | `docs/releasing.md` "JSR sunset" says nothing new is published to JSR and that descriptions lead with an npm pointer; the API shows the pointer was never applied, and the maintainer has reversed the sunset | the maintainer's decision and the live registry win | replace "JSR sunset" with "The JSR mirror" (D6), retitle the page "Releasing to npm and JSR", drop the `release:set-metadata` block |
| C2  | the brief said the JSR descriptions point to npm; the API shows they do not                                                                                                                                   | the API wins; nothing on JSR needs reversing        | none beyond C1 (this plan records it)                                                                                               |
| C3  | CLAUDE.md "Current status" M111f line calls the work "the JSR sunset"                                                                                                                                         | history stays; a new status line records the mirror | one CLAUDE.md status line, `complete (PR #N)`                                                                                       |

## 3. Design decisions

### 3.0 Decisions approved by the maintainer (D1–D9)

Each was presented with its comparison table and approved as recommended on 2026-12-22; the
recommended option is the one this plan is written against.

- **D1 Manifests:** A (recommended; approved 2026-12-22) — generated at publish time from
  package.json into `.tmp/jsr/`; B — committed per-package `jsr.json` with version `0.0.0`, as Hono
  does.
- **D2 Job relation:** A (recommended; approved 2026-12-22) — `jsr` job
  `needs: [gates, cli-coverage]` only, in parallel with `publish`, as Hono and Valibot do; B — after
  `publish`, as Zod does. As shipped it is `needs: gates`: PR #638 removed `cli-coverage` from
  `release.yml` before this merged.
- **D3 First JSR version:** A (recommended; approved 2026-12-22) — 0.14.0 (or the next tag if D9 is
  B); 0.9–0.13 stay missing. With D9 revised to C, the first JSR version is the first tag after this
  merges, as Hono started at 4.4.0-rc.1.
- **D4 CLI install source:** A (recommended; approved 2026-12-22) — none; scaffolds keep `npm:`; B —
  a `--registry jsr` choice.
- **D5 Smoke closure:** A (recommended; approved 2026-12-22) — only an npm install closes a smoke
  row; JSR gets its own release install proof.
- **D6 Sunset reversal:** A (recommended; approved 2026-12-22) — releasing guide, getting-started
  and website install page gain JSR; package READMEs and the upgrade guide unchanged.
- **D7 PR gate:** A (recommended; approved 2026-12-22) — a `jsr-dry-run` CI job on every PR, as
  Hono's `jsr-dry-run`.
- **D8 Slow types:** A (recommended; approved 2026-12-22) — `--allow-slow-types` only for the
  members that contain a `declare module '@setu-ts/…'` augmentation, detected from source.
- **D9 0.14.0 on JSR now:** A (recommended; approved 2026-12-22) — yes, through a one-time
  `jsr-backfill.yml` dispatch against the existing `v0.14.0` tag. Revised to C by the maintainer on
  2026-12-22 after implementation showed GitHub runs a manual dispatch only from the default branch
  (`main`), so the backfill could not run before a release carried it there: `0.14.0` is not
  mirrored, `0.14.1` is released to npm in parallel, and JSR starts at the first tag after this
  merges. The backfill workflow stays for a tag whose `jsr` job fails.

### 3.1 Manifest generation (D1 A)

- **Decision:** `scripts/jsr-manifests.ts` copies each `PUBLISHED_PACKAGES` member's package.json
  `files` entries other than `dist` (`src`, `README.md`, `LICENSE`, `AGENT_CARD.md`, and the CLI's
  `skills`) into `.tmp/jsr/packages/<dir>/` and writes there a `deno.json` with: `name` and
  `license` from package.json; `version` = the release version argument; `exports` mapped from
  package.json `exports` (`./dist/<p>.js` → `./src/<p>.ts`, a single `.` collapses to a string);
  `imports` = every `@setu-ts/*` dependency → `jsr:@setu-ts/<n>@^<version>`, every other
  `dependencies` and `peerDependencies` entry → `npm:<n>@<range>`; `publish.include` = the copied
  entries, a directory as `<dir>/**`. The root `.tmp/jsr/deno.json` lists the members as a
  `workspace` and carries the `compilerOptions` of `tsconfig.base.json` that the type check shares
  (`strict`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noImplicitReturns`,
  `noFallthroughCasesInSwitch`, `useUnknownInCatchVariables`, `types`, and `lib` plus `deno.ns`) —
  derived, never hand-copied. The generator refuses (exit 1, naming the member) an export it cannot
  map to an existing `src` file, a `@setu-ts/*` dependency that is not `workspace:`, a dependency
  with a protocol range, a name outside the scope, and a version that is not a release version.
- **Why:** package.json stays the one source of names, versions, exports and ranges, so the mirror
  cannot drift; the repository removed its Deno workspace in M111e3 and this keeps it removed;
  `--set-version` cannot be used in a workspace, so a committed `0.0.0` manifest would need a
  version-writing step anyway.
- **Test home:** `test/unit/jsr-manifests.test.ts`.

### 3.2 Publish order, resume and flags

- **Decision:** `scripts/jsr-publish.ts <version> [--dry-run]` computes a topological order from the
  `@setu-ts/*` edges, then for each member: reads `https://jsr.io/@setu-ts/<n>/meta.json`, skips the
  member if `<version>` is listed, else runs `deno publish` in that member's staging directory,
  adding `--allow-slow-types` for a member named in the committed `SLOW_TYPE_PACKAGES` list, which
  `test/unit/jsr-slow-types.test.ts` keeps equal to the packages whose syntax tree holds a top-level
  `declare module '@setu-ts/…'` (D8), and always `--allow-dirty` (the staging tree is generated
  under the ignored `.tmp/`; without it `deno publish` refuses whenever the repository has
  uncommitted files). It stops on the first failure with the member's name. `--dry-run` runs the
  same per-member command with `--dry-run` and reads no registry (the PR gate: members resolve each
  other inside the staging workspace, so unpublished versions do not fail it; measured about 3 s a
  member). Every spawned command and URL goes through an injected runner and fetcher so the tests
  drive all branches.
- **Why:** the v0.8.0 workflow recorded that JSR rejects a missing dependency version and that a
  re-run must skip what already published; per-member runs are what let the slow-type bypass stay
  per package.
- **Test home:** `test/unit/jsr-publish.test.ts`.

### 3.3 The `jsr` release job (D2 A)

- **Decision:** `release.yml` gains `jsr`: `needs: [gates, cli-coverage]`, `if` a pushed `v*` tag,
  `environment: jsr` (new GitHub environment, maintainer reviewer, deployment tags `v*` only, as for
  `npm`), `permissions: contents: read, id-token: write`, actions pinned to full SHAs, checkout
  without credentials, no dependency install (both scripts use only Node built-ins), setup-deno
  pinned to the Deno version the lane uses, then `node scripts/jsr-manifests.ts <v>` and
  `node scripts/jsr-publish.ts <v>`. `release` keeps `needs: publish` (the GitHub Release stays tied
  to npm). The workflow's header comment is updated from "Publishes … to npm".
- **Why:** an npm refusal no longer blocks JSR, and both still sit behind the same gates.
- **Test home:** `test/apps-gate.test.ts`, the existing release-workflow boundary tests (job list,
  `jsr` needs exactly gates and cli-coverage, environment `jsr`, `id-token: write` only in `publish`
  and `jsr`, every `uses:` SHA-pinned).

### 3.4 PR gate (D7 A)

- **Decision:** `ci.yml` gains `jsr-dry-run` (same-repo PRs and pushes, like `publish-dry-run`):
  `node scripts/jsr-manifests.ts "$(jq -r .version packages/kernel/package.json)"`,
  `node scripts/jsr-publish.ts <v> --dry-run`. Not added to the rulesets' required checks; the merge
  gate already requires every job green.
- **Why:** Hono runs the same job; without it a new augmentation, a Deno-only type error or a bad
  export reaches the tag unseen (all three were found only by this plan's probe).
- **Test home:** `test/apps-gate.test.ts` (job present, runs both scripts, no `id-token`, in the
  same-repository and Deno-installing job lists).

### 3.5 Deno type fix

- **Decision:** two type-only changes, no behaviour change.
  `packages/runtime/src/worker/task-port.ts` gives `parentPort` the `NodePortLike` type once, at
  module level, with the reason: Deno types `MessagePort.postMessage` with the DOM overloads, which
  no single `transferList?` parameter matches. `packages/runtime/src/adapters/node/node-runtime.ts`
  imports `Buffer` from `node:buffer` explicitly: JSR's check of a package's public type output does
  not honour `compilerOptions.types`, so `NodeJS` and `Buffer` were unresolved there until a module
  imported Node's types. The generator also writes `types: ['npm:@types/node']` (Deno's name for its
  bundled Node types) for the bare `node` entry.
- **Why:** JSR type-checks on publish; with these, all 55 packages pass the per-member dry run.
- **Test home:** the `jsr-dry-run` job (type check passes); existing runtime worker tests keep
  behaviour.

### 3.6 JSR packages and links

- **Decision:** before the first tag run the maintainer runs `release:create-packages` and
  `release:link-repos` (existing, idempotent) for the six missing names, then `release:verify-repos`
  must report none missing. The publisher's dry run does not need them; the first real publish does.
- **Why:** 6 is under the 20-a-week quota; the scripts already iterate `PUBLISHED_PACKAGES`.
- **Test home:** existing script tests; a manual step recorded in the PR.

### 3.7 Backfill workflow (D9, revised to C)

- **Decision:** `.github/workflows/jsr-backfill.yml`, `workflow_dispatch` only, input `tag`;
  environment `jsr`; checks out the workflow's own commit for `scripts/` and the tag's tree into a
  subdirectory, refuses unless the tag is an ancestor of `origin/main`, then runs the generator over
  the tag's packages and `jsr-publish.ts <v>`, with every check the tag's own `jsr` job runs (an
  earlier `--no-check`, for the `v0.14.0` tree that predates §3.5, was removed with D9's revision).
  Not run for `v0.14.0` (D9 revised to C); kept for a tag whose `jsr` job fails and cannot be
  re-run.
- **Why:** a re-run of a tag's workflow uses that tag's `release.yml`, so a broken or expired `jsr`
  job needs a dispatch that brings its own scripts.
- **Test home:** `test/apps-gate.test.ts` (dispatch-only trigger, ancestor check, environment `jsr`,
  the tag reaching the shell only through `env`, SHA-pinned actions).

### 3.8 Documentation (D6 A)

- **Decision:** `docs/releasing.md` retitled and its "JSR sunset" replaced by "The JSR mirror" (how
  the job runs, recovery, creating a new package's JSR name, the JSR install proof for Deno
  `jsr:@setu-ts/kernel` and Node `@jsr/setu-ts__kernel`); `docs/getting-started.md`, which the
  website renders as its installation page, gains an "Also on JSR" section, and the README and
  `PUBLIC_API.md` sentences that said nothing new is published to JSR are corrected;
  `scripts/toolchain-prose.ts` treats `plans/archive/` as history, lets the release guide and the
  mirror's own scripts, tests and workflow name JSR, and drops its "stops at 0.8.0" message;
  `scripts/jsr-sunset.ts`, `scripts/set-jsr-metadata.ts`, their three tests and the
  `release:set-metadata` script are removed; one CHANGELOG line (`#N`); one CLAUDE.md status line.
  No upgrade-guide step (no reader action).
- **Why:** no users yet; the mirror is an extra install route, not a migration.
- **Test home:** `check:docs` and the existing docs-gate tests (any test that pins the sunset text
  is updated in the same commit).

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none — no package `src/index.ts` changes; §3.5 changes an internal
type only.

| Exported symbol                                               | Kind       | Consumer / real code path that READS it                                                  |
| ------------------------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------- |
| None from any package (checked: §5 touches no `src/index.ts`) | —          | —                                                                                        |
| `generateJsrTree` (`scripts/jsr-manifests.ts`)                | script fn  | its CLI entry, called by `release.yml` `jsr`, `ci.yml` `jsr-dry-run`, `jsr-backfill.yml` |
| `publishOrder`, `publishJsr` (`scripts/jsr-publish.ts`)       | script fns | its CLI entry, called by the same three jobs                                             |

### 4.1 Options — every option names its consumer

| Option                         | Consumer               | Behavior (per implementation)                          |
| ------------------------------ | ---------------------- | ------------------------------------------------------ |
| `jsr-publish.ts --dry-run`     | `ci.yml` `jsr-dry-run` | per-member dry runs, no registry reads or writes       |
| `jsr-backfill.yml` input `tag` | the backfill job       | checked out and ancestor-checked against `origin/main` |

## 5. Implementation files

| File                                                                                              | Purpose                                                                     |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `scripts/jsr-manifests.ts`                                                                        | staging tree + generated `deno.json` files (§3.1)                           |
| `scripts/jsr-publish.ts`                                                                          | ordered, resumable JSR publish and dry run (§3.2)                           |
| `scripts/script-targets.ts`                                                                       | add the two scripts to the measured inventory                               |
| `.github/workflows/release.yml`                                                                   | `jsr` job (§3.3)                                                            |
| `.github/workflows/ci.yml`                                                                        | `jsr-dry-run` job (§3.4)                                                    |
| `.github/workflows/jsr-backfill.yml`                                                              | backfill for a failed `jsr` job (§3.7)                                      |
| `packages/runtime/src/worker/task-port.ts`                                                        | Deno type fix (§3.5)                                                        |
| `package.json`                                                                                    | `release:jsr-manifests`, `release:jsr-publish`; drop `release:set-metadata` |
| `scripts/jsr-sunset.ts`, `scripts/set-jsr-metadata.ts` (+3 tests)                                 | removed (§3.8)                                                              |
| `docs/releasing.md`, `docs/getting-started.md`, website install page, `CHANGELOG.md`, `CLAUDE.md` | §3.8, C1, C3                                                                |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                         | src covered                                         | Key assertions (and the signature each call type-checks against)                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/unit/jsr-manifests.test.ts` | `scripts/jsr-manifests.ts`                          | a fixture workspace → exact `deno.json` per member (subpath map, collapsed `.`, `jsr:` for `@setu-ts/*`, `npm:` for deps AND peers, version argument); root `compilerOptions` equal the fields read from a fixture `tsconfig.base.json`; refusals for an unmappable export, a non-semver range, an unlisted member; and one test over the REAL repository asserting every `PUBLISHED_PACKAGES` member gets a manifest |
| `test/unit/jsr-publish.test.ts`   | `scripts/jsr-publish.ts`                            | topological order (common first, a cycle refused); a version present in `meta.json` skipped; the flag set per member taken from a table of fixture sources (with and without `declare module '@setu-ts/`); first failure stops and names the member; `--dry-run` runs one workspace command; a non-200 `meta.json` other than 404 fails                                                                               |
| `test/apps-gate.test.ts`          | `release.yml`, `ci.yml`, `jsr-backfill.yml` (shape) | §3.3, §3.4, §3.7 assertions                                                                                                                                                                                                                                                                                                                                                                                           |
| existing runtime worker tests     | `packages/runtime/src/worker/task-port.ts`          | unchanged behaviour; the file stays ≥90%                                                                                                                                                                                                                                                                                                                                                                              |

Real-path proof: the `jsr-dry-run` job on the PR head, and the first tag (or the backfill)
publishing to JSR, followed by the install proof in §3.8.

## 7. Verification gates

```bash
git branch --show-current   # MUST be chore/jsr-mirror, never develop or main
node scripts/plan-lint.ts plans/archive/jsr-mirror.md
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling:coverage   # per-file ≥90% for the two new scripts, ANSI-stripped
pnpm test:coverage packages/runtime
pnpm run test:deno-lane
node scripts/jsr-manifests.ts 0.14.0; and node scripts/jsr-publish.ts 0.14.0 --dry-run
pnpm run release:publish --dry-run
pnpm run release:verify 0.14.0   # package.json scripts change
```

Suites run through `setu-suite-queue`. A security audit is required: the change adds an
`id-token: write` job and a dispatch-triggered publisher (a trust boundary).

## 8. Risks & mitigations

- JSR's OIDC accepts a token from any workflow run in the linked repository; the GitHub `jsr`
  environment restricts only jobs that name it → mitigation: the security audit probes whether JSR
  binds publishing to a workflow or environment; repository write access and branch rulesets stay
  the outer control; the PR records the finding.
- A JSR publish that half-completes (as npm's did) → the publisher resumes from `meta.json`; yank,
  never delete, a bad version (deletion only under 24 h and 10 downloads).
- Slow-type publishing degrades the four packages' npm-compat types and consumer type-check speed
  (jsr.io/docs/about-slow-types) → documented in "The JSR mirror"; D8 B remains open as a future
  milestone.
- Deno's Node types drift again → the PR gate catches it on the PR that causes it.
- JSR's two documented name-length limits disagree → every current name is ≤25 and the existing
  25-character name was accepted; the generator does not enforce a length.

## 9. Out of scope

- JSR versions 0.9.0–0.13.x (D3).
- A CLI `--registry jsr` option (D4; would be a CLI change of its own if chosen).
- A JSR arm in the weekly `compat.yml` (a follow-up once the first JSR release exists; the release
  install proof in §3.8 covers the cut).
- Replacing `CapabilityServices` module augmentation with a JSR-compatible shape (D8 B — would be
  its own milestone).

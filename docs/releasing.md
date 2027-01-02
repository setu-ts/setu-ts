# Releasing to npm and JSR

The npm publisher ships all 55 workspace members as `@setu-ts/*`. M111c builds the machinery; it
publishes nothing. `v0.9.0` was the first npm release. Existing versions through `0.8.0` remain on
JSR, and every new release is also mirrored to JSR by a job of its own (see
[The JSR mirror](#the-jsr-mirror)). npm versions cannot be reused.

## One-time setup — the first npm publish

The `@setu-ts` npm organization was claimed on 2026-10-10 by `dkpaul91`. Create the GitHub `npm`
environment with the maintainer as required reviewer, and set its deployment branches and tags to
**Selected** with the single tag rule `v*`. Add a repository tag ruleset that lets only the
maintainer create or move `v*` tags. The environment rule is the control that matters: a manual
`workflow_dispatch` runs the dispatched branch's own copy of `release.yml`, so the workflow's
tag-only guard on the publish job can be edited away on a branch, while the environment refuses to
hand an OIDC token to anything but a `v*` tag. Use Node ≥22.14.0 and npm ≥11.15.0 for the trust
commands (publishing itself requires npm ≥11.5.1). Never create an npm access token and never add an
npm authentication secret to a workflow.

`npm login` is the one exception to "no token": it stores a session token in `~/.npmrc` that can
publish `@setu-ts` packages until it is revoked. Log in at the start of each step below that needs
it and run `npm logout` (which revokes that token on the registry) at the end of the same step, so
no session outlives a sitting.

1. Run `npm login` locally with the maintainer account and 2FA, then generate and publish the
   README-only `0.0.0-bootstrap.0` placeholders, and run `npm logout` when the loop finishes:

   ```fish
   pnpm run release:placeholders
   for dir in .tmp/npm-placeholders/*
       set name (node -p "JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')).name" "$dir/package.json")
       npm view "$name" name >/dev/null 2>&1; and continue
       npm publish "$dir" --tag bootstrap --access public --ignore-scripts; or break
   end
   ```

   The placeholders only create names. Inspect the output first; it contains no framework code. The
   loop skips names that already exist, so rerunning it resumes a partial run.

   Lessons from the `v0.9.0` bootstrap (52 packages, 2026-10-13/14):

   - **npm limits each account to about 25 new packages per 24 hours.** Spacing the publishes out
     does not help. Plan to create the names over two days, or have a second organization member
     with publish rights create the remainder; remove that member from the organization afterwards.
     The limit applies only to creating a package, not to new versions of existing ones.
   - **With a passkey or security key as the second factor there is no one-time code.** npm opens a
     browser approval for each publish, so drop `--otp`. When the limit is hit, the approval is
     consumed by the refused attempt and npm reports `EOTP`; that `EOTP` hides a `429`, and retrying
     at once only fails again.
   - **A granular access token with "bypass 2FA" publishes without a browser approval per package.**
     Pass it through a config file rather than the environment, for example
     `npm publish … --userconfig /path/to/npmrc`, where the file holds
     `//registry.npmjs.org/:_authToken=${NPM_TOKEN}`. Give it a one-day expiry and revoke it when
     the bootstrap ends. npm is restricting 2FA-bypassing tokens from August 2026, so do not rely on
     this path for later bootstraps. A publish with no credentials at all answers `404`, not `401`.
   - **npm adds a `0.0.0-stage` version to each new package.** Deprecate it with the placeholder in
     step 4.

2. Prepare the reviewed `0.9.0` release tree before configuring trust. Then configure all 52
   packages immediately before tagging. npm's 2FA skip window covers a scripted trust loop:

   ```fish
   for dir in .tmp/npm-placeholders/*
       set name (node -p "JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')).name" "$dir/package.json")
       npm trust github "$name" --file release.yml --repo setu-ts/setu-ts --env npm --allow-publish --yes; or break
   end
   ```

   Log in before the loop and run `npm logout` after it. A new configuration expires unless its
   first successful publish THROUGH that configuration completes within two days. Saving it does not
   validate it. Preserve `release.yml`'s filename and environment `npm`, since both are part of the
   trust claim.

3. Within two days, push the reviewed `v0.9.0` tag. This is the first real publish, through OIDC,
   and validates every configuration while generating provenance. Follow the verification below.
   Confirm each configuration with `npm trust list <package>`.

4. Deprecate every placeholder and remove its tag:

   ```fish
   for dir in .tmp/npm-placeholders/*
       set name (node -p "JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')).name" "$dir/package.json")
       npm deprecate "$name@0.0.0-bootstrap.0" 'Name placeholder; install 0.9.0 or later.'; or break
       npm deprecate "$name@0.0.0-stage" 'Registry placeholder; install 0.9.0 or later.'
       npm dist-tag rm "$name" bootstrap; or break
   end
   ```

   The `0.0.0-stage` line has no `or break`: a package may not carry that version, and its absence
   is not a failure.

   In every package's publishing-access settings, select **Require two-factor authentication and
   disallow tokens**. This leaves trusted publishing working. Then run `npm logout`. From here on no
   token, session or otherwise, can publish; only `release.yml` on a `v*` tag in environment `npm`
   can.

The procedure follows [npm trusted publishing](https://docs.npmjs.com/trusted-publishers) and
[npm trust](https://docs.npmjs.com/cli/v11/commands/npm-trust).

## Writing the CHANGELOG and the upgrade guide

Each file answers one question, and each answer is short:

- **`CHANGELOG.md` — what changed.** One line per change, linked to its PR.
- **`docs/upgrading.md` — what a reader must do.** One step per change that needs action.
- **The PR description — why, and everything else.** The reasoning, review findings, smoke-register
  row ids, exact error texts and edge cases. Package READMEs and `PUBLIC_API.md` stay the full
  reference for behaviour.

### A CHANGELOG entry

Sections follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/): `### Breaking changes`
first, then `### Added`, `### Changed`, `### Fixed` and `### Security`, each only when it has
entries. An entry is one or two sentences, about 40 words; `check:docs` refuses one over 60 (the
`0.1.0-alpha` sections are exempt).

```markdown
### Breaking changes

- **BREAKING — kernel, common** (M143s, !16) — `IPluginContext.options` is removed; read options in
  the plugin factory ([upgrade step](docs/upgrading.md#iplugincontextoptions-is-removed)).

### Changed

- **kernel** (M143s, !16) — Every stopping, shutdown and close hook now runs even when one fails;
  one failure is rethrown as itself, several reject together as an `AggregateError`.
```

- **The lead** names the packages by folder name (`kernel`, `auth-plugin`, `rest-starter`), then the
  milestone and PR in parentheses on the entry's first line: `(M143h, #621)`, `(#575)` without a
  milestone. Changes merged on GitLab between 2026-12-02 and 2026-12-17 keep their merge request
  reference, `!N`. `release:verify` finds a milestone's entry by that `(M<id>` and any other entry
  by its `#N` or `!N`.
- **Name every new export.** `check:changelog-coverage` refuses an export added to a published
  barrel that `Unreleased` does not name.
- **A breaking change** goes under `### Breaking changes`, keeps the `BREAKING —` lead (the release
  shape check counts it), and, when it asks the reader to act, links its upgrade step.
- **Every upgrade step needs a labelled entry.** `check:docs` refuses a step under `## Unreleased`
  that no `BREAKING —` entry links. When a step asks for action but nothing that worked before stops
  working, keep the entry in its own section and write "Not breaking" in it.
- **Leave out** how the defect was found, review history, row ids, exact error messages and every
  edge case; they belong in the PR description.

### An upgrade-guide step

A step exists only when a reader must change something. A change with nothing to do stays in the
CHANGELOG. `check:docs` refuses a step with more than 120 words of prose (code blocks excluded; the
`0.1.0-alpha` sections are exempt).

````markdown
### `ctx.options` is removed

**Who:** plugins that read `ctx.options`, and tests that build an `IPluginContext` by hand.

```typescript
// Before
register(ctx) { start(ctx.options); }
// After: the factory's closure holds the options
register() { start(options); }
```

Delete `options` from hand-built `IPluginContext` objects in tests.
````

- **The heading** says what changes and names its subject in backticks; every backticked word must
  appear in that release's CHANGELOG section (`test/docs-gate.test.ts` checks it). Name packages on
  the **Who:** line, not in the heading.
- **The body** is a **Who:** line, then a Before/After code pair or one to three bullets, then at
  most a line on the way back to the old behaviour where one exists.

## Cutting a release

### 1. Prepare on a release branch

Cut a `release/vX.Y.Z` branch from `develop` in an isolated worktree. `main` holds only the last
release. From `0.9.0`, a patch is normal; a minor carries new features and any unavoidable breaking
change. Read the shipping CHANGELOG section: a `BREAKING` entry requires a minor. `release:verify`
refuses a breaking patch or a quiet minor unless `--allow-quiet-minor` is deliberate.

```fish
pnpm run release:bump 0.9.0 --dry-run
pnpm run release:bump 0.9.0
node scripts/node-manifests.ts --write
```

The bump refuses a dirty tree. Read its diff and residual sweep; never bump an `@since` tag. Member
manifests carry `workspace:^` internal dependencies. pnpm rewrites them to the current `^<version>`
only during pack, and the publisher checks the packed result before upload. New members need their
own placeholder and trust configuration before their first real release.

- **`release:bump` moves the SDK's `SDK_VERSION` literal** in
  `packages/sdk/src/http/observed-fetch.ts` (M98n). It is the version the observed-fetch
  registration plugin reports, written as a literal because the browser-portable SDK does not import
  its own manifest; `observed-fetch-plugin.test.ts` pins it to `packages/sdk/deno.json`, so a missed
  bump fails the suite rather than shipping.
- **Package sources carry no registry specifier.** Before M111a, `packages/sdk` wrote
  `jsr:@setu-ts/common` inline in its sources and pinned it in its manifest, so a release had to
  move both. Sources now import bare package names, and `scripts/npm-specifier-audit.ts` refuses any
  `npm:` or `jsr:` specifier under `packages/*/src`, so there is nothing to grep for. **Never bump
  an `@since` tag**: it records when a symbol appeared, so moving it makes it a lie.
- **`release:bump` rewrites `test/deno-lane/deno.lock` in place, and you commit that result.** The
  lane lock records every workspace member under `workspace.links` at the shipping version (55
  `jsr:@setu-ts/<pkg>@<version>` keys), so it is the swept file that keeps the sweep's
  zero-reference guard meaningful. `pnpm-lock.yaml` records workspace members as `link:` entries
  with a `workspace:^` specifier and no version, so a bump does not change it and it is not swept;
  `pnpm install --frozen-lockfile` after the bump confirms that. The 15 tracked `apps/*/deno.lock`
  files this runbook used to bump are gone — M111e3 made the examples pnpm workspace members with no
  lockfile of their own.

  **Never regenerate the lane lock during a bump.** With the members bumped and the lock still
  naming the old version, Deno rebuilds the whole file and re-resolves every third-party range as
  well — cutting `v0.5.0` that way silently moved `@hono/hono` `4.13.5` → `4.13.7` plus several npm
  transitives across all 15 app locks. That is dependency drift riding into a release PR, which the
  weekly **Dependency drift** workflow exists to review separately. Prove the rewrite rather than
  assume it: normalise the `@setu-ts` version tokens on both sides and diff, and every remaining
  difference is drift you did not intend.

  ```fish
  grep -oE '@setu-ts/[a-z0-9-]+@[0-9][^"]*' test/deno-lane/deno.lock |
    sed -E 's#@setu-ts/[a-z0-9-]+@##' | sort -u
  ```

  Every line it prints must name the version being released.

- **Widening `SHIPPED_VERSION_LINES` surfaces doc references the specifier sweep cannot see.**
  `check:versions` matches `@setu-ts` SPECIFIERS; the document gates match version CLAIMS, and they
  only match lines the alternation names. So the widening in the step above is what first reports
  every install line pinning the previous version in the guides — 44 of them when `v0.7.0` was cut.
  Bump those, then read the diff rather than trusting it: two of the 44 were HISTORICAL (a claim
  about what a past release turned on, and an upgrading-guide heading naming the docs a broken
  example was copied from), and bumping them made them false. Those get a `version:history` marker
  instead. A comment that genuinely tracks the current release — the Dockerfile's quoted resolution
  error, the chart's `appVersion` note — is bumped, which is what `VERSIONED_ARTIFACTS` in
  `scripts/check-docs.ts` documents.

- **A version bump must not rewrite both ends of a RANGE.** README's Versioning section explains the
  caret with a worked range — `^0.6.0` means `>=0.6.0 <0.7.0` — where the second number is the UPPER
  bound and is one minor AHEAD of the release. A line-oriented sweep rewrites both, producing
  `>=0.7.0 <0.7.0`, an empty range that can install nothing. Cutting `v0.7.0` did exactly this and a
  reviewer caught it; `check:docs` cannot, because both numbers name shipped lines and are
  individually correct. After bumping, grep for a range whose bounds are equal:

  ```fish
  grep -rn '>=<version> <<version>' --include='*.md' .
  ```

- **Re-render `k8s/manifests/` after bumping `k8s/chart/Chart.yaml`.** The chart is the single
  authored source and the rendered manifests are committed beside it (M39), so bumping `appVersion`
  without re-rendering leaves eight manifests carrying the previous `app.kubernetes.io/version`
  label. `pnpm run deploy:render` rewrites them; `check:deploy` fails with
  `k8s/manifests/ is out of date with k8s/chart/` if you forget. Nothing else sees it — the four
  ordinary gates, both publish gates and `check:versions` all pass over the drift, because the label
  is not an `@setu-ts` specifier and the manifests are not TypeScript. Cutting `v0.5.0` found this
  the only way it can be found: a red **Docker / Kubernetes** job on the release PR.

- **A release starting a new version LINE must widen `SHIPPED_VERSION_LINES`** in
  `scripts/check-docs.ts`. Both document version gates match against that alternation, so a new line
  it does not name makes them match nothing — every stale claim goes invisible while `check:docs`
  reports a clean pass. The failure mode is a silent green run, not a red one. The lines are
  enumerated one minor at a time on purpose: a general `\d+\.\d+\.\d+` also claims third-party
  versions in the corpus (Drizzle's `0.45.2`, the Prometheus text format's `0.0.4`). **Add the
  matching cases to `test/docs-gate.test.ts` in the same change** — both checkers read that regex
  separately, so each needs its own, and a widening nothing asserts can be narrowed back later
  without a single test going red.
- **Lessons from cutting `v0.12.0`.** Check each of these before the full run, not after it:
  - **A package new to npm needs its name and trust first.** `npm view @setu-ts/<pkg>` answering
    `E404` means the One-time setup steps apply to that package: placeholder now, `npm trust` just
    before the tag, deprecation afterwards. 0.12.0 had three (`mcp-plugin`, `vector-store-plugin`,
    `agent-runs-plugin`).
  - **`check:docs` reports every "since 0.11.0" claim in prose** once the line widens — about 70 for
    0.12.0. Most are history: stand `<!-- version:history -->` (a `#` or `//` comment inside a code
    fence) above the block. Bump only the claims about the current release: README's status line and
    pin advice, `docs/versioning.md`'s caret range, and install snippets in `docs/custom-plugins.md`
    and `docs/runtime-deployment.md`.
  - **Update the package count** wherever it is stated as current (README status, layout tree and
    release-train sentence; this file's opening line, lane-lock and compat sentences) when a release
    adds packages. The historical `v0.9.0` bootstrap counts stay.
  - **Tests that pin the version must match it only as a whole token.** The template baseline's
    substring replace also rewrote eslint's `^10.12.0`; a package barrel test that hard-codes its
    `VERSION` fails on every bump; a captured output normalizes any framework version, not one. Run
    `packages/cli/test/unit/templates/style-baseline.test.ts`,
    `packages/cli/test/unit/node-redis-cli.test.ts` and each new package's barrel test right after
    the bump.
  - **The CHANGELOG's references to "`docs/upgrading.md`, Unreleased"** are renamed with the
    headings.
- Add the release's `CHANGELOG.md` entry, in the shape
  [Writing the CHANGELOG and the upgrade guide](#writing-the-changelog-and-the-upgrade-guide) sets.
- **Update `docs/known-issues.md`.** Remove what this release fixes, add what is confirmed and open,
  and set its `## <version>` heading to the version being cut. Never list a security problem there
  before its fix is released; the page links `SECURITY.md` for reporting one. `release:verify`
  refuses a heading naming an older version than the release.
- **A release that carries reader action adds a `docs/upgrading.md` step.** A breaking change to
  published or generated output, a required member added to a public interface, a manifest or
  compiler-option edit: each gets a step in the guide, not a sentence buried in a feature entry. A
  release with none needs no step.
- **Rename `docs/upgrading.md`'s `## Unreleased` heading to the version being cut**, the same way
  the CHANGELOG's is renamed. Milestones file their reader actions under `Unreleased` as they land,
  so this step is a rename rather than a recall — which is the point: reconstructing what several
  milestones demanded of a reader, at cut time, is how the guide's first two entries ended up under
  the wrong releases (M90h). `test/docs-gate.test.ts` refuses a heading with no matching CHANGELOG
  section, so a forgotten rename fails the suite rather than shipping.

### Keep plans and the roadmap off `main`

`plans/` and `ROADMAP.md` are working documents of `develop` and never reach `main`. Because `main`
and `develop` merge into each other, keeping them out takes a step at each end of every release.

**Last commit on the release branch** — after every other change, so the gates below run on the tree
`main` will hold:

```fish
git rm -r -q plans ROADMAP.md
git commit -m "chore(release): keep plans and the roadmap off main"
```

CI's **Main branch tree** job refuses any PR into `main`, release or hotfix, whose tree still holds
either path (`git ls-tree -r --name-only HEAD -- plans ROADMAP.md` must print nothing). Nothing
outside them may link into them — `check:docs` resolves even a GitHub URL to this repository locally
— so name them in text.

**The back-merge restores the roadmap, the plan template and any in-flight plans.** Open it from
`chore/back-merge-v<version>`, which the changelog PR check exempts like a back-merge from `main`.
List the in-flight plans with the first command below. If it lists any, append those paths
explicitly to both the `git checkout` and `git diff` commands.

```fish
git ls-tree --name-only origin/develop plans/ | grep -E '^plans/[^/]+\.md$' | grep -v '^plans/TEMPLATE.md$'
git switch -c chore/back-merge-v0.14.0 origin/develop
git merge --no-ff --no-commit origin/main
git checkout origin/develop -- ROADMAP.md plans/TEMPLATE.md
git rm -r --ignore-unmatch -- plans/archive plans/evidence plans/reviews
git commit
git diff origin/develop HEAD -- ROADMAP.md plans/TEMPLATE.md
git ls-tree -r --name-only HEAD -- plans/archive plans/evidence plans/reviews
```

Both final commands must print nothing. If `develop` changed a restored path after the release was
cut, the `git checkout` line also resolves its modify/delete conflict. The `git rm` line resolves
conflicts on archived plans, evidence and reviews by deleting them, and clears files added to those
directories on `develop` after the cut.

Each release clears `plans/archive/`, `plans/evidence/` and `plans/reviews/` for good: those
directories stay deleted on `develop` after the back-merge, and a completed plan survives only in
Git history, on the commits before the release branch's last commit.

### 2. Verify the committed tree

```fish
pnpm run fmt:check; and pnpm run lint; and pnpm run check; and pnpm run test:tooling:coverage
pnpm test:coverage
pnpm run release:verify 0.9.0
pnpm run check:versions
pnpm run check:node-build --require-all
pnpm run release:publish --dry-run
```

The npm publisher, in a dry run or a real publish, runs `check:third-party` before it builds, then
builds once, packs all 55 with scripts disabled, checks each exact packed manifest, performs the
packument lookup, and runs `npm publish <tarball>`, adding `--dry-run` in a dry run. It refuses
publication holds, stale internal ranges, missing metadata and missing `dist` or `src` file entries.
Only HTTP 404 means a new package; registry errors fail the publisher. An existing version is
skipped, so retries resume. A prerelease uses tag `next`; an ordinary release uses `latest`.

`release:verify` checks version sites, source `workspace:^` ranges, release-list coverage, non-stub
exports, non-empty READMEs, manifest metadata, release assets, changelog PRs, changelog link
definitions, the known-issues page heading and release shape. The changelog link check requires a
`[x]: …` definition for every released heading and an `[unreleased]` that compares from the newest
release, so a cut cannot leave either to a hand edit. The changelog PR check exempts the release PR
for the version being verified (`release/v<version>`): its source changes are the version bump, and
the section it would have to name is the release itself. Without the exemption the check passes on
the release PR, which is not merged yet, and fails on the tag (#452). For npm, `tsc -b` with
`isolatedDeclarations` stands in for JSR's slow-type dry run; the JSR mirror runs that dry run
itself in the `jsr-dry-run` job. The `@module`-first rule is retired because npm renders README.md;
on JSR pages a description-first module JSDoc still hides the README, and no gate checks for it. The
`@since` gate reads JSR through 0.8.x and later claims from npm tarball `package/src/` sources.
`check:versions` still catches stale specifiers outside manifests; fixtures remain data.

`check:third-party` also runs in CI's static shard, so `ci:local` runs it too. It scans every
tracked text file in a published package's directory, except its top-level `test/` folder and its
own `LICENSE`, and fails on a copyright line, an SPDX tag, a `@license` comment or licence wording.
That includes this project's own copyright line anywhere but `LICENSE`. Rewrite such code, or keep
its notice, add the file to `APPROVED_THIRD_PARTY` in `scripts/check-third-party-code.ts` with its
source and SPDX licence, and add a line that is `` - `<path>` ``, alone or followed by whitespace,
to `THIRD_PARTY_NOTICES.md` at the repository root, a file that may not contain `<` (write each link
as a Markdown link with its text in square brackets), creating that file for the first approval.
Only permissive licences (MIT, Apache-2.0, BSD, ISC and similar) can be approved, and the approved
file must carry an `SPDX-License-Identifier` tag naming exactly that licence. An approved file that
names a known copyleft or source-available licence, by its full name or by a short id such as GPL,
MPL or BUSL, is refused unless its approval lists that name in `mentions`, for a file that only
refers to it. The same applies to any `@license` value other than the approved licence or a
permissive one. A tag followed on its line by more text after a closing `*/` or `-->` is refused;
any other text after a tag counts as part of its value. The check cannot see code copied with its
header removed, or some notices: one written as an HTML entity (`&copy;`) or a string escape, or one
with no year such as `copyright Example` in lowercase or a comment such as `// (C) Example`. A
UTF-16 file without a byte-order mark is read as binary and skipped.

### 3. Merge, tag, and let CI publish

Open the release PR into `main` (its CodeRabbit CLI review done before the push), and merge with a
merge commit, never squashed. Tag the merged commit, after confirming its SHA and running release
verification there:

```fish
git tag v0.9.0 <reviewed-main-merge-sha>
git push origin v0.9.0
```

`release.yml` has four jobs. `gates` has `contents: read` and runs as ten parallel shards, split
like ci.yml's `node` job: static checks, four CLI shards, messaging, the other packages, the Deno
lane, tooling, and the release checks that verify the tag and upload `resolved-set.json`. The Node
and tooling gates run without coverage, which ci.yml enforces on every PR; the Deno lane keeps its
own coverage bar. Sharded, the gates should take about as long as PR CI rather than the ~75 minutes
one job took for `v0.11.0`, and a failed shard can be re-run alone. `publish` needs every gate
shard, names environment `npm`, and with `jsr` is the only job holding `id-token: write` (plus
`contents: read`). It checks out without credentials, installs with `--ignore-scripts`, builds,
packs and publishes with scripts disabled, and runs no tests. It uses OIDC alone; there is no npm
token. `release` needs publish, holds `contents: write`, downloads the resolved-set artifact and
creates the GitHub Release. `jsr` needs every gate shard but not `publish`, names environment `jsr`,
holds `id-token: write`, and publishes the same tree to JSR (see [The JSR mirror](#the-jsr-mirror)).
`publish`, `jsr` and `release` run only for a pushed `v*` tag. A manual `workflow_dispatch` is
always a rehearsal: it runs the gates and then the publisher's dry run INSIDE the gates job, which
cannot request an OIDC token, and none of the three later jobs runs. Every action in the workflow is
pinned to a full commit SHA, with its version in a comment; update a pin by resolving the new tag to
its commit, never by switching back to a tag.

The publisher requires npm ≥11.5.1 and adds `--provenance` on GitHub Actions. A local dry run cannot
establish OIDC or live provenance; the first tag run supplies that proof. Back-merge `main` into
`develop` with a merge commit, never squashed, after the release, preserving reviewed history.

## If publishing stops partway

Re-run the workflow against the same reviewed tag. The publisher skips versions already in the
packument and stops on the first failure. Retry inside the two-day trust window during bootstrap. If
an unused trust configuration expires, delete it in npm's package settings, recreate it with
`npm trust github`, then complete its first OIDC publish within two days. Do not regenerate trust
for packages whose first publish already validated it.

As a last-resort recovery when CI cannot be restored, the maintainer may locally publish the real
release with npm login and 2FA using `pnpm run release:publish`. This produces no provenance and
therefore does not satisfy the cut's provenance exit criterion. It is a fallback requiring an
explicit maintainer decision, never the normal bootstrap path.

## The GitHub Release object

The final job derives its body from the version's CHANGELOG section. It carries a pinned
`npm install @setu-ts/kernel@<version> @setu-ts/runtime@<version>` line so an older Release installs
its own version, and derives prerelease status from the version. Historical alpha tags without
Release objects remain unfilled.

If only this job fails, recover it without republishing:

```fish
set version 0.9.0
set prerelease
if string match -q '*-*' "$version"
    set prerelease --prerelease
end
mkdir -p .tmp; and pnpm run release:resolved-set "$version" .tmp/resolved-set.json; and node scripts/release-notes.ts "$version" > .tmp/notes.md; and gh release create "v$version" --verify-tag --title "v$version" --notes-file .tmp/notes.md .tmp/resolved-set.json#resolved-set.json $prerelease
```

`--verify-tag` prevents a mistyped version from creating a new tag. The workflow checks whether the
Release already exists before creating it. `resolved-set.json` records the resolved set read from
the committed `pnpm-lock.yaml`: the release `version`, the lock's `lockfileVersion`, and a
`packages` map keyed `<name>@<version>` that holds each package's registry `integrity` where the
lock carries one, sorted by key. It reproduces the framework build, while an application still
resolves its own dependency graph. `release:verify` requires generation, upload, download and
attachment across the jobs.

### Dependency drift

The scheduled **Dependency drift** workflow runs weekly. It keeps a copy of the committed
`pnpm-lock.yaml`, deletes the working copy, and runs `pnpm install --lockfile-only` so every
declared range resolves fresh; `dependency:drift` then compares that resolution's packages with the
committed lock, and the job installs the fresh lock with `--frozen-lockfile` and runs the format,
lint, type-check and test gates against it. It never modifies the committed lockfile and cannot
block a pull request or release. A changed resolution or failed gate creates or updates one
`dependency-drift` GitHub issue whose table names each package, specifier, and committed→fresh
version. The job also audits `website/pnpm-lock.yaml`, which ci.yml's audit does not read; a failed
audit opens or updates the same issue even when nothing drifted.

The job declares the same backend containers as ci.yml's `node` job, and must: it re-runs that job's
suite, so a backend it does not start is a guarded suite that skips there while passing on every PR
— and `REDIS_URL`'s reachability assertion fires in every workflow, so a job without the container
reports a `test` failure that has nothing to do with drift. `test/unit/release-notes.test.ts`
derives that requirement from ci.yml for every workflow that runs the suite.

**Acting on the report.** Drift is diagnostic, not a queue to drain: a table with no advisory behind
it and green gates needs no action. When a bump is warranted, re-resolve the same way the job does
rather than by hand — remove `pnpm-lock.yaml`, run `pnpm install --lockfile-only`, read the diff the
refreshed lockfile produces, and commit it; `pnpm install --frozen-lockfile` then confirms the tree
installs against the resolution you reviewed.

## Prereleases and installation timing

Prereleases publish under `next`, keeping `latest` on the ordinary release. Install a prerelease
with an explicit version or `@next`. Release notes always pin the version. Deno's dependency-age
policy can still block a just-published dependency on the Deno path; the maintainer's immediate
smoke check can use `--min-dep-age 0`.

## API documentation

The repository uses a reproducible TypeDoc generator and a JSDoc lint ratchet. The generated HTML is
ignored (not committed), but must be rebuilt before any release artifact is published so the release
notes and changelog can reference the current API surface.

```fish
# Rebuild the static API site (ignored output)
pnpm run docs:api

# Run the JSDoc lint ratchet (must be green before release)
pnpm run check:api-docs

# Run both together (Markdown checks + API lint)
pnpm run check:docs
```

The JSDoc ratchet runs **TypeDoc 0.28.20**, pinned exactly in the generated root `package.json`.
`typedoc.check.json` requires documentation from every published package and validates missing
documentation and unexported references; invalid-link validation is disabled. The source graph uses
`tsconfig.docs.json` and workspace source paths.

`DOC_LINT_BASELINE = 237` and `DOC_LINT_BASELINE_TYPEDOC = '0.28.20'` record the M111e2 measurement.
TypeDoc reported 554 warnings; 317 of them are missing comments on members of anonymous object types
(`Foo.__type.bar`), which the former documentation tool never required, so `inRatchetScope` leaves
them out. The earlier Deno count of 496 measures a different diagnostic model and is not comparable.
The 31 `CLEAN_PACKAGES` were re-derived from zero in-scope diagnostics and include every package the
Deno ratchet kept clean. Any diagnostic in a clean package fails independently of the total.

A count above the baseline fails. A count below it also fails and instructs you to lower the
constant in the same commit; do not raise it to accommodate new debt. A TypeDoc version mismatch
fails before comparing counts and never advises changing the baseline. When the pin changes,
re-measure the count and clean set with the same source graph and validation scope in the same
change.

`docs:api` and `release:docs` generate TypeDoc HTML. The Deno version no longer governs the JSDoc
ratchet.

Generated output lives under `docs/api/`, which is gitignored. Verify it is not tracked:

```fish
git status --short --ignored docs/api
# Should show only ignored output, no tracked files
```

To smoke-test a release immediately, pass `--min-dep-age 0`. This resolves itself after a day, so it
affects only the maintainer verifying the release, not ordinary users — but it will surprise you
every time if it is not written down.

## Verifying the real npm release

A green publish does not prove the artifact works. In an empty directory under `.tmp/`, install with
plain npm, then run a request on Node 24 and Bun. Keep this outside the workspace import map.

```fish
mkdir -p .tmp/npm-release-proof; and cd .tmp/npm-release-proof
npm init -y
npm install @setu-ts/kernel @setu-ts/runtime
```

Save `proof.mjs` with:

```javascript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
const app = createApplication({ plugins: [RuntimePlugin()] });
app.router.get('/hello', (ctx) => ctx.response.json({ ok: true }));
await app.start();
const response = await app.inject({ method: 'GET', url: '/hello' });
console.log(response.statusCode, response.body);
await app.stop();
```

Run `node proof.mjs` and `bun proof.mjs`; require 200 and `{"ok":true}`. Inspect
`npm view <package>@0.9.0 dist.attestations --json` and `npm view <package> dist-tags --json` for
all 52 names: provenance must exist and `latest` must name `0.9.0`. Confirm descriptions, repository
links and README on npm. The weekly compat suite installs/imports all 55 and serves real sockets on
Node/Bun. Before the first publish, its explicit scope probe reports HTTP 404 and skips; HTTP 200
arms the suite, and any other status fails.

## The JSR mirror

<!-- version:history -->

Every release tagged after the mirror merged is published to JSR as well as npm, under the same
`@setu-ts` scope, from the same tagged tree. Earlier tags, `0.14.1` included, are not mirrored. npm
stays the primary registry; JSR is the hedge for a refused npm upload (the 403 that stopped `0.14.0`
after 12 packages). It is no hedge for an npm outage: third-party dependencies still come from npm.
The `jsr` job needs the gates but not `publish`, so either registry can fail without holding the
other back.

The job runs two scripts. `scripts/jsr-manifests.ts <version>` copies each published package's
`src/` and its other package.json `files` into `.tmp/jsr/`, which git ignores, and writes a
`deno.json` there from package.json: `exports` mapped from `dist/*.js` to `src/*.ts`, every
`@setu-ts/*` dependency as a `jsr:` range on the release version, and every other dependency and
peer dependency as an `npm:` range. Deno refuses a range such as `>=1.30.0 <4.0.0` there, so a peer
with one gets its devDependency range instead. The root `.tmp/jsr/deno.json` lists them as a
workspace with the subset of `tsconfig.base.json`'s compiler options that a type check shares (with
`deno.ns` added to `lib`), so Deno's publish-time type check agrees with the repository's. Nothing
is committed: package.json stays the one source of names, exports and ranges.

`scripts/jsr-publish.ts <version>` publishes one package at a time in dependency order, because JSR
refuses a package whose `jsr:` dependency version does not exist yet. Before each publish it reads
`https://jsr.io/@setu-ts/<name>/meta.json` and skips a version already there, so a re-run resumes. A
package whose source declares an ambient module (as `declare module '@setu-ts/common'` does) or a
global cannot pass JSR's slow-type check and is published with `--allow-slow-types`; today that is
`cloudflare-plugin`, `database-plugin`, `messaging-plugin` and `static-plugin`, listed in
`SLOW_TYPE_PACKAGES` in `scripts/jsr-publish.ts`, which a test keeps equal to the source. JSR then
may generate no type declarations for those four on `npm.jsr.io`, or replace the affected types with
`any`, and type-checks them more slowly for Deno users. Every other package keeps the check.

The `jsr-dry-run` job in `ci.yml` stages the tree at the current version and runs the same
per-package command with `--dry-run` on every pull request from this repository (a fork's PR skips
it, as it skips the npm dry run), so a new module augmentation, a Deno-only type error or an export
JSR cannot map fails on the PR that introduces it. Reproduce it locally with Deno 2.9.6:

```fish
node scripts/jsr-manifests.ts (jq -r .version packages/kernel/package.json)
node scripts/jsr-publish.ts (jq -r .version packages/kernel/package.json) --dry-run
```

### One-time setup

JSR publishes from GitHub Actions without a token: the job's OIDC identity authenticates, and JSR
accepts it only for a package that exists and is linked to `setu-ts/setu-ts`. Unlike npm, JSR does
not check the workflow, the ref or the environment: any workflow run in this repository that
requests `id-token: write` could publish. Two controls stand in for that binding. Keep the scope's
setting that requires the workflow's actor to be a scope member turned on (JSR enables it by
default), and give write access to this repository only to scope members. The repository's own guard
is that only `publish`, `jsr` and the backfill request an OIDC identity, which
`test/workflow-credentials-gate.test.ts` enforces. Create the GitHub `jsr` environment as for `npm`
(the maintainer as required reviewer), with two deployment rules: tags `v*` for the release job and
the branch `main` for the backfill below; it gates those jobs, not JSR itself. For a new package,
create its JSR name and link it before the next tag; both scripts skip what already exists, so they
can run for the whole set:

```fish
env JSR_TOKEN=jsrp_… pnpm run release:create-packages
env JSR_TOKEN=jsrp_… pnpm run release:link-repos
pnpm run release:verify-repos
```

The token is a JSR personal access token from https://jsr.io/account/tokens; revoke it afterwards.
JSR allows 20 new packages per scope a week. `release:verify-repos` must print no `MISSING`,
`UNLINKED` or `WRONG LINK` line.

### If the JSR job fails

<!-- version:history -->

Re-run the `jsr` job of the same tag run; the publisher skips the packages already published. A tag
whose `jsr` job cannot be re-run (its run expired, or the job is broken in that tag's `release.yml`)
is published with the **JSR backfill** workflow: dispatch it by hand from `main` with the tag as
input. GitHub offers a manual run only for a workflow on the default branch, so it can run once a
release has carried it to `main`. It refuses a dispatch from any other branch, a tag that is not in
`main`'s history, runs no gates (the tag's own release gates already ran), and passes no
`--no-check`, so Deno's type check runs as in the tag's `jsr` job. Its scripts, its Deno version,
its package list and its `--allow-slow-types` list come from `main`, not from the tag, so a tag
older than a newly added package fails while staging and publishes nothing. A JSR version can be
deleted only within 24 hours, with fewer than 10 downloads, and while no published package depends
on it; its number stays reserved afterwards. Otherwise yank it.

### Verifying the JSR release

In an empty directory under `.tmp/`, import `jsr:@setu-ts/kernel` and `jsr:@setu-ts/runtime` at the
release version from Deno and run `proof.mjs` from
[Verifying the real npm release](#verifying-the-real-npm-release) with the `jsr:` specifiers. On
Node, add `@jsr:registry=https://npm.jsr.io` to `.npmrc`, install `@jsr/setu-ts__kernel` and
`@jsr/setu-ts__runtime`, and run the same proof with those names. Smoke-register rows close only on
an npm install; the JSR proof shows the mirror works.

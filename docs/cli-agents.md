# CLI: Agent briefs

`setu agents` writes `AGENTS.md`, the brief a coding agent reads before it changes the project, and
checks that the brief is still current.

## Quick reference

| Task                                    | Command                        |
| --------------------------------------- | ------------------------------ |
| Write or refresh the brief              | `setu agents`                  |
| Fail CI when the brief is stale         | `setu agents --check`          |
| Also fail when an agent card is missing | `setu agents --check --strict` |
| Start a new project with a brief        | `setu new my-app --agents`     |

## Agent briefs (`setu agents`)

A coding agent has no training data for Setu-TS, so `setu agents` writes the brief it reads first:
`AGENTS.md` in the project directory. The brief is rendered from the project's real state — the
installed `@setu-ts/*` packages, the style, the runtime and the scripts its manifest defines — so
re-run it after a framework upgrade or an edit to your manifest.

```bash
setu agents                      # write or refresh AGENTS.md
setu agents --check              # CI: exit 1 when a section is missing or stale, write nothing
setu agents --check --strict     # CI: also exit 1 when an agent card is not installed
setu agents --dry-run            # print what the real run would do
setu agents --dir ./services/orders
```

- The CLI owns only the section between `<!-- setu-agents:begin -->` and `<!-- setu-agents:end -->`.
  Everything outside it is never read or changed, so your own notes survive a rewrite.
- The section lists the project's commands, the schematics its plugins allow, numbered rules, a
  `## Corrections` section of common mistakes, the project map, and each installed package with the
  path of its agent card.
- `--check` runs before `npm install` is needed, so it fits early in CI. `--strict` adds the check
  that every agent card is installed.
- In a workspace, run it from the root or any member: it writes the root's `AGENTS.md` and every
  member's.
- A `CLAUDE.md` can include the same brief with `@AGENTS.md` rather than keeping a second copy.

## Details

### What the brief contains

- The framework section covers a warning not to guess its APIs from other frameworks, Rule 0 (read
  the package's card before using a symbol this file and the project's code do not show, and treat
  anything documented in neither as nonexistent; for packages that are not installed, the brief
  names https://setu-ts.dev/llms.txt), the project's commands (each production, development and
  debug entry glossed), the schematics available for its plugin set, numbered rules, a
  `## Corrections` section, the project map, the installed packages with their `CAPABILITIES` keys
  and card paths, and the packages it could add but has not.
- `## Corrections` sits between the numbered rules and the project map. Each line is one bullet,
  `- Wrong: … Right: …` with the right side in a code span. The validation rule and the rate-limit,
  upload and Workers cache corrections end by telling the agent to run `setu add` first when the
  manifest does not declare the package their code imports from; the Workers cache one always does.
  A line appears only where the packages the project has make it apply — installed directly or
  provided by its starter, as the _Provided by_ list names them, and, where its code imports from a
  package `setu add` refuses on the project's runtime, only when the manifest declares it: rate
  limiting with `rateLimitMiddleware` instead of a hand-kept `Map` of attempt times (`auth-plugin`;
  through `pagePolicies` with an `intent` when `react-router-plugin` is present, otherwise as route
  middleware), upload checks with `createUploadMiddleware` instead of hand-written size and type
  checks (`storage-plugin`; the same two placements), a module-level `Map` cache replaced by
  `ICacheStore` from `CAPABILITIES.CACHE` (`cache-plugin`) or `setu add cache` (on Workers,
  `CloudflarePlugin` with its `cache` option) where the project has no cache plugin, and a page
  calling its own `/api` handlers through its `action` and `getService` (`react-router-plugin`). The
  module-level-cache pair applies to every project, so a project brief always has the section; the
  workspace root's brief has none.
- The line after `begin` reads "`setu agents` reads manifests and overwrites these markers'
  contents." Briefs tolerate formatter whitespace and distinguish starter-provided packages from
  packages to add.

### How the file is written

| The file on disk            | What `setu agents` does                                                       |
| --------------------------- | ----------------------------------------------------------------------------- |
| absent                      | Creates it containing only the section.                                       |
| no markers                  | Inserts the section at the top, then one blank line, then the existing bytes. |
| one `begin`, then one `end` | Replaces the bytes between them; everything else is untouched.                |
| any other arrangement       | Exits `1` naming the file and the problem, and writes nothing.                |

- An `end` before `begin`, two `begin`s, or a `begin` with no `end` is refused rather than guessed
  at. A path that is not a regular file, or is over 1 MiB, is refused the same way.
- When `setu.config.ts` takes longer than 5 seconds to parse, the command exits `1`, names the file
  and writes nothing; with `--check` too.
- A write prints one line per file — `created`, `updated` or `unchanged`, followed by the path; an
  unchanged brief is left untouched.

### Flags and exit codes

- **`--check`** compares every brief it would write with the section on disk, writing nothing. Exit
  `0` when every file matches; exit `1` naming each file that is missing a section or whose section
  differs in anything but the version its heading stamps. A section that differs only by that
  version passes, and the run prints one line naming both versions. Card presence is not part of the
  check unless `--strict` is given.
- **`--strict`** is accepted only with `--check`; on its own it is a usage error (exit `2`,
  `--strict requires --check.`). Every card warning is then reported as
  `<AGENTS.md path>: <warning>` and the command exits `1`.
- **`--dir <path>`** operates on that project or workspace; a relative path is resolved against the
  working directory.
- **`--dry-run`** prints `would create <path>`, `would update <path>` or `unchanged <path>` and
  writes nothing. It is refused together with `--check` (exit `2`).
- Before writing, the real run and the dry run check the changed briefs for writability: a target
  the invoking user cannot write refuses the whole run with
  `WOULD REFUSE: <path> is not writable by you` (dry run) or
  `<path>: not writable by you; nothing was written`, exits `1`, and writes nothing.
- The command takes no positionals; an extra one exits `2`. Outside a Setu-TS project it exits `1`
  with `<dir> holds no Setu-TS project manifest; run inside a project or pass --dir.`. An unreadable
  manifest, or a runtime marker whose metadata it cannot inspect, exits `1` naming the file, because
  a brief built on a guessed runtime would name the wrong commands.
- Manifest content must be a regular file at most 1 MiB: `Setu` refuses a symbolic link
  (`Cannot read <path>: is a symbolic link; Setu does not read through links`) — except on Windows,
  which has no `O_NOFOLLOW` and follows the link — a non-regular file or one over the bound
  (`Cannot read <path>: expected a regular file at most 1 MiB`), invalid UTF-8 and an unreadable
  file. Runtime-marker presence uses metadata only: even a FIFO or device marker counts as present
  and is never opened.

### Workspaces

- The root brief covers the workspace commands, a member table (name, port, `dependsOn`, devtool
  port), the broker and its URL variable, the members that serve gRPC, and tells an agent to read
  the member's own `AGENTS.md` first. Each member's brief is the standalone brief plus a pointer at
  the root file. `--check` checks all of them.
- Writing a workspace on POSIX checks every target's directory chain up to `/`: each directory must
  belong to the invoking user or root and must not be a symlink, the same ownership rule as git's
  `safe.directory`. Permission bits are not checked. `--check` skips the check; `--dry-run` applies
  it. A failure exits `1`, names the directory and reason, writes nothing, and names a remedy:
  `replace the link with the directory it points at` for a symlink,
  `fix the workspace layout so every member path is a directory` for a non-directory, and
  `run setu agents in a workspace you own` for a directory owned by another user or one whose
  ownership cannot be checked. It never falls back to standalone.
- The ownership check is skipped when ownership metadata or the invoking uid is unavailable
  (including Windows), and does not protect against another process running as the same user.
  Missing directories pass only when their nearest existing ancestor and its chain pass; a missing
  member still exits `1` with `<member>: not a project`. Standalone projects are unchecked.
- A member reached through a symlink is refused from inside the link too. When the shell's logical
  working directory (`PWD`) is absolute and resolves to the same place as the physical working
  directory, `setu agents` walks the logical ancestors; a manifest listing that logical path as a
  member refuses in every mode, writes nothing, and says:

```text
<logical target> is a symlinked member of the workspace at <root>; Setu will not write through links
inside a workspace. Replace the link with the directory it points at, then run setu agents from <root>.
```

- The logical path is used only to refuse; it never authorizes a write.
- The same refusal covers `add`, `generate`, `sync`, `client`, `types`, `build` and
  `devtool enable`: each exits 1, writing nothing. `setu check` at the workspace root reports a
  linked member the same way, exits 1, and goes on checking the others. Run inside a member, the
  check walks both the shell's logical working directory and the physical `--dir` target, so `..`
  cannot escape the logical workspace and reach a linked member elsewhere. A link in an ancestor
  above the workspace moves both paths alike and is not refused. When the shell exports no logical
  `PWD` and the command runs inside the link's target, that case is not detected.

### Where cards come from

- Every published library package ships a hand-written `AGENT_CARD.md` in its npm tarball, so an
  install delivers one to `node_modules/@setu-ts/<pkg>/AGENT_CARD.md`, the path the brief names. In
  a workspace member it is the root's copy, `../../node_modules/@setu-ts/<pkg>/AGENT_CARD.md`,
  because every generated workspace installs at the root.
- After writing, the command prints one advisory line per missing card:
  `card not found: node_modules/@setu-ts/<pkg>/AGENT_CARD.md — run install` (prefixed with `../../`
  in a workspace member). A plain run's exit status is unchanged.
- With no `node_modules` at all and Yarn Plug'n'Play or a Deno project without `nodeModulesDir`, the
  warning names the setting instead —
  `cards require node_modules — set nodeLinker: node-modules and run install`, or
  `cards require node_modules — set "nodeModulesDir": "auto" and run install`. Cards are never
  copied into the project; the fix is always to install.

### When the CLI refreshes it for you

- `setu new --agents` runs the writer after scaffolding (on a workspace, on the new root). It is
  opt-in: no command adds a brief to a project, or a section to an `AGENTS.md`, that has none.
- A command that changes what an up-to-date brief says rewrites its section in the same write as its
  own files, prints it as `updated <path>`, and lists it under `--dry-run`. Those commands are
  `setu add`, `setu generate`, `setu sync`, `setu devtool enable`, `setu workspace broker`,
  `setu workspace rpc` and `setu workspace ports --reallocate`. In a workspace that covers the
  root's brief and each member's the command changes, and `setu generate app` writes the new
  member's brief when the root has one.
- Only the text between the markers changes. `git restore AGENTS.md` undoes it, as it does any other
  file the command updated.
- A section that was already out of date before the command ran is left alone: one edited by hand,
  written by an older CLI whose text differs, or behind a manifest you edited. So is a brief whose
  markers are broken, that you cannot write, or that sits in a workspace another user owns. The
  command still succeeds. A section whose version stamp alone is old is rewritten only when the
  command changes something else in it.
- `setu add`, `setu generate`, `setu sync` (when it wrote something) and `setu devtool enable` then
  name the brief they left, with the reason, and the command to run:

```
Left the agent brief as it is. /work/api/AGENTS.md: its section was edited by hand or written for an earlier state of the project.
Run `npx @setu-ts/cli@<version> agents` to update AGENTS.md. Check freshness with `npx @setu-ts/cli@<version> agents --check`.
```

- The command named is the project's pinned CLI invocation for its runtime: on Bun it is
  `bunx @setu-ts/cli@<version>`, and on Deno it is
  `deno run -A --no-lock npm:@setu-ts/cli@<version>`.

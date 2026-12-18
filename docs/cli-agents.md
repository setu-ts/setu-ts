# CLI: Agent briefs

`setu agents` writes `AGENTS.md`, the brief a coding agent reads before it changes the project, and
checks that the brief is still current.

## Agent briefs (`setu agents`)

A coding agent has no training data for Setu-TS, so `setu agents` writes the brief it reads first:
`AGENTS.md` in the project directory. The brief is rendered from the project's real state — the
installed `@setu-ts/*` packages, the style, the runtime and the scripts its manifest defines — so
re-run it after `setu add` or a framework upgrade.

```bash
setu agents                      # write or refresh AGENTS.md
setu agents --check              # CI: exit 1 when a section is missing or stale, write nothing
setu agents --check --strict     # CI: also exit 1 when an agent card is not installed
setu agents --dry-run            # print what the real run would do
setu agents --dir ./services/orders
```

The framework section covers a warning not to guess its APIs from other frameworks, Rule 0 (read the
package's card before using a symbol this file and the project's code do not show, and treat
anything documented in neither as nonexistent; for packages that are not installed, the brief names
https://setu-ts.dev/llms.txt), the project's commands (each production, development and debug entry
glossed), the schematics available for its plugin set, numbered rules, a `## Corrections` section,
the project map, the installed packages with their `CAPABILITIES` keys and card paths, and the
packages it could add but has not.

`## Corrections` sits between the numbered rules and the project map of a project brief, and each of
its lines appears only where the project's installed packages make the pair applicable — the
module-level-cache pair applies to every project, so a project brief always carries the section; the
workspace root's brief has none. Each line is one bullet pairing the mistake with the Setu-TS shape,
`- Wrong: … Right: …` with the right side in a code span, one pair per measured mistake: rate
limiting with `rateLimitMiddleware` instead of a hand-kept `Map` of attempt times (`auth-plugin`;
through `pagePolicies` with an `intent` when `react-router-plugin` is installed, otherwise as route
middleware), upload checks with `createUploadMiddleware` instead of hand-written size and type
checks (`storage-plugin`; the same two placements), a module-level `Map` cache replaced by
`ICacheStore` from `CAPABILITIES.CACHE` (`cache-plugin`) or `setu add cache` where it is not
installed, and a page calling its own `/api` handlers through its `action` and `getService`
(`react-router-plugin`).

### What it writes

Only the framework section is owned by the CLI. It sits between `<!-- setu-agents:begin -->` and
`<!-- setu-agents:end -->`, and the line after `begin` reads "`setu agents` reads manifests and
overwrites these markers' contents." Everything outside the markers is never read for content and
never modified, so a developer-owned preamble or notes survive a rewrite byte for byte.

| The file on disk            | What `setu agents` does                                                       |
| --------------------------- | ----------------------------------------------------------------------------- |
| absent                      | Creates it containing only the section.                                       |
| no markers                  | Inserts the section at the top, then one blank line, then the existing bytes. |
| one `begin`, then one `end` | Replaces the bytes between them; everything else is untouched.                |
| any other arrangement       | Exits `1` naming the file and the problem, and writes nothing.                |

An `end` before `begin`, two `begin`s, or a `begin` with no `end` is refused rather than guessed at.
A path that is not a regular file, or is over 1 MiB, is refused the same way.

### Flags and exit codes

- **`--check`** renders every brief it would write and compares it with the section on disk, writing
  nothing. Exit `0` when every file matches; exit `1` naming each file that is missing a section or
  whose section differs in anything but the version its heading stamps. A section that differs only
  by that version passes, and the run prints one line naming both versions. Card presence is
  deliberately not part of the check, so the result does not depend on whether `install` has run —
  which is what makes `setu agents --check` a CI step on a checkout before installing. Add
  `--strict` to include card presence.
- **`--strict`** is accepted only with `--check`; on its own it is a usage error (exit `2`,
  `--strict requires --check.`). It adds card presence to the check: after the freshness comparison
  every card warning is reported as `<AGENTS.md path>: <warning>` and the command exits `1`.
- **`--dir <path>`** operates on that project or workspace instead of the working directory. A
  relative path is resolved against the working directory.
- **`--dry-run`** prints what the real run would do — `would create <path>`, `would update <path>`
  or `unchanged <path>` — and writes nothing. A brief whose bytes already match is reported
  `unchanged` and is not rewritten by the real run either. Before writing anything, the real run and
  the dry run both check the changed briefs for writability: a target the invoking user cannot write
  refuses the whole run with `WOULD REFUSE: <path> is not writable by you` (dry run) or
  `<path>: not writable by you; nothing was written`, exits `1`, and writes nothing. It is refused
  together with `--check` (exit `2`).

A write prints one line per file — `created`, `updated` or `unchanged`, followed by the path; an
unchanged brief is reported and left untouched. The command takes no positionals, and an extra one
is a usage error (exit `2`). Outside a Setu-TS project it exits `2` with
`<dir> holds no Setu-TS project manifest; run inside a project or pass --dir.`; an unreadable
manifest or a runtime marker whose metadata it cannot inspect exits `1` naming the file, because a
brief built on a guessed runtime would name the wrong commands. Manifest content must be a regular
file at most 1 MiB: `Setu` refuses a symbolic link
(`Cannot read <path>: is a symbolic link; Setu does not read through links`) — except on Windows,
which has no `O_NOFOLLOW` and follows the link — a non-regular file or one over the bound
(`Cannot read <path>: expected a regular file at most 1 MiB`), invalid UTF-8 and an unreadable file,
each naming the file. Runtime-marker presence uses metadata only: even a FIFO or device marker
counts as present and is never opened for content.

### Workspaces

<!-- version:history -->

`setu add <plugin> --dir apps/<member>` in a listed Node or Bun Setu workspace records its optional
peers in the member's `package.json` `dependencies` and, when the workspace root has a
`package.json`, in the root's as well (since 0.11.0). A peer already declared in `dependencies`,
`optionalDependencies` or a non-optional `peerDependencies` is left as it is (a peer marked optional
in `peerDependenciesMeta` installs nothing, so it is added to `dependencies` at its own spec), and
one declared only in `devDependencies` is moved to `dependencies` with its pin unchanged, because an
`npm install --omit=dev` would drop it; a peer the root's `overrides` pins (a string value, or an
object's `"."` entry) is recorded at the override's own spec, because npm refuses a direct
dependency whose spec differs from its override. A `$name` reference, or an override that is
conditional (a key with a version selector such as `ioredis@5`, or several rules for one package),
is left to you and printed, since either spec can be refused. When a workspace member already pins
the peer at a different spec, the root entry is still written at the CLI's range, so the hoisted
framework package gets a version inside its peer range, and a note names the member and its pin,
since npm may install a second copy for that member. Every edited path is printed. A root
`package.json` that is JSONC or not valid JSON is refused by name, and a workspace with no root
`package.json` gets the member entry only. Run the install command from the root, where hoisted
framework packages resolve their peers. Deno workspaces and standalone projects keep their existing
behavior. See [Optional peers in a workspace](./plugins.md#optional-peers-in-a-workspace) for
placement, peer ranges and conflicting pins.

In a workspace, `setu agents` may be run from the root or from any member directory: it finds the
workspace root and writes the root's `AGENTS.md` **and** every member's `apps/<name>/AGENTS.md`.
`--check` checks all of them. The root brief covers the workspace commands, a member table (name,
port, `dependsOn`, devtool port), the broker and its URL variable, the members that serve gRPC, and
tells an agent to read the member's own `AGENTS.md` before working in it. Each member's brief is the
standalone brief for that member plus a pointer at the root file for workspace layout, ports and
transport.

Writing a workspace on POSIX, from its root or a member, checks every target's directory chain up to
`/`: each directory must belong to the invoking user or root and must not be a symlink, the same
ownership rule as git's `safe.directory`. Permission bits are not checked, so a directory you own
but others can write is trusted. `--check` writes nothing and skips the check; `--dry-run` applies
it. A failure exits `1`, names the directory and reason, writes nothing, and names a remedy for that
reason: `replace the link with the directory it points at` for a symlink,
`fix the workspace layout so every member path is a directory` for a non-directory, and
`run setu agents in a workspace you own` for a directory owned by another user or one whose
ownership cannot be checked. It never falls back to standalone. This check is skipped when ownership
metadata or the invoking uid is unavailable (including Windows); it does not protect against another
process running as the same user. Missing directories pass ownership validation only when their
nearest existing ancestor and its chain pass; a missing member still exits `1` with
`<member>: not a project`, writing nothing. Standalone projects are unchecked.

A workspace member reached through a symlink is refused from inside the link too. When the shell's
logical working directory (`PWD`) is absolute and resolves to the same place as the physical working
directory, `setu agents` walks the logical ancestors; a manifest listing that logical path as a
member refuses in every mode, writes nothing, and says:

```text
<logical target> is a symlinked member of the workspace at <root>; Setu will not write through links
inside a workspace. Replace the link with the directory it points at, then run setu agents from <root>.
```

The logical path is used only to refuse; it never authorizes a write.

The same refusal covers `add`, `generate`, `sync`, `client`, `build` and `devtool enable`: each
exits 1, writing nothing, when the member is reached through a symbolic link. `setu check` at the
workspace root reports a linked member the same way, exits 1, and goes on checking the other
members. Run inside a member, the check walks both the shell's logical working directory and the
physical `--dir` target, so `..` cannot escape the logical workspace and reach a linked member
elsewhere. A link in an ancestor above the workspace moves both paths alike and is not refused. When
the shell exports no logical `PWD` and the command runs inside the link's target, there is no
logical chain to walk, so that case is not detected.

### Where cards come from

Every published library package ships a hand-written `AGENT_CARD.md` in its npm tarball, so a normal
install delivers one to `node_modules/@setu-ts/<pkg>/AGENT_CARD.md`. That path is what the brief
names for each installed package. In a workspace member it is the workspace root's copy —
`../../node_modules/@setu-ts/<pkg>/AGENT_CARD.md` — because every workspace toolchain the CLI
generates installs at the root.

After writing, the command checks each card it named and prints one advisory line per missing one:
`card not found: node_modules/@setu-ts/<pkg>/AGENT_CARD.md — run install` (prefixed with `../../` in
a workspace member). The exit status is unchanged by a plain run; `--check --strict` turns each of
these lines into a failure prefixed with the brief's path. When the project has no `node_modules`
directory at all and the manifest asks for Yarn Plug'n'Play or a Deno project without
`nodeModulesDir`, the warning names the setting instead —
`cards require node_modules — set nodeLinker: node-modules and run install`, or
`cards require node_modules — set "nodeModulesDir": "auto" and run install`. Cards are never copied
into the project; the fix is always to install.

A `CLAUDE.md` can include the same brief with `@AGENTS.md` rather than keeping a second copy.

### Scaffolding and `setu add`

`setu new --agents` runs the same writer on the new project after scaffolding (on a workspace, on
the new root), so a project can start with a brief. It is opt-in: `setu new` writes no brief by
default, and none of `setu add`, `setu generate` (including `generate custom`, `generate app` and
`generate library`), `setu sync` or `setu devtool enable` runs the command, because re-running it
silently would edit a file the developer may not have staged. After a successful `setu add`,
`generate`, `generate app` or `generate library`, a `setu sync` that rewrote a barrel, or a
successful `setu devtool enable`, the CLI prints one reminder when the project already has a
sectioned brief:

```
Run `npx @setu-ts/cli@<version> agents` to update AGENTS.md. Check freshness with `npx @setu-ts/cli@<version> agents --check`.
```

The command named is the project's pinned CLI invocation for its runtime: on Bun it is
`bunx @setu-ts/cli@<version>`, and on Deno it is `deno run -A --no-lock npm:@setu-ts/cli@<version>`.

Briefs tolerate formatter whitespace and distinguish starter-provided packages from packages to add.

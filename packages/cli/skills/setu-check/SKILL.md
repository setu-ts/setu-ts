---
name: setu-check
description: Map a `setu check` finding id (`setu.E001`…`setu.W013`) to its repair. Use it when `setu check`, a project's `check` script, or `setu check --json` reports a `setu.` id.
---

# Repairing `setu check` findings

`setu check` scans a project's CLI-owned wiring — the barrels under `src/`, `setu.config.ts`,
`src/modules/`, and the pages under `app/` — and reports everything it cannot vouch for. Each
finding prints one line, then indented fix lines the check has already shaped for the finding:

    error setu.E003: src/controllers/index.ts has barrel drift: unlisted src/controllers/admin.controller.ts; stale (none).
      Run `setu sync` to rewrite src/controllers/index.ts from src/controllers.

The first line is `<severity> <id>: <what the check saw>`; the id's letter is its default severity,
so `setu.E…` ids are errors and fail the run (exit 1) while `setu.W…` ids are warnings. With
`--strict`, a `setu.W…` finding is printed as `error` and fails the run too. The summary line counts
errors, warnings and silenced findings.

The first finding of each id in a run — of `setu check`, `setu build` or `setu sync` — also prints
two pointer lines — `Docs:`, the repair page on the site, and `Repair:`, this file installed at the
id's section:

      Docs: https://setu-ts.dev/packages/cli/check-repairs/#setue003
      Repair: node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue003

In a workspace member the `Repair:` path starts `../../node_modules/`. `setu check --json` carries
both pointers on every finding as data.

A finding you have decided to accept can be silenced in `.setu-ts/check.json` — a bare id, or
`{ "id": ..., "path": ... }` for one project-relative path — and silenced findings print nothing but
stay in the summary. An entry that matches no finding is reported as `setu.W004`; an invalid file is
`setu.E011` and silences nothing. `--no-silence` ignores the file entirely, and
`setu check --strict --no-silence --dir <path>` is the form a CI job runs on an unreviewed checkout.
Silence a finding you have read and accept — never to make a run green.

## Barrels and seams

Findings in the seam barrels — `src/controllers/`, `src/services/`, `src/jobs/` and their siblings —
which `setu sync` owns, and in the paths their scans read.

### setu.E001

Add the export the barrel imports to the named file — or rename an existing export to it — or delete
the file and run the schematic again.

What `setu check` saw:
`Skipped <path>: it does not export <missing>, so it cannot be listed in the generated barrel and nothing registers it.`
The file sits in a registering seam directory (for example `src/controllers/`), the barrel lists the
file by name, and the export that listing imports is absent — so the artifact is skipped and nothing
registers it.

When the file is a middleware under `src/middleware/` that is used on some routes or pages only
(`pagePolicies`), the finding adds one more line:
`A middleware used per route or per page (pagePolicies) belongs in src/policies/: run setu generate policy <name>.`
Follow it — create the policy with `setu generate policy <name>` and attach it where it applies.

Do not move the middleware out of `src/` to make the finding disappear: a middleware the project
does not contain is not checked, and the route it guarded is no longer guarded. Do not add a
`.setu-ts/check.json` silence to make a real finding pass.

### setu.E002

Rename the file so its name is a kebab-case identifier.

What `setu check` saw:
`Skipped <path>: its name is not a kebab-case identifier, so it cannot be listed in the barrel. Rename the file.`
Barrel entries come from the file names in the seam directory, and a name that is not kebab-case
cannot become an identifier, so the artifact is skipped and nothing registers it.

A kebab-case identifier is lowercase words joined by hyphens, such as `user-profile.controller.ts`.
Renaming is a project edit: update anything that imports the old path, then run `setu sync` so the
barrel lists the new name.

### setu.E003

Run `setu sync` to rewrite the barrel from the files in its directory.

What `setu check` saw, in one of two shapes. Drift:
`<barrel> has barrel drift: unlisted <names>; stale <names>.` followed by one
`imports <symbol> but never registers it; run setu sync` line per imported-but-unregistered symbol,
and a line naming the barrel to rewrite — an artifact in the directory that the barrel does not
list, or a listed one that is not there. Edit: when the file differs from what `setu sync` writes by
more than formatting, quotes or import order, `<barrel> differs from what setu sync writes:`
followed by each differing statement, `+` when it exists on disk only and `-` when it exists in the
render only.

`setu sync` owns these files: each seam family's `index.ts`, `src/modules/index.ts`, a module
`index.ts` that starts with the CLI's marker line, and a workspace member's
`src/transport/index.ts`. It compares them as parsed statements, so reordering imports, requoting
strings or reformatting is not drift — a removed, added or reordered statement is. An imported route
registrar must also be referenced outside its import line, in a module call or the flat barrel's
registrar array; without such a reference `setu sync` restores its registration.

Do not hand-edit a CLI-owned barrel to fix the report: the hand edit is itself this finding on the
next run. Hand the file back to `setu sync`.

### setu.E004

Restore the barrel to a regular, readable file under 1 MiB, then run `setu sync`.

What `setu check` saw: `Cannot check <barrel>: <reason>.` with the restore-and-sync line under it.
The reason names the refusal: the barrel is not a regular file (a directory, or a committed link,
which the check refuses without following), it is over the 1 MiB read limit, or its text cannot be
classified as imports and exports.

While the path stays refused, the scans leave the barrel exactly as it is rather than rewrite it
without knowing what it lists, so `setu sync` and `setu generate` hold it back and say so.

### setu.E005

Remove the hand registration so the barrel owns the artifact — or keep it and silence this finding
on purpose.

What `setu check` saw:
`Skipped <path>: <symbol> is already registered by hand in <wiredIn>, so listing it in the generated barrel would register it twice.`
with `Remove the manual registration to let the barrel own it, or leave it as it is.` under it. The
config, or the wiring file the finding names, mentions the symbol or uses a value import that the
module rule below matches, so the scan skips the artifact instead of letting both paths register it.
When only the module rule below matched, `<symbol>` is the artifact's first registered symbol, which
the config may never spell.

A name in a comment is not a registration: comment out a registration and the barrel lists the
artifact again. The rule excludes only mentions that never run: comments, static import
declarations, and these type positions, which TypeScript erases — type annotations, type arguments
and parameters, type aliases, interfaces, and the type operand of `as`, `satisfies` and `<T>`. Every
other mention counts: a use through an import alias, a namespace member, a shorthand property,
`typeof` in code, an `export … from`, a string and an object key, since a string or a key read back
through `Object.keys` can select the artifact from any object that holds it
(`registry['AuditPlugin']`). An identifier written with a unicode escape, or a string or template
text written with any escape, counts by its decoded value. A name the config computes at run time
(`p['Audit' + 'Plugin']`) is not seen by the name rule; the module rule below still counts it when
`p` is a namespace import of the artifact's file, or of a module that re-exports it. Rename a string
or a key that only mentions the artifact.

The module rule counts a value binding that reaches the artifact's own file as one of the artifact's
registered symbols (the names the barrel imports), as its default export, or as a namespace, under
any local name: a renamed or string-named import, a default import, or a namespace on any use
(`p[k]`, `Object.values(p)`). A binding counts as used when its local name appears outside comments,
import declarations and type positions, so a key, a property or a string with that name counts too.
The rule follows re-exports in other project files (`export { … } from`, `export * from`,
`export * as ns from`, and an imported binding exported again), so a renamed re-export counts, and a
namespace of a module that re-exports the artifact counts on any use. A helper or constant the
artifact file exports does not count when imported by name, so taking `embeddingDimensions` from a
plugin's file leaves the plugin in the barrel; a namespace import of that file does count, so import
the helper by name instead.

Only relative specifiers are followed, at most 8 re-export levels, 32 files, 4 MiB of source, 256
steps and 1,024 file lookups per scan. A bare or aliased specifier, a link outside the project, a
file the check cannot read, a re-export written as an assignment (`export const Y = AuditPlugin`),
or a chain past those limits adds nothing (each direct import of the config is still checked, unless
the direct imports alone spend the file lookups), and only the name rule applies: register such an
artifact under its name, or keep it out of the scanned folder. A config that loads a module with
`import()` is matched as text with its comments blanked, and there a static value import of the
artifact's names, its default export or a namespace counts, used or not. A config with a syntax
error is matched as raw text by the name rule alone; one that takes longer than 5 seconds to parse
is setu.E012, and this rule does not run.

When the file is a middleware under `src/middleware/` used per route or per page (`pagePolicies`),
the finding also prints
`A middleware used per route or per page (pagePolicies) belongs in src/policies/: run setu generate policy <name>.`
Move it with `setu generate policy <name>` and attach it where it applies.

Do not move the middleware out of `src/` to dodge this finding or setu.E001, and do not silence the
finding just to make the run green.

### setu.E013

Restore the named path — replace a link with the file or directory it points at, or put a regular
readable file there — so the scan can read it.

What `setu check` saw: one skip line per refused path, shaped by the reason:

- A link prints `Skipped <path>: it is a link, so it is not read.` in a seam walk, or
  `Skipped <path>: it is a link that does not resolve to a file inside the project, so it is not read.`
  for a module's own `index.ts` or `.module.ts`; both add
  `Replace the link with the file or directory it points at, or silence this finding in .setu-ts/check.json.`
- A path containing a backslash prints that it names a different file on each platform, so it is not
  read; rename it without the backslash.
- A module evidence path that is not a regular file prints
  `…whether it wires the module cannot be checked`; one that cannot be inspected prints the same
  about inspection.
- A refused directory prints `Skipped directory <path>: <why>.` — its path cannot be verified
  without following a link inside the project, it exceeds the scan limit of 8 subdirectories, or it
  cannot be read — and `setu sync` preserves its barrel until then.
- Anything else prints `Cannot read <path>: <reason>, so whether it is wired cannot be checked.` and
  holds every barrel rewrite until the file is a regular readable file under 1 MiB again.

The finding is reported the same way whatever a refused link points at — inside, outside or dangling
— so its text never says which. `setu sync` and `setu generate` hold back every barrel whose family
has a refused path, so fixing the named path unblocks the rewrite.

### setu.E015

Restore the file the import names, or point the import at a file inside `src/`; `setu sync` can
rewrite a barrel or a marker-line module index from the files present.

What `setu check` saw: `<path> imports <specifier>, which does not resolve to a file inside src/.`
with a remedy shaped by the file that holds the import:

- In `setu.config.ts`: restore the named file — `setu sync` writes a missing barrel while its family
  has files, unless a setu.E013 or setu.E004 printed beside it names a path it cannot read — or
  point the import at a file inside `src/`; sync never edits `setu.config.ts`.
- In a class-based `<name>.module.ts`: point it at a file inside `src/`; sync re-points only a
  controller or service that moved within the module, and none while a path in the module cannot be
  read or the new path has a quote, backslash or line break an import cannot carry.
- In a module `index.ts`: run `setu sync` to rewrite it from the files present if it starts with
  setu's CLI-owned marker line, or point it at a file inside `src/`; sync leaves it as it is while a
  path it depends on cannot be read, and the setu.E013 or setu.E004 printed beside it names that
  path.
- In another barrel: run `setu sync` to rewrite it from the files present, or point it at a file
  inside `src/`, with the same hold.

A specifier that climbs out of `src/` is reported without being looked up, so the finding never
probes a path outside the project.

### setu.E016

Rename one of the two files.

What `setu check` saw: `Two <family> files share a base name and would bind one symbol: <paths>.`
with `Rename one of them.` under it. A barrel derives one entry per base name, so two files with the
same name in one schematic family — a controller, a service, or a module's artifacts — would bind
one symbol twice.

The scan refuses rather than alias them: nothing is generated or synced until one file is renamed.

### setu.E021

Rename each named `.routes.ts` file to `.controller.ts`, then run `setu sync`.

What `setu check` saw:
`<barrel> registers <files>, and setu no longer lists `.routes.ts` files: rewriting it would drop its routes.`
CLI releases up to 0.10 gave function controllers that suffix. The routes still answer, because the
barrel on disk still imports them.

- Keep the file's `register<Name>Routes` export: the new file name maps to the same one.
- When the `.controller.ts` file exists too, move the routes into it and delete the `.routes.ts`
  file.
- Update anything else that imports the old path, a test for example.

Until then `setu sync` leaves that barrel as it is, and `setu generate` and `setu add view` refuse
to add to it.

### setu.W005

Rename the file — and its export, when named — to the `.controller.ts` name the finding prints.

`setu check` saw a file that plainly defines `register<Name>Routes` but is not a `.controller.ts`
file, so no barrel lists it. One registrar gets the file name its export matches
(``rename it to `orders-v2.controller.ts` ``, as the finding spells it), and the export rename too
when the registrar's name does not map back from that file — some all-capitals runs, such as `HTTP`,
cannot. Several registrars ask for a split into one `.controller.ts` file per registrar.

Only a registrar the file plainly defines counts: a function declaration, or a `const` holding a
function or arrow expression, exported where it is defined or by name — never a class, which the
barrel cannot call. A file that names another route file through any import is an aggregator and is
not reported.

## Feature modules

Findings in `src/modules/` — a module's recognition, its activation, and its class-based
declaration.

### setu.E007

Restore what the module is missing: the activation export the finding names, the class-based
`@Module` declaration, or the deleted CLI-owned `index.ts` with `setu sync`.

What `setu check` saw, by case:

- A deleted `index.ts`: `<path> is missing its CLI-owned index.ts; run setu sync to restore it.`
  When a file in the module cannot be read (setu.E013), the finding adds that `setu sync` holds the
  index back until that file is fixed, so fix the named path first.
- A missing activation export:
  `Skipped <path>: it is missing <missing>, so it cannot be listed in the MODULES or registerModules activation barrel.`
  with the line to add — the export with `@Module(...)` for a legacy module, as a plain export
  otherwise — or `setu sync` rewriting the index when it starts with setu's marker line.

A module whose recognition evidence is refused is setu.E013 instead, and the module stays listed
with its activation unknown. Functional evidence is the module's `index.ts`, a controller beside it,
a controller the walk below it finds, or a token beside it; class-based evidence is its `.module.ts`
or the controller and service beside it.

### setu.E008

Rename the module directory to a kebab-case identifier.

What `setu check` saw:
`Skipped <path>: its name is not a kebab-case identifier, so it cannot be listed in the activation barrel. Rename the directory.`
Modules live at `src/modules/<name>/`, and the activation barrel derives its entries from directory
names, so a name that is not kebab-case cannot be listed.

Rename by moving `src/modules/<old>/` to `src/modules/<new>/`, updating anything that imports the
old path, and running `setu sync`.

### setu.E009

Add the module to `src/modules/index.ts` — the two lines the finding prints: the import, then the
activation.

What `setu check` saw:
`Module "<name>" is not activated in src/modules/index.ts, so its routes are unreachable; add:`
followed by the import — from `./<name>/<name>.module.ts` for a class-based module, from
`./<name>/index.ts` for a functional one — and the activation: `<Symbol> in MODULES` for a
class-based module, `<symbol>(router, services);` for a functional one.

Both activation shapes read this barrel, so the edit is always here; adding a second wiring path
elsewhere would be the double registration setu.E005 and setu.E019 report.

### setu.E022

Delete the named module `index.ts` and run `setu sync` to write it again.

What `setu check` saw:
`<path> does not export <symbol>, which src/modules/index.ts imports from it.` The index was written
by a CLI release before 0.11, or by hand, and lacks the setu marker line, so `setu sync` does not
rewrite it. The application barrel would import a registrar that is not there, and the project would
not compile.

Before you delete it, look at what it exports: code that imported a controller or service from the
index imports the file that declares it instead.

Until then `setu sync` leaves `src/modules/index.ts` as it is, and `setu generate module` refuses.

### setu.E020

Add the class to the named `@Module({ providers })` or `@Module({ controllers })` array.

What `setu check` saw:
`<path>: <className> is not listed in @Module({ <property> }) in <moduleFile>; add it there.` The
decorated artifact exists and is exported, but the declaration does not list it, so the class is
instantiated by nothing.

The check reports only plain declarations: when the property is absent or not a plain list of
identifiers, when `@Module(…)` is not a top-level class's decorator or its argument is anything but
plain `name: value` properties, or when a listed name is anything but a top-level import from the
module's `*.service.ts` / `*.controller.ts` files or a class the module file declares at its top
level, nothing is reported — those shapes decide nothing rather than guess. Functional modules
register through their `index.ts` and are never reported.

## `setu.config.ts`

Findings in the application config itself — its wiring, its readability, and the plugins it
registers.

### setu.E006

Use the barrel in `setu.config.ts`: for a module barrel, call
`registerModules(app.router, app.services)`; for the other barrels, reference their exports outside
the import declarations.

What `setu check` saw: the first line ends with the barrel in parentheses — for example
`error setu.E006: setu.config.ts does not call registerModules; add: (src/modules/index.ts)` — and
the fix lines depend on the site:

- A missing `registerModules` call prints the two lines to add: the import of `registerModules` from
  the module barrel, then the call.
- A barrel imported but never used prints `setu.config.ts imports <symbols> but never uses it` —
  with `; it does not use <other> outside imports` when other imported symbols are also unused —
  ending in `; call registerModules(app.router, app.services)` for the `registerModules` site, or
  `; consume the barrel exports` otherwise.
- A jobs barrel prints
  `Pass the barrel to QueuePlugin: QueuePlugin({ processors: [...<symbols>] })`.
- A decorators site prints the `decorators: { <site>: [...<symbols>] }` line to merge into the
  starter's decorators arm when a starter composes the config, or
  `setu.config.ts does not reference <symbols>; add it to DecoratorPlugin:` otherwise.
- Any other barrel prints
  `setu.config.ts does not reference <symbols>; consume the barrel exports:`.

Every case ends with the import line to add. Wiring needs a value use outside import declarations:
importing a barrel alone does not wire it. A use under an import alias counts:
`import { registerModules as rm } …` then `rm(app.router, app.services)` wires the module barrel.

### setu.E012

Make the file the finding names a regular, readable file under 1 MiB that parses within 5 seconds.

What `setu check` saw: `Cannot read setu.config.ts: <reason>, so its wiring cannot be checked.` with
`Restore a regular, readable setu.config.ts under 1 MiB.` under it. The reason names the refusal: a
directory, a special file, a committed link (which the check refuses without following), over 1 MiB,
or no permission. A dangling link reads as absent, which is setu.W002 instead.

`Cannot read <path>: took longer than 5 seconds to parse.` can name `setu.config.ts` or another file
the check parses; a page or shared module gets setu.E018 instead. Deeply nested `<T>(…)` type
assertions cause it, and so do generic arrow functions nested in default values; split the
expression into named parts. Once such files have used 20 seconds, the rest are reported unread with
`the command’s 20-second parse timeout budget was exhausted`: repair the first ones and run the
check again.

While the config, or a file it imports, cannot be read, wiring findings are not checked, so the
findings a run reports beside it come from the scans that do not need the config. When
`setu.config.ts` takes too long to parse, the `AGENTS.md` section (setu.W008) is not checked either.

### setu.E019

Remove the hand registration and configure the plugin through the starter's named option instead.

What `setu check` saw:
``<symbol> is registered by hand at line <line>, and <starter> already registers it through its `<arm>` option; configure it there instead (a second registration is a "Duplicate plugin name" error at startup).``
The starter registers the plugin when the option is set — or always — so a second hand call
registers the same plugin name twice and fails at boot.

A second instance with its own `name`, and options or a registration the check cannot read, are not
reported. Set the option on the starter call and delete the standalone factory call.

### setu.W001

Rewrite the named construct so the config classifies — a dynamic `import()` becomes a static import,
a config that takes `createApp` from another module, or returns what that module built, composes the
application in `setu.config.ts` instead, and a refusal the check names is rewritten into plain
`name: value` wiring.

What `setu check` saw: one warning on `setu.config.ts`, either
`setu.config.ts has <reason> at line <line>; …` — when another module composes the application, it
also names the installed providers the check could not look at — or
``could not classify setu.config.ts at line <line> (`<reason>`); setu check cannot tell whether it registers <symbols>``.
The check cannot tell whether the config registers the named symbols, so it reports the warning
instead of guessing.

Constructs that stop classification include the guarded names (`Object`, `globalThis`, `eval`,
`Function`, `require` and their list-mates), a computed member access whose key is not a string or
number literal, any `import(`, an import from anything but a relative path or a `@setu-ts/*`
package, and a syntax error.

Another module composes the application when `setu.config.ts` re-exports `createApp`, exports an
imported function under that name or as the default, or returns the result of calling one; an import
from `@setu-ts/*` never counts. setu.E006 and setu.W006 are then not reported, because what this
file lacks may be there. setu.E019 is still reported for a plugin this file registers itself. A
default export alone also needs a named one: the commands that load the project read only
`createApp`.

`Object` stops classification wherever it appears in code, `Object.freeze({ … })` included:
reflection can change what an object holds without the source showing it, so the check does not try
to tell the safe calls apart. Write the value as a literal, `{ … } as const`; the warning names this
rewrite when `Object` was the stop. A key or member named `Object` (`{ Object: 1 }`, `x.Object`)
stops it too, and needs renaming.

Do not silence setu.W001 to make the run pass: an unclassifiable config hides every wiring finding
behind it, and a CI run with `--strict --no-silence` fails on it regardless.

### setu.W002

Create `setu.config.ts` that imports and consumes the named barrels.

What `setu check` saw: `No setu.config.ts; cannot check wiring for <barrels>.` with
`Import and consume these barrels in your application wiring.` under it. The project has CLI-owned
barrels but no config, so no wiring can be checked; the barrels the warning names are the ones the
run would have checked.

### setu.W003

Change the call to `registerGeneratedRoutes(app.router, app.services)`.

What `setu check` saw:
`setu.config.ts calls registerGeneratedRoutes(app.router) without the service registry.` followed by
the notice that generated artifacts which resolve a capability — an SSE controller does — receive
`undefined` and throw at startup. The registry parameter is optional precisely so such a project
keeps compiling, which is why nothing else reports it.

### setu.W006

Register the plugin in `setu.config.ts`, or set the starter's named arm — and silence this finding
only when a package outside `src/` registers it.

What `setu check` saw, by case:

- No call: `Installed @setu-ts/<pkg> has no <symbol> call in setu.config.ts.` with
  `Add <symbol>({ … }) in that config factory. If a package outside src/ registers it, silence setu.W006 in .setu-ts/check.json.`
- A gated arm left unset:
  ``Installed @setu-ts/<pkg> is not composed: <starter> registers <symbol> only when its `<arm>` option is set, and setu.config.ts does not set it.``
  — set the arm in the starter's options.
- A discarded call: `<symbol> is called but its result is never used (line <line>)` — a bare
  `ViewPlugin();` or a `const` nothing reads registers nothing; use the returned plugin.

The warning covers installed providers: zero-config ones, and those whose registration `setu add`
prints (the database's Drizzle and Prisma arms, vector store, session and others); `auth-plugin` is
exempt, its helpers work without the plugin, and `cloudflare-plugin` is reported only when the
config imports `CloudflarePlugin`. A call in another file under `src/` that imports the package
counts, except in the `src/modules/account/add-user.ts` that `setu add auth --sign-in` writes. A
workspace member's transport module counts for `GrpcPlugin`, and a Workers config is not asked for a
plugin `setu add` refuses there, nor for `MessagingPlugin` when its `CloudflarePlugin` call already
carries the messaging arm.

### setu.W011

Replace the plugin with the `CloudflarePlugin` option or the Worker export the finding names.

What `setu check` saw: `<symbol> (line <line>) cannot work on Cloudflare Workers: <reason>.` with
`Use <replacement>.` under it. A Worker keeps no memory between isolates, has no disk and no
long-lived timer, and holds no Redis or broker connection, so the plugin starts and then loses its
work.

### setu.W012

Move the gateway to an `.ingress.ts` file of its own, or list the class in
`DecoratorPlugin({ ingress: [...] })`.

What `setu check` saw:
`<path>:<line> declares the gateway <class>, and no other file names it, so it is never served.` The
generated ingress list takes one class per file, so a second `@Gateway` in the same file is not in
it. `setu generate ws-route <name>` writes such a file.

### setu.W013

Export the table the repository name stands for from `src/database/schema.ts`, add it under that
name to the table map when the map is written by hand, and run db:generate and db:migrate to apply
it, or fix the spelling of the name in the call. If the call is deliberate, silence setu.W013 in
`.setu-ts/check.json`.

What `setu check` saw:
`<path>:<line> asks for the repository <name>, and the Drizzle table map has no such entry.` with
`Known names: …` or `src/database/schema.ts exports: …` under it, and `Did you mean …?` when one is
near. The map is read from one registration of type `'drizzle'` that sets no `name` and whose tables
the check can read whole: an object literal in `setu.config.ts`, or the generated
`databaseOptions()` of `src/database/client.ts`. A map the check cannot read whole is never reported
against.

### setu.W009

Make the changes the finding prints in the member's `setu.config.ts`.

What `setu check` saw: a workspace member whose configuration does not import the modules the CLI
writes for it. `setu adopt` leaves the configuration alone and prints these lines once; a member
made before 0.12 lacks them too, so run `setu sync` first if `src/transport/index.ts` is missing.

- Without the transport lines, `setu workspace broker` can refuse for the whole workspace, and
  `setu workspace rpc` for this member and any member it calls.
- An empty static service map means this member finds no other member. Do what the comment beside
  that line says: replace the `ServiceDiscoveryPlugin` call, or, in a full-stack member, remove it
  and give the starter its `serviceDiscovery` option. Never keep both: a second registration stops
  the application at startup.
- The printed calls stand for calls you already have. Merge each into the existing one and keep its
  other options.

A comment line that says to keep a capability's own options means the transport module would not
give that call what it has: another backend, another connection, or a registration the CLI cannot
read. Leave that call as it is. A change of RPC style then passes it over, and a change of broker
leaves a queue on another backend or connection where it is. A change of broker still refuses while
the messaging call keeps its own options, or while the CLI cannot read the queue's registration.

## Pages under `app/`

Findings in the pages the browser bundle is built from, and the shared modules they reach.

### setu.E017

Change the page's import to `import type`, a `*.token.ts` token module, or a data module under
`src/shared/`, and reach the service with `getService(context, TOKEN)`.

What `setu check` saw:
`<path>:<line> imports <specifier> <why>, which would carry kernel code into the browser bundle.` —
by value, with inline `type` bindings only, with `export *`, with a dynamic `import()`, or through
an `import.meta.glob` pattern. The fix line depends on the why:

- Inline `type` bindings:
  ``Write `import type { … }`: braces of `type` bindings still leave a side-effect import.``
- Every other why:
  ``A page imports kernel code only as `import type`, a `*.token.ts` module, or a data module under src/shared/; reach the service with getService(context, TOKEN).``

A module under `src/shared/` that a page reaches may import only other `src/shared/` modules, types,
npm packages that are not Node builtins, and `@setu-ts/localization-plugin/format`; when it imports
anything else, the finding names the page whose import reaches it:
`<path>:<line> imports <specifier> <why>; <via> reaches this shared module, so it would enter the browser bundle.`
A shared import that resolves to no file prints only the import line, with no fix line.

### setu.E018

Fix what makes the page or shared module unreadable — a parse error, a parse longer than 5 seconds,
the size or depth limits, or a link leaving `app/` or `src/shared/` — or silence this finding when
the layout is deliberate.

What `setu check` saw:
`Cannot read the imports of <path>, so whether it imports kernel code by value cannot be checked.`
followed by the refusal list: over 1 MiB, cannot be parsed or read, past 32 directory levels or 4096
directories, reached through a symlink leaving `app/`, or an `app/` that resolves outside the
project (or a project whose real path cannot be resolved); for a shared module, past the 512th,
placed outside `src/shared/` by a symlink, deeper than 32 directories below it, or a `src/shared/`
that resolves outside the project. For a slow file it is
`Cannot read <path>: took longer than 5 seconds to parse.`; see setu.E012 for what causes it.

Until it is readable, the page's kernel imports are unchecked, so the scan reports this instead of
guessing.

### setu.W007

Move the call out of the page — write through its action, read through its loader — and silence
setu.W007 only for a page that calls an API it also publishes on purpose.

What `setu check` saw: `<path>:<line> fetches <target>, the application's own API.` with
``A page writes through its action and reads through its loader; `/api` routes are for callers outside the app. If this page calls an API it also publishes on purpose, silence setu.W007 in .setu-ts/check.json.``
The fetch is a string or template literal starting `/api/` — bare, or through `window`, `globalThis`
or `self` — in a module under `app/`, except `.server` files and `.server/` directories.

The deliberate case silences per page: `{ "id": "setu.W007", "path": "<the page's path>" }`.

### setu.W010

Move the file into `app/routes/_app/` or `app/routes/_auth/`, or name it in `app/routes.ts`. A
component that is not a page belongs outside `app/routes/`.

What `setu check` saw: `<path> is not read by app/routes.ts, so it never becomes a route.`
`app/routes.ts` reads only the folders its `flatRoutes` calls name, so a file directly in
`app/routes/` or in a folder below it that no `flatRoutes` call covers and that no route helper
names is ignored. Nothing is reported when the answer is not certain: a `flatRoutes` call without a
literal `rootDirectory`, a route helper or route object with a computed file, a call or an import
this check does not know (routes kept in another file, `relative()`), a syntax error, a missing
file, or a symbolic link. Type declarations, `.test`, `.spec`, `.server` and `.client` files, and
files in `.server/` and `.client/` folders, are left out, and so is a module that exports no
default, loader, action or middleware, server or client, by name (`export *` is not followed).

## Project layout

Findings about where artifacts live, checked before the barrels are.

### setu.E010

Move the files under `src/routes/` into `src/controllers/`, delete `src/routes/`, and point
`setu.config.ts` at `./src/controllers/index.ts`.

What `setu check` saw: `src/routes/ still holds <n> file(s): <files>.` followed by the notice that
`src/routes/` was merged into `src/controllers/`, so until the files move,
`src/controllers/index.ts` is imported by nothing and everything generated into it is unreachable. A
`src/routes` that a link places outside the project is not listed.

Until the move, `setu generate route` writes into `src/controllers/` while the config still wires
`src/routes/` — the route is reported as created and unreachable, which is the failure this finding
exists to report.

### setu.E014

Move the named controllers and services into a module, then run `setu sync`.

What `setu check` saw:
`This project has modules and also keeps controllers or services outside them: <files>.` with the
one-place line under it — move them into a module, then run `setu sync`. The project has
`src/modules/` and also artifacts directly under `src/controllers/` or `src/services/`, and the two
layouts cannot be checked together.

`setu g module --adopt-controllers` moves existing controllers into a module; otherwise move the
files, update their imports, and let `setu sync` rewrite the barrels from the files present.

## Checks and silencing

Findings about `.setu-ts/check.json`, the file that silences accepted findings.

### setu.E011

Fix or remove the invalid entry in `.setu-ts/check.json`.

What `setu check` saw: `Invalid <path>: <entry>. Nothing was silenced.` The file is read for a
`silence` list; bad JSON, a key other than `silence`, an unknown id, an id that cannot itself be
silenced (setu.E011 or setu.W004), or a malformed path refuses the whole file, and the run silences
nothing — so a typo cannot switch the gate off.

Each entry is a bare id, or an object `{ "id": ..., "path": ... }` with a project-relative path that
is not absolute, holds no backslash, and climbs with no `..`, `.` or empty segment. The finding
cannot be silenced; fix the file and rerun.

### setu.W004

Remove the stale entry from `.setu-ts/check.json`.

What `setu check` saw: `Silence entry <entry> matched no finding.` with
`Remove the stale entry from .setu-ts/check.json.` under it. An entry whose id — and path, for the
object form — matched no finding this run is reported rather than ignored, so a silence file cannot
outlive the findings it hides.

The finding cannot be silenced. After the fix that made the finding disappear, removing the entry is
the cleanup; keep it only when the finding is expected to come back.

## Agent brief

The brief `setu agents` renders into a project's `AGENTS.md`.

### setu.W008

Run `setu agents` to rewrite the brief.

What `setu check` saw:
`<path> holds a stale setu agents section; this CLI renders different content.` with
``Run `setu agents` to rewrite it.`` under it. An `AGENTS.md` holds a rendered brief whose content
differs from what the installed CLI renders — the rules, commands or starter arms moved. A
difference only in the heading's version stamp passes.

The brief is checked only when its markers are present; a workspace root's own brief only when the
run targets the root. Hand-edits inside the markers are overwritten by the rewrite: edit what the
brief is rendered from, not the brief.

# CLI: Generating code and modules

`setu generate` (`setu g`) writes code that is already wired into a registration site: a controller,
a service, a job, an event handler, a whole domain module. This page covers the schematics first,
then how modules and controllers are laid out.

## Generating code

```bash
setu generate service billing
setu g service billing            # alias
setu g service billing --dry-run  # print the plan, write nothing
```

`--dry-run` reports what the real run writes: each line is classified from the bytes the run would
write (`would create`, `would update`, or `unchanged` for a byte-identical file), and a plan with a
collision, or a target the real run refuses because a link takes it out of the project, prints only
its refusal lines and exits 1, as the real run does (`setu build --dry-run` lists its outputs
without that check). To format those bytes, a dry run loads the project's own Prettier config as the
real run does (see [the wiring check](cli-check.md#wiring-check-setu-check-and-setu-sync) for which
configuration), so run it only in a project you would also run the real command in.

Any casing of the name produces identical output: `setu g controller user-profile` and
`setu g controller UserProfile` emit the same file.

There are eighteen built-in schematics. Every one except `guard`, `policy`, `migration`, `schema`
and — in a functional project — `service`, and `job` without `queue-plugin` (with it, a job lands in
`src/jobs/index.ts`), lands in a barrel the generated `setu.config.ts` already imports, so a
generated artifact reaches its registration site with **no edit to a file you own**:

| Schematic          | Requires                                            | Emits into                                                                                         | Reaches                                                                                                                                         |
| ------------------ | --------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `module`           | —                                                   | `src/modules/<name>/` (no file in the controllers folder)                                          | `DecoratorPlugin({ modules })` (class mode), or `registerModules(app.router, app.services)` from `src/modules/index.ts` (functional mode)       |
| `controller`       | —                                                   | `src/controllers/`                                                                                 | `DecoratorPlugin({ controllers })` (class mode), or a `register…Routes(router)` call                                                            |
| `service`          | —                                                   | `src/services/`                                                                                    | `DecoratorPlugin({ services })`, when installed                                                                                                 |
| `route`            | —                                                   | `src/controllers/`; `src/modules/<module>/` with `--module`                                        | A `register…Routes(router)` call in `createApp()`, or the module's `index.ts` (functional mode)                                                 |
| `schema`           | `validation-plugin`                                 | `src/shared/schemas/<name>.schemas.ts`; `src/modules/<module>/` with `--module`                    | Nothing — the feature that uses it imports it                                                                                                   |
| `middleware`       | —                                                   | `src/middleware/`                                                                                  | The global middleware pipeline                                                                                                                  |
| `plugin`           | —                                                   | `src/plugins/`                                                                                     | The `plugins: [...]` array                                                                                                                      |
| `health-indicator` | `health-plugin`                                     | `src/health/`                                                                                      | `HealthPlugin({ indicators })` → `GET /health`                                                                                                  |
| `metric`           | `metrics-plugin`                                    | `src/metrics/`                                                                                     | `MetricsPlugin({ customMetrics })` → `/metrics`                                                                                                 |
| `command-handler`  | `cqrs-plugin`                                       | `src/cqrs/<name>.command-handler.ts`; class-based: `src/ingress/<name>-command-handler.ingress.ts` | `CqrsPlugin({ commandHandlers })`, or `DecoratorPlugin({ ingress })` in class mode                                                              |
| `query-handler`    | `cqrs-plugin`                                       | `src/cqrs/<name>.query-handler.ts`; class-based: `src/ingress/<name>-query-handler.ingress.ts`     | `CqrsPlugin({ queryHandlers })`, or `DecoratorPlugin({ ingress })` in class mode                                                                |
| `event-handler`    | `events-plugin`                                     | `src/events/<name>.event-handler.ts`; class-based: `src/ingress/<name>-event-handler.ingress.ts`   | `EventsPlugin({ handlers })`, or `DecoratorPlugin({ ingress })` in class mode                                                                   |
| `guard`            | `auth-plugin`                                       | `src/guards/`                                                                                      | Nothing — attach it per route                                                                                                                   |
| `policy`           | —                                                   | `src/policies/`                                                                                    | Nothing — attach it per route or through `pagePolicies`                                                                                         |
| `job`              | `queue-plugin` (class mode or queue-owning starter) | `src/jobs/<name>.job.ts`; class-based: `src/ingress/<name>-job.ingress.ts`                         | Functional + queue: `QueuePlugin({ processors: [...QUEUE_PROCESSORS] })`; standalone without queue; class-based: `DecoratorPlugin({ ingress })` |
| `migration`        | `database-plugin`, `common`                         | `src/migrations/<timestamp>-<name>.ts`                                                             | Nothing — no framework code reads migrations                                                                                                    |
| `ws-route`         | `websocket-plugin`                                  | `src/plugins/<name>.plugin.ts`; class-based: `src/ingress/<name>-ws-route.ingress.ts`              | The `plugins: [...]` array, or `DecoratorPlugin({ ingress })` in class mode                                                                     |
| `sse`              | `sse-plugin`                                        | `src/controllers/`                                                                                 | A `register…Routes(router)` call, or `DecoratorPlugin({ controllers })` in class mode                                                           |

In a full-stack project, first run `setu add events`, `setu add cqrs` or `setu add queue` for the
corresponding handler generator. The command imports the managed barrel and wires the starter's
`events: { handlers: EVENT_HANDLERS }`,
`cqrs: { commandHandlers: COMMAND_HANDLERS, queryHandlers: QUERY_HANDLERS }` or
`queue: { processors: [...QUEUE_PROCESSORS] }` arm when the generated callback can be safely edited.
A barrel `add` writes into an existing project is rendered from the artifacts already on disk — the
same scan `setu check` compares every barrel against — so `add queue` over a project that has
already run `g job` lists that job's processor, and a following `setu check` stays clean.
`setu add health` and `setu add metrics` wire their generated barrels the same way
(`health: { indicators: [...HEALTH_INDICATORS] }`,
`metrics: { customMetrics: [...CUSTOM_METRICS] }`), and an opt-in arm that takes no settings is set
to `{}` (`setu add sse` writes `realtime: { sse: {} }`; likewise `websocket` and
`realtime-backplane`). For every other arm the note says which kind it is: "already registers this
plugin with its defaults" for an arm that is always on, or "registers this plugin only once its …
arm is set" for one, such as `auth`, that needs values only you can supply. An arm already present
is left as it is. Existing queue transport options are retained, and `add queue --queue redis`
merges with the processor arm in either add order. Uncertain edits retain the existing configuration
and print guidance. The starter owns these plugins; use its arm instead of registering a second
instance. For an arm the starter registers only when set, `setu add` prints its shape, for example
`Its arm: graphql: { typeDefs: '<your-schema>', resolvers: {} }`. On full-stack the `static` arm
carries `urlPrefix: '/files'`, because React Router already serves `GET /*`. When a `realtime` arm
already exists, a second realtime package is printed as the entry to add inside it. A job in a
starter that owns the queue requires `setu add queue` first; otherwise generation refuses before
writing and explains that the starter already runs the queue. Functional jobs outside a queue-owning
starter remain ungated.

In a full-stack project, `setu g module <name>` writes a request-bound module: `<name>.token.ts`
(`requestServiceToken`), a service factory taking the request context, the entry points chosen
below, generated tests that drive each of them with a session and its CSRF token, and a managed
`index.ts` that registers the service with `requestService`. The `/api/<name>` routes resolve the
service with `resolveRequestService`. The module's own `<name>.test.ts` drives that service through
`createTestContext()` and boots no application. The project's other in-process tests (`npm test`)
build the application through `test/support/app.ts`, which `setu new` and `g module` write when
absent — the one place to add `without`/`overrides` when a backend must stay out of those tests. The
`*.e2e.test.ts` files boot the real application through `test/support/server.ts` instead, so a
backend test that connects stays connected there. Choose the module's entry points:

| Command                             | Generated entry points                           |
| ----------------------------------- | ------------------------------------------------ |
| `setu g module <name>`              | `/api/<name>` controller, no page                |
| `setu g module <name> --page`       | Page loader, action and CSRF form, no controller |
| `setu g module <name> --page --api` | Both page and API controller                     |

The page at `app/routes/_app/<name>._index.tsx` is guarded by `requireUser`. Its loader reads with
`getService`; its action calls the service's `parse` and `create`, redirects on success and renders
a validation message otherwise. The API uses the same parser, which trims the name. Use
`pagePolicies` with the literal route id `routes/_app/<name>._index` and `on: 'action'` for action
guards. The page's e2e test signs in through `test/support/sign-in.ts`: the application owns that
file, and `setu` writes it once and never overwrites it, so change it when the app replaces the
placeholder sign-in. `setu` refuses to overwrite a `test/support/pages.ts` or `session.ts` that does
not start with its `Regenerated by setu` line. Every `/api/<name>` route the command writes is
behind sign-in: it writes a `requireSignedIn` kernel middleware to `src/shared/require-signed-in.ts`
— create-only, like the sign-in step — and lists it on each route, so an anonymous GET, or an unsafe
request from a session that has not signed in (even with its CSRF token), answers a Problem Details
401 before the handler runs, and a signed-in session passes; a client outside the browser signs in;
a bearer-token client needs a bearer check added to `requireSignedIn`. `--api` requires `--page`;
both are refused outside functional full-stack generation. Existing modules are untouched. A page
may import kernel code only as `import type`, from a `*.token.ts` module through `~kernel/*`, or
from a data module under `src/shared/` (a message catalogue both sides need); `setu check` refuses
any other value import (`setu.E017`) outside React Router `.server` modules, including an
`import.meta.glob` that reaches `src/`, and checks what a `src/shared/` module itself imports (other
`src/shared/` modules, `.json` files under `src/shared/`, types, npm packages that are not Node
builtins, and `@setu-ts/localization-plugin/format`); a refused or missing import is reported once
per shared module that makes it, at most 100 findings per module. The check reads only the imports a
page makes itself: a file outside `app/` that re-exports kernel code is not followed.

The generated e2e tests use `signedInSession()` and `anonymousSession()` from
`test/support/session.ts`.

In projects with `react-router-plugin`, `g route`, `g controller` and `g module` refuse kernel
routes that would shadow an existing page, with its file named. Run `setu g module orders` for
`/api/orders`, then `setu g route summary --module orders` for `/api/orders/summary`. The check runs
the installed `react-router routes --json` in the project with a 15-second deadline. In a workspace
it searches from the member up to the workspace root for the first installed binary; outside a
workspace it searches only the project directory; if it cannot run, generation continues with a
notice and the paths to check manually. `setu check` does not run React Router, so a page added
after the route is not detected. On a shared path, the kernel route answers document requests.

For example, `setu g route products` conflicts with the scaffold's `/products` page. The check
executes the project's route configuration.

`guard`, `policy`, `migration` and `schema` are unwired deliberately, not by omission. A `policy` is
a pass-through middleware for one page (`pagePolicies`) or one route's `middleware` list; a global
one is `setu generate middleware`. A `guard` answers `401` when `ctx.request.user` is absent, so
registering it globally would 401 `/health`, `/metrics` and `/` — turning a generated file into an
outage; its positions are per route (`@UseGuards`, a route's `middleware` list). With `QueuePlugin`
installed, a functional `job` exports a processor factory through `src/jobs/index.ts`, consumed by
`QueuePlugin({ processors: [...QUEUE_PROCESSORS] })`. Without queue the same file still exports the
factory beside a standalone `run<Name>Job` function, so installing queue later wires it unchanged.
Class-based jobs require queue and use the ingress barrel. Nothing in the framework reads migration
files at all. `setu g migration <name>` refuses a name an existing migration already uses (the part
after the timestamp), writing nothing, so two migrations never share one name. A functional
`service` is a plain exported function, which has no registration site; `src/services/index.ts`
re-exports it for convenience and registers nothing. A `schema` file has no registration site
either: it is the shapes file a feature imports —
[Controllers and domain modules](#controllers-and-domain-modules) says where shapes live and what
`--module` does with them.

`--module <name>` is the feature-scoped form of the five schematics a feature owns — `controller`,
`route`, `service`, `sse` and `schema`: it places the file inside the named module rather than the
top-level folder, and every other schematic refuses the flag because it is app-wide. Once a project
has modules the first four require it. A function controller is registered by regenerating the
module's CLI-owned `index.ts`; in a class-based module a class controller or service is added to the
`controllers` or `providers` array of `<module>.module.ts` when that array is a plain literal, and
otherwise the line to add is printed. A functional `service` or a `schema` is a file for the
module's own code to import and registers nothing. See
[`--module`: place a file inside a feature](#--module-place-a-file-inside-a-feature).

A schematic gated on a plugin refuses rather than emitting source whose own import cannot resolve,
and names the `setu add` command that adds it:

`generate` learns which `@setu-ts` packages are installed from the target project's `deno.json`
`imports`, falling back to `package.json` `dependencies` + `devDependencies` (the runtime it
generates for is a separate check). It never imports or boots your project, and
`setu generate --help` lists only what is available there. `g` is an alias of `generate`, and `n` of
`new`.

```
The "guard" schematic requires @setu-ts/auth-plugin, which is not installed in /path/to/app.
Run `setu add auth`, then this command again.
```

For generated projects in either style, `setu add` registers the 21 safe zero-configuration
providers' defaults for validation, worker-pool, secrets, storage, audit, mail, resilience, view,
idempotency, cqrs, events, messaging, queue, scheduler, websocket, cache, health, metrics, openapi,
sse and realtime-backplane above the emitted development-plugin anchor. In a functional project,
`events`, `cqrs`, `health` and `metrics` are registered with the generated-artifact barrel they
consume, for example `EventsPlugin({ handlers: EVENT_HANDLERS })`, and an empty barrel is created
when absent, so a handler a later `setu generate` writes is live. Class-based projects keep the bare
call; their handlers arrive through the ingress barrel. Other shapes receive registration guidance.
Starter compositions receive their named option arm and a link to the starter README; configure that
arm rather than registering the same plugin twice.

`setu add vector-store` installs `@setu-ts/vector-store-plugin` and prints a registration with one
`documents` collection, using the memory adapter by default. With `--adapter qdrant` or `pgvector`
it also writes `src/vector-store.ts`, which builds the client, plus the connection variable, a
Compose service and the README's local-services section, and prints
`VectorStorePlugin({ adapter: vectorStoreAdapter(), … })`. It never inserts the call, because the
collections are the application's. See [Retrieval (vector search)](./retrieval.md).

Class-based `generate job` requires queue; a functional job file exports the same
`create<Name>JobProcessor(services)` factory whether or not queue-plugin is installed, so
`setu add queue` wires the existing file with no migration. On a runtime queue-plugin cannot run
(Cloudflare Workers), `g job` prints that restriction instead of an `add queue` command that would
refuse. `g job --fields name:type,…` lists those fields in the job's payload interface instead of
the default `id` (same grammar as `g module --fields`). `g event-handler --fields name:type,…` does
the same for the event's payload interface. Generated guards use `requirePermission` from
auth-plugin. The permission is evaluated by the authorization service `AuthPlugin` registers only
when given an `rbac` option, which is why `setu add auth` writes
`AuthPlugin({ jwt: {}, rbac: { roles: {} } })` (it prints the call instead unless the dotenv file
holds a single `JWT_SECRET` assignment it can measure at 32 bytes or more); without it, every
authenticated request to a guarded route answers `501` and the handler never runs. With `jwt: {}`,
`JWT_SECRET` is resolved from a secrets provider, then configuration, then the environment, and a
value shorter than 32 bytes is refused.

`setu add auth` and `setu add session` write a random 64-hex `JWT_SECRET` or `SESSION_SECRET` into
the project's env file, append that file to `.gitignore` (printing a `git rm --cached` hint when it
was already there), and append a custom env path to an existing `.dockerignore`. For a project at or
under `apps/<name>`, a `setu.workspace.json` above it that cannot be read or is invalid refuses the
command (exit 1, nothing written) rather than treating it as a standalone project; a project
elsewhere under that manifest keeps the standalone behaviour.

`setu add auth --signed-values` also plans `SIGNING_SECRET` through the same writer, beside
`JWT_SECRET` and never equal to it (a generated one is drawn again while it matches). It is a plain
flag: the help shows no value, and `--signed-values=yes` is refused with exit 2 naming the flag. The
written call gains `signedValues: {}` only when the env file holds both secrets at the 32-byte floor
the plugin refuses below — a value already holding a comma-separated rotation is measured entry by
entry, and a bad entry stops it by position, never by value — otherwise the call is written or
printed exactly as it always was, with one line naming the variable that stopped it. Into a
configured `AuthPlugin({ … })` call the option merges beside the developer's own keys, and a re-run
adds it once and never twice; a call that already sets `signedValues` is left as it is, with nothing
printed; a call the merge cannot reach — a bare call, or a call written with a trailing `as` — is
told why, and the key to add: an existing call or a starter's readable `auth` arm is told to add
`signedValues: {}` inside it, never given a whole replacement value that would drop its other keys.
A direct `AuthPlugin` or `SessionPlugin` call beside a starter — a renamed import included — is the
registration, and the starter's arm is never named: a plain first `setu add auth` or
`setu add session` says so in one line, or that it could not be confirmed, and a plain re-run says
nothing about it; a run with `--signed-values` or `--remember` prints its own line on every run
instead. The CLI reads a registration only when it is written directly and inline: the starter's
`auth` arm, an element of a `plugins: [ … ]` list, or the argument of `app.register( … )`. A call
reached through a helper, a variable or `const` binding, a spread or a factory, or with a computed
key, beside more than one registration, or in a configuration that cannot be parsed, is not read:
the configuration is left as it is, and one line says
`Could not confirm signedValues in setu.config.ts; check the AuthPlugin registration.` A starter
`auth` arm the CLI can read keeps the arm wording. Starter options or an arm the CLI cannot read,
with no `AuthPlugin` call written, keep the plain arm guidance, and a `--signed-values` run also
prints the could-not-confirm line, never an arm value carrying `signedValues`. With no registration
at all, every run — a re-run included — names the starter's `auth` arm or the call to add, with
`signedValues: {}` in it, the sign-in recipe's arm too. `accounts` is never generated: every
`setu add auth` prints the
[password-reset and email-verification](https://setu-ts.dev/packages/auth-plugin/#password-reset-and-email-verification)
recipe, because the directory is the application's user table.

`setu add session --remember <seconds>` writes `SessionPlugin({ rememberMaxAge: <seconds> })`: a
positive whole number of seconds, refused with exit 2 otherwise, and refused with exit 1 before any
write when it is shorter than the session's own `maxAge` (7200 unless the call or a starter's
`session` arm sets one), naming both numbers. A `maxAge` the CLI cannot read — an expression, a
constant, or a registration the direct-only rule above leaves unconfirmed — is not refused: the run
prints "Could not confirm maxAge", because SessionPlugin checks the pair at boot. A readable
registration that already calls `SessionPlugin` keeps its own `rememberMaxAge`: one at the requested
lifetime gets no line, a different value or one the CLI cannot read as a number is named and left,
and the property to add is named only when the key is absent. The same direct-only rule as for
`--signed-values` decides what is read: a registration behind a helper, a binding, a spread or a
factory, beside more than one registration, or in a configuration that cannot be parsed is not
written to, and one line says
`Could not confirm rememberMaxAge in setu.config.ts; check the SessionPlugin registration, and if it does not set rememberMaxAge, add: rememberMaxAge: <seconds>.`
A starter `session` arm the CLI can read is told, inside the arm, to add `rememberMaxAge: <seconds>`
(or that it is already set); an arm written as `undefined`, `null` or `false` counts as not set; one
it cannot read gets the could-not-confirm line. Every printed registration — on Workers, without a
configuration, or beside a starter arm — carries the lifetime too. Both flags are offered by the
interactive prompt — `--signed-values` as yes/no, `--remember` as `unset` plus the presets of one,
seven and thirty days at or above a `maxAge` it can read (all three otherwise; with a `maxAge` above
thirty days none qualifies and the question is not asked, so pass `--remember`) — and `--yes` takes
their defaults (no, unset) without asking.

`new --devtool`, `app --devtool` and `devtool enable` write the CLI-managed
`src/devtool/diagnostics.ts` policy. `add` refreshes it only when it already exists. Recognized
plugin calls receive source options only when the factory receives its devtool argument; production
defaults remain disabled. Discovery copies artifact names and env-example key names, never values.
Empty job/operation/role/permission maps approve no observations. This module is regenerated:
application-specific policies belong in application-owned configuration.

Unknown source shapes receive manual guidance, including the `DEVTOOL_SOURCES` import and the
`sources` declaration those lines read.

Dependency additions preserve existing key order. Deno projects update imports only, including
full-stack projects with a frontend package.json; Node, Bun and Workers update every manifest they
carry.

### Managed barrels

A decorator barrel is a registration list. When `setu.config.ts` does not reference its export,
`setu generate` prints the exact line to add — inline `DecoratorPlugin({ <key>: [...<EXPORT>] })`,
or the `decorators: { <key>: [...<EXPORT>] }` arm of the starter that composes the application. A
mention in a comment or a string does not count as wired.

Each family's barrel is **managed**: the CLI owns it and rewrites it on every generate, which is the
one exemption from the refusal that protects an existing file. Two consequences:

- A barrel admits a file only when that file actually exports every symbol the barrel will import.
  An artifact that does not is **skipped and reported**, never silently unwired.
- Two artifacts that would claim the same DI token or the same `METHOD /path` are refused before
  anything is written, naming the conflict. `DecoratorPlugin.registerService` is first-wins on a
  token and the kernel's route map overwrites on a duplicate, so the second artifact would otherwise
  be silently unreachable.

A barrel is rewritten only when its family is generated, so a file copied or hand-written into a
seam directory stays unregistered until then.
[`setu check`](cli-check.md#wiring-check-setu-check-and-setu-sync) reports that, and `setu sync`
rewrites every managed barrel from its directory without generating anything.

### Custom schematics

A schematic is a pure `(names, options) => GeneratedFile[]`, which is what makes `--dry-run` exact
rather than a prediction. Author your own under `.setu-ts/schematics/<name>.ts` and run it with:

```bash
setu generate custom my-schematic order-item
```

`SchematicOptions` carries the target project's `runtime`, its detected `plugins`, and — for the
schematics that render a barrel — the `modules` and `artifacts` already present.

The module exports a function named `schematic` (or a default export), typed with `DerivedNames`,
`GeneratedFile` and `SchematicOptions` from `@setu-ts/cli`, and the CLI loads it with a real dynamic
`import()`. `DerivedNames` carries `raw`, `kebab`, `camel`, `pascal`, and `screaming`.
`SchematicOptions` also carries `now()` — an injected clock, so timestamped output stays
deterministic. Schematics do no I/O; the CLI writes what they return.

### Realtime starting points

`setu generate sse <name>` writes an SSE controller under `src/controllers/`, or into a module with
`--module`, where it is served at `/api/<module>/sse/<name>` on functional full-stack and
`/<module>/sse/<name>` elsewhere, including class-based full-stack. When the project already has
both `@setu-ts/react-router-plugin` (and therefore React) and `@setu-ts/sdk`, it also writes an
application-local `src/hooks/use-<name>.ts` React hook that imports `createSseClient`. Add the SDK
with `setu add sdk` before generating the hook. React belongs to the consuming application, never a
published Setu package.

`setu generate ws-route <name>` writes a WebSocket plugin under `src/plugins/` — in a class-based
project, a `@Gateway` ingress class under `src/ingress/` that takes the websocket service through
`@Inject(CAPABILITIES.WEBSOCKET)`. Either shape registers an exact `/ws/<name>` route, joins the
requested room, and broadcasts to other members.

Generated HTTP artifacts register through `registerGeneratedRoutes(app.router, app.services)`;
regenerated barrels also accept older one-argument route registrars.

In a class-based project, `setu generate module users` writes a controller, an injectable service,
and `src/modules/users/users.module.ts`. That application-owned file declares its contents with
`@Module({ controllers, providers })`; the CLI-managed `src/modules/index.ts` exports `MODULES`,
which `setu.config.ts` passes as `DecoratorPlugin({ modules: [...MODULES] })`. A root module is also
supported when the application should own activation: pass one `@Module({ imports: [...] })` class
directly to `DecoratorPlugin`.

Projects generated before this release have no `<name>.module.ts`. The next generation reports each
such directory instead of silently dropping it from `MODULES`. Its regenerated barrel retains the
deprecated `MODULE_CONTROLLERS` and `MODULE_SERVICES` exports, so an existing config continues to
compile and register its modules while it migrates. Add the declaration (or delete and regenerate
that module), then change `setu.config.ts` to import `MODULES` and pass `modules: [...MODULES]` to
`DecoratorPlugin`; do not retain the deprecated arrays in the new config.

**Nothing is ever overwritten.** A generate that would clobber any existing file writes none of them
— every planned path is checked before the first write, so a multi-file schematic cannot leave a
half-written tree.

## Controllers and domain modules

Routes are declared in one kind of file, a **controller**: `<name>.controller.ts`. Its exports
decide its shape:

- a **class controller** exports a decorated `<Pascal>Controller` (class-based projects);
- a **function controller** exports `register<Pascal>Routes(router, services?)`. It also covers what
  a decorator cannot express: a wildcard, a proxy, or a route table built in a loop.

`setu g controller` writes the project's default shape, and `setu g route` always writes a function
controller.

### One place for controllers and services

A project keeps its controllers and services in one place, never two:

| Layout              | Controllers and services                      | `setu.config.ts` registers                                                                      |
| ------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| flat (new projects) | `src/controllers/`, `src/services/`           | `src/controllers/index.ts` (and, class-based, `src/services/index.ts`)                          |
| modular             | `src/modules/<name>/`, one folder per feature | `src/modules/index.ts`: `registerModules(app.router, app.services)`, plus `MODULES` class-based |

The CLI generates no root module (an application that should own activation may still pass one
`@Module({ imports: [...] })` class to `DecoratorPlugin`), and no `controllers/` folder is generated
inside a module. Subfolders work in both layouts (`src/controllers/admin/users.controller.ts`,
`src/modules/billing/controllers/invoices.controller.ts`). After moving a file, run `setu sync`: it
rewrites the barrels and module indexes from where the files are, and in a class-based module
re-points the declaration's imports. A module holding a path sync cannot read or walk keeps its
declaration as it is, and sync names the module, the path and the remedy in one line; so does a file
moved into a folder whose name holds the import's quote, a backslash or a line break. Two
controllers with the same base name would bind one symbol, so they are refused (`setu.E016`).

### The first module

```bash
setu g module shipment
setu g module shipment --adopt-controllers
```

The first `setu g module` switches the project from flat to modular:

- **Nothing but empty barrels in the flat homes:** it removes them and rewrites the registration
  lines of `setu.config.ts`.
- **Only the scaffold's greeting example, untouched:** it moves the example into the new module, as
  `--adopt-controllers` would. Formatting changes do not count as edits.
- **Any other controllers or services there:** it refuses and lists them.
- **`--adopt-controllers`:** it moves every file under `src/controllers/` and `src/services/` into
  the new module, keeping subfolders, and rewrites every relative import into or out of the moved
  files. The adopted controllers keep their URL paths. In a class-based project their classes join
  the module's `@Module` declaration; function controllers join its `index.ts`.

Every move and edit is planned before anything is written and applied in one transaction. An import
it cannot read exactly (a relative `require`, an `import()` of a computed path, a file that imports
a flat barrel) refuses the whole switch. A config whose registration lines are not the generated
ones is left alone, with the lines to change printed. `setu check` reports controllers or services
left outside modules once modules exist (`setu.E014`), and imports in CLI-written files that no
longer resolve (`setu.E015`).

With `--adopt-controllers`, a same-named flat controller becomes the module's controller and keeps
its routes. Its generated controller and CRUD tests are omitted; the service is still generated
unless a same-named service is also adopted. A same-named service without its controller is refused:
adopt both, or choose another module name. A same-named file that `setu check` skips (one without
the registrar, class or service export the module needs) is refused too, and a nested controller of
the same name, such as `src/controllers/legacy/orders.controller.ts`, still counts as a name
conflict. Full-stack modules refuse same-named adoption because their indexes require the generated
service factory and token.

### A generated module

```
src/modules/orders/
├── index.ts                      # CLI-owned; exports registerOrdersModule(router, services?)
├── orders.controller.ts          # GET /orders, GET /orders/:id, POST /orders (201), PATCH /orders/:id
├── orders.service.ts             # an in-memory Map keyed by id; the JSDoc says to replace it with a repository
├── orders.module.ts              # class-based only: @Module({ controllers, providers })
├── orders.schemas.ts             # only when @setu-ts/validation-plugin is installed
├── orders.test.ts                # contract test (in process; on Workers, against the Worker)
└── orders.e2e.test.ts            # real-HTTP contract test
src/modules/index.ts              # CLI-owned; registerModules(router, services?), and MODULES class-based
```

The module's `index.ts` is CLI-owned while it starts with the CLI's marker line, and regenerated by
every `setu generate … --module orders` and by `setu sync`; without that line it is your own file,
which neither command rewrites. It exports `register<Pascal>Module(router, services?)`, which
registers the module's function controllers: every controller in a functional module, and in a
class-based module only the function controllers, because the class controllers are listed by the
`@Module` declaration (which it re-exports). The generated service is an in-memory `Map` that the
developer replaces with a repository, and a request for a missing id answers `404`.

The managed class-based barrel also exports `MODULE_CONTROLLERS` and `MODULE_SERVICES`, deprecated,
so a config written before `@Module` declarations keeps working.

`setu generate module` decides whether to rewrite `src/modules/index.ts` through the one rule
`setu sync` plans it with: the barrel is rewritten only when every module it lists is activated by a
file that exists or that the same run writes, no module's recognition evidence is refused, and no
module directory is unverifiable. Otherwise the barrel is left byte-for-byte unchanged — a module
whose index merely lacks its registrar export stays listed when the barrel already imports its
registrar from the module's index (a bare or type-only import does not count) and is never newly
added with the export missing (`setu sync` also keeps it listed when the same run restores the
export in a CLI-owned index) — and one `Held src/modules/index.ts: …` line names the barrel, each
blocking path and why, and says the new module is not active yet; the new module's own files are
still written. The refused paths also print as their findings (`setu.E013`).
`setu generate --module <name>` and `setu add view --module <name>` refuse a module whose
recognition evidence is refused, naming the refused paths, and hold the module's own `index.ts` back
with the same `Held …` line while a path under the module cannot be read and the rewrite would
change the file — the rewrite could drop a registrar `setu sync` keeps. "Would change" is decided by
the same structural comparison `setu sync` makes, not a byte compare, so a formatting difference is
not an edit: a class-based controller or sse joins the module's `@Module` declaration and leaves its
index untouched — writing nothing and printing no line, so a comment on the index survives.
`setu sync` keeps its own output and prints no such line.

Every target gets both module tests, except a full-stack module on Cloudflare Workers, which gets
only the e2e test; on Workers the tests run against the Worker that `startTestServer()` boots on
workerd.

`setu g module <name> --fields name:type[,name:type…]` names the record's fields instead of the
default `name`. The types are `string`, `number` and `boolean`; a trailing `?` on the type marks the
field optional (`note:string?`; quote the list in a shell that globs `?`, as zsh does:
`--fields 'title:string,note:string?'`). A name must match `^[a-z][A-Za-z0-9]*$` (so a leading `_`
is refused, which is what keeps the generated parser's own locals from colliding), must not be a
JavaScript reserved or strict-mode reserved word, a TypeScript or contextual keyword (`type`,
`from`, `get`, `set`, `of`, `as`, `is`, `async`, `any`, `string`, `number`, `object`, `symbol` and
friends), an inherited `Object.prototype` member (`toString`, `valueOf`, `hasOwnProperty`,
`toLocaleString` and friends), `__proto__`, `constructor`, `prototype`, or the generated `id`, and
must be unique in the list; whitespace around commas or colons is refused. With `validation-plugin`
the fields render into `Create<P>Body` (`string` → `z.string().min(1).max(200)`, `number` →
`z.number()`, `boolean` → `z.boolean()`, optional appends `.optional()`), and without it a
non-full-stack module has no schema, so they shape only its generated tests' example payload; in a
full-stack project they render into the module's `types`, its `parse` and `parsePatch` rules, the
page form and list, and the example payloads. Without `--fields` the module has the one `name`
field. A full-stack PATCH sets only the fields its body sends and cannot clear an optional one: an
empty or `null` value reads as absent. A value of the wrong type is refused with the field's
message, and a boolean takes only `true`, `false`, `'true'`, `'false'` or a checkbox's `'on'`.
`--fields` is also accepted by `g job` and `g event-handler` (their payload interface lists the
fields) and refused on every other schematic.

### `--module`: place a file inside a feature

```bash
setu g service pricing --module invoices
setu g route summary --module invoices
```

`--module <name>` accepts `controller`, `route`, `service`, `sse` and `schema`, and `<name>` must be
a module the project already has. The first four require it once the project has modules, and a flat
project refuses it. Every other schematic is app-wide and refuses the flag, naming its top-level
folder.

- The file is written into `src/modules/<module>/`, and a controller is registered by regenerating
  the module's `index.ts` (a function controller) or by adding it to the module's declaration (a
  class controller). The index rewrite follows the same hold rule `setu sync` plans it with: while a
  path under the module cannot be read and the rewrite would change the file — decided by the same
  structural comparison `setu sync` makes, so formatting alone is not a change — the index is left
  unchanged (the rewrite would drop a registrar `setu sync` keeps) and one `Held …` line names the
  barrel, the refused path and why, and says the new file is not active yet; a rewrite that would
  change nothing structural writes nothing and prints no line, so a comment on the index survives.
  Functional full-stack controllers mount at `/api/<module>/<name>` (SSE at
  `/api/<module>/sse/<name>`); other projects, including class-based full-stack, keep
  `/<module>/<name>` (SSE at `/<module>/sse/<name>`). A static `/api/orders/summary` outranks
  `/api/orders/:id`, so an `id` equal to `summary` is unreachable through `/:id`.
- **Class-based:** a class controller or service is added to the `controllers` or `providers` array
  of `<module>.module.ts`, when that array is a plain literal. Anything else is left unchanged and
  the line to add is printed. A module-scoped service is registered under the token
  `<module>.<name>-service`.

### `src/shared/` and the one rule

One rule covers the whole layout: **a file that belongs to one feature goes in the feature; an
app-wide file goes in its top-level folder.** The app-wide kinds — `middleware`, `plugin`,
`health-indicator`, `metric`, `migration`, `guard`, `policy`, `command-handler`, `query-handler`,
`event-handler`, `job`, `ws-route` — stay top-level, which is why they refuse `--module`.

`src/shared/` is the home for code several modules use — helpers, request-scoped dependency access,
shared types, and `src/shared/schemas/` for shared shapes. It needs no wiring (no barrel lists it)
and is not scaffolded as an empty folder; the module scanner leaves a directory that is not an
admitted module alone, in both styles.

### Where request and response shapes live

| Shape                                                                              | Home                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a feature's request/response shapes                                                | `src/modules/<name>/<name>.schemas.ts` — one export per shape named by purpose (`Create<P>Body`, `Update<P>Body`, `List<P>Query`, `<P>Params`, `<P>Response`, `<P>ListResponse`), each a Zod value plus a same-named `z.infer` type; routes import it directly |
| shapes several modules use (pagination query, `:id` params, money, page envelopes) | `src/shared/schemas/`                                                                                                                                                                                                                                          |
| shapes several services share (integration events, cross-service contracts)        | a workspace library, `setu generate library contracts`                                                                                                                                                                                                         |
| database rows                                                                      | stay with the database schema — **a row type is never an API shape**: response schemas define what may leave the service                                                                                                                                       |
| a consumer's view of the API                                                       | the generated SDK client, never the server's schemas                                                                                                                                                                                                           |

`setu generate schema <name>` (which requires `validation-plugin`) writes
`src/shared/schemas/<name>.schemas.ts`, or `src/modules/<module>/<name>.schemas.ts` with `--module`,
for a shape a feature needs that the module schematic did not emit. It never edits an existing file:
a second run is the ordinary overwrite refusal, and `g schema invoices --module invoices` is refused
because `g module invoices` already wrote `invoices.schemas.ts`. With `--module`, a name equal to
the module or its singular/plural pair (`order`/`orders`, `box`/`boxes`, `category`/`categories`) is
refused the same way, writing nothing; add the shape to the module's own schemas file instead.

`zod` is declared by every template that installs `validation-plugin`, and `setu add validation`
adds it on every runtime. In a project scaffolded earlier that has no `zod`, `g module` and
`g schema` still write the files and print the install command the project's package manager names —
`npm install zod@^4.6.6`, `pnpm add zod@^4.6.6`, `yarn add zod@^4.6.6`, `bun add zod@^4.6.6` or, on
Deno, `deno add npm:zod@^4.6.6` — rather than reporting success over an import that cannot resolve.

### Generated tests

`setu new` emits `test/support/server.ts` (CLI-owned; boots the real `createApp()` on a free
loopback port — on a Workers scaffold, the real Worker on workerd through wrangler) and
`test/e2e/app.e2e.test.ts` on every scaffold. `setu g module` adds `<name>.test.ts` and
`<name>.e2e.test.ts` beside the module (and re-emits `test/support/server.ts`, so a project
scaffolded earlier gains it).

- **`<name>.test.ts`** asserts a contract the generated code and your code both keep. On a Node, Bun
  or Deno scaffold, `GET /<name>` answers 200 with an `items` array and a `POST` then `GET` reads
  the created record back, driven through `createTestApplication()` from `test/support/app.ts` and
  `inject`. That boots the **whole** composition in-process, so a plugin that needs a live backend
  needs one in the test too; substitute it with the `overrides` or `without` options inside
  `test/support/app.ts`. On Workers the same checks run with `fetch` against the Worker that
  `startTestServer()` boots. A full-stack module's test makes no HTTP call: it drives the service
  through `createTestContext()` — `parse` (and its refusals when a field is required), then create,
  get and list, and with `--fields` `parsePatch` and `update`.
- **`<name>.e2e.test.ts`** drives the module over real HTTP through `startTestServer()`: a valid
  `POST` answers 201, the created record reads back, an invalid body answers 400 (only with
  schemas), and `/openapi.json` lists the module (only when `openapi-plugin` is installed). A
  full-stack module's e2e test instead creates a record with a signed-in session and reads it back,
  and, when the module has `/api` routes, checks that an anonymous session gets 401 on every method.

The tasks split the two: `test` runs every `*.test.ts` except `*.e2e.test.ts`; `test:e2e` runs only
`*.e2e.test.ts` over real HTTP. The `rest` template's sample is
`src/controllers/greeting.controller.ts` and `src/services/greeting.service.ts`, where
`g controller` and `g service` write in a new project; the first `g module` moves it into the module
while it is untouched.

### Form bodies validate with the same schema

The first-party validation service requires `application/json` or an `application/*+json` media
type, ignoring case and parameters. An absent header or unsupported type (including `text/plain`)
answers `415` before any body read. Send `Content-Type: application/json` on JSON requests,
including empty body-validated requests. Routes reading `ctx.request.json()` directly are unchanged;
replacement `IValidationService` implementations own their media-type handling. Cookie-authenticated
routes still need `csrfMiddleware` or `csrfFormMiddleware`.

`validateBody(Schema, { forms: true })` (or `@ValidateBody(Schema, { forms: true })`) also validates
`application/x-www-form-urlencoded` and `multipart/form-data` bodies with the same schema it
validates JSON with. Off by default: a cross-site HTML `<form>` reaches a route that accepts forms
with no CORS preflight, so pair an opted-in route with form CSRF protection (`csrfFormMiddleware`
from `@setu-ts/session-plugin`). Without the option a form body answers `415` "Unsupported Media
Type". Generated modules do not opt in. With the option, a server-rendered form post validates
against the module's `<P>Body` like a JSON client does. The limits to know: a field sent once is a
single value and a repeated field becomes an array in wire order, with a name ending `[]` always an
array (kept under the name as written); values are strings or the framework's `FormFile` (not a web
`File`, so `z.instanceof(File)` refuses it), and numbers arrive as strings — use `z.coerce`; a
`_csrf` field from the session plugin reaches the schema, where a Zod object strips it by default
and `forbidNonWhitelisted` refuses it; and an over-limit body answers 413 when
`RuntimePlugin({ maxBodyBytes })` is set. The full behaviour is documented in the
[`@setu-ts/validation-plugin` README](../packages/validation-plugin/README.md).

**A decorated handler receives only its decorated parameters.** The plugin builds the argument list
from parameter metadata alone and never passes the request context positionally, so a bare `ctx`
parameter would arrive `undefined` — a `500` on every request. Declare `Ctx()` in `@Params`, the
built-in decorator, when a handler needs the context itself; that is how the generated `create`
method sets a real `201`. Return a plain value and the plugin serializes it as JSON. See
[Decorators — The Authenticated Principal](./decorators.md#the-authenticated-principal).

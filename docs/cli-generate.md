# CLI: Generating code and modules

`setu generate` (`setu g`) writes code that is already wired into a registration site: a controller,
a service, a job, an event handler, a whole feature module.

## Quick reference

| Task                                     | Command                                                     |
| ---------------------------------------- | ----------------------------------------------------------- |
| Generate a service                       | `setu g service billing`                                    |
| Preview without writing                  | `setu g service billing --dry-run`                          |
| Generate a feature module                | `setu g module orders`                                      |
| Name the module's fields                 | `setu g module orders --fields 'title:string,note:string?'` |
| Add a file to a module                   | `setu g route summary --module orders`                      |
| Add a page module (full-stack)           | `setu g module orders --page`                               |
| Generate a shared request/response shape | `setu g schema pagination`                                  |
| Run your own schematic                   | `setu generate custom my-schematic order-item`              |

## Generate a file

```bash
setu generate service billing
setu g service billing            # alias
setu g service billing --dry-run  # print the plan, write nothing
```

- A file that registers something (a controller, a handler, a job) lands in a barrel
  `setu.config.ts` already imports, so it is wired with no edit to a file you own. The first
  `subscription` or `responder` prints the `messageHandlers()` lines when the config lacks them. A
  functional service or a schema registers nothing: import it where you use it.
- Nothing is ever overwritten. If any planned file exists, the whole generate writes nothing.
- Any casing of the name gives the same output: `user-profile` and `UserProfile` are one name.
- A schematic that needs a plugin you don't have refuses and names the `setu add` command:

```
The "guard" schematic requires @setu-ts/auth-plugin, which is not installed in /path/to/app.
Run `setu add auth`, then this command again.
```

## Schematics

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
| `subscription`     | `messaging-plugin`                                  | `src/messaging/<name>.subscription.ts`; class-based: `src/ingress/<name>-subscription.ingress.ts`  | The `messageHandlers()` plugin, or `DecoratorPlugin({ ingress })` in class mode                                                                 |
| `responder`        | `messaging-plugin`                                  | `src/messaging/<name>.responder.ts`; class-based: `src/ingress/<name>-responder.ingress.ts`        | The `messageHandlers()` plugin, or `DecoratorPlugin({ ingress })` in class mode                                                                 |
| `guard`            | `auth-plugin`                                       | `src/guards/`                                                                                      | Nothing — attach it per route                                                                                                                   |
| `policy`           | —                                                   | `src/policies/`                                                                                    | Nothing — attach it per route or through `pagePolicies`                                                                                         |
| `job`              | `queue-plugin` (class mode or queue-owning starter) | `src/jobs/<name>.job.ts`; class-based: `src/ingress/<name>-job.ingress.ts`                         | Functional + queue: `QueuePlugin({ processors: [...QUEUE_PROCESSORS] })`; standalone without queue; class-based: `DecoratorPlugin({ ingress })` |
| `migration`        | `database-plugin`, `common`                         | `src/migrations/<timestamp>-<name>.ts`                                                             | Nothing — no framework code reads migrations                                                                                                    |
| `ws-route`         | `websocket-plugin`                                  | `src/plugins/<name>.plugin.ts`; class-based: `src/ingress/<name>-ws-route.ingress.ts`              | The `plugins: [...]` array, or `DecoratorPlugin({ ingress })` in class mode                                                                     |
| `sse`              | `sse-plugin`                                        | `src/controllers/`                                                                                 | A `register…Routes(router)` call, or `DecoratorPlugin({ controllers })` in class mode                                                           |

`guard`, `policy`, `migration` and `schema` are left unwired on purpose: a guard or policy is
attached per route, nothing reads migrations, and a schema is imported by the feature that uses it.

## Generate a module

```bash
setu g module shipment
setu g module shipment --adopt-controllers
```

A module is one folder per feature, holding its controller, service, shapes and tests:

```
src/modules/orders/
├── index.ts                      # CLI-owned; exports registerOrdersModule(router, services?)
├── orders.controller.ts          # list, get, create (201), update and delete (204) under /orders
├── orders.service.ts             # an in-memory Map keyed by id; the JSDoc says to replace it with a repository
├── orders.module.ts              # class-based only: @Module({ controllers, providers })
├── orders.schemas.ts             # only when @setu-ts/validation-plugin is installed
├── orders.test.ts                # contract test (in process; on Workers, against the Worker)
└── orders.e2e.test.ts            # real-HTTP contract test
src/modules/index.ts              # CLI-owned; registerModules(router, services?), and MODULES class-based
```

- Replace the in-memory service with a repository; its functions already return promises. The
  [tutorial](./tutorial.md) shows the change.
- One record is named in the singular: `orders` gives `getOrder`, `CreateOrderBody` and an `Order`
  schema in the OpenAPI document. A list answers `{ items, total }`, where `total` counts every
  record. A missing id answers `404`.
- A name whose path an installed plugin serves is refused: `docs` with OpenAPI, `metrics` with
  metrics, `health`, `live` and `ready` with health.
- `--fields` names the record's fields instead of the default `name`. Types are `string`, `number`
  and `boolean`; a trailing `?` marks a field optional. Quote the list in a shell that globs `?`, as
  zsh does: `--fields 'title:string,note:string?'`.
- An optional field may be missing or `null`, in a request and in a response, so the module fits a
  SQL table whose empty columns read as `null`. A PATCH with `null` clears the field; a PATCH
  without the field leaves it alone.
- **The first module switches the project to modules.** Empty flat barrels are removed. The
  untouched greeting example moves into the module. Any other controllers or services under
  `src/controllers/` and `src/services/` make it refuse, unless you pass `--adopt-controllers`,
  which moves them all into the new module and keeps their URLs.

## Place a file in a module (`--module`)

```bash
setu g service pricing --module invoices
setu g route summary --module invoices
```

- `--module` takes `controller`, `route`, `service`, `sse` and `schema`, and the module must exist.
  Once a project has modules, the first four require it.
- A controller is registered through the module's `index.ts` (a function controller) or its
  `@Module` declaration (a class controller).
- Every other schematic is app-wide and refuses the flag.

## Where files go

**A file that belongs to one feature goes in the feature; an app-wide file goes in its top-level
folder.** The app-wide kinds — `middleware`, `plugin`, `health-indicator`, `metric`, `migration`,
`guard`, `policy`, `command-handler`, `query-handler`, `event-handler`, `subscription`, `responder`,
`job`, `ws-route` — stay top-level, which is why they refuse `--module`. Code several modules use
goes in `src/shared/`.

| Layout              | Controllers and services                      | `setu.config.ts` registers                                                                      |
| ------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| flat (new projects) | `src/controllers/`, `src/services/`           | `src/controllers/index.ts` (and, class-based, `src/services/index.ts`)                          |
| modular             | `src/modules/<name>/`, one folder per feature | `src/modules/index.ts`: `registerModules(app.router, app.services)`, plus `MODULES` class-based |

A controller is `<name>.controller.ts`. A **class controller** exports a decorated
`<Pascal>Controller`; a **function controller** exports `register<Pascal>Routes(router, services?)`
and also covers what a decorator cannot express: a wildcard, a proxy, or a route table built in a
loop. `setu g controller` writes the project's default shape; `setu g route` always writes a
function controller. After moving files, run `setu sync` to rewrite the barrels from where they are.

| Shape                                                                              | Home                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a feature's request/response shapes                                                | `src/modules/<name>/<name>.schemas.ts` — one export per shape named by purpose (`Create<P>Body`, `Update<P>Body`, `List<P>Query`, `<P>Params`, `<P>Response`, `<P>ListResponse`), each a Zod value plus a same-named `z.infer` type; routes import it directly |
| shapes several modules use (pagination query, `:id` params, money, page envelopes) | `src/shared/schemas/`                                                                                                                                                                                                                                          |
| shapes several services share (integration events, cross-service contracts)        | a workspace library, `setu generate library contracts`                                                                                                                                                                                                         |
| database rows                                                                      | stay with the database schema — **a row type is never an API shape**: response schemas define what may leave the service                                                                                                                                       |
| a consumer's view of the API                                                       | the generated SDK client, never the server's schemas                                                                                                                                                                                                           |

## Full-stack modules

| Command                             | Generated entry points                                                                 |
| ----------------------------------- | -------------------------------------------------------------------------------------- |
| `setu g module <name>`              | `/api/<name>` controller, no page                                                      |
| `setu g module <name> --page`       | Three pages — list with create form, record with delete form, edit form; no controller |
| `setu g module <name> --page --api` | Both the pages and the API controller                                                  |

- The service is request-bound: a `<name>.token.ts` token and a factory taking the request context.
  A loader reads it with `getService`.
- `--page` writes three pages, all guarded by `requireUser`: the list with its create form and a
  table of every field (`<name>._index.tsx`), one record with a delete form
  (`<name>.$id._index.tsx`), and the edit form (`<name>.$id.edit.tsx`). The list's action calls the
  service's `parse` and `create`, redirects on success, and shows a validation message or the
  service's refusal otherwise. The record page links to the edit page, and its action deletes and
  returns to the list. The edit action sends every field to `parsePatch`: an emptied optional field
  clears, an unticked checkbox saves `false`. A missing record answers 404.
- Every `/api/<name>` route is behind sign-in through `src/shared/require-signed-in.ts`. A
  bearer-token client needs a bearer check added to `requireSignedIn`, as the guard in
  [the full-stack template](auth-sign-in.md#in-the-full-stack-template) does.
- A page may import kernel code only as `import type`, from a `*.token.ts` module through
  `~kernel/*`, or from a data module under `src/shared/`. `setu check` refuses other value imports
  (`setu.E017`).
- `g route`, `g controller` and `g module` refuse a kernel route that would shadow an existing page,
  naming the page file. `g module --page` also refuses when one of its three page addresses —
  `/<name>`, `/<name>/:id` and `/<name>/:id/edit` — is already a page's, whatever that page names
  its parameter. Use `setu g module orders` for `/api/orders`, then
  `setu g route summary --module orders` for `/api/orders/summary`.

## Realtime starting points

- `setu g sse <name>` writes an SSE controller. With both `@setu-ts/react-router-plugin` and
  `@setu-ts/sdk` installed, it also writes a `src/hooks/use-<name>.ts` React hook over
  `createSseClient`; run `setu add sdk` first.
- `setu g ws-route <name>` writes a WebSocket plugin (class-based: a `@Gateway` ingress class) that
  registers `/ws/<name>`, joins the requested room and broadcasts to its other members.

## Generated tests

| File                       | What it checks                                                                                     |
| -------------------------- | -------------------------------------------------------------------------------------------------- |
| `<name>.test.ts`           | In process: `GET /<name>` answers 200 with an `items` array, and a `POST` then `GET` reads it back |
| `<name>.e2e.test.ts`       | Over real HTTP: a valid `POST` answers 201 and reads back; an invalid body answers 400             |
| `test/e2e/app.e2e.test.ts` | The scaffold boots and answers                                                                     |

`test` runs every `*.test.ts` except `*.e2e.test.ts`; `test:e2e` runs only the e2e files. The
in-process tests boot the whole app through `test/support/app.ts`: keep a live backend out of them
with its `overrides` or `without` options there.

In your own tests, delete what a test creates, as the generated tests do. A test that is killed can
leave a row in the test database. Do not empty tables between tests: test files run at the same
time, so one file would delete the rows another is using.

## Custom schematics

```bash
setu generate custom my-schematic order-item
```

Put the schematic in `.setu-ts/schematics/<name>.ts`. It exports a function named `schematic` (or a
default export) that takes the derived names and options and returns the files to write. It does no
I/O itself, so `--dry-run` is exact.

When you run the CLI with Deno in a Deno project, a schematic follows Deno's import rules: write
full file extensions, and define aliases in `deno.json`. Run it from inside the project, because
`--dir` does not apply those aliases.

## Details

### Dry runs and writes

- `--dry-run` classifies each line from the bytes the run would write (`would create`,
  `would update`, or `unchanged` for a byte-identical file). A plan with a collision, or a target
  the real run refuses because a link takes it out of the project, prints only its refusal lines and
  exits 1, as the real run does. `setu build --dry-run` lists its outputs without that check.
- A dry run loads the project's own Prettier config to format those bytes (see
  [the wiring check](./cli-check.md#wiring-check-setu-check-and-setu-sync) for which configuration),
  so run it only in a project you would run the real command in.
- Every planned path is checked before the first write, and if a later write fails the files already
  written are restored. A tree can still be left half-written when that restore fails (the error
  says `rollback incomplete`) or when the process is killed outright (SIGKILL, power loss).
- `generate` reads installed `@setu-ts` packages from `deno.json` `imports`, falling back to
  `package.json` `dependencies` + `devDependencies`. It never imports or boots your project, and
  `setu generate --help` lists only what is available there. `g` is an alias of `generate`, and `n`
  of `new`.
- Dependency additions keep existing key order. Deno projects update imports only, including
  full-stack projects with a frontend `package.json`; Node, Bun and Workers update every manifest
  they carry.

### Schematics that wire nothing

- Every schematic except `guard`, `policy`, `migration`, `schema` and — in a functional project —
  `service`, and `job` without `queue-plugin` (with it, a job lands in `src/jobs/index.ts`), lands
  in a barrel `setu.config.ts` already imports.
- A `policy` is a pass-through middleware for one page (`pagePolicies`) or one route's `middleware`
  list; a global one is `setu generate middleware`.
- A `guard` answers `401` when `ctx.request.user` is absent, so registering it globally would 401
  `/health`, `/metrics` and `/`. Attach it per route (`@UseGuards`, a route's `middleware` list).
  Generated guards use `requirePermission` from auth-plugin, which needs `AuthPlugin`'s `rbac`
  option: without it, every authenticated request to a guarded route answers `501`.
- `setu g plugin <name>` refuses a name whose plugin name or capability an installed package, the
  starter or the application already uses, because the kernel refuses to start with two.
- `setu g migration <name>` refuses a name an existing migration already uses (the part after the
  timestamp), writing nothing.
- A functional `service` is a plain exported function. `src/services/index.ts` re-exports it and
  registers nothing.

### Jobs and handlers

- A functional job exports a `create<Name>JobProcessor(services)` factory through
  `src/jobs/index.ts`. Without queue it also exports a standalone `run<Name>Job` function, so
  `setu add queue` wires it later unchanged. Class-based jobs require queue and use the ingress
  barrel.
- On Workers, where queue-plugin cannot run, `g job` prints that restriction instead of an
  `add queue` command that would refuse. The file exports `<NAME>_JOB` and `run<Name>Job`, with no
  factory, and its comment shows how to run it from Cloudflare Queues.
- `g subscription` writes a typed handler with its topic and a queue named after the service
  (`shop.order-placed`), so its replicas share the messages and another service gets its own copy.
  `g responder` does the same for request and reply. On NATS the topic must be inside the stream's
  subjects, which is why it starts with `app.`.
- A functional project that has no `messageHandlers()` in its plugin list yet is told the two lines
  to add. A `src/messaging/index.ts` you wrote yourself is not replaced.
- `g job --fields` and `g event-handler --fields` list those fields in the payload interface instead
  of the default `id`, with the same grammar as `g module --fields`.
- In a full-stack project, run `setu add events`, `setu add cqrs` or `setu add queue` before the
  matching handler generator. A job in a starter that owns the queue requires `setu add queue`
  first; otherwise generation refuses before writing.

### Starter arms that `setu add` wires (full-stack)

- `add events`, `add cqrs` and `add queue` import the managed barrel and wire the starter's
  `events: { handlers: EVENT_HANDLERS }`,
  `cqrs: { commandHandlers: COMMAND_HANDLERS, queryHandlers: QUERY_HANDLERS }` or
  `queue: { processors: [...QUEUE_PROCESSORS] }` arm when the callback can be safely edited.
  `add health` and `add metrics` do the same with `health: { indicators: [...HEALTH_INDICATORS] }`
  and `metrics: { customMetrics: [...CUSTOM_METRICS] }`.
- A barrel `add` writes into an existing project lists the artifacts already on disk, so `add queue`
  after `g job` lists that job's processor and `setu check` stays clean.
- An opt-in arm that takes no settings is set to `{}` (`setu add sse` writes
  `realtime: { sse: {} }`; likewise `websocket` and `realtime-backplane`). When a `realtime` arm
  exists, a second realtime package is printed as the entry to add inside it.
- For every other arm, the note says either "already registers this plugin with its defaults" or
  "registers this plugin only once its … arm is set". For the latter, `setu add` prints its shape,
  for example `Its arm: graphql: { typeDefs: '<your-schema>', resolvers: {} }`.
- An arm already present is left as it is. Existing queue transport options are kept, and
  `add queue --queue redis` merges with the processor arm in either order. Uncertain edits keep the
  configuration and print guidance.
- On full-stack the `static` arm carries `urlPrefix: '/files'`, because React Router already serves
  `GET /*`.
- The starter owns these plugins; use its arm instead of registering a second instance.

### Full-stack modules in full

- The managed `index.ts` registers the service with `requestService`; the `/api/<name>` routes
  resolve it with `resolveRequestService`.
- The module's `<name>.test.ts` drives the service through `withModuleContext()` from
  `test/support/context.ts` and does not boot your application. The application owns that file; with
  `@setu-ts/database-plugin` installed, it gives each test an empty database in memory. The test
  covers `parse` (and its refusals when a field is required), then create, get and list, and with
  `--fields` `parsePatch` and `update`, `null` included when a field is optional. Its e2e test
  creates a record with a signed-in session, reads it back and deletes it, and with `/api` routes
  checks that an anonymous session gets 401 on every method. The e2e tests use `signedInSession()`
  and `anonymousSession()` from `test/support/session.ts`.
- The page's e2e test signs in through `test/support/sign-in.ts`, creates, opens, edits and deletes
  a record through the pages, and deletes every record it creates. The application owns
  `sign-in.ts`: this command never overwrites it. `setu add auth --sign-in` replaces an unedited
  one; change it yourself when you write another sign-in. `setu` refuses to overwrite a
  `test/support/pages.ts` or `session.ts` that does not start with its `Regenerated by setu` line.
- The API uses the same parser as the page action, which trims the name and refuses more than 200
  characters. Use `pagePolicies` with the literal route id and `on: 'action'` for action guards:
  `routes/_app/<name>._index` on the list, `routes/_app/<name>.$id._index` on the record page and
  `routes/_app/<name>.$id.edit` on the edit page; the generated actions name their key in a comment.
  Any signed-in user may delete, as on the generated `DELETE /api/<name>/:id` route. To take
  deleting out, remove the delete form, the `action`, and the `useActionData` result with its alert
  from `<name>.$id._index.tsx`, then the imports and variables the linter reports as unused.
- `requireSignedIn` is create-only. An anonymous GET, or an unsafe request from a session that has
  not signed in (even with its CSRF token), answers a Problem Details 401 before the handler runs. A
  client outside the browser signs in.
- `--api` requires `--page`; both are refused outside functional full-stack generation. Existing
  modules are untouched.
- `setu.E017` also covers an `import.meta.glob` that reaches `src/`, outside React Router `.server`
  modules. It checks what a `src/shared/` module imports: other `src/shared/` modules, `.json` files
  under `src/shared/`, types, npm packages that are not Node builtins, and
  `@setu-ts/localization-plugin/format`. A refused or missing import is reported once per shared
  module that makes it, at most 100 findings per module. Only imports a page makes itself are read;
  a re-export outside `app/` is not followed.
- The page-shadow check runs the installed `react-router routes --json` with a 15-second deadline.
  In a workspace it searches from the member up to the workspace root for the first installed
  binary; outside one, only the project directory. If it cannot run, generation continues with a
  notice and the paths to check by hand. `setu check` does not run React Router, so a page added
  after the route is not detected. On a shared path, the kernel route answers document requests. For
  example, `setu g route products` conflicts with the scaffold's `/products` page.
- Every target gets both module tests, except a full-stack module on Cloudflare Workers, which gets
  only the e2e test.

### One module calling another

Call the other module through its service, never through its store, so its rules still apply. The
form depends on the project's style. Here `orders` reserves stock when it creates an order.

In a functional project a module's service file exports plain functions, so import one:

```ts
// src/modules/orders/orders.service.ts
import { reserveStock } from '../stock/stock.service.ts';

export function placeOrder(sku: string): { readonly sku: string } {
  reserveStock(sku);
  return { sku };
}
```

In a functional full-stack project a service is built once per request. Resolve the other one with
its token inside the factory, so both share that request's user, tenant and abort signal:

```ts
// src/modules/orders/orders.service.ts
import { type IRequestContext, resolveRequestService } from '@setu-ts/common';
import { STOCK } from '../stock/stock.token.ts';

export function ordersService(ctx: IRequestContext) {
  const stock = resolveRequestService(ctx, STOCK);
  return {
    place(sku: string): { readonly sku: string } {
      stock.reserve(sku);
      return { sku };
    },
  };
}
```

A test that builds this service itself registers the other one first:
`ctx.services.register(STOCK, requestService(stockService))` on the context it passes. In a
generated test, do that in `withModuleContext`.

In a class-based project inject the other service by the token `setu g module` gave it:

```ts
// src/modules/orders/orders.service.ts
import { Inject, Injectable } from '@setu-ts/decorator-plugin';
import type { StockService } from '../stock/stock.service.ts';

@Injectable({ token: 'orders-service' })
@Inject('stock-service')
export class OrdersService {
  constructor(private readonly stock: StockService) {}

  place(sku: string): { readonly sku: string } {
    this.stock.reserve(sku);
    return { sku };
  }
}
```

Two modules must not need each other this way. A class-based application with such a cycle refuses
to start and names it, and a full-stack one fails the request. Move the part both need into a third
module.

### Module paths and registration

- Functional full-stack controllers mount at `/api/<module>/<name>` (SSE at
  `/api/<module>/sse/<name>`); other projects, including class-based full-stack, use
  `/<module>/<name>` (SSE at `/<module>/sse/<name>`). A static `/api/orders/summary` outranks
  `/api/orders/:id`, so an `id` equal to `summary` is unreachable through `/:id`.
- In a class-based module, a class controller or service is added to the `controllers` or
  `providers` array of `<module>.module.ts` when that array is a plain literal; otherwise the line
  to add is printed. A module-scoped service is registered under the token
  `<module>.<name>-service`.
- A functional `service` or a `schema` with `--module` is a file for the module's own code to import
  and registers nothing.
- The module's `index.ts` is CLI-owned while it starts with the CLI's marker line, and regenerated
  by every `setu generate … --module` and by `setu sync`; without that line it is your file. It
  registers the module's function controllers; class controllers are listed by the `@Module`
  declaration, which it re-exports.
- Subfolders work in both layouts (`src/controllers/admin/users.controller.ts`,
  `src/modules/billing/controllers/invoices.controller.ts`). The CLI generates no root module and no
  `controllers/` folder inside a module.
- `setu sync` re-points a class-based module declaration's imports after a move. A module holding a
  path sync cannot read or walk keeps its declaration, and sync names the module, the path and the
  remedy; so does a file moved into a folder whose name holds a quote, a backslash or a line break.
- Two controllers with the same base name would bind one symbol, so they are refused (`setu.E016`).
- `src/shared/` needs no wiring and is not scaffolded as an empty folder; the module scanner leaves
  a directory that is not an admitted module alone.

### When a module index is held back

- `src/modules/index.ts` is rewritten only when every module it lists is activated by a file that
  exists or that the same run writes, no module's recognition is refused, and no module directory is
  unverifiable. Otherwise it is left unchanged, and one `Held src/modules/index.ts: …` line names
  each blocking path and says the new module is not active yet. The new module's own files are still
  written, and the refused paths print as `setu.E013` findings.
- `src/controllers/index.ts` is held the same way while it still registers a `.routes.ts` file of
  its folder (`setu.E021`: rename the file to `.controller.ts`), and so is a class module's
  `index.ts` in the form written before 0.11 (`setu.E022`: delete it and run `setu sync`).
- A module whose index lacks its registrar export stays listed when the barrel already imports that
  registrar, and is never newly added without it.
- `setu generate --module` and `setu add view --module` refuse a module whose recognition is
  refused. While a path under the module cannot be read and the rewrite would change its `index.ts`,
  the index is held with the same `Held …` line. "Would change" uses the structural comparison
  `setu sync` makes, so formatting alone is not a change, and a comment on the index survives.

### The first module

- Formatting changes to the greeting example do not count as edits.
- Every move and edit is planned first and applied in one transaction. An import it cannot read
  exactly (a relative `require`, an `import()` of a computed path, a file that imports a flat
  barrel) refuses the whole switch. A config whose registration lines are not the generated ones is
  left alone, with the lines to change printed.
- `--adopt-controllers` keeps subfolders and rewrites every relative import into or out of the moved
  files. In a class-based project the classes join the module's `@Module` declaration; function
  controllers join its `index.ts`.
- A same-named flat controller becomes the module's controller and keeps its routes; its generated
  controller and CRUD tests are omitted. A same-named service without its controller is refused, as
  is a same-named file `setu check` skips. A nested controller of the same name still counts as a
  conflict. Full-stack modules refuse same-named adoption.
- `setu check` then reports controllers or services left outside modules (`setu.E014`) and imports
  in CLI-written files that no longer resolve (`setu.E015`).

### `--fields` grammar

- A name must match `^[a-z][A-Za-z0-9]*$` and be unique in the list. It must not be a JavaScript or
  strict-mode reserved word, a TypeScript or contextual keyword (`type`, `from`, `get`, `set`, `of`,
  `as`, `is`, `async`, `any`, `string`, `number`, `object`, `symbol` and friends), an inherited
  `Object.prototype` member (`toString`, `valueOf`, `hasOwnProperty`, `toLocaleString` and friends),
  `__proto__`, `constructor`, `prototype`, or the generated `id`. Whitespace around commas or colons
  is refused.
- With `validation-plugin`, fields render into `Create<P>Body` (`string` →
  `z.string().min(1).max(200)`, `number` → `z.number()`, `boolean` → `z.boolean()`, optional appends
  `.nullish()`, which accepts a missing value and `null`). Without it, a non-full-stack module has
  no schema and the fields shape only its tests' example payload.
- In full-stack, fields render into the module's `types`, its `parse` and `parsePatch` rules, the
  page form and list, and the example payloads. A PATCH sets only the fields its body sends: `null`
  clears an optional field, and so does a blank value, which is what a form sends for an emptied
  input (for a boolean, only an empty string). On create a blank optional value is left out.
  `form.get()` answers `null` for an input the form does not have, so an edit action of your own
  passes `form.get('note') ?? undefined` to `parsePatch` to leave that field alone. An unticked
  checkbox answers `null` too, so for one the form does have, pass `form.get('done') ?? 'false'`. A
  wrong-typed value is refused with the field's message, and a boolean takes only `true`, `false`,
  `'true'`, `'false'` or a checkbox's `'on'`.
- `--fields` is accepted by `g module`, `g job` and `g event-handler`, and refused on every other
  schematic.

### Schemas and `zod`

- `setu g schema` never edits an existing file. `g schema invoices --module invoices` is refused
  because `g module invoices` already wrote `invoices.schemas.ts`, and so is a name equal to the
  module's singular/plural pair (`order`/`orders`, `box`/`boxes`, `category`/`categories`). Add the
  shape to the module's own schemas file instead.
- `zod` is declared by every template that installs `validation-plugin`, and `setu add validation`
  adds it. In an older project without it, `g module` and `g schema` still write the files and print
  the install command for the project's package manager — `npm install zod@^4.6.6`,
  `pnpm add zod@^4.6.6`, `yarn add zod@^4.6.6`, `bun add zod@^4.6.6` or, on Deno,
  `deno add npm:zod@^4.6.6`.

### Generated tests in full

- `setu new` writes `test/support/server.ts` (CLI-owned; boots the real `createApp()` on a free
  loopback port, or the real Worker on workerd through wrangler) and `test/e2e/app.e2e.test.ts`.
  `setu g module` re-emits `test/support/server.ts`, so an older project gains it, and
  `setu add database` adds its test-database check to one you have not edited.
- `test/support/app.ts` is written by `setu new` and `g module` when absent, and is the one place
  every in-process test builds the app (`createTestApplication()` with `inject`). The
  `*.e2e.test.ts` files boot `test/support/server.ts` instead, so a backend they connect to stays
  connected.
- On Workers, the in-process checks run with `fetch` against the Worker `startTestServer()` boots.
  In a full-stack Workers project each test file's Worker runs the project's build first, so `test`
  and `test:e2e` run one file at a time (`--test-concurrency=1`).
- The e2e test's 400 check runs only with schemas; it also checks `/openapi.json` lists the module
  when `openapi-plugin` is installed.
- The `rest` template's sample is `src/controllers/greeting.controller.ts` and
  `src/services/greeting.service.ts`.

### Managed barrels

- When `setu.config.ts` does not reference a decorator barrel's export, `setu generate` prints the
  line to add — `DecoratorPlugin({ <key>: [...<EXPORT>] })`, or the starter's
  `decorators: { <key>: [...<EXPORT>] }` arm. A mention in a comment or string does not count.
- A barrel is rewritten on every generate of its family, the one exemption from the overwrite
  refusal. It admits a file only when that file exports every symbol it imports; any other is
  skipped and reported.
- Two artifacts claiming the same DI token or the same `METHOD /path` are refused before anything is
  written, naming the conflict.
- A file copied or hand-written into a seam directory stays unregistered until its family is
  generated. [`setu check`](./cli-check.md#wiring-check-setu-check-and-setu-sync) reports it, and
  `setu sync` rewrites every managed barrel without generating anything.
- Generated HTTP artifacts register through `registerGeneratedRoutes(app.router, app.services)`;
  regenerated barrels also accept older one-argument route registrars.

### Class-based modules

- `setu g module users` writes a controller, an injectable service and an application-owned
  `src/modules/users/users.module.ts` with `@Module({ controllers, providers })`. The CLI-managed
  `src/modules/index.ts` exports `MODULES`, passed as `DecoratorPlugin({ modules: [...MODULES] })`.
  An application that should own activation may pass one `@Module({ imports: [...] })` class to
  `DecoratorPlugin` instead.
- Modules generated before `@Module` declarations have no `<name>.module.ts`. The next generate
  reports each such directory, and the regenerated barrel keeps the deprecated `MODULE_CONTROLLERS`
  and `MODULE_SERVICES` exports so the config keeps working. Add the declaration (or delete and
  regenerate the module), then pass `modules: [...MODULES]` and drop the deprecated arrays; the
  barrel stops exporting them once every module has a declaration.

### Realtime

- An SSE controller in a module is served at `/api/<module>/sse/<name>` on functional full-stack and
  `/<module>/sse/<name>` elsewhere. React belongs to the consuming application, never a published
  Setu package.
- A class-based `ws-route` takes the websocket service through `@Inject(CAPABILITIES.WEBSOCKET)`.

### Custom schematics

- A schematic is a pure `(names, options) => GeneratedFile[]`, typed with `DerivedNames`,
  `GeneratedFile` and `SchematicOptions` from `@setu-ts/cli`, and loaded with a real dynamic
  `import()`.
- `DerivedNames` carries `raw`, `kebab`, `camel`, `pascal` and `screaming`. `SchematicOptions`
  carries the project's `runtime`, its detected `plugins`, an injected `now()` clock so timestamped
  output stays deterministic, and — for barrel schematics — the `modules` and `artifacts` present.

### The devtool policy

- `new --devtool`, `app --devtool` and `devtool enable` write the CLI-managed
  `src/devtool/diagnostics.ts` policy; `add` refreshes it only when it exists. Recognized plugin
  calls receive source options only when the factory receives its devtool argument; production
  defaults stay disabled.
- Discovery copies artifact names and env-example key names, never values. Empty
  job/operation/role/permission maps approve no observations. The module is regenerated, so
  application-specific policies belong in application-owned configuration. Unknown source shapes get
  manual guidance, including the `DEVTOOL_SOURCES` import and the `sources` declaration.

### Validation of generated routes

- The first-party validation service requires `application/json` or an `application/*+json` media
  type. An absent header or another type (including `text/plain`) answers `415` before any body
  read, so send `Content-Type: application/json`, even on empty body-validated requests.
- `validateBody(Schema, { forms: true })` (or `@ValidateBody(Schema, { forms: true })`) also
  validates `application/x-www-form-urlencoded` and `multipart/form-data` bodies with the same
  schema. It is off by default and generated modules do not opt in, because a cross-site HTML form
  reaches such a route with no CORS preflight: pair it with `csrfFormMiddleware` from
  `@setu-ts/session-plugin`. Form values arrive as strings (use `z.coerce`) or `FormFile`. See the
  [`@setu-ts/validation-plugin` README](../packages/validation-plugin/README.md).
- **A decorated handler receives only its decorated parameters.** A bare `ctx` parameter arrives
  `undefined`, a `500` on every request. Declare `Ctx()` in `@Params` when a handler needs the
  context; that is how the generated `create` method sets a real `201`. See
  [Decorators — The Authenticated Principal](./decorators.md#the-authenticated-principal).

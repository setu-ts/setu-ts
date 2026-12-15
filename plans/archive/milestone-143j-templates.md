# Milestone 143j — The Full-Stack and Workers Templates (`@setu-ts/cli`, `apps/cloudflare`)

> **Status:** Planning. The maintainer approved D1–D11 on 2026-12-14: D3 as revised (one
> `SETU_SOURCE_MAPS` switch, §3.3), the rest as recommended. The implementers of pieces P1–P5 are
> not chosen yet. Branch: `feat/m143j-templates`, cut from `origin/develop` at `8ffa97238`.
> `develop` and `main` are protected — all work (implementation + fixes) stays on this one branch
> until it merges via a single merge request. Lane: CLI (last CLI letter, after M143k). Ships in
> `0.14.0`.

**Dependencies on other lanes, stated first.** Every letter whose template half this one writes has
merged: M143a (PR #609), M143i (PR #611), M143o (PR #619), M143q (PR #617). This letter edits only
CLI-lane paths: `packages/cli` and `apps/cloudflare`. The hand-over notes it reads are
`m143a-handover-m143j-m143o.md`, `m143i-handover.md` and `m143o-handover-m143j.md` in the M143
shared notes folder, plus §11 of the archived M143o plan, §9 of the archived M143i plan and §11 of
the archived M143q plan.

## 0. Objective & scope

A newly scaffolded full-stack project logs a failed render once, through the application logger. It
does not report a client that leaves as a `500`, it ends a render deferred on a promise that never
settles, and it builds its server bundle with source maps. Two newly scaffolded Workers
microservices have different queue names, so a reader can wire one to call the other by following
the generated README. A newly scaffolded Workers project also has a dead-letter queue for its job
queue, a batch size that lets request/reply run concurrently, a compatibility date and flags under
which a client abort reaches the kernel, and a service-binding stanza for calling another Worker.
Every fix of M143a, M143i, M143o and M143q that needs a line in a generated file now has that line,
so a new project gets the fix without a hand edit.

- **In scope (ROADMAP rows):** V13-108, V13-109, V12-120, V13-211, V13-55, V13-110, V13-224.
- **In scope (template halves listed in the ROADMAP):** V13-111, V13-20, V13-34 (M143a); V13-11,
  V13-12, V13-200 (M143i); V13-195, V13-203, V13-205, V13-209, V13-219 (M143o); V13-231 (M143q).
- **In scope (template halves the owning plans handed over but the ROADMAP list omits; D11):**
  V13-26 and V13-43 (M143i §9), V13-197 (M143o §11, required: `queue.process()` refuses without a
  `deadLetterQueue` since M143o), the Deno `no-legacy-abort` setting (M143i hand-over, "499 rule
  restored"), `waitUntil` on the Workers `RuntimePlugin` (M143o §11 D12), the stale
  `gracefulShutdown` comment (M143i docs-claims hand-over), and the readiness half of V13-236 and
  V13-240 in the Bigtable and DynamoDB guidance (M143q §11, "M143j or M143e"; M143e did not take
  it).
- **NOT this milestone:** the cloudflare-plugin README "two Workers over a queue" passage and every
  `docs/` page (M143n, the Docs lane; §9 lists each). No plugin code: every plugin half has merged.

### 0.1 Measured on this branch (2026-12-14, source at `8ffa97238`)

Scaffolded with the branch's own CLI (`packages/cli/dist/bin.js`), in the session scratchpad:

- `new wa --template microservice --runtime cloudflare-workers`: `wrangler.toml` has queues
  `messages` and `jobs`, `max_batch_size = 1`, `compatibility_date = "2025-09-01"`,
  `compatibility_flags = ["nodejs_compat"]`, no dead-letter queue, no `[[services]]`;
  `setu.config.ts` registers `RuntimePlugin({ env, maxBodyBytes: 1_048_576 })` without `waitUntil`
  and `CloudflarePlugin({ env, ...waitUntil, messaging, queue: { binding: 'JOBS' } })`;
  `src/index.ts` switches on `case 'messages'` / `case 'jobs'`; the README says
  `wrangler queues create messages` and "Discovery is static and empty. Populate the discovery
  `services` map."
- `new fs --template full-stack --runtime node`: `vite.config.ts` sets no `sourcemap`; `start` runs
  `node … --enable-source-maps dist/main.js`; there is no `public/` and no icon link;
  `setu.config.ts` calls `context.set(csrfContext, getCsrfToken(ctx))` on every request; `main.ts`
  and `dev.ts` loop over `['SIGTERM', 'SIGINT']` and install the loop after `app.start()`.
- `new rd --template rest --runtime deno`: `check` is
  `deno check main.ts setu.config.ts && deno run -A --no-lock npm:@setu-ts/cli@0.13.0 check`; no
  `unstable` key in `deno.json`.
- Deno 2.9.6: `deno run --unstable-no-legacy-abort f.ts` runs; an unknown `--unstable-*` flag exits
  with `unexpected argument`; `"unstable": ["no-legacy-abort", "made-up-thing"]` in `deno.json` runs
  with one warning for the unknown name only.
- The workspace's wrangler is `4.153.0` with workerd `1.20261023.1`, and the CLI writes
  `wrangler: '~4.153.0'` (`packages/cli/src/templates/project-files.ts:1872`).

## 1. Contracts verified from SOURCE (not names)

| Reference                                         | Source (file:line)                                                                                | Verified surface / fact                                                                                                                                       |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RuntimeSignal`                                   | `packages/common/src/runtime.ts:41`                                                               | `'SIGTERM' \| 'SIGINT' \| 'SIGHUP'` (M143i)                                                                                                                   |
| `StartOptions.drainTimeoutMs`                     | `packages/common/src/plugin.ts:470`                                                               | optional number; default 10 000 in the kernel                                                                                                                 |
| `StartCancelledError`                             | `packages/kernel/src/index.ts:21`                                                                 | exported class; `start()` rejects with it when `stop()` is called during `start()`                                                                            |
| Kernel fatal log (V13-11)                         | `packages/kernel/src/application/application.ts:726`                                              | logs `fatal` `'Process failed'` through the logger; no template line needed                                                                                   |
| `RuntimeOptions.waitUntil`                        | `packages/runtime/src/plugin/runtime-plugin.ts:80`                                                | the module `waitUntil`; becomes `IRuntimeServices.waitUntil`; `CloudflarePlugin` falls back to it                                                             |
| Workers queue arm `maxRetries`, `deadLetterQueue` | `packages/cloudflare-plugin/src/plugin/*.ts:214-219`; README "When a job runs out"                | `deadLetterQueue` names another producer binding or `false`; `maxRetries` must equal `max_retries`; the own binding is refused at `app.start()`               |
| Workers request/reply batch                       | `packages/cloudflare-plugin/README.md:279`, `:295`                                                | the documented stanza is `max_batch_size = 10`, `max_batch_timeout = 0`                                                                                       |
| Calling another Worker                            | `packages/cloudflare-plugin/README.md:620-660`                                                    | `[[services]]` with `binding`/`service`; `script_name` for another Worker's DO class; the harness lists the other Worker                                      |
| `WorkersCron` logger                              | `packages/cloudflare-plugin/src/cron/workers-cron.ts:85`                                          | `constructor(options?: WorkersCronOptions)`; README shows `new WorkersCron({ logger })`                                                                       |
| Workers rooms                                     | `packages/cloudflare-plugin/README.md:518-523`                                                    | without the `durableObject` arm, `ws.room()` throws `WebSocketRoomsUnavailableError` on Workers                                                               |
| `getCsrfToken`                                    | `packages/session-plugin/src/csrf/token.ts:63`                                                    | `(ctx: IRequestContext) => string`; since M143a a call marks the response per-visitor                                                                         |
| Bigtable `apiEndpoint`, `readinessEntity`         | `packages/database-plugin/src/adapters/bigtable/bigtable-client.ts:46`, `bigtable-adapter.ts:178` | an endpoint turns SDK metrics off (`:367`); readiness reads `readinessEntity` or the first table                                                              |
| React Router `streamTimeout`                      | `react-router@8.5.1` `server-runtime/build.d.ts:77`, `single-fetch.js:173`                        | `ServerEntryModule.streamTimeout?: number`; turbo-stream encoding stops at it, default 4950 ms                                                                |
| Full-stack entry today                            | `packages/cli/src/templates/full-stack-app-files.ts:117-200`                                      | `onError() { didError = true; }`, `signal: request.signal`, `await stream.allReady`; exported `handleError` logs `'SSR request failed'` unless aborted or 404 |
| Generated shutdown loop                           | `project-files.ts:830`, `full-stack-build-files.ts:480`                                           | `['SIGTERM', 'SIGINT']`, installed after `boot()` resolves                                                                                                    |
| Bigtable/DynamoDB guidance                        | `packages/cli/src/commands/add.ts:2954-2956`                                                      | printed `{ region, entities: {} }` and `{ projectId, instance, tables: {} }`                                                                                  |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                          | Resolution (picked side)                                     | Doc deliverable (same PR)                                |
| --- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------- |
| C1  | ROADMAP M143j half list omits V13-26, V13-43, V13-197, V13-236, V13-240, which the owning plans handed to M143j                   | The plans (D11)                                              | ROADMAP M143j "Half of a row owned elsewhere" gains them |
| C2  | `PUBLIC_API.md` "The two drain numbers, in one place" says the generated entry does not pass `drainTimeoutMs` yet                 | The code after this letter: it passes 10 000                 | That sentence                                            |
| C3  | `project-files.ts:784` says `app.start({ gracefulShutdown: true })` is "deferred to M40"; no such option exists                   | The kernel: the drain bound is `StartOptions.drainTimeoutMs` | That JSDoc                                               |
| C4  | `rest.ts:76-83` lists "cors (200), security-headers (250)"; since M143a security headers run at 10 and CORS at 125                | The code                                                     | That comment (V13-34)                                    |
| C5  | `apps/cloudflare/wrangler.toml:21` and the microservice template write `max_batch_size = 1`; the cloudflare-plugin README says 10 | The README                                                   | Both files (V13-205)                                     |

## 3. Design decisions

The decision tables (five columns, with the frameworks compared) went to the maintainer in the
session. All eleven were approved on 2026-12-14; D3 was revised before approval to add an opt-out
("People won't always want to ship code that is readable").

### 3.1 The render is bounded (V13-109, D1)

- **Decision:** `entry.server.tsx` exports `export const streamTimeout = 5_000;` and renders under
  `AbortSignal.any([request.signal, AbortSignal.timeout(streamTimeout + 1_000)])`, so React Router's
  data stream and the render share one bound: a loader promise that is RETURNED — deferred data
  streamed with `<Await>` — ends the render one second after the data stream stops. A loader that
  AWAITS a promise that never settles holds the request before the entry runs, so the bound does not
  apply. `await stream.allReady` stays (the template's stated default). The JSDoc says how to change
  the number.
- **Why:** React Router's own default entry exports `streamTimeout` and aborts at
  `streamTimeout + 1000`. Without the export the data stream stops at 4950 ms while the render
  waits, which is the finding's "renders on the server but hydrates as Something went wrong".
- **Test home:** `full-stack-app-files` unit test (rendered text); scaffold-runs full-stack case
  with a loader that defers a never-settling promise: the response completes within 7 s.

### 3.2 Render errors are logged once, and a client that leaves is not a 500 (V13-108, V13-110, D2)

- **Decision:** `onError(error)` sets `didError`, calls the module's own exported `handleError` with
  `{ request, context: loadContext }` once the shell has rendered, and keeps an error from before
  the shell until it resolves. The kept list is the V13-108 fix: a component that throws inside a
  `<Suspense>` boundary before the shell is ready makes React render the fallback and the render
  RESOLVE, so React Router reports nothing and the old entry answered 500 with no log line. A render
  that rejects — a throw outside any boundary — is still reported by React Router itself through
  `handleError`, and the entry stays out of that path: one failure, one log line. `handleError`
  already skips an aborted request. When `request.signal.aborted` is true, `onError` sets neither:
  the status stays as React Router chose, and the request log records 499 from the kernel (M143i).
  An abort by the render timeout (§3.1) is not a client abort, so it is logged and answers 500.
- **Why:** one log implementation for loader, action and render failures; the shell-rendered guard
  is what keeps a shell error from being logged twice.
- **Test home:** scaffold-runs full-stack case: a component that throws inside `<Suspense>` gives
  exactly one `SSR request failed` log line and 500; a client that aborts mid-render gives no error
  line and a request log with 499, not 500.

### 3.3 Server source maps, with one opt-out (V13-55, D3)

- **Decision:** server source maps are on by default and carry no source text; one environment
  variable, `SETU_SOURCE_MAPS=off`, turns them off for both builds.
  - The generated `vite.config.ts` sets `environments.ssr.build.sourcemap` to `true` unless
    `process.env.SETU_SOURCE_MAPS === 'off'`, and sets `sourcemapExcludeSources: true` (Rollup's
    `output.sourcemapExcludeSources`) so a map names files and lines but holds no source text. The
    client build keeps no maps in every case.
  - `setu build` (`commands/build.ts:215`, today a fixed `sourcemap: true`) reads the same variable:
    on, it writes `dist/main.js.map` with `sourcesContent: false`, chaining the SSR map so a stack
    names `app/routes/<file>.tsx:<line>`; off, it writes no map and removes `dist/*.map` and
    `build/server/*.map` left by an earlier build. Any value other than `off` or unset is refused
    with a usage error naming the variable and the one accepted value.
  - The generated README and `docs/cli.md` (`setu build`) describe the switch; `start` and the image
    keep `--enable-source-maps`, which is harmless without a map.
- **Why:** the finding is about server stacks; a client map under `/assets` would expose the source
  to every visitor, and a map with source text makes the image's code readable. One switch read by
  both builds cannot leave one map behind, which a flag on `setu build` plus a `vite.config.ts` edit
  could.
- **Test home:** `commands/build` unit tests (on: map written without `sourcesContent`; off: no map
  and stale maps removed; an invalid value refused); `full-stack-build-files` unit test (rendered
  config); scaffold-runs full-stack production-start case: a loader that throws logs a stack naming
  the route file, and with `SETU_SOURCE_MAPS=off` `dist/` and `build/server/` hold no `.map`.

### 3.4 CSRF token on demand and a favicon (V13-111, V13-20 halves)

- **Decision:** as the M143a plan X1/X2 specify:
  `context.set(csrfContext, () => getCsrfToken(ctx))`, the `csrfContext` key typed `() => string`,
  the generated `getCsrfToken(context)` calling it; `public/favicon.svg` and
  `<link rel="icon" href="/favicon.svg" type="image/svg+xml">` in `app/root.tsx`.
- **Why:** decided in M143a (maintainer, 2026-11-22).
- **Test home:** scaffold-runs full-stack case: anonymous `/` has no `Set-Cookie`; a signed-in page
  and its `.data` answer `private, no-store`; `/favicon.svg` 200 with no `Set-Cookie`;
  `GET /missing.png` 404 with no `Set-Cookie`.

### 3.5 Process entries (V13-12, V13-26, V13-43; D4)

- **Decision:** the generated `main.ts` and the full-stack `dev.ts` loop over
  `['SIGTERM', 'SIGINT', 'SIGHUP']`, install the loop before `app.start()` (resolving the logger at
  signal time), and pass `drainTimeoutMs: 10_000` to `app.start()`. The start catch treats
  `error instanceof StartCancelledError` (imported from `@setu-ts/kernel`, already a dependency of
  every generated project) as a clean stop: one info line, exit 0. The stale `gracefulShutdown`
  JSDoc is replaced.
- **Why:** with the loop installed after start, nothing can cancel a start, so a catch for
  `StartCancelledError` alone would be a dead branch. 10 000 for the kernel plus 10 000 for a queue
  drain plus 5 s of hooks fits the generated 30 s grace minus the 5 s pre-stop sleep, with or
  without `QueuePlugin` (maintainer, 2026-12-14: 10 s everywhere).
- **Test home:** `project-files` unit tests (rendered text); scaffold-runs case: SIGHUP exits 0 with
  the shutdown line; SIGTERM during a start held open by a plugin exits 0 with no "Startup failed".

### 3.6 Deno: no legacy-abort notice, and a locked check (V12-120; D5, D6)

- **Decision (D5):** every generated Deno `deno.json` carries `"unstable": ["no-legacy-abort"]`,
  which covers `start`, `start:dev`, `start:debug`, the devtool task and the image's `deno run`
  because each runs inside the project. A Deno without that feature warns and runs. The probe at
  implementation confirms the setting removes the notice on Deno 2.9.6 and that the request signal
  still aborts on a client that leaves.
- **Decision (D6):** `deno.json` imports `@setu-ts/cli` at the exact version, and `check` runs
  `deno run --allow-read --allow-env --allow-run --allow-sys npm:@setu-ts/cli check` with the
  project lock: the CLI and its dependencies resolve from `deno.lock` and fall under the cooldown
  (the `@setu-ts/*` exemption stays, for release-day installs). The permission list is the measured
  minimum, and the implementation probe (M143j fix 2) records the result: a full-stack `check`
  compiles every page with esbuild, whose API starts its native binary by absolute path, so the
  spawn needs the unscoped `--allow-run` — a scoped `--allow-run=esbuild` still fails every page
  with `setu.E018`. A REST project needs no spawn and passes with or without the grant, but the
  command is rendered from the runtime alone, so every Deno project's `check` carries it.
- **Why:** the flag form fails outright on a Deno without the feature; the config form does not. The
  register's remaining V12-120 gap is the unlocked transitive resolution and `-A`.
- **Test home:** `root-settings`/`project-files` unit tests; scaffold-runs Deno cases run `check`
  and boot without the notice.

### 3.7 Workers: queue names, dead-letter queue and batch size (V13-211, V13-197, V13-205; D7, D8)

- **Decision (D7):** queue names derive from the project name: `<name>-messages`, `<name>-jobs`,
  `<name>-jobs-dlq`, in `wrangler.toml`, in `src/index.ts`'s `switch`, and in the README's
  `wrangler queues create` lines. The generated README gains a "Calling another Worker" section: a
  service binding for HTTP calls (§3.8), and for messaging, which producer points at which queue and
  that the responder's `REPLY_INBOX` takes `script_name = "<caller>"`.
- **Decision (D8):** the job queue gets a dead-letter queue: a `JOBS_DLQ` producer on
  `<name>-jobs-dlq`, `queue: { binding: 'JOBS', maxRetries: 3, deadLetterQueue: 'JOBS_DLQ' }`, and
  the `jobs` consumer stanza `max_retries = 3` and `dead_letter_queue = "<name>-jobs-dlq"`, as the
  cloudflare-plugin README stanza does. The `messages` consumer gets `max_batch_size = 10`, with the
  README's reason in the comment, and the commented consumer stanza in every Workers `wrangler.toml`
  gains `max_batch_size = 10`. `apps/cloudflare/wrangler.toml` follows.
- **Why:** each queue has exactly one consumer Worker, so two scaffolds with fixed names collide;
  `process()` refuses a Workers queue with no dead-letter target since M143o; a batch of one makes
  every request wait for the one before.
- **Test home:** `microservice` unit test (rendered `wrangler.toml` and entry); scaffold-runs
  Workers case: `setu g job` then `npm test` boots on workerd and the job runs; two scaffolds `a`
  and `b` have disjoint queue names.

### 3.8 Workers: service bindings over static discovery (V13-224, V13-209; D9)

- **Decision:** every Workers `wrangler.toml` gains a commented `[[services]]` stanza and a
  commented `script_name` line, with one comment line saying that one Worker calls another through a
  service binding. The microservice README replaces "Populate the discovery `services` map" with:
  between Workers use a service binding (`bindings.service('NAME')`); the static map is for services
  outside Cloudflare. The generated `test/support/server.ts` says a bound Worker must be listed in
  `createTestHarness({ workers })`. No `global_fetch_strictly_public` flag.
- **Why:** the flag routes Worker-to-Worker calls over the public internet and changes every
  `fetch`; the binding is the platform's way and the plugin already serves it.
- **Test home:** `project-files` unit test (rendered stanza and harness comment).

### 3.9 Workers: compatibility date, request signal and `waitUntil` (V13-200, V13-203; D10)

- **Decision:** `compatibility_date = "2026-10-23"` (the pinned workerd `1.20261023.1`'s own date,
  which local `wrangler dev` accepts) and
  `compatibility_flags = ["nodejs_compat", "enable_request_signal"]` in every generated Workers
  `wrangler.toml` and in `apps/cloudflare/wrangler.toml`. The date lives in one constant beside the
  wrangler pin, so a wrangler bump moves both. The Workers `RuntimePlugin` receives `waitUntil`
  through `RUNTIME_WIRING.workersArgs` in `rest.ts:26`, shared by every Workers template, and the
  `CloudflarePlugin` call drops its own (it falls back to the runtime's, M143o D12).
- **Why:** `enable_request_signal` is default only from 2026-11-17, past the pinned workerd; the
  WebSocket close fix (V13-203) wants a date on or after 2026-04-07.
- **Test home:** `project-files` unit test; the Workers scaffold-runs cases boot on workerd with the
  new date.

### 3.10 Generators and guidance (V13-195, V13-219, V13-231, V13-236, V13-240, V13-34)

- **Decision:** `setu g ws-route` on a Workers project writes a comment that rooms need
  `CloudflarePlugin({ durableObject })`, and `setu add websocket` on Workers prints that arm. The
  cron comment shows `new WorkersCron({ logger })` with the logger resolved from `app.services`. The
  Bigtable guidance prints `{ projectId, instance, apiEndpoint, tables: {} }` with a line that
  `apiEndpoint` comes from `BIGTABLE_EMULATOR_HOST` when set; the Bigtable and DynamoDB guidance
  name `readinessEntity`. The `rest.ts` priority comment reads security-headers 10, CORS 125.
- **Why:** each is the owning plan's stated text (M143o §11, M143q §11, M143a X3).
- **Test home:** `ws-route`, `add` and `rest` unit tests.

### 3.11 Scope (D11)

- **Decision:** the halves in §0 "omits" are in scope, and the ROADMAP list is corrected (C1).
- **Why:** V13-197 is required (a Workers job processor fails boot without it); the rest are one
  line each in files this letter already edits.
- **Test home:** the tests named in §3.5, §3.6, §3.7 and §3.10.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none. No `src/index.ts` export of any package changes. A project
generated before this letter keeps working; `docs/upgrading.md` gets one step per generated-file
change a reader must copy (queue names and dead-letter queue on Workers, `streamTimeout`, the Deno
`check` script).

| Exported symbol | Kind | Consumer / real code path that READS it |
| --------------- | ---- | --------------------------------------- |
| None (checked)  | —    | No package export is added or removed   |

### 4.1 Options — every option names its consumer

| Option                                      | Consumer                                                  | Behavior (per implementation)                                                                  |
| ------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `streamTimeout` (generated export)          | React Router `single-fetch.js:173`; the entry             | bounds the data stream; the entry aborts at +1 s                                               |
| `drainTimeoutMs: 10_000` (generated call)   | kernel `stop()`                                           | drain bound                                                                                    |
| `deadLetterQueue`, `maxRetries` (generated) | `WorkersQueue`                                            | exhausted job sent to `JOBS_DLQ`                                                               |
| `waitUntil` on `RuntimePlugin` (generated)  | `IRuntimeServices.waitUntil`, `CloudflarePlugin` fallback | keeps post-response work alive                                                                 |
| `SETU_SOURCE_MAPS` (environment)            | generated `vite.config.ts`; `setu build`                  | `off`: no server maps, stale ones removed; unset: maps without source text; other: usage error |

## 5. Implementation files

| File                                                                                           | Purpose                                                                                                               |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `packages/cli/src/templates/full-stack-app-files.ts`                                           | entry.server bound and error logging; `csrfContext` getter type; icon link                                            |
| `packages/cli/src/templates/full-stack.ts`                                                     | `populateLoadContext` getter; `public/favicon.svg`; Deno check                                                        |
| `packages/cli/src/templates/full-stack-build-files.ts`                                         | SSR `sourcemap`; dev entry signals, drain, start-cancel                                                               |
| `packages/cli/src/templates/project-files.ts`                                                  | entry signals, drain, start-cancel; `wrangler.toml` date, flags, stanzas, cron comment; Deno `check`; harness comment |
| `packages/cli/src/templates/root-settings.ts`                                                  | `unstable: ["no-legacy-abort"]`; `@setu-ts/cli` import                                                                |
| `packages/cli/src/templates/microservice.ts`                                                   | queue names, DLQ, batch size, `waitUntil` on `RuntimePlugin`, README section                                          |
| `packages/cli/src/templates/rest.ts` (Workers piece)                                           | `RUNTIME_WIRING.workersArgs` gains `waitUntil` (every Workers template); priority comment                             |
| `packages/cli/src/schematics/ws-route.ts`                                                      | Workers room comment                                                                                                  |
| `packages/cli/src/commands/build.ts`                                                           | `SETU_SOURCE_MAPS`: maps without source text, or none, and stale maps removed                                         |
| `packages/cli/src/commands/add.ts`                                                             | Bigtable/DynamoDB guidance; websocket on Workers                                                                      |
| `apps/cloudflare/wrangler.toml`                                                                | date, flags, batch size                                                                                               |
| `CHANGELOG.md`, `docs/upgrading.md`, `docs/cli.md`, `PUBLIC_API.md`, `ROADMAP.md`, `CLAUDE.md` | one entry each; `SETU_SOURCE_MAPS` in `docs/cli.md`; C1, C2; status flip                                              |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                                                                                                                   | src covered                                                             | Key assertions                                                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/cli/test/unit/templates/full-stack-app-files.test.ts`, `unit/full-stack-template.test.ts` (existing)                                                              | `full-stack-app-files.ts`, `full-stack.ts`, `full-stack-build-files.ts` | rendered entry (`streamTimeout`, combined signal, `onError` rule), vite config with the switch, CSRF getter, favicon, dev-entry signals                                                                                                                 |
| `packages/cli/test/unit/build-command.test.ts` (existing)                                                                                                                   | `commands/build.ts`                                                     | map without `sourcesContent`; `off` writes none and removes stale maps; an invalid value refused                                                                                                                                                        |
| `packages/cli/test/unit/templates/project-files.test.ts`, `unit/project-files-scripts.test.ts`, `unit/project-files-check.test.ts`, `unit/root-settings.test.ts` (existing) | `project-files.ts`, `root-settings.ts`                                  | signal list, `drainTimeoutMs`, cancel branch, loop before start, Deno `check` and `unstable`, wrangler date/flags/stanzas, cron comment, harness comment                                                                                                |
| `packages/cli/test/unit/templates/runtime-swaps.test.ts`, `unit/new-command.test.ts` (existing)                                                                             | `microservice.ts`, `rest.ts`                                            | queue names from the project name, DLQ, batch size, `waitUntil` on `RuntimePlugin` only, priority comment                                                                                                                                               |
| `packages/cli/test/unit/schematics/ws-route.test.ts`, `unit/add-*.test.ts` (existing; a new `add-guidance.test.ts` if no file covers the database guidance)                 | `schematics/ws-route.ts`, `commands/add.ts`                             | Workers room comment, `add websocket` on Workers, Bigtable/DynamoDB guidance                                                                                                                                                                            |
| `packages/cli/test/e2e/scaffold-runs-cases.ts` (+ the four shards), written once by P6 after P1–P4 land                                                                     | generated output, booted                                                | the rows in §3: abort 499, one render error line, bound, stack names the route and no map with the switch off, no cookie on anonymous `/` and favicon, SIGHUP, cancelled start, Deno check, Workers job with DLQ on workerd, two scaffolds' queue names |

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m143j-templates
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
setu-suite-queue timeout 7200 pnpm run ci:local --shard cli   # never the CLI unsharded
pnpm run release:publish --dry-run
```

The merge gate in `CLAUDE.md` runs on the exact head: full
`ci:local --include compat --include node-build`, `check:versions`, `audit:ci`, `check:browser`,
`test:deno-lane`, the CodeRabbit CLI run, code-review and docs-claims passes. `check:deploy` runs
because the Deno image command and Workers output change. No `package.json` of a package changes, so
`release:verify` does not run.

## 8. Risks & mitigations

- A newer `compatibility_date` turns on workerd behaviour changes between 2025-09-01 and 2026-10-23
  → the Workers scaffold-runs cases and `workers-bundle-e2e` boot and test on workerd before the
  date lands; any change that breaks a generated project is named in the merge request.
- The render-error dedupe rule (§3.2) depends on React Router reporting shell errors itself → the
  scaffold-runs case asserts exactly one line for a shell error and for a Suspense error.
- `@setu-ts/cli` in `deno.json` makes `deno install` fetch the CLI's dependencies → measured and
  stated in the merge request; the `check` task already downloaded them on every run.
- A wrangler bump without a date bump leaves an old date → one constant holds both, with a unit test
  that they match.

## 9. Out of scope

- The cloudflare-plugin README passage on two Workers over a queue (shared reply inbox,
  `script_name`), `docs/runtime-deployment.md` WebSocket and accessor lines, `docs/deployment.md`
  SIGHUP and `drainTimeoutMs`, and the `docs/` signal loops: M143n.
- Plugin code of any lane: every plugin half has merged.

## 10. Design security review

**Status:** completed 2026-12-14, AFTER implementation. The committed-tree audit of `e7677e2b9`
found the plan had none (its finding F1, blocking); this section is that review, written from the
design decisions above, and the audit is re-checked against it. It does not restate the audit's
results as obligations met.

**Reviewed flows.**

1. A full-stack page renders: kernel catch-all → React Router → `entry.server.tsx`
   `renderToReadableStream` under `AbortSignal.any([request.signal, timeout])`; render errors go to
   `onError` and `handleError` (§3.1, §3.2).
2. A browser posts a form to a page action: session form-CSRF middleware → action; the page reads
   its token through the `csrfContext` getter only when it renders a form (§3.4).
3. `setu build` and the generated `vite.config.ts` emit server maps unless `SETU_SOURCE_MAPS=off`;
   with `off`, `setu build` sweeps maps an earlier build left (§3.3).
4. A generated entry (`main.ts`, `dev.ts`, `main.dev.ts`) installs its SIGTERM/SIGINT/SIGHUP loop,
   then calls `app.start({ drainTimeoutMs })`; a signal during start cancels it (§3.5).
5. A Workers project: `setu new` derives queue names from the project name into `wrangler.toml`,
   `src/index.ts` and the README; the platform delivers batches to the generated `switch`, retries a
   failing batch up to `max_retries` and moves an exhausted job to `<name>-jobs-dlq`; the Worker
   passes `waitUntil` to `RuntimePlugin` and runs with `enable_request_signal` (§3.7, §3.9).
6. `setu devtool enable` merges the devtool's imports and tasks into a Deno project's `deno.json`:
   the `check` task's permissions and lockfile, and the exact `npm:@setu-ts/cli` pin, refusing a
   foreign pin (§3.6). The generated `main.dev.ts` binds the loopback diagnostics connector beside
   the app, under the same signal loop as flow 4.
7. A Deno project's generated Dockerfile builds (`compose.ts`): the `frontend` stage's first RUN,
   which mounts the `.npmrc` build secret, reads the member's `imports["npm:@setu-ts/cli"]` pin,
   writes it to `.setu-check-cli` only when it starts with `npm:@setu-ts/cli@`, and caches it with
   `deno cache --node-modules-dir=none` through `deno.lock`; the `check` stage then runs that cached
   CLI with no secret mounted.

**Assets.** Application source text; each visitor's session cookie and CSRF token; request data on
an SSR render (query string, cookies, `Authorization` and other headers); server error text and
stacks; the port and process state during start and stop; queued messages; the developer's project
files outside the build directories; the developer's `deno.json` and the loopback diagnostics
connector's port; the registry token in the `.npmrc` build secret and the integrity of `deno.lock`.

**Attackers.**

- Any visitor reading publicly served files, including guessed `.map` paths and traversal forms.
- A cross-site page driving a victim's browser at a page action.
- A client sending hostile URLs, headers and cookies, or disconnecting mid-render, many times.
- Whoever can read the log pipeline, the image or the build output.
- An operator or CI value of `SETU_SOURCE_MAPS` that is not `off` (`OFF`, `false`, padded, control
  characters).
- A project tree holding links out of the project in `dist/` or `build/server/`.
- A project name chosen to inject into TOML, TypeScript or shell lines.
- A hostile `deno.json` (`__proto__`, `constructor` keys, a foreign CLI pin) met by the devtool
  merge.
- A crafted `deno.json` pin or a tampered `deno.lock` met by the Deno image build (flow 7).

**Approved budgets.** A render whose deferred (returned) loader promises never settle lives at most
`streamTimeout + 1_000` ms (6 s); a loader that awaits a promise that never settles is not bounded
here (§3.1); a stack in the `SSR request failed` record is capped at 8,192 characters; one record
per failed request.

**Obligations on the committed-tree audit.**

1. Plant a canary in app source; prove no map (server or `dist/`) and nothing under `build/` or
   `dist/` carries it, and that no client map is emitted.
2. With `off`, no `.map` remains in any build directory, including one left by an earlier build;
   every value other than unset, empty or `off` is refused by both `setu build` and the generated
   Vite config before anything is written.
3. The stale-map sweep never deletes outside the project: a link out of the project is refused and
   its target survives; a link loop fails closed.
4. On the running production server, `.map` paths (with `../`, `%2e`, `%2f` forms) are not served.
5. Two visitors get distinct tokens and neither sees the other's; a missing, foreign, forged or
   cookie-less token is refused; anonymous `/`, `/favicon.svg` and a 404 asset set no cookie.
6. Canaries in the query string, cookies, `Authorization` and a custom header reach no log line; a
   loader throw, a Suspense throw before the shell and the render timeout each log exactly one
   record and answer 500; a client abort logs no error, and many aborts leave the server serving.
7. In `main.ts` and `main.dev.ts`, a stop signal while `start()` is held exits 0 without binding the
   port (and releases the diagnostics connector if it is already bound); a signal after listening
   exits 0 and releases both.
8. A project name with quotes, `$(…)`, dots or over the length limit is refused before any file is
   written; a batch for an unknown queue throws (retried, not dropped); an exhausted job reaches
   `<name>-jobs-dlq`. Workers `waitUntil` lifetime and request-signal abort are named as support
   limits where they are not driven on workerd.
9. The devtool merge keeps `__proto__` and `constructor` keys as plain data and refuses a foreign
   `npm:@setu-ts/cli` pin before writing.
10. Each control above has a negative control: remove it and observe the probe fail.
11. In the Deno image build, a crafted pin (`$(…)`, backticks, quotes, a newline, extra flags)
    reaches `deno` as one argument and runs nothing; a foreign, lookalike, unpinned or non-string
    pin caches no CLI; a canary token in `.npmrc` reaches no layer, cache or lock file; a tampered
    `deno.lock` integrity fails the build; the `check` stage runs the cached CLI with no token and
    no registry.

**Findings table.**

| #   | Threat                                            | Resolution (a claim the audit checks)                                                                                                                |
| --- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1  | Source text published in maps                     | `sourcemapExcludeSources: true` (Vite) and `sourcesContent: false` (`setu build`); no client maps                                                    |
| T2  | Maps left behind after opting out                 | `off` stops emission; `setu build` sweeps `dist/` and `build/server/`; React Router empties `build/`                                                 |
| T3  | A mistyped opt-out silently ignored               | one refusal (`sourceMapsRefusal()`) in `setu build` and the generated Vite config                                                                    |
| T4  | Sweep deleting outside the project                | `assertInsideProject` on every path the sweep removes                                                                                                |
| T5  | Another visitor's CSRF token in a page            | the getter reads the token from the per-request load context, only when a form renders                                                               |
| T6  | Session cookie on anonymous, cacheable pages      | the token is created lazily, so pages without a form set no cookie                                                                                   |
| T7  | Request data or secrets in error logs             | the record carries `pathname`, request id, `describeError` and a masked, capped stack only                                                           |
| T8  | Abort or slow deferred data holding renders open  | `AbortSignal.any` with a 6 s bound on returned promises (an awaited loader is not bounded); a client abort returns before logging                    |
| T9  | Server left listening after a stop signal         | the loop is installed before `start()`; `StartCancelledError` exits 0                                                                                |
| T10 | Injection through the project name                | the name rule and the Workers length limit refuse it before any write                                                                                |
| T11 | Messages dropped on an unknown queue              | the generated `switch` throws in `default`, so the platform retries                                                                                  |
| T12 | Prototype keys or a foreign pin in `deno.json`    | `Object.hasOwn` in the merge; the pin check refuses before any write                                                                                 |
| T13 | App or connector left listening after a signal    | `main.dev.ts` uses the same loop before `start()`; `stop()` closes the connector                                                                     |
| T14 | Registry token or a foreign CLI in the Deno image | the pin is read from `imports` and prefix-checked, passed as one quoted argument, and cached through `deno.lock`; the `check` stage mounts no secret |

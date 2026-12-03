# Milestone 145 — Scheduler ergonomics (`@setu-ts/scheduler-plugin`, `@setu-ts/common`, `@setu-ts/decorator-plugin`)

> **Status:** Complete (MR !5). Branch: `feat/145-scheduler-time-zones`. `develop` and `main` are
> protected — all work (implementation + fixes) stays on this one branch until it merges via a
> single PR.

## 0. Objective & scope

A cron job can run at a fixed local time in a named IANA time zone, and the scheduler is easy to
reach for in the common cases. Today `SchedulerPlugin` throws for any `timezone` other than `'UTC'`
(`packages/scheduler-plugin/src/plugin/scheduler-plugin.ts:68-71`), so a job meant for 03:00 in
Berlin has to be written as `0 2 * * *` in winter and `0 1 * * *` in summer — it drifts an hour at
each daylight-saving change. This milestone adds a plugin-wide default zone and a per-job zone for
cron jobs, with a stated and tested rule for skipped and repeated local times; a typed constant of
common 5-field expressions; a `@Delay` decorator beside `@Cron` and `@Every`; and a README that
leads with the decorator and `jobs` forms instead of resolving the capability by hand.

The boundary: zones apply to **cron** jobs only. `every` stays an elapsed-time interval on the epoch
grid and `delay` stays a duration; neither has a wall clock to be zoned.

- **In scope:**
  - `CronScheduleOptions<T>` in `@setu-ts/common` (`ScheduleOptions<T>` plus `timeZone?: string`),
    taken by `IScheduler.cron()`.
  - `SchedulerPlugin({ timeZone })` as the default zone for every cron job (renamed from the
    UTC-only `timezone`), and `timeZone` on the `cron` arm of `SchedulerJobDefinition`.
  - Zone-aware next-fire computation in `packages/scheduler-plugin/src/cron/` with the DST rule in
    §3.3, resolved through `Intl.DateTimeFormat` only.
  - `CRON_PRESETS` in `@setu-ts/common`.
  - `@Delay(delayMs, options?)` in `@setu-ts/decorator-plugin`, mapping to `scheduler.delay()`;
    `@Cron` takes `CronScheduleOptions`.
  - `packages/scheduler-plugin/README.md` reordered; time zones and presets documented there, in
    `PUBLIC_API.md`, the two agent cards, `docs/decorators.md`, `docs/migration-nestjs.md` and
    `CHANGELOG.md`.
  - A runnable example, `apps/data-retention` (§3.10): a data-retention purge as a zoned `@Cron`
    job, batched by keyset cursor, files before records, with a legal hold and an audit entry per
    run, on the memory database and memory storage. Offered through `setu new --example` and listed
    wherever the other examples are. Added at the user's request on 2026-12-03: purging stays
    application code, and this is its documented pattern.
- **NOT this milestone:**
  - A retention or purge plugin. Purging stays application-owned; the example is the pattern.
  - Time zones for `QueuePlugin` recurring jobs
    (`packages/queue-plugin/src/scheduler/cron-calculator.ts` is a separate UTC copy). Not opened;
    listed as a follow-up in the PR description, no ROADMAP entry until the maintainer asks.
  - 6-field (seconds) cron expressions, `L`/`W`/`#` modifiers and named months/days. The grammar is
    unchanged.
  - Cloudflare Workers: `SchedulerPlugin` refuses registration there (`SchedulerUnavailableError`,
    X9-2), and Cron Triggers are UTC by platform. Nothing here runs on Workers (§3.5).

## 1. Contracts verified from SOURCE (not names)

| Reference                                 | Source (file:line)                                                             | Verified surface / fact                                                                                                                                                                                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ScheduleOptions<T>`                      | `packages/common/src/services/scheduler.ts:65`                                 | `{ data?: T; retry?: RetryOptions }` — no zone field. Shared by `cron`/`every`/`delay`.                                                                                                                                                                           |
| `IScheduler.cron/every/delay`             | `packages/common/src/services/scheduler.ts:91,107,125`                         | Each takes `options?: ScheduleOptions<T>`; `cron` JSDoc says "5-field cron expression (UTC)". `getNextRun` returns epoch ms.                                                                                                                                      |
| `IScheduler` implementors                 | `grep "implements IScheduler"` over `packages/`                                | Only `SchedulerService` (`scheduler-service.ts:85`) and its subclass `BehaviorChainSchedulerService` (`scheduler-plugin.ts:341`); test fakes in decorator-plugin. Messaging and idempotency plugins only CALL `every()`.                                          |
| UTC-only refusal                          | `packages/scheduler-plugin/src/plugin/scheduler-plugin.ts:68-71`               | `options?.timezone ?? 'UTC'`; anything else throws `Error('Non-UTC timezones are not supported in this release')` at factory call.                                                                                                                                |
| `SchedulerPluginOptions.timezone`         | `packages/scheduler-plugin/src/interfaces/index.ts:64`                         | `timezone?: string`, read only by the refusal above.                                                                                                                                                                                                              |
| `SchedulerJobDefinition` cron arm         | `packages/scheduler-plugin/src/interfaces/index.ts:198-215`                    | `{ trigger: 'cron'; name; expression; handler; data?; retry? }`.                                                                                                                                                                                                  |
| `scheduleDefinition`                      | `packages/scheduler-plugin/src/plugin/scheduler-plugin.ts:475`                 | Builds `ScheduleOptions` from `data`/`retry` only, then calls `service.cron/every/delay`. Errors are wrapped by `scheduleDeclaredJob` with the declared index and job name.                                                                                       |
| `BehaviorChainSchedulerService.cron`      | `packages/scheduler-plugin/src/plugin/scheduler-plugin.ts:366-380`             | Passes `options` through unchanged to `super.cron` — a zone on `options` reaches the service with no change here (the override's parameter type changes to `CronScheduleOptions<T>`).                                                                             |
| `SchedulerServiceOptions`                 | `packages/scheduler-plugin/src/services/scheduler-service.ts:65-76`            | `{ logger?, ttlMs?, acquireTimeoutMs? }` — the place the plugin default zone is handed to the service.                                                                                                                                                            |
| Cron fire computation                     | `scheduler-service.ts:281` (`cron()`), `:495` (resume), `:961` (re-arm)        | All three call `cronNextMs(entry.expression, runtime.now())`. The expression is re-parsed on every call. `CronRegistryEntry` (`interfaces/index.ts`) carries `expression` only.                                                                                   |
| `cronNextMs`                              | `packages/scheduler-plugin/src/cron/cron-parser.ts:145`                        | Validates and parses 5 fields, scans with `getUTC*`/`setUTC*` from `fromMs + 60000`, returns the next minute boundary; day-of-month and day-of-week combine by union when both are restricted. Not exported from `src/index.ts`.                                  |
| Time source                               | `scheduler-service.ts:82-83`                                                   | All wall-clock reads are `runtime.now()`; timers are `runtime.setTimeout`. The zone layer only converts instants; it never reads a clock.                                                                                                                         |
| Workers refusal                           | `packages/scheduler-plugin/src/plugin/scheduler-plugin.ts:157-158`             | `register()` throws `SchedulerUnavailableError` when `runtime.platform() === 'cloudflare-workers'`, before any job is read.                                                                                                                                       |
| `@Cron` / `@Every`                        | `packages/decorator-plugin/src/decorators/ingress.ts:49,67`                    | Record `{ kind: 'scheduler-cron', expression, options? }` / `{ kind: 'scheduler-every', intervalMs, options? }`; both typed `ScheduleOptions`. JSDoc says "UTC cron job". There is no one-shot decorator.                                                         |
| `IngressMetadata`                         | `packages/decorator-plugin/src/metadata/metadata-store.ts:188-199`             | Union arms for `scheduler-cron` and `scheduler-every`; no `scheduler-delay`.                                                                                                                                                                                      |
| Ingress registration                      | `packages/decorator-plugin/src/plugin/ingress-registration.ts:128-129,281-325` | Kinds allowed under `@UseIngressBehaviors` listed at 128; `scheduler-cron` → `scheduler.cron(handlerName, expression, wrapped, options)`, `scheduler-every` likewise. Scheduler errors are not wrapped: a refusal rejects `start()` naming the job (method) name. |
| Zone validation precedent                 | `packages/localization-plugin/src/plugin/localization-plugin.ts:36-50`         | `new Intl.DateTimeFormat('en', { timeZone })` inside `try`; refusal names the zone. Same mechanism reused (§3.4), not imported (plugins never import plugins).                                                                                                    |
| `common` constant rule                    | `AI_GUIDELINES.md` §2.1                                                        | `common` holds types, interfaces, constants and pure zero-dependency utilities. Existing constants are `UPPER_SNAKE` (`CAPABILITIES`, `PLUGIN_PRIORITY`, `DATABASE_PROBLEM_TYPES`).                                                                               |
| Cron consumers of one grammar             | `packages/queue-plugin/src/scheduler/cron-calculator.ts:100-140`               | Queue recurring jobs parse the same 5-field grammar (own copy). A preset in `common` serves both plugins, and neither imports the other.                                                                                                                          |
| Cross-runtime child-process proof pattern | `packages/runtime/test/integration/runtime-edges-bun-deno.test.ts:1-60`        | Bundles a fixture with esbuild (`@setu-ts/*` from `src`), runs it under `bun` and `deno` when each binary is installed; CI installs both (`.github/workflows/ci.yml:300,319` (the `node` job: Deno 2.9.6, Bun 1.4.0)).                                            |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Resolution (picked side)                                              | Doc deliverable (same PR)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | `PUBLIC_API.md` scheduler "Exports" bullet lists `SchedulerPluginOptions` as (`timezone?`, `distributedLock?`); the source also has `jobs`, `behaviors`, `diagnostics`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Source wins.                                                          | `PUBLIC_API.md` bullet lists every option, with `timeZone?`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| C2  | Fifteen places state UTC-only cron or name `timezone`: `PUBLIC_API.md` (the "`timezone` defaults to `'UTC'` … throws" paragraph and the `timezone: 'UTC'` example at :9513); `docs/plugins.md:757`; the `IScheduler` interface JSDoc (`common/src/services/scheduler.ts:74`) and its `cron` JSDoc; `SchedulerService.cron` JSDoc (`scheduler-service.ts:264`); `BehaviorChainSchedulerService.cron` `@param` (`scheduler-plugin.ts:362`); `CronRegistryEntry.expression` (`interfaces/index.ts:353`); `SchedulerPluginOptions.timezone` and the `SchedulerJobDefinition` cron-arm JSDoc (`interfaces/index.ts`); the `cron-parser.ts` module JSDoc; `@Cron` JSDoc (`ingress.ts:43`); scheduler README lines 6, 37 and the options row; scheduler `AGENT_CARD.md:39`. | Become false with this milestone; each is rewritten to the §3.3 rule. | Each one, in this PR; `docs/decorators.md` and `docs/migration-nestjs.md:969` gain `@Delay` and `timeZone`. The root test `test/scheduler-zone-claims.test.ts` (tooling member) greps `packages/*/src`, `packages/*/README.md`, `packages/*/AGENT_CARD.md`, `docs/` and `PUBLIC_API.md` for `5-field UTC`, `(UTC)` beside a cron mention, `UTC cron`, `Only 'UTC'`, `Non-UTC` and the bare word `timezone`, and expects none (`CHANGELOG.md`, `ROADMAP.md` and `plans/` excluded; `timezone` is allowed only in `packages/scheduler-plugin/src/errors.ts` and `src/plugin/scheduler-plugin.ts`, the renamed-option refusal of §3.2, an allowlist kept as data in the test), so a missed or new claim fails. |

## 3. Design decisions

### 3.1 Where the per-job zone lives

- **Decision:** a new `CronScheduleOptions<T> extends ScheduleOptions<T>` in
  `packages/common/src/services/scheduler.ts` adds `readonly timeZone?: string`. `IScheduler.cron()`
  takes `options?: CronScheduleOptions<T>`; `every()` and `delay()` keep `ScheduleOptions<T>`.
  `@Cron(expression, options?: CronScheduleOptions)` and the `cron` arm of `SchedulerJobDefinition`
  (`timeZone?: string`) carry it; `scheduleDefinition` copies it into the options it builds.
- **Why:** a zone on `every` or `delay` would be an option no code can honour. A separate type makes
  `scheduler.every(…, { timeZone })` and `@Every(…, { timeZone })` compile errors instead of silent
  no-ops. Widening `cron`'s parameter is not a compile break for an implementor (a method that
  accepts `ScheduleOptions` still accepts the subtype), so §4 records it as a behavioural
  obligation.
- **Test home:** `scheduler-time-zones.test.ts` (per-job zone reaches the fire time),
  `job-registration.test.ts` (`jobs` cron arm with `timeZone`), `ingress-registration.test.ts`
  (`@Cron` options reach `scheduler.cron`), `barrel-exports.test.ts` in common (type exported).

### 3.2 The plugin default zone

- **Decision:** `SchedulerPluginOptions.timezone` is renamed `timeZone` (matching
  `Intl.DateTimeFormatOptions.timeZone`, the per-job field and `LocalizationPlugin`), default
  `'UTC'`. It is validated when `SchedulerPlugin(...)` is called (§3.4) and handed to the service as
  `SchedulerServiceOptions.defaultTimeZone`. `SchedulerService.cron()` uses
  `options?.timeZone ?? defaultTimeZone`, so declared jobs, decorated jobs, and imperative calls
  made by application code or another plugin all get the same default. The resolved zone is stored
  on `CronRegistryEntry` and used by every re-arm and resume.
- **Why:** two spellings for one concept in one package is a trap for an agent reading the card. The
  project is prerelease with no existing users to migrate; the rename is announced in `CHANGELOG.md`
  under Changed with the one-line migration. Maintainer decision 2026-12-03: a leftover `timezone`
  key is **refused at runtime**, not ignored. `SchedulerPlugin(...)` checks
  `Object.hasOwn(options, 'timezone')` before anything else and throws `SchedulerOptionRenamedError`
  (internal, not exported; extends `Error`, `name` set) with the message "SchedulerPlugin: the
  'timezone' option was renamed to 'timeZone' in 0.14.0; pass timeZone instead", whatever the value,
  so a JavaScript or config-built caller cannot silently fall back to UTC. The key is not on the
  TypeScript type, so the check reads the options as a plain record.
- **Test home:** `scheduler-plugin.test.ts` (default `'UTC'`, a valid zone accepted, an invalid one
  refused at factory call; `{ timezone: 'UTC' }`, `{ timezone: 'Europe/Berlin' }` and
  `{ timezone: 'UTC', timeZone: 'UTC' }`, passed as an untyped record, each throw the renamed-option
  error naming `timeZone`), `scheduler-time-zones.test.ts` (a job with no zone uses the plugin
  default; a job zone overrides it).

### 3.3 The daylight-saving rule

Matching is on the zone's local wall clock. Jobs fall into two classes, decided from the expression
text once at registration:

- **Fixed-time job** — neither the minute field nor the hour field starts with `*` (for example
  `30 2 * * *`, `0 3 * * 1-5`, `0 1-3 * * *`). Each matching local date and time fires **exactly
  once**:
  - a local time that does not exist that day (spring forward) fires at the instant the clock jumps,
    the first instant after the skipped interval. `30 2 * * *` in `Europe/Berlin` on 2026-03-29
    fires at `2026-03-29T01:00:00Z` (03:00 CEST). Several skipped times collapse into that one fire;
  - a local time that occurs twice (fall back) fires on its first pass only. `30 2 * * *` in
    `Europe/Berlin` on 2026-10-25 fires at `2026-10-25T00:30:00Z` (02:30 CEST), not at `01:30:00Z`.
- **Interval job** — the minute or the hour field starts with `*` (for example `*/15 * * * *`,
  `0 * * * *`, `30 */2 * * *`). It fires at **every instant whose local reading matches**: nothing
  inside a skipped interval, and in both passes of a repeated one. `*/15 * * * *` keeps a 15-minute
  cadence through both changes and `0 * * * *` stays hourly.

A fixed-time fire moved to the jump that lands on an instant another matching time also produces
fires once (e.g. `0 2,3 * * *` on the spring day: 02:00 moves to 03:00 CEST, which is also the 03:00
fire).

- **Decision:** the rule above, for every zone including `UTC` (where neither case ever arises, so
  UTC results are unchanged).
- **Why:** maintainer decision 2026-12-03 (the recommended option). A daily or weekly job — the
  reason anyone sets a zone — must neither be skipped on the spring day nor run twice in the autumn
  (a purge or a billing run), and a sub-daily cadence must not stall for an hour each autumn.
  Sources, read 2026-12-03:
  - **Same rule:** cronie `src/cron.c` (`find_jobs`, the `MIN_STAR | HR_STAR` test; the flags are
    set in `entry.c:231/242` when the minute or hour field starts with `*`) runs a skipped
    fixed-time job right after the jump and a repeated one once, while wildcard jobs follow real
    time. croner (`src/croner.ts`, default `fixedTimeRule: "single-value"`) applies the same gap and
    overlap rule but counts a list or range such as `30 2,14 * * *` as an interval job; this plan
    keeps cronie's narrower wildcard test, so that job is fixed-time here.
  - **Partly the same:** the npm `cron` package (`src/time.ts`, the scheduler `@nestjs/schedule`
    uses) moves a skipped time to the transition instant, with no fixed/interval split.
  - **Skip the gap time instead:** Quartz (FAQ: a daily 2:15 trigger is skipped), Spring
    (`CronExpressionTests` `daylightSaving`) and systemd (`test-calendarspec.c`). They lose the
    spring-day run, which is the defect this milestone exists to avoid. Running a skipped job at the
    jump rather than shifted by the gap's length (RFC 5545 DATE-TIME / `Temporal` `'compatible'`,
    03:30) also keeps the instant mapping monotone for fixed-time jobs. §8 records the cost of the
    interval class.
- **Test home:** `cron-time-zone.test.ts` (named Berlin, New York, Lord Howe and Santiago cases with
  literal expected instants), and `cron-time-zone-oracle.test.ts` (§3.6).

### 3.4 Validating a zone

- **Decision:** one internal function, `assertTimeZone(value, label)` in `src/cron/time-zone.ts`,
  used by `SchedulerPlugin(...)` (label `SchedulerPlugin({ timeZone })`) and by
  `SchedulerService.cron()` (label `Job '<name>': timeZone`). It accepts a string that
  `new Intl.DateTimeFormat('en-US', { timeZone })` accepts and that does not start with `+` or `-`;
  otherwise it throws `RangeError` naming the label and the value (`JSON.stringify`), with the rule
  "an IANA time zone name such as 'Europe/Berlin'". Offset strings (`'+01:00'`) are refused even
  though Node 24.22.1, Bun 1.4.5 and Deno 2.9.6 all accept them (probed 2026-12-03): a fixed offset
  never follows daylight saving, so `'+01:00'` written for Berlin is wrong for half the year, which
  is the exact defect a zone is meant to remove. The refusal names `Europe/Berlin`-style names
  instead; a deliberately fixed offset stays expressible as `Etc/GMT-1`. The zone string is stored
  as given; no canonicalisation (runtimes canonicalise aliases differently, and nothing reads the
  canonical form).
- **Where each entry point refuses:** the plugin default throws the `RangeError` from the
  `SchedulerPlugin(...)` call itself, before any application exists; `scheduler.cron()` rejects
  before the job is added (like the existing `retry.delay` refusal); a `jobs` entry through
  `cron()`, so `start()` rejects with the existing wrapper's `Error` naming the declared index and
  job name, carrying the `RangeError` as `cause`; `@Cron` through `cron()` during
  `DecoratorPlugin`'s `onInit`, so `start()` rejects naming the job (method) name.
- **Test home:** `time-zone.test.ts` (accept `Europe/Berlin`, `utc`, `Etc/GMT-2`; refuse
  `Mars/Base`, `''`, `'+01:00'`, `7`), `scheduler-plugin.test.ts`, `scheduler-time-zones.test.ts`
  (registration rejects, registry unchanged), `job-registration.test.ts` (wrapped label),
  `ingress-registration.test.ts` (`start()` rejects).

### 3.5 Resolving zones the same way on every runtime

- **Decision:** the zone layer uses only
  `Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year/month/day/hour/minute/second: 'numeric', era omitted })`
  and `formatToParts`, read by part `type` (never by position or locale string). The UTC offset of
  an instant is `Date.UTC(parts) - floor-to-second(instant)`. Each `ZoneClock` holds one formatter
  for its zone; the service keeps a `Map` of zone → `ZoneClock` on the instance, so there is no
  module-level state. Node, Bun and Deno all ship full ICU time-zone data, so the same `Intl` call
  answers on each; the proof is the child-process test in §6. **Workers:** not applicable —
  `SchedulerPlugin` refuses registration on Workers before any job is read
  (`scheduler-plugin.ts:157`), so no zone is ever resolved there; the README says so.
- **Why:** `Intl` is ECMA-402, available on all four runtimes without an import, so no runtime API
  enters the plugin and no dependency is added. `hourCycle: 'h23'` avoids the `24` hour some engines
  print for midnight with `hour12: false`.
- **Test home:** `time-zone.test.ts` (offsets for known instants), and `time-zone-runtimes.test.ts`
  (Bun and Deno produce Node's table).

### 3.6 Computing the next fire

- **Decision:** `cron-parser.ts` gains `compileCron(expression)` returning the parsed field sets and
  the job class (§3.3); the existing scan becomes `nextMatchAtOrAfter(compiled, naiveMs)` over a
  "naive" timestamp (local wall time written as if it were UTC — the existing `getUTC*` arithmetic,
  unchanged). `cronNextMs(expression, fromMs)` is deleted: once registration, resume and re-arm read
  the compiled entry it has no `src/` caller. The UTC zone's path is
  `nextMatchAtOrAfter(compiled, floorToMinute(fromMs) + 60_000)` with no `Intl` call, which is
  exactly what `cronNextMs` computed. The zone layer, `cronNextInZone(compiled, clock, fromMs)` in
  `cron/zoned-next.ts`:
  1. Samples the offset at `fromMs - 1 day`, `fromMs` and `fromMs + 1 day`, and starts the naive
     scan at the minute after `fromMs + min(samples)`, so a second-pass fire whose wall time reads
     earlier than now is not missed.
  2. For each matching naive time `N`, maps it to its instants. The distinct offsets among the
     samples are the candidates; for each candidate offset `o`, `N − o` is an instant of `N` exactly
     when `offsetAt(N − o) === o`. No valid candidate → `N` is skipped; one → it exists once; two →
     it is repeated. Per §3.3: repeated → the earlier instant, or both for an interval job; skipped
     → none for an interval job, and for a fixed-time job the jump instant `T`, found by binary
     search on `offsetAt` over whole seconds between `N − oAfter` (before the jump) and
     `N − oBefore` (at or after it) for the first second whose offset is `oAfter`. Instants
     `> fromMs` are kept.
  3. On the first naive time with a kept instant, it samples offsets at that instant `± 1 day` and
     keeps scanning naive times up to `max − min` of those samples further, returning the smallest
     kept instant. With no transition nearby the window is zero. Cost: three offset samples, then
     one `offsetAt` per candidate offset for each naive time examined (one, in the common case),
     then the three samples of step 3; a skipped fixed-time match adds a binary search of about 12
     lookups (one hour in seconds). The compiled expression and zone are stored on
     `CronRegistryEntry` at registration, so a re-arm no longer re-parses the expression. The 4-year
     search bound is unchanged and still throws.
- **Why:** reusing the existing field scan keeps one implementation of the cron grammar; the window
  in steps 1 and 3 is what makes the result the earliest instant even where local time runs
  backwards or jumps.
- **Test home:** `cron-time-zone.test.ts` (named cases), `cron-time-zone-oracle.test.ts`: for each
  zone in {`Europe/Berlin`, `America/New_York`, `America/Santiago` (changes at midnight),
  `Australia/Lord_Howe` (30-minute change), `Pacific/Apia` 2011 (a skipped day), `Asia/Kolkata`,
  `Asia/Kathmandu` (no DST, odd offsets), `UTC`} and each expression in a fixed table of fixed-time
  and interval jobs, a brute-force oracle steps every minute of a 6-day window around a transition,
  applies the §3.3 rule directly to each instant's local reading, and the test asserts
  `cronNextInZone` equals the oracle's next fire from a `fromMs` every 13 minutes across the middle
  4 days. Every window is in a past year (Berlin, New York and Lord Howe 2025, Santiago 2024, Apia
  2011): a tzdata update can change future rules but not these. `cron-parser.test.ts` keeps its
  inputs and expected values, re-pointed from `cronNextMs` to the UTC path, so UTC behaviour is
  shown unchanged.

### 3.7 Cron presets

- **Decision:** `CRON_PRESETS` in a new `packages/common/src/scheduling/cron-presets.ts`, exported
  from the `common` barrel and re-exported from `@setu-ts/scheduler-plugin`: a frozen `as const`
  object of 5-field expressions — `EVERY_MINUTE`, `EVERY_5_MINUTES`, `EVERY_10_MINUTES`,
  `EVERY_15_MINUTES`, `EVERY_30_MINUTES`, `EVERY_HOUR`, `EVERY_2_HOURS`, `EVERY_6_HOURS`,
  `EVERY_12_HOURS`, `EVERY_DAY_AT_MIDNIGHT`, `EVERY_DAY_AT_1AM` … `EVERY_DAY_AT_11PM` (hours 1–11
  and 13–23), `EVERY_DAY_AT_NOON`, `EVERY_WEEKDAY` (`0 0 * * 1-5`), `EVERY_WEEKEND` (`0 0 * * 0,6`),
  `EVERY_WEEK` (`0 0 * * 0`), `EVERY_1ST_DAY_OF_MONTH_AT_MIDNIGHT` (`0 0 1 * *`), `EVERY_QUARTER`
  (`0 0 1 */3 *`), `EVERY_YEAR` (`0 0 1 1 *`). A daily preset is a fixed-time job and an `EVERY_*`
  sub-daily preset is an interval job under §3.3; the README table states each preset's class.
- **Why `common`:** two plugins accept this grammar — scheduler (`@Cron`, `jobs`, `cron()`) and
  queue recurring jobs — and a plugin may not import another, so the only place both can be
  documented to accept the same constant is `common`. It is a constant, which §2.1 allows. The
  scheduler re-export lets an application that imports `SchedulerPlugin` take the presets from the
  same import.
- **Test home:** `packages/common/test/unit/cron-presets.test.ts` (frozen, every value has five
  fields, exact table of names → values), `scheduler-plugin/test/unit/cron-presets-parse.test.ts`
  (every preset compiles and has the class the README table states), and
  `queue-plugin/test/unit/cron-presets-parse.test.ts` (every preset is accepted by the queue's
  calculator).

### 3.8 `@Delay`

- **Decision:** `Delay(delayMs: number, options?: ScheduleOptions): SetuMethodDecorator` in
  `ingress.ts`, recording `{ kind: 'scheduler-delay', handler, delayMs, options? }`; a matching
  `IngressMetadata` arm; registration calls
  `scheduler.delay(handlerName, delayMs, wrapped, options)` through the same behaviour chain as
  `@Cron`; `'scheduler-delay'` joins the kinds allowed under `@UseIngressBehaviors`. The delay
  starts when `DecoratorPlugin` registers the ingress (its `onInit`), fires once, and the job is
  then removed — `delay()`'s own semantics, unchanged. Validation of `delayMs` is `delay()`'s
  (`RangeError` for non-finite or negative), so `start()` rejects for `@Delay(-1)`.
- **Why:** a one-shot job after startup (warm a cache, send a deploy notice) is the third imperative
  form with no decorator.
- **Test home:** `ingress-decorator.test.ts` (metadata recorded), `ingress-registration.test.ts`
  (calls `delay` with name/ms/options; behaviour chain applied; `@UseIngressBehaviors` accepted;
  invalid ms rejects `start()`), and an end-to-end test with the real `SchedulerPlugin` and a fake
  runtime clock asserting the method runs once after `delayMs`.

### 3.9 README order

- **Decision:** `packages/scheduler-plugin/README.md` order becomes: purpose → install →
  **Decorators** (`@Cron`, `@Every`, `@Delay` on an ingress class with `DecoratorPlugin`) →
  **Declared jobs** (`jobs`) → **Time zones** (§3.3 rule with the Berlin example, invalid-zone
  refusal, Workers note, tz-data note) → **Presets** (table with class) → **Calling the scheduler
  directly** (the current imperative example, `timeZone` shown on `cron`) → existing timing,
  options, locking sections. `check:docs` checks links, anchors and fence syntax but compiles
  nothing; the compiling gates and their pinned counts are:
  - `test/package-readme-fence-compiler.test.ts`: `packages/scheduler-plugin/README.md` 3 → 6 (+
    decorators, + time zones, + presets; the `jobs` and direct-call fences stay);
    `packages/common/README.md` 5 → 6 (+ `CRON_PRESETS`); `packages/decorator-plugin/README.md`
    stays 9 (`@Delay` joins the existing Non-HTTP ingress fence). Each change gets the file's
    comment convention beside its count.
  - `test/decorator-fence-compiler.test.ts` (`docs/decorators.md`): `@Delay` joins the existing
    ingress fence; count unchanged.
  - `test/guide-fence-compiler.test.ts`: `docs/migration-nestjs.md` (:228) unchanged (table rows
    only); `docs/examples.md` (:154) +1 skipped shell fence for the new section; total 372 → 373.
    `pnpm run docs:exports` regenerates the `## Exports` tables of the common (:278), scheduler
    (:200) and decorator-plugin (:452) READMEs.
- **Test home:** the three fence compilers above; `docs-claims` review of the changed text.

### 3.10 The `data-retention` example

- **Decision:** `apps/data-retention`, shaped like the other scaffold-shaped examples
  (`setu.config.ts`, `main.ts`, `src/modules/…`, `smoke.ts`, `test/`), on
  `DatabasePlugin({ type: 'memory' })` and the storage plugin's `MemoryProvider`, so it needs no
  backend.
  - **Resource:** one module, `verifications`. A record holds `id`, `createdAt` (epoch ms),
    `legalHold` (boolean) and `files` (the storage paths of its uploads). The record must list its
    paths because `IStorage` has no `list()` (`packages/common/src/services/storage.ts`). The module
    has a create route (`POST /verifications`, writes the files and then the record) and a hold
    route (`PUT /verifications/:id/hold`), enough for the smoke to build data.
  - **Config:** a typed section through `defineConfigSection` (config-plugin): `retention.days`
    (integer ≥ 1), `retention.batchSize` (default 100) and `retention.maxPerRun` (default 5,000),
    validated at startup.
  - **The job:** an ingress class with `@Cron(CRON_PRESETS.EVERY_DAY_AT_3AM, { timeZone })` whose
    method calls `RetentionPurge.run()`. The class gets `RetentionPurge` by constructor injection
    from the service registry (`DecoratorPlugin` `instantiate`, `decorator-plugin.ts:352`). The zone
    is an explicit literal, `'Europe/Berlin'`: a decorator argument is fixed when the class is
    defined, before configuration is loaded. The README shows the `jobs` factory form for a zone
    read from configuration, since a factory resolves at `onInit` with the config capability
    available. `distributedLock` is left at the memory lock in `setu.config.ts`, with the Redis form
    beside it in a comment and in the README.
  - **`RetentionPurge.run(now = runtime.now())`:** cutoff = `now − days × 86,400,000`. It pages with
    `repository.findPage` on the filter `createdAt lt cutoff AND legalHold eq false`, ordered by
    `createdAt` then `id`, page size `batchSize`, continuing by `nextCursor` (keyset, never offset),
    and stops after `maxPerRun` records so a backlog cannot hold the lock for hours. The cursor is
    what moves the run past a record whose file delete failed, instead of retrying it forever. For
    each record it deletes every file (`storage.delete` returning `false` — already gone — counts as
    done), then the record. A crash between the two leaves a record whose files are gone, and the
    next run deletes it.
  - **Evidence:** one `audit.log` entry per run: `action: 'retention.purge'`,
    `resource: 'verification'`, `result: 'success'` (or `'failure'` when any delete failed), and
    `metadata` holding the counts of records and files deleted, held records skipped, failures, the
    cutoff and whether the cap stopped the run — no `resourceId`, record ids, paths or personal data
    (`AuditEntry`, `common/src/services/audit.ts:20-37`) and a `retention_records_purged_total`
    counter through the metrics plugin.
  - **Wiring:** `check:apps` (it runs `check`, the tests and `smoke`); `EXAMPLES` in
    `packages/cli/src/examples/catalog.ts` and `manifest.ts` regenerated by
    `pnpm run examples:manifest` (generated, never hand-edited), and a
    `setu new --example data-retention` case in `examples.test.ts`; `scripts/check-deploy.ts` (a
    `redundant` entry, the same build shape as `rest-api`); `apps/README.md`, the `docs/examples.md`
    list and a `### data-retention` section with "Read, in order"; the `docs/cli.md` example list
    (`data-retention` "(from 0.14.0)"); the shell-fence count in
    `test/guide-fence-compiler.test.ts`; `website/test/repository.test.ts:34` (`APPS` 22 → 23). The
    website's example pages and sidebar come from `apps/*/README.md`
    (`website/src/lib/repository.ts:59`), so the README is the website page.
  - **README walkthrough:** config; the job and its time zone, with the §3.3 rule; locking with
    several replicas; batching and keyset pagination; delete order and re-runs; legal hold; tenants
    (with database-per-tenant isolation the purge runs once per tenant, over a tenant list the
    application owns — the `tenants` array it passes to `MultiTenancyPlugin` or its own tenants
    table; `ITenantRegistry` only has `lookup(id)`, `common/src/services/tenancy.ts:214-225`, so it
    cannot enumerate); other copies (publish a "deleted" integration event through the outbox so
    other services delete theirs); audit and metrics; testing; and what it cannot do — backups and
    point-in-time recovery still hold the data for their own retention, which the operator sets. The
    tenant and outbox sections are prose with compiled fragments; the app itself stays single-tenant
    with no broker. The README has 7 compiled TypeScript fences (config section, job, Redis lock,
    batch loop, tenant loop, outbox event, a test). No gate reads `apps/*/README.md` today, and the
    package README compiler pins its table to exactly the package READMEs on disk, so that test
    gains a separate `APP_READMES` table with this one entry (`'apps/data-retention/README.md': 7`)
    compiled by the same engine; the other 22 app READMEs are not brought in.
- **Why:** the user chose a documented example over a plugin. The memory backends keep it runnable
  anywhere, and `check:apps` keeps it working.
- **Test home:** `apps/data-retention/src/modules/verifications/retention.test.ts` (fixed clock: old
  records deleted with their files, new records kept, held records kept, a cap stops the run, a
  crash between the file and record deletes followed by a re-run leaves nothing behind, a failing
  file delete is skipped and counted without stalling the run, the audit entry carries counts and
  the cutoff and no ids or paths); `test/app.test.ts` (on a fake runtime clock: the job is
  registered with `getNextRun('purge')` equal to the next 03:00 Berlin instant, and a bad
  `retention.days` fails startup); `smoke.ts` (boots the app, creates records through HTTP, runs the
  purge through the service and checks HTTP sees the result).

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** `SchedulerPluginOptions.timezone` is renamed `timeZone`
(`SchedulerPlugin({ timezone: 'UTC' })` no longer type-checks, and at runtime a leftover `timezone`
key throws an error naming `timeZone`). A custom `IScheduler` registered over the `scheduler` token
keeps compiling but must honour `CronScheduleOptions.timeZone` to match the contract. Ships in minor
`0.14.0`.

| Exported symbol                                                     | Kind           | Consumer / real code path that READS it                                                                      |
| ------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------ |
| `CronScheduleOptions<T>` (common)                                   | type           | `IScheduler.cron`, `SchedulerService.cron`, `BehaviorChainSchedulerService.cron`, `@Cron`, `IngressMetadata` |
| `CRON_PRESETS` (common)                                             | constant       | Application code passing a value to `@Cron`, `jobs`, `cron()` or a queue recurring job; README examples      |
| `CronScheduleOptions`, `CRON_PRESETS` (scheduler-plugin re-exports) | type, constant | Applications importing from `@setu-ts/scheduler-plugin` (README examples import them from there)             |
| `Delay` (decorator-plugin)                                          | decorator      | Application ingress classes; read by `registerIngress` (`scheduler-delay` arm)                               |
| `SchedulerPluginOptions` (changed)                                  | type           | `SchedulerPlugin(options)`                                                                                   |
| `SchedulerJobDefinition` (changed)                                  | type           | `scheduleDefinition` copies the cron arm's `timeZone`                                                        |

### 4.1 Options — every option names its consumer

| Option                                                             | Consumer                                                                                                       | Behavior (per implementation)                                                                              |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `SchedulerPluginOptions.timeZone`                                  | `SchedulerPlugin()` → `assertTimeZone` → `SchedulerServiceOptions.defaultTimeZone` → `SchedulerService.cron()` | Default zone for every cron job without its own; `'UTC'` when omitted; refused at factory call if invalid. |
| `CronScheduleOptions.timeZone`                                     | `SchedulerService.cron()`                                                                                      | Overrides the default for that job; stored on the registry entry; refused at registration if invalid.      |
| `SchedulerJobDefinition` (cron) `timeZone`                         | `scheduleDefinition` → `service.cron(…, { timeZone })`                                                         | Same as above; refusal wrapped with the declared index and name.                                           |
| `@Cron(expr, { timeZone })`                                        | `registerIngress` `scheduler-cron` arm → `scheduler.cron`                                                      | Same as above; refusal rejects `start()`.                                                                  |
| `@Delay(ms, options)`                                              | `registerIngress` `scheduler-delay` arm → `scheduler.delay`                                                    | `data`/`retry` as `delay()` takes them.                                                                    |
| `SchedulerServiceOptions.defaultTimeZone` (internal, not exported) | `SchedulerService.cron()`                                                                                      | Already validated by the plugin; defaults to `'UTC'` for a directly constructed service.                   |

## 5. Implementation files

| File                                                           | Purpose                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/common/src/services/scheduler.ts`                    | `CronScheduleOptions<T>`; `IScheduler.cron` options type and JSDoc (§3.3 rule summary)                                                                                                                                                                                                                                                                                                     |
| `packages/common/src/scheduling/cron-presets.ts` (new)         | `CRON_PRESETS`                                                                                                                                                                                                                                                                                                                                                                             |
| `packages/common/src/index.ts`                                 | Export `CronScheduleOptions`, `CRON_PRESETS`                                                                                                                                                                                                                                                                                                                                               |
| `packages/scheduler-plugin/src/cron/cron-parser.ts`            | `compileCron`, job class, `nextMatchAtOrAfter`; `cronNextMs` kept as the UTC entry                                                                                                                                                                                                                                                                                                         |
| `packages/scheduler-plugin/src/cron/time-zone.ts` (new)        | `assertTimeZone`, `ZoneClock` (cached formatter, `offsetAt`, local-reading helpers)                                                                                                                                                                                                                                                                                                        |
| `packages/scheduler-plugin/src/cron/zoned-next.ts` (new)       | `cronNextInZone` (§3.6)                                                                                                                                                                                                                                                                                                                                                                    |
| `packages/scheduler-plugin/src/interfaces/index.ts`            | `timeZone` on plugin options and the cron arm; `CronRegistryEntry` gains `compiled` and `timeZone`                                                                                                                                                                                                                                                                                         |
| `packages/scheduler-plugin/src/services/scheduler-service.ts`  | `defaultTimeZone`; `cron()` validates and stores the zone; registration, resume and re-arm use `cronNextInZone`                                                                                                                                                                                                                                                                            |
| `packages/scheduler-plugin/src/errors.ts`                      | `SchedulerOptionRenamedError` (internal; not exported from `src/index.ts`)                                                                                                                                                                                                                                                                                                                 |
| `packages/scheduler-plugin/src/plugin/scheduler-plugin.ts`     | Refuse a leftover `timezone` key (§3.2); validate `timeZone`; pass the default; `scheduleDefinition` copies `timeZone`; override signature                                                                                                                                                                                                                                                 |
| `packages/scheduler-plugin/src/index.ts`                       | Re-export `CronScheduleOptions`, `CRON_PRESETS`                                                                                                                                                                                                                                                                                                                                            |
| `packages/decorator-plugin/src/decorators/ingress.ts`          | `Delay`; `@Cron` options type and JSDoc                                                                                                                                                                                                                                                                                                                                                    |
| `packages/decorator-plugin/src/metadata/metadata-store.ts`     | `scheduler-delay` arm; `scheduler-cron` options type                                                                                                                                                                                                                                                                                                                                       |
| `packages/decorator-plugin/src/plugin/ingress-registration.ts` | `scheduler-delay` registration; behaviour-kind list                                                                                                                                                                                                                                                                                                                                        |
| `packages/decorator-plugin/src/index.ts`                       | Export `Delay`                                                                                                                                                                                                                                                                                                                                                                             |
| `apps/data-retention/` (new)                                   | The example (§3.10): `setu.config.ts`, `main.ts`, `src/config/retention.ts` (section), `src/modules/verifications/{controller,service,store,schemas,retention.purge,retention.job}.ts`, `smoke.ts`, `test/`, `README.md`, `package.json`, `Dockerfile` and the scaffold's dotfiles                                                                                                         |
| Example wiring                                                 | `packages/cli/src/examples/catalog.ts`; `manifest.ts` regenerated by `pnpm run examples:manifest`; `scripts/check-deploy.ts`; `apps/README.md`; `docs/examples.md`; `docs/cli.md`; `website/test/repository.test.ts` (`APPS` 22 → 23); `pnpm-lock.yaml` (new workspace app)                                                                                                                |
| Docs                                                           | scheduler README (§3.9) and `AGENT_CARD.md`; decorator-plugin README export table and `AGENT_CARD.md`; `PUBLIC_API.md` (scheduler, common, decorator sections); `docs/decorators.md`; `docs/migration-nestjs.md`; `CHANGELOG.md`                                                                                                                                                           |
| Tests and tooling                                              | `test/scheduler-zone-claims.test.ts` (new, §2 C2); `test/package-readme-fence-compiler.test.ts` (counts and the `APP_READMES` table, §3.9/§3.10); `test/guide-fence-compiler.test.ts` (total 373); `esbuild` (`~0.28.0`, as `packages/runtime` pins it) added to the scheduler-plugin `devDependencies` for the Bun/Deno bundle; `pnpm run docs:exports` for the three `## Exports` tables |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                      | src covered                          | Key assertions (and the signature each call type-checks against)                                                                                                                                                                                          |
| ------------------------------------------------------------------------------ | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `common/test/unit/cron-presets.test.ts` (new)                                  | `cron-presets.ts`                    | Exact name → value table as data; object frozen; every value five whitespace-separated fields                                                                                                                                                             |
| `common/test/unit/barrel-exports.test.ts` (existing, extended)                 | `index.ts`                           | `CRON_PRESETS` exported; `CronScheduleOptions` assignable from `{ timeZone: 'Europe/Berlin', data: 1 }`                                                                                                                                                   |
| `scheduler-plugin/test/unit/cron-parser.test.ts` (existing, extended)          | `cron-parser.ts`                     | Existing UTC cases unchanged; `compileCron` classes (`30 2 * * *` fixed, `*/15 * * * *` and `0 */2 * * *` interval); invalid expression still throws                                                                                                      |
| `scheduler-plugin/test/unit/time-zone.test.ts` (new)                           | `time-zone.ts`                       | `assertTimeZone` accept/refuse table (§3.4) with message fragments; `offsetAt` for Berlin winter/summer, Kolkata, Kathmandu; one formatter per zone (cache)                                                                                               |
| `scheduler-plugin/test/unit/cron-time-zone.test.ts` (new)                      | `zoned-next.ts`                      | Literal §3.3 cases: Berlin spring `30 2` → `01:00Z`; Berlin fall `30 2` → `00:30Z` then next day; `*/15` both passes; `0 *` hourly through both; `0 2,3` spring fires once at `01:00Z`; Lord Howe 30-min gap; Santiago midnight gap `0 0 * * *`           |
| `scheduler-plugin/test/unit/cron-time-zone-oracle.test.ts` (new)               | `zoned-next.ts`, `time-zone.ts`      | §3.6 differential test against the brute-force oracle; zones and expressions as data tables                                                                                                                                                               |
| `scheduler-plugin/test/unit/cron-presets-parse.test.ts` (new)                  | `cron-parser.ts`                     | Every `CRON_PRESETS` value compiles; class matches a stated table                                                                                                                                                                                         |
| `scheduler-plugin/test/unit/scheduler-time-zones.test.ts` (new)                | `scheduler-service.ts`               | Fake runtime clock: default zone used; job zone overrides; `getNextRun` is the zoned instant; re-arm after a fire and `resume()` stay zoned; invalid zone rejects and registry unchanged                                                                  |
| `scheduler-plugin/test/unit/scheduler-plugin.test.ts` (existing, changed)      | `scheduler-plugin.ts`                | Old "throws for non-UTC" replaced: `'Europe/Berlin'` accepted; `'Mars/Base'` and `'+01:00'` throw `RangeError` at factory call; default `'UTC'`; a leftover `timezone` key (any value, with or without `timeZone`) throws the renamed-option error        |
| `scheduler-plugin/test/unit/job-registration.test.ts` (existing, extended)     | `scheduler-plugin.ts`                | `jobs` cron arm with `timeZone` reaches the service (next run is zoned); invalid zone error names `SchedulerPlugin({ jobs })[i]` and the job name                                                                                                         |
| `scheduler-plugin/test/unit/job-registry.test.ts` (existing, changed)          | `jobs/job-registry.ts`               | Its `kind: 'cron'` fixtures gain the new required `CronRegistryEntry` fields (`compiled`, `timeZone`); assertions unchanged                                                                                                                               |
| `scheduler-plugin/test/integration/scheduler-behaviors.test.ts` (extended)     | `scheduler-plugin.ts`                | With behaviours declared, `cron(…, { timeZone })` through `BehaviorChainSchedulerService` still zoned                                                                                                                                                     |
| `scheduler-plugin/test/integration/time-zone-runtimes.test.ts` (new)           | `time-zone.ts`, `zoned-next.ts`      | Bundled fixture prints the named-case table; under `bun` and `deno` (each guarded on its binary) the output equals Node's                                                                                                                                 |
| `scheduler-plugin/test/unit/barrel-exports.test.ts` (existing, changed)        | `index.ts`                           | `timeZone` in `SchedulerPluginOptions`; re-exports present                                                                                                                                                                                                |
| `queue-plugin/test/unit/cron-presets-parse.test.ts` (new)                      | (no queue src change)                | Every preset accepted by the queue's `cronNextMs`                                                                                                                                                                                                         |
| `decorator-plugin/test/unit/ingress-decorator.test.ts` (existing, extended)    | `ingress.ts`, `metadata-store.ts`    | `@Delay` records `scheduler-delay`; `@Cron` with `{ timeZone }` recorded                                                                                                                                                                                  |
| `decorator-plugin/test/unit/ingress-registration.test.ts` (existing, extended) | `ingress-registration.ts`            | `delay` called with method name, ms, options; behaviour chain short-circuit for `@Delay`; `@UseIngressBehaviors` on `@Delay` accepted; `@Cron` passes `timeZone`                                                                                          |
| `decorator-plugin/test/e2e/scheduler-decorators-e2e.test.ts` (new)             | end to end                           | Real `SchedulerPlugin` + `DecoratorPlugin`, fake runtime: `@Delay(5_000)` runs once at 5 s; `@Cron('30 2 * * *', { timeZone: 'Europe/Berlin' })` `getNextRun` is the zoned instant; `@Cron` with a bad zone rejects `start()`                             |
| `apps/data-retention/src/modules/verifications/retention.test.ts` (new)        | example (not coverage-measured)      | Fixed clock: expired records and files deleted, newer kept, held kept, cap stops the run, crash between file and record delete then re-run leaves nothing, failing file delete skipped and counted, audit entry has counts and cutoff and no ids or paths |
| `apps/data-retention/test/app.test.ts` (new)                                   | example                              | On a fake runtime clock: `getNextRun('purge')` is the next 03:00 `Europe/Berlin` instant; a bad `retention.days` fails startup                                                                                                                            |
| `apps/data-retention/smoke.ts` (new)                                           | example                              | Boots the app, creates and holds records over HTTP, runs the purge, reads the result back over HTTP                                                                                                                                                       |
| `packages/cli/test/unit/examples.test.ts` (existing, extended)                 | `examples/catalog.ts`, `manifest.ts` | `setu new demo --example data-retention` writes exactly the manifest's files with workspace ranges replaced                                                                                                                                               |
| `test/scheduler-zone-claims.test.ts` (new, tooling)                            | docs and JSDoc (§2 C2)               | No UTC-only or `timezone` phrase in the scanned sources and docs; the phrase list is data in the test                                                                                                                                                     |
| `website/test/repository.test.ts` (existing, changed)                          | website `APPS`                       | `APPS` has 23 entries; `data-retention`'s "Read, in order" files are tracked and include `smoke.ts`                                                                                                                                                       |

`messaging-plugin/test/integration/outbox-plugin.test.ts:675` has a
`RecordingScheduler implements IScheduler` that implements only what the outbox calls; the wider
`cron` parameter type does not break it (a method may accept a supertype), so it is not changed, and
`pnpm run check` proves that.

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/145-scheduler-time-zones
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test
pnpm test:coverage common scheduler-plugin decorator-plugin queue-plugin cli   # ANSI-stripped per-file table, ≥90% every changed src file
pnpm run test:deno-lane
pnpm run check:docs
pnpm run check:apps          # includes apps/data-retention (check, tests, smoke)
pnpm run release:publish --dry-run
pnpm run release:verify 0.13.0   # the workspace version until the 0.14.0 release branch bumps it
```

## 8. Risks & mitigations

- **Time-zone data differs between runtime builds** (each ships its own ICU tzdata), so two replicas
  on different runtime versions could compute different instants for a zone whose rules changed, and
  their distributed-lock slot keys would not collide. → README states replicas should run the same
  runtime build. Every named case and oracle window is in a past year, so a later tzdata update
  cannot change an expected value; `America/Santiago` (rules changed in 2016, 2019 and 2022) is
  pinned to 2024.
- **The interval-job class surprises someone**: `*/15 2 * * *` does not run on the spring day, and
  an hourly `0 * * * *` job runs twice at 02:00 local in autumn. → README table with both classes
  and the Berlin examples; the rule is in `IScheduler.cron` JSDoc and the agent card.
- **Offset lookup cost on every re-arm.** → three cached-formatter calls in the common case (§3.6);
  the UTC zone bypasses `Intl` entirely.
- **Search near a far-off gap** (monthly job whose day lands in a skipped day, `Pacific/Apia` 2011).
  → covered by the oracle zone table.

## 9. Out of scope

- Time zones for `QueuePlugin` recurring jobs — follow-up named in the PR description.
- Seconds fields and `L`/`W`/`#`/named-month syntax — no milestone; would change the shared grammar.
- Cloudflare Cron Triggers — UTC by platform; `WorkersCron` (cloudflare-plugin) unchanged.

## 10. As shipped — where the implementation departs from this plan

- **`CronRegistryEntry`** carries `compiled` and `clock` (the zone's `ZoneClock`, which holds the
  zone name), not `compiled` and `timeZone`.
- **§3.6 candidate offsets** are read a day before and a day after each naive time, not from the
  samples around `fromMs`: a monthly job whose next match lies months away, across a change, needs
  the offsets near that match. Each candidate is still verified with `offsetAt`. The differential
  test and two negative controls (first-pass-only removed; the window removed) both fail as
  expected.
- **`SchedulerServiceOptions.defaultTimeZone`** is also validated in the service constructor, so a
  directly constructed service refuses a bad default the same way.
- **Bun/Deno proof**: `test/fixtures/zone-table.ts` imports only the dependency-free `src/cron/`
  modules, so Bun and Deno run it directly. No esbuild bundle and no new devDependency.
- **Decorator end-to-end cases** live in the existing
  `decorator-plugin/test/integration/ingress-registration.test.ts`, which already boots a real app
  with `SchedulerPlugin`, instead of a new e2e file.
- **The zone refusal quotes the value** (as `LocalizationPlugin`'s does); the scheduler README's
  refusal table says so.
- **`apps/data-retention`** follows `rest-api`'s minimal shape (`tsx` start, no Dockerfile or
  dotfiles); its README has 9 compiled fences, not 7 (the `jobs` factory form is its own fence, and
  §10.1 added the Drizzle isolation bridge). `test/app.test.ts` checks the next run with the real
  clock and reads it back through an independent `Intl` formatter rather than a fake runtime.
- **Not changed, found on the way**: `pnpm run docs:exports` also rewrites the auth-plugin and
  websocket-plugin `## Exports` tables (sort order; a websocket paragraph placed after the table).
  Reverted as out of scope. `docs/cli.md`'s example list does not name `durable-agent`.
- **The example's record and its writes** changed in review and audit after the implementation
  commit: a `legalHold` boolean became `state` (`active`, `held`, `purging`) plus a `version` and a
  `lastFailedAt`. A hold change, and the purge's claim, run as one `serializable` transaction that
  reads the record, updates it, and (for a hold) writes its audit entry through the same transaction
  (`audit.log(entry, { scope })`, with `AuditPlugin({ storage: 'database' })` over the example's own
  database). §10.1 records how the design got there; §11 records the findings that drove it. The
  CodeRabbit CLI review added the `lastFailedAt` order and finishing claimed records of any age.

### 10.1 The hold protocol — decision record (maintainer, 2026-12-03)

Review and audit rounds moved the hold path from one conditional write, through a two-phase protocol
(pending `holding`/`releasing` states written with conditional writes on `(state, version)`, the
audit entry between them, takeover of another request's pending change, and an undo to the version
read), to a transaction. Each round of the two-phase protocol found a new two-request interleaving
(N-1, N-2, then N-3 below), because the state change and its audit entry were separate writes with
no transaction around them. The maintainer chose to put them in one transaction (option A), and,
once the memory database's refusal surfaced, chose A2.

| Option                           | Hold path                                                                                           | Memory (the default)                                                                              | PostgreSQL                                                                               | Precedent                                                                                         |
| -------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| B. Keep patching two-phase       | Pending states, conditional writes, takeover, undo                                                  | Works                                                                                             | Works per write; each review found a new race                                            | None; nobody audits this way                                                                      |
| C. Simplify                      | One conditional write, then the entry; a failed entry leaves the change unaudited                   | Works                                                                                             | Works; a change can lack its entry                                                       | The after-commit camp (Debezium, `after_commit` callbacks)                                        |
| A1. Conditional write in a tx    | Read, conditional write on `(state, version)`, entry in scope                                       | **Refused**: the memory transaction has no `updateWhere` (`UnsupportedQueryFeatureError`, probed) | Race closed by the conditional write; no retries                                         | Rails optimistic locking (`lock_version`)                                                         |
| **A2. Serializable tx (chosen)** | Read, check state and version in code, plain update, entry in scope, at `isolation: 'serializable'` | Works: serializable memory transactions run one at a time, in one process                         | Race closed by SQLSTATE `40001` → `SerializationConflictError` (409); the client retries | PostgreSQL's serializable isolation, which expects the application to retry a refused transaction |
| A3. Teach memory `updateWhere`   | As A1                                                                                               | Works                                                                                             | As A1                                                                                    | Reverses the memory adapter's deliberate refusal; a `database-plugin` change outside M145         |
| A4. Default to PostgreSQL        | As A1                                                                                               | No longer the default                                                                             | As A1                                                                                    | The agent-runs plugin and its durable-agent example, which need a transactional store             |

Sources the decision rests on: PostgreSQL's "Transaction Isolation" chapter (serializable
transactions can fail with `40001` and must be retried by the application); the database-plugin
README's "Transaction isolation" table (Drizzle supports all four levels only through
`withIsolationSupport()`; memory supports `serializable`, process-local only) and its driver
condition table (`40001` → `SerializationConflictError`, 409); and, for writing the audit entry in
the caller's transaction at all, Hibernate Envers, PaperTrail and audited, django-simple-history and
laravel-auditing, which all do so, against Debezium and `after_commit` callbacks, which write after
the commit. No surveyed library uses a two-phase protocol.

What A2 ships: `STATE_CHANGE = { isolation: 'serializable' }` in `verifications.service.ts`, used by
`holdVerification` and the purge's claim; the pending states, the takeover, the undo and the
conflict retries are gone, and so are the conditional writes. A claim that loses on PostgreSQL is
counted in `conflicts` and logged once per run. `test/postgres.test.ts` (guarded on
`OUTBOX_POSTGRES_URL`, which CI's `node` job sets for its PostgreSQL service) proves on PostgreSQL
16 that of two concurrent holds one applies and one gets `SerializationConflictError`, that a
failing audit write rolls the change back, that the entry is unseen by other connections until
commit, and that a claim and a concurrent hold never both win; its negative control runs the same
code without the isolation and both holds apply. With `STATE_CHANGE` emptied, the two race tests
fail on PostgreSQL and the memory race test fails; with the entry written without `{ scope }`, the
two "unseen until commit" tests fail.

## 11. Design security review

**Provenance.** This section was written **after** the committed-tree audit of
`apps/data-retention`, not before implementation. The plan had no design security review when the
audit ran (finding P-1, blocking); the maintainer decided on 2026-12-03 to add it rather than waive
it. It records the flows, assets and attackers, the obligations, and how each finding was resolved,
so a later audit reads a stated design instead of inferring one from the code. The audit covered
`apps/data-retention` only: the zone-configuration flow, its two assets and obligations Z1–Z2 are
stated here for completeness but were not part of it; they are checked by the scheduler-plugin tests
(`time-zone.test.ts`, `scheduler-time-zones.test.ts`, `scheduler-plugin.test.ts`) and the M145
verification report.

### 11.1 Reviewed flows

1. **Zone configuration.** An application passes a zone name to `SchedulerPlugin({ timeZone })`, to
   a `jobs` cron entry, to `@Cron(expr, { timeZone })` or to `scheduler.cron()`. The value is
   validated through `Intl` once, at registration, and reduced to a canonical name that keys a
   cached `ZoneClock`; every next-fire computation reads offsets from that clock. No request input
   reaches this flow.
2. **Create.** `POST /verifications` validates a body of up to ten documents, writes each to storage
   at `verifications/<uuid>/<index>-<name>`, then writes the record naming those paths.
3. **Read.** `GET /verifications/:id` returns a record unless it is gone or claimed by the purge.
4. **Legal hold.** `PUT /verifications/:id/hold` opens a `serializable` transaction, reads the
   record, moves `state` to `held` or `active` with a new `version`, and writes the audit entry
   naming the record's id through the same transaction; both commit or neither does.
5. **Purge.** A nightly `@Cron` job in `Europe/Berlin` pages expired `active` records and `purging`
   records of any age by keyset cursor, records that failed before last, claims each (`active` →
   `purging`) in a `serializable` transaction that reads it again and checks its state and version,
   deletes its files, deletes the record, and writes one audit entry with counts and the cutoff.

### 11.2 Assets and attackers

| Asset                                 | Attacker                                      | Capability                                                 |
| ------------------------------------- | --------------------------------------------- | ---------------------------------------------------------- |
| Held records and their files          | Any client of the routes (no authentication)  | Clears a hold, or races a hold change against the purge    |
| Files outside `verifications/<uuid>/` | Any client                                    | Chooses document names                                     |
| Document contents and names           | Anyone reading logs, metrics, errors or audit | Reads operator-facing output                               |
| Integrity of the audit trail          | A failing audit store; concurrent requests    | Makes an entry fail or land late; interleaves hold changes |
| A record never naming deleted files   | A crash; a database or storage fault          | Stops a create or a purge between two writes               |
| Fire times of every cron job          | The application's own configuration           | Supplies a zone name, an offset, `null`, or a non-string   |
| Process memory                        | The application's own configuration           | Supplies many spellings of one zone                        |
| The retention cutoff                  | The operator's environment                    | Sets `RETENTION_*` to hostile values                       |

Out of the attacker model: the application's own code calling the repository directly, and a
database that accepts `isolation: 'serializable'` without enforcing it. On the memory database the
guarantee is process-local: serializable transactions take turns within one process only. The routes
are deliberately public so the example runs as written; the README says to authenticate them and to
authorize hold changes before real data (L-1).

### 11.3 Obligations on the implementation audit

- **Z1–Z2 (zone configuration; checked by the scheduler-plugin tests named above, not by the
  audit):** an unknown zone, an offset, `null` and every non-string are refused at registration,
  never at fire time, with a message that cannot throw while describing the value; the clock cache
  is keyed by canonical name, so it is bounded by the runtime's zone list.
- **O1 (legal hold never ignored):** a hold placed before the purge claims a record keeps it and its
  files; a hold after the claim answers 409, never 200; no hold answered 200 is lost under
  concurrent holds and runs; the purge never deletes a row that is neither `active` nor `purging`,
  whatever the query returns.
- **O2 (no record names deleted files):** files are deleted after a failed create only when the
  record cannot have been written (a file-write failure, or `pool-saturated`); a claimed record is
  not served.
- **O3 (HTTP input):** document names cannot form a path segment of their own; ids are bounded and
  hostile keys do not pollute; the body bound applies before buffering.
- **O4 (disclosure):** no document name or content, path or error text reaches error bodies, logs,
  metrics or the purge's audit entry.
- **O5 (configuration):** `RETENTION_*` values outside their ranges stop startup.
- **O6 (fail closed):** a backend that cannot run a `serializable` transaction stops the application
  at startup (`UnsupportedIsolationLevelError`, logged by name; L-7), so no hold or claim ever runs
  unprotected and no route answers with the adapter-naming 501; a hold that loses a serialization
  conflict answers 409 and applies nothing.
- **S7 (hold changes):** a hold change and its audit entry commit together or not at all; no two
  applied changes to one record read the same version; a refused hold's entry is kept.

### 11.4 Findings and resolutions

| #   | Finding                                                                                                                 | Resolution                                                                                                                                                                                                                |
| --- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P-1 | No design security review in this plan                                                                                  | This section; maintainer decision 2026-12-03.                                                                                                                                                                             |
| L-1 | The README did not say the routes are unauthenticated                                                                   | The README's Legal hold and limits sections and `docs/examples.md` say so and name what to add before real data (1c8d6d0d9).                                                                                              |
| L-2 | Hold changes were not audited                                                                                           | Each applied hold, release or refused hold writes an entry with the record's id and nothing it contains (1c8d6d0d9).                                                                                                      |
| L-3 | `RETENTION_DAYS` had no upper bound; a huge value threw before the audit entry                                          | Capped at 36500 (1c8d6d0d9).                                                                                                                                                                                              |
| L-4 | A record left `purging` was served, naming deleted files                                                                | `GET`, and clearing a hold, answer 404 for a claimed record (1c8d6d0d9).                                                                                                                                                  |
| L-5 | The purge ignored `deleteWhere`'s result and relied on the filter for held rows                                         | It skips any row that is neither `active` nor `purging`, and counts a record only when its own delete removed it (1c8d6d0d9).                                                                                             |
| L-6 | A hold change could apply and stay unaudited when `audit.log` threw                                                     | A hold whose entry fails is undone; a release goes through `releasing`, which the purge never selects, and becomes `active` only after its entry (eac4d35a4).                                                             |
| N-1 | A hold during a pending release answered 200 but did not take effect                                                    | A hold takes over `releasing`; the release finds a version it did not write and records `superseded` (0185867ae).                                                                                                         |
| N-2 | A failed hold's undo could revert a later, audited hold                                                                 | Every hold change is conditional on `(state, version)` and increments `version`; undo and a release's final step name the version their own request wrote; entries carry it as `metadata.version` (0185867ae, 9987b0987). |
| N-3 | A release whose entry failed could restore another request's pending hold, which nothing finished                       | Superseded by §10.1: the change and its entry are one serializable transaction; pending states, takeover and undo are gone.                                                                                               |
| L-7 | On a database without serializable support the public hold route answered 501 with a detail naming the database adapter | Refused at startup (§11.6): `SerializableCheckPlugin` probes one empty serializable transaction in `onInit` and rethrows `UnsupportedIsolationLevelError`; any other probe failure is left to the health endpoints.       |

### 11.5 Residual risk, accepted

- **Serializable isolation on other backends.** The design relies on the database enforcing
  `serializable`. It is proved on PostgreSQL 16 through the Drizzle arm by `test/postgres.test.ts`;
  the other backends were not probed. The memory database serializes only within one process.
- **The purge's own writes outside a transaction.** The record delete and the `lastFailedAt` update
  run outside a transaction. Only the purge writes a `purging` record, so no hold can interleave
  with the delete; a `lastFailedAt` update that meets a hold in progress is lost on memory (the
  hold's commit overwrites the row) or makes the hold fail with 409 on PostgreSQL. Neither changes a
  hold's outcome.
- **A losing request is the client's to retry.** A hold refused with 409 applied nothing; the
  example does not retry it on the server.

### 11.6 L-7 — decision record (maintainer, 2026-12-03)

The fresh audit at `3601f8be9` found that a deployment whose database cannot run `serializable`
transactions served every hold with a 501 whose detail names the adapter (the database plugin's
deliberate caller-safe message). The maintainer chose to refuse at startup (option B) rather than
accept it or defer it to the database plugin.

| Framework        | When a missing isolation level surfaces                                                                                                                                                  | What a client sees                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Django           | Its system checks run automatically on `migrate` and other management commands ([checks](https://docs.djangoproject.com/en/5.2/ref/checks/)), so a misconfiguration stops a deploy       | The 500 view receives no exception data                                                      |
| Rails            | `TransactionIsolationError` is raised when the transaction is called ([DatabaseStatements](https://api.rubyonrails.org/classes/ActiveRecord/ConnectionAdapters/DatabaseStatements.html)) | Depends on the application's error handling                                                  |
| Spring Boot      | Not cited for when                                                                                                                                                                       | `server.error.include-message` defaults to `never`, so the message stays out of the response |
| **This example** | **At startup**: one empty transaction with the state changes' options, in `onInit`                                                                                                       | Nothing: the application never starts on such a database                                     |

Developer impact: an operator who points the example at a Drizzle bridge without
`withIsolationSupport()`, or at an adapter that declares no `serializable`, gets a failed start
naming `UnsupportedIsolationLevelError`, the adapter and the level, instead of a running service
whose holds all fail. The way out is `withIsolationSupport()` on the Drizzle bridge
(`packages/database-plugin/src/query/drizzle-database.ts:75`) or a database that supports
`serializable`; the README's "On a real database" says so. Any other probe outcome keeps its earlier
behaviour, including no answer within one second (`PROBE_TIMEOUT_MS`, so a database that drops
packets cannot hold startup): startup continues, and the health endpoints report the database. Cost:
one empty transaction at startup, one app-local plugin, and `test/serializable-check.test.ts`
(refusal; memory start; a probe that never answers; a `transaction` that throws at once, for both a
refusal and another error; another failure ignored; removing each check, the bound or the throw
wrapper fails its test).

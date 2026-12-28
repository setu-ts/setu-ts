# @setu-ts/feature-flags-plugin

Feature flags with pluggable backends. Registers the **synchronous** `IFeatureFlags` under
`CAPABILITIES.FEATURE_FLAGS` (`'feature-flags'`).

No eager imports, and the built-in providers (`config`, `memory`, `database`) need no npm package at
all. The `launchdarkly` provider lazy-loads `@launchdarkly/node-server-sdk`, an optional peer the
application installs (`npm install @launchdarkly/node-server-sdk`); nothing imports it unless you
select that provider. See
[Optional npm drivers](https://setu-ts.dev/docs/plugins/#optional-npm-drivers) for what that means
on npm versus Deno.

Providers own a cached snapshot plus an async `start()`/`stop()` lifecycle the plugin drives, which
is what lets `isEnabled` stay synchronous at the call site.

## Installation

```typescript
import { createFlagGuard, FeatureFlagsPlugin } from '@setu-ts/feature-flags-plugin';
```

## Usage

```typescript
import { createFlagGuard, FeatureFlagsPlugin } from '@setu-ts/feature-flags-plugin';
import { CAPABILITIES, type IFeatureFlags } from '@setu-ts/common';

app.register(
  FeatureFlagsPlugin({
    provider: 'config',
    options: {
      flags: {
        'new-checkout': { enabled: false, users: ['user-1', 'user-2'] },
        'dark-mode': { enabled: true, percentage: 25 },
      },
    },
  }),
);

const flags = app.services.get<IFeatureFlags>(CAPABILITIES.FEATURE_FLAGS);
if (flags.isEnabled('new-checkout', { userId: 'user-1' })) {
  /* … */
}

// Route guard — short-circuits without calling next()
app.router.get('/beta', {
  middleware: [createFlagGuard('new-checkout', { fallback: '/' })],
  handler: betaHandler,
});
```

A failed, timed-out or invalid (`valid: false`) startup snapshot leaves LaunchDarkly
`status().healthy` false with a detail until a successful snapshot refill clears the failure, even
if SDK initialization succeeded. A refill still running when `stop()` is called writes nothing into
a later `start()`.

## Options

`FeatureFlagsPluginOptions` is a union discriminated on `provider`, so a missing per-arm field is a
compile error rather than a startup throw:

| Option     | Type                                                               | Description                 |
| ---------- | ------------------------------------------------------------------ | --------------------------- |
| `provider` | `'config' \| 'memory' \| 'database' \| 'launchdarkly' \| 'custom'` | Selects the arm.            |
| `options`  | per-arm shape                                                      | Configuration for that arm. |

`options` is required for `'config'` (`{ flags }`), `'database'`, `'launchdarkly'` and `'custom'`
(`{ instance }`), and optional for `'memory'`. See [Providers](#providers) for behaviour and
[LaunchDarkly](#launchdarkly) for that arm's fields.

## Providers

| `provider`       | Behaviour                                                                     |
| ---------------- | ----------------------------------------------------------------------------- |
| `'config'`       | Immutable inline flags.                                                       |
| `'memory'`       | Mutable map — `setFlag` / `removeFlag` / `replaceFlags`.                      |
| `'database'`     | Polls an injected `IFlagStore` on one interval; keeps the last good snapshot. |
| `'launchdarkly'` | LaunchDarkly, via the SDK's one synchronous read — see below.                 |
| `'custom'`       | Any `FlagProvider` you supply.                                                |

`DatabaseProvider` arms a single poll timer in `start()`. On a poll failure it retains the previous
snapshot and reports the degradation rather than flipping every flag off. `refreshIntervalMs` is a
whole number of milliseconds from 1 to 2147483647, default 30000.

In a flag definition, `enabled` is `true` or `false`. A definition of another form is refused in the
options, and in a database row it is off and logged once per load.

## Evaluation precedence

**Allowlist first, then `enabled`, then percentage.** A `users` entry overrides `enabled: false`, so
`{ enabled: false, users: ['user-1'] }` turns the flag on for those users only.

The rollout bucket is a deterministic FNV-1a-32 hash of `(flag, userId) % 100`, so a user's bucket
is stable across processes and restarts. A partial rollout with **no `userId` evaluates to
`false`**.

## Guard behaviour

`createFlagGuard(flag, options?)` redirects with `302` when `fallback` is set, otherwise responds
with `statusCode ?? 404`. It never calls `next()`. An unregistered feature-flags capability is
allowed to propagate rather than silently opening the route.

The flag is evaluated with `isEnabledAsync` when the resolved service exposes it — the async path
awaits the backing provider, so a flag whose synchronous answer is a cold-context fallback does not
refuse the request the async evidence would let through — and with `isEnabled` otherwise.

`statusCode` must be an integer from 400 to 599; anything else throws a `RangeError` when the guard
is created, whether or not `fallback` is set. The refusal title describes the status actually
served: `Unauthorized` (401), `Forbidden` (403), `Not Found` (404), `Gone` (410),
`Unavailable For Legal Reasons` (451), `Service Unavailable` (503), and `Error` for any other status
in the range.

## LaunchDarkly

Supported through the `'launchdarkly'` arm. The Node server SDK's `variation`/`allFlagsState` are
**async**, which no provider can reconcile with the synchronous committed `isEnabled` directly — the
bridge is `LDFlagsState.getFlagValue`, the SDK's one synchronous read, behind a per-context snapshot
cache.

A context whose snapshot has not loaded yet returns `fallbackValue` and schedules a background
refill, coalesced per key so a hot loop over uncached users does not stampede. `isEnabledAsync`
carries no such caveat — it awaits the SDK and is the accurate entry point when a cold read matters.

The snapshot cache is keyed by the **whole context** — the user, the tenant and the kept targeting
attributes — so one tenant's (or one attribute set's) snapshot is never served to another. A caller
that varies an attribute per request therefore gets a cache miss on the synchronous path — one
`fallbackValue` per new context, then real state once the refill lands — so use `isEnabledAsync`
where the attributes vary per request. An attribute value must be a string, number or boolean — any
other value is dropped with a warning naming the attribute (the first 100 names; one summary warning
after that); `maxCachedContexts` also caps background refills in flight. The cache stays capped by
`maxCachedContexts` (default 10,000), and an empty `userId` or `tenantId` counts as absent.

With a `tenantId`, LaunchDarkly receives a multi-context —
`{ kind: 'multi', user: { key, …attributes }, tenant: { key: tenantId } }` — because LaunchDarkly
targets an organisation through its own context kind with its own key: target tenants in
LaunchDarkly with the context kind `tenant`. The attributes named `key`, `kind`, `anonymous` and
`_meta` are dropped from a caller's `FlagContext.attributes` — the user key, kind and anonymous flag
always come from the framework context — and the provider logs one warning per name the first time
it drops it, naming the attribute but never its value. `name` is an ordinary attribute and passes
through.

`LaunchDarklyContext` is the union `LaunchDarklyUserContext | LaunchDarklyMultiContext`
(**BREAKING**): code that reads `.key` on it, or checks `.kind === 'user'`, must narrow first — that
covers callers of `toLaunchDarklyContext` and injected `ILaunchDarklyClient` implementations that
read context fields. A client that only forwards the context keeps compiling.

Set `maxCachedContexts` alongside `provider` and `options` on the `'launchdarkly'` plugin arm:
`FeatureFlagsPlugin({ provider: 'launchdarkly', maxCachedContexts: 1_000, options: { sdkKey } })`.
The default is 10,000 snapshots. A positive integer is required; invalid limits throw a `RangeError`
naming `maxCachedContexts` at provider construction. Hits refresh recency; insertion past the limit
evicts the least recently used snapshot. An evicted user behaves like a first-time user: fallback
while a background refill runs. Direct construction accepts the same limit as the third argument:
`new LaunchDarklyProvider(config, logger, maxCachedContexts)`.

| Option               | Type                      | Default | Description                                                                                                                                                                                                                                                                                                                                             |
| -------------------- | ------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sdkKey`             | `string`                  | —       | Required unless `client` is injected.                                                                                                                                                                                                                                                                                                                   |
| `client`             | `ILaunchDarklyClient`     | —       | Prebuilt client; the SDK module is never loaded.                                                                                                                                                                                                                                                                                                        |
| `fallbackValue`      | `boolean`                 | `false` | Value for an unloaded context; also the SDK default in `isEnabledAsync`.                                                                                                                                                                                                                                                                                |
| `initTimeoutSeconds` | `number`                  | `5`     | Initial connection wait, passed to the SDK as `timeout` and enforced as a deadline on the wait and, separately, on the startup snapshot, so startup can take up to twice the budget and an unreachable LaunchDarkly cannot hold it longer. A timeout leaves the provider degraded rather than failing startup. Must be above `0` and at most `2147483`. |
| `ldOptions`          | `Record<string, unknown>` | —       | Forwarded verbatim as the SDK `init()` second argument.                                                                                                                                                                                                                                                                                                 |

## Exports

| Export                        | Kind      |
| ----------------------------- | --------- |
| `adaptLaunchDarklyModule`     | function  |
| `createFlagGuard`             | function  |
| `createProvider`              | function  |
| `FeatureFlagsPlugin`          | function  |
| `loadLaunchDarklyModule`      | function  |
| `toLaunchDarklyContext`       | function  |
| `ConfigProvider`              | class     |
| `DatabaseProvider`            | class     |
| `FeatureFlagService`          | class     |
| `LaunchDarklyModuleError`     | class     |
| `LaunchDarklyProvider`        | class     |
| `MemoryProvider`              | class     |
| `ConfigProviderOptions`       | interface |
| `CustomProviderOptions`       | interface |
| `DatabaseProviderOptions`     | interface |
| `FlagContext`                 | interface |
| `FlagDefinition`              | interface |
| `FlagGuardOptions`            | interface |
| `FlagProvider`                | interface |
| `FlagProviderStatus`          | interface |
| `IFeatureFlags`               | interface |
| `IFlagStore`                  | interface |
| `ILaunchDarklyClient`         | interface |
| `ILaunchDarklyFlagsState`     | interface |
| `ILaunchDarklyModule`         | interface |
| `LaunchDarklyMultiContext`    | interface |
| `LaunchDarklyProviderConfig`  | interface |
| `LaunchDarklyProviderOptions` | interface |
| `LaunchDarklyUserContext`     | interface |
| `MemoryProviderOptions`       | interface |
| `FeatureFlagsPluginOptions`   | type      |
| `FlagProviderType`            | type      |
| `LaunchDarklyContext`         | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#feature-flags-setu-tsfeature-flags-plugin).

## Readiness and dependency outages (M113b)

A failed provider keeps `feature-flags` `up` with `data.healthy: false` and `data.detail` when
available. `/ready` stays 200 while the last good snapshot serves. Alert on `data.healthy` instead
of the overall health status. `/health` includes `data` only with `HealthPlugin({ details: true })`;
the default body carries each check's `status` alone. Detailed reports expose every indicator's
data, so protect the health endpoints when they carry it
([Statuses](https://github.com/setu-ts/setu-ts/blob/main/packages/health-plugin/README.md#statuses)).

# @setu-ts/feature-flags-plugin

Feature flags with pluggable backends. Registers the **synchronous** `IFeatureFlags` under
`CAPABILITIES.FEATURE_FLAGS` (`'feature-flags'`).

No eager imports, and the built-in providers (`static`, `memory`, `database`) need no npm package at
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
    provider: 'static',
    options: {
      flags: {
        'new-checkout': { enabled: true, users: ['user-1', 'user-2'], percentage: 0 },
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
| `provider` | `'static' \| 'memory' \| 'database' \| 'launchdarkly' \| 'custom'` | Selects the arm.            |
| `options`  | per-arm shape                                                      | Configuration for that arm. |

`options` is required for `'static'` (`{ flags }`), `'database'`, `'launchdarkly'` and `'custom'`
(`{ instance }`), and optional for `'memory'`. See [Providers](#providers) for behaviour and
[LaunchDarkly](#launchdarkly) for that arm's fields.

An unknown key in the plugin options or in a provider's `options` is refused with a `TypeError` for
every provider, including `'custom'` and `'memory'`. A key set to `undefined` counts as absent.

## Providers

| `provider`       | Behaviour                                                                     |
| ---------------- | ----------------------------------------------------------------------------- |
| `'static'`       | Immutable inline flags.                                                       |
| `'memory'`       | Mutable map — `setFlag` / `removeFlag` / `replaceFlags`.                      |
| `'database'`     | Polls an injected `IFlagStore` on one interval; keeps the last good snapshot. |
| `'launchdarkly'` | LaunchDarkly, via the SDK's one synchronous read — see below.                 |
| `'custom'`       | Any `FlagProvider` you supply.                                                |

`DatabaseProvider` arms a single poll timer in `start()`. `refreshIntervalMs` is a whole number of
milliseconds from 1 to 2147483647, default 30000. `requestTimeoutMs` bounds one load of the store: a
finite number from 0 to 2147483647, default 5000, and `0` means no limit. A load past the bound
counts as a failed load. Loads never overlap: a poll due while a load is still running is skipped.

At start, `start()` loads once and a failed first load stops startup. Later, a poll failure retains
the previous snapshot and reports the degradation rather than flipping every flag off; the next
successful poll clears it.

A definition may carry only `enabled`, `percentage`, `users` and `tenants`. An unknown field, an
empty `users` or `tenants` list, or another malformed member is refused in code — in `options`,
`setFlag` and `replaceFlags`. From a store, that flag is off for everyone, the other flags load, and
the problem is logged once per flag until the problem text changes or the flag loads cleanly. A
store query should return only those four fields, and leave out an empty or null list:

```typescript
import type { FlagDefinition, IFlagStore } from '@setu-ts/feature-flags-plugin';

interface FlagRow {
  name: string;
  enabled: boolean;
  percentage: number | null;
  users: string[] | null;
  tenants: string[] | null;
}
declare function fetchFlagRows(): Promise<FlagRow[]>; // your query

const store: IFlagStore = {
  async loadFlags(): Promise<Readonly<Record<string, FlagDefinition>>> {
    const rows = await fetchFlagRows();
    const flags: Record<string, FlagDefinition> = {};
    for (const row of rows) {
      flags[row.name] = {
        enabled: row.enabled,
        ...(row.percentage !== null ? { percentage: row.percentage } : {}),
        ...(row.users !== null && row.users.length > 0 ? { users: row.users } : {}),
        ...(row.tenants !== null && row.tenants.length > 0 ? { tenants: row.tenants } : {}),
      };
    }
    return flags;
  },
};
```

## Evaluation precedence

The rules run in this order:

1. `enabled: false` is off for everyone, listed users included.
2. `tenants`, when present, restricts the flag: a context whose `tenantId` is not listed — including
   a context with no tenant — is off.
3. A listed `users` entry is on, ahead of any percentage.
4. `percentage` rolls out by bucket. Otherwise an enabled flag is on.

To open a flag for a few users only, use `{ enabled: true, users: ['user-1'], percentage: 0 }`.

The rollout bucket is a deterministic MurmurHash3 x86 32-bit hash over 10,000 steps: the flag seeds
the hash of the `userId`, so each flag places users independently. The threshold is
`Math.round(percentage * 100)` steps of 0.01, so shares down to 0.01% work; a percentage above 0
that rounds to 0 steps is off. `percentage: 100` and above is on for everyone, `0` and below is off,
and a partial rollout with **no `userId` evaluates to `false`**.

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

The `context` option is a static object or a function. A function is called once per request, may
return a context, `undefined`, or a promise of either, and `undefined` means no context — not the
derived one. A function that throws or rejects leaves the route closed: the error propagates and the
handler does not run. Any other `context` type is refused when the guard is created.

```typescript
import { createFlagGuard } from '@setu-ts/feature-flags-plugin';

app.router.get('/beta', {
  middleware: [
    createFlagGuard('new-checkout', {
      context: (ctx) => (ctx.request.user ? { userId: ctx.request.user.id } : undefined),
    }),
  ],
  handler: betaHandler,
});
```

## LaunchDarkly

Supported through the `'launchdarkly'` arm. The Node server SDK's `variation`/`allFlagsState` are
**async**, which no provider can reconcile with the synchronous committed `isEnabled` directly — the
bridge is `LDFlagsState.getFlagValue`, the SDK's one synchronous read, behind a per-context snapshot
cache.

A context whose snapshot has not loaded yet returns `fallbackValue` and schedules a background
refill, coalesced per key so a hot loop over uncached users does not stampede. `isEnabledAsync`
carries no such caveat — it awaits the SDK and is the accurate entry point when a cold read matters.

When LaunchDarkly edits one flag, only that flag falls back to `fallbackValue` until its refill
lands; other flags keep answering from their snapshot. An SDK update without a flag key drops every
snapshot. `isEnabledAsync` answers `false` for an unknown flag once the client is connected, even
when `fallbackValue` is `true`; before connection it returns `fallbackValue`. `stop()` sends pending
events with a bounded `flush()` before closing the client.

Without a `userId`, every visitor is evaluated as the shared `__anonymous__` key, so all visitors
share one rollout. Pass your own key, such as a cookie id, as `userId` to tell visitors apart.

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
| `DatabaseProvider`            | class     |
| `FeatureFlagService`          | class     |
| `LaunchDarklyModuleError`     | class     |
| `LaunchDarklyProvider`        | class     |
| `MemoryProvider`              | class     |
| `StaticProvider`              | class     |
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
| `StaticProviderOptions`       | interface |
| `FeatureFlagsPluginOptions`   | type      |
| `FlagProviderType`            | type      |
| `LaunchDarklyContext`         | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#feature-flags-setu-tsfeature-flags-plugin).

## Readiness and dependency outages

A failed provider keeps `feature-flags` `up` with `data.healthy: false` and `data.detail` when
available. `/ready` stays 200 while the last good snapshot serves. Alert on `data.healthy` instead
of the overall health status. `/health` includes `data` only with `HealthPlugin({ details: true })`;
the default body carries each check's `status` alone. Detailed reports expose every indicator's
data, so protect the health endpoints when they carry it
([Statuses](https://github.com/setu-ts/setu-ts/blob/main/packages/health-plugin/README.md#statuses)).

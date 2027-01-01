# @setu-ts/service-discovery-plugin

Service discovery for Setu-TS — turns a logical service name into a reachable address, balances
across the instances behind it, and takes them out of rotation when callers report failures.

Registers an `IServiceDiscovery` under `CAPABILITIES.SERVICE_DISCOVERY`. **Zero npm dependencies**:
the HTTP providers run on web-standard `fetch` and the DNS provider on the optional
`IRuntimeServices.dns` (or `IRuntimeServices.createDnsResolver` when `servers` is set).

## Install

```bash
npm install @setu-ts/service-discovery-plugin
# Deno: deno add npm:@setu-ts/service-discovery-plugin
```

## Quick start

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { discoveryFetch, ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';
import { CAPABILITIES, type IServiceDiscovery } from '@setu-ts/common';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    ServiceDiscoveryPlugin({
      provider: 'static',
      services: {
        billing: [
          { host: '10.0.0.1', port: 8080 },
          { host: '10.0.0.2', port: 8080, weight: 3 },
        ],
      },
    }),
  ],
});

await app.start({ port: 3000 });

const discovery = app.services.get<IServiceDiscovery>(CAPABILITIES.SERVICE_DISCOVERY);
const response = await discoveryFetch(discovery, 'billing', '/invoices', {
  signal: AbortSignal.timeout(2000),
});
```

`discoveryFetch` picks an instance, sends the request once and reports the result, so an instance
that keeps failing is taken out of use. Without an instance it throws `DiscoveryUnavailableError`,
which a route answers as 503. For the address alone use `discovery.resolveUrl()`; nothing is
reported then.

## Providers

| Provider       | Reads                              | `watch()`                   | Runtimes            |
| -------------- | ---------------------------------- | --------------------------- | ------------------- |
| `'static'`     | A literal list in your options     | Fires once, then never      | All, incl. Workers  |
| `'consul'`     | `GET /v1/health/service/:service`  | Blocking queries (push)     | All, incl. Workers  |
| `'kubernetes'` | EndpointSlices from the API server | Watch stream (push)         | All, incl. Workers¹ |
| `'dns'`        | `SRV` or `A`/`AAAA` records        | Polled at `watchIntervalMs` | Deno, Node, Bun     |
| `'custom'`     | Your own `DiscoveryProvider`       | Whatever you implement      | Yours               |

<!-- version:history -->

¹ Workers needs an explicit `token`, since it has no file system to read the projected
service-account token from. So does any process outside a pod (a developer machine, a VM): without
`token` the provider reads `/var/run/secrets/kubernetes.io/serviceaccount/token`, and since 0.11.0 a
missing file is reported by one startup warning and a `DiscoveryUnavailableError` that name `token`
and `apiServer`, rather than a silent `down`.

The `'dns'` arm needs `IRuntimeServices.dns`, which Cloudflare Workers does not supply — its network
access is `fetch`, which resolves names internally and exposes no lookup surface. Configuring it
there throws `DiscoveryUnavailableError` at `register()`, naming the alternatives.

## Load balancing

`strategy` is `'round-robin'` (default), `'random'`, or `'weighted-random'`, set per plugin and
overridable per call:

```typescript
await discovery.pick('billing', { strategy: 'weighted-random' });
```

`weighted-random` reads `ServiceInstance.weight` (absent means `1`, non-positive means never
selected). The DNS provider maps an `SRV` record's own weight onto it, so a zone's intent is
honoured with no extra configuration. Randomness comes from `IRuntimeServices.randomBytes`, never
`Math.random()`.

`SRV` resolution keeps only the records in the numerically **lowest priority tier**, per RFC 2782 —
a primary tier and its designated fallback are not mixed into one pool.

## Outlier ejection

Discovery stops picking instances that keep failing. `discoveryFetch` reports every call: an answer
from 500 on or a failed connection is a failure, any other answer a success, and a call its caller
cancelled is not reported. With another client, report by hand:

```typescript
const instance = await discovery.pick('billing');
if (instance === null) throw new Error('no billing instance');

try {
  // An IPv6 address needs brackets in a URL.
  const host = instance.host.includes(':') ? `[${instance.host}]` : instance.host;
  const response = await fetch(`http://${host}:${instance.port}/invoices`);
  discovery.report(instance, response.status < 500 ? 'success' : 'failure');
} catch (error) {
  discovery.report(instance, 'failure');
  throw error;
}
```

Defaults: 5 failures inside a 30 s rolling window eject an instance for 30 s; one success clears its
window and un-ejects it immediately. `ejection: false` disables the mechanism. `windowMs` and
`durationMs` are whole numbers of milliseconds from `1` to `2147483647`.

Two safeguards exist because ejection can otherwise amplify a correlated failure into a total
outage. `maxEjectionPercent` (default `50`) caps how much of a service may be ejected at once, and
if every instance is ejected anyway, `pick()` falls back to the unfiltered list rather than
returning `null`. Ejection state is **per-process**; a cluster-wide view is not attempted.

`resolve()` deliberately does **not** filter ejected instances — it reports what discovery knows,
while `pick()` reports what is usable.

### Composing with the resilience plugin

Ejection is a different mechanism from a circuit breaker, not a duplicate of one. `wrap()` breaks a
**call site** — after enough failures it stops calling at all, which for a multi-instance service
means refusing healthy instances because unhealthy ones failed. Ejection removes a **pool member**
while the call site stays open. They compose by re-picking inside the wrapped call:

```typescript
import { discoveryFetch } from '@setu-ts/service-discovery-plugin';

const call = resilience.wrap(
  async (signal) => {
    const response = await discoveryFetch(discovery, 'billing', '/invoices/42', { signal });
    if (response.status === 404) return null; // an answer, not a failure
    if (!response.ok) {
      throw Object.assign(new Error('Billing refused'), { status: response.status });
    }
    return await response.json();
  },
  { timeoutMs: 2000, retry: { limit: 3, delayMs: 100, backoff: 'exponential' } },
);
```

`wrap` re-enters the function on every attempt, so each retry picks again and lands on a different
instance once the failing one is ejected. The `status` on the error keeps a 4xx from being repeated.
Subscribe with `discovery.watch('billing', …)` when a caller must learn of membership changes
promptly: without a watch, a change reaches `pick()` and `resolve()` no sooner than the first call
after the cached list is `cacheTtlMs` old, because the refresh is the background read a warm call
starts.

## Watching for changes

A refused watch, such as a Kubernetes role without the `watch` right, lists again after 250 ms,
doubling to 5 s, or as long as `Retry-After` says (at most a minute). The Consul watch pauses the
same way when an answer comes at once without a new index.

```typescript
const unsubscribe = await discovery.watch('billing', (instances) => {
  console.log(`billing now has ${instances.length} instances`);
});
```

The listener receives the **full** list. Each delivery updates the cache through the same rule as
reads: an empty change to a nonempty list is held for `emptyAnswerGraceMs`. One timer then starts a
coalesced background read at the grace deadline; an empty answer replaces the list and is delivered
to every watcher, even if the backend never repeats the empty change. Read-path list changes also
reach watchers, once per change. A read of a watched name still starts a background refresh once its
list is `cacheTtlMs` old. If a listener synchronously triggers a newer delivery, the older broadcast
stops before reaching further subscribers. On Cloudflare Workers a watch lasts only as long as the
request that started it, so call `resolve` or `pick` in each request there.

Subscribers to one name share one provider watch. A later subscriber receives the cached list at
once; a listener may receive the current list on subscription and the same list more than once. The
provider watch stops when the last subscriber unsubscribes. A throwing listener does not block other
listeners or mark discovery degraded. Its error logs at `warn` as
`service-discovery-plugin: watch listener for '<name>' failed`, with the service name and masked
error and no instance data, once per name until every failing listener has succeeded, unsubscribed,
or its watch stopped. A read that started before a newer watch delivery neither replaces the
delivered list nor marks the name failed or starts retry spacing; a superseded failure opens no
outage or recovery log.

Closing invalidates every watch before attempting all provider stops. Cleanup failures surface
together after every stop has been attempted. A watch whose provider setup is still pending at close
is stopped when that setup settles, and a failure of that stop rejects every `watch()` waiting on
that setup. A read still queued at close never calls the provider.

Discovery names should be chosen by the application, never taken from a request. As a backstop, the
resolve warnings of names with no non-empty list (never resolved, or only ever empty) share a budget
of 20 `warn` lines a minute; past it, further ones log at `debug` and one `warn` per minute window
says so. A name with a non-empty list always warns.

## Self-registration (Consul or a custom provider)

```typescript
import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';

ServiceDiscoveryPlugin({
  provider: 'consul',
  address: 'http://127.0.0.1:8500',
  selfRegistration: {
    serviceName: 'orders',
    address: '10.0.0.7',
    port: 3000,
    drainDelayMs: 35_000,
  },
});
```

Registration runs at `onBootstrap` and deregistration at `onStopping` — the kernel hook that fires
**before** the application starts refusing requests. Deregistering at `onShutdown` instead would
leave callers routed at an instance that refuses requests for up to one check interval on every
rolling deploy. `drainDelayMs` then keeps serving normally for that long after deregistering, so
callers holding a stale instance list are served rather than refused while the change propagates.
Size the drain to cover a caller's `cacheTtlMs` (30 000 by default) plus one refresh: 35 000 keeps
serving until every caller whose list predates the deregistration has made the warm call that
refreshes past it.

Above 30 seconds, as here, also give the hook that waits more time than the drain, and raise the
time your platform gives the process:

```ts
await app.start({ port: 3000, hookTimeoutMs: 40_000 });
```

The default id is `<serviceName>@<address>:<port>`, stable across restarts, so a restarted process
replaces its own orphan. `address` must be this instance's own address: a shared hostname gives two
instances the same default id, so one replaces the other's entry. Inside the service name and
address, `%` becomes `%25` and `@` becomes `%40`; no other character is encoded, so IPv6 remains
readable. Set `id` explicitly for another identity.

The health check is **not optional**: it defaults to
`{ httpPath: '/health', intervalSeconds: 10, deregisterAfterSeconds: 60 }` and cannot be disabled.
`intervalSeconds` and `deregisterAfterSeconds` are seconds, at least `0.001`. `onBootstrap` runs
before the socket is bound, so the instance is advertised a moment before it can serve — that window
is harmless only because Consul marks a newly registered service critical until its first check
passes and every read here sends `passing=true`.

Configuring `selfRegistration` with static, kubernetes or dns, or with a custom provider that has no
`registerSelf`, throws `SelfRegistrationNotSupportedError` at `register()` rather than silently
doing nothing.

A custom provider receives the resolved check as `registration.check` and must apply it itself: the
plugin only verifies that `registerSelf` exists. The pre-bind window above is safe only if the
provider's backend holds the instance out of rotation until that check passes.

## Kubernetes RBAC

The `kubernetes` provider reads EndpointSlices with the pod's projected ServiceAccount token, so it
needs permission the plugin cannot grant itself:

```yaml
rules:
  - apiGroups: ['discovery.k8s.io']
    resources: ['endpointslices']
    verbs: ['get', 'list', 'watch']
```

`watch` is required as well as `list` — the provider re-LISTs on every watch event. The framework's
Helm chart renders this Role and its RoleBinding when `serviceDiscovery.enabled=true`; see the
[deployment guide](https://github.com/setu-ts/setu-ts/blob/main/docs/deployment.md).

## Kubernetes in-cluster TLS

The API server presents a cluster-internal CA that `fetch` rejects. No code change fixes this from
inside the process — point the runtime at the mounted CA bundle:

- Deno: `DENO_CERT=/var/run/secrets/kubernetes.io/serviceaccount/ca.crt`
- Node: `NODE_EXTRA_CA_CERTS=/var/run/secrets/kubernetes.io/serviceaccount/ca.crt`

The `http` option is the alternative: supply your own `IDiscoveryHttp` over a TLS-configured client.

<!-- version:history -->

Without the CA the pod never becomes ready, and since 0.13.0 the readiness probe says why: the first
failure logs one `warn` under `service-discovery-plugin: kubernetes` naming the cause (Deno's
`UnknownIssuer`, or the API server's HTTP status), repeats log at `debug`, and the recovery logs one
`info`. A cold resolve's `DiscoveryUnavailableError` message ends with the same cause.

Service-account tokens are re-read from disk (memoized for 60 s) rather than read once at startup,
because Kubernetes rotates projected tokens roughly hourly — a token captured at registration stops
working while the pod is still healthy.

## Options

| Option               | Arms               | Default                      | Notes                                                                                                                                                                                |
| -------------------- | ------------------ | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `provider`           | all                | —                            | Discriminant; always explicit                                                                                                                                                        |
| `cacheTtlMs`         | all                | `30_000`                     | Age that starts a background refresh; `0` refreshes every warm call; outside 0–2147483647 or `NaN` is refused                                                                        |
| `resolveTimeoutMs`   | all                | `2000`                       | Read bound, including DNS watch ticks; `0` unbounded; finite 0–2147483647                                                                                                            |
| `emptyAnswerGraceMs` | all                | `30_000`                     | Hold a warm list on empty answers; `0` immediate; finite 0–2147483647                                                                                                                |
| `strategy`           | all                | `'round-robin'`              | Overridable per `pick()` call                                                                                                                                                        |
| `ejection`           | all                | see above                    | `false` disables                                                                                                                                                                     |
| `selfRegistration`   | consul (+ custom)  | —                            | Throws on the other arms                                                                                                                                                             |
| `drainDelayMs`       | consul             | `0`                          | `selfRegistration`'s serve-on after deregistration; a whole number of milliseconds from `0` to `2147483647`; see [Self-registration](#self-registration-consul-or-a-custom-provider) |
| `watchIntervalMs`    | static, dns        | `30_000`                     | A whole number of milliseconds from `1` to `2147483647`. Absent from the push-based arms                                                                                             |
| `services`           | static             | —                            | Unknown name resolves to `[]`                                                                                                                                                        |
| `address`            | consul             | —                            | Agent base URL; one that does not parse or holds credentials is refused at startup, with any `http` transport; use `token`                                                           |
| `token`              | consul, kubernetes | — / projected token file     | Consul: `X-Consul-Token`; Kubernetes: bearer                                                                                                                                         |
| `datacenter`         | consul             | —                            | Sent as `?dc=`                                                                                                                                                                       |
| `waitSeconds`        | consul             | `30`                         | Seconds, at least `1`; clamped to Consul's maximum of `600`                                                                                                                          |
| `namespace`          | kubernetes         | —                            | Required                                                                                                                                                                             |
| `apiServer`          | kubernetes         | in-cluster env               | Required outside a cluster; one that does not parse or holds credentials is refused at startup                                                                                       |
| `portName`           | kubernetes         | —                            | Required when a service exposes several ports. A `portName` no slice has, when some slice declares a port, rejects with `DiscoveryUnavailableError` and lists the port names found.  |
| `mode`               | dns                | —                            | `'srv'` or `'a'`                                                                                                                                                                     |
| `domainTemplate`     | dns                | `'{service}.service.consul'` | `{service}` is substituted                                                                                                                                                           |
| `port`               | dns (`'a'` only)   | —                            | Mandatory: address records carry no port                                                                                                                                             |
| `servers`            | dns                | host resolver                | Nonempty IP literals with optional ports; IPv6 ports need brackets; needs `runtime.createDnsResolver`                                                                                |
| `secure`             | consul, k8s, dns   | `false`                      | Decides the `https` scheme                                                                                                                                                           |
| `http`               | consul, kubernetes | `fetch`                      | Injectable transport                                                                                                                                                                 |
| `discovery`          | custom             | —                            | Your `DiscoveryProvider`, used as supplied                                                                                                                                           |

## Faults

Warm names always answer from cache immediately. Once a list is `cacheTtlMs` old, a call starts a
background refresh, and concurrent refreshes for one name coalesce. `cacheTtlMs: 0` starts a refresh
on every warm call, coalesced while one runs. On Cloudflare Workers refreshes do not coalesce: each
call starts its own until one answer is stored, and an older read never replaces a newer answer. The
last good list survives failures indefinitely. Cold names await one coalesced read, bounded by
`resolveTimeoutMs` (default 2000 ms, `0` unbounded) — on Cloudflare Workers each cold call reads for
itself under the same bound and order rule — and reject with a branded 503 when it fails, including
a Kubernetes API token rejection (401/403). Every provider-thrown `DiscoveryUnavailableError` passes
through unbranded and answers 500. The built-in providers throw it for a multi-port Kubernetes
service with no `portName`, a missing projected token file or no runtime `fs` when no explicit token
was supplied, or a Kubernetes service-account / Consul ACL token holding anything but visible ASCII.
A failed background refresh spaces retries by 1, 2, 4, 8, 16, then 30 seconds per name; refreshes
that overlap and fail together count once, and a successful answer resets the spacing.

An empty answer holds a nonempty list for `emptyAnswerGraceMs` (default 30000 ms; `0` replaces at
once). Read and watch callers see the same held list, with `degraded: true`. Nonempty answers reset
the grace and clear its timer. A per-name timer starts a background read at the grace deadline,
coalesced with any active read and subject to normal failure retry spacing. Its empty answer
replaces the list and reaches every watcher without another backend event. A cold empty answer (a
name with no list yet, such as an absent DNS name) is cached like any other, but at most 256
unwatched names that have only ever answered empty stay cached; past that, the oldest is evicted (a
failing one last), and watched names are never evicted. This cap covers only empty-only names.
Nonempty cached names remain until close, so a provider answering request-supplied names can grow
the cache without bound. Replacement and close clear the timer. An empty answer succeeded, so it
does not raise `staleForMs` or incur failure spacing.

DNS NXDOMAIN/no-record answers (`ENOTFOUND`, `ENODATA`, Deno `NotFound`, including wrapped causes)
resolve to `[]` only when every failed address family says absent. Any timeout or other failure
rejects and is reflected in health. Use a trusted resolver: a spoofed absent-name answer can empty
the list after the grace. On Deno 2.9.6, SERVFAIL also reads as `NotFound`, so it becomes `[]` after
the same grace rule.

The DNS arm accepts `servers?: readonly string[]`, for example `['127.0.0.1:7853', '[::1]:53']`.
Accepted entries are IPv4 (`127.0.0.1`), IPv4 with port (`127.0.0.1:7853`), bare IPv6 (`::1`), and
IPv6 with a bracketed port (`[::1]:53`). Ports are decimal 1–65535; omitted ports use 53. An empty
list, host names, empty strings, whitespace, malformed IPs and IPv6 zones are refused with a
`RangeError` (naming the entry; an empty list reads `servers must be a non-empty array`) at
`ServiceDiscoveryPlugin()` construction. A valid bare IPv6 literal such as `::1:5353` is an address
on port 53; to specify a port use brackets. `servers` requires `runtime.createDnsResolver` (Node,
Bun, Deno; not Workers); without it startup throws `DiscoveryUnavailableError` naming `servers`.
Omitting `servers` uses `runtime.dns`. With `servers`, the `srv` mode also looks up the names inside
the records with those servers, so instances carry addresses. With `secure: true` they keep the
name, because the certificate is checked against it: the host must be able to resolve it.
`resolveTimeoutMs` bounds the whole lookup across all servers, one attempt each; fractions are
rounded up with `Math.ceil` for the runtime's integer bound. `0` adds no lookup timer. On Deno a
lookup may run about 2 s past the bound before its underlying operation ends. Reads and watches
share one pending raw lookup per name, even across aborted or timed-out cold reads; a caller
stopping its wait does not cancel the shared query. DNS record TTLs are not read: `cacheTtlMs` is
the age threshold for starting a background refresh, not a bound on returned data.

Read failures log under `service-discovery-plugin: <kind> resolve '<serviceName>'`: first or changed
error at `warn`, identical repeats at `debug`, recovery at `info`, with URL userinfo masked. A name
keeps its reporter while its failure run is open, across cold and warm failures, so repeats log at
debug and the first success logs the recovery at info; the reporter is dropped at recovery. At most
256 cold names keep a reporter at once; a 257th cold failure evicts the least recently failing cold
name (its recovery then logs nothing). Warm names with nonempty cached lists retain their reporter
until recovery, regardless of cold-name churn. A watch listener error logs at `warn` once per name
(see Watching). Cold failures are not retry-spaced and do not mark discovery degraded. A DNS failure
may also produce a probe reporter line.

## Health indicator

<!-- version:history -->

Registered as `service-discovery`. Since 0.1.0-alpha.9 it composes three facts:

- `everResolved` — `false` until the first successful provider read, so a backend that was never
  reached is `down`, not `up`.
- `data.degraded` — true when a warm name's last read failed, or an empty answer is held during its
  grace; the status stays `up`. Visible with `HealthPlugin({ details: true })`. Cold failures reject
  and log, then leave no cached failure state.
- `isHealthy()` — the provider's reachability probe (Consul `GET /v1/status/leader`, Kubernetes a
  `limit=1` EndpointSlice LIST). DNS uses the last lookup outcome: an absent name is success; any
  other failure, including a lookup abandoned at its bound, is unreachable. Before a lookup DNS
  reports reachable and issues no health lookup of its own. Stopping a DNS watch preserves the prior
  lookup outcome. Every provider's `isHealthy()` result passes through the same 5 s cache.

| Status | Meaning                                                                                                                                                                                                                                                            |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `up`   | The provider is reachable, or has resolved at least one service before. A name never cached still fails while the backend is down, so alert on `data.degraded`, `data.staleForMs` and `data.reachable` (in `/health` only with `HealthPlugin({ details: true })`). |
| `down` | The provider has never resolved and is unreachable.                                                                                                                                                                                                                |

`data` reports
`{ provider, cachedServices, watchedServices, ejectedInstances, degraded, reachable, everResolved, staleForMs }`.

## Errors

`DiscoveryUnavailableError` is thrown when discovery cannot answer. Its **cold-outage** instance — a
backend read failed and nothing is cached — carries a `503 Service Unavailable` status hint, so
`errorHandler` answers a named 503 with the fixed detail "Service discovery is temporarily
unavailable." rather than a masked 500. Configuration failures are not branded: the `'dns'` arm on a
runtime with no resolver and the `'kubernetes'` arm with neither a token nor `IRuntimeServices.fs`
are refused at startup, and a multi-port service with no `portName` fails its lookup with an
unbranded `DiscoveryUnavailableError` that is answered as a 500 — a misconfiguration is the
operator's to fix, not a temporary outage. `SelfRegistrationNotSupportedError` is thrown at
`register()` when `selfRegistration` is configured on a provider with no registration API.

## Related documentation

- [Public API reference](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#service-discovery-setu-tsservice-discovery-plugin)
- [Architecture](https://github.com/setu-ts/setu-ts/blob/main/ARCHITECTURE.md)

## License

MIT

## Exports

| Export                              | Kind      |
| ----------------------------------- | --------- |
| `createDefaultDiscoveryHttp`        | function  |
| `discoveryFetch`                    | function  |
| `ServiceDiscoveryPlugin`            | function  |
| `ConsulProvider`                    | class     |
| `DiscoveryUnavailableError`         | class     |
| `DnsProvider`                       | class     |
| `KubernetesProvider`                | class     |
| `SelfRegistrationNotSupportedError` | class     |
| `StaticProvider`                    | class     |
| `ADnsDiscoveryOptions`              | interface |
| `ConsulDiscoveryOptions`            | interface |
| `ConsulProviderOptions`             | interface |
| `CustomDiscoveryOptions`            | interface |
| `DiscoveryHttpResponse`             | interface |
| `DiscoveryHttpStream`               | interface |
| `DiscoveryProvider`                 | interface |
| `EjectionOptions`                   | interface |
| `IDiscoveryHttp`                    | interface |
| `KubernetesDiscoveryOptions`        | interface |
| `KubernetesProviderOptions`         | interface |
| `SelfRegistration`                  | interface |
| `SelfRegistrationCheck`             | interface |
| `SrvDnsDiscoveryOptions`            | interface |
| `StaticDiscoveryOptions`            | interface |
| `StaticServiceDefinition`           | interface |
| `DnsDiscoveryOptions`               | type      |
| `DnsProviderOptions`                | type      |
| `ServiceDiscoveryPluginOptions`     | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Readiness and dependency outages

<!-- version:history -->

Provider reachability probes are invoked as methods, retaining their receiver. Healthy Kubernetes
and Consul providers therefore report reachable and allow `/ready` to return 200. Since 0.10.0, a
warm-cache outage also reports `up`, keeping serving replicas in rotation. `data.degraded` still
signals a failed read or a held empty answer; `data.staleForMs` is the age of the oldest list whose
last refresh failed (zero when none is failing); a warm list at any age keeps `/ready` 200. Alert on
the age; it is not a readiness cutoff. `data.reachable` exposes backend reachability. `/health`
includes `data` only with `HealthPlugin({ details: true })`; the default body carries each check's
`status` alone. Detailed reports expose every indicator's data, so protect the health endpoints when
they carry it
([Statuses](https://github.com/setu-ts/setu-ts/blob/main/packages/health-plugin/README.md#statuses)).

<!-- version:history -->

The discovery service caches reachability for 5 s, coalesces concurrent reads (except on Cloudflare
Workers), and bounds each probe at 2 s; a hung or rejecting probe reports `false`. Consul and
Kubernetes probe requests carry an `AbortSignal` aborted after 2 s by runtime timers, cleared on
completion. Health reads issue at most one backend probe request per 5 s window per service
instance; on Workers, reads that overlap without a cached outcome each issue one. Before 0.10.0, the
detached provider call threw before I/O and issued none.

Watch lookup and cache ordering: DNS polling keeps at most one raw resolver lookup pending per
watch, even after the caller-facing deadline; later ticks wait for it to settle. Kubernetes token
reads abandoned by cancellation do not update the token memo or start an HTTP request; an older read
cannot replace a newer cached token. Stopping the last subscriber also reapplies the empty-only
cache bound. Async listener rejections are isolated like synchronous throws. Only the latest call to
each listener can settle its failure state; older settlements are ignored. Removing a subscriber or
closing discovery during delivery prevents further calls to removed listeners in that broadcast.
Superseded reads never open outage or recovery logs. Empty-answer grace refreshes update retry
freshness without resetting the age used by `staleForMs`: time since the last successful refresh
that was not a held empty answer. An identical successful list resets that age too.

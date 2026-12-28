# @setu-ts/health-plugin — health checks and readiness probes

**Add it:** `setu add health` adds the dependency and inserts `HealthPlugin()` in recognized
scaffolds (already registered in REST projects). It provides `CAPABILITIES.HEALTH`
(`IHealthService`).

## Probe an upstream dependency

Replace the existing registration in `setu.config.ts`:

```ts
import { createHttpIndicator, HealthPlugin } from "@setu-ts/health-plugin";

app.register(HealthPlugin({
  indicators: [createHttpIndicator("billing", { url: "https://billing.example.com/health" })],
  indicatorTimeoutMs: 3000,
}));
```

## Read a complete health report

```ts
import { CAPABILITIES } from "@setu-ts/common";
import type { IHealthService } from "@setu-ts/common";

const health = ctx.services.get<IHealthService>(CAPABILITIES.HEALTH);
const report = await health.checkReady();
```

## Behaviour the types do not show

- Default routes are `/health`, `/live`, `/ready`. `/health` is `503` only for down, `/ready` is
  `200` only when every selected indicator is up, and `/live` always responds `200`.
- `checkLive` runs self. `checkReady` runs readiness members. `check` runs all. Set
  `readiness: { include, exclude }` to select names.
- `details` defaults to `false`: HTTP checks expose only status, while programmatic reports always
  include indicator data and measured latency.
- Indicators run concurrently, but report checks retain registration order. Duplicate names throw.
- `indicatorTimeoutMs` defaults to `5000` milliseconds. A timed-out or rejecting callback yields
  down with a fixed reason rather than serializing its thrown error.
- Pass an `IHealthIndicator` (name and check) or a factory in `indicators`. Factories resolve after
  registration. Scaffold with `setu g health-indicator`. `createHttpIndicator` accepts 2xx/3xx as
  up.

## Other options

- `endpoints` changes the probe paths; each starts with `/`. A member set to `undefined` registers
  no route; an omitted member uses its default.
- `createHttpIndicator` also takes `timeoutMs` (a whole number from `1` to `2147483647`) and an
  injected `fetcher`.
- `diagnostics` with `enabled: true` and indicator aliases enables minimized observations under
  `CAPABILITIES.HEALTH_DIAGNOSTICS` (`IHealthDiagnosticsSource`); `scheduled` opts into polling.

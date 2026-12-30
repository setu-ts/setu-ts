# @setu-ts/config-plugin — validated environment configuration

**Add it:** `setu add config` writes `ConfigPlugin` reading `.env` (the REST scaffold already has
it). It provides `CAPABILITIES.CONFIG` (`IConfig`).

## Read a setting in a route

```ts
import { CAPABILITIES } from "@setu-ts/common";
import type { IConfig, IRouterApi } from "@setu-ts/common";

export function registerSettingsRoutes(router: IRouterApi): void {
  router.get("/currency", {
    handler: (ctx) => ctx.response.json({
      currency: ctx.services.get<IConfig>(CAPABILITIES.CONFIG).get("CURRENCY", { default: "INR" }),
    }),
  });
}
```

The default fills only an absent key; an empty dotenv value returns `''`, so use
`config.get(key) || fallback` for a string where empty means unset, not booleans or numbers.

## Load once before constructing plugins

```ts
import type { IPlugin, IRuntimeServices } from "@setu-ts/common";
import { ConfigPlugin, loadConfig } from "@setu-ts/config-plugin";

export async function preloadConfig(runtime: IRuntimeServices): Promise<IPlugin> {
  const config = await loadConfig(runtime, { envFilePath: ".env", envFileOptional: true });
  return ConfigPlugin({ instance: config });
}
```

## Behaviour the types do not show

- Environment values override files; in `envFilePath` arrays the first file wins.
- Loading merges, expands references, then validates. `expandVariables` defaults to `true` and fills
  only file values; `'all'` also fills environment values, `false` fills none. `\$` in a file value
  keeps a dollar sign. `validationSchema` output becomes the snapshot.
- Without schema coercion, values remain strings; `config.get<T>` does not convert them.
- `get` returns `undefined` when absent, or the supplied default (`{ default: null }` returns
  `null`); `getOrThrow` throws and `has` returns false for `undefined` values. Printing or
  JSON-serialising the snapshot shows no values.
- `envFileOptional` tolerates an absent path; an unreadable present file still throws. Any
  configured file path needs a runtime filesystem.
- `instance` uses that snapshot directly, ignoring loading, expansion and `validationSchema`;
  declared `sections` still validate.

## Other options

- `defineConfigSection` declares prefixed `keys` and a schema; pass it in `sections`, read with
  `getConfigSection`. Sections see values a schema dropped; `get` does not. A config the loader
  never saw is checked on first use. Errors name the setting and a code, never a value.
- `diagnostics` with `enabled: true` and key/file aliases enables value-free provenance under
  `CAPABILITIES.CONFIG_DIAGNOSTICS`; omitted, the source is disabled.

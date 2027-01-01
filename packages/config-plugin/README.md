# @setu-ts/config-plugin

Configuration management plugin for Setu-TS with strict `.env` parsing, variable expansion, and
structurally compatible schema validation.

## Installation

```bash
npm install @setu-ts/config-plugin
# Deno: deno add npm:@setu-ts/config-plugin
```

## Quick Start

```typescript
import { createApplication } from '@setu-ts/kernel';
import { ConfigPlugin } from '@setu-ts/config-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import type { IConfig } from '@setu-ts/common';

const app = createApplication();

app.register(RuntimePlugin());
app.register(
  ConfigPlugin({
    envFilePath: ['.env.local', '.env'],
  }),
);

await app.start();

// Access configuration
const config = app.services.get<IConfig>(CAPABILITIES.CONFIG);
const port = config.get('PORT', { default: '3000' });
```

The default applies only to an absent key: an empty value, such as `PORT=` in a dotenv file, is
returned as `''`, so use `config.get(key) || fallback` for a string value where empty means unset.
Do not use `||` on a validated boolean or number: it would also replace `false` or `0`.

## Configuration a plugin needs at construction

Factory arguments are evaluated before `app.start()` registers `ConfigPlugin` and loads `.env`. Load
a snapshot first when another plugin needs those values at construction, then register that same
snapshot with `instance`; it is used verbatim without loading again:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { createRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';
import { ConfigPlugin, loadConfig } from '@setu-ts/config-plugin';
import { AuthPlugin } from '@setu-ts/auth-plugin';

const runtime = createRuntimeServices();
const config = await loadConfig(runtime, { envFilePath: '.env', envFileOptional: true });
const app = createApplication({
  plugins: [
    RuntimePlugin(),
    ConfigPlugin({ instance: config }),
    AuthPlugin({ jwt: { secret: config.getOrThrow<string>('JWT_SECRET') } }),
  ],
});
await app.start();
```

## Options

| Option             | Type                                | Default     | Description                                                                                                         |
| ------------------ | ----------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------- |
| `envFilePath`      | `string \| readonly string[]`       | `undefined` | Path(s) to `.env` files. No file loading when absent.                                                               |
| `envFileOptional`  | `boolean`                           | `false`     | Skip only a file that does not exist; an unreadable file still throws. On Deno, grant read permission for the file. |
| `validationSchema` | `StructuralSchema<T>`               | `undefined` | Zod-compatible whole-snapshot schema for startup validation.                                                        |
| `sections`         | `readonly ConfigSection<unknown>[]` | `undefined` | Typed, declared-key sections to validate and cache at startup.                                                      |
| `expandVariables`  | `boolean \| 'all'`                  | `true`      | Fill `${NAME}` references in file values; `'all'` also fills environment values, `false` fills none.                |
| `instance`         | `IConfig`                           | `undefined` | An already-loaded snapshot to register verbatim; nothing is read.                                                   |
| `diagnostics`      | `ConfigDiagnosticsOptions`          | `undefined` | Opt-in value-free provenance; absent registers a `disabled` source.                                                 |

## Configuration Precedence

Values are merged in the following order (highest precedence first):

1. **Environment variables** (`runtime.env`)
2. **Earlier file paths** (`.env.local` overrides `.env`)
3. **Later file paths**

`undefined` entries in `runtime.env` are filtered out. A value that Node's `--env-file` has already
loaded from one of these files still counts as a file value, so its `${NAME}` references are filled
in.

The plugin reads the same files while your tests run. For a value of their own, set it in the
environment of the test process, for example with a test script that loads `.env.test`.

## Dotenv Parsing

Configured files are parsed strictly at startup. Blank lines and comments are ignored; `export`
prefixes, quoted values, common double-quoted escapes, empty values, and inline comments are
supported. An unquoted value ends at the first `#`, so quote one that contains it: `KEY="abc#def"`.
A value stays on one line; write `\n` inside double quotes for a line break, as in a PEM key.
Malformed entries, invalid keys, and unterminated quotes fail startup with a line number. Error
messages never include the rejected value.

`${X:-default}` is not supported: a reference names only `NAME`. A quoted value cannot span several
lines — write `\n` in double quotes for a line break.

## Variable Expansion

By default (`expandVariables: true`), `${NAME}` references are filled only in values whose winning
source is a file. A reference may name a real environment variable, because references resolve
against the final merged configuration. Environment values arrive exactly as set: they are not
scanned, and a `${NAME}` in one stays literal. In a file value, `\$` keeps a dollar sign without
starting a reference.

When the runtime loads the same file first, Node passes references on unfilled, and this plugin
fills them. Deno and Bun fill them by their own rules: Deno leaves a reference in single quotes as
it is, and one to a later line empty.

```env
# .env
DATABASE_HOST=localhost
DATABASE_PORT=5432
DATABASE_URL=postgresql://${DATABASE_HOST}:${DATABASE_PORT}/mydb
```

- Supports recursive references.
- Resolves references once, after every file and `runtime.env` have been merged.
- Detects cycles and missing references, and fails startup naming the holding setting.
- `expandVariables: 'all'` also fills references in environment values (without unescaping them);
  `false` fills none and leaves backslashes unchanged.
- Never uses `eval` or `Function`.

## Validation with Zod

Pass a Zod schema to `validationSchema` for type coercion and validation at startup:

```typescript
import { z } from 'zod';

const AppConfigSchema = z.object({
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().url(),
  DEBUG: z.stringbool().default(false),
});

app.register(
  ConfigPlugin({
    envFilePath: ['.env.local', '.env'],
    validationSchema: AppConfigSchema,
  }),
);
```

- Coercions and defaults are preserved in the stored configuration.
- The schema's parsed output must be a non-null, non-array object.
- Validation errors name the setting and a code, never a value: up to ten issues, such as
  `Configuration validation failed: PORT (invalid_type).`

`PORT=` in a file is an empty text, not an absent key. Treat it as not set with `z.preprocess`:

```typescript
import { z } from 'zod';

const AppConfigSchema = z.object({
  PORT: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.coerce.number().default(3000),
  ),
});
```

The empty text becomes `undefined`, so the default applies; a present value is still coerced.

## Typed Configuration Sections

Use a section when related settings should be returned with the type that its schema validated.
Sections are validated and cached during startup, and `getConfigSection` returns that cached output
for a loader-made snapshot. A configuration object the loader never saw — for example a test's own
configuration object — is checked on first use, and a successful result is kept for that object; a
failure throws naming the setting and a code, never a value.

With a `validationSchema`, a section sees a loaded value the schema dropped from its output;
`config.get()` does not — it answers only from the schema's output.

```typescript
import { CAPABILITIES, type IConfig } from '@setu-ts/common';
import { ConfigPlugin, defineConfigSection, getConfigSection } from '@setu-ts/config-plugin';
import { z } from 'zod';

const database = defineConfigSection({
  prefix: 'DATABASE_',
  keys: ['URL', 'POOL_SIZE'],
  schema: z.object({
    URL: z.string().url(),
    POOL_SIZE: z.coerce.number().int().positive(),
  }),
});

app.register(ConfigPlugin({ sections: [database] }));

const config = app.services.get<IConfig>(CAPABILITIES.CONFIG);
const settings = getConfigSection(config, database);
// settings.POOL_SIZE is a number, validated before the application started.
```

`keys` contains prefix-stripped names: `prefix: 'DATABASE_'` plus `keys: ['URL']` reads the flat
`DATABASE_URL` key and supplies `{ URL }` to the schema. The list is explicit because `IConfig`
supports named reads but deliberately has no key-enumeration method; this also lets sections
validate an arbitrary `instance` snapshot. A missing key is omitted, so the schema decides whether
it is optional. A section schema is not interchangeable with `validationSchema`: the latter receives
the whole flat snapshot, while the former receives only its declared, prefix-stripped keys.

## Configuration Provenance

`diagnostics` is the explicit opt-in to value-free provenance for the approved keys only:

```typescript
app.register(
  ConfigPlugin({
    envFilePath: ['.env.local', '.env'],
    diagnostics: {
      enabled: true, // the literal true: an acknowledgement, not a toggle
      keys: { PORT: 'port', DATABASE_URL: 'database' },
      files: { '.env.local': 'dotenv-local', '.env': 'dotenv' },
    },
  }),
);
```

During the ONE load already performed — never a second pass — the loader records where each approved
key's final value was observed to come from: the source category and approved source aliases,
evidenced precedence displacement (`overriddenSourceAliases`, lowest first), `${NAME}` expansion
references (`expanded` + approved `referenceAliases`), and a schema effect derived only from
input/output property presence. `introduced` reports that a key appeared only after schema parsing;
it never names a mechanism, because a default and a transform are indistinguishable by presence. No
value, hash, length, raw key name, or file path is ever retained, and unapproved keys are never
observed at all.

`loadConfig(runtime, { diagnostics })` builds the record with the snapshot;
`ConfigPlugin({ instance, diagnostics })` adopts that exact instance's record — keeping real origins
— or reports an opaque injected instance as `unknown` with no presence flag and no read of it. An
adopted record is served as the loader built it, under the `loadConfig` call's approvals; the
plugin's own `keys` and `files` then only enable the source and govern the opaque case, so pass the
same policy to both calls. Provenance adds no read to any configuration object. The plugin always
registers the source under `CAPABILITIES.CONFIG_DIAGNOSTICS`: absent `diagnostics` answers
`disabled`. The Diagnostics Connector serves it at `GET /v1/config` — see
`docs/diagnostics-protocol.md`.

## Hot Reload

**Deferred.** The current runtime contract has no file-watching abstraction. Configuration is an
immutable application-startup snapshot.

## Edge Runtimes

On edge platforms (Cloudflare Workers, etc.) where `runtime.fs` is `undefined`, `envFilePath` must
not be set. Attempting to do so throws a clear startup error:

> ConfigPlugin: envFilePath requires a runtime with filesystem support.

## API Reference

### `ConfigPlugin(options?)`

Creates the configuration plugin. Consumes `CAPABILITIES.RUNTIME`, provides `CAPABILITIES.CONFIG`.

### `ConfigPluginOptions`

```typescript
import type { IConfig } from '@setu-ts/common';
import type {
  ConfigDiagnosticsOptions,
  ConfigSection,
  StructuralSchema,
} from '@setu-ts/config-plugin';

interface ConfigPluginOptions {
  readonly envFilePath?: string | readonly string[];
  readonly envFileOptional?: boolean;
  readonly validationSchema?: StructuralSchema<unknown>;
  readonly sections?: readonly ConfigSection<unknown>[];
  readonly expandVariables?: boolean | 'all';
  readonly instance?: IConfig;
  readonly diagnostics?: ConfigDiagnosticsOptions;
}
```

### `StructuralSchema<T>`

Minimal schema interface compatible with Zod's `parse(unknown)` API.

### `ConfigSection<T>`

The typed section declaration returned by `defineConfigSection`. It carries `prefix`,
prefix-stripped `keys`, and a `StructuralSchema<T>`. Pass it in `ConfigPluginOptions.sections`, then
retrieve its validated output with `getConfigSection(config, section)`.

### `IConfig` (from `@setu-ts/common`)

```typescript
interface IConfig {
  get<T>(key: string): T | undefined;
  get<T>(key: string, options: { readonly default: T }): T;
  getOrThrow<T>(key: string): T;
  has(key: string): boolean;
}
```

`{ default: null }` returns `null` when the key is absent. A name such as `toString` is absent
unless it was set as its own key. Printing the configuration or turning it into JSON shows no
values: the snapshot keeps values in a private field, so `JSON.stringify(config)` is `{}`.

## Without Schema

When `validationSchema` is not provided, all values remain as strings from the environment and
`.env` files.

## Dependencies

- `@setu-ts/common` (workspace)
- Consumer-supplied structural schema such as Zod (optional; not a package dependency)

## Exports

| Export                     | Kind      |
| -------------------------- | --------- |
| `ConfigPlugin`             | function  |
| `defineConfigSection`      | function  |
| `getConfigSection`         | function  |
| `loadConfig`               | function  |
| `ConfigDiagnosticsOptions` | interface |
| `ConfigPluginOptions`      | interface |
| `ConfigSection`            | interface |
| `StructuralSchema`         | interface |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#configplugin-setu-tsconfig-plugin).

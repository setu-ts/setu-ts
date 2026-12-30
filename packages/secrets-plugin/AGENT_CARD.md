# @setu-ts/secrets-plugin — retrieve secrets without exposing values

**Add it:** `setu add secrets` adds it and inserts `SecretsPlugin()` into a recognized functional
`setu.config.ts`. It provides `CAPABILITIES.SECRETS` (`ISecretManager`), using environment variables
by default.

## Retrieve a secret inside a handler

Use the value only where it is needed; never in a response or log:

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { ISecretManager } from '@setu-ts/common';

const secrets = ctx.services.get<ISecretManager>(CAPABILITIES.SECRETS);
const password = await secrets.get('database/password');
```

## Configure the environment naming convention

```ts
import { SecretsPlugin } from '@setu-ts/secrets-plugin';

export const secrets = SecretsPlugin({ options: { prefix: 'APP_', cacheTtlSeconds: 60 } });
```

It reads database/password from APP_DATABASE_PASSWORD: names are uppercased; `/`, `-` and `.` become
`_`.

## Behaviour the types do not show

- `get` rejects with `SecretNotFoundError` when absent; `has` returns false. Concurrent reads of one
  name share one provider call; while the provider is unreachable the last value stays in use (asked
  again every 10 s; not found or denied ends it) unless `staleOnOutage: false`.
- `cacheTtlSeconds` is seconds (300 default, 0 disables). Env reads fall back to string config
  values unless `options.configFallback: false`. An outage stays in /health, not /ready.
- `rotate` writes through the provider and refreshes this process's cache; other instances keep the
  old value until `cacheTtlSeconds` ends. Env refuses writes with `ReadOnlySecretProviderError` (501
  hint).
- `fieldKeys` also provides `CAPABILITIES.FIELD_KEYRING` for database field encryption; the named
  secrets are read at start and must be at least 32 bytes, or the start fails by name. The
  blind-index secret cannot be rotated.

## Other options

- `provider` also selects `'aws-secrets-manager'`, `'gcp'`, `'azure'`, `'vault'` (SDKs lazy-load),
  `'credentials-file'` (encrypted file; key from the environment or configuration) or `'custom'`
  (your own store in `options.instance`). Any other option is refused by name.
- `options.client` injects a cloud provider's facade, bypassing its SDK import.
- Vault stores the KV v2 `value` field; `name#field` addresses one field. `requestTimeoutMs` (5000
  ms) bounds every remote arm; an outage is `SecretProviderUnavailableError` (503). Azure also needs
  `@azure/identity`.
- `options.credentialsFile` takes exactly one of path or contents (Workers use contents); read-only.
  The keyName default is SETU_CREDENTIALS_KEY.

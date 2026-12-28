# @setu-ts/secrets-plugin — retrieve secrets without exposing values

**Add it:** `setu add secrets` adds it and inserts `SecretsPlugin()` into a recognized functional
`setu.config.ts`. It provides `CAPABILITIES.SECRETS` (`ISecretManager`), using environment variables
by default.

## Retrieve a secret inside a handler

Use the value only in the operation needing it; do not put it in a response or log:

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { ISecretManager } from '@setu-ts/common';

const secrets = ctx.services.get<ISecretManager>(CAPABILITIES.SECRETS);
const password = await secrets.get('database/password');
```

## Configure the environment naming convention

Put this plugin in the config's plugins array instead of the generated default:

```ts
import { SecretsPlugin } from '@setu-ts/secrets-plugin';

export const secrets = SecretsPlugin({
  provider: 'env',
  options: { prefix: 'APP_', cacheTtl: 60 },
});
```

## Behaviour the types do not show

- Environment names are uppercased and `/`, `-` and `.` become `_`; the configured prefix is
  prepended first. The example reads database/password from APP_DATABASE_PASSWORD.
- `get` rejects with `SecretNotFoundError` when absent; `has` returns false. Both successful reads
  populate the cache.
- `options.cacheTtl` is seconds (300 default, 0 disables). Env reads fall back to string config
  values unless `options.configFallback: false`.
- `rotate` writes through the provider and refreshes this process's cache; other instances keep the
  old value until `cacheTtl` ends. The environment provider refuses writes with
  `ReadOnlySecretProviderError` carrying a 501 hint.
- `fieldKeys: { current, keys: { id: secretName }, blindIndex? }` also provides
  `CAPABILITIES.FIELD_KEYRING` for database field encryption; secrets are read at start and must be
  at least 32 bytes, or the start fails by name. The blind-index secret cannot be rotated.

## Other options

- `provider` also selects `'aws-kms'`, `'gcp'`, `'azure'`, `'vault'` (SDKs lazy-load) or
  `'credentials-file'` (encrypted file; key from the environment).
- Cloud `options.client` injects the provider's facade and bypasses its SDK import.
- Vault stores the KV v2 `value` field. `requestTimeoutMs` (5000 ms) bounds every remote arm; an
  outage, including Vault HTTP 5xx, is `SecretProviderUnavailableError` (503). Azure also needs
  `@azure/identity`.
- `options.credentialsFile` takes exactly one of path or contents (Workers use contents). It is
  read-only. The keyName default is SETU_CREDENTIALS_KEY.

# @setu-ts/secrets-plugin

Secret management for Setu-TS. Registers an `ISecretManager` under `CAPABILITIES.SECRETS`, backed by
a pluggable provider with a read-through cache.

Providers:

| Provider                    | `provider` id         | Backend                                            | Dependency                                                     |
| --------------------------- | --------------------- | -------------------------------------------------- | -------------------------------------------------------------- |
| `EnvProvider` (default)     | `env`                 | Environment, then optional config snapshot         | none (every runtime, incl. Cloudflare Workers)                 |
| `AwsSecretsManagerProvider` | `aws-secrets-manager` | AWS Secrets Manager (KMS-backed encryption)        | lazy `@aws-sdk/client-secrets-manager` (or inject)             |
| `GcpSecretManagerProvider`  | `gcp`                 | GCP Secret Manager                                 | lazy `@google-cloud/secret-manager` (or inject)                |
| `AzureKeyVaultProvider`     | `azure`               | Azure Key Vault                                    | lazy `@azure/keyvault-secrets` + `@azure/identity` (or inject) |
| `HashiCorpVaultProvider`    | `vault`               | HashiCorp Vault KV v2 over `fetch`                 | none (zero-dependency, Workers-compatible)                     |
| `CredentialsFileProvider`   | `credentials-file`    | One AES-256-GCM encrypted file, read-only          | none (Web Crypto; Workers through `contents`)                  |
| your own store              | `custom`              | A `SecretProvider` you supply (`options.instance`) | none                                                           |

No cloud SDK is a hard dependency: a provider either receives an injected client facade through
options, or lazily imports the SDK at `connect()` time (AI_GUIDELINES §12.2). Secrets are never
logged.

## Installation

```typescript
import { SecretsPlugin } from '@setu-ts/secrets-plugin';
```

Install the SDK only for the provider you choose. `env`, `vault` and `credentials-file` need
nothing.

| `provider`            | Install                                                      |
| --------------------- | ------------------------------------------------------------ |
| `aws-secrets-manager` | `npm install @aws-sdk/client-secrets-manager`                |
| `gcp`                 | `npm install @google-cloud/secret-manager`                   |
| `azure`               | `npm install @azure/keyvault-secrets @azure/identity` (both) |

## Usage

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SecretsPlugin } from '@setu-ts/secrets-plugin';
import type { ISecretManager } from '@setu-ts/common';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    // Environment variables (default) — reads e.g. DATABASE_PASSWORD.
    SecretsPlugin(),
  ],
});
await app.start();

const secrets = app.services.get<ISecretManager>('secrets');
const dbPassword = await secrets.get('database/password'); // → env DATABASE_PASSWORD
const exists = await secrets.has('database/password');
```

## Environment secrets and `.env`

`EnvProvider` reads `IRuntimeServices.env` first, then falls back to `CAPABILITIES.CONFIG` when
registered and the environment has no string value for the key. Its key mapping prepends
`options.prefix` (default `''`), uppercases, then replaces `/`, `-`, and `.` with `_`:
`database/password` with prefix `APP_` reads `APP_DATABASE_PASSWORD` from either source. Only string
config values are accepted; numbers, booleans and objects are treated as missing, without coercion.
Environment strings, including empty strings and `${NAME}` references, are returned unchanged.

Register `ConfigPlugin({ envFilePath: '.env' })` to make `.env`-only secrets available. The optional
CONFIG dependency orders its provider before secrets regardless of their order in the plugin list,
including replacement CONFIG providers. The fallback defaults to `true`; opt out with
`SecretsPlugin({ options: { configFallback: false } })`. A non-boolean `options.configFallback`
throws at plugin construction; other providers refuse the option. With no CONFIG capability, reads
silently use the environment only.

Config values retain ConfigPlugin's loading rules:

- A validation schema must declare the secret key (or pass unknown keys through); an undeclared key
  stripped by a schema is unavailable and `secrets.get()` throws `SecretNotFoundError`.
- `${NAME}` references in `.env`-only secrets are expanded by default. For literal references in
  secrets containing `$`, use `ConfigPlugin({ expandVariables: false })` or supply the secret in the
  real environment. The environment path always returns its string unchanged.

The fallback also applies to `SessionPlugin`'s `SESSION_SECRET` and full-stack starter apps, which
always compose `SecretsPlugin`. A consequence to check: `SessionPlugin` used to refuse to start when
no `SESSION_SECRET` existed outside a dotenv file; a dotenv file present at runtime now satisfies
that check. If a deployment relied on the refusal, keep dotenv files out of production or pass
`secret` explicitly; `configFallback` affects only `EnvProvider` reads. Found values use the normal
`options.cacheTtlSeconds` read cache; missing values are never cached. `EnvProvider` remains
read-only and its health is lifecycle-only.

Dotenv files are for local development only. In production, inject variables through the
orchestrator or secret store; see
[Dotenv files never reach an image](https://github.com/setu-ts/setu-ts/blob/main/docs/deployment.md#dotenv-files-never-reach-an-image).
For local development, loading the process environment directly is an optional alternative to
ConfigPlugin's fallback:

```bash
# Node: tsx passes these Node flags through.
npx tsx --env-file=.env main.ts
# Skip an absent file instead:
npx tsx --env-file-if-exists=.env main.ts
# Deno: load it before the runtime reads the environment.
deno run --allow-env --allow-read --allow-net --env-file=.env main.ts
# Bun loads .env into the process environment automatically.
bun run main.ts
```

Keep `.env` and local secret files out of version control.

Workers have no ambient process environment: `runtime.env` holds the text, number, boolean and JSON
variables of the `env` record passed to `RuntimePlugin({ env })`, as text; without it the map is
empty. Pass the platform's bindings record so deployed secrets and local development bindings reach
`EnvProvider`. Provisioning a secret alone does not pass that record to the runtime:

```typescript
import { env, waitUntil } from 'cloudflare:workers';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SecretsPlugin } from '@setu-ts/secrets-plugin';

const app = createApplication({ plugins: [RuntimePlugin({ env, waitUntil }), SecretsPlugin()] });
await app.start();
export default { fetch: (request: Request): Promise<Response> => app.fetch(request) };
```

On Workers, ConfigPlugin normally sees the same string bindings as the environment, so the fallback
adds no keys; `envFilePath` requires filesystem support and cannot load files there. An injected
`ConfigPlugin({ instance })` or another `IConfig` provider can supply additional keys, including the
snapshot used by `createFullStackAppFromConfig`.

### HashiCorp Vault

```typescript
SecretsPlugin({
  provider: 'vault',
  options: {
    address: 'https://vault.example.com',
    token: vaultToken, // text, or a function that supplies one
    mount: 'secret', // KV v2 mount (default)
  },
});
```

A name without `#` reads and writes the KV item's `value` field; `db/main#password` addresses the
`password` field of the item `db/main`. `rotate` reads the item first, changes that one field and
sends the version it read, keeping every other field: if another writer changed the item in between,
it reads again and tries again, and fails after three conflicts, so the token needs read as well as
create/update rights on the path. A write is also refused when one of the fields it must keep holds
a number that cannot be written back exactly; store such numbers as text.

Use one spelling per field: `db/main` and `db/main#value` name the same field, but each has its own
cached value, so a rotation through one leaves the other's until `cacheTtlSeconds` ends.

The token may be a function. It is asked once while the application starts, and again only after
Vault refuses the token with HTTP 403, which retries the request once; while a fresh token is
refused as well, the function rests for 10 seconds. A refused token ends the cached value of the
secret being read, so a function that fails then fails that read too. A token must be visible ASCII
characters without spaces. A function fits a token file a sidecar renews:

```typescript
import { readFile } from 'node:fs/promises';
import { SecretsPlugin } from '@setu-ts/secrets-plugin';

SecretsPlugin({
  provider: 'vault',
  options: {
    address: 'https://vault.example.com',
    // Read the agent's current token again only when Vault refuses the previous one.
    token: async () => (await readFile('/run/vault/token', 'utf8')).trim(),
  },
});
```

The client follows one redirect, and only to the address it was given. A cluster that answers with a
redirect to another address refuses the request with that reason: set `address` to the active node
or the load balancer in front of the cluster.

Every Vault request is bounded by `options.requestTimeoutMs` (default `5000`, `0` disables). A
request that fails on the network or does not answer in time — the response body included, so a
server that sends headers and then stalls counts as not answering — rejects with
`SecretProviderUnavailableError`, which carries a `503 Service Unavailable` status hint, so an
application running `errorHandler` answers an outage with a retryable `503` instead of a masked
`500`. The transport error is kept as `cause` for the log and never reaches the response body. HTTP
5xx and 429 reads and writes also reject with `SecretProviderUnavailableError` — a store that
answers "too many requests" counts as an outage, not a refusal, so the last value keeps serving. For
other 4xx, `404` reads as `null` and other statuses reject with a plain `Error`; an unparseable
successful body remains a plain error. A value outside `0`–`2147483647` is refused with a
`RangeError` when the application starts.

<!-- version:history -->

**The cloud arms are bounded too (since 0.14.0).** `aws-secrets-manager`, `gcp` and `azure` read the
same `options.requestTimeoutMs` (default `5000`), which covers the SDK's own retries. A call that
fails on the network, does not answer in time, gets a `5xx` or `429` — for `aws-secrets-manager`
also an AWS `ThrottlingException` —, or (on `gcp`) a gRPC `UNAVAILABLE`, `DEADLINE_EXCEEDED` or
`RESOURCE_EXHAUSTED` rejects with `SecretProviderUnavailableError` (`503`); any other failure, such
as a refused credential, rejects with an `Error` whose message starts
`<ProviderClass> <get|set> failed:`, so the masked `500` names the backend in the log. Their lazily
adapted clients report readiness with a listing call that reads no value — `ListSecrets`
(`MaxResults: 1`), `listSecrets` (`pageSize: 1`), `listPropertiesOfSecrets` (one page of one) — and
read **reachable** whenever the backend answers, a refused credential included, because a
least-privilege credential may lack the list permission. Since 0.15.0 a stored value that is not
text — AWS `SecretBinary`, GCP bytes that are not valid UTF-8 — is refused by name; the providers
return text only. A `gcp` value whose stored bytes begin with a UTF-8 byte order mark comes back
without the mark: store such a secret without the mark when its exact first bytes matter.

**Azure at `localhost`.** The Key Vault SDK refuses a vault whose authentication challenge does not
name the vault's own domain, which an emulator at `localhost` cannot satisfy. Set
`options.disableChallengeResourceVerification: true` for an emulator or a test vault only: the check
is what keeps a bearer token from being sent to a host that is not the vault.

These arms were run against local stand-ins only — LocalStack (Secrets Manager), Lowkey Vault (Key
Vault) and, for `gcp`, a server that never answers and a closed port; no live AWS, Google or Azure
account was used.

<!-- version:history -->

**Since 0.9.0** a secret name is checked and encoded before it reaches the URL. Each `/`-separated
segment is percent-encoded, so `app db/pass` is read from `app%20db/pass`, and a name with an empty,
`.` or `..` segment (`../../sys/health`, `a//b`, `a/`) is refused before any request is sent: it
would otherwise address a Vault endpoint outside the mount with the token attached. A name longer
than 4096 characters once encoded is refused the same way, as an input error rather than an outage.
A read whose response body exceeds 1 MiB is refused with a plain `Error` and the rest of the body is
cancelled; the body is copied into one buffer as it arrives, so the memory a read holds is bounded
by that 1 MiB whatever size of chunk the dependency sends. A name quoted in an error message has its
C0 and C1 control characters, DEL, and the Unicode line and paragraph separators written as
`\uXXXX`, so a name cannot start a new log line, and only its first 256 characters are quoted.

### AWS Secrets Manager (KMS-backed)

```typescript
SecretsPlugin({
  provider: 'aws-secrets-manager',
  options: { region: 'us-east-1' /* or inject `client` */ },
});
```

> "KMS" here denotes AWS Secrets Manager's KMS-backed encryption: KMS alone cannot store/retrieve
> named secrets by path, so `get`/`rotate` go through Secrets Manager (which encrypts with KMS).

A secret that AWS marked for deletion reads as absent, like one that was never created. A secret
stored as binary (`SecretBinary`) is refused by name: the provider returns text only.

### Injecting a client (testing / custom credentials)

Every cloud provider accepts a structural `client` facade, bypassing the lazy import:

```typescript
import { SecretsPlugin } from '@setu-ts/secrets-plugin';

// Your own fetchers, shaped to the facade the plugin expects.
const myGet = (id: string): Promise<string | null> => Promise.resolve(null);
const myPut = (id: string, value: string): Promise<void> => Promise.resolve();

SecretsPlugin({
  provider: 'aws-secrets-manager',
  options: {
    client: {
      getSecretValue: (id) => myGet(id), // Promise<string | null>
      putSecretValue: (id, v) => myPut(id, v), // Promise<void>
    },
  },
});
```

Vault read/write HTTP 5xx and 429 responses reject with `SecretProviderUnavailableError` (503), like
cloud-provider outages; other 4xx handling is unchanged (404 reads return null).

## Options

<!-- version:history -->

| Option                                               | Provider                                       | Description                                                                                                                                                    |
| ---------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`                                           | —                                              | `'env'` (default), `'aws-secrets-manager'`, `'gcp'`, `'azure'`, `'vault'`, `'credentials-file'`, `'custom'`.                                                   |
| `instance`                                           | —                                              | A manager from `loadSecrets`, in place of `provider` and `options`; giving both is refused.                                                                    |
| `options.cacheTtlSeconds`                            | all                                            | Read-cache TTL in seconds; `0` disables. Default `300`.                                                                                                        |
| `options.staleOnOutage`                              | all                                            | Serve the last value while the provider cannot be reached. Default `true`.                                                                                     |
| `options.prefix`                                     | `env`                                          | Prefix prepended to the derived env key.                                                                                                                       |
| `options.configFallback`                             | `env`                                          | Default `true`: fall back to string config values for missing environment keys. `false` reads env only.                                                        |
| `options.region` / `accessKeyId` / `secretAccessKey` | `aws-secrets-manager`                          | AWS client config (ignored when `client` injected). `accessKeyId` and `secretAccessKey` are set together or neither.                                           |
| `options.endpoint`                                   | `aws-secrets-manager`                          | LocalStack / emulator / private endpoint for the lazy client (ignored when `client` injected).                                                                 |
| `options.projectId`                                  | `gcp`                                          | GCP project id for resource paths.                                                                                                                             |
| `options.endpoint`                                   | `gcp`                                          | Private/regional endpoint for the lazy client as `host` or `host:port`, no scheme; TLS only (ignored when `client` injected).                                  |
| `options.vaultUrl`                                   | `azure`                                        | Key Vault URL.                                                                                                                                                 |
| `options.disableChallengeResourceVerification`       | `azure`                                        | Turn off the SDK's challenge-domain check; emulator or test vault only. Default `false`.                                                                       |
| `options.address` / `token` / `mount`                | `vault`                                        | Vault server address, token (text, or a function that supplies one), and KV mount.                                                                             |
| `options.http`                                       | `vault`                                        | Injected `fetch`-shaped function (defaults to global `fetch`).                                                                                                 |
| `options.client`                                     | `aws-secrets-manager`/`gcp`/`azure`            | Injected client facade (bypasses lazy import).                                                                                                                 |
| `options.requestTimeoutMs`                           | `vault`, `aws-secrets-manager`, `gcp`, `azure` | Bound on one backend call in ms; `0` disables. Default `5000`. An outage rejects with `SecretProviderUnavailableError` (`503`).                                |
| `options.credentialsFile`                            | `credentials-file`                             | `{ path?, contents?, keyName? }`: exactly one of `path` (read with `runtime.fs`) and `contents` (Workers); key from `keyName`, default `SETU_CREDENTIALS_KEY`. |
| `options.instance`                                   | `custom`                                       | Your own store, built before the plugin (see [Your own store](#your-own-store)).                                                                               |
| `fieldKeys`                                          | all                                            | Field-encryption keys held as secrets; also provides `CAPABILITIES.FIELD_KEYRING` (see below). Since 0.14.0.                                                   |

Each provider takes only the rows named for it, and the plugin takes only `provider`, `options`,
`fieldKeys` and `instance`. Any other key is refused by name when the plugin is constructed, as are
the old names `aws-kms` and `cacheTtl` — each refusal names the current one. An `instance` takes the
place of `provider` and `options`: give one or the other, never both.

Reads of one secret share one provider read: concurrent `get`/`has` calls for the same name wait for
the read already running instead of asking the backend again (on Workers, where one request must not
await another's work, each request reads for itself). While the provider cannot be reached, the last
value of a secret stays in use and the provider is asked again every 10 seconds; an answer that the
secret is not found, or a refusal, ends the stale value for that name and is reported by that read.
A store answering "too many requests" — Vault `429`, an AWS `ThrottlingException` — is an outage
like a `5xx`, so the last value keeps serving until the store takes reads again. A secret that was
never read, or `cacheTtlSeconds: 0`, leaves no value to keep. `staleOnOutage: false` turns the
behaviour off, so a refresh that fails fails the read. An outage is logged once per secret, at
`warn`, naming the secret and never the value.

A directly built `SecretsService` timestamps its read cache with `performance.now()` by default, so
`cacheTtlSeconds` expires entries there too; `SecretsPlugin` passes the runtime's monotonic clock
when one is available.

A read that overlaps a `rotate` of the same name never puts the older value back in the cache. After
a failed `rotate`, or two that overlap, nothing stays cached and the next read asks the provider.
This holds within one process: another instance serves its cached value until its `cacheTtlSeconds`
ends.

The `secrets` health indicator reports lifecycle and reachability in `/health` and no longer takes
the application out of `/ready`: the last values keep traffic flowing during an outage, so a replica
is not withdrawn for it. With `staleOnOutage: false` a value is not used past `cacheTtlSeconds`, and
with `cacheTtlSeconds: 0` nothing is kept, so reads can fail while `/ready` stays up. To fail
readiness on a secrets outage, name the indicator in the health plugin's readiness include list:
`HealthPlugin({ readiness: { include: ['secrets'] } })`.

The plugin passes a name to the store as you wrote it; only `env` rewrites it. `database/password`
works with AWS and Vault. Azure Key Vault accepts only letters, digits and `-`, and Google Secret
Manager also `_`: use a name such as `database-password` there.

## Loading secrets before the application starts

`loadSecrets(runtime, options)` builds and connects a manager outside an application, from the same
options `SecretsPlugin` takes, so a value can be read before any plugin exists and the same manager
can then be registered through `SecretsPlugin({ instance })`:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { createRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';
import { SessionPlugin } from '@setu-ts/session-plugin';
import { SecretsPlugin, loadSecrets } from '@setu-ts/secrets-plugin';

const runtime = createRuntimeServices();
const secrets = await loadSecrets(runtime, {
  provider: 'vault',
  options: { address: 'https://vault.example.com', token: vaultToken },
});
const sessionSecret = await secrets.get('session/secret');

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    SessionPlugin({ secret: sessionSecret }),
    SecretsPlugin({ instance: secrets }),
  ],
});
```

The manager registered through `instance` keeps its provider's reachability check and is
disconnected when the application closes. Register it in one application only: a manager registered
in two is disconnected when the first application closes. `loadSecrets` takes `provider`, `options`
and `config` — `fieldKeys` belongs to the plugin, which builds the keyring when the manager is
registered there.

## Your own store

The `custom` provider serves secrets from a store you build, through `options.instance`. The store
is a `SecretProvider`:

| Member             | What the plugin does with it                                                                                   |
| ------------------ | -------------------------------------------------------------------------------------------------------------- |
| `connect()`        | Runs while the application starts; establish any client or connection here.                                    |
| `disconnect()`     | Runs when the application closes; release what `connect` opened.                                               |
| `isReady()`        | `true` between a `connect` that succeeded and `disconnect`; a `false` reports the store down.                  |
| `isHealthy?()`     | Optional reachability probe for the health indicator; without it the indicator reports `reachable: 'unknown'`. |
| `get(name)`        | Reads one secret: the value, or `null` when it does not exist.                                                 |
| `set(name, value)` | Writes one secret. A store that cannot write rejects with `ReadOnlySecretProviderError`.                       |

Throw `SecretProviderUnavailableError` from `get` or `set` when the store cannot be reached. After a
failed `get` the cached last value then stays in use while `staleOnOutage` is enabled; any other
error of `get` ends it. A failed `set` always ends it, because the store may have applied the value.
Methods are called through the instance, so they may read instance state:

```typescript
import { SecretsPlugin } from '@setu-ts/secrets-plugin';
import type { SecretProvider } from '@setu-ts/secrets-plugin';

const values = new Map<string, string>();
let ready = false;

const store: SecretProvider = {
  connect: () => {
    ready = true;
    return Promise.resolve();
  },
  disconnect: () => {
    ready = false;
    return Promise.resolve();
  },
  isReady: () => ready,
  get: (name) => Promise.resolve(values.get(name) ?? null),
  set: (name, value) => {
    values.set(name, value);
    return Promise.resolve();
  },
};

SecretsPlugin({ provider: 'custom', options: { instance: store } });
```

## Encrypted credentials file

`provider: 'credentials-file'` keeps secrets in one encrypted file you can commit, opened at start
with a key you do not commit. The file is a JSON envelope
`{ "v": 1, "alg": "A256GCM", "iv", "ct" }`: AES-256-GCM over a JSON object of string values. The key
is 32 random bytes, base64url, read from `SETU_CREDENTIALS_KEY` (`credentialsFile.keyName`) in the
environment and, when it is not set there, from the configuration under the same name; keep it in
the deployment's secret store, since it is the only way to open the file.

```typescript
import { SecretsPlugin } from '@setu-ts/secrets-plugin';

SecretsPlugin({
  provider: 'credentials-file',
  options: { credentialsFile: { path: 'config/credentials.json' } },
});
```

The file is read once with `runtime.fs` and decrypted in `register()`. A missing or wrong key, an
unreadable, altered or foreign file, or a non-string value throws `CredentialsFileError` (its
`reason` is `key`, `file`, `format`, `decrypt` or `value`) naming the cause and the file, never a
key or value, so the application does not start. On Cloudflare Workers, which have no file system,
import the file as text and pass it as `contents`. The provider is read-only: `rotate` rejects with
`ReadOnlySecretProviderError` (`501`).

Create the key once with `generateCredentialsKey` and keep it in your secret store.
`setu credentials init` creates the key and an empty file in one step: it writes the key into the
project's dotenv file — `.dev.vars` on Cloudflare Workers, otherwise `.env`, or the `envFilePath`
the configuration declares, never the committed `.env.test` — a new file created owner-only. On
Cloudflare Workers the key is never printed. Elsewhere it is printed only when the project loads no
dotenv file but `.env.test`, the CLI finds it cannot read `envFilePath`, or a nested `.gitignore`
brings that file back into Git. Outside Cloudflare Workers, plugin commands (`setu commands` and any
command a plugin registers), `setu client` and `setu types` load that dotenv file before booting the
application, so they read the key from it too; a key already set in the shell wins over the file.

`setu credentials set <NAME>` stores one value: it asks for it without showing it, or reads it from
standard input. To change many values at once, run a script with the helpers that reads the key from
your shell; export a printed key there, or load the dotenv file that holds it first
(`node --env-file=.env script.ts` on Node 22.18 or newer; add `--experimental-strip-types` on 22.15
to 22.17; `--env-file=.dev.vars` on Workers); never write the key into the repository:

```typescript
import { readFile, writeFile } from 'node:fs/promises';
import { generateCredentialsKey, openCredentials, sealCredentials } from '@setu-ts/secrets-plugin';

const randomBytes = (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n));
if (process.argv.includes('--new-key')) {
  // Run once with --new-key, store the printed key in your secret store, then export it.
  console.log(generateCredentialsKey({ randomBytes }));
  process.exit(0);
}
const path = 'config/credentials.json';
// Create the key once with `generateCredentialsKey({ randomBytes })`, store it in your secret
// store, and export it before running this script; without it the file cannot be opened again.
const key = process.env['SETU_CREDENTIALS_KEY'];
if (key === undefined || key === '') throw new Error('Set SETU_CREDENTIALS_KEY first.');
// Only a missing file starts empty: a wrong key must fail, not overwrite the file.
const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
const current = text === null ? {} : await openCredentials(crypto.subtle, key, text);
const next = { ...current, STRIPE_KEY: 'sk_live_…' };
await writeFile(path, await sealCredentials(crypto.subtle, key, next, randomBytes));
```

## Field-encryption keys

`fieldKeys` names the secrets that hold the keys `@setu-ts/database-plugin`'s field encryption uses.
The plugin then also provides `CAPABILITIES.FIELD_KEYRING`, and `DatabasePlugin({ encryption })`
resolves it when it is given no keyring of its own:

```typescript
import { SecretsPlugin } from '@setu-ts/secrets-plugin';

export const secrets = SecretsPlugin({
  fieldKeys: {
    current: 'v2',
    keys: { v1: 'FIELD_KEY_V1', v2: 'FIELD_KEY_V2' },
    blindIndex: 'FIELD_BLIND_INDEX_KEY',
  },
});
```

- Each key id matches `^[A-Za-z0-9_-]{1,32}$` and is stored in every value it encrypts, so it never
  changes. The ids are checked when the plugin is constructed (`RangeError`).
- The secrets are read through this plugin while the application starts, and each must be at least
  32 bytes. A missing or short one stops the start with an error naming the key id and the secret,
  never the value. On a remote provider each read is one request to the backend, bounded by
  `options.requestTimeoutMs`; with `0` a backend that never answers holds the start. Keys are
  derived with `createFieldKeyring` from `@setu-ts/common` (HKDF-SHA-256) and are not extractable.
- **Rotation:** add a new id, point `current` at it, and keep the old id while any value still
  carries it. A value moves to the current key whenever its field is written; a bulk rewrite is the
  application's.
- **The blind-index secret has no rotation path:** every blind-index column is an HMAC under it, so
  changing it makes each equality lookup miss until every row is rewritten. Choose it once and back
  it up with the other keys; a lost key is lost data.

## API

- `SecretsPlugin(options?)` — plugin factory.
- `loadSecrets(runtime, options?)` — a ready manager outside an application (see above).
- `SecretsService` — the `ISecretManager` implementation (provider + read cache). Its `get` throws
  `SecretNotFoundError` from `@setu-ts/common` when a secret does not exist.
- `EnvProvider`, `AwsSecretsManagerProvider`, `GcpSecretManagerProvider`, `AzureKeyVaultProvider`,
  `HashiCorpVaultProvider` — provider classes.
- `SecretProvider` — the contract a `'custom'` store implements (see above).
- `ReadOnlySecretProviderError` — the read-only refusal, answered `501`.
- `SecretProviderUnavailableError` — a provider that cannot be reached, answered `503`.
- `IAwsSecretsClient`, `IGcpSecretsClient`, `IAzureSecretsClient`, `IVaultHttp` — structural
  injection types.

`EnvProvider` and `CredentialsFileProvider` are read-only: `rotate()` (and provider `set`) rejects
with `ReadOnlySecretProviderError`, because environment variables cannot be mutated at runtime and
the credentials file changes only outside the application, with `setu credentials set`. The error is
branded `501 Not Implemented`: nothing is wrong with the caller — the configured provider cannot
store or rotate secrets, permanently — so an application running `errorHandler` answers the write
attempt with a `501` in its configured format instead of a masked `500`. Both public write paths
inherit the refusal from the one `set` throw site, because `SecretsService.rotate()` delegates to
`provider.set()`.

### What `set()` means per provider

`ISecretManager` exposes one write method — `rotate()`, which delegates to the provider's `set()` —
but the method means a different thing on every provider. A bootstrap that reads a secret, finds it
absent, and writes a default works on some providers and fails on others, and the failure names _not
found_ — which reads as a problem with the secret being written rather than with the API being used.
The divergence is documented here rather than removed: making `set()` mean one thing is a contract
question deliberately ungrouped from this one.

| Provider              | `set()` on an existing secret | `set()` on a name that does not exist                                                               | Verified against a real backend                                     |
| --------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `env`                 | rejects                       | rejects                                                                                             | yes — `readonly-status.test.ts` pins the `501` refusal              |
| `vault` (KV v2)       | writes a new version          | **creates** the secret                                                                              | yes — real HashiCorp Vault (X20)                                    |
| `aws-secrets-manager` | writes a new version          | **refuses** — `PutSecretValueCommand` requires the secret to exist; the provider has no create path | yes — real LocalStack (X20 addendum)                                |
| `gcp`                 | adds a new version            | **refuses** — `addSecretVersion` requires the secret container to pre-exist                         | stand-in only — floci-gcp (X123), `5 NOT_FOUND`                     |
| `azure`               | writes a new version          | **creates** the secret                                                                              | stand-in only — Lowkey Vault (X123 and this package's guarded test) |

The second column is the finding: an application that assumes `set()` creates is correct for `vault`
and `azure`, and wrong for `aws-secrets-manager` and `gcp`. On those two, create the secret out of
band (or through the provider's own client facade, which bypasses the plugin's write path) before
the first `set()`.

## Exports

| Export                             | Kind      |
| ---------------------------------- | --------- |
| `generateCredentialsKey`           | function  |
| `loadSecrets`                      | function  |
| `openCredentials`                  | function  |
| `sealCredentials`                  | function  |
| `SecretsPlugin`                    | function  |
| `AwsSecretsManagerProvider`        | class     |
| `AzureKeyVaultProvider`            | class     |
| `CredentialsFileError`             | class     |
| `EnvProvider`                      | class     |
| `GcpSecretManagerProvider`         | class     |
| `HashiCorpVaultProvider`           | class     |
| `ReadOnlySecretProviderError`      | class     |
| `SecretProviderUnavailableError`   | class     |
| `SecretsService`                   | class     |
| `AwsSecretsManagerProviderOptions` | interface |
| `AwsSecretsOptions`                | interface |
| `AzureKeyVaultProviderOptions`     | interface |
| `AzureSecretsOptions`              | interface |
| `CredentialsFileOptions`           | interface |
| `CredentialsFileSecretsOptions`    | interface |
| `CustomSecretsOptions`             | interface |
| `EnvSecretsOptions`                | interface |
| `GcpSecretManagerProviderOptions`  | interface |
| `GcpSecretsOptions`                | interface |
| `HashiCorpVaultProviderOptions`    | interface |
| `IAwsSecretsClient`                | interface |
| `IAzureSecretsClient`              | interface |
| `IGcpSecretsClient`                | interface |
| `ISecretManager`                   | interface |
| `SecretProvider`                   | interface |
| `SecretsFieldKeysOptions`          | interface |
| `SecretsServiceOptions`            | interface |
| `VaultSecretsOptions`              | interface |
| `CredentialsFileErrorReason`       | type      |
| `IVaultHttp`                       | type      |
| `SecretsPluginOptions`             | type      |
| `SecretsProviderType`              | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#secretsplugin-setu-tssecrets-plugin).

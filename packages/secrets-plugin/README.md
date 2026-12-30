# @setu-ts/secrets-plugin

Secret management for Setu-TS. Registers an `ISecretManager` under `CAPABILITIES.SECRETS`, backed by
a pluggable provider with a read-through cache.

Providers:

| Provider                   | `provider` id      | Backend                                     | Dependency                                                     |
| -------------------------- | ------------------ | ------------------------------------------- | -------------------------------------------------------------- |
| `EnvProvider` (default)    | `env`              | Environment, then optional config snapshot  | none (every runtime, incl. Cloudflare Workers)                 |
| `AwsKmsProvider`           | `aws-kms`          | AWS Secrets Manager (KMS-backed encryption) | lazy `@aws-sdk/client-secrets-manager` (or inject)             |
| `GcpSecretManagerProvider` | `gcp`              | GCP Secret Manager                          | lazy `@google-cloud/secret-manager` (or inject)                |
| `AzureKeyVaultProvider`    | `azure`            | Azure Key Vault                             | lazy `@azure/keyvault-secrets` + `@azure/identity` (or inject) |
| `HashiCorpVaultProvider`   | `vault`            | HashiCorp Vault KV v2 over `fetch`          | none (zero-dependency, Workers-compatible)                     |
| `CredentialsFileProvider`  | `credentials-file` | One AES-256-GCM encrypted file, read-only   | none (Web Crypto; Workers through `contents`)                  |

No cloud SDK is a hard dependency: a provider either receives an injected client facade through
options, or lazily imports the SDK at `connect()` time (AI_GUIDELINES §12.2). Secrets are never
logged.

## Installation

```typescript
import { SecretsPlugin } from '@setu-ts/secrets-plugin';
```

Install the SDK only for the provider you choose. `env`, `vault` and `credentials-file` need
nothing.

| `provider` | Install                                                      |
| ---------- | ------------------------------------------------------------ |
| `aws-kms`  | `npm install @aws-sdk/client-secrets-manager`                |
| `gcp`      | `npm install @google-cloud/secret-manager`                   |
| `azure`    | `npm install @azure/keyvault-secrets @azure/identity` (both) |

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
throws at plugin construction for the env provider; other providers ignore it. With no CONFIG
capability, reads silently use the environment only.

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
`options.cacheTtl` read cache; missing values are never cached. `EnvProvider` remains read-only and
its health is lifecycle-only.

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
    token: vaultToken,
    mount: 'secret', // KV v2 mount (default)
  },
});
```

Vault secrets store the string under the `value` field of the KV item; `rotate` writes a new
version.

Every Vault request is bounded by `options.requestTimeoutMs` (default `5000`, `0` disables). A
request that fails on the network or does not answer in time — the response body included, so a
server that sends headers and then stalls counts as not answering — rejects with
`SecretProviderUnavailableError`, which carries a `503 Service Unavailable` status hint, so an
application running `errorHandler` answers an outage with a retryable `503` instead of a masked
`500`. The transport error is kept as `cause` for the log and never reaches the response body. HTTP
5xx reads and writes also reject with `SecretProviderUnavailableError`. For 4xx, `404` reads as
`null` and other statuses reject with a plain `Error`; an unparseable successful body remains a
plain error. A value outside `0`–`2147483647` is refused with a `RangeError` when the application
starts.

<!-- version:history -->

**The cloud arms are bounded too (since 0.14.0).** `aws-kms`, `gcp` and `azure` read the same
`options.requestTimeoutMs` (default `5000`), which covers the SDK's own retries. A call that fails
on the network, does not answer in time, gets a `5xx`, or (on `gcp`) a gRPC `UNAVAILABLE` or
`DEADLINE_EXCEEDED` rejects with `SecretProviderUnavailableError` (`503`); any other failure, such
as a refused credential, rejects with an `Error` whose message starts
`<ProviderClass> <get|set> failed:`, so the masked `500` names the backend in the log. Their lazily
adapted clients report readiness with a listing call that reads no value — `ListSecrets`
(`MaxResults: 1`), `listSecrets` (`pageSize: 1`), `listPropertiesOfSecrets` (one page of one) — and
read **reachable** whenever the backend answers, a refused credential included, because a
least-privilege credential may lack the list permission.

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
  provider: 'aws-kms',
  options: { region: 'us-east-1' /* or inject `client` */ },
});
```

> "KMS" here denotes AWS Secrets Manager's KMS-backed encryption: KMS alone cannot store/retrieve
> named secrets by path, so `get`/`rotate` go through Secrets Manager (which encrypts with KMS).

### Injecting a client (testing / custom credentials)

Every cloud provider accepts a structural `client` facade, bypassing the lazy import:

```typescript
import { SecretsPlugin } from '@setu-ts/secrets-plugin';

// Your own fetchers, shaped to the facade the plugin expects.
const myGet = (id: string): Promise<string | null> => Promise.resolve(null);
const myPut = (id: string, value: string): Promise<void> => Promise.resolve();

SecretsPlugin({
  provider: 'aws-kms',
  options: {
    client: {
      getSecretValue: (id) => myGet(id), // Promise<string | null>
      putSecretValue: (id, v) => myPut(id, v), // Promise<void>
    },
  },
});
```

Vault read/write HTTP 5xx responses reject with `SecretProviderUnavailableError` (503), like
cloud-provider outages; 4xx handling is unchanged (404 reads return null).

## Options

<!-- version:history -->

| Option                                               | Provider                           | Description                                                                                                                                                   |
| ---------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`                                           | —                                  | `'env'` (default), `'aws-kms'`, `'gcp'`, `'azure'`, `'vault'`, `'credentials-file'`.                                                                          |
| `options.cacheTtl`                                   | all                                | Read-cache TTL in seconds; `0` disables. Default `300`.                                                                                                       |
| `options.prefix`                                     | `env`                              | Prefix prepended to the derived env key.                                                                                                                      |
| `options.region` / `accessKeyId` / `secretAccessKey` | `aws-kms`                          | AWS client config (ignored when `client` injected). `accessKeyId` and `secretAccessKey` are set together or neither.                                          |
| `options.endpoint`                                   | `aws-kms`                          | LocalStack / emulator / private endpoint for the lazy client (ignored when `client` injected).                                                                |
| `options.projectId`                                  | `gcp`                              | GCP project id for resource paths.                                                                                                                            |
| `options.endpoint`                                   | `gcp`                              | Private/regional endpoint for the lazy client as `host` or `host:port`, no scheme; TLS only (ignored when `client` injected).                                 |
| `options.vaultUrl`                                   | `azure`                            | Key Vault URL.                                                                                                                                                |
| `options.address` / `token` / `mount`                | `vault`                            | Vault server address, token, and KV mount.                                                                                                                    |
| `options.client`                                     | `aws-kms`/`gcp`/`azure`            | Injected client facade (bypasses lazy import).                                                                                                                |
| `options.http`                                       | `vault`                            | Injected `fetch`-shaped function (defaults to global `fetch`).                                                                                                |
| `options.requestTimeoutMs`                           | `vault`, `aws-kms`, `gcp`, `azure` | Bound on one backend call in ms; `0` disables. Default `5000`. An outage rejects with `SecretProviderUnavailableError` (`503`).                               |
| `options.credentialsFile`                            | `credentials-file`                 | `{ path?, contents?, keyName? }`: exactly one of `path` (read with `runtime.fs`) and `contents` (Workers); key from `keyName`, default `SETU_CREDENTIALS_KEY` |
| `options.disableChallengeResourceVerification`       | `azure`                            | Turn off the SDK's challenge-domain check; emulator or test vault only. Default `false`.                                                                      |
| `fieldKeys`                                          | all                                | Field-encryption keys held as secrets; also provides `CAPABILITIES.FIELD_KEYRING` (see below). Since 0.14.0.                                                  |

A directly built `SecretsService` timestamps its read cache with `performance.now()` by default, so
`cacheTtlSeconds` expires entries there too; `SecretsPlugin` passes the runtime's monotonic clock
when one is available.

A read that overlaps a `rotate` of the same name never puts the older value back in the cache. After
a failed `rotate`, or two that overlap, nothing stays cached and the next read asks the provider.
This holds within one process: another instance serves its cached value until its `cacheTtl` ends.

## Encrypted credentials file

`provider: 'credentials-file'` keeps secrets in one encrypted file you can commit, opened at start
with a key you do not commit. The file is a JSON envelope
`{ "v": 1, "alg": "A256GCM", "iv", "ct" }`: AES-256-GCM over a JSON object of string values. The key
is 32 random bytes, base64url, read from `SETU_CREDENTIALS_KEY` (`credentialsFile.keyName`); keep it
in the deployment's secret store, since it is the only way to open the file.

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
application, so they read the key from it too; a key already set in the shell wins over the file. To
create or edit the file, run a script with the helpers that reads the key from your shell; export a
printed key there, or load the dotenv file that holds it first (`node --env-file=.env script.ts` on
Node 22.18 or newer; add `--experimental-strip-types` on 22.15 to 22.17; `--env-file=.dev.vars` on
Workers); never write the key into the repository:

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
- `SecretsService` — the `ISecretManager` implementation (provider + read cache). Its `get` throws
  `SecretNotFoundError` from `@setu-ts/common` when a secret does not exist.
- `EnvProvider`, `AwsKmsProvider`, `GcpSecretManagerProvider`, `AzureKeyVaultProvider`,
  `HashiCorpVaultProvider` — provider classes.
- `ReadOnlySecretProviderError` — the read-only refusal, answered `501`.
- `SecretProviderUnavailableError` — a provider that cannot be reached, answered `503`.
- `IAwsSecretsClient`, `IGcpSecretsClient`, `IAzureSecretsClient`, `IVaultHttp` — structural
  injection types.

`EnvProvider` and `CredentialsFileProvider` are read-only: `rotate()` (and provider `set`) rejects
with `ReadOnlySecretProviderError`, because environment variables cannot be mutated at runtime and
the credentials file changes only through its editing script. The error is branded
`501 Not Implemented`: nothing is wrong with the caller — the configured provider cannot store or
rotate secrets, permanently — so an application running `errorHandler` answers the write attempt
with a `501` in its configured format instead of a masked `500`. Both public write paths inherit the
refusal from the one `set` throw site, because `SecretsService.rotate()` delegates to
`provider.set()`.

### What `set()` means per provider

`ISecretManager` exposes one write method — `rotate()`, which delegates to the provider's `set()` —
but the method means a different thing on every provider. A bootstrap that reads a secret, finds it
absent, and writes a default works on some providers and fails on others, and the failure names _not
found_ — which reads as a problem with the secret being written rather than with the API being used.
The divergence is documented here rather than removed: making `set()` mean one thing is a contract
question deliberately ungrouped from this one.

| Provider        | `set()` on an existing secret | `set()` on a name that does not exist                                                               | Verified against a real backend                                     |
| --------------- | ----------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `env`           | rejects                       | rejects                                                                                             | yes — `readonly-status.test.ts` pins the `501` refusal              |
| `vault` (KV v2) | writes a new version          | **creates** the secret                                                                              | yes — real HashiCorp Vault (X20)                                    |
| `aws-kms`       | writes a new version          | **refuses** — `PutSecretValueCommand` requires the secret to exist; the provider has no create path | yes — real LocalStack (X20 addendum)                                |
| `gcp`           | adds a new version            | **refuses** — `addSecretVersion` requires the secret container to pre-exist                         | stand-in only — floci-gcp (X123), `5 NOT_FOUND`                     |
| `azure`         | writes a new version          | **creates** the secret                                                                              | stand-in only — Lowkey Vault (X123 and this package's guarded test) |

The second column is the finding: an application that assumes `set()` creates is correct for `vault`
and `azure`, and wrong for `aws-kms` and `gcp`. On those two, create the secret out of band (or
through the provider's own client facade, which bypasses the plugin's write path) before the first
`set()`.

## Exports

| Export                            | Kind      |
| --------------------------------- | --------- |
| `generateCredentialsKey`          | function  |
| `openCredentials`                 | function  |
| `sealCredentials`                 | function  |
| `SecretsPlugin`                   | function  |
| `AwsKmsProvider`                  | class     |
| `AzureKeyVaultProvider`           | class     |
| `CredentialsFileError`            | class     |
| `EnvProvider`                     | class     |
| `GcpSecretManagerProvider`        | class     |
| `HashiCorpVaultProvider`          | class     |
| `ReadOnlySecretProviderError`     | class     |
| `SecretProviderUnavailableError`  | class     |
| `SecretsService`                  | class     |
| `AwsKmsProviderOptions`           | interface |
| `AzureKeyVaultProviderOptions`    | interface |
| `CredentialsFileOptions`          | interface |
| `GcpSecretManagerProviderOptions` | interface |
| `HashiCorpVaultProviderOptions`   | interface |
| `IAwsSecretsClient`               | interface |
| `IAzureSecretsClient`             | interface |
| `IGcpSecretsClient`               | interface |
| `ISecretManager`                  | interface |
| `SecretsFieldKeysOptions`         | interface |
| `SecretsPluginOptions`            | interface |
| `SecretsProviderOptions`          | interface |
| `SecretsServiceOptions`           | interface |
| `CredentialsFileErrorReason`      | type      |
| `IVaultHttp`                      | type      |
| `SecretsProviderType`             | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#secretsplugin-setu-tssecrets-plugin).

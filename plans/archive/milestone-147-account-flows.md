# Milestone 147 — Account flows and signed tokens

> **Status:** Design approved — D1–D12 as recommended (maintainer, 2026-12-07). Branch:
> `feat/m147-account-flows`. `develop` and `main` are protected — all work (implementation + fixes)
> stays on this one branch until it merges via a single merge request. Ships in `0.14.0`.

## 0. Objective & scope

The 2026-12-04 plugin gap hunt found that nothing issues, delivers and redeems a password-reset or
email-verification token, and that the obvious workaround is unsafe: a reset token signed with the
JWT service passes `JwtStrategy` as a Bearer credential, because the strategy refuses only
`type: 'refresh'` (`packages/auth-plugin/src/strategies/jwt-strategy.ts:76`). This milestone adds
one purpose-bound signed-value service in `auth-plugin` and builds password reset, email
verification and signed route URLs on it. It also adds remember-me to `session-plugin` and an
encrypted credentials file provider to `secrets-plugin`. `common` gains only additive contracts and
two capability tokens.

- **In scope:**
  - **A. Signed values** (`auth-plugin` + `common`): `ISignedValues` under
    `CAPABILITIES.SIGNED_VALUES`, keyed by its own secret with HKDF per purpose, in a format no JWT
    verifier parses (§3.1, §3.2).
  - **B. Account flows** (`auth-plugin` + `common`): `IAccountFlows` under
    `CAPABILITIES.ACCOUNT_FLOWS` — request and redeem a password reset, send and redeem an email
    verification — over an application-supplied `AccountDirectory`; delivery through `IMailer`;
    sessions ended through `signIn.sessionStamp`, refresh-token families through a new
    `RefreshTokenOptions.sessionStamp` (§3.3–§3.7).
  - **C. Signed route URLs** (`auth-plugin`): `signUrl`/`verifyUrl` on `ISignedValues` and the
    `requireSignedUrl()` guard (§3.8).
  - **D. Remember-me** (`session-plugin` + `common`): `ISession.setPersistence`, the
    `rememberMaxAge` option and `SignInOptions.remember` (§3.9).
  - **E. IP allow and deny lists — CUT.** Cut by the maintainer on 2026-12-07 ("Cut the IP lists,
    keep the credentials file"): IP blocking belongs to the proxy, WAF or firewall, not the
    framework. `http-security-plugin` changes only in its README, which says so and shows a
    route-level `CLIENT_IP_STATE_KEY` check (§3.10).
  - **F. Encrypted credentials file** (`secrets-plugin`): `provider: 'credentials-file'` and the
    `sealCredentials`/`openCredentials`/`generateCredentialsKey` helpers (§3.11).
- **NOT this milestone:**
  - Account lockout, password strength rules and issued API tokens — ROADMAP "Not in scope"; each is
    a README recipe here (lockout through `rateLimitMiddleware`, strength through the application's
    own check before `resetPassword`, API tokens through `apiKey.validate`).
  - Admin impersonation and listing a user's sessions — M124, "named, not taken".
  - A `setu credentials edit` CLI command — `cli` is the M143e lane's package; proposed as a
    follow-up once F ships. The README shows the three-line Node script that edits the file.
  - Built-in HTTP routes and pages for reset and verification — the application owns its pages
    (§3.4); the README and the full-stack recipe show the routes.
  - Ending already-issued access JWTs on a reset — they live until `exp`; the README says so and
    names `accessTokenRevocationStore` for jti-level revocation.

### 0.1 Additive only — the M143 CLI lanes run in parallel

M143e, M143f, M143j and M143k change `packages/cli` at the same time, and the CLI's templates and
`setu add` generate code that calls these four plugins (M143e writes the auth registration with the
32-byte secret check; the full-stack template uses sessions and `ipSecurity.trustedProxies`). So, at
the coordinating session's direction (2026-12-07):

- **No file under `packages/cli` changes** on this branch.
- **No existing option, export or behaviour** in `auth-plugin`, `session-plugin`,
  `http-security-plugin`, `secrets-plugin` or `common` is renamed, removed, or changes its default
  or behaviour. Every addition is inert until an application opts into it: a new option, a new
  optional interface member, a new export, a new union member.
- **A change to existing behaviour** needs its own decision table listing the generated files it
  affects (a grep of `packages/cli/src/templates` and the generators) and is held for the
  maintainer. The one such change this design met is §3.12, and its recommended option is not to
  make it.
- **The gate** adds the CLI shard on this branch after merging the latest `develop` (§7).

Checked against the generators (2026-12-07): `packages/cli/src` constructs `SessionPlugin()` with no
options (`commands/add.ts:444`), consumes `ISession` without implementing it
(`templates/full-stack-app-files.ts:253`, `:298`), never references `SignInOptions`,
`RefreshTokenService`, `RefreshTokenRecord` or `SecretsProviderType`, and passes `TRUSTED_PROXIES`
into `ipSecurity.trustedProxies` (`templates/full-stack.ts:131`, `:197`), with generated README and
`.env` text stating that an IPv6 CIDR matches nothing (`:330`, `:342`).

## 1. Contracts verified from SOURCE (not names)

| Reference                        | Source (file:line)                                                                                                                                             | Verified surface / fact                                                                                                                                                                                                                        |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IJwtService`                    | `packages/common/src/services/auth.ts:81`–`:108`                                                                                                               | `sign(payload, { expiresIn?, audience?, issuer? })`, `verify(token)` (no options, throws), `decode`. No `typ` or purpose claim.                                                                                                                |
| `JwtService.verify`              | `packages/auth-plugin/src/services/jwt-service.ts:153`–`:237`                                                                                                  | Requires three dot-separated parts, the configured `alg`, a valid signature, `exp`/`nbf`; `aud` checked only when `expectedAudience` is set (`:220`); `sign` stamps that audience by default (`:121`).                                         |
| `JwtStrategy.authenticate`       | `packages/auth-plugin/src/strategies/jwt-strategy.ts:57`–`:129`                                                                                                | Refuses only `payload.type === 'refresh'` (`:76`); any other verified JWT with a string `sub` becomes the principal. Revocation store consulted only for `type: 'access'` with a `jti`.                                                        |
| JWT secret resolution            | `packages/auth-plugin/src/secret/jwt-secret.ts:20`–`:77`                                                                                                       | Option, then `secrets.get('JWT_SECRET')`, then config, then `runtime.env`; fewer than 32 bytes throws `AuthPluginConfigurationError` without the value. The pattern §3.2 copies.                                                               |
| `AuthPluginOptions`              | `packages/auth-plugin/src/interfaces/index.ts:369`–`:460`                                                                                                      | `jwt`, `middleware`, `apiKey`, `local`, `rbac`, `policies`, `scopedRbac`, `session`, `strategies`, `issuers`, `resourceServer`, `signIn`, `http`, … No account or signing option.                                                              |
| `AuthPlugin` metadata            | `packages/auth-plugin/src/plugin/auth-plugin.ts:726`–`:745`                                                                                                    | `provides` is conditional per option; `optionalDependencies: [SESSION, SECRETS, CONFIG]`; a configured feature whose capability is missing throws at register (`:355`, `:377`).                                                                |
| `SignInConfig.sessionStamp`      | `packages/auth-plugin/src/interfaces/index.ts:744`, `:948`; `src/sign-in/session-stamp.ts:40`–`:84`                                                            | `(principal) => string \| null \| Promise<…>`; digest SHA-256 stored on the auth-session record; `sessionStampMatches` → `'match' \| 'mismatch' \| 'reader-fault'`, constant-time. Only the `auth-session` strategy reads it.                  |
| `RefreshTokenService`            | `packages/auth-plugin/src/services/refresh-token-service.ts:35`–`:93`, `:172`, `:284`, `:317`                                                                  | Options include required `resolvePrincipal`; `refresh()` revokes the family when it returns `null` or another id. No stamp, no revoke-all-for-user. Record type `refresh-token-store.ts:13`–`:43`.                                             |
| `PasswordHasher`                 | `packages/auth-plugin/src/services/password-hasher.ts:96`, `:130`, `:154`                                                                                      | PBKDF2-SHA256, 600,000 iterations default; `hash(secret)` → `pbkdf2$…`; `verify`; `needsRehash`.                                                                                                                                               |
| Single-use stores                | `stores/passkey-store.ts:114`; `stores/saml-request-store.ts:53`; `stores/totp-store.ts:106`                                                                   | Purpose-specific claims (`claimChallenge`, `consumeRequest`, `claimStep`), memory only. No generic one-time-token store exists.                                                                                                                |
| Guards and OpenAPI brands        | `packages/auth-plugin/src/guards/index.ts:27`–`:40`; `packages/common/src/http.ts:812`, `:861`                                                                 | Guards are `MiddlewareFunction` factories branded with `withSecurityMetadata`; `openapi-plugin/src/generators/error-responses.ts:62` documents 401 for `authenticated \|\| forbids` and 403 for `forbids`.                                     |
| `IMailer`                        | `packages/common/src/services/mail.ts:54`–`:74`; `tokens.ts:169`                                                                                               | `send(message)`, `sendTemplate(template, envelope, data)`. `auth-plugin` references no mail today.                                                                                                                                             |
| `IRequestContext.defer`          | `packages/common/src/http.ts:429`                                                                                                                              | Optional `defer?(cleanup)`: work run after the handler. Used by §3.6 to send mail after the response.                                                                                                                                          |
| `ISession`, `ISessionStore`      | `packages/common/src/services/session.ts:102`–`:170`, `:234`                                                                                                   | `id`, `isNew`, `get`, `set`, `has`, `delete`, `clear`, `regenerate`, `destroy`, `toJSON`; store `write(id, data, ttlMs)`. No lifetime control.                                                                                                 |
| Session lifetime and cookie      | `packages/session-plugin/src/options.ts:151`, `:246`; `src/services/session.ts:35`–`:50`, `:365`–`:398`; `src/services/session-service.ts:374`, `:394`, `:650` | `maxAge` (seconds, default 7200) is the absolute lifetime; snapshot `{id, data, exp, seen, held?}`; every `Set-Cookie` carries `Max-Age` = remaining time. `serializeCookie` (`common/src/cookie.ts:114`) omits `Max-Age` when none is passed. |
| Sign-out markers                 | `packages/session-plugin/src/services/session-service.ts:73`, `:324`, `:548`, `:625`                                                                           | Revoked/superseded markers live `maxAgeMs + 1000`; a commit to a session loaded `maxAge` or more ago is refused. Both assume no session outlives `maxAge`.                                                                                     |
| `SignInOptions`                  | `packages/common/src/services/auth-session.ts:36`–`:44`; `auth-plugin/src/sign-in/auth-session-service.ts:446`–`:513`                                          | `{ methods }` only; `signIn` sets the record and calls `session.regenerate()`.                                                                                                                                                                 |
| `ipSecurityMiddleware`           | `packages/http-security-plugin/src/middleware/ip-security-middleware.ts:21`–`:128`, `:215`–`:363`                                                              | Resolves and publishes `CLIENT_IP_STATE_KEY` (normalized) and the origin; never short-circuits. Priority 120 (`plugin/http-security-plugin.ts:34`).                                                                                            |
| `compileTrustedProxy`            | `packages/http-security-plugin/src/middleware/ip-security-middleware.ts:154`–`:200`                                                                            | IPv4 CIDR only; an IPv6 entry, CIDR included, is compared literally after `normalizeIp`; a non-digit width throws.                                                                                                                             |
| Address normalizer               | `packages/http-security-plugin/src/middleware/normalize-ip.ts:30`, `:53`, `:95`, `:119`                                                                        | `parseIpLiteral`, `parseClientAddress`, `normalizeIp` (canonical IPv6, mapped IPv4 → dotted), `ipv4ToNumber`; internal.                                                                                                                        |
| `respondWithError`               | `packages/common/src/errors/error-responder.ts:163`, `:245`                                                                                                    | `{ status, title, detail? }` in the application's error format; how CSRF refuses with 403.                                                                                                                                                     |
| Secrets provider port            | `packages/secrets-plugin/src/interfaces/index.ts:20`, `:132`–`:199`, `:265`–`:300`; `plugin/secrets-plugin.ts:59`–`:112`                                       | `SecretsProviderType = 'env' \| 'aws-kms' \| 'gcp' \| 'azure' \| 'vault'`; internal `SecretProvider { connect, disconnect, isReady, isHealthy?, get, set }`; `createProvider` switch. No file reads.                                           |
| `ReadOnlySecretProviderError`    | `packages/secrets-plugin/src/providers/env-provider.ts:2`–`:8`                                                                                                 | `set` on a read-only provider rejects with it, branded `501`.                                                                                                                                                                                  |
| `IRuntimeServices.fs`, `.subtle` | `packages/common/src/runtime.ts:73`, `:80`, `:364`, `:441`                                                                                                     | `fs` is optional (absent on Workers); `readFile(path): Promise<Uint8Array>`; `subtle`, `randomBytes`.                                                                                                                                          |
| HKDF precedents                  | `packages/session-plugin/src/codec/crypto.ts:77`, `:207`; `packages/common/src/services/field-keys.ts:61`–`:66`, `:117`                                        | Session: HKDF-SHA256, empty salt, info labels, derived 8-char kid, secrets list index 0 seals. Field keys: salt `setu-ts-field-keys-v1`, 32-byte floor, id grammar.                                                                            |
| Capability grammar and typed map | `packages/common/src/tokens.ts:102`–`:203`; `packages/common/src/capability-services.ts`                                                                       | Branded lowercase kebab tokens; `CapabilityServices` maps each token to its interface.                                                                                                                                                         |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                                                    | Resolution (picked side)                                                                                                             | Doc deliverable (same PR)                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | `auth-plugin/README.md:1305` says account flows are recipes ("Forced password reset"), and the gap hunt shows a JWT-signed reset token signs a user in.                                     | The code ships the flows; the README describes them and warns against JWT-signed purpose tokens.                                     | `auth-plugin` README "Account flows" and "Signed values" sections; the old recipe line rewritten.                                       |
| C2  | ARCHITECTURE.md §14 "Secrets" lists five providers; the credentials file adds a sixth. Same for the `secrets-plugin` README provider table.                                                 | The code.                                                                                                                            | ARCHITECTURE.md §14 Secrets list, `secrets-plugin` README table, agent card.                                                            |
| C3  | `trustedProxies` JSDoc (`ip-security-middleware.ts:170`–`:176`) and the full-stack template text (`packages/cli/src/templates/full-stack.ts:330`, `:342`) say an IPv6 CIDR matches nothing. | Unchanged and still true: the lists that would have matched IPv6 ranges were cut (§3.10), and `trustedProxies` is untouched (§3.12). | `docs/plugin-architecture.md`'s priority table named "IP allow/deny lists" at 120 on `develop`; corrected to client address resolution. |

## 3. Design decisions

Each decision below is the recommended option of decision D1–D12, approved as recommended by the
maintainer on 2026-12-07 (D12: `trustedProxies` unchanged); D13–D15 came from review round 1 and
were approved as recommended the same day (§3.13–§3.15). The comparison tables are in the plan
hand-off and are copied into the merge request description.

### 3.1 Signed-value format and purpose binding (D1)

- **Decision:** `ISignedValues` in `common/src/services/signed-values.ts`:
  - `sign<T>(purpose, value: T, options: { expiresIn: string | number; bind?: string }): Promise<string>`;
  - `verify<T>(purpose, token, options?: { bind?: string }): Promise<SignedValueResult<T>>`, where
    `SignedValueResult<T> = { ok: true; value: T; expiresAt: number } | { ok: false; reason: 'malformed' | 'invalid' | 'expired' }`;
  - `signUrl` and `verifyUrl` (§3.8).
- **Format:** `sv1.<kid>.<payload>.<mac>`, four dot-separated base64url parts. `payload` is the JSON
  `{ "v": value, "e": expiresAtSeconds }`. `mac` is HMAC-SHA-256 over `sv1.<kid>.<payload>`
  concatenated with a NUL and `bind` (empty when omitted), under a key derived with HKDF-SHA-256
  from the signing secret, salt `setu-ts-signed-values-v1`, info `purpose:<purpose>`. `kid` is 8
  base64url characters of a separate HKDF output (info `setu-ts-signed-values-kid-v1`), derived in
  `auth-plugin` the way the session codec derives its own (a plugin may not import another's
  internals). A purpose or `bind` that is not well-formed UTF-16 (a lone surrogate) throws
  `RangeError`, so two distinct bindings never encode to the same bytes; the MAC input before the
  NUL is base64url, so the separator is unambiguous.
- **Refusals:** a purpose outside `^[a-z0-9][a-z0-9.-]{0,63}$` throws `RangeError`; a purpose
  starting `setu.` is reserved for the framework's own flows and is refused through the public
  service; `expiresIn` must be positive and finite and at most 400 days; a serialized payload above
  4 KiB throws. `verify` refuses a token above 8 KiB as `malformed` before any crypto, compares the
  MAC in constant time, and reports `expired` only for a token whose MAC verified. The clock is
  `runtime.now()`.
- **Why:** the per-purpose key makes a value for one purpose cryptographically unverifiable for
  another (Django salt, ASP.NET purpose strings); the four-part `sv1.` shape and a separate secret
  mean `JwtService.verify` refuses it at "Invalid token format" before any key is tried, so it can
  never be a Bearer credential. `bind` is authenticated but not carried, so a password-hash binding
  never leaves the server.
- **Test home:** `auth-plugin/test/unit/signed-values.test.ts`; Bearer refusal, with a JWT-signed
  control, in `test/integration/account-flows-kernel.test.ts`.

### 3.2 The signing secret (D2)

- **Decision:**
  `AuthPlugin({ signedValues: { secret?: string | readonly string[]; secretName?: string } })`.
  Presence of `signedValues` registers `ISignedValues` and adds `signed-values` to `provides`. The
  secret resolves like `JWT_SECRET` (option, `secrets`, `config`, `runtime.env`) under `secretName`,
  default `SIGNING_SECRET`; a comma-separated environment value is a rotation list (index 0 signs,
  every entry verifies). Each entry is at least 32 UTF-8 bytes, else `AuthPluginConfigurationError`
  naming the setting, never the value. A secret equal to the resolved JWT secret is refused.
- **Why:** a dedicated secret keeps the JWT key and the purpose keys apart even when the JWT is
  RS256, and rotation follows the session secret's list.
- **Test home:** `auth-plugin/test/unit/signing-secret.test.ts`.

### 3.3 The account directory (D3)

- **Decision:** `AuthPlugin({ accounts: AccountFlowsOptions })`, with
  `AccountFlowsOptions = { directory: AccountDirectory; passwordReset?: AccountFlowOptions; emailVerification?: AccountFlowOptions; sessionStamp?: SessionStamp }`
  and the application-implemented
  `AccountDirectory { findByEmail(email): Promise<AccountRecord | null>; findById(id): Promise<AccountRecord | null>; setPasswordHash(id, hash, { expectedHash }): Promise<boolean>; markEmailVerified(id, email): Promise<void> }`,
  `AccountRecord { id: string; email: string; emailVerified: boolean; passwordHash: string | null }`.
  `accounts` requires `signedValues` (register throws otherwise) and adds `account-flows` to
  `provides`.
- **Why:** the user record is the application's; four narrow callbacks are the whole seam (the
  `local.verify` and `sessionStamp` precedent).
- **Test home:** `auth-plugin/test/unit/account-flows-config.test.ts`.

### 3.4 Service, not routes (D4)

- **Decision:** `IAccountFlows` in `common/src/services/account-flows.ts`:
  `requestPasswordReset(email): Promise<void>`, `resetPassword(token, newPassword)`,
  `sendEmailVerification(userId): Promise<'sent' | 'already-verified' | 'unknown-account'>`,
  `verifyEmail(token)`. Redemptions return
  `{ status: 'reset' | 'verified'; userId } | { status: 'invalid' | 'expired' | 'already-verified' }`.
  No route is registered; the README shows the four routes.
- **Why:** reset and verification land on application pages, and the redemption result maps to the
  application's own error shape.
- **Test home:** `auth-plugin/test/integration/account-flows-kernel.test.ts`.

### 3.5 Single use by state binding (D5)

- **Decision:** a reset token signs `{ sub: id }` for the reserved purpose `setu.password-reset`
  with `bind` = the record's `passwordHash` (empty when `null`) and the email. `resetPassword` reads
  the `sub` from the unverified payload only to load the record, then verifies with the current
  binding; after `setPasswordHash` the hash differs, so the same token is `invalid` on a second
  redemption. A verification token signs `{ sub: id }` for `setu.email-verification` bound to the
  email; an already verified record answers `already-verified`; a changed email answers `invalid`.
  Default lifetimes: reset `'1h'`, verification `'24h'`, each an option.
- **Why:** no store, no port, works on every runtime (Django, Rails `generates_token_for`, ASP.NET
  security stamp). Two concurrent redemptions of one token both verify before the first write lands;
  the README names the conditional-write recipe (`updateVersioned`, M128) for an application that
  must close that window.
- **Test home:** `account-flows-kernel.test.ts` (second redemption `invalid`, changed email
  `invalid`, expiry through the fake runtime clock).

### 3.6 Delivery and enumeration (D6)

- **Decision:** `AccountFlowOptions { link(token): string; expiresIn?; mail?: AccountMailOptions }`
  with `AccountMailOptions { template?: string; subject?: string }`, for both flows. The service
  resolves `IMailer` at call time; `accounts` adds `mail` to `dependencies` when a flow is
  configured, so a missing mailer fails `start()`. With `template` it calls
  `sendTemplate(template, { to, subject }, { link, expiresAt })`; without, it sends a built-in
  plain-text and HTML body (the link HTML-escaped). `requestPasswordReset` validates the email's
  shape and length (at most 320 characters), then starts the lookup and send as detached work and
  resolves `void` at once, for a known and an unknown email alike, so neither the answer nor its
  timing differs. (`ctx.defer` cannot do this: buffered responses wait for deferred cleanup,
  `common/src/http.ts:395`.) The detached work is tracked in a set; `onStopping` waits for it,
  bounded at 5000 ms. A lookup or send failure is logged at `warn` with the error class only, never
  the address, through a logger call that cannot throw out of the catch. `sendEmailVerification`
  awaits its send and propagates a mailer failure.
- **Why:** one documented delivery path, no enumeration through the response or its timing (Django's
  silent success; Laravel's `INVALID_USER` is the counter-example).
- **Test home:** `account-flows-kernel.test.ts` with a recording mailer;
  `test/unit/account-mail.test.ts` for the built-in body.

### 3.7 Ending sessions and refresh tokens (D7)

- **Decision:** `AccountFlowsOptions.sessionStamp?: SessionStamp`, defaulting to
  `signIn.sessionStamp`, so an application without cookie sessions (JWT and refresh tokens only) can
  still use reset; `passwordReset` with neither throws at register. `resetPassword` reads the stamp
  for the principal `{ id }` before and after `setPasswordHash`; an unchanged stamp throws
  `AccountFlowConfigurationError` ("the session stamp must change when the password changes").
  `RefreshTokenOptions` gains `sessionStamp?: SessionStamp`: `issue()` records its digest on the
  record (`RefreshTokenRecord.stamp?`), `refresh()` compares it after `resolvePrincipal`, and a
  mismatch revokes the family as a `null` principal does.
- **Why:** one stamp ends both, with no store-port change (M143t declined a revoke-all port).
- **Review note (CodeRabbit cr-c12d990c, maintainer option A, 2026-12-08):** cookie sessions use the
  same effective stamp, `signIn.sessionStamp ?? accounts.sessionStamp`, so a reset that changes
  `accounts.sessionStamp` also ends cookie sessions when `signIn.sessionStamp` is unset; the two set
  to different functions throw `AccountFlowConfigurationError` at construction.
- **Test home:** `account-flows-kernel.test.ts` (session anonymous after reset);
  `test/unit/refresh-token-stamp.test.ts`.

### 3.8 Signed route URLs (D8)

- **Decision:** `ISignedValues.signUrl(target, { expiresIn, origin? })` takes an origin-relative
  target (`/files/7?download=1`), appends one query parameter, `signature`, holding a value signed
  for `setu.signed-url` with `bind` = the canonical target, and returns the target (prefixed by
  `origin` when given). The canonical target is WHATWG `URL` `pathname + search` with `signature`
  removed and the other parameters in original order, computed the same way on both sides; with
  `origin` it is prefixed by the origin. `verifyUrl(url, { origin? })` returns a
  `SignedValueResult<null>`. `requireSignedUrl({ absolute? })` verifies `ctx.request.url` (binding
  `requestOriginOf(ctx).origin` when `absolute: true`) and refuses with `respondWithError`
  `403 Invalid Signature` (expired included) without calling `next()`. It carries no security brand:
  `forbids` also documents a 401 (`openapi-plugin/src/generators/error-responses.ts:62`), which this
  guard never answers.
- **Why:** Laravel's `signed` middleware is the one analogue; relative by default so a proxy's host
  rewrite cannot break links.
- **Test home:** `test/unit/signed-values.test.ts` (URL block);
  `test/integration/signed-url-guard.test.ts`.

### 3.9 Remember-me as a per-session lifetime (D9)

- **Decision:** `ISession.setPersistence?(mode: 'remember' | 'browser')`, an OPTIONAL member so no
  implementor breaks (§0.1); `session-plugin`'s `Session` implements it, and `signIn` with
  `remember` against a session without it throws `AuthPluginConfigurationError`. `'browser'` sends
  the cookie without `Max-Age` and keeps the server expiry at `maxAge`; `'remember'` sets expiry and
  `Max-Age` to the new `rememberMaxAge` option (seconds, at least `maxAge`, NO default: `'remember'`
  without it throws `TypeError`, so an application that sets nothing keeps today's lifetimes, marker
  TTLs and stale-commit window exactly — §0.1). The mode is kept in the snapshot, survives
  `regenerate()` and `rolling`, and a session that never called it behaves as today, including its
  `Max-Age`. `SignInOptions.remember?: boolean` maps `true`/`false` to the two modes inside
  `signIn`; omitted, `signIn` does not call `setPersistence`. Marker TTLs and the stale-commit check
  use `rememberMaxAge` only when it is set.
- **Why:** ASP.NET `IsPersistent`, Django `set_expiry(0)` and express-session use one session with a
  chosen cookie lifetime; a second long-lived token (Laravel, Spring) needs a new store and cookie.
- **Test home:** `session-plugin/test/unit/services/session-persistence.test.ts` (both cookie arms
  on both strategies, markers outliving `maxAge`); `auth-plugin` sign-in test for `remember`.

### 3.10 IP allow and deny lists (D10) — CUT

- **Decision:** Cut by the maintainer on 2026-12-07 ("Cut the IP lists, keep the credentials file"):
  IP blocking belongs to the proxy, WAF or firewall, not the framework. D10 was built and reviewed
  twice (D13, then D16 and D17 opened further gaps) before the cut; `allow`/`deny`,
  `requireClientAddress` and the range matcher were removed, and `packages/http-security-plugin`
  matches `develop` except its README.
- **Why:** an address check is only as good as the resolution under it, and every mode that reads a
  header has a deployment where the client writes it; an edge device refuses before the request
  reaches the application.
- **Test home:** none; `git diff origin/develop -- packages/http-security-plugin` shows only the
  README.

### 3.11 Encrypted credentials file (D11)

- **Decision:**
  `SecretsPlugin({ provider: 'credentials-file', options: { credentialsFile: { path?, contents?, keyName? } } })`.
  The file is JSON `{ "v": 1, "alg": "A256GCM", "iv": b64url, "ct": b64url }`; the plaintext is a
  JSON object of string values. The key is 32 random bytes, base64url, read from
  `runtime.env[keyName]` (default `SETU_CREDENTIALS_KEY`). The file is read with `runtime.fs` at
  `connect()` and decrypted once; `contents` serves Workers, where `fs` is absent. A missing key, a
  wrong key, a tampered file or a non-string value throws `CredentialsFileError` naming the cause
  and the path, never a value. The provider is read-only (`ReadOnlySecretProviderError`).
  `generateCredentialsKey(runtime)`, `sealCredentials(subtle, key, record, randomBytes)` and
  `openCredentials(subtle, key, text)` are exported for the editing script.
- **Why:** one whole-file AEAD envelope with a key from the environment (Rails `RAILS_MASTER_KEY`,
  Laravel `env:encrypt`); the helpers make editing possible without a CLI command in this lane.
- **Test home:** `secrets-plugin/test/unit/credentials-file.test.ts`;
  `test/integration/credentials-file-plugin.test.ts`.

### 3.12 `trustedProxies` keeps its IPv4-only ranges (D12)

- **Decision (approved 2026-12-07):** no change. `trustedProxies` keeps `compileTrustedProxy`
  exactly — IPv4 CIDR as ranges, an IPv6 CIDR compared literally (the allow and deny lists that
  would have used a new matcher were cut, §3.10). Making IPv6 proxy ranges real is a follow-up that
  must ship with the generated text it falsifies:
  `packages/cli/src/templates/full-stack.ts:330`–`:332` (README "Behind a TLS proxy": "an IPv6 CIDR
  is compared literally and matches nothing"), `:342` (the `TRUSTED_PROXIES` `.env` description:
  "single IPv6 addresses"), and `:252` (the template JSDoc), plus the `http-security-plugin` README
  and the `trustedProxies` JSDoc (`ip-security-middleware.ts:170`–`:176`).
- **Why:** it is the only existing behaviour this milestone's design would otherwise change, and
  changing it here would make generated text false while the CLI lanes own those files (§0.1).
- **Test home:** the existing `trustedProxies` suites pass unchanged.

### 3.13 Lists only on an anchored address (D13) — CUT with §3.10

- **Decision:** approved on 2026-12-07, then cut with the lists the same day. Review round 2 raised
  D16 (`requireClientAddress` not covered) and D17 (no socket peer on Workers); both were dropped
  with the cut.
- **Why:** see §3.10.
- **Test home:** none.

### 3.14 Signed links bound to the tenant (D14, review round 1)

- **Decision:** approved 2026-12-07. `SignUrlOptions.tenant?` and `VerifyUrlOptions.tenant?` bind a
  tenant into the URL's signature (the binding is the JSON array `[tenant, origin, target]`);
  `requireSignedUrl()` always passes `ctx.request.tenant?.id`, so a link for another tenant, or for
  none, fails closed.
- **Why:** a relative link minted on one tenant verified on another under host and header tenancy.
- **Test home:** `signed-values.test.ts` (tenant block); `signed-url-guard.test.ts` (tenant route).

### 3.15 Single use under concurrency (D15, review round 1)

- **Decision:** approved 2026-12-07. `AccountDirectory.setPasswordHash(id, hash, { expectedHash })`
  returns `boolean` and writes only while the stored hash equals `expectedHash`; `false` answers
  `invalid`. This replaces §3.5's conditional-write recipe, which the old signature could not
  support.
- **Why:** two racing redemptions both answered `reset`.
- **Test home:** `account-flows-kernel.test.ts` ("lets only one of two racing redemptions").
- **Amended by D26 (maintainer, 2026-12-08, "All recommended"; CodeRabbit `cr-e1b67edf`,
  `cr-d4ac5d60`):** the writes check the whole binding.
  `setPasswordHash(id, hash, { expectedHash, expectedEmail })` writes only while both still match,
  and `markEmailVerified(id, email)` returns `boolean`, writing only while the account still has
  that address; `false` answers `invalid` in both flows, so neither a reset nor a verification
  succeeds across an email change that lands mid-flow.

### 3.16 Signed links bound to the method (D18, security audit)

- **Decision:** approved by the maintainer on 2026-12-07 ("All recommended"), from the
  committed-tree audit's one Low finding on `81500ff99` (a `GET` link replayed as `DELETE` ran the
  delete handler, while the docs said a route is signed). `SignUrlOptions.method?` (default `GET`)
  and `VerifyUrlOptions.method?` join the binding, which becomes `[method, tenant, origin, target]`;
  a request's `HEAD` reads as `GET`, while signing for `HEAD` is refused (the link would also accept
  `GET`); a method that is not a token of ASCII letters throws on signing and answers `invalid` on
  verifying, and letters are checked before upper-casing. `requireSignedUrl()` always binds
  `ctx.request.method`.
- **Why:** a download link must never reach a write route behind the same guard.
- **Test home:** `signed-values.test.ts` (method block); `signed-url-guard.test.ts` (DELETE route).

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none — every new interface member is optional
(`ISession.setPersistence?`, `SignInOptions.remember?`, `RefreshTokenRecord.stamp?`), and the new
union member (`SecretsProviderType` `'credentials-file'`) widens an input type only (§0.1).

| Exported symbol                                                                                                               | Kind                 | Consumer / real code path that READS it                                             |
| ----------------------------------------------------------------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------- |
| `ISignedValues`, `SignedValueResult`, `SignValueOptions`, `VerifyValueOptions`, `SignUrlOptions`, `VerifyUrlOptions`          | type (`common`)      | `auth-plugin` signed-value service, `requireSignedUrl`, account flows; applications |
| `CAPABILITIES.SIGNED_VALUES` (`'signed-values'`)                                                                              | token (`common`)     | `AuthPlugin` `provides`; `requireSignedUrl` and account flows resolve it            |
| `IAccountFlows`, `PasswordResetOutcome`, `EmailVerificationOutcome`, `EmailVerificationSendOutcome`                           | type (`common`)      | application routes through `ctx.services.get(CAPABILITIES.ACCOUNT_FLOWS)`           |
| `CAPABILITIES.ACCOUNT_FLOWS` (`'account-flows'`)                                                                              | token (`common`)     | `AuthPlugin` `provides`; application routes                                         |
| `SessionPersistence`, `ISession.setPersistence`                                                                               | type (`common`)      | `session-plugin` `Session`; `AuthSessionService.signIn` with `remember`             |
| `SignInOptions.remember`                                                                                                      | field (`common`)     | `AuthSessionService.signIn`                                                         |
| `SignedValuesOptions`, `AccountFlowsOptions`, `AccountFlowOptions`, `AccountMailOptions`, `AccountDirectory`, `AccountRecord` | type (`auth-plugin`) | `AuthPlugin` register                                                               |
| `AccountFlowConfigurationError`                                                                                               | class                | thrown by the account-flow service (§3.7); applications catch it                    |
| `requireSignedUrl`, `RequireSignedUrlOptions`                                                                                 | guard                | application routes                                                                  |
| `CredentialsFileError`, `CredentialsFileErrorReason`, `CredentialsFileOptions`                                                | class                | thrown by the credentials-file provider                                             |
| `generateCredentialsKey`, `sealCredentials`, `openCredentials`                                                                | function             | the README editing script; the provider calls `openCredentials`                     |

### 4.1 Options — every option names its consumer

| Option                                               | Consumer                              | Behavior (per implementation)               |
| ---------------------------------------------------- | ------------------------------------- | ------------------------------------------- |
| `AuthPlugin.signedValues.secret`, `.secretName`      | `signing-secret.ts`                   | §3.2                                        |
| `AuthPlugin.accounts.directory`, `.sessionStamp`     | `account-flows.ts`                    | §3.3, §3.7                                  |
| `accounts.passwordReset.{link, expiresIn, mail}`     | `account-flows.ts`, `account-mail.ts` | §3.5, §3.6                                  |
| `accounts.emailVerification.{link, expiresIn, mail}` | `account-flows.ts`, `account-mail.ts` | §3.5, §3.6                                  |
| `RefreshTokenOptions.sessionStamp`                   | `refresh-token-service.ts`            | §3.7                                        |
| `requireSignedUrl({ absolute })`                     | `signed-url-guard.ts`                 | §3.8                                        |
| `SessionPlugin.rememberMaxAge`                       | `options.ts`, `session-service.ts`    | §3.9                                        |
| `credentialsFile.{path, contents, keyName}`          | `credentials-file.ts`                 | §3.11; `path` and `contents` together throw |

## 5. Implementation files

| File                                                                                                   | Purpose                                            |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| `packages/common/src/index.ts`                                                                         | barrel exports for the new contracts               |
| `packages/common/src/services/signed-values.ts`                                                        | `ISignedValues` and result types                   |
| `packages/common/src/services/account-flows.ts`                                                        | `IAccountFlows` and outcomes                       |
| `packages/common/src/tokens.ts`, `src/capability-services.ts`                                          | two tokens and their typed map entries             |
| `packages/common/src/services/session.ts`, `services/auth-session.ts`                                  | `setPersistence`, `SessionPersistence`, `remember` |
| `packages/auth-plugin/src/index.ts`                                                                    | barrel exports                                     |
| `packages/auth-plugin/src/signing/signed-values.ts`                                                    | the service (§3.1, §3.8)                           |
| `packages/auth-plugin/src/signing/signing-secret.ts`                                                   | secret resolution (§3.2)                           |
| `packages/auth-plugin/src/signing/signed-url.ts`                                                       | URL canonicalization (§3.8)                        |
| `packages/auth-plugin/src/guards/signed-url-guard.ts`                                                  | `requireSignedUrl`                                 |
| `packages/auth-plugin/src/accounts/account-flows.ts`                                                   | `IAccountFlows` implementation                     |
| `packages/auth-plugin/src/accounts/config.ts`                                                          | option validation                                  |
| `packages/auth-plugin/src/accounts/account-mail.ts`                                                    | delivery and the built-in body                     |
| `packages/auth-plugin/src/services/refresh-token-service.ts`, `stores/refresh-token-store.ts`          | `sessionStamp` (§3.7)                              |
| `packages/auth-plugin/src/sign-in/auth-session-service.ts`                                             | `remember`                                         |
| `packages/auth-plugin/src/plugin/auth-plugin.ts`, `interfaces/index.ts`, `errors.ts`                   | wiring, options, error                             |
| `packages/session-plugin/src/options.ts`, `services/session.ts`, `services/session-service.ts`         | persistence (§3.9)                                 |
| `packages/secrets-plugin/src/providers/credentials-file.ts`                                            | the provider                                       |
| `packages/secrets-plugin/src/services/credentials-envelope.ts`                                         | seal, open, key generation                         |
| `packages/secrets-plugin/src/interfaces/index.ts`, `plugin/secrets-plugin.ts`, `errors.ts`, `index.ts` | option, wiring, error, barrel                      |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                  | src covered                                                         | Key assertions (and the signature each call type-checks against)                                                                                                                                                                                             |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `common/test/unit/tokens.test.ts`, `capability-types.test.ts` (extended)   | `tokens.ts`, `capability-services.ts`                               | two tokens present, typed map lookup                                                                                                                                                                                                                         |
| `auth-plugin/test/unit/signed-values.test.ts`                              | `signing/signed-values.ts`                                          | round trip; other purpose `invalid`; other `bind` `invalid`; tamper `invalid`; expired after `setNow`; size bounds; reserved purpose refused; rotated secret verifies                                                                                        |
| `auth-plugin/test/unit/signing-secret.test.ts`                             | `signing/signing-secret.ts`                                         | each source in order; 32-byte floor; equal-to-JWT refused; no value in the message                                                                                                                                                                           |
| `auth-plugin/test/unit/signed-values.test.ts` (URL block)                  | `signing/signed-url.ts`                                             | query order kept; `signature` stripped; absolute binds origin; changed parameter `invalid`                                                                                                                                                                   |
| `auth-plugin/test/integration/signed-url-guard.test.ts`                    | `guards/signed-url-guard.ts`                                        | 200 valid; 403 tampered and expired; downstream handler not run; reordered or added query parameter refused                                                                                                                                                  |
| `auth-plugin/test/unit/account-flows-config.test.ts`                       | `accounts/config.ts`                                                | `accounts` without `signedValues`, `passwordReset` without `sessionStamp`, missing `link` each throw                                                                                                                                                         |
| `auth-plugin/test/unit/account-mail.test.ts`                               | `accounts/account-mail.ts`                                          | template call shape; built-in body holds the link escaped (`&amp;`)                                                                                                                                                                                          |
| `auth-plugin/test/integration/account-flows-kernel.test.ts`                | `accounts/account-flows.ts`, plugin wiring                          | known and unknown email both `void` with mail only for the known one; reset, then second redemption `invalid`; expiry; session anonymous after reset; unchanged stamp throws; verification, `already-verified`, changed email                                |
| `auth-plugin/test/integration/account-flows-kernel.test.ts` (Bearer cases) | strategy path                                                       | a reset and a verification token sent as `Authorization: Bearer` → `requireAuth` 401                                                                                                                                                                         |
| `auth-plugin/test/unit/refresh-token-stamp.test.ts`                        | `services/refresh-token-service.ts`                                 | stamp recorded; mismatch revokes the family; no stamp option unchanged                                                                                                                                                                                       |
| `auth-plugin/test/integration/auth-session-remember.test.ts`               | `sign-in/auth-session-service.ts`                                   | `remember: true`/`false`/omitted → `setPersistence` calls                                                                                                                                                                                                    |
| `session-plugin/test/unit/services/session-persistence.test.ts`            | `services/session.ts`, `session-service.ts`, `options.ts`           | `browser` cookie has no `Max-Age`; `remember` `Max-Age` = `rememberMaxAge`; both strategies; regenerate keeps it; marker TTL; `rememberMaxAge < maxAge` throws; `'remember'` without `rememberMaxAge` throws; nothing set → today's `Max-Age` and marker TTL |
| `secrets-plugin/test/unit/credentials-file.test.ts`                        | `providers/credentials-file.ts`, `services/credentials-envelope.ts` | seal/open round trip; wrong key, tamper, non-string value, missing key each `CredentialsFileError` without the value; `set` 501                                                                                                                              |
| `secrets-plugin/test/integration/credentials-file-plugin.test.ts`          | `plugin/secrets-plugin.ts`                                          | `ISecretManager.get` through a kernel app with `runtime.fs`; `contents` without `fs`                                                                                                                                                                         |

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m147-account-flows
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test:coverage common auth-plugin session-plugin http-security-plugin secrets-plugin
pnpm run test:deno-lane
pnpm run check:docs
pnpm run release:publish --dry-run
pnpm run release:verify 0.14.0
git merge origin/develop     # first: the CLI lanes' latest work
setu-suite-queue pnpm run ci:local --shard cli   # CLI scaffold tests pass on this branch (§0.1)
```

Suites run one at a time through `setu-suite-queue`. The committed-tree security audit (§10) runs
after code review, in a fresh context.

## 8. Risks & mitigations

- A reader of the signed payload learns its value → documented: values are signed, not encrypted;
  account flows carry only the user id; bindings are never carried.
- An application whose session stamp ignores the password → reset throws
  `AccountFlowConfigurationError` on the first reset rather than leaving sessions alive silently.
- A change to a default or behaviour slipping in → §0.1; the CLI shard and the existing suites of
  the four packages run unchanged on this branch (§7).
- A lost `SETU_CREDENTIALS_KEY` → README: the key is the only copy; keep it in the deployment's
  secret store.

## 9. Out of scope

- Lockout, password strength and issued API tokens (recipes); impersonation and session listing
  (M124).
- A `setu credentials` CLI command (proposed follow-up in the `cli` lane).
- Revoking already-issued access JWTs on reset.

## 10. Design security review

### 10.1 Reviewed flows

1. A purpose token is signed, mailed as a link, and redeemed by whoever holds the link.
2. A signed URL is handed out and replayed against a route behind `requireSignedUrl`.
3. A sign-in chooses the cookie lifetime; a sign-out and a reset end sessions.
4. A credentials file is decrypted at start with a key from the environment.

### 10.2 Assets and attackers

| Asset                      | Attacker                               | Capability                                              |
| -------------------------- | -------------------------------------- | ------------------------------------------------------- |
| An account's password      | Anyone who can submit an email address | Requests resets, probes for registered emails           |
| A purpose token            | A link holder, a mailbox reader        | Replays it, presents it as a Bearer token, alters it    |
| A signed route             | Any client                             | Alters path, query or `signature`, replays after expiry |
| Sessions after a reset     | The holder of a stolen cookie          | Keeps using it                                          |
| Credentials file contents  | A repository or image reader           | Reads and alters the file                               |
| Secrets in errors and logs | Anyone reading logs                    | Reads messages                                          |

### 10.3 Obligations on the implementation audit

- **OA1–OA4:** a value for one purpose or binding never verifies for another; no `sv1.` token and no
  account-flow token passes `requireAuth`; expiry follows the injected clock; size bounds refuse
  before crypto.
- **OB1–OB4:** an unknown and a known email give the same response; a second redemption is refused;
  a reset ends the user's sessions and refresh families; a stamp that does not change fails loudly.
- **OC1–OC2:** every part of a signed URL outside `signature` is covered; an expired or altered URL
  is 403 and the handler does not run.
- **OD1–OD2:** a `browser` session cookie carries no `Max-Age`; markers outlive the longest
  lifetime.
- **OF1–OF2:** a wrong key or altered file refuses with no value in the message; no plaintext is
  written anywhere.
- **Added by review rounds 1–3 (§3.14, §3.15 and the round fixes):** OB5 — of two concurrent
  redemptions of one reset token, exactly one resets (conditional `setPasswordHash`); OC3 — no
  signed URL leaves its host: an origin-bound URL on another origin, a `/\\host` target and a
  relative path whose `..` segments normalise to `//host` are all refused; OC4 — a link signed for
  one tenant, or for none, fails for any other tenant through `requireSignedUrl()`, and a malformed
  tenant id answers 403, not 500; OD3 — `clear()` forgets a chosen remember-me lifetime; OB6 — a
  detached delivery failure logs only its stage, never error text; OC5 — a link signed for one HTTP
  method fails for any other (`HEAD` reads as `GET`), §3.16.
- Canaries: plant a password hash, a signing secret, a credentials value and an email; prove their
  absence from logs, errors, tokens and mail bodies (the link aside).

## 11. CLI follow-ups — scope lift (maintainer, 2026-12-08)

The maintainer lifted §0.1's "no file under `packages/cli` changes" for four pieces only, relayed
through the coordinating session on 2026-12-08: "complete the remaining parts but not push anything.
And use the local llm with opencode CLI to complete it." Every other §0.1 rule stands. The pieces go
in their own commits. M143e (`feat/m143e-add-wiring`) rewrites `commands/add.ts`,
`templates/project-files.ts` and their tests, so pieces that touch them wait for it (D24).

1. `setu credentials init` — a new key and an empty sealed file (D19–D21). Approved.
2. The agent-brief auth row names `SIGNED_VALUES` and `ACCOUNT_FLOWS`
   (`packages/cli/src/agents/package-data.ts`). Done in `d58a0bee2`; no decision.
3. `trustedProxies` matches IPv6 CIDR ranges, with the full-stack template text
   (`full-stack.ts:252`, `:330`, `:342`), the `http-security-plugin` README and the JSDoc — D12
   option C, revisited as D25. Approved (option A).
4. Scaffold wiring: `SIGNING_SECRET` in the generated dotenv file and `setu add` choices for
   `signedValues`, `accounts` and `rememberMaxAge` (D22–D24). Approved; waits for M143e (D24).

**Answers (maintainer, 2026-12-08, relayed):** "Keep init only, extend setu's address normalizer".
D19 A; D20 changed to `init` only — it writes a new key and an empty sealed file and refuses an
existing file; no `edit`, `set` or `show`, because existing tools (SOPS, dotenvx) edit encrypted
files and the README's script stays the way to change values; D21 A, with the dotenv write waiting
for M143e (until then `init` prints the key once); D22, D23, D24 A; D25 A through the existing
`normalizeIp`/`parseIpLiteral` normalizer, no new library. The tables below record the options as
they were put.

### 11.1 D19 — where `setu credentials` gets the envelope code

| Option              | What it does                                                                                                                                | What frameworks do                                                                                                                                                                                                                                                                                              | Developer impact and way out                                                                                | Cost and effect                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| **A (recommended)** | `packages/cli` depends on `@setu-ts/secrets-plugin` (`workspace:^`) and calls `generateCredentialsKey`/`sealCredentials`/`openCredentials`. | Rails ships the editor in railties beside the reader ([credentials_command.rb](https://raw.githubusercontent.com/rails/rails/main/railties/lib/rails/commands/credentials/credentials_command.rb)); Laravel's `env:encrypt` is in the framework ([configuration](https://laravel.com/docs/12.x/configuration)). | CLI users get one more package (zero npm deps; cloud SDKs are optional peers). One envelope implementation. | Small; a `package.json` change, so `release:verify` runs. |
| B                   | Load `@setu-ts/secrets-plugin` from the project's own `node_modules` at run time.                                                           | No analogue found.                                                                                                                                                                                                                                                                                              | Works only where the project installed it; Deno's `nodeModulesDir` and workspaces make resolution fragile.  | Medium; version always matches the app.                   |
| C                   | Re-implement the envelope inside the CLI.                                                                                                   | No analogue found.                                                                                                                                                                                                                                                                                              | Two implementations of one format can drift (the "one capability, one implementation" rule).                | Small; a second copy to keep in step.                     |

**Why A:** one envelope implementation, released in lockstep with the CLI.

### 11.2 D20 — the commands

| Option              | What it does                                                                                                                                                                                                                                                                                                                                                   | What frameworks do                                                                                                                                                                                                                                            | Developer impact and way out                                                              | Cost and effect                               |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------- |
| **A (recommended)** | `setu credentials init` (new key, empty file; refuses an existing file), `edit` (decrypt to an owner-only temp file, open `$VISUAL`/`$EDITOR`, re-seal only a valid object of strings, delete the temp file in every path), `set <NAME>` (value from stdin, no file on disk), `show` (names only). `--file` (default `config/credentials.json`), `--key-name`. | Rails `credentials:edit` and `credentials:show` ([source](https://raw.githubusercontent.com/rails/rails/main/railties/lib/rails/commands/credentials/credentials_command.rb)); dotenvx `set KEY value`, no editor ([set](https://dotenvx.com/docs/cli/set/)). | People get the Rails flow; agents and CI get `set` without an editor or a plaintext file. | Medium; four subcommands and their tests.     |
| B                   | `init`, `edit` and `show` only.                                                                                                                                                                                                                                                                                                                                | Rails                                                                                                                                                                                                                                                         | An agent or CI script has no non-interactive way to add a value.                          | Small; agents fall back to the README script. |
| C                   | `init`, `set`, `unset` and `list`, no editor.                                                                                                                                                                                                                                                                                                                  | dotenvx                                                                                                                                                                                                                                                       | No way to review the whole file at once.                                                  | Small; no temp file.                          |

**Why A:** the editor flow people expect, plus a non-interactive `set` for agents, which this CLI
serves first.

### 11.3 D21 — where `init` puts the new key

| Option              | What it does                                                                                                                                                                                                                              | What frameworks do                                                                                                                                                                                                           | Developer impact and way out                                                                  | Cost and effect                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| **A (recommended)** | Writes `SETU_CREDENTIALS_KEY` into the project's gitignored, owner-only dotenv file (the file `setu add auth` writes `JWT_SECRET` into), or prints it once when the project has none (Workers: `.dev.vars`). Never into a committed file. | Rails writes `config/master.key` on first run ([security guide](https://guides.rubyonrails.org/security.html)); Laravel prints the key in the command output ([configuration](https://laravel.com/docs/12.x/configuration)). | `pnpm dev` opens the file at once; production still sets the variable in its secret store.    | Small; reuses the dotenv writer (D24 sequencing applies). |
| B                   | Print the key once and write nothing.                                                                                                                                                                                                     | Laravel                                                                                                                                                                                                                      | Every developer exports it by hand before `edit` or `dev`.                                    | Smallest.                                                 |
| C                   | A separate key file plus a `.gitignore` entry.                                                                                                                                                                                            | Rails `master.key`                                                                                                                                                                                                           | A second secret file to manage beside `.env`; the provider reads the environment, not a file. | Small; new loader needed.                                 |

**Why A:** the dotenv file already holds this project's other generated secrets, with the same
gitignore and file-mode guarantees.

### 11.4 D22 — when `SIGNING_SECRET` is generated

| Option              | What it does                                                                                                                                                           | What frameworks do                                                                                                                                                                                                                                                                    | Developer impact and way out                                                    | Cost and effect          |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------ |
| **A (recommended)** | Only when `setu add auth` configures `signedValues` (D23), beside `JWT_SECRET`, through the same dotenv writer; never equal to `JWT_SECRET` (the plugin refuses that). | Rails generates `tmp/local_secret.txt` in development when no `secret_key_base` exists ([application.rb](https://raw.githubusercontent.com/rails/rails/main/railties/lib/rails/application.rb)); Laravel keeps `APP_KEY` in `.env` (key generation at project creation not verified). | Projects that never sign anything get no unused variable.                       | Small.                   |
| B                   | In every new project's dotenv file.                                                                                                                                    | Rails, Laravel (not verified)                                                                                                                                                                                                                                                         | A variable nothing reads (the dead-symbol rule).                                | Small.                   |
| C                   | Never; the README tells you to add it.                                                                                                                                 | No analogue found.                                                                                                                                                                                                                                                                    | The generated registration throws at start until the developer adds the secret. | None; a broken scaffold. |

**Why A:** generated only where the generated code reads it.

### 11.5 D23 — the `setu add` choices

| Option              | What it does                                                                                                                                                                                                                                                                                                                                 | What frameworks do                                                                                                                                                         | Developer impact and way out                                                             | Cost and effect                                                           |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| **A (recommended)** | `setu add auth --signed-values` adds `signedValues: {}` and `SIGNING_SECRET`; `setu add session --remember <seconds>` adds `rememberMaxAge`; both also offered by the interactive prompt (M140d). `accounts` is not generated: the command prints the `AccountDirectory` recipe link, because the directory is the application's user table. | Laravel's starter kits generate reset routes and pages over the app's `users` table ([starter kits](https://laravel.com/docs/12.x/starter-kits)) (not verified in detail). | Two flags that produce code that starts; accounts stay a recipe until the app has users. | Medium; flags, prompts, tests on top of M143e's `add.ts`.                 |
| B                   | Also `--accounts`, writing a stub `AccountDirectory` that throws "implement me".                                                                                                                                                                                                                                                             | Laravel starter kits                                                                                                                                                       | A generated project with a stub that fails at the first reset request.                   | Large; a stub against the "framework fails closed, app owns remedy" rule. |
| C                   | No generator; README recipes only.                                                                                                                                                                                                                                                                                                           | No analogue found.                                                                                                                                                         | Hand-edit `setu.config.ts` for each option.                                              | None.                                                                     |

**Why A:** generates only code that runs as written; the user table is the application's.

### 11.6 D24 — sequencing against M143e

| Option              | What it does                                                                                                                                                                                                                                                                                                                       | What frameworks do                      | Developer impact and way out                                                                 | Cost and effect              |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------- |
| **A (recommended)** | Pieces 1–3 now (they touch `cli.ts`, a new `commands/credentials.ts`, `templates/full-stack.ts`, `agents/package-data.ts` — none in M143e's diff; their docs in `docs/cli.md` and `packages/cli/README.md` are, so those merge as text). Piece 4 and D21's dotenv write start after M143e merges and this branch merges `develop`. | No analogue found (repository process). | One more `develop` merge here; no conflict resolution against a 2,000-line `add.ts` rewrite. | Small; M147 waits for M143e. |
| B                   | Build piece 4 now and resolve the conflicts at merge.                                                                                                                                                                                                                                                                              | No analogue found.                      | A conflicting rewrite of `add.ts` merged twice; review on both sides.                        | Large; high conflict risk.   |
| C                   | Move piece 4 to its own milestone after M143e.                                                                                                                                                                                                                                                                                     | No analogue found.                      | M147 merges sooner; the wiring lands separately.                                             | Small; splits the milestone. |

**Why A:** builds everything in this milestone without colliding with M143e's rewrite.

### 11.7 D25 — `trustedProxies` IPv6 ranges (D12 revisited)

Context: `compileTrustedProxy` (`ip-security-middleware.ts:154`–`:200`) treats an IPv6 CIDR as a
literal that matches nothing; the generated full-stack README and `.env` description say so
(`full-stack.ts:252`, `:330`–`:332`, `:342`). Changing it changes what an existing configuration
trusts.

| Option              | What it does                                                                                                                                                                                     | What frameworks do                                                                                                                                                                                                                                                                                                                                                                                                        | Developer impact and way out                                                                              | Cost and effect                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| **A (recommended)** | An IPv6 CIDR matches its range (through the existing `normalizeIp`/`parseIpLiteral` normalizer; IPv4-mapped addresses compare as IPv4); the template text, README and JSDoc say IPv6 CIDRs work. | proxy-addr accepts `fe80::/10` ([README](https://github.com/jshttp/proxy-addr)); Rails trusts `fc00::/7` and `fe80::/10` by default ([remote_ip.rb](https://raw.githubusercontent.com/rails/rails/main/actionpack/lib/action_dispatch/middleware/remote_ip.rb)); ASP.NET `KnownNetworks` takes CIDRs ([proxy docs](https://learn.microsoft.com/en-us/aspnet/core/host-and-deploy/proxy-load-balancer)) (IPv6 not stated). | An app that listed an IPv6 CIDR now trusts that range, which is what it wrote; way out: remove the entry. | Medium; matcher, tests, generated text. |
| B                   | Refuse an IPv6 CIDR at construction.                                                                                                                                                             | No analogue found.                                                                                                                                                                                                                                                                                                                                                                                                        | An app with one fails to start until it lists single addresses.                                           | Small; fails closed, no IPv6 ranges.    |
| C                   | No change (D12 as approved).                                                                                                                                                                     | No analogue found.                                                                                                                                                                                                                                                                                                                                                                                                        | IPv6 load balancers with changing addresses cannot be listed.                                             | None.                                   |

**Why A:** the documented configuration finally does what it says, as in every surveyed framework.

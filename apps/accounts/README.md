# accounts

Password sign-in with a remember box, password reset and email verification links that open real
pages, signed file links, rotating refresh tokens, mail suppression and lifecycle events, and an
authentication audit trail with keyed integrity. Every backend is in memory, a local file (the
credentials envelope) or the log provider, so the example runs anywhere with no external service.

```bash
npx @setu-ts/cli new my-accounts --example accounts
cd my-accounts
npm install
npm run setup   # creates config/credentials.json and .env, once
npm start       # serves on http://localhost:3000/
npm run smoke   # drives the routes in process; prints no links
```

| File                                          | What it holds                                                      |
| --------------------------------------------- | ------------------------------------------------------------------ |
| `setu.config.ts`                              | The composition and the app's own registered services              |
| `scripts/setup.ts`                            | Creates the sealed credentials file and its key in `.env`          |
| `src/modules/accounts/accounts.controller.ts` | Sign-up, sign-in, forgot/reset, verify, `/accounts/me`, `/token`   |
| `src/modules/accounts/accounts.pages.ts`      | The HTML the mailed verification and reset links open              |
| `src/modules/accounts/accounts.service.ts`    | The in-memory account directory and the password verifier          |
| `src/modules/files/files.controller.ts`       | `POST /files/:id/link` and the guarded `GET`/`DELETE /files/:id`   |
| `src/modules/audit/audit.controller.ts`       | `GET /audit/verify`                                                |
| `src/audit/verify.ts`                         | The read-back verification, with the key from the credentials file |
| `src/audit/audit-key.plugin.ts`               | Fills the audit signing key from the credentials file at start     |
| `src/audit/client.ts`                         | The audit plugin's client over this app's memory database          |
| `src/mail/suppression.interceptor.ts`         | The suppression interceptor and the mail-events logging plugin     |
| `smoke.ts`                                    | The example end to end over its routes, in process                 |

## Credentials

`JWT_SECRET`, `SIGNING_SECRET`, `SESSION_SECRET` and `AUDIT_INTEGRITY_KEY` come from an encrypted
credentials file, not from plain environment variables:
`SecretsPlugin({ provider: 'credentials-file' })` decrypts `config/credentials.json` at start with
the key in `SETU_CREDENTIALS_KEY`.

`npm run setup` creates both when the envelope does not exist yet: it generates a key, appends it to
`.env` as `SETU_CREDENTIALS_KEY`, and seals four freshly generated, different random secrets into
`config/credentials.json`. Run it again and it changes nothing; it never overwrites an existing file
or key line. Both files are ignored by git, and the key belongs in your deployment's secret store,
never in the repository.

## Mailed links

The links the app mails point at `APP_URL` (`http://localhost:3000` by default):
`GET /verify-email?token=…` verifies the address and `GET /reset-password?token=…` shows a form that
posts the token and the new password back to `POST /accounts/reset-password`. The reset form is a
plain urlencoded post: the example configures no CSRF middleware, and the reset token itself is the
capability the form carries, so it needs no session.

The log provider records only from/to/subject, so the console never shows a link. The smoke reads
the messages from the provider in process; when embedding the app, pass `mailSink`
(`AccountsAppOptions`) to receive each message with its text.

## What each route shows

| Route                            | What it shows                                                                                                  |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `POST /accounts/sign-up`         | Hashes the password with `PasswordHasher`, stores the account, mails a verification link                       |
| `POST /accounts/sign-in`         | `verifyCredentials` → `IAuthSessionService.signIn`; `remember: true` sets `Max-Age`, `false` sets none         |
| `POST /accounts/forgot-password` | Always `202`, whether or not the address names an account; the reset mail is delivered after the answer        |
| `GET /reset-password`            | The form the reset link opens                                                                                  |
| `POST /accounts/reset-password`  | JSON or the form post: `reset` once; a replay, a short password or an altered token answers `invalid` or `400` |
| `GET /verify-email`              | The page a verification link opens: `verified` once, `already-verified` after                                  |
| `GET /accounts/me`               | `requireAuth()`: the signed-in profile                                                                         |
| `POST /token`                    | Exchanges email and password for an access + refresh pair                                                      |
| `POST /token/refresh`            | Rotates the pair; a password reset changes the session stamp and revokes the whole family with `401`           |
| `POST /files/:id/link`           | Signed in, mints a 10-minute signed URL for `GET /files/:id`                                                   |
| `GET /files/:id`                 | `requireSignedUrl()`: 200 with a valid link, 403 for an altered, unsigned, expired or wrong-method one         |
| `DELETE /files/:id`              | The same guard; a link signed for GET cannot reach it                                                          |
| `GET /audit/verify`              | Signed in: `verifyAuditEntries` over every stored audit row: `valid`, or each failure with its reason          |

Accounts and refresh tokens live in memory, so a restart starts over. Sign-up answers `409` for an
existing address, unlike forgot-password: it is a direct API call with an actionable conflict, and
the password is hashed before the check so the answer costs the same either way.

## Mail policy

`MailPlugin` uses the zero-dependency `log` provider, a `sink` the smoke reads, and one interceptor:
mail to `blocked@example.com` is cancelled before it reaches the provider, whether the address is in
`to`, `cc` or `bcc`. A separate plugin subscribes to `CAPABILITIES.MAIL_EVENTS` and logs `sending`,
`sent`, `cancelled` (and `failed`), so the lifecycle is visible without any mail leaving the
process.

## Audit integrity

`AuditPlugin` records every authentication event (`record: { authentication: true }`) into the
memory database, signing each entry with an HMAC-SHA-256 under `AUDIT_INTEGRITY_KEY` from the
credentials file. Because the audit option is validated while the app is composed, before the file
is decrypted, a small plugin fills the key from the secrets capability at start and refuses to start
without it. `GET /audit/verify` reads the rows back through `DatabaseAuditStorage` and checks them
with `verifyAuditEntries`: an untouched trail is `valid: true`, and one edited row reports
`mac-mismatch`. This detects edits, not deletions.

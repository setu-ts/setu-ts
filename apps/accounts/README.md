# accounts

Password sign-in with a remember box, password reset and email verification, signed file links,
rotating refresh tokens, mail suppression and lifecycle events, and an authentication audit trail
with keyed integrity. Every backend is in memory or the log provider, so the example runs anywhere
with no external service.

```bash
npx @setu-ts/cli new my-accounts --example accounts
cd my-accounts
npm install
npm run smoke   # drives every feature over HTTP; prints no links
npm start       # serves on http://localhost:3000/ (needs config/credentials.json, below)
```

| File                                          | What it holds                                                    |
| --------------------------------------------- | ---------------------------------------------------------------- |
| `setu.config.ts`                              | The composition and the app's own registered services            |
| `config/credentials.json`                     | A sealed demo credentials envelope (its key is not committed)    |
| `src/modules/accounts/accounts.controller.ts` | Sign-up, sign-in, forgot/reset, verify, `/accounts/me`, `/token` |
| `src/modules/accounts/accounts.service.ts`    | The in-memory account directory and the session stamp            |
| `src/modules/files/files.controller.ts`       | `POST /files/:id/link` and the guarded `GET`/`DELETE /files/:id` |
| `src/modules/audit/audit.controller.ts`       | `GET /audit/verify`                                              |
| `src/audit/verify.ts`                         | The integrity keys and the read-back verification                |
| `src/audit/client.ts`                         | The audit plugin's client over this app's memory database        |
| `src/mail/suppression.interceptor.ts`         | The suppression interceptor and the mail-events logging plugin   |
| `smoke.ts`                                    | The example end to end over HTTP                                 |

## Credentials

`JWT_SECRET`, `SIGNING_SECRET` and `SESSION_SECRET` come from an encrypted credentials file, not
from plain environment variables: `SecretsPlugin({ provider: 'credentials-file' })` decrypts
`config/credentials.json` at start with the key in `SETU_CREDENTIALS_KEY`.

The committed file is a demo envelope sealed with a key that is not in the repository, so it cannot
be opened as shipped. Create your own:

```bash
# In a copy of the example: remove the demo file first, since init never overwrites.
rm config/credentials.json
setu credentials init
```

`setu credentials init` writes an empty sealed envelope and puts the new key in `.env` as
`SETU_CREDENTIALS_KEY`. Fill the envelope with the three secrets using the editing script in the
`@setu-ts/secrets-plugin` README ("Encrypted credentials file"), which reads the key from the
environment, then export the key before starting:

```bash
node --env-file=.env edit-credentials.ts   # your copy of that script
export SETU_CREDENTIALS_KEY="$(grep SETU_CREDENTIALS_KEY .env | cut -d= -f2-)"
pnpm start
```

Each secret is at least 32 bytes. The smoke check seals its own file into a temporary directory and
never reads the committed one.

## What each route shows

| Route                            | What it shows                                                                                             |
| -------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `POST /accounts/sign-up`         | Hashes the password with `PasswordHasher`, stores the account, mails a verification link                  |
| `POST /accounts/sign-in`         | `verifyCredentials` → `IAuthSessionService.signIn`; `remember: true` sets `Max-Age`, `false` sets none    |
| `POST /accounts/forgot-password` | Always `202`, whether or not the address names an account; the reset mail is delivered after the answer   |
| `POST /accounts/reset-password`  | `reset` once; a replay or an altered token answers `invalid`; the old session is anonymous afterwards     |
| `POST /accounts/verify-email`    | `verified` once, then `already-verified` for the same link                                                |
| `GET /accounts/me`               | `requireAuth()`: the signed-in profile                                                                    |
| `POST /token`                    | Exchanges email and password for an access + refresh pair                                                 |
| `POST /token/refresh`            | Rotates the pair; a password reset changes the session stamp and revokes the whole family with `401`      |
| `POST /files/:id/link`           | Signed in, mints a 10-minute signed URL for `GET /files/:id`                                              |
| `GET /files/:id`                 | `requireSignedUrl()`: 200 with a valid link, 403 for an altered, unsigned, expired or wrong-method one    |
| `DELETE /files/:id`              | The same guard; a link signed for GET cannot reach it                                                     |
| `GET /audit/verify`              | `verifyAuditEntries` over every stored authentication audit row: `valid`, or each failure with its reason |

## Mail policy

`MailPlugin` is configured with the zero-dependency `log` provider, a `sink` the smoke check reads,
and one interceptor: mail to `blocked@example.com` is cancelled before it reaches the provider. A
separate plugin subscribes to `CAPABILITIES.MAIL_EVENTS` and logs `sending`, `sent`, `cancelled`
(and `failed`), so the lifecycle is visible without any mail leaving the process.

## Audit integrity

`AuditPlugin` records every authentication event (`record: { authentication: true }`) into the
memory database, signing each entry with an HMAC-SHA-256 under the demo keys in
`src/audit/verify.ts`. `GET /audit/verify` reads the rows back through `DatabaseAuditStorage` and
checks them with `verifyAuditEntries`: an untouched trail is `valid: true`, and one edited row
reports `mac-mismatch`. This detects edits, not deletions.

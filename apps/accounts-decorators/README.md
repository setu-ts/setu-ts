# accounts-decorators

The class-based twin of the [`accounts` example](../../docs/examples.md#accounts): the same password
sign-in with a remember box, reset and verification mail, signed file links, rotating refresh
tokens, mail suppression and an authentication audit trail, written with the decorator style. The
smoke is the original's — `smoke.ts` is byte-identical, so every assertion runs unchanged against
the decorated app.

What the decorators express:

- `src/modules/accounts/accounts.controller.ts` — the account routes: `@Controller('/accounts')`
  with `@ValidateBody` schemas (`@ValidateBody(ResetPasswordBody, { forms: true })` on the reset
  route, which the mailed form posts urlencoded), `@UseMiddleware(ACCOUNTS_RATE_LIMIT)` on the four
  password routes — the limiter `setu.config.ts` registers under that token — and
  `@UseGuards(requireAuth())` on `GET /me`. `@Controller('/token')` carries the token pair and its
  rotation; a root-bound controller carries the two pages the mailed links open, behind
  `@ValidateQuery(LinkQuery)`.
- `src/modules/files/files.controller.ts` — the guarded file routes: `@UseGuards(requireAuth())` on
  the mint and `@UseGuards(requireSignedUrl())` on the download and the delete, each with
  `@ValidateParams(FileParams)`. A decorated route runs its guards before validation, while the
  original lists the id validator first, so a request that fails both (signed out, with a malformed
  id) gets the guard's `401`/`403` here and the validator's `400` there.
- `src/modules/audit/audit.controller.ts` — `GET /audit/verify` behind `@UseGuards(requireAuth())`,
  serving the unchanged `src/audit/verify.ts` check.

The decorated controllers are registered through `DecoratorPlugin({ modules: [...MODULES] })` in
`setu.config.ts`. The services the constructors inject — the account directory, the password hasher,
the refresh-token service and the framework capabilities — are the same instances the original
composition registers; the pure logic files (`src/audit/`, `src/mail/`, the schemas, pages, tokens
and store) are the original's, unchanged.

Run from the repository root after installing dependencies:

```bash
pnpm --dir apps/accounts-decorators run setup   # once: seals config/credentials.json and writes the key to .env
pnpm --dir apps/accounts-decorators run start   # serves on http://localhost:3000/
pnpm --dir apps/accounts-decorators run smoke   # drives the routes in process; prints no links
```

Read the [example deep dive](../../docs/examples.md#accounts) for the concept and source
walkthrough; this folder shows the same app in the class-based style.

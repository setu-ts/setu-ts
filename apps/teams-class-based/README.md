# Setu-TS team management example, class-based

A workspace (tenant) with members, roles and invitations: the recipe for team management on top of
Setu-TS's scoped RBAC, written in the **class-based style** (decorators + DI). This app is the
class-based twin of the function-style `teams` example: the SAME routes, the SAME rules, the SAME
tests — one suite (`test/` is copied verbatim) proves both apps behave the same.

**The framework ships no team management** — every rule in this example (who may grant what, who may
remove whom, how an invitation token becomes single-use) is application code in `src/modules/`,
`src/shared/access/` and `src/audit/` that you own and change.

## How it is put together

`setu.config.ts` composes the framework unchanged — the same plugins as the `teams` example plus
`DiPlugin()` and `DecoratorPlugin({ modules })`:

- `MultiTenancyPlugin({ resolver: 'header' })` — the workspace IS the request tenant, named by
  `x-tenant-id`. `POST /workspaces` is the one excluded route: the bootstrap path names the new
  workspace in its body.
- `AuthPlugin({ jwt, signedValues, rbac, scopedRbac })` — users sign in with JWTs; the role
  catalogue lives in `src/modules/catalogue.ts` (both the plugin and the escalation check read it);
  grants and per-workspace custom roles are read from the same database the app writes through
  `createDatabaseGrantSource` / `createDatabaseRoleSource`. `timing` stays at its `'request'`
  default, so a revoked grant stops working on the next request.
- `MailPlugin({ provider: 'log' })` — the invitation link is mailed as text. Tests and the smoke
  pass an interceptor through `createApp(options)` to capture the link without a mailbox.
- `AuditPlugin({ storage: 'database', record: { dataChanges: { entities: …, before: true, attribute } }, integrity: { keys } })`
  — every write to a grant, a custom-role row or an invitation is recorded with its before state,
  inside the write's own transaction, **attributed to its actor** (`attribute` — the signed-in
  principal plus `metadata.workspace` (none on the `POST /workspaces` bootstrap) and `requestId`;
  the framework records no `userId` on its own, so this is an application choice). Every 403/409 a
  service refuses with inside a workspace (escalation, owner rules, an address-mismatched accept,
  and each named refusal inside the fence: authority, last owner, duplicate invitation, existing
  member, invitation not pending, role taken or in use, stale state) writes ONE `result: 'failure'`
  entry (its `role` is the role the operation was about — on a leave, the leaver's own; `'owner'`
  for an owner rule or the last owner; a revoke's entry carries no `role`) **as its own write**
  (`src/shared/access/refusals.ts`), so a rolled-back change still leaves the refusal; a failure to
  write it never changes the response, and a failure that is NOT a refusal — a database outage, a
  bug — propagates unchanged and leaves no entry. Every entry is HMAC-stamped with `TEAMS_AUDIT_KEY`
  (≥ 32 bytes — the audit plugin refuses an unset or short key while `createApp()` composes, before
  any config validation); `verifyAuditEntries` detects edited or forged rows — not deleted ones
  (append-only storage for that). `GET /audit` (owner-only) reads the trail back. The scan is per
  workspace: every watched row's id carries its workspace prefix, so the view scans THIS workspace's
  changes and refusal entries separately (the most recent 1 000 rows of each) and shows at most 200
  of each, merged newest first — a flood of refused requests cannot push a change out, and another
  workspace's writes never enter either scan; the trail itself keeps everything, and the view does
  not page (older entries are read from the audit table, or you add a cursor). The
  `[workspace:, workspace;)` id window relies on code-point ordering, so on a real database the
  column carrying the ids MUST use a binary collation (`COLLATE "C"` in PostgreSQL, a `_bin`
  collation in MySQL) — a locale collation would make the range empty (nothing leaks either way; the
  rows are also filtered to the workspace after the scan). All of the audit behaviour — attribution
  fields, refusal recording, the signing key — lives in application files you own and can change.

## The rules, and where they live

The rules are the SAME as the `teams` example's (its README has the full table); here they live in
`@Injectable` service classes:

| Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Where                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Membership is a `RoleGrant` row; the scoped RBAC grant source reads the same rows the members routes list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `src/modules/entities.ts`                        |
| `owner`, `admin`, `member`, `viewer`, and the permission catalogue — no `*`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `src/modules/catalogue.ts`                       |
| Nobody grants a role whose permissions they do not hold (`EscalationService.assertCanGrant`), on invite, role change, remove, and custom-role create/edit — the edit checks the CURRENT definition as well as the new one (stripping is granting in reverse); a grant whose role no longer exists is removable without it (nothing left to cover, `members:manage` is the whole requirement)                                                                                                                                                                                                                                                                            | `src/shared/access/escalation.ts`                |
| Only an owner invites as owner, grants owner, demotes or removes an owner (`EscalationService.assertOwner` — a role check, not a permission check)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `src/shared/access/escalation.ts`                |
| The last owner cannot leave, be removed or be demoted (`409`); several owners are allowed — transfer is promote-then-leave                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `src/modules/members/members.service.ts`         |
| Every write to a grant, an invitation or a custom-role row commits inside the owner fence (`OwnerFenceService`; exceptions: the bootstrap and the compensating revoke after a failed sign/mail): the workspace `version` is read ON ENTRY (`beginOwnerChange`, before the decision reads), the `can()` checks run before the fence (they need the request context), and the fence re-reads every fact the decision rests on — the actor's grant and what it still grants (`assertActorStillAuthorised`, the authority re-decided from the rows, `403`), the target's grant and role, both role definitions, the owner count, the pending rows — refusing when any moved | `src/shared/access/workspace.ts`                 |
| An invitation token is signed bound to `<id>:<status>`; accepting or revoking moves the status, so the same link never verifies twice. Expired → `410`, invalid → `400` — with the problem named at the start of `detail` and no token text in a response; the only log line holding it is `main.ts` printing the mailed link for local use, unless a mail provider or interceptor puts the letter into the error a failed send logs                                                                                                                                                                                                                                    | `src/modules/invitations/invitations.service.ts` |
| Only the invited email address can accept an invitation (`403` otherwise); the membership, role-exists and pending checks re-run inside the fence transaction, so concurrent accepts write one grant (`409`)                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `src/modules/invitations/invitations.service.ts` |
| An invite whose inviter is removed or demoted mid-flight refuses with `403` or `409` — `403` when the change commits before the fence reads the version (the authority re-decided from the rows), `409` when it commits after (the version moved) — so a member who loses standing leaves no working link behind; a signing or mailing failure revokes the row (when the revoke write succeeds), so inviting again works                                                                                                                                                                                                                                                | `src/modules/invitations/invitations.service.ts` |
| Removing or re-rolling a member — or editing a custom role to REMOVE a permission its holders hold — revokes the pending invitations they sent, in the same transaction (`GrantsService.revokePendingInvitationsSentBy`)                                                                                                                                                                                                                                                                                                                                                                                                                                                | `src/shared/access/grants.ts`                    |
| A custom role's name matches `^[a-z][a-z0-9-]{0,39}$`, never shadows a catalogue role (the grant resolver would drop it), and carries 1–50 catalogue permissions (the bound is in `roles.schemas.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `src/modules/roles/roles.service.ts`             |
| A role still assigned, or named by an UNEXPIRED pending invitation (an expired one never blocks), cannot be deleted (`409`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `src/modules/roles/roles.service.ts`             |

### The owner fence, and `updateWhere`

`src/shared/access/workspace.ts` documents this in full: the memory adapter's transaction data
sources do not implement `updateWhere`, and two of its default transactions do not conflict (shared
slots; the second commit overwrites the first). The fence therefore expresses that conditional
version bump with the primitives the adapter does provide: the version read by `beginOwnerChange`
(on entry, before the decision reads) checked inside a transaction opened at `serializable`
isolation by `commitOwnerChange` — which the memory adapter runs one at a time, and a real database
honours as its own isolation level. Every decisive read is re-made inside the transaction body, so
the fence's guarantee does not rest on the version alone. Two writes sit outside the fence: the
bootstrap (its precondition cannot hold before the workspace row exists), and the compensating
revoke after a failed signing or mail send.

## Configuration

| Variable           | Meaning                                                                                                                                                                                                                                                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `JWT_SECRET`       | The HS256 signing key, at least 32 bytes. AuthPlugin reads it from configuration, then the environment.                                                                                                                                                                     |
| `SIGNING_SECRET`   | The signed-values key, at least 32 bytes, different from `JWT_SECRET`.                                                                                                                                                                                                      |
| `TEAMS_INVITE_TTL` | How long an invitation token lives (default `48h`): a bare integer number of seconds or a number with an `s`/`m`/`h`/`d` unit, greater than 0 and at most 400 days — the same rule the signed-values service enforces, validated at startup.                                |
| `TEAMS_PUBLIC_URL` | The origin invitation links point at (default `http://localhost:3000`).                                                                                                                                                                                                     |
| `TEAMS_AUDIT_KEY`  | The HMAC key the audit trail is stamped with: at least 32 bytes; the audit plugin refuses an unset or short key while `createApp()` composes, before any config validation. A development value ships in `.env.example`; a deployment injects its own and never commits it. |

Development values live in `.env.example` and in the smoke and test setup, which set their own; a
deployment injects its own.

## Routes

- `POST /workspaces` — bootstrap; the caller becomes the first owner
- `GET /members`, `PATCH /members/:userId`, `DELETE /members/:userId`, `POST /members/me/leave`
- `POST /invitations`, `GET /invitations`, `DELETE /invitations/:id`, `POST /invitations/accept`
- `GET /roles`, `POST /roles/:name`, `PUT /roles/:name`, `DELETE /roles/:name`
- `GET /projects`, `POST /projects` — the demo resource a role is checked against
- `GET /audit` — owner only

## Running it

A project made with `npx @setu-ts/cli new` is a standalone npm project:

```bash
npx @setu-ts/cli new my-teams --example teams-class-based
cd my-teams
npm install
cp .env.example .env   # development secrets; a deployment injects its own
npm run smoke          # the end-to-end pass over real HTTP
npm test               # the rule tests, positive and negative
npm start              # the server on :3000, seeding ada, bo and cy once
```

Inside this repository, run the same steps from the REPOSITORY ROOT (`pnpm --dir` sets the app's
working directory, so the app reads `apps/teams-class-based/.env`):

```sh
pnpm install
cp apps/teams-class-based/.env.example apps/teams-class-based/.env   # development secrets; a deployment injects its own
pnpm --dir apps/teams-class-based run smoke              # the end-to-end pass over real HTTP
pnpm --dir apps/teams-class-based run test               # the rule tests, positive and negative
pnpm --dir apps/teams-class-based run start              # the server on :3000, seeding ada, bo and cy once
```

The example has no sign-up route; `start` seeds three demo users (`ada`, `bo`, `cy` with
`ada@example.com`, `bo@example.com`, `cy@example.com`) the first time it runs on an empty database.
`scripts/token.ts` prints ONLY the token on stdout (the app's logs go to stderr); `npm run -s`
silences npm's banner so a command substitution captures the token alone (inside this repository,
use `pnpm --silent --dir apps/teams-class-based run token <user>` here and below):

```sh
TOKEN=$(npm run -s token ada)   # a one-hour JWT for ada
curl -s -X POST localhost:3000/workspaces \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"id":"acme","name":"Acme"}'
curl -s -X POST localhost:3000/invitations \
  -H "authorization: Bearer $TOKEN" -H 'x-tenant-id: acme' -H 'content-type: application/json' \
  -d '{"email":"bo@example.com","role":"viewer"}'
```

The accept link is printed by `main.ts` as a `[demo mail to …]` line: the log mail provider prints
only the envelope, so the demo entry point prints each letter's body (tests and `createApp` never
do). It carries `workspace=<id>` — the client sends that as `x-tenant-id` — plus the invitation id
and the token. A client URL-DECODES the link's `invitation` value before sending it (the link
percent-encodes the row id's `:`):

```sh
BO_TOKEN=$(npm run -s token bo)
curl -s -X POST localhost:3000/invitations/accept \
  -H "authorization: Bearer $BO_TOKEN" -H 'x-tenant-id: acme' -H 'content-type: application/json' \
  -d '{"invitationId":"acme:…","token":"sv1.…"}'
curl -s localhost:3000/members -H "authorization: Bearer $TOKEN" -H 'x-tenant-id: acme'
```

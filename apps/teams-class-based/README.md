# Setu-TS team management example, class-based

A workspace (tenant) with members, roles and invitations: the recipe for team management on top of
Setu-TS's scoped RBAC, written in the **class-based style** (decorators + DI). This app is the
class-based twin of [`../teams`](../teams/), the function-style example: the SAME routes, the SAME
rules, the SAME tests — one suite (`test/` is copied verbatim) proves both apps behave the same.

**The framework ships no team management** — every rule in this example (who may grant what, who may
remove whom, how an invitation token becomes single-use) is application code in `src/modules/` that
you own and change.

## How it is put together

`setu.config.ts` composes the framework unchanged — the same plugins as `../teams` plus `DiPlugin()`
and `DecoratorPlugin({ modules })`:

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
- `AuditPlugin({ storage: 'database', record: { dataChanges: …, before: true } })` — every write to
  a grant, a custom-role row or an invitation is recorded with its before state, inside the write's
  own transaction; `GET /audit` (owner-only) reads the trail back. The view is bounded: it scans the
  most recent 1 000 rows of the watched entities and shows at most 200, newest first — the most
  recent changes only; the trail itself keeps everything.
- `DiPlugin()` + `DecoratorPlugin({ modules })` — the DI container the decorated classes construct
  through, and the registration of every `@Controller`/`@Injectable` under `src/modules/`.

The decorators are TC39 standard decorators (no `experimentalDecorators`): `@Controller`,
`@Get`/`@Post`/`@Put`/`@Patch`/`@Delete`, `@ValidateBody`/`@ValidateParams`,
`@Params(Body(), Ctx())`/`@Params(Param('id'), Ctx())`, `@Injectable`/`@Inject`, `@HttpCode`,
`@ApiResponse` (which carries the same enforced response schema `../teams` passes as
`schema.response`), and the guards — `@UseGuards(requireAuth())` plus `@ScopedPermissions([...])` /
`@ScopedRoles(['owner'])`, the class form of `requireScopedPermission` / `requireScopedRole` (`401`
without a principal, `403` without the permission).

## The rules, and where they live

The rules are the SAME as `../teams` (its README has the full table); here they live in
`@Injectable` service classes:

| Rule                                                                                                                                                                                                                                                                                                                                           | Where                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Membership is a `RoleGrant` row; the scoped RBAC grant source reads the same rows the members routes list                                                                                                                                                                                                                                      | `src/modules/entities.ts`                        |
| `owner`, `admin`, `member`, `viewer`, and the permission catalogue — no `*`                                                                                                                                                                                                                                                                    | `src/modules/catalogue.ts`                       |
| Nobody grants a role whose permissions they do not hold (`EscalationService.assertCanGrant`), on invite, role change, remove, and custom-role create/edit — the last checks EVERY permission of the definition; a grant whose role no longer exists is removable without it (nothing left to cover, `members:manage` is the whole requirement) | `src/modules/access/escalation.ts`               |
| Only an owner invites as owner, grants owner, demotes or removes an owner (`EscalationService.assertOwner` — a role check, not a permission check)                                                                                                                                                                                             | `src/modules/access/escalation.ts`               |
| The last owner cannot leave, be removed or be demoted (`409`); several owners are allowed — transfer is promote-then-leave                                                                                                                                                                                                                     | `src/modules/members/members.service.ts`         |
| Every owner-count-changing write runs in one transaction that first checks the workspace's `version` (the owner fence, `OwnerFenceService.inOwnerChangeTransaction`)                                                                                                                                                                           | `src/modules/access/workspace.ts`                |
| An invitation token is signed bound to `<id>:<status>`; accepting or revoking moves the status, so the same link never verifies twice. Expired → `410`, invalid → `400` — with named problem types and no token text in a body or log                                                                                                          | `src/modules/invitations/invitations.service.ts` |
| Only the invited email address can accept an invitation (`403` otherwise); the membership, role-exists and pending checks re-run inside the fence transaction, so concurrent accepts write one grant (`409`)                                                                                                                                   | `src/modules/invitations/invitations.service.ts` |
| Removing or re-rolling a member revokes the pending invitations they sent, in the same transaction (D5, `GrantsService.revokePendingInvitationsSentBy`)                                                                                                                                                                                        | `src/modules/access/grants.ts`                   |
| A custom role's name matches `^[a-z][a-z0-9-]{0,39}$`, never shadows a catalogue role (the grant resolver would drop it), and carries 1–50 catalogue permissions                                                                                                                                                                               | `src/modules/roles/roles.service.ts`             |
| A role still assigned, or named by a pending invitation, cannot be deleted (`409`)                                                                                                                                                                                                                                                             | `src/modules/roles/roles.service.ts`             |

### The owner fence, and `updateWhere`

`src/modules/access/workspace.ts` documents this in full: the memory adapter's transaction data
sources do not implement `updateWhere`, and two of its default transactions do not conflict (shared
slots; the second commit overwrites the first). The fence therefore expresses the plan's conditional
version bump with the primitives the adapter does provide: the pre-read `version` checked inside a
transaction opened at `serializable` isolation — which the memory adapter runs one at a time, and a
real database honours as its own isolation level.

## Configuration

| Variable           | Meaning                                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------- |
| `JWT_SECRET`       | The HS256 signing key, at least 32 bytes. AuthPlugin reads it from configuration, then the environment. |
| `SIGNING_SECRET`   | The signed-values key, at least 32 bytes, different from `JWT_SECRET`.                                  |
| `TEAMS_INVITE_TTL` | How long an invitation token lives (default `48h`).                                                     |
| `TEAMS_PUBLIC_URL` | The origin invitation links point at (default `http://localhost:3000`).                                 |

Development values live in `.env.example` only; a deployment injects its own.

## Routes

- `POST /workspaces` — bootstrap; the caller becomes the first owner
- `GET /members`, `PATCH /members/:userId`, `DELETE /members/:userId`, `POST /members/me/leave`
- `POST /invitations`, `GET /invitations`, `DELETE /invitations/:id`, `POST /invitations/accept`
- `GET /roles`, `POST /roles/:name`, `PUT /roles/:name`, `DELETE /roles/:name`
- `GET /projects`, `POST /projects` — the demo resource a role is checked against
- `GET /audit` — owner only

## Running it

```sh
pnpm install
pnpm --dir apps/teams-class-based run smoke   # the end-to-end pass over real HTTP
pnpm --dir apps/teams-class-based run test    # the rule tests, positive and negative
pnpm --dir apps/teams-class-based run start   # the server on :3000
```

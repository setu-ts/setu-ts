# Team management: members, invitations and roles

A workspace with members, invitations, roles and an audit trail is **application code**, not a
framework feature. Scoped RBAC decides what a principal **holds** — "does this principal carry this
permission in this tenant" (see [Scoped Roles](./authorization.md#scoped-roles)); who may change a
grant is a business rule, and business rules live in the application. This page walks one complete
recipe, the [`teams`](../apps/teams) example. **Every rule below is application code you own and can
change** — a file under `apps/teams/src/` (`modules/`, `shared/access/`, `audit/`) you can read,
change or delete without touching a package; the class-based twin
[`teams-class-based`](../apps/teams-class-based) behaves identically.

## The model

The workspace **is** the request tenant: `MultiTenancyPlugin({ resolver: 'header' })` reads
`x-tenant-id`, and the scope of every role is `{ type: 'tenant', id }`. Users sign in with JWTs.
Five entities carry the whole feature:

- `RoleGrant` — one row per member per workspace (`subject`, `role`, `scopeType`, `scopeId`). The
  membership **is** the grant row; `createDatabaseGrantSource` reads these same rows for
  authorization, so a role change takes effect on the next request.
- `TenantRole` — one row per permission of a custom role the workspace defines, read by
  `createDatabaseRoleSource`.
- `Invitation` — `email`, `role`, `status` (`pending`, `accepted` or `revoked`), `invitedBy`,
  `expiresAt`.
- `User` — the signed-in principal's row, holding the stored email accept compares the invited
  address against. The rule is only as strong as that email: it must be an address the user has
  proved they control (this example seeds it; a real app verifies it at sign-up). There is no
  sign-up route; `main.ts` seeds three demo users on first start.
- `Workspace` — the row behind the concurrency fence below; `version` is what it checks.

Both database sources only **read**; every row is written by the example's own services, and nothing
in any package writes grants, custom roles or invitations. The role catalogue is one module both
consumers share — `AuthPlugin({ rbac })` compiles it into the scoped policy's abilities, and the
escalation check below expands it:

```typescript
import { AuthPlugin } from '@setu-ts/auth-plugin';
import { createDatabaseGrantSource, createDatabaseRoleSource } from '@setu-ts/database-plugin';

AuthPlugin({
  jwt: {},
  signedValues: {},
  // The catalogue of src/modules/catalogue.ts, inlined here for brevity.
  rbac: {
    roles: {
      viewer: { permissions: ['projects:read', 'members:read'] },
      member: { permissions: ['projects:write'], inherits: ['viewer'] },
      admin: { permissions: ['members:invite', 'members:manage', 'roles:manage'], inherits: ['member'] },
      owner: { permissions: ['billing:manage'], inherits: ['admin'] },
    },
  },
  scopedRbac: {
    // The sources READ the same rows the example's services write.
    sources: [{ kind: 'custom', source: createDatabaseGrantSource({ entity: 'RoleGrant' }) }],
    customRoles: createDatabaseRoleSource({ entity: 'TenantRole' }),
    // The 'request' default: a revoked grant stops working on the next request.
  },
});
```

There is no `*` anywhere: a wildcard permission is never checkable by name.

## The escalation check

The route guards decide what a request may do; the example adds the rule they cannot express:
**nobody hands out a role whose permissions they do not hold themselves.** Without it, a holder of
`members:invite` alone could invite an `owner` — delegating a `billing:manage` they lack. The check
runs through the same policy evaluator the guards use, once per permission of the role, in the
workspace scope:

```typescript
import { CAPABILITIES, SCOPED_RBAC_POLICY, scopedPermissionAbility } from '@setu-ts/common';
import type { IAuthorizationPolicyService, IRequestContext } from '@setu-ts/common';
import { forbidden } from '@setu-ts/exceptions';

export async function assertCanGrant(
  ctx: IRequestContext,
  tenantId: string,
  permissions: readonly string[],
): Promise<void> {
  const policies = ctx.services.get<IAuthorizationPolicyService>(
    CAPABILITIES.AUTHORIZATION_POLICIES,
  );
  const missing: string[] = [];
  for (const permission of permissions) {
    const held = await policies.can(ctx.request.user ?? null, SCOPED_RBAC_POLICY,
      scopedPermissionAbility(permission),
      { scope: { type: 'tenant', id: tenantId }, context: ctx });
    if (!held) missing.push(permission);
  }
  if (missing.length > 0) {
    throw forbidden(
      `You cannot grant a role carrying permissions you do not hold: ${missing.join(', ')}.`,
    );
  }
}
```

This is condensed from `apps/teams/src/shared/access/escalation.ts`. `context: ctx` is what makes
the check compare the scope against the resolved request tenant. The paths that run it:

- **Invite** (`POST /invitations`) checks the invited role's permissions.
- **Change a role** (`PATCH /members/:userId`) checks the NEW role's and the member's CURRENT role's
  permissions — an actor who could re-roll a role they could not hold could swap themselves into it.
- **Remove** (`DELETE /members/:userId`) checks the member's CURRENT role — vacuous when that role
  no longer exists (removing hands out nothing, so the `members:manage` guard is the whole
  requirement then); changing such a member is refused with `409` instead.
- **Custom role create and edit** check EVERY permission of the definition — for an edit, the NEW
  definition AND the CURRENT one (stripping is granting in reverse: the editor must hold what they
  take away) — so an editor cannot smuggle in a permission they lack by keeping it in the
  definition.

Two grant writes sit outside the check, covered otherwise: the bootstrap (`POST /workspaces`) makes
the caller the first owner of a workspace that does not exist yet, so there is no standing to check;
and accept honours the check made at invite time — the invite's fence re-decides the INVITER's
authority from the rows before it commits, so an invitation cannot be minted by someone whose
standing vanished mid-flight. A route you add later that writes a grant must call `assertCanGrant`
itself and the in-fence `assertActorStillAuthorised`; nothing enforces that. Any miss answers `403`
naming the missing permissions, and nothing is written.

**Why the decisive check reads the rows.** The route guard resolves the caller's grants ONCE per
request, before any handler runs, and the evaluator serves that memo to every `can()` call the
handler makes — so the checks outside the fence answer from a snapshot taken earlier in the request
(or up to `ttlMs` old under a cache `timing`). A demotion that commits in the guard-to-fence window
is invisible to them. `assertActorStillAuthorised`, inside the fence, re-reads the actor's grant
through the transaction's unit of work and decides from what the rows hold at commit time: the grant
must still exist, its role must still exist, its permissions must still cover everything the
operation requires — the route's own permission (`members:invite`, `members:manage`, `roles:manage`)
as well as the role permissions the operation grants or takes away, so an edit that strips exactly
the route permission inside the window refuses too — and an owner-only operation requires the
re-read role to be `owner` (`403`, naming what was lost — the membership, the role or the missing
permissions; the owner-only refusal answers as the check outside the fence does). In this
composition the grant table is the only grant source, so the re-read sees every writer; a developer
adding another grant source (a directory, a claims mapper) must extend the in-fence check to cover
it.

## Invitations

`POST /invitations` with `{ email, role }` (`members:invite`) checks the role exists in the
catalogue or as this workspace's custom role (`400` otherwise), runs the escalation check, refuses
`owner` to a non-owner, and refuses (`409`) an email that is already a member or already has a
pending invitation. Those last two checks and the row's creation commit inside the owner fence
(below), which re-reads — through the transaction's unit of work — the invited role's definition,
the email's membership and the pending rows, and re-decides the inviter's authority from the rows:
on a database that serializes them, two concurrent invitations of one email cannot both create a
pending row, an invited role deleted mid-flight refuses (`409`), and an inviter demoted or removed
mid-flight refuses with `403` instead of leaving a working link behind. The token is signed **bound
to the invitation row's state**, which is what makes it single-use:

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IRequestContext, ISignedValues } from '@setu-ts/common';

const INVITATION_TOKEN_PURPOSE = 'team-invite';

/** The state the token is bound to: the invitation's id and CURRENT status. */
function inviteBinding(invitation: { readonly id: string; readonly status: string }): string {
  return `${invitation.id}:${invitation.status}`;
}

export async function inviteMember(
  ctx: IRequestContext,
  row: { readonly id: string; readonly status: string },
): Promise<void> {
  const signedValues = ctx.services.get<ISignedValues>(CAPABILITIES.SIGNED_VALUES);
  const token = await signedValues.sign(INVITATION_TOKEN_PURPOSE, { invitationId: row.id }, {
    expiresIn: '48h',
    bind: inviteBinding(row),
  });
  // Mail the token as a link. Accepting (or revoking) moves the row's status,
  // so the binding no longer matches: the same token never verifies twice.
}
```

Adapted from `apps/teams/src/modules/invitations/invitations.service.ts`, with the mail send
inlined. Signed values are **not** single-use on their own — binding them to state that the
redemption itself changes is the application's idea. The mailed link carries the workspace id and
the invitation id beside the token (`?workspace=…&invitation=…&token=…`), because the token is
verified against that row's CURRENT `id:status` binding; the client sends the workspace as
`x-tenant-id`. If signing or mailing fails, the pending row is revoked in its own write — when that
revoke write succeeds — so nothing unreachable is left behind and inviting the address again works;
if the revoke also fails, the answer is `503` naming the still-pending row and its way out. The
lifetime is `TEAMS_INVITE_TTL` (default `48h`); on acceptance an expired token answers `410` with a
`detail` that starts with a named problem (`invitation-token-expired: …`) and a malformed or
tampered one `400`; the row's own `expiresAt` is the deadline — checked inside the fence, it answers
the same `410` even while the signer's rounded-up token still verifies — and no response or problem
detail ever carries the token text. The example's intended log appearance is deliberate: the `'log'`
mail provider prints only the envelope, so `main.ts` prints each outgoing letter as a
`[demo mail to …]` line (tests and `createApp` never do). A failed send's error is logged as thrown,
so a mail interceptor must never put the letter into an error it throws: the link would reach the
log.

Accepting (`POST /invitations/accept`, any signed-in user) keeps the order of refusals tight: a
missing or foreign-tenant row is `400`, the same refusal an invalid token gets; the token is then
verified against the row's current status (a replayed or tampered link `400`, an expired one `410`);
the signed-in user's stored email must equal the invited address, or `403`; then, inside the owner
fence, the invitation must still be pending, the caller must not already be a member, and the
invited role must still exist — each `409` — before the status write and the `RoleGrant` insert
commit together. A replayed link fails at the binding: the status it was signed against is gone.
`DELETE /invitations/:id` (`members:invite`) revokes a pending invitation, stopping its mailed link
the same way. A PENDING row past its `expiresAt` never blocks a fresh invitation: the invite fence
moves it to `revoked` (stopping its link the same way) and only an unexpired pending row answers
`409` — and the role-delete check counts only unexpired pending invitations as "in use". And
invitations do not outlive the standing of whoever sent them: when a member is removed, leaves, is
moved to another role, or holds a custom role whose edit removes a permission, every pending
invitation **they sent** is revoked in the same transaction.

## Owner rules and the version fence

Several owners are allowed, so transferring ownership is a recipe, not an endpoint: promote a second
owner, then leave or demote yourself. Only an **owner** touches the `owner` role — inviting as
owner, granting it, demoting or removing an owner — through `assertOwner`, a ROLE check
(`scopedRoleAbility('owner')`), not a permission check: a non-owner may hold every permission an
owner holds through a custom role and still not be one. And the last owner cannot leave, be removed,
or demote themselves — each `409`.

The rule two concurrent writes cannot break is the last owner's. Two concurrent demotions of a
workspace's last two owners must not both commit; the loser must answer `409`, not write on top of a
decision made against stale rows. The fence is `apps/teams/src/shared/access/workspace.ts`, two
functions around every decision: `beginOwnerChange` reads the workspace's `version` ON ENTRY —
before any decision read the caller makes — and `commitOwnerChange` opens the transaction with
`{ isolation: 'serializable' }`, refuses with `409` when the version moved since entry, bumps it,
and runs the write. The `can()` checks run before the fence (they need the request context), and the
fence re-reads EVERY fact the decision rests on through the transaction's unit of work — the actor's
grant, the target's grant and role, both role definitions, the owner count, the pending rows — so a
concurrent promotion, demotion, removal, role edit or accept refuses instead of committing a
decision made on stale rows. The memory adapter runs such transactions one at a time; on a real
database the same isolation option asks the database's serializable isolation, where a conflicting
commit can fail and the caller retries. Every write to a grant, an invitation or a custom-role row —
invite, accept, revoke, change, remove, leave, custom role create/edit/delete — goes through this
one fence. Two writes sit outside it, both named: the bootstrap (its precondition, an existing
workspace row, cannot hold before the row exists, so it opens its own serializable transaction and
re-checks the id), and the compensating revoke after a failed signing or mail send — a delivery
failure must move the stranded row out of `pending` immediately, after the invite's transaction has
committed.

## Custom roles

A workspace may define its own roles over `GET /roles` and `POST/PUT/DELETE /roles/:name`
(`roles:manage`), each a set of **catalogue** permissions under a workspace-local name — 1 to 50
permissions, no duplicates, any permission outside the catalogue refused (`400`), because the scoped
evaluator would grant nothing for it. The name matches `^[a-z][a-z0-9-]{0,39}$`, and a **catalogue
role name is refused**: the scoped grant resolver silently drops a custom role whose name shadows a
catalogue role, so such a grant would carry nothing — refusing the name at creation keeps it from
ever being minted. Deletion is refused with `409` while any member holds the role or any unexpired
pending invitation names it; the catalogue roles themselves are fixed and refuse edit and delete.

## Audit

`AuditPlugin({ storage: 'database' })` watches the three entities (`RoleGrant`, `TenantRole`,
`Invitation`) with `record: { dataChanges: { entities: …, before: true } }`: every write to them is
recorded with its before state, **inside the write's own transaction** — a rolled-back change leaves
no entry. `GET /audit` is owner-only (`requireScopedRole('owner')`, the same role-not-permission
reasoning as above) and reads the trail back, bounded and PER WORKSPACE: every watched row's id
carries its workspace prefix, so the view scans THIS workspace's changes and its refusal entries
SEPARATELY — the most recent 1 000 rows of each — and returns at most 200 of each, merged newest
first. An admin, a custom role holding a manage or invite permission, or a pending invitation's
holder can cause refusals in any number, so a shared window would let a flood of refused requests
push a real change out of the owner's view; separate windows keep the changes. Another workspace's
rows never enter either scan. The view shows the most recent entries only — an admin's own permitted
writes can still push an older change out of it — and does not page; the trail keeps everything.
Older entries are read from the audit table directly (this workspace's id window and a timestamp
range), or the developer adds paging to `listAuditEntries`, for example a `before` cursor applied to
both scans. The `[workspace:, workspace;)` id window relies on CODE-POINT ordering, so on a real
database the column carrying the ids MUST use a binary collation — `COLLATE "C"` in PostgreSQL, a
`_bin` collation in MySQL — because a locale collation would order text differently and make the
range empty (the view would answer `[]`); nothing leaks either way, since the rows are also filtered
to the workspace after the scan.

The trail carries two kinds of entry, and both are **application choices** this example makes — the
framework records none of it on its own:

- **Automatic before/after rows.** Each write to a watched entity is recorded inside the write's
  transaction. `record.dataChanges.attribute` (`apps/teams/src/audit/recording.ts`) attributes each
  one to its actor: the signed-in principal (`request.request.user?.id`) plus `metadata.workspace`
  (when the request resolved a workspace — `POST /workspaces` resolves none, so its grant row
  carries only `requestId`) and `requestId`; outside a request the hook returns `{}` and the row
  carries no actor. The framework itself records no `userId` — whether personal data enters the
  trail is the application's decision, made here.
- **Refusal entries.** When a service refuses an operation inside a workspace with a 403 or 409 —
  the escalation check, an owner rule, an accept refused for an address mismatch, or a refusal
  inside the fence (the actor's authority, the last owner, a duplicate invitation, an existing
  member, an invitation no longer pending, a role name taken or a role in use, a concurrent change)
  — `refusalRecorder` (`apps/teams/src/shared/access/refusals.ts`) writes ONE `result: 'failure'`
  entry with the actor, the action and `metadata: { workspace, reason, role? }` (`role` is the role
  the operation was about: the role granted, invited, created, edited or deleted, the target's role
  on a removal, the leaver's own role on a leave, the invited role on an accept, and `'owner'` for
  an owner rule or the last owner — never the acting member's own role in place of the target's; a
  revoke's entry carries no `role`), **as its own write**, never inside the rolled-back unit of work
  (which would destroy the refusal together with the refused change). A failure to write the refusal
  entry changes nothing about the response: it is logged as a warning naming nothing about the
  refused operation, and the original error is thrown unchanged. A failure that is NOT a refusal — a
  database outage, a timeout, a bug inside the write — propagates unchanged and leaves NO entry. A
  route guard's refusal (no token, a missing permission) happens before any service runs and writes
  no entry either.

The trail is also **signed**: `integrity: { keys: { … }, current }` on the plugin stamps every entry
with an HMAC over its canonical JSON, keyed from `TEAMS_AUDIT_KEY` (at least 32 bytes — the audit
plugin's integrity check refuses an unset or short key while `createApp()` composes the plugins,
before any config validation runs). `verifyAuditEntries` from the audit plugin re-signs and compares
a read-back trail and returns `{ valid, failures }`: `valid` is `false` when any row fails, and each
failure names its row and why (`mac-mismatch` for an edited or forged row, `missing` for an
unstamped one, `unknown-key` for a key id not among the keys passed in). Signing does NOT detect
**deleted** rows; that needs append-only storage (a log or a table only INSERTs reach). All of this
— attribution fields, refusal recording, the key — lives in application files the developer owns and
can change.

## Changing the rules

Every rule above is a choice, and the file that makes it is yours:

- Add a permission or role, or reshape the inheritance — `apps/teams/src/modules/catalogue.ts`
  (`TEAMS_PERMISSIONS`, `CATALOGUE_ROLES`); both the plugin and the escalation check read it, so a
  guard can never name a role the check does not know.
- Change who may grant or take away `owner` (owners only, today) —
  `apps/teams/src/modules/members/members.service.ts`, in `changeMemberRole`, where the
  `assertOwner` call sits.
- Accept from any address, not just the invited one —
  `apps/teams/src/modules/invitations/invitations.service.ts`, in `acceptInvitation`, the email
  comparison. Dropping it hands an invitation to whoever holds the link; the binding still makes it
  single-use.

## The same routes, class-based

[`apps/teams-class-based`](../apps/teams-class-based) is the same application in the class-based
style — `DiPlugin()` and `DecoratorPlugin({ modules })` join the composition, services become
`@Injectable` classes, and every rule lives in the same-named module. One route, both ways:

```typescript
import { requireAuth, requireScopedPermission } from '@setu-ts/auth-plugin';

// The functional style (apps/teams): a guard middleware on the route.
app.router.get('/members', {
  middleware: [requireAuth(), requireScopedPermission('members:read')],
  handler: (ctx) => ctx.response.json([]),
});
```

```typescript
import { unauthorized } from '@setu-ts/exceptions';
import { requireAuth } from '@setu-ts/auth-plugin';
import type { IRequestContext } from '@setu-ts/common';
import {
  Controller,
  Ctx,
  Get,
  Inject,
  Params,
  ScopedPermissions,
  UseGuards,
} from '@setu-ts/decorator-plugin';

// The token the real members.service.ts registers its service under.
const MEMBERS_SERVICE = 'members-service';

interface MembersService {
  listMembers(tenantId: string): Promise<unknown>;
}

@Controller('/members')
@Inject(MEMBERS_SERVICE)
export class MembersController {
  constructor(private readonly members: MembersService) {}

  // The class style (apps/teams-class-based): @ScopedPermissions is the class
  // form of requireScopedPermission and answers what it answers; @Inject
  // names the constructor dependency's token, and @Params(Ctx()) hands the
  // handler its request context.
  @Get('/')
  @ScopedPermissions(['members:read'])
  @UseGuards(requireAuth())
  @Params(Ctx())
  async list(ctx: IRequestContext): Promise<unknown> {
    const tenant = ctx.request.tenant;
    if (tenant === undefined) throw unauthorized('Tenant not resolved.');
    return await this.members.listMembers(tenant.id);
  }
}
```

The twin's `test/` is copied verbatim from the functional app, so one suite proves both behave the
same: the invitation lifecycle, the escalation and owner rules, tenant isolation and the audit
trail, positive and negative on every rule above.

## Run it

A project made with `npx @setu-ts/cli new` is a standalone npm project
(`--example teams-class-based` for the twin):

```bash
npx @setu-ts/cli new my-teams --example teams
cd my-teams
npm install
cp .env.example .env   # development secrets; a deployment injects its own
npm run smoke          # the end-to-end pass over real HTTP
npm test               # the rule tests, positive and negative
npm start              # the server on :3000, seeding ada, bo and cy once
```

Inside this repository, run the same steps from the repository root:

```sh
pnpm install
cp apps/teams/.env.example apps/teams/.env  # development secrets; a deployment injects its own
pnpm --dir apps/teams run smoke             # the end-to-end pass over real HTTP
pnpm --dir apps/teams run test              # the rule tests, positive and negative
pnpm --dir apps/teams run start             # the server on :3000, seeding ada, bo and cy once
```

There is no sign-up route: `start` seeds three demo users (`ada`, `bo`, `cy` with `ada@example.com`,
`bo@example.com`, `cy@example.com`) the first time it runs on an empty database. Print a credential
for one of them and call the API — `scripts/token.ts` prints ONLY the token on stdout (the app's
logs go to stderr); `npm run -s` silences npm's banner so a command substitution captures the token
alone (inside this repository, use `pnpm --silent --dir apps/teams run token <user>` here and
below):

```sh
TOKEN=$(npm run -s token ada)   # a one-hour JWT for ada
curl -s -X POST localhost:3000/workspaces \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"id":"acme","name":"Acme"}'
curl -s -X POST localhost:3000/invitations \
  -H "authorization: Bearer $TOKEN" -H 'x-tenant-id: acme' -H 'content-type: application/json' \
  -d '{"email":"bo@example.com","role":"viewer"}'
```

The accept link arrives on the console as a `[demo mail to …]` line — the log mail provider prints
only the envelope, so the demo entry point prints each letter's body (tests and `createApp` never
do). It carries `workspace=<id>` — the client sends that as `x-tenant-id` — plus the invitation id
and the token; the client URL-DECODES the link's `invitation` value before sending it (the link
percent-encodes the row id's `:`):

```sh
BO_TOKEN=$(npm run -s token bo)
curl -s -X POST localhost:3000/invitations/accept \
  -H "authorization: Bearer $BO_TOKEN" -H 'x-tenant-id: acme' -H 'content-type: application/json' \
  -d '{"invitationId":"acme:…","token":"sv1.…"}'
curl -s localhost:3000/members -H "authorization: Bearer $TOKEN" -H 'x-tenant-id: acme'
```

[`apps/teams/README.md`](../apps/teams/README.md) maps every rule to its file, the routes and the
configuration; [Scoped Roles](./authorization.md#scoped-roles) has the guards and grant sources the
recipe stands on.

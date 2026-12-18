# Team management: members, invitations and roles

A workspace with members, invitations, roles and an audit trail is **application code**, not a
framework feature. Scoped RBAC decides what a principal **holds** — "does this principal carry this
permission in this tenant" (see [Scoped Roles](./authorization.md#scoped-roles)); who may change a
grant is a business rule, and business rules live in the application. This page walks one complete
recipe, the [`teams`](../apps/teams) example. **Every rule below is application code you own and can
change** — a file under `apps/teams/src/modules/` you can read, change or delete without touching a
package; the class-based twin [`teams-class-based`](../apps/teams-class-based) behaves identically.

## The model

The workspace **is** the request tenant: `MultiTenancyPlugin({ resolver: 'header' })` reads
`x-tenant-id`, and the scope of every role is `{ type: 'tenant', id }`. Users sign in with JWTs.
Four entities carry the whole feature:

- `RoleGrant` — one row per member per workspace (`subject`, `role`, `scopeType`, `scopeId`). The
  membership **is** the grant row; `createDatabaseGrantSource` reads these same rows for
  authorization, so a role change takes effect on the next request.
- `TenantRole` — one row per permission of a custom role the workspace defines, read by
  `createDatabaseRoleSource`.
- `Invitation` — `email`, `role`, `status` (`pending`, `accepted` or `revoked`), `invitedBy`,
  `expiresAt`.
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

This is `apps/teams/src/modules/access/escalation.ts`, verbatim. `context: ctx` is what makes the
check compare the scope against the resolved request tenant; every path that writes a grant goes
through it, so a route added later cannot skip the check:

- **Invite** (`POST /invitations`) checks the invited role's permissions.
- **Change a role** (`PATCH /members/:userId`) checks the NEW role's and the member's CURRENT role's
  permissions — an actor who could re-roll a role they could not hold could swap themselves into it.
- **Remove** (`DELETE /members/:userId`) checks the member's CURRENT role — vacuous when that role
  no longer exists (removing hands out nothing, so the `members:manage` guard is the whole
  requirement then); changing such a member is refused with `409` instead.
- **Custom role create and edit** check EVERY permission of the definition — not only the added ones
  — so an editor cannot smuggle in a permission they lack by keeping it in the definition.

Any miss answers `403` naming the missing permissions, and nothing is written.

## Invitations

`POST /invitations` with `{ email, role }` (`members:invite`) checks the role exists in the
catalogue or as this workspace's custom role (`400` otherwise), runs the escalation check, refuses
`owner` to a non-owner, and refuses (`409`) an email that is already a member or already has a
pending invitation. Those last two checks and the row's creation share one serializable transaction,
so on a database that serializes them two concurrent invitations of one email cannot both create a
pending row. The token is signed **bound to the invitation row's state**, which is what makes it
single-use:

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
redemption itself changes is the application's idea. The mailed link carries the invitation id
beside the token (`?invitation=…&token=…`), because the token is verified against that row's CURRENT
`id:status` binding. The lifetime is `TEAMS_INVITE_TTL` (default `48h`); on acceptance an expired
token answers `410` with a named problem type and a malformed or tampered one `400` — and no
response or log ever carries the token text.

Accepting (`POST /invitations/accept`, any signed-in user) keeps the order of refusals tight: a
missing or foreign-tenant row is `400`, the same refusal an invalid token gets; the signed-in user's
stored email must equal the invited address, or `403`; then, inside the owner fence, the invitation
must still be pending, the caller must not already be a member, and the invited role must still
exist — each `409` — before the status write and the `RoleGrant` insert commit together. A replayed
link fails at the binding: the status it was signed against is gone. `DELETE /invitations/:id`
(`members:invite`) revokes a pending invitation, stopping its mailed link the same way. And
invitations do not outlive the standing of whoever sent them: when a member is removed, leaves, or
is moved to another role, every pending invitation **they sent** is revoked in the same transaction.

## Owner rules and the version fence

Several owners are allowed, so transferring ownership is a recipe, not an endpoint: promote a second
owner, then leave or demote yourself. Only an **owner** touches the `owner` role — inviting as
owner, granting it, demoting or removing an owner — through `assertOwner`, a ROLE check
(`scopedRoleAbility('owner')`), not a permission check: a non-owner may hold every permission an
owner holds through a custom role and still not be one. And the last owner cannot leave, be removed,
or demote themselves — each `409`.

The rule two concurrent writes cannot break is the last owner's. Two concurrent demotions of a
workspace's last two owners must not both commit; the loser must answer `409`, not write on top of a
decision made against stale rows. The fence is `apps/teams/src/modules/access/workspace.ts`: the
write reads the workspace's `version` first, then opens the transaction with
`{ isolation: 'serializable' }`, re-reads the row, and refuses with `409` when the version moved —
then bumps it and does the write. The memory adapter runs such transactions one at a time; on a real
database the same isolation option asks the database's serializable isolation, where a conflicting
commit can fail and the caller retries. Every owner-count-changing write — accepting an owner
invitation, granting, demoting, removing, leaving — goes through this one fence.

## Custom roles

A workspace may define its own roles over `GET/POST/PUT/DELETE /roles` (`roles:manage`), each a set
of **catalogue** permissions under a workspace-local name — 1 to 50 permissions, no duplicates, any
permission outside the catalogue refused (`400`), because the scoped evaluator would grant nothing
for it. The name matches `^[a-z][a-z0-9-]{0,39}$`, and a **catalogue role name is refused**: the
scoped grant resolver silently drops a custom role whose name shadows a catalogue role, so such a
grant would carry nothing — refusing the name at creation keeps it from ever being minted. Deletion
is refused with `409` while any member holds the role or any pending invitation names it; the
catalogue roles themselves are fixed and refuse edit and delete.

## Audit

`AuditPlugin({ storage: 'database' })` watches the three entities (`RoleGrant`, `TenantRole`,
`Invitation`) with `record: { dataChanges: { entities: …, before: true } }`: every write to them is
recorded with its before state, **inside the write's own transaction** — a rolled-back change leaves
no entry. `GET /audit` is owner-only (`requireScopedRole('owner')`, the same role-not-permission
reasoning as above) and reads the trail back, bounded: it scans the most recent 1 000 watched rows
and returns at most 200, newest first. The view shows the most recent changes only; the trail keeps
everything.

## Changing the rules

Every rule above is a choice, and the file that makes it is yours:

- Add a permission or role, or reshape the inheritance — `apps/teams/src/modules/catalogue.ts`
  (`TEAMS_PERMISSIONS`, `CATALOGUE_ROLES`); both the plugin and the escalation check read it, so a
  guard can never name a role the check does not know.
- Let admins promote each other but keep `owner` grants owner-only —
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
import { Controller, Get, ScopedPermissions, UseGuards } from '@setu-ts/decorator-plugin';

@Controller('/members')
export class MembersController {
  constructor(private readonly members: { listMembers(tenantId: string): Promise<unknown> }) {}

  // The class style (apps/teams-class-based): @ScopedPermissions is the class
  // form of requireScopedPermission, and answers what it answers.
  @Get('/')
  @ScopedPermissions(['members:read'])
  @UseGuards(requireAuth())
  async list(ctx: IRequestContext): Promise<unknown> {
    const tenant = ctx.request.tenant;
    if (tenant === undefined) throw unauthorized('Tenant not resolved.');
    return await this.members.listMembers(tenant.id);
  }
}
```

The twin's `test/` is copied verbatim from the functional app, so one suite proves both behave the
same: the invitation lifecycle, the escalation and owner rules, tenant isolation and the audit
trail, positive and negative on every rule above. Run them:

```sh
pnpm install
pnpm --dir apps/teams run smoke             # the end-to-end pass over real HTTP
pnpm --dir apps/teams run test              # the rule tests, positive and negative
pnpm --dir apps/teams-class-based run smoke # the same proof, class-based
```

[`apps/teams/README.md`](../apps/teams/README.md) maps every rule to its file, the routes and the
configuration; [Scoped Roles](./authorization.md#scoped-roles) has the guards and grant sources the
recipe stands on.

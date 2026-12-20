/**
 * The members routes: the owner rules, the escalation rules on change and
 * remove, the last-owner protection, and the revocation of a removed
 * member's pending invitations.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  bearer,
  call,
  gateNextTransaction,
  gateNextWorkspaceRead,
  invite,
  lastInvitedLinkParts,
  seedUser,
  signIn,
  startApp,
  TENANT,
} from './support/app.ts';
import type { Harness } from './support/app.ts';
import { CAPABILITIES } from '@setu-ts/common';
import { AUDIT_TABLE, ROLE_GRANTS_ENTITY, INVITATIONS_ENTITY } from '../src/modules/entities.ts';
import type { RoleGrant, Invitation } from '../src/modules/entities.ts';

/** Bootstraps the workspace and signs its first owner in. */
async function bootstrapWorkspace(
  box: Harness,
  ownerId: string,
  workspaceId: string,
): Promise<string> {
  await seedUser(box, ownerId, `${ownerId}@acme.test`);
  const ownerToken = await signIn(box, ownerId);
  const created = await call(box, 'POST', '/workspaces', {
    headers: bearer(ownerToken),
    body: { id: workspaceId, name: workspaceId },
  });
  assert.equal(created.statusCode, 201);
  return ownerToken;
}

/** Adds a member with a role through a real invitation and acceptance. */
async function join(
  box: Harness,
  ownerToken: string,
  userId: string,
  role: string,
  tenant: string = TENANT,
): Promise<string> {
  await seedUser(box, userId, `${userId}@acme.test`);
  const invited = await invite(box, ownerToken, `${userId}@acme.test`, role, tenant);
  assert.equal(invited.statusCode, 201);
  const token = await signIn(box, userId);
  const parts = lastInvitedLinkParts(box);
  const accepted = await call(box, 'POST', '/invitations/accept', {
    tenant,
    headers: bearer(token),
    body: { invitationId: parts.invitationId, token: parts.token },
  });
  assert.equal(accepted.statusCode, 200);
  return token;
}

/** The newest failure entry for a members action in one workspace, its metadata parsed. */
async function lastMemberRefusal(
  harness: Harness,
  action: string,
  workspace: string,
): Promise<Record<string, unknown> | undefined> {
  const rows = (
    await harness.db.getRepository<Record<string, unknown>>(AUDIT_TABLE).findAll()
  ).filter((row) => row['result'] === 'failure' && row['action'] === action);
  const entries = rows
    .map((row) => JSON.parse(String(row['metadata'])) as Record<string, unknown>)
    .filter((metadata) => metadata['workspace'] === workspace);
  return entries.at(-1);
}

describe('the owner rules', () => {
  let box: Harness;
  let ownerToken: string;

  before(async () => {
    box = await startApp();
    ownerToken = await bootstrapWorkspace(box, 'owner-1', TENANT);
  });

  after(async () => {
    await box.app.stop();
  });

  it('refuses the last owner\u2019s leave, removal and self-demotion with 409', async () => {
    const leave = await call(box, 'POST', '/members/me/leave', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(leave.statusCode, 409);

    const removed = await call(box, 'DELETE', '/members/owner-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(removed.statusCode, 409);

    const demoted = await call(box, 'PATCH', '/members/owner-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { role: 'member' },
    });
    assert.equal(demoted.statusCode, 409);

    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'owner-1', scopeId: TENANT } });
    assert.equal(grants[0]?.role, 'owner');
  });

  it('transfers ownership: a second owner joins, then the first leaves', async () => {
    const secondToken = await join(box, ownerToken, 'owner-2', 'owner');
    const left = await call(box, 'POST', '/members/me/leave', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(left.statusCode, 200);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { scopeId: TENANT, role: 'owner' } });
    assert.equal(grants.length, 1);
    assert.equal(grants[0]?.subject, 'owner-2');
    // The new sole owner cannot leave either.
    const lastLeave = await call(box, 'POST', '/members/me/leave', {
      tenant: TENANT,
      headers: bearer(secondToken),
    });
    assert.equal(lastLeave.statusCode, 409);
  });

  it('refuses two concurrent demotions of the last two owners: exactly one succeeds', async () => {
    const otherToken = await bootstrapWorkspace(box, 'owner-3', 'race-owners');
    const fourthToken = await join(box, otherToken, 'owner-4', 'owner', 'race-owners');
    const [first, second] = await Promise.all([
      call(box, 'PATCH', '/members/owner-4', {
        tenant: 'race-owners',
        headers: bearer(otherToken),
        body: { role: 'member' },
      }),
      call(box, 'PATCH', '/members/owner-3', {
        tenant: 'race-owners',
        headers: bearer(fourthToken),
        body: { role: 'member' },
      }),
    ]);
    const statuses = [first.statusCode, second.statusCode].sort((a, b) => a - b);
    assert.equal(statuses[0], 200);
    assert.equal((statuses[1] ?? 0) >= 400, true);
    const owners = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { scopeId: 'race-owners', role: 'owner' } });
    assert.equal(owners.length, 1);
  });
});

describe('the escalation and owner rules on member writes', () => {
  let box: Harness;
  let ownerToken: string;
  let adminToken: string;

  before(async () => {
    box = await startApp();
    ownerToken = await bootstrapWorkspace(box, 'owner-1', TENANT);
    adminToken = await join(box, ownerToken, 'admin-1', 'admin');
    // The owner defines a role that carries `billing:manage`, which no one
    // but an owner holds — the permission the escalation checks turn on.
    const created = await call(box, 'POST', '/roles/billing-reviewer', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { permissions: ['billing:manage'] },
    });
    assert.equal(created.statusCode, 201);
  });

  after(async () => {
    await box.app.stop();
  });

  it('refuses an admin granting the owner role with 403', async () => {
    await join(box, ownerToken, 'member-1', 'member');
    const granted = await call(box, 'PATCH', '/members/member-1', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { role: 'owner' },
    });
    assert.equal(granted.statusCode, 403);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'member-1', scopeId: TENANT } });
    assert.equal(grants[0]?.role, 'member');
  });

  it('refuses an admin removing an owner with 403', async () => {
    const removed = await call(box, 'DELETE', '/members/owner-1', {
      tenant: TENANT,
      headers: bearer(adminToken),
    });
    assert.equal(removed.statusCode, 403);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'owner-1', scopeId: TENANT } });
    assert.equal(grants.length, 1);
  });

  it('refuses an admin inviting as owner with 403', async () => {
    await seedUser(box, 'nobody-1', 'nobody@acme.test');
    const invited = await call(box, 'POST', '/invitations', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { email: 'nobody@acme.test', role: 'owner' },
    });
    assert.equal(invited.statusCode, 403);
  });

  it('refuses an admin inviting with a role whose permissions they lack, and writes nothing', async () => {
    await seedUser(box, 'nobody-2', 'nobody-two@acme.test');
    const refused = await call(box, 'POST', '/invitations', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { email: 'nobody-two@acme.test', role: 'billing-reviewer' },
    });
    assert.equal(refused.statusCode, 403);
    assert.equal(refused.body?.includes('billing:manage'), true);
    const rows = await box.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId: TENANT, email: 'nobody-two@acme.test' } });
    assert.equal(rows.length, 0);
  });

  it('lets the owner invite with that role (positive)', async () => {
    await seedUser(box, 'reviewer-2', 'reviewer-two@acme.test');
    const invited = await call(box, 'POST', '/invitations', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { email: 'reviewer-two@acme.test', role: 'billing-reviewer' },
    });
    assert.equal(invited.statusCode, 201);
    const reviewerToken = await signIn(box, 'reviewer-2');
    const parts = lastInvitedLinkParts(box);
    const accepted = await call(box, 'POST', '/invitations/accept', {
      tenant: TENANT,
      headers: bearer(reviewerToken),
      body: { invitationId: parts.invitationId, token: parts.token },
    });
    assert.equal(accepted.statusCode, 200);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'reviewer-2', scopeId: TENANT } });
    assert.equal(grants[0]?.role, 'billing-reviewer');
  });

  it('refuses changing a member to a role the actor does not cover (the new role)', async () => {
    await join(box, ownerToken, 'member-2', 'member');
    const changed = await call(box, 'PATCH', '/members/member-2', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { role: 'billing-reviewer' },
    });
    assert.equal(changed.statusCode, 403);
    assert.equal(changed.body?.includes('billing:manage'), true);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'member-2', scopeId: TENANT } });
    assert.equal(grants[0]?.role, 'member');
  });

  it('refuses re-rolling a member whose CURRENT role the actor does not cover (the current role)', async () => {
    await join(box, ownerToken, 'reviewer-1', 'billing-reviewer');
    const changed = await call(box, 'PATCH', '/members/reviewer-1', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { role: 'member' },
    });
    assert.equal(changed.statusCode, 403);
    assert.equal(changed.body?.includes('billing:manage'), true);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'reviewer-1', scopeId: TENANT } });
    assert.equal(grants[0]?.role, 'billing-reviewer');
  });

  it('refuses removing a member whose CURRENT role the actor does not cover (the current role)', async () => {
    const removed = await call(box, 'DELETE', '/members/reviewer-1', {
      tenant: TENANT,
      headers: bearer(adminToken),
    });
    assert.equal(removed.statusCode, 403);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'reviewer-1', scopeId: TENANT } });
    assert.equal(grants.length, 1);
  });

  it('lets the owner do the same changes the admin is refused (positive)', async () => {
    const changed = await call(box, 'PATCH', '/members/member-2', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { role: 'billing-reviewer' },
    });
    assert.equal(changed.statusCode, 200);
    assert.equal(changed.json<Record<string, unknown>>()['role'], 'billing-reviewer');
    const removed = await call(box, 'DELETE', '/members/reviewer-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(removed.statusCode, 204);
  });

  it('removes a member whose role no longer exists, and still refuses changing them', async () => {
    // A grant naming a role the workspace never defined (or deleted): seeded
    // directly, the way a deleted custom role could leave it.
    const runtime = box.app.services.get(CAPABILITIES.RUNTIME);
    await box.db.getRepository<RoleGrant>(ROLE_GRANTS_ENTITY).create({
      id: runtime.uuid(),
      subject: 'ghost-1',
      role: 'vanished-role',
      scopeType: 'tenant',
      scopeId: TENANT,
      createdAt: runtime.now(),
    });

    const changeRoleRefusals = async (): Promise<Record<string, unknown>[]> =>
      (await box.db.getRepository<Record<string, unknown>>(AUDIT_TABLE).findAll()).filter(
        (row) => row['result'] === 'failure' && row['action'] === 'change-role',
      );
    const refusalsBefore = (await changeRoleRefusals()).length;
    // Changing them is refused: the CURRENT role's permissions are unknown,
    // so the escalation check cannot run (the message names the way out).
    const changed = await call(box, 'PATCH', '/members/ghost-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { role: 'member' },
    });
    assert.equal(changed.statusCode, 409);
    assert.match(changed.body ?? '', /remove them instead/);
    // The refusal leaves one new failure entry naming the vanished role.
    const refusals = await changeRoleRefusals();
    assert.equal(refusals.length, refusalsBefore + 1);
    const metadata = JSON.parse(String(refusals.at(-1)?.['metadata']));
    assert.equal(metadata['reason'], 'stale-state');
    // A change-role refusal records the role the member was being moved to.
    assert.equal(metadata['role'], 'member');

    // Removing them is `members:manage` only: there are no permissions left
    // to cover.
    const removed = await call(box, 'DELETE', '/members/ghost-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(removed.statusCode, 204);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'ghost-1', scopeId: TENANT } });
    assert.equal(grants.length, 0);
  });

  it('revokes the pending invitations a removed member sent', async () => {
    await join(box, ownerToken, 'inviter-1', 'admin');
    const inviterToken = await signIn(box, 'inviter-1');
    await seedUser(box, 'late-1', 'late@acme.test');
    const pending = await call(box, 'POST', '/invitations', {
      tenant: TENANT,
      headers: bearer(inviterToken),
      body: { email: 'late@acme.test', role: 'viewer' },
    });
    assert.equal(pending.statusCode, 201);
    const { invitationId, token } = lastInvitedLinkParts(box);

    const removed = await call(box, 'DELETE', '/members/inviter-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(removed.statusCode, 204);

    const accept = await call(box, 'POST', '/invitations/accept', {
      tenant: TENANT,
      headers: bearer(await signIn(box, 'late-1')),
      body: { invitationId, token },
    });
    assert.equal(accept.statusCode, 400);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'late-1', scopeId: TENANT } });
    assert.equal(grants.length, 0);
  });

  it('answers a change to the role the member already holds without any write', async () => {
    // The admin holds a pending invitation they sent; a same-role PATCH must
    // not stand it down (the revocation runs only when the standing actually
    // changes).
    await seedUser(box, 'later-1', 'later@acme.test');
    const pending = await call(box, 'POST', '/invitations', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { email: 'later@acme.test', role: 'viewer' },
    });
    assert.equal(pending.statusCode, 201);

    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'admin-1', scopeId: TENANT } });
    const grantId = grants[0]?.id ?? '';
    const audit = box.db.getRepository<Record<string, unknown>>(AUDIT_TABLE);
    const updatesBefore = (
      await audit.findAll({
        where: { resource: 'RoleGrant', resource_id: grantId, action: 'update' },
      })
    ).length;

    const sameRole = await call(box, 'PATCH', '/members/admin-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { role: 'admin' },
    });
    assert.equal(sameRole.statusCode, 200);
    assert.equal(sameRole.json<Record<string, unknown>>()['role'], 'admin');

    const updatesAfter = (
      await audit.findAll({
        where: { resource: 'RoleGrant', resource_id: grantId, action: 'update' },
      })
    ).length;
    assert.equal(updatesAfter, updatesBefore);

    const stillPending = await box.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId: TENANT, invitedBy: 'admin-1', status: 'pending' } });
    assert.equal(stillPending.length, 1);
  });
});

describe('decisions re-read inside the fence', () => {
  let box: Harness;

  before(async () => {
    box = await startApp();
  });

  after(async () => {
    await box.app.stop();
  });

  it('refuses removing a member promoted to owner while the removal sat at the fence', async () => {
    const owner = await bootstrapWorkspace(box, 'fence-owner-1', 'fence-race');
    const admin = await join(box, owner, 'fence-admin-1', 'admin', 'fence-race');
    await join(box, owner, 'fence-worker-1', 'member', 'fence-race');

    // The removal decides from a `member` grant; the promotion lands inside
    // its decision window (before the fence reads the version). The refusal
    // is whatever the fresh state makes correct — an admin may not remove an
    // owner (403), or the fence catches the moved version (409) — the point
    // is that the stale removal never commits.
    gateNextWorkspaceRead(box, async () => {
      const promoted = await call(box, 'PATCH', '/members/fence-worker-1', {
        tenant: 'fence-race',
        headers: bearer(owner),
        body: { role: 'owner' },
      });
      assert.equal(promoted.statusCode, 200);
    });
    const removed = await call(box, 'DELETE', '/members/fence-worker-1', {
      tenant: 'fence-race',
      headers: bearer(admin),
    });
    assert.equal(removed.statusCode >= 400, true);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'fence-worker-1', scopeId: 'fence-race' } });
    assert.equal(grants[0]?.role, 'owner');
    const owners = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { scopeId: 'fence-race', role: 'owner' } });
    assert.equal(owners.length, 2);
  });

  it('refuses a stale leave that would leave zero owners behind a promotion', async () => {
    const owner = await bootstrapWorkspace(box, 'fence-owner-2', 'fence-transfer');
    const workerToken = await join(box, owner, 'fence-worker-2', 'member', 'fence-transfer');

    // The transfer flow (promote-then-leave) is the trigger: the member's
    // leave decides from a `member` grant; the promotion and the owner's own
    // leave land inside its decision window. The stale leave must refuse
    // (the member is the sole owner now) instead of leaving no owner.
    gateNextWorkspaceRead(box, async () => {
      const promoted = await call(box, 'PATCH', '/members/fence-worker-2', {
        tenant: 'fence-transfer',
        headers: bearer(owner),
        body: { role: 'owner' },
      });
      assert.equal(promoted.statusCode, 200);
      const ownerLeft = await call(box, 'POST', '/members/me/leave', {
        tenant: 'fence-transfer',
        headers: bearer(owner),
      });
      assert.equal(ownerLeft.statusCode, 200);
    });
    const leave = await call(box, 'POST', '/members/me/leave', {
      tenant: 'fence-transfer',
      headers: bearer(workerToken),
    });
    assert.equal(leave.statusCode, 409);
    const leaving = await lastMemberRefusal(box, 'leave', 'fence-transfer');
    assert.equal(leaving?.['reason'], 'last-owner');
    assert.equal(leaving?.['role'], 'owner');
    const owners = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { scopeId: 'fence-transfer', role: 'owner' } });
    assert.equal(owners.length, 1);
    assert.equal(owners[0]?.subject, 'fence-worker-2');
  });

  it('refuses a role change whose role is deleted while the change sat at the fence', async () => {
    const owner = await bootstrapWorkspace(box, 'fence-owner-3', 'fence-roles');
    await join(box, owner, 'fence-worker-3', 'member', 'fence-roles');
    const created = await call(box, 'POST', '/roles/fence-clerk', {
      tenant: 'fence-roles',
      headers: bearer(owner),
      body: { permissions: ['projects:read'] },
    });
    assert.equal(created.statusCode, 201);

    gateNextTransaction(box, async () => {
      const deleted = await call(box, 'DELETE', '/roles/fence-clerk', {
        tenant: 'fence-roles',
        headers: bearer(owner),
      });
      assert.equal(deleted.statusCode, 204);
    });
    const changed = await call(box, 'PATCH', '/members/fence-worker-3', {
      tenant: 'fence-roles',
      headers: bearer(owner),
      body: { role: 'fence-clerk' },
    });
    assert.equal(changed.statusCode, 409);
    // A change-role refusal records the role the member was being moved to.
    const refusal = await lastMemberRefusal(box, 'change-role', 'fence-roles');
    assert.equal(refusal?.['reason'], 'stale-state');
    assert.equal(refusal?.['role'], 'fence-clerk');
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'fence-worker-3', scopeId: 'fence-roles' } });
    assert.equal(grants[0]?.role, 'member');
  });

  it('records the removed member\u2019s role on a removal refused at the fence', async () => {
    const owner = await bootstrapWorkspace(box, 'fence-owner-4', 'fence-remove');
    await join(box, owner, 'fence-worker-4', 'member', 'fence-remove');
    // Another change moves the workspace version while the removal sits at
    // its fence: the fence refuses with 'stale-state', naming no role itself.
    gateNextTransaction(box, async () => {
      const created = await call(box, 'POST', '/roles/fence-bystander', {
        tenant: 'fence-remove',
        headers: bearer(owner),
        body: { permissions: ['projects:read'] },
      });
      assert.equal(created.statusCode, 201);
    });
    const removed = await call(box, 'DELETE', '/members/fence-worker-4', {
      tenant: 'fence-remove',
      headers: bearer(owner),
    });
    assert.equal(removed.statusCode, 409);
    const refusal = await lastMemberRefusal(box, 'remove', 'fence-remove');
    assert.equal(refusal?.['reason'], 'stale-state');
    assert.equal(refusal?.['role'], 'member');
  });

  it('records the leaver\u2019s own role on a leave refused at the fence', async () => {
    const owner = await bootstrapWorkspace(box, 'fence-owner-5', 'fence-leave');
    const worker = await join(box, owner, 'fence-worker-5', 'member', 'fence-leave');
    gateNextTransaction(box, async () => {
      const created = await call(box, 'POST', '/roles/fence-bystander', {
        tenant: 'fence-leave',
        headers: bearer(owner),
        body: { permissions: ['projects:read'] },
      });
      assert.equal(created.statusCode, 201);
    });
    const left = await call(box, 'POST', '/members/me/leave', {
      tenant: 'fence-leave',
      headers: bearer(worker),
    });
    assert.equal(left.statusCode, 409);
    // On leave the actor is the target, so the role recorded is their own.
    const refusal = await lastMemberRefusal(box, 'leave', 'fence-leave');
    assert.equal(refusal?.['reason'], 'stale-state');
    assert.equal(refusal?.['role'], 'member');
  });
});

describe('a demotion inside the guard window refuses', () => {
  let box: Harness;
  let ownerToken: string;
  let adminToken: string;

  before(async () => {
    box = await startApp();
    await seedUser(box, 'owner-1', 'owner@acme.test');
    ownerToken = await signIn(box, 'owner-1');
    const created = await call(box, 'POST', '/workspaces', {
      headers: bearer(ownerToken),
      body: { id: TENANT, name: 'Acme' },
    });
    assert.equal(created.statusCode, 201);
    adminToken = await join(box, ownerToken, 'admin-1', 'admin');
  });

  after(async () => {
    await box.app.stop();
  });

  it('refuses an invite whose caller the owner demotes inside the window', async () => {
    // The route guard resolved the admin's grants before the handler ran; the
    // demotion lands in the guard-to-fence window, where only the fence's
    // row-decided authority check can see it.
    gateNextWorkspaceRead(box, async () => {
      const demoted = await call(box, 'PATCH', '/members/admin-1', {
        tenant: TENANT,
        headers: bearer(ownerToken),
        body: { role: 'viewer' },
      });
      assert.equal(demoted.statusCode, 200);
    });
    await seedUser(box, 'friend-1', 'friend@acme.test');
    const invited = await invite(box, adminToken, 'friend@acme.test', 'admin');
    assert.equal(invited.statusCode, 403);
    const pending = await box.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId: TENANT, invitedBy: 'admin-1' } });
    assert.equal(pending.length, 0);
  });

  it('refuses a role change whose caller the owner demotes inside the window', async () => {
    // Stand the admin back up for this case, then demote mid-window again.
    const promoted = await call(box, 'PATCH', '/members/admin-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { role: 'admin' },
    });
    assert.equal(promoted.statusCode, 200);
    await join(box, ownerToken, 'demoted-target-1', 'member');

    gateNextWorkspaceRead(box, async () => {
      const demoted = await call(box, 'PATCH', '/members/admin-1', {
        tenant: TENANT,
        headers: bearer(ownerToken),
        body: { role: 'viewer' },
      });
      assert.equal(demoted.statusCode, 200);
    });
    const changed = await call(box, 'PATCH', '/members/demoted-target-1', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { role: 'viewer' },
    });
    assert.equal(changed.statusCode, 403);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'demoted-target-1', scopeId: TENANT } });
    assert.equal(grants[0]?.role, 'member');
  });

  it('refuses a removal whose caller the owner demotes inside the window', async () => {
    const promoted = await call(box, 'PATCH', '/members/admin-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { role: 'admin' },
    });
    assert.equal(promoted.statusCode, 200);
    await join(box, ownerToken, 'demoted-target-2', 'member');

    gateNextWorkspaceRead(box, async () => {
      const demoted = await call(box, 'PATCH', '/members/admin-1', {
        tenant: TENANT,
        headers: bearer(ownerToken),
        body: { role: 'viewer' },
      });
      assert.equal(demoted.statusCode, 200);
    });
    const removed = await call(box, 'DELETE', '/members/demoted-target-2', {
      tenant: TENANT,
      headers: bearer(adminToken),
    });
    assert.equal(removed.statusCode, 403);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'demoted-target-2', scopeId: TENANT } });
    assert.equal(grants.length, 1);
  });
});

describe('the fence re-checks the route’s own permission on member writes', () => {
  let box: Harness;
  let ownerToken: string;

  before(async () => {
    box = await startApp();
    ownerToken = await bootstrapWorkspace(box, 'owner-1', TENANT);
  });

  after(async () => {
    await box.app.stop();
  });

  /** Defines or re-defines a custom role through the API. */
  async function defineRole(
    name: string,
    permissions: string[],
    method: 'POST' | 'PUT' = 'POST',
  ): Promise<void> {
    const response = await call(box, method, `/roles/${name}`, {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { permissions },
    });
    assert.ok(response.statusCode < 300, `defineRole ${method} ${name}: ${response.statusCode}`);
  }

  it('changing a member after losing members:manage in the window refuses and writes nothing', async () => {
    // The actor's role covers everything the change needs EXCEPT the route's
    // own permission once the in-window edit lands: the pre-fence checks are
    // answered from the guard's memo (the old definition) and pass, so the
    // refusal can only come from the fence's row-decided re-check.
    await defineRole('hr', ['projects:write', 'projects:read', 'members:read', 'members:manage']);
    const hrToken = await join(box, ownerToken, 'hr-1', 'hr');
    await join(box, ownerToken, 'hr-target', 'viewer');
    gateNextWorkspaceRead(box, async () => {
      await defineRole('hr', ['projects:write', 'projects:read', 'members:read'], 'PUT');
    });
    const changed = await call(box, 'PATCH', '/members/hr-target', {
      tenant: TENANT,
      headers: bearer(hrToken),
      body: { role: 'member' },
    });
    assert.equal(changed.statusCode, 403);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'hr-target', scopeId: TENANT } });
    assert.equal(grants.length, 1);
    assert.equal(grants[0]?.role, 'viewer');
  });

  it('removing a member after losing members:manage in the window refuses and writes nothing', async () => {
    await defineRole('clerk', [
      'projects:write',
      'projects:read',
      'members:read',
      'members:manage',
    ]);
    const clerkToken = await join(box, ownerToken, 'clerk-1', 'clerk');
    await join(box, ownerToken, 'clerk-target', 'viewer');
    gateNextWorkspaceRead(box, async () => {
      await defineRole('clerk', ['projects:write', 'projects:read', 'members:read'], 'PUT');
    });
    const removed = await call(box, 'DELETE', '/members/clerk-target', {
      tenant: TENANT,
      headers: bearer(clerkToken),
    });
    assert.equal(removed.statusCode, 403);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'clerk-target', scopeId: TENANT } });
    assert.equal(grants.length, 1);
  });
});
describe('an actor whose membership is gone answers the membership refusal', () => {
  let box: Harness;
  let ownerToken: string;

  before(async () => {
    box = await startApp();
    ownerToken = await bootstrapWorkspace(box, 'owner-1', TENANT);
  });

  after(async () => {
    await box.app.stop();
  });

  it('an admin removed inside their own invite window answers 403 with the membership detail', async () => {
    const adminToken = await join(box, ownerToken, 'removed-admin', 'admin');
    // The admin's invite parks at its version read; the removal of the ADMIN
    // lands inside that window. The fence's row-decided check re-reads the
    // actor's grant first and finds it gone.
    gateNextWorkspaceRead(box, async () => {
      const removed = await call(box, 'DELETE', '/members/removed-admin', {
        tenant: TENANT,
        headers: bearer(ownerToken),
      });
      assert.equal(removed.statusCode, 204);
    });
    await seedUser(box, 'post-removed-guest', 'post-removed@acme.test');
    const invited = await invite(box, adminToken, 'post-removed@acme.test', 'viewer');
    assert.equal(invited.statusCode, 403);
    const detail = invited.json<{ detail?: string }>().detail ?? '';
    assert.match(detail, /You are not a member of this workspace/);
    const pending = await box.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId: TENANT, email: 'post-removed@acme.test' } });
    assert.equal(pending.length, 0);
  });
});

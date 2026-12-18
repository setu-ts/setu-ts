/**
 * The members routes: the owner rules, the escalation rules on change and
 * remove (D4), the last-owner protection, and D5's revocation of a removed
 * member's pending invitations.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  bearer,
  call,
  invite,
  lastInvitedLinkParts,
  seedUser,
  signIn,
  startApp,
  TENANT,
} from './support/app.ts';
import type { Harness } from './support/app.ts';
import { CAPABILITIES } from '@setu-ts/common';
import { ROLE_GRANTS_ENTITY, INVITATIONS_ENTITY } from '../src/modules/entities.ts';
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

  it('transfers ownership: a second owner joins, then the first leaves (D1)', async () => {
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

  it('refuses changing a member to a role the actor does not cover (D4, new role)', async () => {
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

  it('refuses re-rolling a member whose CURRENT role the actor does not cover (D4, current)', async () => {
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

  it('refuses removing a member whose CURRENT role the actor does not cover (D4, current)', async () => {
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

    // Changing them is refused: the CURRENT role's permissions are unknown,
    // so the escalation check cannot run (the message names the way out).
    const changed = await call(box, 'PATCH', '/members/ghost-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { role: 'member' },
    });
    assert.equal(changed.statusCode, 409);
    assert.match(changed.body ?? '', /remove them instead/);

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

  it('revokes the pending invitations a removed member sent (D5)', async () => {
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
});

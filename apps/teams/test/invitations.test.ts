/**
 * The invitation lifecycle over the real app: a mailed link joins a member,
 * and every way the link should stop working does.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { CAPABILITIES } from '@setu-ts/common';
import type { ISignedValues } from '@setu-ts/common';
import {
  bearer,
  call,
  invite,
  lastInvitedLink,
  lastInvitedLinkParts,
  seedUser,
  signIn,
  startApp,
  TENANT,
  TEAMS_PUBLIC_URL,
  waitForExpiry,
} from './support/app.ts';
import type { Harness } from './support/app.ts';
import type { CallResponse } from './support/app.ts';
import { INVITATION_TOKEN_PURPOSE } from '../src/modules/invitations/invitations.service.ts';
import { INVITATIONS_ENTITY, ROLE_GRANTS_ENTITY } from '../src/modules/entities.ts';
import type { Invitation, RoleGrant } from '../src/modules/entities.ts';

/** Accepts the most recently mailed invitation as a user. */
async function acceptLast(
  box: Harness,
  token: string,
  parts?: { invitationId: string; token: string },
): Promise<CallResponse> {
  const linkParts = parts ?? lastInvitedLinkParts(box);
  return await call(box, 'POST', '/invitations/accept', {
    tenant: TENANT,
    headers: bearer(token),
    body: { invitationId: linkParts.invitationId, token: linkParts.token },
  });
}

describe('the invitation lifecycle', () => {
  let box: Harness;
  let ownerToken: string;
  let inviteeToken: string;

  before(async () => {
    box = await startApp();
    await seedUser(box, 'owner-1', 'owner@acme.test');
    await seedUser(box, 'invitee-1', 'invitee@acme.test');
    ownerToken = await signIn(box, 'owner-1');
    inviteeToken = await signIn(box, 'invitee-1');
    const created = await call(box, 'POST', '/workspaces', {
      headers: bearer(ownerToken),
      body: { id: TENANT, name: 'Acme' },
    });
    assert.equal(created.statusCode, 201);
  });

  after(async () => {
    await box.app.stop();
  });

  it('invites, mails the link, and the acceptance joins the member with the invited role', async () => {
    const created = await call(box, 'POST', '/invitations', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { email: 'invitee@acme.test', role: 'viewer' },
    });
    assert.equal(created.statusCode, 201);
    const body = created.json<Record<string, unknown>>();
    assert.equal(body['status'], 'pending');

    // The token exists ONLY in the mail: not in the response body.
    const { token } = lastInvitedLinkParts(box);
    assert.equal(JSON.stringify(created.body).includes(token), false);
    const link = lastInvitedLink(box);
    assert.ok(link.startsWith(`${TEAMS_PUBLIC_URL}/invitations/accept?invitation=`));

    const accepted = await acceptLast(box, inviteeToken);
    assert.equal(accepted.statusCode, 200);
    assert.equal(accepted.json<Record<string, unknown>>()['status'], 'accepted');

    const members = await call(box, 'GET', '/members', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(members.statusCode, 200);
    const listed = members.json<Array<Record<string, unknown>>>();
    const invitee = listed.find((row) => row['userId'] === 'invitee-1');
    assert.notEqual(invitee, undefined);
    assert.equal(invitee?.['role'], 'viewer');

    // The grant takes effect: `viewer` reads projects but cannot write them.
    const projects = await call(box, 'GET', '/projects', {
      tenant: TENANT,
      headers: bearer(inviteeToken),
    });
    assert.equal(projects.statusCode, 200);
    const denied = await call(box, 'POST', '/projects', {
      tenant: TENANT,
      headers: bearer(inviteeToken),
      body: { name: 'Nope' },
    });
    assert.equal(denied.statusCode, 403);
  });

  it('refuses a replayed token, exactly once writing the grant', async () => {
    const invited = await invite(box, ownerToken, 'replay@acme.test', 'member');
    assert.equal(invited.statusCode, 201);
    await seedUser(box, 'replay-1', 'replay@acme.test');
    const replayToken = await signIn(box, 'replay-1');
    const parts = lastInvitedLinkParts(box);
    const first = await acceptLast(box, replayToken, parts);
    assert.equal(first.statusCode, 200);
    const second = await acceptLast(box, replayToken, parts);
    assert.equal(second.statusCode >= 400, true);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'replay-1', scopeId: TENANT } });
    assert.equal(grants.length, 1);
  });

  it('answers 410 for an expired token', async () => {
    const invited = await invite(box, ownerToken, 'expired@acme.test', 'viewer');
    assert.equal(invited.statusCode, 201);
    const invitationId = String(invited.json<Record<string, unknown>>()['id']);
    // Signed with a one-second TTL through the app's own signed-values
    // service, bound to the row exactly as the service binds it.
    const signed = box.app.services.get<ISignedValues>(CAPABILITIES.SIGNED_VALUES);
    const token = await signed.sign(
      INVITATION_TOKEN_PURPOSE,
      { invitationId, tenantId: TENANT },
      { expiresIn: 1, bind: `${invitationId}:pending` },
    );
    await waitForExpiry(box, token, `${invitationId}:pending`);
    await seedUser(box, 'expired-1', 'expired@acme.test');
    const expiredToken = await signIn(box, 'expired-1');
    const response = await call(box, 'POST', '/invitations/accept', {
      tenant: TENANT,
      headers: bearer(expiredToken),
      body: { invitationId, token },
    });
    assert.equal(response.statusCode, 410);
    assert.match(
      String(response.json<Record<string, unknown>>()['detail']),
      /^invitation-token-expired:/,
    );
  });

  it('refuses a revoked invitation\u2019s token', async () => {
    const invited = await invite(box, ownerToken, 'revoked@acme.test', 'viewer');
    assert.equal(invited.statusCode, 201);
    const invitationId = String(invited.json<Record<string, unknown>>()['id']);
    const parts = lastInvitedLinkParts(box);
    const revoked = await call(box, 'DELETE', `/invitations/${invitationId}`, {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(revoked.statusCode, 204);
    await seedUser(box, 'revoked-1', 'revoked@acme.test');
    const revokedToken = await signIn(box, 'revoked-1');
    const response = await acceptLast(box, revokedToken, parts);
    assert.equal(response.statusCode, 400);
    const row = await box.db.getRepository<Invitation>(INVITATIONS_ENTITY).findById(invitationId);
    assert.equal(row?.status, 'revoked');
  });

  it('answers 400 for a tampered token, naming the problem, leaking nothing', async () => {
    const invited = await invite(box, ownerToken, 'tampered@acme.test', 'viewer');
    assert.equal(invited.statusCode, 201);
    const invitationId = String(invited.json<Record<string, unknown>>()['id']);
    const { token } = lastInvitedLinkParts(box);
    const tampered = `${token.slice(0, 12)}X${token.slice(13)}`;
    const response = await call(box, 'POST', '/invitations/accept', {
      tenant: TENANT,
      headers: bearer(await signIn(box, 'owner-1')),
      body: { invitationId, token: tampered },
    });
    assert.equal(response.statusCode, 400);
    const detail = String(response.json<Record<string, unknown>>()['detail']);
    assert.equal(
      detail.startsWith('invitation-token-invalid:') ||
        detail.startsWith('invitation-token-malformed:'),
      true,
    );
    assert.equal(response.body?.includes(token), false);
    assert.equal(response.body?.includes('tampered@acme.test'), false);
  });

  it('refuses a token for tenant A used under tenant B', async () => {
    const invited = await invite(box, ownerToken, 'foreign@acme.test', 'viewer');
    assert.equal(invited.statusCode, 201);
    const invitationId = String(invited.json<Record<string, unknown>>()['id']);
    const { token } = lastInvitedLinkParts(box);
    await seedUser(box, 'foreign-1', 'foreign@acme.test');
    const foreignToken = await signIn(box, 'foreign-1');
    const response = await call(box, 'POST', '/invitations/accept', {
      tenant: 'other-tenant',
      headers: bearer(foreignToken),
      body: { invitationId, token },
    });
    assert.equal(response.statusCode, 400);
    assert.match(
      String(response.json<Record<string, unknown>>()['detail']),
      /^invitation-token-invalid:/,
    );
  });

  it('refuses a user whose email differs from the invited address with 403', async () => {
    const invited = await invite(box, ownerToken, 'wanted@acme.test', 'viewer');
    assert.equal(invited.statusCode, 201);
    const parts = lastInvitedLinkParts(box);
    await seedUser(box, 'other-1', 'other@acme.test');
    const otherToken = await signIn(box, 'other-1');
    const response = await acceptLast(box, otherToken, parts);
    assert.equal(response.statusCode, 403);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'other-1', scopeId: TENANT } });
    assert.equal(grants.length, 0);
    const invitations = await box.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId: TENANT, email: 'wanted@acme.test' } });
    assert.equal(invitations[0]?.status, 'pending');
  });

  it('lets exactly one of two concurrent accepts through', async () => {
    const invited = await invite(box, ownerToken, 'raced@acme.test', 'viewer');
    assert.equal(invited.statusCode, 201);
    await seedUser(box, 'raced-1', 'raced@acme.test');
    const racedToken = await signIn(box, 'raced-1');
    const parts = lastInvitedLinkParts(box);
    const [first, second] = await Promise.all([
      acceptLast(box, racedToken, parts),
      acceptLast(box, racedToken, parts),
    ]);
    const statuses = [first.statusCode, second.statusCode].sort((a, b) => a - b);
    assert.equal(statuses[0], 200);
    assert.equal((statuses[1] ?? 0) >= 400, true);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'raced-1', scopeId: TENANT } });
    assert.equal(grants.length, 1);
  });

  it('refuses inviting an unknown role, a second pending invite, and an existing member', async () => {
    const unknown = await call(box, 'POST', '/invitations', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { email: 'anyone@acme.test', role: 'wizard' },
    });
    assert.equal(unknown.statusCode, 400);

    const pendingFirst = await invite(box, ownerToken, 'pending-twice@acme.test', 'viewer');
    assert.equal(pendingFirst.statusCode, 201);
    const second = await call(box, 'POST', '/invitations', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { email: 'pending-twice@acme.test', role: 'viewer' },
    });
    assert.equal(second.statusCode, 409);

    await seedUser(box, 'member-1', 'member@acme.test');
    const memberInvited = await invite(box, ownerToken, 'member@acme.test', 'viewer');
    assert.equal(memberInvited.statusCode, 201);
    const memberToken = await signIn(box, 'member-1');
    const accepted = await acceptLast(box, memberToken);
    assert.equal(accepted.statusCode, 200);
    const again = await call(box, 'POST', '/invitations', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { email: 'member@acme.test', role: 'viewer' },
    });
    assert.equal(again.statusCode, 409);
    // Nothing was written by the refusals: one pending row for the doubled
    // email, exactly one grant for the existing member.
    const doubled = await box.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId: TENANT, email: 'pending-twice@acme.test' } });
    assert.equal(doubled.length, 1);
    const memberGrants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'member-1', scopeId: TENANT } });
    assert.equal(memberGrants.length, 1);
  });

  it('lets exactly one of two concurrent invites through, leaving one pending row', async () => {
    const email = 'raced-invite@acme.test';
    const headers = bearer(ownerToken);
    const [first, second] = await Promise.all([
      call(box, 'POST', '/invitations', {
        tenant: TENANT,
        headers,
        body: { email, role: 'viewer' },
      }),
      call(box, 'POST', '/invitations', {
        tenant: TENANT,
        headers,
        body: { email, role: 'viewer' },
      }),
    ]);
    const statuses = [first.statusCode, second.statusCode].sort((a, b) => a - b);
    assert.equal(statuses[0], 201);
    assert.equal(statuses[1], 409);
    const pending = await box.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId: TENANT, email, status: 'pending' } });
    assert.equal(pending.length, 1);
  });

  it('writes exactly one grant when two invitations for one email are accepted concurrently', async () => {
    // Two PENDING invitations for one email, seeded directly: the invite
    // route refuses a second pending row, so the pair arrives the way a
    // historical race could have left it.
    const runtime = box.app.services.get(CAPABILITIES.RUNTIME);
    const signed = box.app.services.get<ISignedValues>(CAPABILITIES.SIGNED_VALUES);
    const invitations = box.db.getRepository<Invitation>(INVITATIONS_ENTITY);
    const now = runtime.now();
    const seeds = await Promise.all([
      invitations.create({
        id: runtime.uuid(),
        tenantId: TENANT,
        email: 'double@acme.test',
        role: 'viewer',
        status: 'pending',
        invitedBy: 'owner-1',
        expiresAt: now + 48 * 3_600_000,
        createdAt: now,
      }),
      invitations.create({
        id: runtime.uuid(),
        tenantId: TENANT,
        email: 'double@acme.test',
        role: 'viewer',
        status: 'pending',
        invitedBy: 'owner-1',
        expiresAt: now + 48 * 3_600_000,
        createdAt: now,
      }),
    ]);
    const tokens = await Promise.all(
      seeds.map((row): Promise<string> =>
        signed.sign(
          INVITATION_TOKEN_PURPOSE,
          { invitationId: row.id, tenantId: TENANT },
          { expiresIn: '48h', bind: `${row.id}:pending` },
        ),
      ),
    );
    await seedUser(box, 'double-1', 'double@acme.test');
    const acceptorToken = await signIn(box, 'double-1');
    const [first, second] = await Promise.all(
      seeds.map((row, at) =>
        call(box, 'POST', '/invitations/accept', {
          tenant: TENANT,
          headers: bearer(acceptorToken),
          body: { invitationId: row.id, token: tokens[at] },
        }),
      ),
    );
    const statuses = [first.statusCode, second.statusCode].sort((a, b) => a - b);
    assert.equal(statuses[0], 200);
    assert.equal((statuses[1] ?? 0) >= 400, true);
    // D3: one grant per member — the second accept must not write past it.
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'double-1', scopeId: TENANT } });
    assert.equal(grants.length, 1);
  });
});

/**
 * The audit trail: a role change appears in `GET /audit` with the row's
 * before and after states, and the route is owner-only.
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

describe('the audit trail', () => {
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
    await seedUser(box, 'admin-1', 'admin@acme.test');
    const invited = await invite(box, ownerToken, 'admin@acme.test', 'admin');
    assert.equal(invited.statusCode, 201);
    adminToken = await signIn(box, 'admin-1');
    const parts = lastInvitedLinkParts(box);
    const accepted = await call(box, 'POST', '/invitations/accept', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { invitationId: parts.invitationId, token: parts.token },
    });
    assert.equal(accepted.statusCode, 200);
  });

  after(async () => {
    await box.app.stop();
  });

  it('shows a role change with its before and after states', async () => {
    const changed = await call(box, 'PATCH', '/members/admin-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { role: 'member' },
    });
    assert.equal(changed.statusCode, 200);

    const trail = await call(box, 'GET', '/audit', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(trail.statusCode, 200);
    const entries = trail.json<Array<Record<string, unknown>>>();
    const change = entries.find(
      (entry) => entry['resource'] === 'RoleGrant' && entry['action'] === 'update',
    );
    assert.notEqual(change, undefined);
    const before = change?.['before'] as Record<string, unknown>;
    const afterState = change?.['after'] as Record<string, unknown>;
    assert.equal(before['role'], 'admin');
    assert.equal(afterState['role'], 'member');
    assert.equal(afterState['scopeId'], TENANT);
  });

  it('is owner-only: an admin gets 403', async () => {
    const refused = await call(box, 'GET', '/audit', {
      tenant: TENANT,
      headers: bearer(adminToken),
    });
    assert.equal(refused.statusCode, 403);
  });
});

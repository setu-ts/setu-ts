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
import { CAPABILITIES } from '@setu-ts/common';
import { AUDIT_TABLE } from '../src/modules/entities.ts';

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

  it('with more rows than the scan bound, shows the most recent changes only', async () => {
    // One real change, then a trail with MORE watched-entity rows newer than
    // it than the scan bound covers: the change sits outside the newest-1 000
    // window the view scans, while a seeded newest entry stays inside it.
    const changed = await call(box, 'PATCH', '/members/admin-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { role: 'member' },
    });
    assert.equal(changed.statusCode, 200);

    const runtime = box.app.services.get(CAPABILITIES.RUNTIME);
    const audit = box.db.getRepository<Record<string, unknown>>(AUDIT_TABLE);
    // Read after the change above: every seeded timestamp is strictly newer
    // than it, whatever the wall clock did between the requests.
    const now = runtime.now();
    // 1 001 foreign-tenant rows: they match the scan's watched-entity filter
    // but not the view's tenant filter, and they push the change above past
    // the scan bound.
    for (let at = 0; at < 1_001; at += 1) {
      await audit.create({
        id: runtime.uuid(),
        timestamp: now + 1,
        action: 'update',
        resource: 'RoleGrant',
        resource_id: `filler-grant-${at}`,
        user_id: null,
        result: 'success',
        before: JSON.stringify({ scopeId: 'filler-tenant' }),
        after: JSON.stringify({ scopeId: 'filler-tenant' }),
        metadata: null,
      });
    }
    // One this-workspace row NEWER than every filler: the newest entry the
    // bounded scan must still return.
    await audit.create({
      id: runtime.uuid(),
      timestamp: now + 2_000,
      action: 'update',
      resource: 'RoleGrant',
      resource_id: 'seeded-newest-grant',
      user_id: null,
      result: 'success',
      before: JSON.stringify({ scopeId: TENANT, role: 'member' }),
      after: JSON.stringify({ scopeId: TENANT, role: 'admin' }),
      metadata: null,
    });

    const trail = await call(box, 'GET', '/audit', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(trail.statusCode, 200);
    const entries = trail.json<Array<Record<string, unknown>>>();
    // At most the view's cap, newest first.
    assert.equal(entries.length <= 200, true);
    // The newest entry is still returned…
    assert.equal(
      entries.some((entry) => entry['resourceId'] === 'seeded-newest-grant'),
      true,
    );
    // …and the real change the 1 001 newer rows pushed out of the scan
    // window is not listed any more (the trail keeps it; the view shows the
    // recent ones only).
    const pushedOut = entries.find(
      (entry) => (entry['after'] as Record<string, unknown>)?.['role'] === 'member',
    );
    assert.equal(pushedOut, undefined);
  });
});

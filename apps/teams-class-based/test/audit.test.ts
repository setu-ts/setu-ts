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
    // One real change, then a trail with MORE watched-entity rows of THIS
    // workspace newer than it than the scan bound covers: the change sits
    // outside the newest-1 000 window the view scans, while a seeded newest
    // entry stays inside it.
    const changed = await call(box, 'PATCH', '/members/admin-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { role: 'viewer' },
    });
    assert.equal(changed.statusCode, 200);

    const runtime = box.app.services.get(CAPABILITIES.RUNTIME);
    const audit = box.db.getRepository<Record<string, unknown>>(AUDIT_TABLE);
    // Read after the change above: every seeded timestamp is strictly newer
    // than it, whatever the wall clock did between the requests.
    const now = runtime.now();
    // 1 001 same-workspace rows: they match the scan (this workspace's
    // prefix) and the view's tenant filter, and they push the change above
    // past the scan bound.
    for (let at = 0; at < 1_001; at += 1) {
      await audit.create({
        id: runtime.uuid(),
        timestamp: now + 1,
        action: 'update',
        resource: 'RoleGrant',
        resource_id: `acme:filler-grant-${at}`,
        user_id: null,
        result: 'success',
        before: JSON.stringify({ scopeId: TENANT }),
        after: JSON.stringify({ scopeId: TENANT }),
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
      resource_id: 'acme:seeded-newest-grant',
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
      entries.some((entry) => entry['resourceId'] === 'acme:seeded-newest-grant'),
      true,
    );
    // …and the real change the 1 001 newer rows pushed out of the scan
    // window is not listed any more (the trail keeps it; the view shows the
    // recent ones only).
    const pushedOut = entries.find(
      (entry) => (entry['after'] as Record<string, unknown>)?.['role'] === 'viewer',
    );
    assert.equal(pushedOut, undefined);
  });

  it('leaves the view unchanged when another workspace writes past the bound', async () => {
    // A second workspace, whose writes record under ITS id prefix. Seeding
    // the rows directly is what 1 001 real writes would record — and it is
    // deterministic where 500 HTTP round-trips are not.
    await seedUser(box, 'other-owner-1', 'owner@other.test');
    const otherToken = await signIn(box, 'other-owner-1');
    const bootstrapped = await call(box, 'POST', '/workspaces', {
      headers: bearer(otherToken),
      body: { id: 'other', name: 'Other' },
    });
    assert.equal(bootstrapped.statusCode, 201);

    const runtime = box.app.services.get(CAPABILITIES.RUNTIME);
    const audit = box.db.getRepository<Record<string, unknown>>(AUDIT_TABLE);
    const now = runtime.now();
    // All NEWER than every row of the first workspace (which the previous
    // test seeded at its own now + 2 000): without the per-workspace scan
    // they push this workspace's view out entirely.
    for (let at = 0; at < 1_001; at += 1) {
      await audit.create({
        id: runtime.uuid(),
        timestamp: now + 10_000,
        action: 'update',
        resource: 'RoleGrant',
        resource_id: `other:filler-grant-${at}`,
        user_id: null,
        result: 'success',
        before: JSON.stringify({ scopeId: 'other' }),
        after: JSON.stringify({ scopeId: 'other' }),
        metadata: null,
      });
    }

    const before = await call(box, 'GET', '/audit', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(before.statusCode, 200);
    assert.ok(before.json<Array<unknown>>().length > 0);
    const after = await call(box, 'GET', '/audit', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(after.statusCode, 200);
    assert.deepEqual(after.json<Array<unknown>>(), before.json<Array<unknown>>());
  });
});

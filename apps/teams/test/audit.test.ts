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
import type { CallResponse, Harness } from './support/app.ts';
import { CAPABILITIES } from '@setu-ts/common';
import { AUDIT_TABLE, TENANT_ROLES_ENTITY } from '../src/modules/entities.ts';
import { permissionsOfCatalogueRole } from '../src/modules/catalogue.ts';
import {
  failNextTransactionCall,
  gateNextTransaction,
  gateNextWorkspaceRead,
} from './support/app.ts';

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

  it('shows refusals beside changes, and no number of refusals pushes a change out', async () => {
    const created = await call(box, 'POST', '/roles/flood-proof', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { permissions: ['projects:read'] },
    });
    assert.equal(created.statusCode, 201);
    // A real refusal: the admin may not create a role granting what it lacks.
    const refused = await call(box, 'POST', '/roles/flood-refused', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { permissions: ['billing:manage'] },
    });
    assert.equal(refused.statusCode, 403);
    // More refusal rows than the view shows, all newer than the change: an
    // admin can cause refusals in any number.
    const runtime = box.app.services.get(CAPABILITIES.RUNTIME);
    const audit = box.db.getRepository<Record<string, unknown>>(AUDIT_TABLE);
    const now = runtime.now();
    for (let at = 0; at < 210; at += 1) {
      await audit.create({
        id: runtime.uuid(),
        timestamp: now + 1 + at,
        action: 'role-create',
        resource: 'workspace',
        resource_id: `acme:refusal-flood-${at}`,
        user_id: 'admin-1',
        result: 'failure',
        before: null,
        after: null,
        metadata: JSON.stringify({ workspace: TENANT, reason: 'escalation' }),
      });
    }
    const trail = await call(box, 'GET', '/audit', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(trail.statusCode, 200);
    const entries = trail.json<Array<Record<string, unknown>>>();
    const failures = entries.filter((entry) => entry['result'] === 'failure');
    // Refusals are shown, capped apart from the changes…
    assert.equal(failures.length, 200);
    // …and the change older than every one of them is still listed.
    assert.equal(
      entries.some(
        (entry) =>
          entry['resource'] === 'TenantRole' &&
          (entry['after'] as Record<string, unknown> | null)?.['role'] === 'flood-proof',
      ),
      true,
    );
    // Newest first across both kinds.
    const stamps = entries.map((entry) => Number(entry['timestamp']));
    assert.deepEqual(
      stamps,
      [...stamps].sort((left, right) => right - left),
    );
  });

  it('orders by a timestamp the driver returns as a string or a bigint', async () => {
    // A `bigint` column comes back as a bigint or a string on some drivers;
    // the merged view still sorts it as a number.
    const runtime = box.app.services.get(CAPABILITIES.RUNTIME);
    await box.db.getRepository<Record<string, unknown>>(AUDIT_TABLE).create({
      id: runtime.uuid(),
      timestamp: String(runtime.now() + 5_000),
      action: 'role-create',
      resource: 'workspace',
      resource_id: 'acme:refusal-string-stamp',
      user_id: 'admin-1',
      result: 'failure',
      before: null,
      after: null,
      metadata: JSON.stringify({ workspace: TENANT, reason: 'escalation' }),
    });
    const trail = await call(box, 'GET', '/audit', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(trail.statusCode, 200);
    const entries = trail.json<Array<Record<string, unknown>>>();
    assert.equal(entries[0]?.['resourceId'], 'acme:refusal-string-stamp');
    assert.equal(typeof entries[0]?.['timestamp'], 'number');
    // …and one returned as a bigint.
    await box.db.getRepository<Record<string, unknown>>(AUDIT_TABLE).create({
      id: runtime.uuid(),
      timestamp: BigInt(runtime.now() + 6_000),
      action: 'role-create',
      resource: 'workspace',
      resource_id: 'acme:refusal-bigint-stamp',
      user_id: 'admin-1',
      result: 'failure',
      before: null,
      after: null,
      metadata: JSON.stringify({ workspace: TENANT, reason: 'escalation' }),
    });
    const again = await call(box, 'GET', '/audit', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    const bigintEntries = again.json<Array<Record<string, unknown>>>();
    assert.equal(bigintEntries[0]?.['resourceId'], 'acme:refusal-bigint-stamp');
    assert.equal(typeof bigintEntries[0]?.['timestamp'], 'number');
    const stamps = bigintEntries.map((entry) => Number(entry['timestamp']));
    assert.deepEqual(
      stamps,
      [...stamps].sort((left, right) => right - left),
    );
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
    // At most the view's cap of changes (refusals are capped apart).
    assert.equal(entries.filter((entry) => entry['result'] !== 'failure').length <= 200, true);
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

  it('leaves the view unchanged when neighbouring workspaces write past the bound', async () => {
    // The id window's EDGES are the subject: workspaces whose ids sit next to
    // `acme` in code-point order (`acme-x` sorts below `acme:`, `acmea` above
    // `acme;`, `acmd` below the whole window) must never enter the view, and
    // the owner's own entries must survive their writes.
    const neighbours = ['acme-x', 'acmea', 'acmd', 'other'];
    await seedUser(box, 'neighbour-owner-1', 'owner@neighbours.test');
    const neighbourToken = await signIn(box, 'neighbour-owner-1');
    for (const id of neighbours) {
      const bootstrapped = await call(box, 'POST', '/workspaces', {
        headers: bearer(neighbourToken),
        body: { id, name: id },
      });
      assert.equal(bootstrapped.statusCode, 201);
    }

    const runtime = box.app.services.get(CAPABILITIES.RUNTIME);
    const audit = box.db.getRepository<Record<string, unknown>>(AUDIT_TABLE);
    // The owner's view BEFORE the neighbours write anything.
    const before = await call(box, 'GET', '/audit', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(before.statusCode, 200);
    assert.ok(before.json<Array<unknown>>().length > 0);

    // More than the scan bound of rows per neighbour, ALL newer than every
    // first-workspace row (which earlier tests seeded at most at their own
    // now + 6 000): without the per-workspace window in the query they push this
    // workspace's view out entirely. Seeding the rows directly is what real
    // writes would record, deterministic where HTTP round-trips are not.
    const now = runtime.now();
    for (const id of neighbours) {
      for (let at = 0; at < 1_001; at += 1) {
        await audit.create({
          id: runtime.uuid(),
          timestamp: now + 10_000,
          action: 'update',
          resource: 'RoleGrant',
          resource_id: `${id}:filler-grant-${at}`,
          user_id: null,
          result: 'success',
          before: JSON.stringify({ scopeId: id }),
          after: JSON.stringify({ scopeId: id }),
          metadata: null,
        });
      }
      // A refusal row whose ID sits inside THIS workspace's window (so the
      // query scans it) but whose metadata names the NEIGHBOUR as its
      // workspace: the view's after-scan check must refuse it, exactly as
      // it refuses an automatic row whose before/after name no tenant.
      await audit.create({
        id: runtime.uuid(),
        timestamp: now + 10_000,
        action: 'invite',
        resource: 'workspace',
        resource_id: `${TENANT}:refusal-forged-${id}`,
        user_id: 'neighbour-actor',
        result: 'failure',
        before: null,
        after: null,
        metadata: JSON.stringify({ workspace: id, reason: 'duplicate-invitation' }),
      });
    }

    const after = await call(box, 'GET', '/audit', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(after.statusCode, 200);
    const entries = after.json<Array<Record<string, unknown>>>();
    // The owner's view is byte-for-byte what it was before the neighbours
    // wrote 4 x 1 001 rows past the bound.
    assert.deepEqual(entries, before.json<Array<unknown>>());
    // No entry from any neighbour — including the ids at the window's edges —
    // appears in the view.
    for (const id of neighbours) {
      assert.equal(
        entries.some((entry) => String(entry['resourceId']).startsWith(`${id}:`)),
        false,
      );
    }
    // A refusal row naming a neighbour as its workspace never enters the
    // view, whatever its id prefix says.
    for (const id of neighbours) {
      assert.equal(
        entries.some((entry) => String(entry['resourceId']) === `${TENANT}:refusal-forged-${id}`),
        false,
      );
      assert.equal(
        entries.some((entry) => {
          const metadata = entry['metadata'] as Record<string, unknown> | null;
          return metadata?.['workspace'] === id;
        }),
        false,
      );
    }
    // …and the owner's own entries do.
    assert.equal(
      entries.every((entry) => String(entry['resourceId']).startsWith(`${TENANT}:`)),
      true,
    );
  });
});

describe('attribution, refusal entries and signing', () => {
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

  /** The trail's raw rows (typed loosely — the audit table is plugin-owned). */
  function rawRows(): Promise<Record<string, unknown>[]> {
    return box.db.getRepository<Record<string, unknown>>(AUDIT_TABLE).findAll();
  }

  it('attributes every recorded row to the acting principal', async () => {
    const rows = await rawRows();
    const grantCreates = rows.filter(
      (row) => row['resource'] === 'RoleGrant' && row['action'] === 'create',
    );
    const subjects = new Set(grantCreates.map((row) => row['user_id']));
    assert.equal(subjects.has('owner-1'), true);
    assert.equal(subjects.has('admin-1'), true);
    // change role (RoleGrant update by owner-1)
    const changed = await call(box, 'PATCH', '/members/admin-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { role: 'member' },
    });
    assert.equal(changed.statusCode, 200);
    const updates = (await rawRows()).filter(
      (row) => row['resource'] === 'RoleGrant' && row['action'] === 'update',
    );
    assert.equal(
      updates.every((row) => row['user_id'] === 'owner-1'),
      true,
    );
  });

  it('leaves no data-change row for a write the fence rolled back', async () => {
    // A second owner exists, so the actor's own demotion inside their
    // change-role window is allowed — and the fence's row-decided authority
    // check then refuses the stale change (403) and rolls it back. No
    // RoleGrant data-change row may survive the rollback.
    const promoted = await call(box, 'PATCH', '/members/admin-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { role: 'owner' },
    });
    assert.equal(promoted.statusCode, 200);

    const before = await rawRows();
    gateNextWorkspaceRead(box, async () => {
      const demoted = await call(box, 'PATCH', '/members/owner-1', {
        tenant: TENANT,
        headers: bearer(adminToken),
        body: { role: 'viewer' },
      });
      assert.equal(demoted.statusCode, 200);
    });
    const changed = await call(box, 'PATCH', '/members/admin-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { role: 'member' },
    });
    assert.equal(changed.statusCode, 403);
    // The in-fence authority refusal leaves its entry, naming the cause.
    const authorityRows = (await rawRows()).filter(
      (row) => row['result'] === 'failure' && row['user_id'] === 'owner-1',
    );
    const authorityMetadata = JSON.parse(String(authorityRows.at(-1)?.['metadata']));
    assert.equal(authorityMetadata['reason'], 'authority');
    // The entry names the role the change was about, never the demoted
    // actor's own role (which the error carries as `actorRole`).
    assert.equal(authorityMetadata['role'], 'member');
    const after = await rawRows();
    // The parked write targeted admin-1's grant: no recorded row may carry
    // it (the demotion's own row targets owner-1's grant — a real write).
    const grants = await box.db
      .getRepository<Record<string, unknown>>('RoleGrant')
      .findAll({ where: { subject: 'admin-1', scopeId: TENANT } });
    const adminGrantId = String(grants[0]?.['id']);
    const forAdminGrant = after.filter((row) => row['resource_id'] === adminGrantId);
    assert.equal(
      forAdminGrant.length,
      before.filter((row) => row['resource_id'] === adminGrantId).length,
    );
  });

  it('records a refusal entry with the actor, reason and role', async () => {
    // admin-1 (owner) brings admin-2 in as an admin, whose escalation attempt
    // (granting `owner`, which carries `billing:manage`) refuses.
    await seedUser(box, 'admin-2', 'admin-two@acme.test');
    const invited = await invite(box, adminToken, 'admin-two@acme.test', 'admin');
    assert.equal(invited.statusCode, 201);
    const adminTwoToken = await signIn(box, 'admin-2');
    const parts = lastInvitedLinkParts(box);
    const accepted = await call(box, 'POST', '/invitations/accept', {
      tenant: TENANT,
      headers: bearer(adminTwoToken),
      body: { invitationId: parts.invitationId, token: parts.token },
    });
    assert.equal(accepted.statusCode, 200);

    await seedUser(box, 'refused-1', 'refused@acme.test');
    const beforeRefusals = (await rawRows()).filter(
      (row) => row['result'] === 'failure' && row['user_id'] === 'admin-2',
    ).length;
    const refused = await invite(box, adminTwoToken, 'refused@acme.test', 'owner');
    assert.equal(refused.statusCode, 403);
    const rows = await rawRows();
    const refusals = rows.filter(
      (row) => row['result'] === 'failure' && row['user_id'] === 'admin-2',
    );
    // EXACTLY one new failure entry for the refused attempt — no more.
    assert.equal(refusals.length, beforeRefusals + 1);
    const metadata = JSON.parse(String(refusals.at(-1)?.['metadata']));
    assert.equal(metadata['workspace'], TENANT);
    assert.equal(metadata['reason'], 'escalation');
    assert.equal(metadata['role'], 'owner');
    const invitations = await box.db
      .getRepository<Record<string, unknown>>('Invitation')
      .findAll({ where: { tenantId: TENANT, email: 'refused@acme.test' } });
    assert.equal(invitations.length, 0);
  });

  it('attributes custom-role writes, removals and leaves to their actors', async () => {
    // Custom role create/edit/delete by admin-1 (owner): TenantRole rows.
    const created = await call(box, 'POST', '/roles/auditor', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { permissions: ['projects:read', 'projects:write'] },
    });
    assert.equal(created.statusCode, 201);
    const edited = await call(box, 'PUT', '/roles/auditor', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { permissions: ['projects:read'] },
    });
    assert.equal(edited.statusCode, 200);
    const deleted = await call(box, 'DELETE', '/roles/auditor', {
      tenant: TENANT,
      headers: bearer(adminToken),
    });
    assert.equal(deleted.statusCode, 204);
    const rows = await rawRows();
    const roleRows = rows.filter((row) => row['resource'] === 'TenantRole');
    assert.equal(roleRows.length > 0, true);
    assert.equal(
      roleRows.every((row) => row['user_id'] === 'admin-1'),
      true,
    );

    // A member leaves: their grant's delete row carries THEIR subject.
    await seedUser(box, 'leave-1', 'leave@acme.test');
    const leaveInvited = await invite(box, adminToken, 'leave@acme.test', 'member');
    assert.equal(leaveInvited.statusCode, 201);
    const leaveToken = await signIn(box, 'leave-1');
    const leaveParts = lastInvitedLinkParts(box);
    const leaveAccepted = await call(box, 'POST', '/invitations/accept', {
      tenant: TENANT,
      headers: bearer(leaveToken),
      body: { invitationId: leaveParts.invitationId, token: leaveParts.token },
    });
    assert.equal(leaveAccepted.statusCode, 200);
    const left = await call(box, 'POST', '/members/me/leave', {
      tenant: TENANT,
      headers: bearer(leaveToken),
    });
    assert.equal(left.statusCode, 200);
    const afterLeave = await rawRows();
    const leaveDeletes = afterLeave.filter(
      (row) =>
        row['resource'] === 'RoleGrant' &&
        row['action'] === 'delete' &&
        row['user_id'] === 'leave-1',
    );
    assert.equal(leaveDeletes.length, 1);

    // A member is removed: the delete row carries the REMOVER's subject.
    await seedUser(box, 'removed-1', 'removed@acme.test');
    const removedInvited = await invite(box, adminToken, 'removed@acme.test', 'member');
    assert.equal(removedInvited.statusCode, 201);
    const removedToken = await signIn(box, 'removed-1');
    const removedParts = lastInvitedLinkParts(box);
    const removedAccepted = await call(box, 'POST', '/invitations/accept', {
      tenant: TENANT,
      headers: bearer(removedToken),
      body: { invitationId: removedParts.invitationId, token: removedParts.token },
    });
    assert.equal(removedAccepted.statusCode, 200);
    const removed = await call(box, 'DELETE', '/members/removed-1', {
      tenant: TENANT,
      headers: bearer(adminToken),
    });
    assert.equal(removed.statusCode, 204);
    const afterRemove = await rawRows();
    const removeDeletes = afterRemove.filter(
      (row) =>
        row['resource'] === 'RoleGrant' &&
        row['action'] === 'delete' &&
        row['user_id'] === 'admin-1' &&
        String(row['resource_id']).startsWith(`${TENANT}:`),
    );
    assert.equal(removeDeletes.length >= 1, true);

    // The bootstrap: the workspace creator's own grant is attributed too.
    const creates = rows.filter(
      (row) => row['resource'] === 'RoleGrant' && row['action'] === 'create',
    );
    const bootstraps = creates.filter((row) => row['user_id'] === 'owner-1');
    assert.equal(bootstraps.length >= 1, true);
  });

  it('removing an owner by a non-owner covering the permissions names the owner rule', async () => {
    // A custom role carrying every owner permission lets a non-owner pass
    // the escalation check — the refusal then comes from the owner rule,
    // and the entry must name THAT ('owner-rule', not 'escalation').
    const ownerPermissions = permissionsOfCatalogueRole('owner') ?? [];
    const created = await call(box, 'POST', '/roles/deputy', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { permissions: [...ownerPermissions] },
    });
    assert.equal(created.statusCode, 201);
    await seedUser(box, 'deputy-1', 'deputy@acme.test');
    const invited = await invite(box, adminToken, 'deputy@acme.test', 'deputy');
    assert.equal(invited.statusCode, 201);
    const deputyToken = await signIn(box, 'deputy-1');
    const parts = lastInvitedLinkParts(box);
    const accepted = await call(box, 'POST', '/invitations/accept', {
      tenant: TENANT,
      headers: bearer(deputyToken),
      body: { invitationId: parts.invitationId, token: parts.token },
    });
    assert.equal(accepted.statusCode, 200);

    const before = (await rawRows()).filter(
      (row) => row['result'] === 'failure' && row['user_id'] === 'deputy-1',
    ).length;
    const removed = await call(box, 'DELETE', '/members/admin-1', {
      tenant: TENANT,
      headers: bearer(deputyToken),
    });
    assert.equal(removed.statusCode, 403);
    const deputyRefusals = (await rawRows()).filter(
      (row) => row['result'] === 'failure' && row['user_id'] === 'deputy-1',
    );
    assert.equal(deputyRefusals.length, before + 1);
    const metadata = JSON.parse(String(deputyRefusals.at(-1)?.['metadata']));
    assert.equal(metadata['reason'], 'owner-rule');
    assert.equal(metadata['role'], 'owner');
  });

  it('two interleaved invitations by different actors each carry their own userId', async () => {
    await seedUser(box, 'conc-1', 'conc-one@acme.test');
    await seedUser(box, 'conc-2', 'conc-two@acme.test');
    const otherToken = await signIn(box, 'admin-2');
    // Both requests are in flight at once, deterministically: admin-1's
    // fence is parked at its version read while admin-2's invite runs to
    // completion INSIDE that window, so both writes interleave and the
    // attribution hook must keep the two request contexts apart.
    let secondResponse: CallResponse | undefined;
    gateNextWorkspaceRead(box, async () => {
      secondResponse = await call(box, 'POST', '/invitations', {
        tenant: TENANT,
        headers: bearer(otherToken),
        body: { email: 'conc-two@acme.test', role: 'member' },
      });
    });
    const firstResponse = await call(box, 'POST', '/invitations', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { email: 'conc-one@acme.test', role: 'member' },
    });
    assert.equal(firstResponse.statusCode, 201);
    assert.equal(secondResponse?.statusCode, 201);
    const rows = await rawRows();
    const invites = rows.filter(
      (row) =>
        row['resource'] === 'Invitation' &&
        row['action'] === 'create' &&
        String(row['after']).includes('conc-'),
    );
    const byEmail = new Map(
      invites.map((row) => {
        const after = JSON.parse(String(row['after']));
        return [String(after['email']), row['user_id']];
      }),
    );
    assert.equal(byEmail.get('conc-one@acme.test'), 'admin-1');
    assert.equal(byEmail.get('conc-two@acme.test'), 'admin-2');
  });
});

describe('a failure that is not a refusal leaves no entry', () => {
  let box: Harness;
  let ownerToken: string;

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
    const invited = await invite(box, ownerToken, 'admin@acme.test', 'member');
    assert.equal(invited.statusCode, 201);
    const adminToken = await signIn(box, 'admin-1');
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

  it('answers 500 and leaves NO failure row when the write itself fails', async () => {
    // The next in-transaction `RoleGrant.update` rejects with a plain
    // `Error('boom')` — a database outage or a bug, not a refusal. The
    // change-role fence rolls back and the error propagates as 500; the
    // trail gains NO `result: 'failure'` row, because nothing was refused.
    const before = (
      await box.db.getRepository<Record<string, unknown>>(AUDIT_TABLE).findAll()
    ).filter((row) => row['result'] === 'failure').length;
    failNextTransactionCall(box, 'RoleGrant', 'update');
    const changed = await call(box, 'PATCH', '/members/admin-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { role: 'viewer' },
    });
    assert.equal(changed.statusCode, 500);
    const after = (
      await box.db.getRepository<Record<string, unknown>>(AUDIT_TABLE).findAll()
    ).filter((row) => row['result'] === 'failure').length;
    assert.equal(after, before);
  });
});

describe('the last-owner refusal is recorded', () => {
  let box: Harness;
  let ownerToken: string;

  before(async () => {
    box = await startApp();
    await seedUser(box, 'owner-1', 'owner@acme.test');
    ownerToken = await signIn(box, 'owner-1');
    const created = await call(box, 'POST', '/workspaces', {
      headers: bearer(ownerToken),
      body: { id: TENANT, name: 'Acme' },
    });
    assert.equal(created.statusCode, 201);
  });

  after(async () => {
    await box.app.stop();
  });

  /** The trail's failure rows, newest last. */
  function failureRows(): Promise<Record<string, unknown>[]> {
    return box.db
      .getRepository<Record<string, unknown>>(AUDIT_TABLE)
      .findAll()
      .then((rows) => rows.filter((row) => row['result'] === 'failure'));
  }

  it('records a refusal entry for an invitation the fence refuses', async () => {
    // A second pending invitation to the same address is refused inside the
    // invite fence (409): the refusal entry is written outside the rolled-back
    // unit of work, attributed to the inviter, under the 'invite' action.
    await seedUser(box, 'dup-1', 'dup@acme.test');
    const first = await invite(box, ownerToken, 'dup@acme.test', 'member');
    assert.equal(first.statusCode, 201);
    const failures = async (): Promise<Record<string, unknown>[]> =>
      (await failureRows()).filter(
        (row) => row['action'] === 'invite' && row['user_id'] === 'owner-1',
      );
    const before = (await failures()).length;
    const second = await invite(box, ownerToken, 'dup@acme.test', 'member');
    assert.equal(second.statusCode, 409);
    const after = await failures();
    assert.equal(after.length, before + 1);
    const metadata = JSON.parse(String(after.at(-1)?.['metadata']));
    assert.equal(metadata['workspace'], TENANT);
    assert.equal(metadata['reason'], 'duplicate-invitation');
    assert.equal(metadata['role'], 'member');
  });

  it('records a refusal entry for a role name the workspace already defines', async () => {
    const first = await call(box, 'POST', '/roles/reviewer', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { permissions: ['projects:read'] },
    });
    assert.equal(first.statusCode, 201);
    const before = (await failureRows()).length;
    const again = await call(box, 'POST', '/roles/reviewer', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { permissions: ['projects:read'] },
    });
    assert.equal(again.statusCode, 409);
    const after = await failureRows();
    assert.equal(after.length, before + 1);
    const metadata = JSON.parse(String(after.at(-1)?.['metadata']));
    assert.equal(after.at(-1)?.['action'], 'role-create');
    assert.equal(metadata['reason'], 'role-exists');
    assert.equal(metadata['role'], 'reviewer');
  });

  it('names the role on a create refused inside the fence', async () => {
    // The same name appears outside the fence (a seed script, a route the
    // developer adds — the workspace version does not move) while this create
    // sits at its fence: the in-fence re-read refuses with 'role-exists', and
    // the entry names the role being created.
    gateNextTransaction(box, async () => {
      await box.db.getRepository<Record<string, unknown>>(TENANT_ROLES_ENTITY).create({
        id: `${TENANT}:racer:projects:read`,
        scopeType: 'tenant',
        scopeId: TENANT,
        role: 'racer',
        permission: 'projects:read',
        createdAt: 0,
      });
    });
    const before = (await failureRows()).length;
    const loser = await call(box, 'POST', '/roles/racer', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { permissions: ['projects:read'] },
    });
    assert.equal(loser.statusCode, 409);
    const after = await failureRows();
    assert.equal(after.length, before + 1);
    assert.equal(after.at(-1)?.['action'], 'role-create');
    const metadata = JSON.parse(String(after.at(-1)?.['metadata']));
    assert.equal(metadata['reason'], 'role-exists');
    assert.equal(metadata['role'], 'racer');
  });

  it('records a stale-state refusal when a role definition drifts under an invite', async () => {
    // A custom role's permissions change outside the fence (a seed script, a
    // route the developer adds) while an invite naming it sits at its fence:
    // the in-fence re-read of the definition refuses with 'stale-state'.
    const created = await call(box, 'POST', '/roles/drifter', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { permissions: ['projects:read'] },
    });
    assert.equal(created.statusCode, 201);
    await seedUser(box, 'drift-1', 'drift@acme.test');
    gateNextTransaction(box, async () => {
      const roles = box.db.getRepository<Record<string, unknown>>(TENANT_ROLES_ENTITY);
      await roles.create({
        id: `${TENANT}:drifter:projects:write`,
        scopeType: 'tenant',
        scopeId: TENANT,
        role: 'drifter',
        permission: 'projects:write',
        createdAt: 0,
      });
    });
    const before = (await failureRows()).length;
    const invited = await invite(box, ownerToken, 'drift@acme.test', 'drifter');
    assert.equal(invited.statusCode, 409);
    const after = await failureRows();
    assert.equal(after.length, before + 1);
    const metadata = JSON.parse(String(after.at(-1)?.['metadata']));
    assert.equal(after.at(-1)?.['action'], 'invite');
    assert.equal(metadata['reason'], 'stale-state');
    assert.equal(metadata['role'], 'drifter');
  });

  it('the sole owner leaving answers 409 and leaves exactly one refusal entry', async () => {
    const before = await failureRows();
    const left = await call(box, 'POST', '/members/me/leave', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(left.statusCode, 409);
    const after = await failureRows();
    assert.equal(after.length, before.length + 1);
    const entry = after.at(-1);
    assert.equal(entry?.['user_id'], 'owner-1');
    const metadata = JSON.parse(String(entry?.['metadata']));
    assert.equal(metadata['reason'], 'last-owner');
    assert.equal(metadata['role'], 'owner');
    assert.equal(metadata['workspace'], TENANT);
  });

  it('the sole owner demoting themselves answers 409 and leaves exactly one refusal entry', async () => {
    const before = await failureRows();
    const demoted = await call(box, 'PATCH', '/members/owner-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { role: 'viewer' },
    });
    assert.equal(demoted.statusCode, 409);
    const after = await failureRows();
    assert.equal(after.length, before.length + 1);
    const entry = after.at(-1);
    assert.equal(entry?.['user_id'], 'owner-1');
    const metadata = JSON.parse(String(entry?.['metadata']));
    assert.equal(metadata['reason'], 'last-owner');
    assert.equal(metadata['role'], 'owner');
    assert.equal(metadata['workspace'], TENANT);
  });
});

describe('a refusal-write failure still answers the original refusal', () => {
  it('answers 403 when the audit sink is down', async () => {
    // The audit logger is overridden with one whose `log` rejects; the
    // refusal recorder swallows the failure (warn) and the ORIGINAL 403
    // reaches the caller unchanged.
    const { overrideCapability, createTestApp } = await import('@setu-ts/testing');
    const { createApp } = await import('../setu.config.ts');
    const app = await createTestApp({
      app: createApp(),
      overrides: [
        overrideCapability(CAPABILITIES.AUDIT, {
          log: () => Promise.reject(new Error('audit sink down')),
        }),
      ],
    });
    try {
      const db = app.services.get(CAPABILITIES.DATABASE);
      const box = { app, db, mails: [] } as unknown as Harness;
      await seedUser(box, 'owner-1', 'owner@acme.test');
      const ownerToken = await signIn(box, 'owner-1');
      const created = await call(box, 'POST', '/workspaces', {
        headers: bearer(ownerToken),
        body: { id: TENANT, name: 'Acme' },
      });
      assert.equal(created.statusCode, 201);
      await seedUser(box, 'admin-1', 'admin@acme.test');
      const adminToken = await signIn(box, 'admin-1');
      const invited = await call(box, 'POST', '/invitations', {
        tenant: TENANT,
        headers: bearer(adminToken),
        body: { email: 'x@acme.test', role: 'owner' },
      });
      assert.equal(invited.statusCode, 403);
      const invitations = await db
        .getRepository<Record<string, unknown>>('Invitation')
        .findAll({ where: { tenantId: TENANT, email: 'x@acme.test' } });
      assert.equal(invitations.length, 0);
    } finally {
      await app.stop();
    }
  });
});

describe('the trail is signed and detects an edited row', () => {
  let box: Harness;
  let ownerToken: string;
  const KEYS = { 'teams-audit-v1': 'dev-only-teams-audit-key-0123456789abcdef' };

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
    const adminToken = await signIn(box, 'admin-1');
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

  it('verifies the read-back trail — and reports mac-mismatch for an edited row', async () => {
    const { verifyAuditEntries } = await import('@setu-ts/audit-plugin');
    const rows = await box.db.getRepository<Record<string, unknown>>(AUDIT_TABLE).findAll();
    const entries = rows.map((row) => ({
      id: String(row['id']),
      timestamp: Number(row['timestamp']),
      action: String(row['action']),
      resource: String(row['resource']),
      resourceId: row['resource_id'] === null ? undefined : String(row['resource_id']),
      userId: row['user_id'] === null ? undefined : String(row['user_id']),
      result: 'success',
      before: row['before'] === null ? undefined : JSON.parse(String(row['before'])),
      after: row['after'] === null ? undefined : JSON.parse(String(row['after'])),
      metadata: row['metadata'] === null ? undefined : JSON.parse(String(row['metadata'])),
      integrity: JSON.parse(String(row['integrity'])),
    })) as unknown as Parameters<typeof verifyAuditEntries>[0];
    const verdict = await verifyAuditEntries(entries, KEYS);
    assert.equal(verdict.valid, true);
    const edited = entries.map((entry, at) =>
      at === 0 ? { ...entry, after: { forged: true } } : entry,
    );
    const tampered = await verifyAuditEntries(edited, KEYS);
    assert.equal(tampered.valid, false);
    assert.equal(tampered.failures.length, 1);
    assert.equal(tampered.failures[0]?.reason, 'mac-mismatch');
    assert.equal(tampered.failures[0]?.id, entries[0]?.id);
  });
});

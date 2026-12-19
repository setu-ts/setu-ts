/**
 * Custom roles: the name grammar and reserved names, the escalation check on
 * every permission of a definition, the assignment taking effect, and the
 * delete refusals.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  bearer,
  call,
  gateNextWorkspaceRead,
  invite,
  lastInvitedLinkParts,
  seedUser,
  signIn,
  startApp,
  TENANT,
} from './support/app.ts';
import type { Harness } from './support/app.ts';
import { AUDIT_TABLE, ROLE_GRANTS_ENTITY, TENANT_ROLES_ENTITY } from '../src/modules/entities.ts';
import type { RoleGrant, TenantRole } from '../src/modules/entities.ts';

describe('custom roles', () => {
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

  /** The newest failure entry for an action, its metadata parsed. */
  async function lastRefusal(action: string): Promise<Record<string, unknown> | undefined> {
    const rows = (
      await box.db.getRepository<Record<string, unknown>>(AUDIT_TABLE).findAll()
    ).filter((row) => row['result'] === 'failure' && row['action'] === action);
    const last = rows.at(-1);
    return last === undefined ? undefined : JSON.parse(String(last['metadata']));
  }

  it('creates a role, assigns it, and its permission takes effect', async () => {
    const created = await call(box, 'POST', '/roles/reader', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { permissions: ['projects:read'] },
    });
    assert.equal(created.statusCode, 201);
    assert.deepEqual(created.json<Record<string, unknown>>()['permissions'], ['projects:read']);

    await seedUser(box, 'reader-1', 'reader@acme.test');
    const invited = await invite(box, ownerToken, 'reader@acme.test', 'reader');
    assert.equal(invited.statusCode, 201);
    const readerToken = await signIn(box, 'reader-1');
    const parts = lastInvitedLinkParts(box);
    const accepted = await call(box, 'POST', '/invitations/accept', {
      tenant: TENANT,
      headers: bearer(readerToken),
      body: { invitationId: parts.invitationId, token: parts.token },
    });
    assert.equal(accepted.statusCode, 200);

    const projects = await call(box, 'GET', '/projects', {
      tenant: TENANT,
      headers: bearer(readerToken),
    });
    assert.equal(projects.statusCode, 200);
    const denied = await call(box, 'POST', '/projects', {
      tenant: TENANT,
      headers: bearer(readerToken),
      body: { name: 'Nope' },
    });
    assert.equal(denied.statusCode, 403);
  });

  it('refuses deleting a role while a member holds it, then allows it after unassigning', async () => {
    const whileAssigned = await call(box, 'DELETE', '/roles/reader', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(whileAssigned.statusCode, 409);
    const inUse = await lastRefusal('role-delete');
    assert.equal(inUse?.['reason'], 'role-in-use');
    assert.equal(inUse?.['role'], 'reader');

    const removed = await call(box, 'DELETE', '/members/reader-1', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(removed.statusCode, 204);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'reader-1', scopeId: TENANT } });
    assert.equal(grants.length, 0);

    const deleted = await call(box, 'DELETE', '/roles/reader', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(deleted.statusCode, 204);
    const rows = await box.db
      .getRepository<TenantRole>(TENANT_ROLES_ENTITY)
      .findAll({ where: { scopeId: TENANT, role: 'reader' } });
    assert.equal(rows.length, 0);
  });

  it('refuses deleting a role a pending invitation names', async () => {
    const created = await call(box, 'POST', '/roles/greeter', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { permissions: ['members:read'] },
    });
    assert.equal(created.statusCode, 201);
    await seedUser(box, 'soon-1', 'soon@acme.test');
    const pending = await invite(box, ownerToken, 'soon@acme.test', 'greeter');
    assert.equal(pending.statusCode, 201);

    const deleted = await call(box, 'DELETE', '/roles/greeter', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(deleted.statusCode, 409);

    // Clean up: revoke the invitation, then the deletion goes through.
    const revoked = await call(
      box,
      'DELETE',
      `/invitations/${String(pending.json<Record<string, unknown>>()['id'])}`,
      {
        tenant: TENANT,
        headers: bearer(ownerToken),
      },
    );
    assert.equal(revoked.statusCode, 204);
    const afterRevoke = await call(box, 'DELETE', '/roles/greeter', {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.equal(afterRevoke.statusCode, 204);
  });

  it('refuses a catalogue name, an unknown permission, duplicates and an empty list', async () => {
    const cases: Array<{ name: string; permissions: string[]; problem: RegExp }> = [
      { name: 'owner', permissions: ['members:read'], problem: /reserved by the built-in roles/ },
      { name: 'Member', permissions: ['members:read'], problem: /role name is lowercase/ },
      { name: '-lead', permissions: ['members:read'], problem: /role name is lowercase/ },
      { name: 'shady', permissions: ['invoices:send'], problem: /Unknown permissions/ },
      { name: 'dupe', permissions: ['members:read', 'members:read'], problem: /more than once/ },
      // The 1-to-50 bound is the request schema's: the validation refusal
      // names the field, before any service runs.
      { name: 'empty', permissions: [], problem: /permissions/ },
    ];
    for (const { name, permissions, problem } of cases) {
      const response = await call(box, 'POST', `/roles/${name}`, {
        tenant: TENANT,
        headers: bearer(ownerToken),
        body: { permissions },
      });
      assert.equal(response.statusCode, 400, `POST /roles/${name}`);
      assert.match(response.body ?? '', problem);
    }
    const rows = await box.db
      .getRepository<TenantRole>(TENANT_ROLES_ENTITY)
      .findAll({ where: { scopeId: TENANT } });
    const defined = new Set(rows.map((row) => row.role));
    for (const { name } of cases) {
      assert.equal(defined.has(name), false, `nothing written for ${name}`);
    }
  });

  it('refuses creating a role with a permission the actor lacks, and writes nothing', async () => {
    const response = await call(box, 'POST', '/roles/money', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { permissions: ['billing:manage'] },
    });
    assert.equal(response.statusCode, 403);
    assert.equal(response.body?.includes('billing:manage'), true);
    const rows = await box.db
      .getRepository<TenantRole>(TENANT_ROLES_ENTITY)
      .findAll({ where: { scopeId: TENANT, role: 'money' } });
    assert.equal(rows.length, 0);
  });

  it('checks EVERY permission of an edited definition, not only the added ones', async () => {
    const created = await call(box, 'POST', '/roles/ledger', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { permissions: ['billing:manage'] },
    });
    assert.equal(created.statusCode, 201);
    // `billing:manage` was already in the definition; the admin only ADDS a
    // permission they hold. The edit still refuses: the new definition
    // carries a permission the actor lacks.
    const edited = await call(box, 'PUT', '/roles/ledger', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { permissions: ['billing:manage', 'members:read'] },
    });
    assert.equal(edited.statusCode, 403);
    const rows = await box.db
      .getRepository<TenantRole>(TENANT_ROLES_ENTITY)
      .findAll({ where: { scopeId: TENANT, role: 'ledger' } });
    assert.deepEqual(rows.map((row) => row.permission).sort(), ['billing:manage']);

    // The same rule's other half: the admin cannot STRIP `billing:manage`
    // from a definition that carries it — taking a permission away from a
    // role is the same act as moving a member off it, and the admin does not
    // hold what they would take away.
    const stripped = await call(box, 'PUT', '/roles/ledger', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { permissions: ['projects:read'] },
    });
    assert.equal(stripped.statusCode, 403);
    assert.equal(stripped.body?.includes('billing:manage'), true);
    const untouched = await box.db
      .getRepository<TenantRole>(TENANT_ROLES_ENTITY)
      .findAll({ where: { scopeId: TENANT, role: 'ledger' } });
    assert.deepEqual(untouched.map((row) => row.permission).sort(), ['billing:manage']);
  });

  it('edits a role the actor fully covers, and refuses a 404 for an unknown one', async () => {
    const created = await call(box, 'POST', '/roles/notetaker', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { permissions: ['members:read'] },
    });
    assert.equal(created.statusCode, 201);
    const edited = await call(box, 'PUT', '/roles/notetaker', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { permissions: ['members:read', 'projects:read'] },
    });
    assert.equal(edited.statusCode, 200);
    const missing = await call(box, 'PUT', '/roles/ghost', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { permissions: ['members:read'] },
    });
    assert.equal(missing.statusCode, 404);
    const catalogue = await call(box, 'PUT', '/roles/owner', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { permissions: ['members:read'] },
    });
    assert.equal(catalogue.statusCode, 400);
  });

  it('refuses an edit whose caller the owner demotes inside the window', async () => {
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
    // The edit's requirement includes `members:manage`, which the demoted
    // caller's new role does not grant — a demotion to `viewer` would still
    // hold everything editing THIS definition needs.
    const edited = await call(box, 'PUT', '/roles/notetaker', {
      tenant: TENANT,
      headers: bearer(adminToken),
      body: { permissions: ['members:manage'] },
    });
    assert.equal(edited.statusCode, 403);
    // The in-fence authority refusal names the role being edited, never the
    // demoted caller's own role.
    const refused = await lastRefusal('role-edit');
    assert.equal(refused?.['reason'], 'authority');
    assert.equal(refused?.['role'], 'notetaker');
    const rows = await box.db
      .getRepository<TenantRole>(TENANT_ROLES_ENTITY)
      .findAll({ where: { scopeId: TENANT, role: 'notetaker' } });
    assert.deepEqual(rows.map((row) => row.permission).sort(), ['members:read', 'projects:read']);
  });
});

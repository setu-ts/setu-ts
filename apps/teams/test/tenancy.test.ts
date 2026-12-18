/**
 * Tenant isolation and the workspace bootstrap: a member of one workspace
 * reads nothing in another, and `POST /workspaces` makes its caller the first
 * owner.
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

describe('tenant isolation', () => {
  let box: Harness;
  let ownerToken: string;
  let adminOfAcmeToken: string;

  before(async () => {
    box = await startApp();
    await seedUser(box, 'owner-1', 'owner@acme.test');
    ownerToken = await signIn(box, 'owner-1');
    for (const workspace of [TENANT, 'other']) {
      const created = await call(box, 'POST', '/workspaces', {
        headers: bearer(ownerToken),
        body: { id: workspace, name: workspace },
      });
      assert.equal(created.statusCode, 201);
    }
    // An admin of the first workspace, with every read permission the
    // tenant-scoped routes guard.
    await seedUser(box, 'admin-1', 'admin@acme.test');
    const invited = await invite(box, ownerToken, 'admin@acme.test', 'admin');
    assert.equal(invited.statusCode, 201);
    adminOfAcmeToken = await signIn(box, 'admin-1');
    const parts = lastInvitedLinkParts(box);
    const accepted = await call(box, 'POST', '/invitations/accept', {
      tenant: TENANT,
      headers: bearer(adminOfAcmeToken),
      body: { invitationId: parts.invitationId, token: parts.token },
    });
    assert.equal(accepted.statusCode, 200);
  });

  after(async () => {
    await box.app.stop();
  });

  it('refuses a member of one workspace the other workspace\u2019s routes', async () => {
    for (const path of ['/members', '/roles', '/invitations', '/projects', '/audit']) {
      const response = await call(box, 'GET', path, {
        tenant: 'other',
        headers: bearer(adminOfAcmeToken),
      });
      assert.equal(response.statusCode, 403, `${path} in another tenant`);
    }
  });

  it('answers the same routes inside the member\u2019s own workspace', async () => {
    const members = await call(box, 'GET', '/members', {
      tenant: TENANT,
      headers: bearer(adminOfAcmeToken),
    });
    assert.equal(members.statusCode, 200);
    const roles = await call(box, 'GET', '/roles', {
      tenant: TENANT,
      headers: bearer(adminOfAcmeToken),
    });
    assert.equal(roles.statusCode, 200);
    const invitations = await call(box, 'GET', '/invitations', {
      tenant: TENANT,
      headers: bearer(adminOfAcmeToken),
    });
    assert.equal(invitations.statusCode, 200);
  });

  it('refuses a request with no tenant header and one for an unknown workspace', async () => {
    const noTenant = await call(box, 'GET', '/members', {
      headers: bearer(adminOfAcmeToken),
    });
    assert.equal(noTenant.statusCode, 400);
    const unknownTenant = await call(box, 'GET', '/members', {
      tenant: 'ghost',
      headers: bearer(adminOfAcmeToken),
    });
    assert.equal(unknownTenant.statusCode, 403);
  });
});

describe('the workspace bootstrap', () => {
  let box: Harness;

  before(async () => {
    box = await startApp();
  });

  after(async () => {
    await box.app.stop();
  });

  it('creates the workspace and makes the caller its first owner', async () => {
    await seedUser(box, 'founder-1', 'founder@acme.test');
    const founderToken = await signIn(box, 'founder-1');
    const created = await call(box, 'POST', '/workspaces', {
      headers: bearer(founderToken),
      body: { id: 'founded', name: 'Founded' },
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.json<Record<string, unknown>>()['id'], 'founded');
    const members = await call(box, 'GET', '/members', {
      tenant: 'founded',
      headers: bearer(founderToken),
    });
    assert.equal(members.statusCode, 200);
    const listed = members.json<Array<Record<string, unknown>>>();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.['userId'], 'founder-1');
    assert.equal(listed[0]?.['role'], 'owner');
  });

  it('refuses a duplicate workspace id with 409', async () => {
    const duplicate = await call(box, 'POST', '/workspaces', {
      headers: bearer(await signIn(box, 'founder-1')),
      body: { id: 'founded', name: 'Again' },
    });
    assert.equal(duplicate.statusCode, 409);
  });

  it('refuses an unauthenticated bootstrap with 401', async () => {
    const anonymous = await call(box, 'POST', '/workspaces', {
      body: { id: 'anonymous', name: 'Anonymous' },
    });
    assert.equal(anonymous.statusCode, 401);
  });
});

/**
 * The invitation lifecycle over the real app: a mailed link joins a member,
 * and every way the link should stop working does.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, LogMetadata } from '@setu-ts/common';
import type { createTestApp } from '@setu-ts/testing';
import type { ISignedValues, MailInterceptor } from '@setu-ts/common';
import {
  bearer,
  call,
  failNextRepositoryUpdate,
  gateNextTransaction,
  gateNextWorkspaceRead,
  invite,
  lastInvitedLink,
  lastInvitedLinkParts,
  seedUser,
  signIn,
  startApp,
  TENANT,
  travelInTime,
  TEAMS_PUBLIC_URL,
  waitForExpiry,
} from './support/app.ts';
import type { Harness } from './support/app.ts';
import type { CallResponse } from './support/app.ts';
import { INVITATION_TOKEN_PURPOSE } from '../src/modules/invitations/invitations.service.ts';
import {
  AUDIT_TABLE,
  INVITATIONS_ENTITY,
  ROLE_GRANTS_ENTITY,
  scopedRowId,
} from '../src/modules/entities.ts';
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
    // The link names the workspace (the client sends it as `x-tenant-id`),
    // the invitation row and the token.
    assert.ok(link.startsWith(`${TEAMS_PUBLIC_URL}/invitations/accept?workspace=acme&invitation=`));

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
    // Tenant B must EXIST, so the refusal is the token's (400, invalid) and
    // not the workspace's (404, no such workspace).
    const bootstrapped = await call(box, 'POST', '/workspaces', {
      headers: bearer(foreignToken),
      body: { id: 'other-tenant', name: 'Other' },
    });
    assert.equal(bootstrapped.statusCode, 201);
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
    // A loser refused at the fence (409) leaves one entry naming the invited
    // role; a loser that read the row after the winner committed fails its
    // token check (400) — not a refusal, so it records nothing.
    const loser = Math.max(first.statusCode, second.statusCode);
    const refusals = (
      await box.db.getRepository<Record<string, unknown>>(AUDIT_TABLE).findAll()
    ).filter(
      (row) =>
        row['result'] === 'failure' && row['action'] === 'accept' && row['user_id'] === 'raced-1',
    );
    if (loser === 409) {
      assert.equal(refusals.length, 1);
      const refusal = JSON.parse(String(refusals[0]?.['metadata']));
      assert.equal(refusal['role'], 'viewer');
    } else {
      assert.equal(loser, 400);
      assert.equal(refusals.length, 0);
    }
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'raced-1', scopeId: TENANT } });
    assert.equal(grants.length, 1);
  });

  it('records the invited role on an accept refused at the fence', async () => {
    const invited = await invite(box, ownerToken, 'gated@acme.test', 'viewer');
    assert.equal(invited.statusCode, 201);
    await seedUser(box, 'gated-1', 'gated@acme.test');
    const gatedToken = await signIn(box, 'gated-1');
    const parts = lastInvitedLinkParts(box);
    // The second accept completes while the first sits just before its
    // fence: the first then refuses there (409), every run.
    gateNextTransaction(box, async () => {
      const winner = await acceptLast(box, gatedToken, parts);
      assert.equal(winner.statusCode, 200);
    });
    const loser = await acceptLast(box, gatedToken, parts);
    assert.equal(loser.statusCode, 409);
    const refusals = (
      await box.db.getRepository<Record<string, unknown>>(AUDIT_TABLE).findAll()
    ).filter(
      (row) =>
        row['result'] === 'failure' && row['action'] === 'accept' && row['user_id'] === 'gated-1',
    );
    assert.equal(refusals.length, 1);
    const refusal = JSON.parse(String(refusals[0]?.['metadata']));
    assert.equal(refusal['role'], 'viewer');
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
        id: scopedRowId(TENANT, runtime.uuid()),
        tenantId: TENANT,
        email: 'double@acme.test',
        role: 'viewer',
        status: 'pending',
        invitedBy: 'owner-1',
        expiresAt: now + 48 * 3_600_000,
        createdAt: now,
      }),
      invitations.create({
        id: scopedRowId(TENANT, runtime.uuid()),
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
    // One grant per member — the second accept must not write past it.
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'double-1', scopeId: TENANT } });
    assert.equal(grants.length, 1);
  });

  it('refuses an invite whose role is deleted while the invite sits at the fence', async () => {
    const created = await call(box, 'POST', '/roles/interleave-clerk', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { permissions: ['projects:read'] },
    });
    assert.equal(created.statusCode, 201);
    gateNextTransaction(box, async () => {
      // Runs to completion while the invite is parked at its fence commit.
      const deleted = await call(box, 'DELETE', '/roles/interleave-clerk', {
        tenant: TENANT,
        headers: bearer(ownerToken),
      });
      assert.equal(deleted.statusCode, 204);
    });
    await seedUser(box, 'late-2', 'late-two@acme.test');
    const invited = await invite(box, ownerToken, 'late-two@acme.test', 'interleave-clerk');
    // The fence re-reads the role's definition: deleted mid-flight refuses.
    assert.equal(invited.statusCode, 409);
    const pending = await box.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId: TENANT, role: 'interleave-clerk' } });
    assert.equal(pending.length, 0);
  });

  it('refuses an invite whose inviter is removed while the invite sits at the fence', async () => {
    // An admin invites; the owner removes the admin while the invite is
    // parked at its fence commit. The removal's revocation finds no pending
    // row yet, so the invite's own re-read of the INVITER's grant is what
    // refuses.
    const adminInvited = await invite(box, ownerToken, 'second-admin@acme.test', 'admin');
    assert.equal(adminInvited.statusCode, 201);
    await seedUser(box, 'admin-2', 'second-admin@acme.test');
    const adminToken = await signIn(box, 'admin-2');
    const joined = await acceptLast(box, adminToken);
    assert.equal(joined.statusCode, 200);

    gateNextTransaction(box, async () => {
      const removed = await call(box, 'DELETE', '/members/admin-2', {
        tenant: TENANT,
        headers: bearer(ownerToken),
      });
      assert.equal(removed.statusCode, 204);
    });
    await seedUser(box, 'friend-1', 'friend@acme.test');
    const invited = await invite(box, adminToken, 'friend@acme.test', 'admin');
    assert.equal(invited.statusCode, 409);
    const pending = await box.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId: TENANT, invitedBy: 'admin-2', status: 'pending' } });
    assert.equal(pending.length, 0);
  });
});

describe('a signing or mailing failure leaves nothing pending', () => {
  let box: Harness;
  let ownerToken: string;
  let failNext: boolean;
  let throwNonError: boolean;

  before(async () => {
    const flaky: MailInterceptor = (message) => {
      if (failNext) {
        failNext = false;
        if (throwNonError) {
          // A non-Error thrown value with a null prototype: String() on it
          // throws, so neither catch — the single failure nor the double
          // failure that wraps it in an AggregateError — may convert it
          // with String() (the double-failure catch once did, answering 500).
          const hostile: Error = Object.create(null) as Error;
          throw hostile;
        }
        throw new Error('the mail provider is down');
      }
      return message;
    };
    throwNonError = false;
    failNext = true;
    box = await startApp({ interceptors: [flaky] });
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

  it('answers 503, revokes the stranded row, and the retry succeeds', async () => {
    const failed = await call(box, 'POST', '/invitations', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { email: 'retry@acme.test', role: 'viewer' },
    });
    assert.equal(failed.statusCode, 503);
    // The failure lives in the error's CAUSE chain, never in the response:
    // the body carries neither a `details` nor a `cause` member.
    const failedBody = failed.json<Record<string, unknown>>();
    assert.equal('details' in failedBody, false);
    assert.equal('cause' in failedBody, false);

    const stranded = await box.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId: TENANT, email: 'retry@acme.test' } });
    assert.equal(stranded.length, 1);
    assert.equal(stranded[0]?.status, 'revoked');

    const retried = await call(box, 'POST', '/invitations', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { email: 'retry@acme.test', role: 'viewer' },
    });
    assert.equal(retried.statusCode, 201);
    const pending = await box.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId: TENANT, email: 'retry@acme.test', status: 'pending' } });
    assert.equal(pending.length, 1);
  });

  it('answers 503 even when the provider throws a null-prototype object', async () => {
    throwNonError = true;
    failNext = true;
    const failed = await call(box, 'POST', '/invitations', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { email: 'nonerror@acme.test', role: 'viewer' },
    });
    assert.equal(failed.statusCode, 503);
    const body = failed.json<Record<string, unknown>>();
    assert.equal('details' in body, false);
    assert.equal('cause' in body, false);
    const rows = await box.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId: TENANT, email: 'nonerror@acme.test' } });
    assert.equal(rows[0]?.status, 'revoked');
  });
  it('answers 503 naming the way out when a null-prototype throw meets a failed revoke', async () => {
    throwNonError = true;
    failNext = true;
    failNextRepositoryUpdate(box, 'Invitation');
    const failed = await call(box, 'POST', '/invitations', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { email: 'nonerror-stuck@acme.test', role: 'viewer' },
    });
    assert.equal(failed.statusCode, 503);
    assert.match(failed.json<{ detail?: string }>().detail ?? '', /still pending/);
    const rows = await box.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId: TENANT, email: 'nonerror-stuck@acme.test' } });
    assert.equal(rows[0]?.status, 'pending');
  });
});

describe('the failure lives in the cause chain, not the response', () => {
  let spiedApp: Awaited<ReturnType<typeof createTestApp>>;
  let spiedBox: Harness;
  let spiedOwner: string;
  let spied: Array<{
    level: string;
    message: string;
    metadata?: Readonly<Record<string, unknown>>;
  }>;
  let failMail: boolean;

  /** A logged, serialized error: its message and, for an aggregate, its members' messages. */
  interface LoggedCause {
    readonly message: string;
    readonly errors: readonly string[];
  }

  /** Narrows one serialized error value; anything without a string message is not one. */
  function asLoggedCause(value: unknown): LoggedCause | undefined {
    if (typeof value !== 'object' || value === null) return undefined;
    const message: unknown = Reflect.get(value, 'message');
    if (typeof message !== 'string') return undefined;
    const errors: unknown = Reflect.get(value, 'errors');
    const members = Array.isArray(errors)
      ? errors
          .map((member: unknown) => asLoggedCause(member)?.message)
          .filter((text): text is string => text !== undefined)
      : [];
    return { message, errors: members };
  }

  /** The causes the spy logger recorded since the last `spied.length = 0`. */
  function loggedCauses(): LoggedCause[] {
    return spied
      .map((record) => asLoggedCause(record.metadata?.['cause']))
      .filter((cause): cause is LoggedCause => cause !== undefined);
  }

  before(async () => {
    const flaky: MailInterceptor = (message) => {
      if (failMail) {
        failMail = false;
        throw new Error('the mail provider is down');
      }
      return message;
    };
    spied = [];
    const spyLogger: ILogger = {
      level: 'info' as const,
      child: () => spyLogger,
      fatal: (message: string, metadata?: LogMetadata) => {
        spied.push({ level: 'fatal', message, ...(metadata === undefined ? {} : { metadata }) });
      },
      error: (message: string, metadata?: LogMetadata) => {
        spied.push({ level: 'error', message, ...(metadata === undefined ? {} : { metadata }) });
      },
      warn: (message: string, metadata?: LogMetadata) => {
        spied.push({ level: 'warn', message, ...(metadata === undefined ? {} : { metadata }) });
      },
      info: (message: string, metadata?: LogMetadata) => {
        spied.push({ level: 'info', message, ...(metadata === undefined ? {} : { metadata }) });
      },
      debug: () => undefined,
      trace: () => undefined,
    };
    const { createTestApp, overrideCapability } = await import('@setu-ts/testing');
    const { createApp } = await import('../setu.config.ts');
    spiedApp = await createTestApp({
      app: createApp(undefined, undefined, { interceptors: [flaky] }),
      overrides: [overrideCapability(CAPABILITIES.LOGGER, spyLogger)],
    });
    spiedBox = {
      app: spiedApp,
      db: spiedApp.services.get(CAPABILITIES.DATABASE),
      mails: [],
    } as unknown as Harness;
    await seedUser(spiedBox, 'owner-1', 'owner@acme.test');
    spiedOwner = await signIn(spiedBox, 'owner-1');
    const created = await call(spiedBox, 'POST', '/workspaces', {
      headers: bearer(spiedOwner),
      body: { id: 'spied', name: 'Spied' },
    });
    assert.equal(created.statusCode, 201);
  });

  after(async () => {
    await spiedApp.stop();
  });

  it('the error handler logs the serialized send error', async () => {
    spied.length = 0;
    failMail = true;
    const failed = await call(spiedBox, 'POST', '/invitations', {
      tenant: 'spied',
      headers: bearer(spiedOwner),
      body: { email: 'cause@acme.test', role: 'viewer' },
    });
    assert.equal(failed.statusCode, 503);
    const body = failed.json<Record<string, unknown>>();
    assert.equal('details' in body, false);
    assert.equal('cause' in body, false);
    assert.deepEqual(
      loggedCauses().map((cause) => cause.message),
      ['the mail provider is down'],
    );
  });

  it('the double failure logs both errors through the named AggregateError', async () => {
    spied.length = 0;
    failMail = true;
    failNextRepositoryUpdate(spiedBox, 'Invitation');
    const failed = await call(spiedBox, 'POST', '/invitations', {
      tenant: 'spied',
      headers: bearer(spiedOwner),
      body: { email: 'cause-two@acme.test', role: 'viewer' },
    });
    assert.equal(failed.statusCode, 503);
    const body = failed.json<Record<string, unknown>>();
    assert.equal('details' in body, false);
    assert.equal('cause' in body, false);
    // Only THIS request's record: the aggregate, carrying both failures.
    assert.deepEqual(loggedCauses(), [
      {
        message: 'invitation delivery and revocation both failed',
        errors: ['the mail provider is down', 'boom'],
      },
    ]);
  });
});
describe('the fence re-checks the route’s own permission on invite', () => {
  let box: Harness;
  let ownerToken: string;

  before(async () => {
    box = await startApp();
    await seedUser(box, 'owner-1', 'owner-1@acme.test');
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

  /** Joins a user with a custom role through a real invitation. */
  async function joinWithRole(userId: string, role: string): Promise<string> {
    await seedUser(box, userId, `${userId}@acme.test`);
    const invited = await invite(box, ownerToken, `${userId}@acme.test`, role);
    assert.equal(invited.statusCode, 201);
    const token = await signIn(box, userId);
    const parts = lastInvitedLinkParts(box);
    const accepted = await call(box, 'POST', '/invitations/accept', {
      tenant: TENANT,
      headers: bearer(token),
      body: { invitationId: parts.invitationId, token: parts.token },
    });
    assert.equal(accepted.statusCode, 200);
    return token;
  }

  it('inviting after losing members:invite in the window refuses and writes nothing', async () => {
    await defineRole('recruiter', ['projects:read', 'members:read', 'members:invite']);
    const recruiterToken = await joinWithRole('recruiter-1', 'recruiter');
    gateNextWorkspaceRead(box, async () => {
      await defineRole('recruiter', ['projects:read', 'members:read'], 'PUT');
    });
    await seedUser(box, 'recruited-1', 'recruited@acme.test');
    const invited = await invite(box, recruiterToken, 'recruited@acme.test', 'viewer');
    assert.equal(invited.statusCode, 403);
    const pending = await box.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId: TENANT, email: 'recruited@acme.test' } });
    assert.equal(pending.length, 0);
  });
});

describe('expired pending rows and the row deadline', () => {
  let box: Harness;
  let ownerToken: string;

  before(async () => {
    box = await startApp();
    await seedUser(box, 'owner-1', 'owner-1@acme.test');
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

  it('re-inviting after the deadline revokes the dead row and succeeds', async () => {
    const first = await invite(box, ownerToken, 'exp-guest@acme.test', 'viewer');
    assert.equal(first.statusCode, 201);
    const firstRow = first.json<{ id: string; expiresAt: number }>();
    // One millisecond past the row's own deadline. The shift puts existing
    // JWTs past their own expiry, so the owner signs in again under the
    // shifted clock.
    const restore = travelInTime(box, firstRow.expiresAt + 1 - Date.now());
    let second;
    try {
      const shiftedOwner = await signIn(box, 'owner-1');
      second = await invite(box, shiftedOwner, 'exp-guest@acme.test', 'viewer');
    } finally {
      restore();
    }
    assert.equal(second.statusCode, 201);
    const rows = await box.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId: TENANT, email: 'exp-guest@acme.test' } });
    const oldRow = rows.find((row) => row.id === firstRow.id);
    assert.equal(oldRow?.status, 'revoked');
    const live = rows.filter((row) => row.status === 'pending');
    assert.equal(live.length, 1);
  });

  it('accepting one millisecond past the row deadline answers 410', async () => {
    const sent = await invite(box, ownerToken, 'deadline@acme.test', 'viewer');
    assert.equal(sent.statusCode, 201);
    const row = sent.json<{ id: string; expiresAt: number }>();
    const parts = lastInvitedLinkParts(box);
    await seedUser(box, 'deadline-1', 'deadline@acme.test');
    // The token still verifies here (its lifetime rounds up), but the ROW is
    // the deadline.
    const restore = travelInTime(box, row.expiresAt + 1 - Date.now());
    let accepted;
    try {
      // The accepting user signs in under the shifted clock (an existing
      // JWT is past its own expiry after the shift).
      const shiftedToken = await signIn(box, 'deadline-1');
      accepted = await call(box, 'POST', '/invitations/accept', {
        tenant: TENANT,
        headers: bearer(shiftedToken),
        body: { invitationId: parts.invitationId, token: parts.token },
      });
    } finally {
      restore();
    }
    assert.equal(accepted.statusCode, 410);
    const grants = await box.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { subject: 'deadline-1', scopeId: TENANT } });
    assert.equal(grants.length, 0);
  });
});

describe('a failed revoke after a failed delivery keeps the row pending', () => {
  let box: Harness;
  let ownerToken: string;
  let failMail: boolean;

  before(async () => {
    const flaky: MailInterceptor = (message) => {
      if (failMail) {
        failMail = false;
        throw new Error('the mail provider is down');
      }
      return message;
    };
    box = await startApp({ interceptors: [flaky] });
    await seedUser(box, 'owner-1', 'owner-1@acme.test');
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

  it('answers 503 naming the way out; the row is pending until it is revoked', async () => {
    failMail = true;
    failNextRepositoryUpdate(box, 'Invitation');
    const failed = await call(box, 'POST', '/invitations', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { email: 'stuck@acme.test', role: 'viewer' },
    });
    assert.equal(failed.statusCode, 503);
    const detail = failed.json<{ detail?: string }>().detail ?? '';
    assert.match(detail, /still pending/);
    assert.match(detail, /DELETE \/invitations\//);

    const rows = await box.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId: TENANT, email: 'stuck@acme.test' } });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.status, 'pending');

    // The way out: revoke, then invite again.
    const revoked = await call(box, 'DELETE', `/invitations/${rows[0]?.id ?? ''}`, {
      tenant: TENANT,
      headers: bearer(ownerToken),
    });
    assert.ok(revoked.statusCode >= 200 && revoked.statusCode < 300);
    const retried = await call(box, 'POST', '/invitations', {
      tenant: TENANT,
      headers: bearer(ownerToken),
      body: { email: 'stuck@acme.test', role: 'viewer' },
    });
    assert.equal(retried.statusCode, 201);
  });
});

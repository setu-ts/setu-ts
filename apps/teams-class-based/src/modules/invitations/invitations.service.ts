/**
 * Invitations: a member with `members:invite` invites an email address with a
 * role, the invitee accepts through a link in the mail, and an inviter may
 * revoke a pending invitation.
 *
 * The rules this module enforces are APPLICATION code in
 * `apps/teams-class-based/` that the developer owns and can change — the
 * framework ships no team management. The invitation token is single-use by
 * STATE BINDING, the same pattern the framework's own account flows use: the
 * token is signed bound to `<invitation id>:<status>`, and accepting moves
 * the row's status, so the binding no longer matches and the same link never
 * verifies twice. The framework's signed values are not single-use on their
 * own; this module is what makes them so.
 *
 * The writes run inside the owner fence (`shared/access/workspace.ts`): the
 * version is read on entry, the `can()` checks run before the fence (they
 * need the request context), and the fence re-reads — through the unit of
 * work — the actor's grant and what it still grants
 * (`assertActorStillAuthorised`: the guard's grants are a pre-request
 * snapshot), the invited role's definition, the email's membership and the
 * pending rows. Every refusal writes ONE `result: 'failure'` audit entry as
 * its own write (`refusalRecorder`), then throws as before.
 *
 * The token never appears in an API response or a problem detail. Its intended
 * log appearance is the delivery itself: this example runs the `'log'` mail
 * provider (which prints the envelope only), so `main.ts` logs the mailed
 * link as the letter's body. The only other path is a failed send: its error
 * is logged as thrown, so a mail provider or interceptor that puts the letter
 * into its error would put the link in the log — none of the shipped
 * providers does, and an interceptor must not.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type {
  IAuditLogger,
  IConfig,
  ILogger,
  IMailer,
  IRequestContext,
  ISignedValues,
  IRuntimeServices,
} from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { getConfigSection } from '@setu-ts/config-plugin';
import { HttpError, badRequest, forbidden, notFound } from '@setu-ts/exceptions';
import { Inject, Injectable } from '@setu-ts/decorator-plugin';
import type { EscalationService } from '../../shared/access/escalation.ts';
import { ESCALATION_SERVICE } from '../../shared/access/escalation.ts';
import type { GrantsService } from '../../shared/access/grants.ts';
import { GRANTS_SERVICE } from '../../shared/access/grants.ts';
import type { OwnerFenceService } from '../../shared/access/workspace.ts';
import { OWNER_FENCE_SERVICE } from '../../shared/access/workspace.ts';
import { refusalRecorder, recordIfRefusal } from '../../shared/access/refusals.ts';
import { inviteLink, parseTtlMs, TEAMS_CONFIG } from '../config.ts';
import { INVITATIONS_ENTITY, ROLE_GRANTS_ENTITY, scopedRowId, USERS_ENTITY } from '../entities.ts';
import type { Invitation, InvitationStatus, RoleGrant, User } from '../entities.ts';
import type {
  AcceptInvitationBody,
  CreateInvitationBody,
  InvitationResponse,
} from './invitations.schemas.ts';

/** The purpose every invitation token is signed under. */
export const INVITATION_TOKEN_PURPOSE = 'team-invite';

/** The problem name a token refusal's `detail` starts with, for a token that is expired (410). */
export const INVITE_TOKEN_PROBLEM_EXPIRED = 'invitation-token-expired';
/** The problem name a token refusal's `detail` starts with, for a token whose shape or signature fails (400). */
export const INVITE_TOKEN_PROBLEM_INVALID = 'invitation-token-invalid';
/** The problem name a token refusal's `detail` starts with, for a token that is not a token at all (400). */
export const INVITE_TOKEN_PROBLEM_MALFORMED = 'invitation-token-malformed';

/** The status an invitation must be in for its token to verify. */
const REDEEMABLE_STATUS: InvitationStatus = 'pending';

/**
 * The state the token is bound to: the invitation's id and CURRENT status.
 * Accepting the invitation (or revoking it) changes the status, so the same
 * token never verifies again.
 *
 * @param row - The invitation row the token was signed for
 * @returns The binding text
 */
export function inviteBinding(row: Pick<Invitation, 'id' | 'status'>): string {
  return `${row.id}:${row.status}`;
}

/** The DI token `InvitationsService` is registered under. */
export const INVITATIONS_SERVICE = 'invitations-service';

/** Maps a row to the response shape — the token is never part of it. */
function toInvitationResponse(row: Invitation): InvitationResponse {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    status: row.status,
    invitedBy: row.invitedBy,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

/** The value carried inside an invitation token. */
interface InvitationTokenValue {
  readonly invitationId: string;
  readonly tenantId: string;
}

/** Reads the token value's two fields, refusing anything else shaped. */
function readTokenValue(value: unknown): InvitationTokenValue | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Readonly<Record<string, unknown>>;
  const invitationId = record['invitationId'];
  const tenantId = record['tenantId'];
  if (typeof invitationId !== 'string' || invitationId === '') return undefined;
  if (typeof tenantId !== 'string' || tenantId === '') return undefined;
  return { invitationId, tenantId };
}

/**
 * Maps a failed verification to its refusal, with a problem NAME and a
 * fixed message: no token text, no email, no id. The name prefixes the
 * Problem Details `detail` (the framework's formatter serves a thrown
 * `HttpError` as `about:blank` with its message as `detail`, and takes no
 * extension members from it). `expired` is 410; anything else is 400.
 *
 * @param reason - Why the signed value did not verify
 * @returns Never; throws the mapped refusal
 * @throws {HttpError} 410 for an expired token, or for a row past its `expiresAt`
 *   (checked inside the fence), 400 otherwise
 */
function invitationTokenProblem(reason: 'malformed' | 'invalid' | 'expired'): never {
  if (reason === 'expired') {
    throw new HttpError(410, `${INVITE_TOKEN_PROBLEM_EXPIRED}: this invitation link has expired.`);
  }
  const named =
    reason === 'malformed' ? INVITE_TOKEN_PROBLEM_MALFORMED : INVITE_TOKEN_PROBLEM_INVALID;
  throw new HttpError(400, `${named}: this invitation link is not valid.`);
}

/**
 * The invitation lifecycle: inviting with the escalation and owner checks,
 * the mailed single-use token, accepting, and revoking.
 */
@Injectable({ token: INVITATIONS_SERVICE })
@Inject(
  CAPABILITIES.DATABASE,
  CAPABILITIES.RUNTIME,
  CAPABILITIES.SIGNED_VALUES,
  CAPABILITIES.MAIL,
  CAPABILITIES.CONFIG,
  CAPABILITIES.AUDIT,
  CAPABILITIES.LOGGER,
  ESCALATION_SERVICE,
  GRANTS_SERVICE,
  OWNER_FENCE_SERVICE,
)
export class InvitationsService {
  /**
   * @param db - The database service
   * @param runtime - The runtime facilities (clock and ids)
   * @param signedValues - The signed-values service the tokens are signed under
   * @param mailer - The mailer the accept link is sent through
   * @param config - The configuration reader (`TEAMS_*` settings)
   * @param audit - The audit logger (refusal entries)
   * @param logger - The application logger (the failure-to-record warning)
   * @param escalation - The escalation and owner checks
   * @param grants - The grant row helpers (membership and role checks in the fence)
   * @param fence - The owner fence the acceptance commits inside
   */
  constructor(
    private readonly db: IDatabaseService,
    private readonly runtime: IRuntimeServices,
    private readonly signedValues: ISignedValues,
    private readonly mailer: IMailer,
    private readonly config: IConfig,
    private readonly audit: IAuditLogger,
    private readonly logger: ILogger,
    private readonly escalation: EscalationService,
    private readonly grants: GrantsService,
    private readonly fence: OwnerFenceService,
  ) {}

  /**
   * Signs the invitation token and mails its link; the two can fail
   * independently of the committed row, and a failure leaves NOTHING
   * pending — the row is revoked in its own write, so the remedy (invite
   * again) works.
   *
   * @param row - The committed invitation row
   * @param tenantId - The workspace
   * @param publicUrl - The configured `TEAMS_PUBLIC_URL` origin
   * @param inviteTtl - The configured invitation lifetime
   */
  async #signAndMail(
    row: Invitation,
    tenantId: string,
    publicUrl: string,
    inviteTtl: string,
  ): Promise<void> {
    try {
      const token = await this.signedValues.sign(
        INVITATION_TOKEN_PURPOSE,
        {
          invitationId: row.id,
          tenantId,
        },
        // The lifetime as a NUMBER of seconds — the same value the row's
        // `expiresAt` stores, from the ONE parser (`parseTtlMs`). A zero-padded
        // string such as `'07'` would pass the parser but the signer's string
        // grammar refuses it; the number arm has one grammar: the parser's.
        { expiresIn: parseTtlMs(inviteTtl) / 1000, bind: inviteBinding(row) },
      );
      await this.mailer.send({
        to: row.email,
        subject: 'You are invited to join a workspace',
        text:
          `You have been invited to join a workspace with the role '${row.role}'. ` +
          `Accept your invitation: ${inviteLink(publicUrl, tenantId, row.id, token)}`,
      });
    } catch (sendError) {
      // Without a mailed link the pending row is unreachable: revoke it (its
      // own write) so inviting the address again is not refused with 409 —
      // WHEN the revoke write succeeds. If the revoke also fails, the row
      // stays pending and blocks re-inviting: the answer names the way out
      // and carries both failures in its cause, which is logged as thrown:
      // the token reaches the log only if the provider or an interceptor put
      // the letter into its error.
      const revocation = this.db
        .getRepository<Invitation>(INVITATIONS_ENTITY)
        .update(row.id, { status: 'revoked' });
      try {
        await revocation;
      } catch (revokeError) {
        throw new HttpError(
          503,
          `The invitation mail could not be sent and the invitation could not be revoked: it is still pending and must be revoked (DELETE /invitations/${row.id}) before inviting again.`,
          // No response details: the failures belong to the CAUSE chain.
          undefined,
          new AggregateError(
            [
              sendError instanceof Error ? sendError : new Error('a non-Error value was thrown'),
              revokeError instanceof Error
                ? revokeError
                : new Error('a non-Error value was thrown'),
            ],
            'invitation delivery and revocation both failed',
          ),
        );
      }
      throw new HttpError(
        503,
        'The invitation mail could not be sent; nothing is left pending — invite the address again.',
        // No response details: the failure belongs to the CAUSE chain. A
        // non-Error thrown value is described, never String()ed (String
        // throws on a null-prototype object or a throwing toString).
        undefined,
        sendError instanceof Error ? sendError : new Error('a non-Error value was thrown'),
      );
    }
  }

  /**
   * Invites an email address with a role, and mails the accept link.
   *
   * The escalation check runs on the invited role's permissions and the
   * owner rule on `owner` — both before the fence (they need the request
   * context). The fence commit re-reads, through the unit of work: the
   * inviter's authority (`assertActorStillAuthorised` — a concurrent removal
   * or demotion refuses: the `can()` checks were answered against a
   * pre-request snapshot), the
   * invited role's definition (a concurrent edit or delete refuses), the
   * email's membership and the pending rows, and then creates the row. The
   * token is signed bound to the row's `id:status` and mailed as a link
   * carrying the workspace id; it is never returned. A signing or mailing
   * failure revokes the row, so nothing is left pending — when the revoke
   * write succeeds; if the revoke also fails, the answer names the pending
   * row and the way out.
   *
   * @param ctx - The request context (the acting principal, the inviter)
   * @param tenantId - The workspace to invite into
   * @param body - The validated body
   * @returns The invitation as the route returns it
   * @throws {HttpError} 400 when the role is unknown
   * @throws {HttpError} 403 naming any permission the actor does not hold, or
   *   when a non-owner invites as `owner`
   * @throws {HttpError} 409 when the email is already a member or a pending
   *   invitation for it exists
   * @throws {HttpError} 403 when the inviter's access changed concurrently
   * @throws {HttpError} 503 when the mail could not be sent — the row is
   *   revoked (when the revoke write succeeds; if it also fails, the answer
   *   names the pending row and the way out), so inviting again works
   */
  async inviteMember(
    ctx: IRequestContext,
    tenantId: string,
    body: CreateInvitationBody,
  ): Promise<InvitationResponse> {
    const { INVITE_TTL, PUBLIC_URL } = getConfigSection(this.config, TEAMS_CONFIG);
    const email = body.email.trim().toLowerCase();
    const invitedBy = ctx.request.user?.id;
    if (invitedBy === undefined) throw forbidden('You are not signed in.');

    const fence = await this.fence.beginOwnerChange(this.db, tenantId);
    const refuse = refusalRecorder(
      this.audit,
      this.logger,
      this.runtime,
      tenantId,
      invitedBy,
      'invite',
    );

    const permissions = await this.escalation.rolePermissions(this.db, tenantId, body.role);
    if (permissions === undefined) throw badRequest(`Unknown role '${body.role}'.`);
    try {
      await this.escalation.assertCanGrant(ctx, tenantId, permissions);
    } catch (error) {
      await recordIfRefusal(refuse, error, 'escalation', body.role);
      throw error;
    }
    if (body.role === 'owner') {
      try {
        await this.escalation.assertOwner(ctx, tenantId);
      } catch (error) {
        await recordIfRefusal(refuse, error, 'owner-rule', 'owner');
        throw error;
      }
    }

    let row: Invitation;
    try {
      row = await this.fence.commitOwnerChange(this.db, fence, async (unitOfWork) => {
        // The invited role's definition again, through the unit of work: a
        // concurrent edit or delete refuses instead of inviting with a set
        // that was never approved.
        await this.escalation.assertRolePermissionsUnchanged(
          this.db,
          unitOfWork,
          tenantId,
          body.role,
          permissions,
        );
        // The DECISIVE authority check, from the rows: the `can()` checks above
        // answered from the guard's pre-request snapshot, so a demotion or
        // removal of the INVITER in the guard-to-fence window refuses here
        // instead of minting an invitation the inviter can no longer stand
        // behind.
        await this.escalation.assertActorStillAuthorised(
          this.db,
          this.grants,
          unitOfWork,
          tenantId,
          invitedBy,
          {
            permissions: ['members:invite', ...permissions],
            ownerOnly: body.role === 'owner',
          },
        );
        const users = unitOfWork.getRepository<User>(USERS_ENTITY);
        const invitations = unitOfWork.getRepository<Invitation>(INVITATIONS_ENTITY);
        // Refuse when the email already belongs to a member of this workspace.
        const matches = await users.findAll({ where: { email } });
        for (const user of matches) {
          if ((await this.grants.findGrantIn(unitOfWork, tenantId, user.id)) !== null) {
            throw new HttpError(409, 'That email is already a member of this workspace.', {
              refusal: 'already-member',
            });
          }
        }
        const pending = await invitations.findAll({
          where: { tenantId, email, status: REDEEMABLE_STATUS },
        });
        // A PENDING row whose deadline has passed is dead: nothing moves it
        // out of `pending` on its own, so the fence does it here — the status
        // change moves the token's binding, so the old link stops verifying —
        // and only an UNEXPIRED pending row blocks the fresh invitation.
        const nowForExpiry = this.runtime.now();
        let live = 0;
        for (const row of pending) {
          if (row.expiresAt <= nowForExpiry) {
            await invitations.update(row.id, { status: 'revoked' });
          } else {
            live += 1;
          }
        }
        if (live > 0) {
          throw new HttpError(409, 'A pending invitation for that email already exists.', {
            refusal: 'duplicate-invitation',
          });
        }
        const now = this.runtime.now();
        return await invitations.create({
          id: scopedRowId(tenantId, this.runtime.uuid()),
          tenantId,
          email,
          role: body.role,
          status: REDEEMABLE_STATUS,
          invitedBy,
          expiresAt: now + parseTtlMs(INVITE_TTL),
          createdAt: now,
        });
      });
    } catch (error) {
      await recordIfRefusal(refuse, error, undefined, body.role);
      throw error;
    }

    await this.#signAndMail(row, tenantId, PUBLIC_URL, INVITE_TTL);
    return toInvitationResponse(row);
  }

  /**
   * Lists the workspace's invitations, oldest first.
   *
   * @param tenantId - The workspace
   * @returns The invitations
   */
  async listInvitations(tenantId: string): Promise<InvitationResponse[]> {
    const rows = await this.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId }, orderBy: { createdAt: 'asc' } });
    return rows.map(toInvitationResponse);
  }

  /**
   * Revokes a pending invitation, so its mailed link stops verifying (the
   * status changes the token's binding). Only a pending invitation can be
   * revoked. Runs inside the owner fence: the actor's authority (the
   * guard's `members:invite` answer is a pre-request snapshot) and the
   * invitation's current state are re-read through the unit of work, so a
   * concurrent accept or revoke refuses instead of writing past the winner.
   *
   * @param ctx - The request context (the acting principal)
   * @param tenantId - The workspace
   * @param invitationId - The invitation to revoke
   * @throws {HttpError} 404 when the invitation is not this workspace's
   * @throws {HttpError} 403 when the actor's access changed concurrently
   * @throws {HttpError} 409 when it is not pending, or a concurrent change
   *   resolved it first
   */
  async revokeInvitation(
    ctx: IRequestContext,
    tenantId: string,
    invitationId: string,
  ): Promise<void> {
    const userId = ctx.request.user?.id;
    if (userId === undefined) throw forbidden('You are not signed in.');
    const fence = await this.fence.beginOwnerChange(this.db, tenantId);
    const refuse = refusalRecorder(
      this.audit,
      this.logger,
      this.runtime,
      tenantId,
      userId,
      'revoke',
    );

    try {
      await this.fence.commitOwnerChange(this.db, fence, async (unitOfWork) => {
        // The DECISIVE authority check, from the rows: the guard's
        // `members:invite` answer is a pre-request snapshot.
        await this.escalation.assertActorStillAuthorised(
          this.db,
          this.grants,
          unitOfWork,
          tenantId,
          userId,
          {
            permissions: ['members:invite'],
            ownerOnly: false,
          },
        );
        const invitations = unitOfWork.getRepository<Invitation>(INVITATIONS_ENTITY);
        const current = await invitations.findById(invitationId);
        if (current === null || current.tenantId !== tenantId) {
          throw notFound('No such invitation.');
        }
        if (current.status !== REDEEMABLE_STATUS) {
          throw new HttpError(409, 'Only a pending invitation can be revoked.', {
            refusal: 'invitation-not-pending',
          });
        }
        await invitations.update(invitationId, { status: 'revoked' });
      });
    } catch (error) {
      await recordIfRefusal(refuse, error);
      throw error;
    }
  }

  /**
   * Accepts an invitation: the signed-in user joins the workspace with the
   * invited role.
   *
   * The mailed link carries the workspace id, the invitation's id and the
   * token (the token is bound to the invitation row's state, and the public
   * `ISignedValues` contract has no decode, so the link names the row its
   * token was signed for). The order of the refusals, each mapped to its
   * status:
   *
   * 1. load the row the link names; a missing or foreign-tenant one is `400`
   *    (the same refusal an invalid token gets, so the answers do not
   *    distinguish further);
   * 2. verify the token against the row's CURRENT `id:status` binding — a
   *    replayed, revoked or already-accepted invitation no longer matches
   *    (`400`), a token past its lifetime is `410`, and the verified value
   *    must name the same row and tenant (`400`);
   * 3. the signed-in user's email must equal the invited email (`403`);
   * 4. in ONE owner-fence transaction, where the state the write depends on
   *    is re-read through the unit of work: the invitation still pending AND not
   *    past its `expiresAt` — the ROW is the deadline, checked in the fence
   *    (`410`); a concurrent or replayed accept → `409`; the caller not ALREADY a
   *    member (two invitations accepted concurrently must not write two
   *    grants → `409`), and the invited role still existing (a role deleted
   *    between the check and the write → `409`); then mark the invitation
   *    accepted and create the `RoleGrant`.
   *
   * @param ctx - The request context (the accepting principal)
   * @param tenantId - The workspace the request resolved
   * @param body - The validated body: the link's invitation id and token
   * @returns The membership as the route returns it
   * @throws {HttpError} 410 for an expired token, 400 for a malformed,
   *   invalid or foreign-tenant one
   * @throws {HttpError} 403 when the accepting user's email differs from the
   *   invited address
   * @throws {HttpError} 409 when the caller is already a member, the invited
   *   role no longer exists, or the invitation was resolved concurrently
   * @throws {HttpError} 404 when the workspace row does not exist
   */
  async acceptInvitation(
    ctx: IRequestContext,
    tenantId: string,
    body: AcceptInvitationBody,
  ): Promise<InvitationResponse> {
    const userId = ctx.request.user?.id;
    if (userId === undefined) throw forbidden('You are not signed in.');

    const fence = await this.fence.beginOwnerChange(this.db, tenantId);
    const refuse = refusalRecorder(
      this.audit,
      this.logger,
      this.runtime,
      tenantId,
      userId,
      'accept',
    );
    const invitations = this.db.getRepository<Invitation>(INVITATIONS_ENTITY);
    const row = await invitations.findById(body.invitationId);
    if (row === null || row.tenantId !== tenantId) throw invitationTokenProblem('invalid');

    // Against the row's CURRENT binding: the status the row carries now is
    // the one the token must have been signed against.
    const verified = await this.signedValues.verify<unknown>(INVITATION_TOKEN_PURPOSE, body.token, {
      bind: inviteBinding(row),
    });
    if (!verified.ok) throw invitationTokenProblem(verified.reason);
    const value = readTokenValue(verified.value);
    if (value === undefined || value.invitationId !== row.id || value.tenantId !== tenantId) {
      throw invitationTokenProblem('invalid');
    }

    // The invitee is whoever owns the invited address: the signed-in
    // user's stored email must equal it.
    const user = await this.db.getRepository<User>(USERS_ENTITY).findById(userId);
    if (user === null || user.email.toLowerCase() !== row.email) {
      await refuse('email-mismatch', row.role);
      throw forbidden('Only the invited email address can accept this invitation.');
    }

    const role = row.role;
    try {
      await this.fence.commitOwnerChange(this.db, fence, async (unitOfWork) => {
        // Everything the write depends on is re-read INSIDE the fence, through
        // the unit of work: a concurrent accept of the same invitation (or a
        // concurrent revoke) resolves it first, a concurrent accept of a
        // DIFFERENT invitation for the same email has written the member's one
        // grant, and a concurrent role deletion has removed the invited role.
        // The loser refuses instead of writing past any of them.
        const rows = unitOfWork.getRepository<Invitation>(INVITATIONS_ENTITY);
        const current = await rows.findById(row.id);
        if (current === null || current.status !== REDEEMABLE_STATUS) {
          throw new HttpError(409, 'The invitation was already handled.', {
            refusal: 'stale-state',
          });
        }
        // The ROW is the deadline: the signer rounds its lifetime up to a whole
        // second, so the token can still verify for up to a second past
        // `expiresAt`. Accepting past the row's own expiry answers 410, the
        // same refusal an expired token gets.
        if (current.expiresAt <= this.runtime.now()) {
          invitationTokenProblem('expired');
        }
        if ((await this.grants.findGrantIn(unitOfWork, tenantId, user.id)) !== null) {
          throw new HttpError(409, 'You are already a member of this workspace.', {
            refusal: 'already-member',
          });
        }
        if (
          (await this.escalation.rolePermissions(this.db, tenantId, role, unitOfWork)) === undefined
        ) {
          throw new HttpError(409, 'The invited role no longer exists.', {
            refusal: 'stale-state',
          });
        }
        await rows.update(row.id, { status: 'accepted' });
        await unitOfWork.getRepository<RoleGrant>(ROLE_GRANTS_ENTITY).create({
          id: scopedRowId(tenantId, this.runtime.uuid()),
          subject: user.id,
          role,
          scopeType: 'tenant',
          scopeId: tenantId,
          createdAt: this.runtime.now(),
        });
        return undefined;
      });
    } catch (error) {
      await recordIfRefusal(refuse, error, undefined, role);
      throw error;
    }
    const accepted = await invitations.findById(row.id);
    if (accepted === null)
      throw new HttpError(409, 'The invitation was already handled.', {
        refusal: 'stale-state',
      });
    return toInvitationResponse(accepted);
  }
}

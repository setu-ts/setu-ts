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
 * The token never appears in an API response or a problem detail, and no
 * code in this module ever logs it.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type {
  IConfig,
  IMailer,
  IRequestContext,
  ISignedValues,
  IRuntimeServices,
} from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { getConfigSection } from '@setu-ts/config-plugin';
import { HttpError, badRequest, conflict, forbidden, notFound } from '@setu-ts/exceptions';
import { Inject, Injectable } from '@setu-ts/decorator-plugin';
import type { EscalationService } from '../access/escalation.ts';
import { ESCALATION_SERVICE } from '../access/escalation.ts';
import type { GrantsService } from '../access/grants.ts';
import { GRANTS_SERVICE } from '../access/grants.ts';
import type { OwnerFenceService } from '../access/workspace.ts';
import { OWNER_FENCE_SERVICE } from '../access/workspace.ts';
import { inviteLink, parseTtlMs, TEAMS_CONFIG } from '../config.ts';
import { INVITATIONS_ENTITY, ROLE_GRANTS_ENTITY, USERS_ENTITY } from '../entities.ts';
import type { Invitation, InvitationStatus, RoleGrant, User } from '../entities.ts';
import type {
  AcceptInvitationBody,
  CreateInvitationBody,
  InvitationResponse,
} from './invitations.schemas.ts';

/** The purpose every invitation token is signed under. */
export const INVITATION_TOKEN_PURPOSE = 'team-invite';

/** The named problem type of a token that is expired (410). */
export const INVITE_TOKEN_PROBLEM_EXPIRED = 'invitation-token-expired';
/** The named problem type of a token whose shape or signature fails (400). */
export const INVITE_TOKEN_PROBLEM_INVALID = 'invitation-token-invalid';
/** The named problem type of a token that is not a token at all (400). */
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
 * Maps a failed verification to its refusal, with a NAMED problem type and a
 * fixed message: no token text, no email, no id. The named type prefixes the
 * Problem Details `detail` (the framework's formatter serves a thrown
 * `HttpError` as `about:blank` with its message as `detail`, and takes no
 * extension members from it). `expired` is 410; anything else is 400.
 *
 * @param reason - Why the signed value did not verify
 * @returns Never; throws the mapped refusal
 * @throws {HttpError} 410 for an expired token, 400 otherwise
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
    private readonly escalation: EscalationService,
    private readonly grants: GrantsService,
    private readonly fence: OwnerFenceService,
  ) {}

  /**
   * Invites an email address with a role, and mails the accept link.
   *
   * The escalation check runs on the invited role's permissions and the owner
   * rule on `owner` — both before anything is written. The member check, the
   * pending-invitation check and the row's creation run in ONE serializable
   * transaction (re-read through the unit of work), so two concurrent
   * invitations of one email cannot both create a pending row. The token is
   * signed bound to the row's `id:status` and mailed as a link after the
   * commit; it is never returned.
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
   * @throws {HttpError} 503 when the invitation was saved but the mail could
   *   not be sent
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

    const permissions = await this.escalation.rolePermissions(this.db, tenantId, body.role);
    if (permissions === undefined) throw badRequest(`Unknown role '${body.role}'.`);
    await this.escalation.assertCanGrant(ctx, tenantId, permissions);
    if (body.role === 'owner') await this.escalation.assertOwner(ctx, tenantId);

    // The checks and the create share one serializable transaction: two
    // concurrent invitations of one email serialize, and the loser re-reads the
    // winner's pending row and refuses instead of doubling it.
    const row = await this.db.transaction(
      async (unitOfWork) => {
        const users = unitOfWork.getRepository<User>(USERS_ENTITY);
        const invitations = unitOfWork.getRepository<Invitation>(INVITATIONS_ENTITY);
        // Refuse when the email already belongs to a member of this workspace.
        const matches = await users.findAll({ where: { email } });
        for (const user of matches) {
          if ((await this.grants.findGrantIn(unitOfWork, tenantId, user.id)) !== null) {
            throw conflict('That email is already a member of this workspace.');
          }
        }
        const pending = await invitations.findAll({
          where: { tenantId, email, status: REDEEMABLE_STATUS },
        });
        if (pending.length > 0) {
          throw conflict('A pending invitation for that email already exists.');
        }
        const now = this.runtime.now();
        return await invitations.create({
          id: this.runtime.uuid(),
          tenantId,
          email,
          role: body.role,
          status: REDEEMABLE_STATUS,
          invitedBy,
          expiresAt: now + parseTtlMs(INVITE_TTL),
          createdAt: now,
        });
      },
      { isolation: 'serializable' },
    );

    const token = await this.signedValues.sign(
      INVITATION_TOKEN_PURPOSE,
      {
        invitationId: row.id,
        tenantId,
      },
      { expiresIn: INVITE_TTL, bind: inviteBinding(row) },
    );
    try {
      await this.mailer.send({
        to: row.email,
        subject: 'You are invited to join a workspace',
        text:
          `You have been invited to join a workspace with the role '${row.role}'. ` +
          `Accept your invitation: ${inviteLink(PUBLIC_URL, row.id, token)}`,
      });
    } catch (error) {
      throw new HttpError(
        503,
        'The invitation was saved, but its mail could not be sent; try again later.',
        {
          cause: error instanceof Error ? error : undefined,
        },
      );
    }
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
   * revoked. Runs in a serializable transaction so a concurrent accept and
   * revoke cannot both apply: the loser re-reads the winner's state and
   * refuses.
   *
   * @param tenantId - The workspace
   * @param invitationId - The invitation to revoke
   * @throws {HttpError} 404 when the invitation is not this workspace's
   * @throws {HttpError} 409 when it is not pending, or a concurrent change
   *   resolved it first
   */
  async revokeInvitation(tenantId: string, invitationId: string): Promise<void> {
    await this.db.transaction(
      async (unitOfWork) => {
        const invitations = unitOfWork.getRepository<Invitation>(INVITATIONS_ENTITY);
        const current = await invitations.findById(invitationId);
        if (current === null || current.tenantId !== tenantId) {
          throw notFound('No such invitation.');
        }
        if (current.status !== REDEEMABLE_STATUS) {
          throw conflict('Only a pending invitation can be revoked.');
        }
        await invitations.update(invitationId, { status: 'revoked' });
      },
      { isolation: 'serializable' },
    );
  }

  /**
   * Accepts an invitation: the signed-in user joins the workspace with the
   * invited role.
   *
   * The mailed link carries BOTH the invitation's id and the token (the token
   * is bound to the invitation row's state, and the public `ISignedValues`
   * contract has no decode, so the link names the row its token was signed
   * for). The order of the refusals, each mapped to its status:
   *
   * 1. load the row the link names; a missing or foreign-tenant one is `400`
   *    (the same refusal an invalid token gets, so the answers do not
   *    distinguish further);
   * 2. verify the token against the row's CURRENT `id:status` binding — a
   *    replayed, revoked or already-accepted invitation no longer matches
   *    (`400`), a token past its lifetime is `410`, and the verified value
   *    must name the same row and tenant (`400`);
   * 3. the signed-in user's email must equal the invited email (`403`);
   * 4. in ONE owner-fence transaction, where the state the write depends on is
   *    re-read through the unit of work: the invitation still pending (a
   *    concurrent or replayed accept → `409`), the caller not ALREADY a member
   *    (two invitations accepted concurrently must not write two grants — D3's
   *    one-grant-per-member → `409`), and the invited role still existing (a
   *    role deleted between the check and the write → `409`); then mark the
   *    invitation accepted and create the `RoleGrant`.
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

    const invitations = this.db.getRepository<Invitation>(INVITATIONS_ENTITY);
    const row = await invitations.findById(body.invitationId);
    if (row === null || row.tenantId !== tenantId) throw invitationTokenProblem('invalid');

    // Against the row's CURRENT binding: the status the row carries now is the
    // one the token must have been signed against.
    const verified = await this.signedValues.verify<unknown>(INVITATION_TOKEN_PURPOSE, body.token, {
      bind: inviteBinding(row),
    });
    if (!verified.ok) throw invitationTokenProblem(verified.reason);
    const value = readTokenValue(verified.value);
    if (value === undefined || value.invitationId !== row.id || value.tenantId !== tenantId) {
      throw invitationTokenProblem('invalid');
    }

    // The invitee is whoever owns the invited address (D2): the signed-in
    // user's stored email must equal it.
    const user = await this.db.getRepository<User>(USERS_ENTITY).findById(userId);
    if (user === null || user.email.toLowerCase() !== row.email) {
      throw forbidden('Only the invited email address can accept this invitation.');
    }

    const role = row.role;
    await this.fence.inOwnerChangeTransaction(this.db, tenantId, async (unitOfWork) => {
      // Everything the write depends on is re-read INSIDE the fence, through
      // the unit of work: a concurrent accept of the same invitation (or a
      // concurrent revoke) resolves it first, a concurrent accept of a DIFFERENT
      // invitation for the same email has written the member's one grant, and a
      // concurrent role deletion has removed the invited role. The loser
      // refuses instead of writing past any of them.
      const rows = unitOfWork.getRepository<Invitation>(INVITATIONS_ENTITY);
      const current = await rows.findById(row.id);
      if (current === null || current.status !== REDEEMABLE_STATUS) {
        throw conflict('The invitation was already handled.');
      }
      if ((await this.grants.findGrantIn(unitOfWork, tenantId, user.id)) !== null) {
        throw conflict('You are already a member of this workspace.');
      }
      if (
        (await this.escalation.rolePermissions(this.db, tenantId, role, unitOfWork)) === undefined
      ) {
        throw conflict('The invited role no longer exists.');
      }
      await rows.update(row.id, { status: 'accepted' });
      await unitOfWork.getRepository<RoleGrant>(ROLE_GRANTS_ENTITY).create({
        id: this.runtime.uuid(),
        subject: user.id,
        role,
        scopeType: 'tenant',
        scopeId: tenantId,
        createdAt: this.runtime.now(),
      });
      return undefined;
    });
    const accepted = await invitations.findById(row.id);
    if (accepted === null) throw conflict('The invitation was already handled.');
    return toInvitationResponse(accepted);
  }
}

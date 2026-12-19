/**
 * The harness the tests share: development secrets set BEFORE the app is
 * composed, the real app built from `createApp`, users seeded through the
 * same database the app reads, and tokens minted through the app's own JWT
 * service. The invitation link is captured with a mail interceptor, never a
 * fake mailer.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { MailInterceptor, MailMessage } from '@setu-ts/common';
import type { IKernelApplication } from '@setu-ts/kernel';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { createTestApp, inject } from '@setu-ts/testing';
import { createApp, TENANT_HEADER } from '../../setu.config.ts';
import { INVITATION_TOKEN_PURPOSE } from '../../src/modules/invitations/invitations.service.ts';
import { USERS_ENTITY } from '../../src/modules/entities.ts';
import type { User } from '../../src/modules/entities.ts';

// Development values ONLY (see `.env.example`), set before createApp() runs,
// because AuthPlugin snapshots the environment at startup. The two secrets
// are different, and each is at least 32 bytes.
process.env['JWT_SECRET'] = 'dev-only-teams-jwt-secret-0123456789abcdef';
process.env['SIGNING_SECRET'] = 'dev-only-teams-signing-secret-fedcba9876543210';
process.env['TEAMS_INVITE_TTL'] = '48h';
process.env['TEAMS_PUBLIC_URL'] = 'http://localhost:3000';
process.env['TEAMS_AUDIT_KEY'] = 'dev-only-teams-audit-key-0123456789abcdef';

/** The tenant (workspace) most tests drive. */
export const TENANT = 'acme';

/** The `TEAMS_PUBLIC_URL` the tests set, so link assertions match the env. */
export const TEAMS_PUBLIC_URL = 'http://localhost:3000';

/** A captured outgoing mail message. */
type CapturedMail = MailMessage;

/** What one test scenario runs on. */
export interface Harness {
  readonly app: IKernelApplication;
  readonly db: IDatabaseService;
  /** Every mail the app sent, in send order. */
  readonly mails: CapturedMail[];
}

/**
 * Starts the real app with a mail interceptor capturing every message. Extra
 * interceptors run after the capture, so a test can make ONE send fail
 * (finding: a signing or mailing failure must not strand the row).
 *
 * @param options - Extra mail interceptors to append after the capture
 * @returns The harness
 */
export async function startApp(
  options: { readonly interceptors?: readonly MailInterceptor[] } = {},
): Promise<Harness> {
  const mails: CapturedMail[] = [];
  const capture: MailInterceptor = (message) => {
    mails.push(message);
    return message;
  };
  const app = await createTestApp({
    app: createApp(undefined, undefined, {
      interceptors: [...(options.interceptors ?? []), capture],
    }),
  });
  const db = app.services.get(CAPABILITIES.DATABASE);
  return { app, db, mails };
}

/**
 * Seeds a user row directly, the way an account directory would have it.
 *
 * @param harness - The running scenario
 * @param id - The user's principal id
 * @param email - The address (stored lower-cased, as the service stores them)
 * @returns The stored row
 */
export async function seedUser(harness: Harness, id: string, email: string): Promise<User> {
  const runtime = harness.app.services.get(CAPABILITIES.RUNTIME);
  return await harness.db.getRepository<User>(USERS_ENTITY).create({
    id,
    email: email.toLowerCase(),
    createdAt: runtime.now(),
  });
}

/**
 * Mints an access token for a user, the way a sign-in would.
 *
 * @param harness - The running scenario
 * @param userId - The user's principal id
 * @returns The signed JWT
 */
export async function signIn(harness: Harness, userId: string): Promise<string> {
  const jwt = harness.app.services.get(CAPABILITIES.JWT);
  return await jwt.sign({ sub: userId }, { expiresIn: '1h' });
}

/** The Bearer header for one user's token. */
export function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

/** One response, wire-level. */
export interface CallResponse {
  readonly statusCode: number;
  readonly body: string | undefined;
  /** The body parsed as JSON (assert-guarded by the caller's expectation). */
  json<T>(): T;
}

/**
 * Arms the interleaving seam: the NEXT `db.transaction` call the app makes —
 * the write-under-test's owner-fence commit — pauses before the transaction
 * begins, runs `interleave` (another request, to completion), and only then
 * proceeds. The hook is a test-only seam on the same `IDatabaseService`
 * instance the production fence resolves; the production path takes no other
 * branch. One gate per arming.
 *
 * @param harness - The running scenario
 * @param interleave - The concurrent request(s) to complete while the write
 *   under test is parked at its fence
 */
export function gateNextTransaction(harness: Harness, interleave: () => Promise<void>): void {
  const db = harness.db as unknown as {
    transaction: (
      work: (uow: unknown) => Promise<unknown>,
      options?: { readonly isolation?: string },
    ) => Promise<unknown>;
  };
  const original = db.transaction.bind(db);
  let armed = true;
  db.transaction = async (work, options) => {
    if (armed) {
      armed = false;
      await interleave();
    }
    return await original(work, options);
  };
}
/**
 * Arms the interleaving seam the code-review probes used: the NEXT workspace
 * row read the app makes — the fence's `beginOwnerChange` version read —
 * runs `interleave` (another request, to completion) BEFORE the version is
 * read, so the concurrent write lands in the window between the parked
 * request's decision reads and its fence. The hook is a test-only seam on
 * the same `IDatabaseService` instance the production fence resolves; the
 * production path takes no other branch. One gate per arming.
 *
 * @param harness - The running scenario
 * @param interleave - The concurrent request(s) to complete inside the
 *   parked request's decision window
 */
/**
 * Arms a one-shot clock shift: `runtime.now()` returns the real time plus
 * `offsetMs` until the returned restore function runs. The hook patches the
 * SAME `IRuntimeServices` instance the production services resolve, so
 * every clock read in the app shifts with it.
 *
 * @param harness - The running scenario
 * @param offsetMs - The signed offset from the real clock, in milliseconds
 * @returns The restore function (put the clock back)
 */
export function travelInTime(harness: Harness, offsetMs: number): () => void {
  const runtime = harness.app.services.get(CAPABILITIES.RUNTIME) as unknown as {
    now: () => number;
  };
  const realNow = runtime.now.bind(runtime);
  runtime.now = (): number => realNow() + offsetMs;
  return () => {
    runtime.now = realNow;
  };
}

/**
 * Arms a one-shot write failure on a COMMITTED-store repository (outside any
 * transaction): the next `update` call on `entity`'s repository rejects with
 * a plain `Error('boom')` — a database outage, not an `HttpError` — and the
 * override restores itself. Every other entity and method passes through.
 *
 * @param harness - The running scenario
 * @param entity - The entity whose committed-store `update` fails once
 */
export function failNextRepositoryUpdate(harness: Harness, entity: string): void {
  const db = harness.db as unknown as { getRepository: (name: string) => unknown };
  const original = db.getRepository.bind(db);
  let armed = true;
  db.getRepository = (name: string) => {
    const repo = original(name) as { update?: (...args: unknown[]) => Promise<unknown> };
    if (!armed || name !== entity) return repo;
    const failing = Object.create(repo) as Record<string, unknown>;
    failing['update'] = (...args: unknown[]) => {
      armed = false;
      db.getRepository = original;
      void args;
      return Promise.reject(new Error('boom'));
    };
    return failing;
  };
}

export function gateNextWorkspaceRead(harness: Harness, interleave: () => Promise<void>): void {
  const db = harness.db as unknown as {
    getRepository: (entity: string) => unknown;
  };
  const original = db.getRepository.bind(db);
  let armed = true;
  db.getRepository = (entity: string) => {
    const repo = original(entity) as { findById: (id: string) => Promise<unknown> };
    if (!armed || entity !== 'Workspace') return repo;
    armed = false;
    const originalFindById = repo.findById.bind(repo);
    // The prototype chain keeps every repository member; only the read the
    // fence bases its version on is gated.
    const gated = Object.create(repo) as { findById: (id: string) => Promise<unknown> };
    gated.findById = async (id: string) => {
      await interleave();
      return await originalFindById(id);
    };
    return gated;
  };
}

/**
 * Arms a one-shot failure INSIDE the next transaction: the unit of work the
 * app's `db.transaction` hands to its callback carries a repository whose
 * `method` on `entity` rejects with a plain `Error('boom')` — not an
 * `HttpError` — simulating a database outage or a bug inside the write.
 * Every other entity, method and later call passes through untouched, and
 * the hook is a test-only seam on the same `IDatabaseService` instance the
 * production fence resolves. One failure per arming.
 *
 * @param harness - The running scenario
 * @param entity - The entity whose in-transaction repository fails
 * @param method - The repository method that rejects
 */
export function failNextTransactionCall(harness: Harness, entity: string, method: string): void {
  const db = harness.db as unknown as {
    transaction: (
      work: (uow: unknown) => Promise<unknown>,
      options?: { readonly isolation?: string },
    ) => Promise<unknown>;
  };
  const original = db.transaction.bind(db);
  let armed = true;
  db.transaction = async (work, options) => {
    if (!armed) return await original(work, options);
    armed = false;
    return await original(async (uow: unknown) => {
      const unit = uow as { getRepository: (name: string) => unknown };
      const originalGetRepository = unit.getRepository.bind(unit);
      let repoArmed = true;
      unit.getRepository = (name: string) => {
        const repo = originalGetRepository(name) as Record<string, unknown>;
        if (!repoArmed || name !== entity) return repo;
        repoArmed = false;
        // The prototype chain keeps every repository member; only the one
        // method named below rejects, once, with a non-HTTP error.
        const failing = Object.create(repo) as Record<string, unknown>;
        failing[method] = () => Promise.reject(new Error('boom'));
        return failing;
      };
      return await work(unit);
    }, options);
  };
}

/**
 * One request against the app.
 *
 * @param harness - The running scenario
 * @param method - The HTTP method
 * @param url - The path
 * @param options - Tenant header, body, extra headers
 * @returns The response
 */
export async function call(
  harness: Harness,
  method: string,
  url: string,
  options: {
    tenant?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<CallResponse> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.tenant !== undefined) headers[TENANT_HEADER] = options.tenant;
  const response = await inject(harness.app, {
    method,
    url,
    headers,
    ...(options.body === undefined ? {} : { body: options.body as Record<string, unknown> }),
  });
  return {
    statusCode: response.statusCode,
    body: response.body ?? undefined,
    json: <T>() => JSON.parse(response.body ?? '') as T,
  };
}

/**
 * The two parts the accept route takes, parsed from the most recent mailed
 * link — the link names the invitation (the token is bound to that row's
 * state) and carries the token.
 *
 * @param harness - The running scenario
 * @returns The invitation id and token from the link
 */
export function lastInvitedLinkParts(harness: Harness): { invitationId: string; token: string } {
  const link = lastInvitedLink(harness);
  const query = new URL(link).searchParams;
  const invitationId = query.get('invitation');
  const token = query.get('token');
  if (invitationId === null || token === null) {
    throw new Error('the captured mail carries no accept link parts');
  }
  return { invitationId, token };
}

/**
 * The accept URL the invitation mail carries.
 *
 * @param harness - The running scenario
 * @returns The absolute link
 */
export function lastInvitedLink(harness: Harness): string {
  const text = harness.mails.at(-1)?.text ?? '';
  const match = /https?:\/\/\S*\/invitations\/accept\?\S+/.exec(text);
  if (match === null) throw new Error('no accept link in the captured mail');
  return match[0];
}

/**
 * Invites an email and captures the mailed token.
 *
 * @param harness - The running scenario
 * @param inviterToken - The inviter's access token
 * @param email - The address to invite
 * @param role - The role to invite with
 * @param tenant - The workspace to invite into
 * @returns The response
 */
export async function invite(
  harness: Harness,
  inviterToken: string,
  email: string,
  role: string,
  tenant: string = TENANT,
): Promise<CallResponse> {
  return await call(harness, 'POST', '/invitations', {
    tenant,
    headers: bearer(inviterToken),
    body: { email, role },
  });
}

/**
 * Waits until the signed-values service refuses a token as expired — the
 * deterministic stand-in for a fake clock: the poll ends exactly when the
 * framework's own verify answers `expired`, so the assertion that follows
 * never races the token's remaining lifetime.
 *
 * @param harness - The running scenario
 * @param token - The token that should expire
 * @param bind - The text the token was signed bound to (a bound token
 *   answers `invalid`, never `expired`, without it)
 * @returns When the token verifies as expired
 */
export async function waitForExpiry(harness: Harness, token: string, bind: string): Promise<void> {
  const signed = harness.app.services.get(CAPABILITIES.SIGNED_VALUES);
  const runtime = harness.app.services.get(CAPABILITIES.RUNTIME);
  const deadline = runtime.now() + 10_000;
  for (;;) {
    const result = await signed.verify(INVITATION_TOKEN_PURPOSE, token, { bind });
    if (!result.ok && result.reason === 'expired') return;
    if (runtime.now() > deadline) throw new Error('the token never expired');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

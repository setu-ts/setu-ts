/**
 * The `IAccountFlows` implementation: password reset and email verification
 * over reserved-purpose signed values, single-use by state binding.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type {
  EmailVerificationOutcome,
  EmailVerificationSendOutcome,
  IAccountFlows,
  IRuntimeServices,
  IServiceRegistry,
  PasswordResetOutcome,
  SignedValueResult,
} from '@setu-ts/common';
import { AccountFlowConfigurationError } from '../errors.ts';
import type { AccountDirectory, AccountRecord } from '../interfaces/index.ts';
import type { PasswordHasher } from '../services/password-hasher.ts';
import { digestSessionStamp } from '../sign-in/session-stamp.ts';
import type { SignedValuesService } from '../signing/signed-values.ts';
import { hasSpaceOrControl } from '../signing/signed-url.ts';
import { sendAccountMail } from './account-mail.ts';
import type { ResolvedAccountFlow, ResolvedAccountFlows } from './config.ts';

/** The reserved purpose of a reset token. */
export const PASSWORD_RESET_PURPOSE = 'setu.password-reset';

/** The reserved purpose of a verification token. */
export const EMAIL_VERIFICATION_PURPOSE = 'setu.email-verification';

/** The longest email address this service accepts, in UTF-16 code units: an input cap, not the SMTP limit. */
const MAX_EMAIL_LENGTH = 320;

/** The longest new password accepted, bounding the hashing cost. */
const MAX_PASSWORD_LENGTH = 1024;

/** What a refused reset link logs: fixed, so no token or address can reach the log. */
const REFUSED_RESET_LINK =
  'password reset not mailed: the passwordReset.link callback must return an absolute http(s) URL';

/** How long `stop` waits for detached deliveries. */
export const DELIVERY_DRAIN_MS = 5000;

/** What the service needs. */
export interface AccountFlowsDeps {
  readonly flows: ResolvedAccountFlows;
  readonly directory: AccountDirectory;
  readonly signer: SignedValuesService;
  readonly hasher: Pick<PasswordHasher, 'hash'>;
  readonly services: IServiceRegistry;
  readonly runtime: Pick<IRuntimeServices, 'subtle' | 'setTimeout' | 'clearTimeout' | 'waitUntil'>;
}

/** The binding of a reset token: the address and the current password hash. */
function resetBinding(record: AccountRecord): string {
  return JSON.stringify([record.email, record.passwordHash]);
}

/** The binding of a verification token: the address. */
function verificationBinding(record: AccountRecord): string {
  return JSON.stringify([record.email]);
}

/** The account id a token names, read before verification only to load the record. */
function subjectOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const sub = (value as Record<string, unknown>)['sub'];
  return typeof sub === 'string' && sub !== '' ? sub : undefined;
}

/** Maps a failed verification to the redemption outcome. */
function refusal(result: SignedValueResult<unknown>): { readonly status: 'invalid' | 'expired' } {
  return { status: !result.ok && result.reason === 'expired' ? 'expired' : 'invalid' };
}

/**
 * Password reset and email verification.
 *
 * @since 0.14.0
 */
export class AccountFlowsService implements IAccountFlows {
  readonly #deps: AccountFlowsDeps;
  readonly #pending = new Set<Promise<void>>();

  /** @param deps - The resolved options and collaborators */
  constructor(deps: AccountFlowsDeps) {
    this.#deps = deps;
  }

  /** @inheritdoc */
  requestPasswordReset(email: string): Promise<void> {
    let flow: ResolvedAccountFlow;
    try {
      flow = this.#flow('passwordReset');
      if (
        typeof email !== 'string' ||
        email.length < 3 ||
        email.length > MAX_EMAIL_LENGTH ||
        !email.includes('@')
      ) {
        throw new RangeError('account flows: not an email address.');
      }
    } catch (error) {
      return Promise.reject(error as Error);
    }
    // Detached, so a known and an unknown address answer alike and at once: the lookup starts on a
    // later task, so even a directory doing synchronous work before its promise cannot delay the
    // answer. The failure names its stage only: an error's own text may carry the address.
    let stage: 'lookup' | 'send' = 'lookup';
    const job: Promise<void> = new Promise<void>((resolve) => {
      this.#deps.runtime.setTimeout(resolve, 0);
    })
      .then(() =>
        this.#deliverReset(flow, email, () => {
          stage = 'send';
        }),
      )
      .then(
        () => undefined,
        (error: unknown) =>
          // A refused link is the application's configuration, not a delivery
          // fault. Fixed text: an error thrown from the app's own callback could
          // carry the token.
          error instanceof AccountFlowConfigurationError
            ? this.#warn(REFUSED_RESET_LINK, { stage: 'configuration' })
            : this.#warn('password reset delivery failed', { stage }),
      );
    const tracked = job.finally(() => this.#pending.delete(tracked));
    this.#pending.add(tracked);
    // Where an invocation ends with its response (Workers), keep it alive until
    // the delivery settles; elsewhere drain() on stop is the bound.
    // A throwing waitUntil is ignored, as the kernel's keepAlive does: the
    // delivery is already queued, so the answer must not change.
    try {
      this.#deps.runtime.waitUntil?.(tracked);
    } catch {
      // drain() on stop still bounds it.
    }
    return Promise.resolve();
  }

  /** @inheritdoc */
  async resetPassword(token: string, newPassword: string): Promise<PasswordResetOutcome> {
    this.#flow('passwordReset');
    if (
      typeof newPassword !== 'string' ||
      newPassword.length === 0 ||
      newPassword.length > MAX_PASSWORD_LENGTH
    ) {
      throw new RangeError(
        `account flows: a new password is 1 to ${MAX_PASSWORD_LENGTH} characters.`,
      );
    }
    const id = subjectOf(this.#deps.signer.peek(token));
    const record = id === undefined ? null : snapshotOf(await this.#deps.directory.findById(id));
    if (record === null) return { status: 'invalid' };
    const result = await this.#deps.signer.verifyReserved<unknown>(PASSWORD_RESET_PURPOSE, token, {
      bind: resetBinding(record),
    });
    if (!result.ok || subjectOf(result.value) !== record.id) return refusal(result);
    const before = await this.#stamp(record.id);
    const hash = await this.#deps.hasher.hash(newPassword);
    // Conditional on the hash and the email the token was verified against
    // (M147 D15, D26): of two racing redemptions, only one can write, and an
    // email change that lands mid-flow refuses the write.
    const written = await this.#deps.directory.setPasswordHash(record.id, hash, {
      expectedHash: record.passwordHash,
      expectedEmail: record.email,
    });
    if (written !== true) return { status: 'invalid' };
    const after = await this.#stamp(record.id);
    if (before === after) {
      throw new AccountFlowConfigurationError(
        'account flows: the password was changed but the session stamp did not change, so the ' +
          "user's sessions are still signed in. Derive the stamp from the password hash or a " +
          'version that setPasswordHash bumps.',
      );
    }
    return { status: 'reset', userId: record.id };
  }

  /** @inheritdoc */
  async sendEmailVerification(userId: string): Promise<EmailVerificationSendOutcome> {
    const flow = this.#flow('emailVerification');
    const record =
      typeof userId === 'string' ? snapshotOf(await this.#deps.directory.findById(userId)) : null;
    if (record === null) return 'unknown-account';
    if (record.emailVerified) return 'already-verified';
    await this.#send(flow, 'email-verification', record, EMAIL_VERIFICATION_PURPOSE);
    return 'sent';
  }

  /** @inheritdoc */
  async verifyEmail(token: string): Promise<EmailVerificationOutcome> {
    this.#flow('emailVerification');
    const id = subjectOf(this.#deps.signer.peek(token));
    const record = id === undefined ? null : snapshotOf(await this.#deps.directory.findById(id));
    if (record === null) return { status: 'invalid' };
    const result = await this.#deps.signer.verifyReserved<unknown>(
      EMAIL_VERIFICATION_PURPOSE,
      token,
      { bind: verificationBinding(record) },
    );
    if (!result.ok || subjectOf(result.value) !== record.id) return refusal(result);
    if (record.emailVerified) return { status: 'already-verified' };
    // Conditional on the address the token was verified against (M147 D26): an
    // email change between the lookup and this write refuses it.
    const written = await this.#deps.directory.markEmailVerified(record.id, record.email);
    if (written !== true) return { status: 'invalid' };
    return { status: 'verified', userId: record.id };
  }

  /**
   * Waits for detached deliveries, bounded at {@linkcode DELIVERY_DRAIN_MS}.
   *
   * @returns When every delivery settled or the bound passed
   */
  async drain(): Promise<void> {
    if (this.#pending.size === 0) return;
    let handle: ReturnType<AccountFlowsDeps['runtime']['setTimeout']> | undefined;
    const bound = new Promise<void>((resolve) => {
      handle = this.#deps.runtime.setTimeout(resolve, DELIVERY_DRAIN_MS);
    });
    await Promise.race([Promise.allSettled([...this.#pending]).then(() => undefined), bound]);
    if (handle !== undefined) this.#deps.runtime.clearTimeout(handle);
  }

  /** The configured flow, or a named refusal when it was not configured. */
  #flow(name: 'passwordReset' | 'emailVerification'): ResolvedAccountFlow {
    const flow = this.#deps.flows[name];
    if (flow === undefined) {
      throw new AccountFlowConfigurationError(`account flows: accounts.${name} is not configured.`);
    }
    return flow;
  }

  /** Looks the address up and mails a reset link when it names an account. */
  async #deliverReset(
    flow: ResolvedAccountFlow,
    email: string,
    sending: () => void,
  ): Promise<void> {
    const record = snapshotOf(await this.#deps.directory.findByEmail(email));
    if (record === null) return;
    sending();
    await this.#send(flow, 'password-reset', record, PASSWORD_RESET_PURPOSE);
  }

  /** Signs a token bound to the record and mails its link. */
  async #send(
    flow: ResolvedAccountFlow,
    kind: 'password-reset' | 'email-verification',
    record: AccountRecord,
    purpose: string,
  ): Promise<void> {
    const bind = kind === 'password-reset' ? resetBinding(record) : verificationBinding(record);
    const token = await this.#deps.signer.signReserved(
      purpose,
      { sub: record.id },
      { expiresIn: flow.expiresIn, bind },
    );
    const verified = await this.#deps.signer.verifyReserved<unknown>(purpose, token, { bind });
    // A token this service just signed verifies; its expiry is read back from it.
    // One that does not (its lifetime ran out in between) is never mailed.
    if (!verified.ok) {
      throw new Error(
        `account flows: the ${kind} token just signed did not verify (${verified.reason}).`,
      );
    }
    const expiresAt = verified.expiresAt;
    const link = flow.link(token);
    if (!isAbsoluteHttpUrl(link)) {
      // Named without the link: it carries the token.
      throw new AccountFlowConfigurationError(
        `account flows: the ${kind === 'password-reset' ? 'passwordReset' : 'emailVerification'}.link ` +
          'callback must return an absolute http(s) URL; a mail reader has no base to resolve a relative one.',
      );
    }
    const mailer = this.#deps.services.get(CAPABILITIES.MAIL);
    await sendAccountMail(mailer, kind, record.email, link, expiresAt, flow.mail);
  }

  /** The stamp digest for an account id. */
  async #stamp(id: string): Promise<string | null> {
    const read = this.#deps.flows.sessionStamp;
    // resolveAccountFlows refuses passwordReset without a stamp.
    return await digestSessionStamp(
      { read: read as NonNullable<typeof read>, subtle: this.#deps.runtime.subtle },
      { id },
    );
  }

  /** Logs a detached failure with no address or error text; a throwing logger cannot escape. */
  #warn(message: string, metadata: { readonly stage: 'lookup' | 'send' | 'configuration' }): void {
    try {
      if (this.#deps.services.has(CAPABILITIES.LOGGER)) {
        this.#deps.services.get(CAPABILITIES.LOGGER).warn(`account flows: ${message}`, metadata);
      }
    } catch {
      // A failing logger must not turn a delivery failure into an unhandled rejection.
    }
  }
}

/**
 * A copy of the directory's record, taken once: a directory may hand back a
 * live view, and the token's binding, the conditional write and the mail's
 * recipient must all use the state that was read.
 *
 * @param record - What the directory answered
 * @returns A frozen copy, or `null`
 */
function snapshotOf(record: AccountRecord | null): AccountRecord | null {
  if (record === null) return null;
  return Object.freeze({
    id: record.id,
    email: record.email,
    emailVerified: record.emailVerified,
    passwordHash: record.passwordHash,
  });
}

/**
 * Whether a link is an absolute http: or https: URL that names its host (`https://…`).
 *
 * @param link - What the application's `link` callback returned
 * @returns Whether a mail reader can open it as is
 */
function isAbsoluteHttpUrl(link: unknown): boolean {
  // An explicit authority is required: `https:app.example/x` parses as absolute
  // here, but a mail reader with a base resolves it against its own host.
  if (typeof link !== 'string' || !/^https?:\/\/[^/\\?#]/i.test(link)) return false;
  // The raw string is mailed, so nothing the parser would repair may pass: a
  // space, a newline or another control character could split the link.
  if (hasSpaceOrControl(link)) return false;
  try {
    const url = new URL(link);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

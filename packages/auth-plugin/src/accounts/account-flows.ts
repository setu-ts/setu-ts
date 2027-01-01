/**
 * The `IAccountFlows` implementation: password reset and email verification
 * over reserved-purpose signed values, single-use by state binding.
 *
 * @module
 */
import { CAPABILITIES, describeError, describeValueKind, guardLogger } from '@setu-ts/common';
import type {
  AccountFlowCallOptions,
  EmailVerificationOutcome,
  EmailVerificationSendOutcome,
  IAccountFlows,
  IRuntimeServices,
  IServiceRegistry,
  PasswordResetOutcome,
  SignedValueResult,
} from '@setu-ts/common';
import { AccountFlowConfigurationError } from '../errors.ts';
import type { AccountDirectory, AccountRecord, AccountScope } from '../interfaces/index.ts';
import type { PasswordHasher } from '../services/password-hasher.ts';
import { digestSessionStamp } from '../sign-in/session-stamp.ts';
import type { SignedValuesService } from '../signing/signed-values.ts';
import { hasSpaceOrControl } from '../signing/signed-url.ts';
import { sendAccountMail } from './account-mail.ts';
import { callStore } from '../utils/store-fault.ts';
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

/** What a record that cannot be matched to the call's tenant logs: fixed, for the same reason. */
const UNSCOPED_RECORD =
  'the account directory returned a record whose tenant does not fit the call: return `tenantId` on ' +
  'every record when the call names a tenant, and name the tenant of an account that has one';

/** What a record without a usable id logs: fixed, for the same reason. */
const UNUSABLE_RECORD_ID =
  'the account directory returned a record whose id is not a non-empty string: return `id` as ' +
  'text, for example String(row.id)';

/**
 * A directory record that cannot be used: its `tenantId` does not fit the call
 * (missing while the call named one, or present while it named none), or it has
 * no usable `id`. Internal, so the redemption paths can tell it from an error
 * the application threw.
 */
class UnusableAccountError extends AccountFlowConfigurationError {
  /** The fixed text the detached and redemption paths log. */
  readonly reason: string;

  /** @param reason - The text for {@linkcode reason} */
  constructor(reason: string) {
    super(`account flows: ${reason}.`);
    this.reason = reason;
  }
}

/** How long each of the two waits of `stop` for detached deliveries may last. */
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

/** A binding's tenant part: absent without a tenant, so those tokens keep their form. */
function tenantPart(scope: AccountScope): readonly string[] {
  return scope.tenantId === null ? [] : [scope.tenantId];
}

/** The binding of a reset token: the address, the current password hash and the tenant. */
function resetBinding(record: AccountRecord, scope: AccountScope): string {
  return JSON.stringify([record.email, record.passwordHash, ...tenantPart(scope)]);
}

/** The binding of a verification token: the address and the tenant. */
function verificationBinding(record: AccountRecord, scope: AccountScope): string {
  return JSON.stringify([record.email, ...tenantPart(scope)]);
}

/** Reads the call's tenant after refusing the retired spelling. */
function readTenantId(options: AccountFlowCallOptions | undefined): unknown {
  if (options !== undefined && Reflect.has(Object(options), 'tenant')) {
    throw new AccountFlowConfigurationError("account flows: 'tenant' was renamed to 'tenantId'.");
  }
  return options?.tenantId;
}

/** The scope of a call that names no tenant, or shares accounts between tenants. */
const SHARED_SCOPE: AccountScope = Object.freeze({ tenantId: null });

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
  requestPasswordReset(email: string, options?: AccountFlowCallOptions): Promise<void> {
    let flow: ResolvedAccountFlow;
    let scope: AccountScope;
    try {
      flow = this.#flow('passwordReset');
      scope = this.#issueScope(options);
      if (
        typeof email !== 'string' ||
        email.length < 3 ||
        email.length > MAX_EMAIL_LENGTH ||
        !email.includes('@')
      ) {
        throw new RangeError(
          `account flows: not an email address; received ${describeValueKind(email)}.`,
        );
      }
    } catch (error) {
      return Promise.reject(error as Error);
    }
    // Detached, so a known and an unknown address answer alike and at once: the lookup starts on a
    // later task, so even a directory doing synchronous work before its promise cannot delay the
    // answer. A failed lookup logs its stage only. A failed send logs its cause too, without the
    // addresses, the token and the link: a mailer's error can repeat the message it was given.
    let stage: 'lookup' | 'send' = 'lookup';
    const hidden: string[] = [email];
    const job: Promise<void> = new Promise<void>((resolve) => {
      this.#deps.runtime.setTimeout(resolve, 0);
    })
      .then(() =>
        this.#deliverReset(flow, email, scope, (value) => {
          stage = 'send';
          hidden.push(value);
        }),
      )
      .then(
        () => undefined,
        (error: unknown) =>
          error instanceof UnusableAccountError
            ? this.#warn(error.reason, { stage: 'configuration' })
            : // A refused link is the application's configuration, not a delivery
              // fault. Fixed text: an error thrown from the app's own callback could
              // carry the token.
              error instanceof AccountFlowConfigurationError
              ? this.#warn(REFUSED_RESET_LINK, { stage: 'configuration' })
              : this.#warn(
                  'password reset delivery failed',
                  stage === 'send'
                    ? { stage, error: withoutValues(describeError(error), hidden) }
                    : { stage },
                ),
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
  async resetPassword(
    token: string,
    newPassword: string,
    options?: AccountFlowCallOptions,
  ): Promise<PasswordResetOutcome> {
    this.#flow('passwordReset');
    const scope = this.#scope(readTenantId(options));
    if (
      typeof newPassword !== 'string' ||
      newPassword.length === 0 ||
      newPassword.length > MAX_PASSWORD_LENGTH
    ) {
      throw new RangeError(
        `account flows: a new password is 1 to ${MAX_PASSWORD_LENGTH} characters; received ${describeValueKind(newPassword)}.`,
      );
    }
    if (scope === null) return { status: 'invalid' };
    const record = await this.#redeeming(token, scope);
    if (record === null) return { status: 'invalid' };
    const result = await this.#deps.signer.verifyReserved<unknown>(PASSWORD_RESET_PURPOSE, token, {
      bind: resetBinding(record, scope),
    });
    if (!result.ok || subjectOf(result.value) !== record.id) return refusal(result);
    const before = await this.#stamp(record);
    const hash = await this.#deps.hasher.hash(newPassword);
    // Conditional on the hash and the email the token was verified against
    // (M147 D15, D26): of two racing redemptions, only one can write, and an
    // email change that lands mid-flow refuses the write.
    const written = await callStore('auth-plugin: account directory', () =>
      this.#deps.directory.setPasswordHash(
        record.id,
        hash,
        { expectedHash: record.passwordHash, expectedEmail: record.email },
        scope,
      ),
    );
    if (!wasWritten(written, 'setPasswordHash')) return { status: 'invalid' };
    // Read again, because the claims the stamp is derived from may have changed
    // with the password. An account gone by now has no session left to end.
    const current = this.#accountOf(
      await callStore('auth-plugin: account directory', () =>
        this.#deps.directory.findById(record.id, scope),
      ),
      scope,
    );
    if (current === null) return { status: 'invalid' };
    const after = await this.#stamp(current);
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
  async sendEmailVerification(
    userId: string,
    options?: AccountFlowCallOptions,
  ): Promise<EmailVerificationSendOutcome> {
    const flow = this.#flow('emailVerification');
    const scope = this.#issueScope(options);
    const record =
      typeof userId === 'string'
        ? this.#accountOf(
            await callStore('auth-plugin: account directory', () =>
              this.#deps.directory.findById(userId, scope),
            ),
            scope,
          )
        : null;
    if (record === null) return 'unknown-account';
    if (isVerified(record)) return 'already-verified';
    await this.#send(flow, 'email-verification', record, scope, EMAIL_VERIFICATION_PURPOSE);
    return 'sent';
  }

  /** @inheritdoc */
  async verifyEmail(
    token: string,
    options?: AccountFlowCallOptions,
  ): Promise<EmailVerificationOutcome> {
    this.#flow('emailVerification');
    const scope = this.#scope(readTenantId(options));
    if (scope === null) return { status: 'invalid' };
    const record = await this.#redeeming(token, scope);
    if (record === null) return { status: 'invalid' };
    const result = await this.#deps.signer.verifyReserved<unknown>(
      EMAIL_VERIFICATION_PURPOSE,
      token,
      { bind: verificationBinding(record, scope) },
    );
    if (!result.ok || subjectOf(result.value) !== record.id) return refusal(result);
    if (isVerified(record)) return { status: 'already-verified' };
    // Conditional on the address the token was verified against (M147 D26): an
    // email change between the lookup and this write refuses it.
    const written = await callStore('auth-plugin: account directory', () =>
      this.#deps.directory.markEmailVerified(record.id, record.email, scope),
    );
    if (!wasWritten(written, 'markEmailVerified')) return { status: 'invalid' };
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

  /**
   * The scope a call names, or `null` for a malformed tenant.
   *
   * @param tenant - The tenant the call stated
   * @throws {AccountFlowConfigurationError} When multi-tenancy is registered and the
   *   call states no tenant: refused before any lookup, alike for every address
   */
  #scope(tenant: unknown): AccountScope | null {
    if (tenant === undefined) {
      if (this.#deps.services.has(CAPABILITIES.MULTI_TENANCY)) {
        throw new AccountFlowConfigurationError(
          'account flows: multi-tenancy is registered, so every call must state its tenant; ' +
            'pass { tenantId }, or { tenantId: null } when all tenants share the accounts.',
        );
      }
      return SHARED_SCOPE;
    }
    if (tenant === null) return SHARED_SCOPE;
    if (typeof tenant !== 'string' || tenant === '' || !tenant.isWellFormed()) return null;
    return Object.freeze({ tenantId: tenant });
  }

  /** The scope of a call that issues a token, which refuses a malformed tenant by name. */
  #issueScope(options: AccountFlowCallOptions | undefined): AccountScope {
    const tenant = readTenantId(options);
    const scope = this.#scope(tenant);
    if (scope === null) {
      throw new RangeError(
        `account flows: the tenant must be a non-empty, well-formed string; received ${describeValueKind(tenant)}.`,
      );
    }
    return scope;
  }

  /**
   * The account a presented token names, loaded before its signature is checked.
   * A record that cannot be used is logged and answered as no account: the
   * id is the caller's own text, so an error here would say that it exists.
   */
  async #redeeming(token: string, scope: AccountScope): Promise<AccountRecord | null> {
    const id = subjectOf(this.#deps.signer.peek(token));
    if (id === undefined) return null;
    const found = await callStore('auth-plugin: account directory', () =>
      this.#deps.directory.findById(id, scope),
    );
    try {
      return this.#accountOf(found, scope);
    } catch (error) {
      if (!(error instanceof UnusableAccountError)) throw error;
      this.#warn(error.reason, { stage: 'configuration' });
      return null;
    }
  }

  /**
   * A private copy of the directory's record when it belongs to the call's tenant.
   *
   * @throws {UnusableAccountError} When the record cannot be judged against the call, or has no id
   */
  #accountOf(found: AccountRecord | null, scope: AccountScope): AccountRecord | null {
    const record = snapshotOf(found);
    if (record === null) return null;
    // Before any mail is sent or anything written: a token for such a record
    // could never be redeemed.
    const id: unknown = record.id;
    if (typeof id !== 'string' || id === '') throw new UnusableAccountError(UNUSABLE_RECORD_ID);
    if (scope.tenantId === null) {
      if (record.tenantId !== undefined && record.tenantId !== null) {
        throw new UnusableAccountError(UNSCOPED_RECORD);
      }
      return record;
    }
    if (record.tenantId === undefined) throw new UnusableAccountError(UNSCOPED_RECORD);
    return record.tenantId === scope.tenantId ? record : null;
  }

  /** Looks the address up and mails a reset link when it names an account. */
  async #deliverReset(
    flow: ResolvedAccountFlow,
    email: string,
    scope: AccountScope,
    hide: (value: string) => void,
  ): Promise<void> {
    const record = this.#accountOf(
      await callStore('auth-plugin: account directory', () =>
        this.#deps.directory.findByEmail(email, scope),
      ),
      scope,
    );
    if (record === null) return;
    hide(record.email);
    await this.#send(flow, 'password-reset', record, scope, PASSWORD_RESET_PURPOSE, hide);
  }

  /** Signs a token bound to the record and mails its link. */
  async #send(
    flow: ResolvedAccountFlow,
    kind: 'password-reset' | 'email-verification',
    record: AccountRecord,
    scope: AccountScope,
    purpose: string,
    hide?: (value: string) => void,
  ): Promise<void> {
    const bind =
      kind === 'password-reset' ? resetBinding(record, scope) : verificationBinding(record, scope);
    const token = await this.#deps.signer.signReserved(
      purpose,
      { sub: record.id },
      { expiresIn: flow.expiresIn, bind },
    );
    hide?.(token);
    const verified = await this.#deps.signer.verifyReserved<unknown>(purpose, token, { bind });
    // A token this service just signed verifies; its expiry is read back from it.
    // One that does not (its lifetime ran out in between) is never mailed.
    if (!verified.ok) {
      throw new Error(
        `account flows: the ${kind} token just signed did not verify (${verified.reason}).`,
      );
    }
    const expiresAt = verified.expiresAt;
    const link = flow.link(token, scope);
    // It can carry the token in another form, such as base64.
    hide?.(link);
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

  /** The stamp digest for an account. */
  async #stamp(record: AccountRecord): Promise<string | null> {
    const read = this.#deps.flows.sessionStamp;
    // resolveAccountFlows refuses passwordReset without a stamp.
    return await digestSessionStamp(
      {
        read: (p) =>
          callStore('auth-plugin: session stamp', () => (read as NonNullable<typeof read>)(p)),
        subtle: this.#deps.runtime.subtle,
      },
      { id: record.id, ...(record.claims === undefined ? {} : { claims: record.claims }) },
    );
  }

  /**
   * Logs a detached failure; a logger that fails cannot escape. Only the send
   * stage carries an error text, without the addresses, the token and the link.
   */
  #warn(
    message: string,
    metadata: { readonly stage: 'lookup' | 'send' | 'configuration'; readonly error?: string },
  ): void {
    try {
      if (this.#deps.services.has(CAPABILITIES.LOGGER)) {
        const logger = guardLogger(this.#deps.services.get(CAPABILITIES.LOGGER));
        logger.warn(`account flows: ${message}`, metadata);
      }
    } catch {
      // A failing logger must not turn a delivery failure into an unhandled rejection.
    }
  }
}

/**
 * Reads the answer of a conditional write.
 *
 * @param written - What the directory answered
 * @param method - The directory method, for the error
 * @returns Whether the row was written
 * @throws {AccountFlowConfigurationError} When the answer is not a boolean: the
 *   write may have happened, so answering `invalid` could be false
 */
function wasWritten(written: unknown, method: 'setPasswordHash' | 'markEmailVerified'): boolean {
  if (typeof written === 'boolean') return written;
  throw new AccountFlowConfigurationError(
    `account flows: accounts.directory.${method} must answer true (written) or false (the ` +
      'conditions did not match), so the write may have happened. A database returns a row count: ' +
      'answer count === 1.',
  );
}

/**
 * Reads whether the account's address is verified.
 *
 * @param record - The account
 * @returns Whether the address is verified
 * @throws {AccountFlowConfigurationError} When the directory's answer is not a boolean
 */
function isVerified(record: AccountRecord): boolean {
  const verified: unknown = record.emailVerified;
  if (typeof verified === 'boolean') return verified;
  throw new AccountFlowConfigurationError(
    'account flows: accounts.directory must return emailVerified as true or false, not a ' +
      'number, text or a date.',
  );
}

/**
 * A copy of the directory's record, taken once: a directory may hand back a
 * live view, and the token's binding, the conditional write and the mail's
 * recipient must all use the state that was read.
 *
 * @param record - What the directory answered
 * @returns A frozen copy, or `null`
 */
function snapshotOf(record: AccountRecord | null | undefined): AccountRecord | null {
  if (record === null || record === undefined) return null;
  const tenantId = record.tenantId;
  return Object.freeze({
    id: record.id,
    email: record.email,
    emailVerified: record.emailVerified,
    passwordHash: record.passwordHash,
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(record.claims === undefined ? {} : { claims: Object.freeze({ ...record.claims }) }),
  });
}

/**
 * Replaces every occurrence of the given values in a text, whatever their letter case. Of an
 * address, the form with its domain in Punycode too, which is the one a mailer sends. Each form is
 * also found URL-encoded. A text that was cut loses its end, which may hold a part of a value.
 */
function withoutValues(text: string, values: readonly string[]): string {
  let shown = text;
  // The longest first: a link may contain the address and the token.
  const hidden = values
    .flatMap((given) => [given, asciiAddress(given)])
    .flatMap((form) => [form, encodeForUrl(form)])
    .sort((a, b) => b.length - a.length);
  for (const value of hidden) {
    if (value === '') continue;
    const literal = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    shown = shown.replace(new RegExp(literal, 'gi'), '<hidden>');
  }
  const cut = '… [truncated]';
  if (!shown.endsWith(cut)) return shown;
  return shown.slice(0, -(cut.length + (hidden[0]?.length ?? 0))) + cut;
}

/** The value as `encodeURIComponent` writes it; `''` when it cannot be encoded. */
function encodeForUrl(value: string): string {
  try {
    return encodeURIComponent(value);
  } catch {
    return '';
  }
}

/** The address with its domain in Punycode; `''` for a value that is no address. */
function asciiAddress(value: string): string {
  const at = value.lastIndexOf('@');
  if (at < 1) return '';
  const url = `http://${value.slice(at + 1)}`;
  return URL.canParse(url) ? value.slice(0, at + 1) + new URL(url).hostname : '';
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

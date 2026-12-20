/**
 * The example's user records: an in-memory {@linkcode AccountDirectory} the
 * account flows, the password sign-in and the session stamp all read.
 *
 * @module
 */
import type { AccountDirectory, AccountRecord, PasswordHasher } from '@setu-ts/auth-plugin';
import type { IPrincipal } from '@setu-ts/common';

/** One stored account. */
interface AccountUser {
  /** The account id, the principal id it signs in as. */
  readonly id: string;
  /** The address, stored lower-case. */
  readonly email: string;
  /** Whether the email flow verified the address. */
  emailVerified: boolean;
  /** The PBKDF2 hash, or `null` for an account without a password. */
  passwordHash: string | null;
  /**
   * Bumped whenever the password changes. The session stamp is derived from
   * it, so a password reset ends every cookie session and refresh family the
   * user holds.
   */
  sessionVersion: number;
}

/** What {@linkcode AccountsStore.create} needs. */
interface NewAccount {
  /** A unique id, from the runtime's `uuid()` at the route. */
  readonly id: string;
  /** The address as typed; the store normalizes it. */
  readonly email: string;
  /** The hashed password. */
  readonly passwordHash: string;
}

/**
 * The hash of a password nobody has, verified when an address is unknown so a
 * sign-in for it costs the same PBKDF2 work as a wrong password does. Public
 * by nature: it protects nothing.
 */
const DUMMY_PASSWORD_HASH =
  'pbkdf2$600000$Juu87F7Z4HDw6p0_Yn9NpQ$Ljg6zM4pCRBEr_Pwi_4-m_s1hYNsIVtRzyN3KnJiWVU';

/**
 * Lower-cases and trims an address, so one account has one spelling and a
 * lookup matches however the user typed it.
 *
 * @param email - The address as typed
 * @returns The normalized address
 */
function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * An in-memory account directory plus the few reads the routes and the
 * composition root need.
 *
 * The conditional writes are the contract's single-use guarantee: a reset
 * token is bound to the email and password hash it was issued against, so
 * `setPasswordHash` writes only while both still match, and two racing
 * redemptions cannot both succeed.
 */
export class AccountsStore implements AccountDirectory {
  readonly #byId = new Map<string, AccountUser>();
  readonly #idByEmail = new Map<string, string>();
  /**
   * The stamp each signed-in principal was verified against, keyed by the
   * object the verifier returned, which auth-plugin passes unchanged to the
   * session and refresh-token issuers.
   */
  readonly #verifiedStamps = new WeakMap<IPrincipal, string>();

  /**
   * Creates an account.
   *
   * @param account - The id, address and password hash
   * @returns The stored user, or `null` when the address is already taken
   */
  create(account: NewAccount): AccountUser | null {
    const email = normalizeEmail(account.email);
    if (this.#idByEmail.has(email)) return null;
    const user: AccountUser = {
      id: account.id,
      email,
      emailVerified: false,
      passwordHash: account.passwordHash,
      sessionVersion: 0,
    };
    this.#byId.set(user.id, user);
    this.#idByEmail.set(email, user.id);
    return user;
  }

  /**
   * Finds an account by address.
   *
   * @param email - The address, in any case
   * @returns The stored user, or `undefined`
   */
  findUserByEmail(email: string): AccountUser | undefined {
    const id = this.#idByEmail.get(normalizeEmail(email));
    return id === undefined ? undefined : this.#byId.get(id);
  }

  /**
   * Finds an account by id.
   *
   * @param id - The account id
   * @returns The stored user, or `undefined`
   */
  findUserById(id: string): AccountUser | undefined {
    return this.#byId.get(id);
  }

  /** @inheritdoc */
  findByEmail(email: string): Promise<AccountRecord | null> {
    return Promise.resolve(this.#record(this.findUserByEmail(email)));
  }

  /** @inheritdoc */
  findById(id: string): Promise<AccountRecord | null> {
    return Promise.resolve(this.#record(this.#byId.get(id)));
  }

  /** @inheritdoc */
  setPasswordHash(
    id: string,
    hash: string,
    condition: { readonly expectedHash: string | null; readonly expectedEmail: string },
  ): Promise<boolean> {
    const user = this.#byId.get(id);
    if (user === undefined) return Promise.resolve(false);
    if (user.passwordHash !== condition.expectedHash) return Promise.resolve(false);
    if (user.email !== condition.expectedEmail) return Promise.resolve(false);
    user.passwordHash = hash;
    // The stamp moves with the password: a reset ends every session of the user.
    user.sessionVersion += 1;
    return Promise.resolve(true);
  }

  /** @inheritdoc */
  markEmailVerified(id: string, email: string): Promise<boolean> {
    const user = this.#byId.get(id);
    if (user === undefined || user.email !== email) return Promise.resolve(false);
    user.emailVerified = true;
    return Promise.resolve(true);
  }

  /**
   * The session stamp: changes exactly when the password does, and answers
   * `null` for an account that no longer exists.
   *
   * @param id - The account id
   * @returns The stamp, or `null`
   */
  stamp(id: string): string | null {
    const user = this.#byId.get(id);
    return user === undefined ? null : String(user.sessionVersion);
  }

  /**
   * The stamp a new session or refresh family is bound to. For a principal
   * the password verifier returned, that is the stamp read together with the
   * hash it checked, so a reset that lands while the hash check runs still
   * revokes the session it issues. Any other principal, such as a later
   * session check, reads the current stamp.
   *
   * The recorded stamp is used once: sign-in and token issue each read it
   * exactly once, and a later read of the same object (a refresh resolver
   * that returns the stored principal, say) gets the current stamp, so a
   * reset still ends that family.
   *
   * @param principal - The principal being issued or checked
   * @returns The stamp, or `null` for an account that no longer exists
   */
  stampFor(principal: IPrincipal): string | null {
    const verified = this.#verifiedStamps.get(principal);
    if (verified === undefined) return this.stamp(principal.id);
    this.#verifiedStamps.delete(principal);
    return verified;
  }

  /**
   * Records the stamp a principal was verified against; only the password
   * verifier calls it.
   *
   * @param principal - The object the verifier returns
   * @param stamp - The stamp read with the hash it checked
   */
  recordVerifiedStamp(principal: IPrincipal, stamp: string): void {
    this.#verifiedStamps.set(principal, stamp);
  }

  /** A snapshot of the record as the account flows see it. */
  #record(user: AccountUser | undefined): AccountRecord | null {
    return user === undefined
      ? null
      : {
          id: user.id,
          email: user.email,
          emailVerified: user.emailVerified,
          passwordHash: user.passwordHash,
        };
  }
}

/**
 * The `sessionStamp` reader the cookie sessions, the refresh tokens and the
 * account flows share: a principal fresh from the password verifier carries
 * the stamp it was verified against, any other reads the current one.
 *
 * @param accounts - The account directory
 * @returns The reader `AuthPlugin` and `RefreshTokenService` take
 */
export function createSessionStampReader(
  accounts: AccountsStore,
): (principal: IPrincipal) => string | null {
  return (principal) => accounts.stampFor(principal);
}

/**
 * The `local.verify` callback for `AuthPlugin`: checks a password against the
 * account directory.
 *
 * An unknown address is verified against {@linkcode DUMMY_PASSWORD_HASH} and
 * then refused, so it spends the same PBKDF2 work as a wrong password and the
 * answer time does not say whether the account exists.
 *
 * @param hasher - The shared password hasher
 * @param accounts - The account directory
 * @returns The verifier `AuthPlugin({ local: { verify } })` takes
 */
export function createPasswordVerifier(
  hasher: Pick<PasswordHasher, 'verify'>,
  accounts: AccountsStore,
): (identifier: string, secret: string) => Promise<IPrincipal | null> {
  return async (identifier, secret) => {
    // The hash and the stamp are read in one synchronous step, before the
    // hash check yields: a reset can land during the check, and the session
    // must carry the stamp of the password that was checked, not the new one.
    const user = accounts.findUserByEmail(identifier);
    const hash = user?.passwordHash ?? null;
    const stamp = user === undefined ? null : accounts.stamp(user.id);
    const matches = await hasher.verify(hash ?? DUMMY_PASSWORD_HASH, secret);
    if (user === undefined || hash === null || stamp === null || !matches) return null;
    const principal: IPrincipal = { id: user.id, roles: ['user'] };
    accounts.recordVerifiedStamp(principal, stamp);
    return principal;
  };
}

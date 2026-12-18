/**
 * The example's user records: an in-memory {@linkcode AccountDirectory} the
 * account flows, the password sign-in and the session stamp all read.
 *
 * @module
 */
import type { AccountDirectory, AccountRecord } from '@setu-ts/auth-plugin';

/** One stored account. */
export interface AccountUser {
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
export interface NewAccount {
  /** A unique id, from the runtime's `uuid()` at the route. */
  readonly id: string;
  /** The address as typed; the store normalizes it. */
  readonly email: string;
  /** The hashed password. */
  readonly passwordHash: string;
}

/**
 * Lower-cases and trims an address, so one account has one spelling and a
 * lookup matches however the user typed it.
 *
 * @param email - The address as typed
 * @returns The normalized address
 */
export function normalizeEmail(email: string): string {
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

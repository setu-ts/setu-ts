/**
 * Refresh token store interface and memory implementation.
 *
 * @module
 */

import type { IPrincipal, IRuntimeServices } from '@setu-ts/common';
import { sweepExpired } from './sweep-expired.ts';
import { requireMethods } from '../utils/options.ts';

/**
 * A refresh token record stored on the server.
 */
export interface RefreshTokenRecord {
  /** Unique token identifier (from JWT jti claim). */
  readonly jti: string;
  /** Principal ID the token belongs to. */
  readonly principalId: string;
  /**
   * The principal as last minted: set at issue and replaced at each refresh by
   * the roles, permissions and claims `RefreshTokenOptions.resolvePrincipal`
   * returned, with this token's `id`, `scopes` and `actor` kept. It is the value
   * the next refresh hands to that resolver, never minted again without it.
   */
  readonly principal: IPrincipal;
  /** Absolute expiry timestamp (ms since epoch). */
  readonly expiresAt: number;
  /**
   * The end of this token's whole rotation family (ms since epoch), fixed at
   * `issue()` from `refreshTokenFamilyMaxAge` and copied unchanged to every
   * successor. A family past it cannot refresh, however often it rotated.
   *
   * @since 0.14.0
   */
  readonly familyExpiresAt: number;
  /** Whether the token has been revoked. */
  revoked: boolean;
  /** Family identifier shared by a rotated refresh-token lineage. */
  readonly familyId?: string;
  /**
   * Identifier of the paired access token, when issued by the current service.
   * With an access-token revocation store it must be non-empty text when present.
   */
  readonly accessTokenJti?: string;
  /**
   * Absolute expiry timestamp for the paired access token (ms since epoch).
   * With an access-token revocation store, a value that is not a finite number
   * makes `refresh()` and `revoke()` reject; without a value, the access token
   * stays valid until it expires.
   */
  readonly accessTokenExpiresAt?: number;
  /**
   * The session-stamp digest recorded at issue when
   * `RefreshTokenOptions.sessionStamp` is set (`null` for a `null` stamp);
   * absent otherwise. A store keeps it as written.
   *
   * @since 0.14.0
   */
  readonly stamp?: string | null;
}

/** Result of atomically rotating one refresh token into its successor. */
export type IRefreshTokenRotation =
  | {
      /** The presented record, live when its successor was stored. */
      readonly record: RefreshTokenRecord;
      readonly rotated: true;
    }
  | {
      /** The presented record when it exists and has not expired, otherwise null. */
      readonly record: RefreshTokenRecord | null;
      readonly rotated: false;
    };

/**
 * Store interface for refresh tokens.
 *
 * Implementations must track each jti so the service can rotate (revoke the
 * presented token, issue a new pair) and revoke (logout). All methods are
 * async so a remote backend such as {@linkcode RedisRefreshTokenStore} can
 * implement the interface.
 */
export interface RefreshTokenStore {
  /** Store or update a refresh token record. */
  save(record: RefreshTokenRecord): Promise<void>;
  /**
   * Retrieve a record by jti; returns null if missing or expired. A revoked
   * record is still returned so the caller can distinguish replay of a
   * rotated token from an unknown token.
   */
  get(jti: string): Promise<RefreshTokenRecord | null>;
  /** Revoke a token by jti. */
  revoke(jti: string): Promise<void>;
  /**
   * Atomically consume a live refresh token and persist its successor.
   *
   * Remote implementations must make the conditional live-token check, parent
   * revocation, successor write, and family-revoked-marker check one atomic
   * operation. This prevents two concurrent refresh requests from minting
   * independent descendants and prevents a rotation after family revocation.
   */
  rotate(jti: string, successor: RefreshTokenRecord): Promise<IRefreshTokenRotation>;
  /**
   * Revoke every refresh token in the requested token's family.
   *
   * Returns the records whose paired access tokens may still be accepted, so
   * the caller can revoke those through its separately configured store: every
   * member that is neither expired nor rotated, already revoked ones included,
   * and the one most recently rotated. An older ancestor may be left out: its
   * access token was revoked when it was rotated. A repeated call returns them
   * again, so a caller whose own revocation failed can retry. An unknown or
   * expired token returns an empty list.
   *
   * The cost must not grow with the number of refreshes or of other families. Remote
   * implementations must serialize this operation with `rotate()` for the
   * same family: durably mark the family revoked and revoke current members in
   * one operation, while `rotate()` atomically rejects a marked family. A
   * rotation ordered before this operation must have its successor included;
   * one ordered after it must not persist a successor.
   */
  revokeFamily(jti: string): Promise<readonly RefreshTokenRecord[]>;
}

/** What the memory store keeps per family, so no operation reads another family's records. */
interface FamilyEntry {
  revoked: boolean;
  /** Members neither rotated nor deleted, revoked ones included. */
  readonly live: Set<string>;
  /** The member most recently rotated, while its record exists. */
  previous: string | undefined;
  /** How many records of this family the store holds; the entry goes with the last one. */
  members: number;
}

/**
 * In-memory implementation of RefreshTokenStore, for development, tests and a
 * single process: a second instance does not see its records, and a restart
 * loses them. A deployment uses `RedisRefreshTokenStore`, or implements
 * RefreshTokenStore on another shared store.
 *
 * Entries expire lazily on get() and through amortised sweeps on save() and rotate(),
 * deleting records whose expiresAt <= runtime.now(). Unexpired revoked records
 * remain available for rotation reuse detection. No background job is needed;
 * memory follows unexpired records plus the doubling-threshold sweep slack.
 * Every rotated record is kept until it expires — the refresh lifetime, 7 days
 * by default — so the heap grows with the refresh rate. `revokeFamily()` reads
 * only the requested family's own entry, however many records the store holds.
 */
export class MemoryRefreshTokenStore implements RefreshTokenStore {
  #records: Map<string, RefreshTokenRecord> = new Map();
  #families: Map<string, FamilyEntry> = new Map();
  #runtime: IRuntimeServices;
  #sweepAt = 1_024;

  /**
   * @param runtime - Clock used to expire records
   * @throws {TypeError} If `runtime` is not an object with a `now` method
   */
  constructor(runtime: IRuntimeServices) {
    this.#runtime = requireMethods('MemoryRefreshTokenStore', 'runtime', runtime, ['now']);
  }

  save(record: RefreshTokenRecord): Promise<void> {
    this.#write(record);
    return Promise.resolve();
  }

  /** Every write path sweeps first, so a store that only rotates stays bounded too. */
  #write(record: RefreshTokenRecord): void {
    const now = this.#runtime.now();
    this.#sweepAt = sweepExpired(
      this.#records,
      this.#sweepAt,
      (entry) => entry.expiresAt <= now,
      (jti) => this.#delete(jti),
    );
    const familyId = familyOf(record);
    const stored = this.#records.get(record.jti);
    if (stored !== undefined && familyOf(stored) !== familyId) this.#delete(record.jti);
    let family = this.#families.get(familyId);
    if (family === undefined) {
      family = { revoked: false, live: new Set(), previous: undefined, members: 0 };
      this.#families.set(familyId, family);
    }
    if (!this.#records.has(record.jti)) family.members += 1;
    family.live.add(record.jti);
    this.#records.set(record.jti, record);
  }

  /** The only place a record is deleted, so the family index can never outlive it. */
  #delete(jti: string): void {
    const record = this.#records.get(jti);
    if (record === undefined) return;
    this.#records.delete(jti);
    const familyId = familyOf(record);
    const family = this.#families.get(familyId);
    if (family === undefined) return;
    family.live.delete(jti);
    if (family.previous === jti) family.previous = undefined;
    family.members -= 1;
    if (family.members === 0) this.#families.delete(familyId);
  }

  /** The unexpired record, marked revoked when its family is; an expired one is deleted. */
  #read(jti: string): RefreshTokenRecord | null {
    const record = this.#records.get(jti);
    if (record === undefined) return null;
    if (this.#runtime.now() >= record.expiresAt) {
      this.#delete(jti);
      return null;
    }
    if (this.#families.get(familyOf(record))?.revoked === true) record.revoked = true;
    return record;
  }

  get(jti: string): Promise<RefreshTokenRecord | null> {
    return Promise.resolve(this.#read(jti));
  }

  revoke(jti: string): Promise<void> {
    const record = this.#records.get(jti);
    if (record !== undefined) {
      record.revoked = true;
    }
    return Promise.resolve();
  }

  rotate(jti: string, successor: RefreshTokenRecord): Promise<IRefreshTokenRotation> {
    const record = this.#read(jti);
    if (record === null || record.revoked) {
      return Promise.resolve<IRefreshTokenRotation>({ record, rotated: false });
    }
    record.revoked = true;
    const family = this.#families.get(familyOf(record));
    if (family !== undefined) {
      family.live.delete(jti);
      family.previous = jti;
    }
    this.#write(successor);
    return Promise.resolve<IRefreshTokenRotation>({ record, rotated: true });
  }

  revokeFamily(jti: string): Promise<readonly RefreshTokenRecord[]> {
    const requested = this.#read(jti);
    const family = requested === null ? undefined : this.#families.get(familyOf(requested));
    if (family === undefined) return Promise.resolve([]);

    family.revoked = true;
    const members = new Set([...family.live, jti]);
    if (family.previous !== undefined) members.add(family.previous);
    const now = this.#runtime.now();
    const revoked: RefreshTokenRecord[] = [];
    for (const member of members) {
      const record = this.#records.get(member);
      if (record === undefined) continue;
      record.revoked = true;
      revoked.push(record);
      if (now >= record.expiresAt) this.#delete(member);
    }
    return Promise.resolve(revoked);
  }
}

/** The family a record belongs to; a record without one is its own family. */
function familyOf(record: RefreshTokenRecord): string {
  return record.familyId ?? record.jti;
}

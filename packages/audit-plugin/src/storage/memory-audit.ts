/**
 * MemoryAuditStorage — zero-dependency in-process array backend. Non-durable.
 * Runs on every target including Cloudflare Workers.
 *
 * @module
 */
import { readAuditQuery } from '../options.ts';
import type { AuditQuery, IAuditStorage, StoredAuditEntry } from '../interfaces/index.ts';
import { matchAuditQuery, orderAndLimit } from './audit-record.ts';

/**
 * In-memory audit storage backed by an array. Stores already-frozen records;
 * `isReady()` always returns `true`. Non-durable across restarts.
 */
export class MemoryAuditStorage implements IAuditStorage {
  private readonly entries: StoredAuditEntry[] = [];

  /**
   * Appends a (already frozen) entry.
   */
  append(entry: StoredAuditEntry): Promise<void> {
    this.entries.push(entry);
    return Promise.resolve();
  }

  /**
   * Filters entries via {@linkcode matchAuditQuery}, then orders ascending by
   * timestamp and applies `limit` (newest) via {@linkcode orderAndLimit}.
   */
  query(criteria?: AuditQuery): Promise<StoredAuditEntry[]> {
    try {
      const checked = readAuditQuery(criteria);
      const matches = this.entries.filter((e) => !checked || matchAuditQuery(e, checked));
      return Promise.resolve(orderAndLimit(matches, checked?.limit));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /** Always ready — in-memory storage has no external dependency. */
  /**
   * Lifecycle truth: an in-process array has no separate sink to reach, so
   * reachability IS readiness — the process either holds the entries or it
   * does not.
   *
   * @returns `true`
   * @since 0.6.0
   */
  isHealthy(): Promise<boolean> {
    return Promise.resolve(this.isReady());
  }

  isReady(): boolean {
    return true;
  }

  /** No buffered state — appends complete synchronously. */
  close(): Promise<void> {
    return Promise.resolve();
  }
}

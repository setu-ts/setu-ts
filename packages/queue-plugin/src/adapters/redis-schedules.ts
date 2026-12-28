/** Redis storage for recurring schedules. @module */

import {
  BackendOutcomeUnknownError,
  BackendUnavailableError,
  describeError,
  toBackendFault,
} from '@setu-ts/common';
import type { RecurringSchedule } from '@setu-ts/common';
import type { IRedisQueueClient, StoredJob } from '../interfaces/index.ts';
import {
  isScheduleTime,
  isTimeOf,
  listRecurringRows,
  nextRecurringTime,
  readRecurring,
} from './queue-adapter.ts';
import type { IRecurringBatch, IRecurringOccurrence } from './queue-adapter.ts';
import {
  DUE_SCHEDULES_LIMIT,
  DUE_SCHEDULES_SCRIPT,
  FIRE_SCHEDULE_SCRIPT,
  LIST_SCHEDULES_SCRIPT,
  REMOVE_SCHEDULE_SCRIPT,
  READ_SCHEDULE_SCRIPT,
  STORE_SCHEDULE_SCRIPT,
} from './redis-queue-scripts.ts';

interface IRegistration {
  readonly id: string;
  readonly cron: string;
  readonly raw: string;
  readonly epoch: string;
}

interface IScheduleSnapshot extends IRecurringBatch {
  readonly epoch: string | null;
  readonly exists: readonly unknown[];
}

/** Each new try means that another process stored the schedule in between. */
const MAX_STORE_TRIES = 100;

const unavailable = () =>
  new Error('RedisQueue recurring schedules need eval or raw Redis commands');
const invalidReply = () => new Error('RedisQueue received an invalid recurring schedule reply');

function array(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw invalidReply();
  return value;
}

function text(value: unknown): string | null {
  if (value === null || value === false) return null;
  if (typeof value !== 'string') throw invalidReply();
  return value;
}

function score(value: unknown): number {
  if (value === '-inf') return -Infinity;
  if (value === 'inf' || value === '+inf') return Infinity;
  if (typeof value === 'number') return value;
  if (typeof value !== 'string' || value.trim() === '') throw invalidReply();
  const ms = Number(value);
  if (Number.isNaN(ms)) throw invalidReply();
  return ms;
}

function occurrence(row: unknown): IRecurringOccurrence {
  const [id, raw, dueAt, digest] = array(row);
  if (typeof id !== 'string' || typeof digest !== 'string') throw invalidReply();
  return { id, raw: text(raw), nextRunAtMs: score(dueAt), digest };
}

function scoreArg(ms: number): number | string {
  if (ms === Infinity) return 'inf';
  if (ms === -Infinity) return '-inf';
  return ms;
}

/**
 * Stores schedules and fences each fire by its original body and score.
 * Without eval, separate commands can add an occurrence twice when several
 * replicas run it. The client must expose raw Redis commands for this path.
 * @since 0.15.0
 */
export class RedisSchedules {
  readonly #keys: [string, string, string];
  readonly #legacyDue: string;
  readonly #legacyJobs: string;
  readonly #remembered = new Map<string, IRegistration>();
  readonly #warn: (message: string) => void;
  #warnedEpoch: string | undefined;
  #legacyChecked = false;
  /** Due rows to pass over, so that ones that cannot be fired do not hide the rest. */
  #offset = 0;
  /** How many rows of the last batch may still be due. */
  #unfired = 0;
  /** The time of the last read from the front. */
  #passStartMs = 0;

  /**
   * @param prefix - Queue key prefix
   * @param warn - Warning sink
   * @since 0.15.0
   */
  constructor(prefix: string, warn: (message: string) => void) {
    this.#keys = [prefix + 'schedules', prefix + 'schedules.due', prefix + 'schedules.epoch'];
    this.#legacyDue = prefix + 'recurring:due';
    this.#legacyJobs = prefix + 'recurring:jobs';
    this.#warn = warn;
  }

  /** Warns once about schedules under the keys that are no longer read. */
  async #warnLegacy(client: IRedisQueueClient, active: () => boolean): Promise<void> {
    if (this.#legacyChecked) return;
    let count: number;
    try {
      count =
        client.zcard === undefined
          ? (await client.zrangebyscore(this.#legacyDue, '-inf', '+inf')).length
          : await client.zcard(this.#legacyDue);
    } catch {
      // Asked again on the next tick. Schedules run without this answer.
      return;
    }
    if (!active()) return;
    this.#legacyChecked = true;
    if (Number(count) > 0) {
      this.#warn(
        `RedisQueue: ${this.#legacyDue} holds ${Number(count)} recurring schedules in a form that is no ` +
          `longer read, so they do not run. Call addRecurring for each of them, then delete ` +
          `${this.#legacyDue} and ${this.#legacyJobs}`,
      );
    }
  }

  /**
   * Registers or replaces one schedule.
   * @since 0.15.0
   */
  async store(
    client: IRedisQueueClient,
    id: string,
    cron: string,
    raw: string,
    epoch: string,
    active: () => boolean,
  ): Promise<void> {
    let stored: string | null;
    if (client.eval === undefined) {
      const nowMs = await this.#time(client);
      stored = await this.#writeSeparate(client, { id, cron, raw, epoch }, nowMs, false, active);
    } else {
      stored = await this.#storeScript(client, { id, cron, raw, epoch }, active);
    }
    if (!active()) throw new Error('RedisQueue recurring connection changed');
    if (stored !== null) this.#remembered.set(id, { id, cron, raw, epoch: stored });
  }

  /** Removes one schedule and forgets its local registration. @since 0.15.0 */
  async remove(client: IRedisQueueClient, id: string, active: () => boolean): Promise<boolean> {
    // Forgotten first, so a due check that runs meanwhile cannot store it again.
    const previous = this.#remembered.get(id);
    this.#remembered.delete(id);
    const [jobs, due] = this.#keys;
    let found: boolean;
    try {
      found =
        client.eval === undefined
          ? await this.#removeSeparate(client, id)
          : Number(await this.#script(client, REMOVE_SCHEDULE_SCRIPT, [jobs, due], id)) === 1;
    } catch (error) {
      if (previous !== undefined && !this.#remembered.has(id)) this.#remembered.set(id, previous);
      throw error;
    }
    if (!active()) throw new Error('RedisQueue recurring connection changed');
    return found;
  }

  /** Lists active schedules. @since 0.15.0 */
  async list(
    client: IRedisQueueClient,
    active: () => boolean,
  ): Promise<readonly RecurringSchedule[]> {
    const rows =
      client.eval === undefined
        ? await this.#readSeparate(client, active)
        : array(await this.#script(client, LIST_SCHEDULES_SCRIPT, this.#keys)).map(occurrence);
    if (!active()) throw new Error('RedisQueue recurring connection changed');
    return listRecurringRows(rows);
  }

  /** Reads due schedules and reconciles remembered registrations. @since 0.15.0 */
  async due(
    client: IRedisQueueClient,
    newEpoch: () => string,
    active: () => boolean,
  ): Promise<IRecurringBatch> {
    await this.#warnLegacy(client, active);
    if (!active()) return { nowMs: 0, due: [] };
    this.#offset += this.#unfired;
    this.#unfired = 0;
    const remembered = [...this.#remembered.values()];
    const snapshot = await this.#snapshot(client, remembered, active);
    if (!active()) return snapshot;
    if (this.#offset === 0) this.#passStartMs = snapshot.nowMs;
    // Rows come by due time. The next read starts at the front again after the
    // last row, or after all that were due when this pass began, so a constant
    // load cannot leave a row that failed once behind.
    const last = snapshot.due[DUE_SCHEDULES_LIMIT - 1];
    if (last === undefined || last.nextRunAtMs > this.#passStartMs) this.#offset = 0;
    else this.#unfired = snapshot.due.length;
    // A same-epoch absence is a removal. Process all such results before
    // starting any write that might fail.
    for (const [index, entry] of remembered.entries()) {
      if (
        entry.epoch === snapshot.epoch &&
        Number(snapshot.exists[index]) === 0 &&
        this.#remembered.get(entry.id) === entry
      ) {
        this.#remembered.delete(entry.id);
      }
    }
    let epoch = snapshot.epoch;
    let restoredEpoch: string | undefined;
    let failure: Error | undefined;
    try {
      for (const entry of remembered) {
        if (!active()) break;
        if (entry.epoch === snapshot.epoch || this.#remembered.get(entry.id) !== entry) continue;
        try {
          const current = () => active() && this.#remembered.get(entry.id) === entry;
          epoch ??= newEpoch();
          const registration = { ...entry, epoch };
          const stored =
            client.eval === undefined
              ? await this.#writeSeparate(client, registration, snapshot.nowMs, true, current)
              : await this.#restoreScript(client, registration, snapshot.nowMs, current);
          if (!active()) break;
          if (stored !== null && this.#remembered.get(entry.id) === entry) {
            this.#remembered.set(entry.id, { ...entry, epoch: stored });
            restoredEpoch = stored;
          }
        } catch (error) {
          failure ??= error as Error;
        }
      }
    } finally {
      if (restoredEpoch !== undefined && restoredEpoch !== this.#warnedEpoch && active()) {
        this.#warnedEpoch = restoredEpoch;
        this.#warn(
          'RedisQueue: the recurring schedules were gone from Redis; the ones this process added are stored again',
        );
      }
    }
    // Let the loop report reconciliation failure without discarding schedules
    // already read from this tick.
    if (failure !== undefined && active()) return { ...snapshot, restoreError: failure };
    return snapshot;
  }

  /** Applies one fire while its connection and observed schedule are current. @since 0.15.0 */
  async fire(
    client: IRedisQueueClient,
    row: IRecurringOccurrence,
    next: { readonly job: StoredJob; readonly nextRunAtMs: number } | null,
    active: () => boolean,
    jobKeys: readonly [string, string, string],
  ): Promise<boolean> {
    const outcome = await this.#fireRow(client, row, next, active, jobKeys);
    // A row that another process moved on or removed has left its place as well.
    if (outcome !== 'unfired' && this.#unfired > 0) this.#unfired--;
    return outcome === 'fired';
  }

  async #fireRow(
    client: IRedisQueueClient,
    row: IRecurringOccurrence,
    next: { readonly job: StoredJob; readonly nextRunAtMs: number } | null,
    active: () => boolean,
    jobKeys: readonly [string, string, string],
  ): Promise<'fired' | 'moved' | 'unfired'> {
    let body: string;
    try {
      body = next === null ? '' : JSON.stringify(next.job);
    } catch {
      throw new TypeError('RedisQueue recurring job body could not be copied');
    }
    if (!active()) return 'unfired';
    const { id, raw, nextRunAtMs, digest = '' } = row;
    const [jobs, due] = this.#keys;
    if (client.eval !== undefined) {
      const keys =
        next === null ? [jobs, due] : [jobs, due, ...jobKeys.filter((key) => key !== '')];
      const reply = Number(
        await this.#script(
          client,
          FIRE_SCHEDULE_SCRIPT,
          keys,
          id,
          raw === null ? '0' : '1',
          digest,
          scoreArg(nextRunAtMs),
          next?.nextRunAtMs ?? '',
          next?.job.id ?? '',
          body,
          next?.job.name ?? '',
        ),
      );
      if (reply === 2) return 'moved';
      return reply === 1 ? 'fired' : 'unfired';
    }
    const stored = await this.#readBody(client, jobs, id);
    if (!active()) return 'unfired';
    const observed = await this.#command(client, 'ZSCORE', due, id);
    if (!active()) return 'unfired';
    if (observed === null) return 'moved';
    const dueMs = score(observed);
    // The next time is always after the one that was read.
    if (dueMs !== nextRunAtMs) return dueMs > nextRunAtMs ? 'moved' : 'unfired';
    if (stored !== raw) return 'unfired';
    if (next === null) {
      await this.#command(client, 'ZREM', due, id);
    } else {
      // A stop does not part these writes: a job that is stored without moving
      // its schedule on would be added again.
      await this.#command(client, 'HSET', jobKeys[0], next.job.id, body);
      await this.#command(client, 'ZADD', jobKeys[1], next.job.availableAtMs, next.job.id);
      await this.#command(client, 'ZADD', due, next.nextRunAtMs, id);
    }
    return 'fired';
  }

  async #time(client: IRedisQueueClient): Promise<number> {
    const [seconds, micros] = array(await this.#command(client, 'TIME'));
    return score(seconds) * 1_000 + Math.floor(score(micros) / 1_000);
  }

  async #snapshot(
    client: IRedisQueueClient,
    remembered: readonly IRegistration[],
    active: () => boolean,
  ): Promise<IScheduleSnapshot> {
    if (client.eval !== undefined) {
      const [now, epoch, exists, rows] = array(
        await this.#script(
          client,
          DUE_SCHEDULES_SCRIPT,
          this.#keys,
          this.#offset,
          ...remembered.map(({ id }) => id),
        ),
      );
      const existence = array(exists);
      const nowMs = score(now);
      if (
        existence.length !== remembered.length ||
        existence.some((value) => value !== 0 && value !== 1) ||
        !isScheduleTime(nowMs)
      )
        throw invalidReply();
      return { nowMs, epoch: text(epoch), exists: existence, due: array(rows).map(occurrence) };
    }
    const [jobs, , epochKey] = this.#keys;
    const nowMs = await this.#time(client);
    if (!active()) return { nowMs, epoch: null, exists: [], due: [] };
    const epoch = text(await this.#command(client, 'GET', epochKey));
    const exists: number[] = [];
    for (const { id } of remembered) {
      if (!active()) break;
      exists.push(Number(await this.#command(client, 'HEXISTS', jobs, id)));
    }
    return { nowMs, epoch, exists, due: await this.#readSeparate(client, active, nowMs) };
  }

  async #readSeparate(
    client: IRedisQueueClient,
    active: () => boolean,
    until?: number,
  ): Promise<IRecurringOccurrence[]> {
    if (!active()) return [];
    const [jobs, due] = this.#keys;
    const scores = array(
      await (until === undefined
        ? this.#command(client, 'ZRANGE', due, 0, -1, 'WITHSCORES')
        : this.#command(
            client,
            'ZRANGEBYSCORE',
            due,
            '-inf',
            until,
            'WITHSCORES',
            'LIMIT',
            this.#offset,
            DUE_SCHEDULES_LIMIT,
          )),
    );
    // RESP3 returns score pairs and RESP2 returns a flat sequence.
    if (!Array.isArray(scores[0]) && scores.length % 2 !== 0) throw invalidReply();
    const pairs = Array.isArray(scores[0])
      ? scores.map(array)
      : Array.from({ length: scores.length / 2 }, (_, i) => scores.slice(i * 2, i * 2 + 2));
    const rows: IRecurringOccurrence[] = [];
    for (const [id, dueAt] of pairs) {
      if (!active()) break;
      if (typeof id !== 'string') throw invalidReply();
      rows.push({ id, raw: await this.#readBody(client, jobs, id), nextRunAtMs: score(dueAt) });
    }
    return rows;
  }

  async #storeScript(
    client: IRedisQueueClient,
    { id, cron, raw, epoch }: IRegistration,
    active: () => boolean,
  ): Promise<string | null> {
    const [jobs] = this.#keys;
    for (let tries = 0; active(); tries++) {
      if (tries === MAX_STORE_TRIES) {
        throw new Error(
          'RedisQueue could not store a recurring schedule that others keep changing',
        );
      }
      const [now, previous, digest] = array(
        await this.#script(client, READ_SCHEDULE_SCRIPT, [jobs], id),
      );
      if (!active()) return null;
      if (typeof digest !== 'string') throw invalidReply();
      const prior = text(previous);
      const next = nextRecurringTime(cron, score(now));
      const priorKind = prior === null ? '0' : readRecurring(id, prior)?.cron === cron ? '2' : '1';
      const [stored, applied] = array(
        await this.#script(
          client,
          STORE_SCHEDULE_SCRIPT,
          this.#keys,
          id,
          cron,
          raw,
          next,
          epoch,
          '0',
          digest,
          priorKind,
        ),
      );
      if (applied === 1) return text(stored);
      if (applied !== -1) throw invalidReply();
      // Another writer replaced the text. Read the current body before trying again.
    }
    return null;
  }

  async #restoreScript(
    client: IRedisQueueClient,
    { id, cron, raw, epoch }: IRegistration,
    nowMs: number,
    active: () => boolean,
  ): Promise<string | null> {
    if (!active()) return null;
    const next = nextRecurringTime(cron, nowMs);
    const [stored] = array(
      await this.#script(
        client,
        STORE_SCHEDULE_SCRIPT,
        this.#keys,
        id,
        cron,
        raw,
        next,
        epoch,
        '1',
        '',
        '0',
      ),
    );
    return text(stored);
  }

  async #writeSeparate(
    client: IRedisQueueClient,
    { id, cron, raw, epoch }: IRegistration,
    nowMs: number,
    onlyAbsent: boolean,
    active: () => boolean,
  ): Promise<string | null> {
    const next = nextRecurringTime(cron, nowMs);
    if (!active()) return null;
    const [jobs, due, epochKey] = this.#keys;
    const prior = await this.#readBody(client, jobs, id);
    if (!active()) return null;
    await this.#command(client, 'SET', epochKey, epoch, 'NX');
    if (!active()) return null;
    if (onlyAbsent) {
      // Finished also after a stop, so that no body stays without a due time.
      const created =
        prior === null && Number(await this.#command(client, 'HSETNX', jobs, id, raw)) === 1;
      if (!this.#remembered.has(id)) {
        // Removed in between: undo the body, also for a removal that failed.
        if (created) await this.#command(client, 'HDEL', jobs, id);
        // Not written. The next check restores it if the removal failed.
        return null;
      }
      // An earlier try may have stored the body and not the time.
      await this.#command(client, 'ZADD', due, 'NX', next, id);
    } else {
      const oldTime = await this.#command(client, 'ZSCORE', due, id);
      if (!active()) return null;
      const oldMs = oldTime === null ? NaN : score(oldTime);
      // The clock is read again: another process may have run the schedule and
      // moved it on since the first reading.
      const nextMs = oldMs > next ? nextRecurringTime(cron, await this.#time(client)) : next;
      if (!active()) return null;
      await this.#command(client, 'HSET', jobs, id, raw);
      // An earlier try may have stored this text and not its time. So a time that
      // the schedule never has, or one after its next run, moves as well.
      if (readRecurring(id, prior)?.cron !== cron || !isTimeOf(cron, oldMs) || oldMs > nextMs) {
        await this.#command(client, 'ZADD', due, nextMs, id);
      }
    }
    if (!active()) return null;
    return text(await this.#command(client, 'GET', epochKey));
  }

  async #removeSeparate(client: IRedisQueueClient, id: string): Promise<boolean> {
    const [jobs, due] = this.#keys;
    const found = await this.#command(client, 'HDEL', jobs, id);
    await this.#command(client, 'ZREM', due, id);
    return Number(found) === 1;
  }

  async #readBody(client: IRedisQueueClient, key: string, id: string): Promise<string | null> {
    return text(await this.#command(client, 'HGET', key, id));
  }

  #script(
    client: IRedisQueueClient,
    script: string,
    keys: readonly string[],
    ...args: (string | number)[]
  ): Promise<unknown> {
    const evaluate = client.eval;
    if (evaluate === undefined) throw unavailable();
    return this.#bound(() => evaluate.call(client, script, keys.length, ...keys, ...args));
  }

  #command(
    client: IRedisQueueClient,
    command: string,
    ...args: (string | number)[]
  ): Promise<unknown> {
    const call = client.call;
    if (call === undefined) throw unavailable();
    return this.#bound(() => call.call(client, command, ...args));
  }

  async #bound(run: () => Promise<unknown>): Promise<unknown> {
    // Both supported client libraries apply their configured bound to each call.
    try {
      return await run();
    } catch (error) {
      const source = 'queue-plugin: Redis recurring schedules';
      const fault = toBackendFault(error, source);
      // Only the text of the driver's error: the error itself carries the
      // arguments of the command, which hold the stored data.
      const cause = new Error(describeError(error));
      if (fault instanceof BackendUnavailableError) {
        throw new BackendUnavailableError(source, { cause });
      }
      if (fault !== undefined) throw new BackendOutcomeUnknownError(source, { cause });
      // eslint-disable-next-line preserve-caught-error -- See above.
      throw new Error(`RedisQueue recurring schedule command failed: ${cause.message}`);
    }
  }
}

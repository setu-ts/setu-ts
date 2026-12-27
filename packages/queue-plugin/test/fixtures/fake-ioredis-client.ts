/**
 * Fake ioredis client for testing RedisQueue.
 *
 * Records all method calls and simulates Redis operations using
 * in-memory data structures.
 *
 * @module
 */

import { createHash } from 'node:crypto';
import { isScheduleTime } from '../../src/adapters/queue-adapter.ts';
import type { IRedisQueueClient } from '../../src/interfaces/index.ts';
import {
  ACK_SCRIPT,
  DEAD_LETTER_SCRIPT,
  DUE_SCHEDULES_SCRIPT,
  FIRE_SCHEDULE_SCRIPT,
  LIST_SCHEDULES_SCRIPT,
  REMOVE_SCHEDULE_SCRIPT,
  READ_SCHEDULE_SCRIPT,
  STORE_SCHEDULE_SCRIPT,
  DEPTHS_SCRIPT,
  ENQUEUE_SCRIPT,
  EXTEND_SCRIPT,
  GET_RECORD_SCRIPT,
  RATE_CONFIG_CONFLICT,
  REQUEUE_SCRIPT,
  RESERVE_SCRIPT,
  SET_ASIDE_SCRIPT,
  UPDATE_PROGRESS_SCRIPT,
} from '../../src/adapters/redis-queue-scripts.ts';

/**
 * Options for the fake Redis client.
 */
export interface FakeRedisOptions {
  /** Whether to reject connect(). */
  rejectConnect?: boolean;
  /** Pre-seeded data for testing. */
  seededData?: Map<string, Map<string, string>>; // key -> (field -> value)
}

/**
 * Fake ioredis client implementing IRedisQueueClient.
 */
export class FakeRedisClient implements IRedisQueueClient {
  serverNowMs = 100;
  #strings = new Map<string, string>();
  #options: FakeRedisOptions;
  #zsets: Map<string, Map<string, number>>; // key -> (member -> score)
  #hashes: Map<string, Map<string, string>>; // key -> (field -> value)
  #calls: Array<{ method: string; args: unknown[] }>;
  #connected = false;

  constructor(options: FakeRedisOptions = {}) {
    this.#options = options;
    this.#zsets = new Map();
    this.#hashes = options.seededData ?? new Map();
    this.#calls = [];
  }

  /**
   * Records a method call.
   */
  #record(method: string, args: unknown[]): void {
    this.#calls.push({ method, args: [...args] });
  }

  /**
   * All recorded method calls.
   */
  get calls(): Array<{ method: string; args: unknown[] }> {
    return [...this.#calls];
  }

  /**
   * Whether the client is connected.
   */
  get connected(): boolean {
    return this.#connected;
  }

  /**
   * Clear all state.
   */
  reset(): void {
    this.#calls = [];
    this.#connected = false;
  }

  /**
   * Clear all data.
   */
  clearData(): void {
    this.#zsets.clear();
    this.#hashes.clear();
    this.#strings.clear();
  }

  // eslint-disable-next-line require-await
  async connect(): Promise<void> {
    this.#record('connect', []);

    if (this.#options.rejectConnect) {
      throw new Error('Connection refused');
    }

    this.#connected = true;
  }

  // eslint-disable-next-line require-await
  async quit(): Promise<void> {
    this.#record('quit', []);
    this.#connected = false;
  }

  // eslint-disable-next-line require-await
  async zadd(key: string, score: number, member: string): Promise<number> {
    this.#record('zadd', [key, score, member]);

    if (!this.#connected) {
      throw new Error('Not connected');
    }

    if (!this.#zsets.has(key)) {
      this.#zsets.set(key, new Map());
    }

    const zset = this.#zsets.get(key)!;

    // Return 1 if new member, 0 if updated
    const isNew = !zset.has(member);
    zset.set(member, score);

    return isNew ? 1 : 0;
  }

  // eslint-disable-next-line require-await
  async zrangebyscore(
    key: string,
    min: number | string,
    max: number | string,
    ...limitClause: readonly ['LIMIT', number, number] | readonly []
  ): Promise<string[]> {
    this.#record('zrangebyscore', [key, min, max, ...limitClause]);

    if (!this.#connected) {
      throw new Error('Not connected');
    }

    const zset = this.#zsets.get(key);
    if (!zset) {
      return [];
    }

    // Parse min/max
    const minVal = min === '-inf' ? -Infinity : Number(min);
    const maxVal = max === '+inf' ? Infinity : Number(max);

    // Filter members by score
    const members: Array<{ member: string; score: number }> = [];
    for (const [member, score] of zset.entries()) {
      if (score >= minVal && score <= maxVal) {
        members.push({ member, score });
      }
    }

    // Sort by score
    members.sort((a, b) => a.score - b.score);

    // Apply offset and limit from LIMIT clause
    let start = 0;
    let end = members.length;
    if (limitClause.length === 3 && limitClause[0] === 'LIMIT') {
      start = limitClause[1];
      end = start + limitClause[2];
    }
    const sliced = members.slice(start, end);

    return sliced.map((m) => m.member);
  }

  // eslint-disable-next-line require-await
  async zrem(key: string, ...members: string[]): Promise<number> {
    this.#record('zrem', [key, ...members]);

    if (!this.#connected) {
      throw new Error('Not connected');
    }

    const zset = this.#zsets.get(key);
    if (!zset) {
      return 0;
    }

    let removed = 0;
    for (const member of members) {
      if (zset.has(member)) {
        zset.delete(member);
        removed++;
      }
    }

    return removed;
  }

  // eslint-disable-next-line require-await
  async hset(key: string, field: string, value: string): Promise<number> {
    this.#record('hset', [key, field, value]);

    if (!this.#connected) {
      throw new Error('Not connected');
    }

    if (!this.#hashes.has(key)) {
      this.#hashes.set(key, new Map());
    }

    const hash = this.#hashes.get(key)!;

    const isNew = !hash.has(field);
    hash.set(field, value);

    return isNew ? 1 : 0;
  }

  // eslint-disable-next-line require-await
  async hget(key: string, field: string): Promise<string | null> {
    this.#record('hget', [key, field]);

    if (!this.#connected) {
      throw new Error('Not connected');
    }

    const hash = this.#hashes.get(key);
    if (!hash) {
      return null;
    }

    return hash.get(field) ?? null;
  }

  // eslint-disable-next-line require-await
  async hdel(key: string, ...fields: string[]): Promise<number> {
    this.#record('hdel', [key, ...fields]);

    if (!this.#connected) {
      throw new Error('Not connected');
    }

    const hash = this.#hashes.get(key);
    if (!hash) {
      return 0;
    }

    let deleted = 0;
    for (const field of fields) {
      if (hash.has(field)) {
        hash.delete(field);
        deleted++;
      }
    }

    return deleted;
  }

  // eslint-disable-next-line require-await
  async del(...keys: string[]): Promise<number> {
    this.#record('del', keys);

    if (!this.#connected) {
      throw new Error('Not connected');
    }

    let deleted = 0;
    for (const key of keys) {
      if (this.#strings.delete(key)) deleted++;
      if (this.#zsets.has(key)) {
        this.#zsets.delete(key);
        deleted++;
      }
      if (this.#hashes.has(key)) {
        this.#hashes.delete(key);
        deleted++;
      }
    }

    return deleted;
  }

  /**
   * Counts a sorted set's members, as `ZCARD` does. A key that does not exist
   * is zero rather than an error — Redis's own behaviour, and the distinction
   * matters because the health indicator must be able to report an empty queue.
   */
  // eslint-disable-next-line require-await
  async zcard(key: string): Promise<number> {
    this.#record('zcard', [key]);

    if (!this.#connected) {
      throw new Error('Not connected');
    }

    return this.#zsets.get(key)?.size ?? 0;
  }

  /**
   * Records an `EXPIRE`. The fake does not actually expire anything — the tests
   * assert the command was issued with the right TTL, which is what the adapter
   * controls; enforcing the deadline is Redis's job.
   *
   * @returns `1` when the key exists, `0` otherwise, matching Redis
   */
  // eslint-disable-next-line require-await
  async expire(key: string, seconds: number): Promise<number> {
    this.#record('expire', [key, seconds]);

    if (!this.#connected) {
      throw new Error('Not connected');
    }

    return this.#zsets.has(key) || this.#hashes.has(key) ? 1 : 0;
  }

  /**
   * Reads every field of a hash as `HGETALL` does, or `{}` for a key that
   * does not exist — Redis's own behaviour. Used by the fake's eval mirror
   * for the record-read script.
   */
  // eslint-disable-next-line require-await
  async hgetall(key: string): Promise<Record<string, string>> {
    this.#record('hgetall', [key]);

    if (!this.#connected) {
      throw new Error('Not connected');
    }

    const hash = this.#hashes.get(key);
    if (hash === undefined) return {};
    return Object.fromEntries(hash.entries());
  }

  /**
   * Records a `PEXPIRE`, with the same non-expiring semantics as
   * {@linkcode expire}: the tests assert the command was issued with the
   * right millisecond TTL, which is what the adapter controls.
   *
   * @returns `1` when the key exists, `0` otherwise, matching Redis
   */
  // eslint-disable-next-line require-await
  async pexpire(key: string, milliseconds: number): Promise<number> {
    this.#record('pexpire', [key, milliseconds]);

    if (!this.#connected) {
      throw new Error('Not connected');
    }

    return this.#zsets.has(key) || this.#hashes.has(key) ? 1 : 0;
  }
  #scores(key: string, until = Infinity): [string, string][] {
    return [...(this.#zsets.get(key) ?? new Map<string, number>())]
      .filter(([, score]) => score <= until)
      .sort(([a, scoreA], [b, scoreB]) => scoreA - scoreB || (a < b ? -1 : Number(a > b)))
      .map(([id, score]) => [
        id,
        Number.isFinite(score) ? String(score) : score < 0 ? '-inf' : 'inf',
      ]);
  }

  call(command: string, ...args: (string | number)[]): Promise<unknown> {
    const [key, field, value] = args.map(String);
    if (!this.#connected) return Promise.reject(new Error('Not connected'));
    switch (command) {
      case 'TIME':
        return Promise.resolve([
          String(Math.floor(this.serverNowMs / 1000)),
          String((this.serverNowMs % 1000) * 1000),
        ]);
      case 'GET':
        this.#record('get', [key]);
        return Promise.resolve(this.#strings.get(key) ?? null);
      case 'SET':
        this.#record('set', [key, field, value]);
        if (value === 'NX' && this.#strings.has(key)) return Promise.resolve(null);
        this.#strings.set(key, field);
        return Promise.resolve('OK');
      case 'HGET':
        return this.hget(key, field);
      case 'HSET':
        return this.hset(key, field, value);
      case 'HSETNX':
        return this.#hashes.get(key)?.has(field) === true
          ? Promise.resolve(0)
          : this.hset(key, field, value);
      case 'HDEL':
        return this.hdel(key, field);
      case 'HEXISTS':
        return this.hget(key, field).then((raw) => Number(raw !== null));
      case 'ZSCORE':
        this.#record('zscore', [key, field]);
        return Promise.resolve(this.#scores(key).find(([id]) => id === field)?.[1] ?? null);
      case 'ZRANGE':
        this.#record('zrange', [key]);
        return Promise.resolve(this.#scores(key).flat());
      case 'ZRANGEBYSCORE':
        this.#record('zrangebyscore', [key, field, value]);
        return Promise.resolve(
          this.#scores(key, Number(value))
            .slice(Number(args[5]), Number(args[5]) + Number(args[6]))
            .flat(),
        );
      case 'ZREM':
        return this.zrem(key, field);
      case 'ZADD':
        if (field !== 'NX') return this.zadd(key, Number(field), value);
        return this.#scores(key).some(([id]) => id === String(args[3]))
          ? Promise.resolve(0)
          : this.zadd(key, Number(value), String(args[3]));
      default:
        return Promise.reject(new Error('Unknown raw command'));
    }
  }

  protected schedules(script: string, keys: string[], args: string[]): unknown {
    const [jobs, due, epochKey, ready, record] = keys;
    const id = args[0]!;
    const stored = this.#hashes.get(jobs)?.get(id) ?? null;
    const epoch = this.#strings.get(epochKey) ?? null;
    const score = this.#zsets.get(due)?.get(id);
    const digest = (body: string | null) =>
      body === null ? '' : createHash('sha1').update(body).digest('hex');
    const rows = (items: [string, string][]) =>
      items.map(([member, next]) => {
        const body = this.#hashes.get(jobs)?.get(member) ?? null;
        return [member, body, next, digest(body)];
      });
    // The fake commands update their maps before their promises settle.
    // Keep all schedule script operations within this synchronous turn.
    switch (script) {
      case READ_SCHEDULE_SCRIPT:
        return [this.serverNowMs, stored, digest(stored)];
      case STORE_SCHEDULE_SCRIPT: {
        const restoring = args[5] === '1';
        const same = stored === args[2];
        const observed = digest(stored) === args[6];
        if (!restoring && !same && !observed) return [epoch, -1];
        this.#strings.set(epochKey, epoch ?? args[4]!);
        if (restoring && stored !== null) return [epoch ?? args[4], 0];
        void this.hset(jobs, id, args[2]!);
        if (score === undefined || !isScheduleTime(score) || !(same || args[7] === '2')) {
          void this.zadd(due, Number(args[3]), id);
        }
        return [epoch ?? args[4], 1];
      }
      case DUE_SCHEDULES_SCRIPT:
        return [
          this.serverNowMs,
          epoch,
          args.slice(1).map((member) => Number(this.#hashes.get(jobs)?.has(member) ?? false)),
          rows(this.#scores(due, this.serverNowMs).slice(Number(args[0]), Number(args[0]) + 100)),
        ];
      case LIST_SCHEDULES_SCRIPT:
        return rows(this.#scores(due));
      case REMOVE_SCHEDULE_SCRIPT:
        void this.hdel(jobs, id);
        void this.zrem(due, id);
        return Number(stored !== null);
      case FIRE_SCHEDULE_SCRIPT: {
        const observed =
          args[3] === '-inf' ? -Infinity : args[3] === 'inf' ? Infinity : Number(args[3]);
        if (score === undefined || score === null) return 0;
        if (score !== observed) return score > this.serverNowMs ? 2 : 0;
        if (digest(stored) !== args[2]) return 0;
        if (args[4] === '') {
          void this.zrem(due, id);
        } else {
          const jobId = args[5]!;
          void this.hset(epochKey, jobId, args[6]!);
          void this.zadd(ready, this.serverNowMs, jobId);
          if (record !== undefined) {
            for (const [field, value] of Object.entries({
              id: jobId,
              name: args[7]!,
              state: 'waiting',
              attempts: '0',
              enqueuedAt: String(this.serverNowMs),
              dueAt: String(this.serverNowMs),
            }))
              void this.hset(record, field, value);
          }
          void this.zadd(due, Number(args[4]), id);
        }
        return 1;
      }
      default:
        throw new Error('Unknown schedule script');
    }
  }
}

/**
 * A {@link FakeRedisClient} that also exposes `eval`, so `RedisQueue` takes its
 * atomic-script path. Each known script is reproduced with the fake's own
 * commands in the order the Lua runs them; an unknown script rejects, as Redis
 * would for a script it cannot run. The real scripts are executed against a
 * live Redis by `redis-atomic-transitions-real.test.ts`.
 */
export class FakeEvalRedisClient extends FakeRedisClient {
  /** Every `eval` call, as `[script, numKeys, ...keysAndArgs]`. */
  readonly evals: Array<readonly unknown[]> = [];
  #sequences = new Map<string, number>();

  /** The job's priority level, clamped to the declared 0-9 range. */
  #priorityOf(raw: string | null): number {
    if (raw === null) return 0;
    try {
      const decoded = JSON.parse(raw) as { priority?: unknown };
      const n = typeof decoded.priority === 'number' ? Math.floor(decoded.priority) : 0;
      return Math.min(9, Math.max(0, n));
    } catch {
      return 0;
    }
  }

  async eval(
    script: string,
    numKeys: number,
    ...keysAndArgs: (string | number)[]
  ): Promise<unknown> {
    this.evals.push([script, numKeys, ...keysAndArgs]);
    const keys = keysAndArgs.slice(0, numKeys).map(String);
    const args = keysAndArgs.slice(numKeys).map(String);
    switch (script) {
      case READ_SCHEDULE_SCRIPT:
      case STORE_SCHEDULE_SCRIPT:
      case DUE_SCHEDULES_SCRIPT:
      case LIST_SCHEDULES_SCRIPT:
      case REMOVE_SCHEDULE_SCRIPT:
      case FIRE_SCHEDULE_SCRIPT:
        return this.schedules(script, keys, args);
      case ENQUEUE_SCRIPT: {
        // KEYS: jobs, ready levels 0-9, record prefix. ARGV: id, payload,
        // availableAtMs, priority, recordsEnabled, name, waitMs.
        await this.hset(keys[0]!, args[0]!, args[1]!);
        const prio = Math.min(9, Math.max(0, Math.floor(Number(args[3]) || 0)));
        const waitMs = args[6] === '' ? null : Number(args[6]);
        const due = waitMs === null ? Number(args[2]) : this.serverNowMs + waitMs;
        await this.zadd(keys[1 + prio]!, due, args[0]!);
        if (args[4] === '1') {
          const state = due > this.serverNowMs ? 'delayed' : 'waiting';
          const recordKey = `${keys[11]!}${String(args[0])}`;
          await this.hset(recordKey, 'id', String(args[0]));
          await this.hset(recordKey, 'name', String(args[5]));
          await this.hset(recordKey, 'state', state);
          await this.hset(recordKey, 'attempts', '0');
          await this.hset(recordKey, 'enqueuedAt', String(this.serverNowMs));
          await this.hset(recordKey, 'dueAt', String(due));
        }
        return 1;
      }
      case RESERVE_SCRIPT: {
        // KEYS: ready levels 0-9, processing, jobs, claims, stalls, claimseq,
        // rate, rate config, record prefix. ARGV: limit, visibilityTimeoutMs,
        // limiterActive, limiterMax, limiterDurationMs, recordsEnabled.
        const limit = Number(args[0]);
        const out: unknown[] = [];
        const expired = await this.zrangebyscore(
          keys[10]!,
          '-inf',
          this.serverNowMs,
          'LIMIT',
          0,
          limit,
        );
        for (const id of expired) {
          await this.zrem(keys[10]!, id);
          await this.hdel(keys[12]!, id);
          const raw = await this.hget(keys[11]!, id);
          if (raw !== null) {
            const stalls = Number((await this.hget(keys[13]!, id)) ?? '0') + 1;
            await this.hset(keys[13]!, id, String(stalls));
            await this.zadd(keys[this.#priorityOf(raw)]!, this.serverNowMs, id);
          } else {
            for (let p = 0; p < 10; p++) await this.zrem(keys[p]!, id);
            await this.hdel(keys[13]!, id);
          }
        }
        let conflict = false;
        let budget = limit;
        if (args[2] === '1') {
          // Mirrors the script: count the CALLER'S window; prune only entries
          // older than the LONGEST duration any instance has used, kept as
          // 'maxDurationMs' until the hash expires.
          const now = this.serverNowMs;
          const cfgMax = await this.hget(keys[16]!, 'max');
          const cfgDur = await this.hget(keys[16]!, 'durationMs');
          const cfgMaxDur = Number((await this.hget(keys[16]!, 'maxDurationMs')) ?? '0');
          if (cfgMax !== null && (cfgMax !== String(args[3]) || cfgDur !== String(args[4]))) {
            conflict = true;
          }
          let longest = Number(args[4]);
          if (cfgMaxDur > longest) longest = cfgMaxDur;
          await this.hset(keys[16]!, 'max', String(args[3]));
          await this.hset(keys[16]!, 'durationMs', String(args[4]));
          await this.hset(keys[16]!, 'maxDurationMs', String(longest));
          const inWindow = (await this.zrangebyscore(keys[15]!, now - Number(args[4]), '+inf'))
            .length;
          const pruneList = await this.zrangebyscore(keys[15]!, '-inf', now - longest);
          if (pruneList.length > 0) await this.zrem(keys[15]!, ...pruneList);
          const room = Number(args[3]) - inWindow;
          budget = Math.min(budget, Math.max(0, room));
        }
        if (conflict) out.push(RATE_CONFIG_CONFLICT);
        let remaining = budget;
        let gone = 0;
        for (let p = 9; p >= 0 && remaining > 0 && gone < 1000;) {
          const ids = await this.zrangebyscore(
            keys[p]!,
            '-inf',
            this.serverNowMs,
            'LIMIT',
            0,
            remaining,
          );
          if (ids.length === 0) p--;
          for (const id of ids) {
            if (remaining <= 0) break;
            await this.zrem(keys[p]!, id);
            const raw = await this.hget(keys[11]!, id);
            if (raw !== null) {
              const sequence = (this.#sequences.get(keys[14]!) ?? 0) + 1;
              this.#sequences.set(keys[14]!, sequence);
              const token = String(sequence);
              await this.zadd(keys[10]!, this.serverNowMs + Number(args[1]), id);
              await this.hset(keys[12]!, id, token);
              if (args[2] === '1') await this.zadd(keys[15]!, this.serverNowMs, token);
              const stalls = Number((await this.hget(keys[13]!, id)) ?? '0');
              let payloadAttempts = 0;
              try {
                const decoded = JSON.parse(raw) as { attempts?: unknown };
                payloadAttempts = typeof decoded.attempts === 'number' ? decoded.attempts : 0;
              } catch {
                // A payload that does not decode counts as attempts 0.
              }
              if (args[5] === '1') {
                const recordKey = `${keys[17]!}${id}`;
                await this.hset(recordKey, 'state', 'active');
                // The SAME rule the script and the adapter apply:
                // max(payloadAttempts, 1) + stalls (the stalls were
                // seeded into the base and then added again).
                await this.hset(
                  recordKey,
                  'attempts',
                  String(Math.max(payloadAttempts, 1) + stalls),
                );
                if ((await this.hget(recordKey, 'enqueuedAt')) === null) {
                  await this.hset(recordKey, 'enqueuedAt', String(this.serverNowMs));
                }
              }
              out.push([id, raw, stalls, token]);
              remaining--;
            } else {
              gone++;
              await this.zrem(keys[10]!, id);
              await this.hdel(keys[12]!, id);
              await this.hdel(keys[13]!, id);
            }
          }
        }
        return out;
      }
      case SET_ASIDE_SCRIPT: {
        // KEYS: processing, dead, jobs, dead-jobs, claims, stalls, rate,
        // record prefix. ARGV: id, token, move, recordsEnabled,
        // retainFailedMs, nowMs.
        if ((await this.hget(keys[4]!, args[0]!)) !== args[1]) return 0;
        await this.zrem(keys[0]!, String(args[0]));
        await this.hdel(keys[4]!, String(args[0]));
        await this.hdel(keys[5]!, String(args[0]));
        if (args[2] === '1') {
          const raw = await this.hget(keys[2]!, String(args[0]));
          if (raw !== null) {
            await this.hset(keys[3]!, String(args[0]), raw);
            await this.hdel(keys[2]!, String(args[0]));
          }
        }
        await this.zadd(keys[1]!, Number(args[5]), String(args[0]));
        await this.zrem(keys[6]!, String(args[1]));
        if (args[3] === '1') {
          const recordKey = `${keys[7]!}${String(args[0])}`;
          await this.hset(recordKey, 'state', 'failed');
          await this.hset(recordKey, 'finishedAt', String(args[5]));
          await this.pexpire(recordKey, Number(args[4]));
        }
        return 1;
      }
      case ACK_SCRIPT: {
        // KEYS: processing, jobs, claims, stalls, record prefix. ARGV: id,
        // token, resultJson, failureName, recordsEnabled, retainCompletedMs.
        if ((await this.hget(keys[2]!, args[0]!)) !== args[1]) return 0;
        await this.zrem(keys[0]!, String(args[0]));
        await this.hdel(keys[1]!, String(args[0]));
        await this.hdel(keys[2]!, String(args[0]));
        await this.hdel(keys[3]!, String(args[0]));
        if (args[4] === '1') {
          const recordKey = `${keys[4]!}${String(args[0])}`;
          await this.hset(recordKey, 'state', 'completed');
          await this.hset(recordKey, 'finishedAt', String(this.serverNowMs));
          if (args[2] !== '') await this.hset(recordKey, 'result', String(args[2]));
          if (args[3] !== '') await this.hset(recordKey, 'failure', String(args[3]));
          await this.pexpire(recordKey, Number(args[5]));
        }
        return 1;
      }
      case REQUEUE_SCRIPT: {
        // KEYS: jobs, processing, ready levels 0-9, claims, stalls, record
        // prefix. ARGV: id, payload, availableAtMs, token, recordsEnabled,
        // attempts, waitMs, unstarted. KEYS[16]: the start-rate window.
        if ((await this.hget(keys[12]!, args[0]!)) !== args[3]) return 0;
        const prio = this.#priorityOf(String(args[1]));
        const waitMs = args[6] === '' ? null : Number(args[6]);
        const due = waitMs === null ? Number(args[2]) : this.serverNowMs + waitMs;
        await this.hset(keys[0]!, args[0]!, String(args[1]));
        await this.zrem(keys[1]!, String(args[0]));
        await this.zadd(keys[2 + prio]!, due, String(args[0]));
        await this.hdel(keys[12]!, String(args[0]));
        await this.hdel(keys[13]!, String(args[0]));
        if (args[7] === '1') await this.zrem(keys[15]!, String(args[3]));
        if (args[4] === '1') {
          const recordKey = `${keys[14]!}${String(args[0])}`;
          // The caller counts the attempt that comes next; the record counts
          // the runs already started, so one comes off, never below zero.
          let recorded = Math.floor(Number(args[5]) || 0) - 1;
          if (recorded < 0) recorded = 0;
          const state = due > this.serverNowMs ? 'delayed' : 'waiting';
          await this.hset(recordKey, 'state', state);
          await this.hset(recordKey, 'attempts', String(recorded));
          await this.hset(recordKey, 'dueAt', String(due));
        }
        return 1;
      }
      case DEAD_LETTER_SCRIPT: {
        // KEYS: processing, dead, jobs, dead-jobs, claims, stalls, record
        // prefix. ARGV: id, nowMs, move, token, recordsEnabled, failureName,
        // retainFailedMs.
        if ((await this.hget(keys[4]!, args[0]!)) !== args[3]) return 0;
        await this.zrem(keys[0]!, String(args[0]));
        await this.hdel(keys[4]!, String(args[0]));
        await this.hdel(keys[5]!, String(args[0]));
        if (args[2] === '1') {
          const raw = await this.hget(keys[2]!, String(args[0]));
          if (raw !== null) {
            await this.hset(keys[3]!, String(args[0]), raw);
            await this.hdel(keys[2]!, String(args[0]));
          }
        }
        await this.zadd(keys[1]!, Number(args[1]), String(args[0]));
        if (args[4] === '1') {
          const recordKey = `${keys[6]!}${String(args[0])}`;
          await this.hset(recordKey, 'state', 'failed');
          await this.hset(recordKey, 'finishedAt', String(args[1]));
          if (args[5] !== '') await this.hset(recordKey, 'failure', String(args[5]));
          await this.pexpire(recordKey, Number(args[6]));
        }
        return 1;
      }
      case UPDATE_PROGRESS_SCRIPT: {
        // KEYS: claims, record prefix. ARGV: id, token, progressJson.
        if ((await this.hget(keys[0]!, args[0]!)) !== args[1]) return 0;
        await this.hset(`${keys[1]!}${String(args[0])}`, 'progress', String(args[2]));
        return 1;
      }
      case DEPTHS_SCRIPT: {
        // KEYS: ready levels 0-9, processing, dead.
        let ready = 0;
        for (let p = 0; p < 10; p++) ready += await this.zcard(keys[p]!);
        return [ready, await this.zcard(keys[10]!), await this.zcard(keys[11]!)];
      }
      case GET_RECORD_SCRIPT: {
        // KEYS: the record hash. Returns the flat HGETALL list, with a
        // `delayed` record whose due time has come reading as `waiting`.
        const hash = await this.hgetall(keys[0]!);
        const flat: string[] = [];
        for (const [field, value] of Object.entries(hash)) {
          flat.push(field, value);
        }
        if (hash['state'] === 'delayed' && hash['dueAt'] !== undefined) {
          if (Number(hash['dueAt']) <= this.serverNowMs) {
            for (let i = 0; i + 1 < flat.length; i += 2) {
              if (flat[i] === 'state') flat[i + 1] = 'waiting';
            }
          }
        }
        return flat;
      }
      case EXTEND_SCRIPT:
        if ((await this.hget(keys[1], args[0])) !== args[1]) return 0;
        await this.zadd(keys[0], this.serverNowMs + Number(args[2]), args[0]);
        return 1;
      default:
        throw new Error('ERR unknown script');
    }
  }
}

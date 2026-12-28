/**
 * One consumer-group subscription of the Redis Streams broker: what it reads,
 * how each entry is settled, what is done when the group disappears, and how it
 * stops.
 *
 * Internal: nothing here is exported from the package barrel.
 *
 * @module
 */
import type { BatchMessage, IRuntimeServices, TimerHandle } from '@setu-ts/common';
import type { IRedisStreamsClient } from '../interfaces/index.ts';
import type { GuardedLogger } from './broker-logger.ts';
import type { ResolvedConsumerRetry } from './consumer-retry.ts';
import { describeError } from './describe-error.ts';
import { retryDelay, sharedVerdict } from './failure-policy.ts';
import type { DrainPhase } from './handler-drain.ts';
import type { StreamReader, StreamReaderDeps } from './redis-streams-reader.ts';
import { ID_ORDER } from './redis-streams-trim.ts';

/** The fields a dead letter gets from the broker. */
const DEAD_FIELDS = new Set(['x-setu-source-id', 'x-setu-deliveries']);

/** The most names and values copied to a dead-letter entry; each is one argument of a call. */
const MAX_DEAD_VALUES = 20_000;

/** One stream entry: its id, and its fields and values in turn. */
export type StreamEntry = [id: string, fields: string[]];

/** An entry, and which delivery of it this is, starting at 1. */
type Delivery = readonly [entry: StreamEntry, attempt: number];

/** How long the stream of a reply inbox outlives its owner, in seconds. */
export const INBOX_EXPIRY_S = 3600;
/** How often a subscription looks after its stream. */
const MAINTENANCE_MS = 60_000;
/** Entries examined per reclaim pass. */
const RECLAIM_PAGE = 10;

// XINFO + DELCONSUMER must be one server operation for FOREIGN consumers:
// a live replica can resume reading between two client-side commands.
const SWEEP_CONSUMERS = `
local consumers = redis.call('XINFO', 'CONSUMERS', KEYS[1], ARGV[1])
local removed = 0
for _, fields in ipairs(consumers) do
  local info = {}
  for i = 1, #fields, 2 do info[fields[i]] = fields[i+1] end
  local inactive = info.inactive
  if inactive == nil or inactive < 0 then inactive = info.idle end
  if info.name ~= ARGV[2] and info.pending == 0 and inactive > tonumber(ARGV[3]) then
    redis.call('XGROUP', 'DELCONSUMER', KEYS[1], ARGV[1], info.name)
    removed = removed + 1
  end
end
return removed`;

// One operation: between two commands another replica could move it back further.
const MOVE_GROUP_BACK = `${ID_ORDER}
for _, fields in ipairs(redis.call('XINFO', 'GROUPS', KEYS[1])) do
  local group = {}
  for i = 1, #fields, 2 do group[fields[i]] = fields[i+1] end
  if group.name == ARGV[1] and before(ARGV[2], group['last-delivered-id']) then
    redis.call('XGROUP', 'SETID', KEYS[1], ARGV[1], ARGV[2])
    return 1
  end
end
return 0`;

// One script, so an entry another consumer has taken over stays with it.
const GIVE_BACK = `
local own = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[3], ARGV[3], 1, ARGV[2])
if #own == 0 then return 0 end
redis.call('XCLAIM', KEYS[1], ARGV[1], ARGV[2], 0, ARGV[3],
  'IDLE', ARGV[4], 'RETRYCOUNT', ARGV[5], 'JUSTID')
return 1`;

/** What one group subscription needs from its broker. */
export interface StreamGroupDeps {
  readonly runtime: IRuntimeServices;
  readonly client: IRedisStreamsClient;
  readonly topic: string;
  readonly groupId: string;
  /** This subscription's consumer name. */
  readonly consumerId: string;
  /** When its handlers are awaited at stop; `null` for the reply inbox. */
  readonly phase: DrainPhase | null;
  /**
   * How many entries one read takes. `1` hands each entry to the handler by
   * itself; more hands over what one read returned together.
   */
  readonly count: number;
  readonly batch: boolean;
  /** Where the group stood when the subscription was opened: the stream's end for a new group. */
  readonly startId: string;
  readonly policy: ResolvedConsumerRetry;
  readonly deadLetterMaxLen: number;
  readonly consumerIdleSweepMs: number;
  readonly logger: GuardedLogger | undefined;
  readonly openReader: (
    report: Pick<StreamReaderDeps, 'onFailure' | 'onRecovered'>,
  ) => StreamReader;
  /** Reads one entry; `null` when it cannot be. */
  readonly parse: (entry: StreamEntry) => BatchMessage<unknown> | null;
  readonly handle: (items: readonly BatchMessage<unknown>[]) => void | Promise<void>;
  /** Counts a delivery until it is settled. */
  readonly track: (work: Promise<void>) => Promise<void>;
  /** Removes what every group of the stream has finished with. */
  readonly trim: () => Promise<void>;
}

/** Whether Redis answered that the group, or its whole stream, is gone. */
export function isMissingGroup(error: unknown): boolean {
  // `UNBLOCKED` answers a read that was waiting when the stream was deleted.
  return error instanceof Error && /\b(NOGROUP|UNBLOCKED)\b/.test(error.message);
}

/**
 * Creates a group, together with its stream when that is missing.
 *
 * @param client - The broker's client
 * @param topic - The stream
 * @param groupId - The group
 * @param from - The id after which it starts reading
 * @returns `false` when the group existed already
 */
export async function createGroup(
  client: IRedisStreamsClient,
  topic: string,
  groupId: string,
  from: string,
): Promise<boolean> {
  try {
    await client.xgroup('CREATE', topic, groupId, from, 'MKSTREAM');
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('BUSYGROUP')) return false;
    throw error;
  }
}

/** A part of a group that would read as the separator before it, or as one escaped already. */
const DEAD_PART = /\.(?:dead|_+64ead)(?=\.)/gu;

/**
 * The dead-letter stream of one topic and consumer group.
 *
 * Two pairs never share a name: a part `dead` of the group that another part
 * follows is written `_64ead`, as on Kafka, and a part that looks like this
 * already gets one more `_`. Any other group stands in the name as it is.
 *
 * @param topic - The topic subscribed to
 * @param groupId - The consumer group
 * @returns `<topic>.dead.<group>`
 */
export function deadStreamName(topic: string, groupId: string): string {
  const group = `.${groupId}`.replace(DEAD_PART, (part) =>
    part === '.dead' ? '._64ead' : `._${part.slice(1)}`,
  );
  return `${topic}.dead${group}`;
}

/** The two numbers of an entry id; `undefined` for a text of another shape. */
function numbersOf(id: string): readonly [ms: bigint, seq: bigint] | undefined {
  const match = /^(\d+)-(\d+)$/.exec(id);
  return match === null ? undefined : [BigInt(match[1]!), BigInt(match[2]!)];
}

/** Whether one entry id is older than another. */
function isOlder(id: string, than: string): boolean {
  const [a, b] = [numbersOf(id), numbersOf(than)];
  if (a === undefined || b === undefined) return false;
  return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
}

/** The greatest id below the given one, so a group created there delivers it next. */
export function idBefore(id: string): string {
  const numbers = numbersOf(id);
  if (numbers === undefined) return id;
  const [ms, seq] = numbers;
  if (seq > 0n) return `${ms}-${seq - 1n}`;
  return ms > 0n ? `${ms - 1n}-18446744073709551615` : '0-0';
}

/**
 * How a group subscription reports its reads: the first failure of a stretch
 * and the recovery, never each tick. A lost connection is a warning, because the
 * reader opens it again; a read the server refuses is an error.
 */
function reportReads(
  logger: GuardedLogger | undefined,
  topic: string,
): Pick<StreamReaderDeps, 'onFailure' | 'onRecovered'> {
  const name = JSON.stringify(topic);
  return {
    onFailure: (error, connectionLost) => {
      const text = `Poll error: reading ${name} failed: ${describeError(error)}`;
      if (connectionLost) logger?.warn(text);
      else logger?.error(text);
    },
    onRecovered: () => logger?.info(`Reading ${name} works again`),
  };
}

/**
 * A consumer-group subscription. The broker's two shared timers drive it
 * through {@linkcode StreamGroup.pollTick} and
 * {@linkcode StreamGroup.reclaimTick}; each has its own in-flight guard, so a
 * slow subscription skips only its own tick.
 */
export class StreamGroup {
  readonly #deps: StreamGroupDeps;
  readonly #reader: StreamReader;
  /** Takes no further entry. */
  #stopped = false;
  /** The broker's connection is closed: nothing can be settled any more. */
  #abandoned = false;
  #polling: Promise<void> | undefined;
  #reclaiming: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  /** Entries on their way to the handler or being handled, those waiting for their batch included. */
  readonly #delivering = new Set<string>();
  /** Entries this subscription read and has not settled. */
  readonly #unsettled = new Set<string>();
  #lastRead: string | undefined;
  /** Where the next reclaim page starts, so a waiting first page starves nothing after it. */
  #pendingStart = '-';
  #groupLost = false;
  #restoring: Promise<void> | undefined;
  /** How often the group was created again: a pass that began before the last time saw the old one. */
  #restored = 0;
  #restoreFailed = false;
  #maintainedAt = Number.NEGATIVE_INFINITY;

  /** @param deps - What the broker supplies */
  constructor(deps: StreamGroupDeps) {
    this.#deps = deps;
    this.#reader = deps.openReader(reportReads(deps.logger, deps.topic));
  }

  /** When its handlers are awaited at stop. */
  get phase(): DrainPhase | null {
    return this.#deps.phase;
  }

  /** Whether nothing can arrive: its connection or its group is gone. */
  get unreachable(): boolean {
    return this.#groupLost || this.#reader.unreachable;
  }

  /** Starts reading, unless it is reading already. */
  pollTick(): void {
    if (this.#stopped || this.#polling !== undefined) return;
    this.#polling = this.#observe(this.#poll(), 'Poll').finally(() => {
      this.#polling = undefined;
    });
  }

  /** Starts a reclaim pass, unless one is running. */
  reclaimTick(): void {
    if (this.#stopped || this.#reclaiming !== undefined) return;
    this.#reclaiming = this.#observe(this.#reclaim(), 'Reclaim').finally(() => {
      this.#reclaiming = undefined;
    });
  }

  /** Takes no further entry; running deliveries go on and are settled. */
  stopReceiving(): void {
    this.#stopped = true;
    this.#reader.stop();
  }

  /**
   * Ends the subscription: waits for running deliveries, removes what belongs
   * to it alone, and closes its connection. A second call returns the first
   * one's promise.
   *
   * @param timeoutMs - The longest wait. A delivery that takes longer is still
   *   settled when it ends, until {@linkcode StreamGroup.abandon}
   * @returns Resolves when the subscription is closed
   */
  close(timeoutMs: number): Promise<void> {
    return (this.#closing ??= this.#close(timeoutMs));
  }

  /** Settles nothing from here on: the broker's connection is closing. */
  abandon(): void {
    this.#abandoned = true;
  }

  async #close(timeoutMs: number): Promise<void> {
    const { runtime, logger } = this.#deps;
    this.stopReceiving();
    let expired = false;
    let timer: TimerHandle;
    const deadline = new Promise<void>((resolve) => {
      timer = runtime.setTimeout(() => {
        expired = true;
        logger?.error('Redis subscription shutdown drain timed out; pending work retained');
        resolve();
      }, timeoutMs);
    });
    const finish = async (): Promise<void> => {
      // The reply inbox reads on a connection that blocks for up to the block
      // time: it is released at once, and the stream is removed in parallel,
      // so a read that runs on cannot keep the stream. The passes that were
      // still running are then waited for inside the deadline, and nothing
      // makes the stream again: the subscription takes no further entry, so
      // a read that ends after the delete creates nothing.
      if (this.#deps.phase === null) {
        await Promise.all([
          this.#reader.close(),
          this.#cleanUp(() => !expired && !this.#abandoned),
        ]);
        await Promise.all([this.#polling, this.#reclaiming]);
        return;
      }
      await Promise.all([this.#polling, this.#reclaiming]);
      await this.#cleanUp(() => !expired && !this.#abandoned);
    };
    try {
      await Promise.race([this.#observe(finish(), 'Consumer cleanup'), deadline]);
    } finally {
      runtime.clearTimeout(timer!);
      await this.#reader.close();
    }
  }

  /** Reports a failed pass. A group that is gone is created again instead. */
  async #observe(work: Promise<void>, label: string): Promise<void> {
    const seen = this.#restored;
    try {
      await work;
    } catch (error) {
      if (isMissingGroup(error)) await this.#restore(seen);
      else this.#deps.logger?.error(`${label} error: ${describeError(error)}`);
    }
  }

  async #poll(): Promise<void> {
    const { groupId, consumerId, topic, count } = this.#deps;
    // The group can exist while its old position is not restored yet, and a read
    // that succeeds would leave it at that.
    if (this.#groupLost) return await this.#restore(this.#restored);
    // A subscription for single messages reads ONE entry at a time. A batched
    // read leases every entry at read time, so an entry queued behind earlier
    // handlers ages toward the first retry delay and another replica's reclaim
    // could take it before this one starts it.
    //
    // Terminates: every pass awaits an XREADGROUP the server bounds by BLOCK
    // (real I/O, never a microtask spin) or ends.
    while (!this.#stopped) {
      let missing = false;
      const seen = this.#restored;
      const read = await this.#reader.read(async (own, block) => {
        const args = ['COUNT', String(count), ...block, 'STREAMS', topic, '>'];
        try {
          return (await own.xreadgroup('GROUP', groupId, consumerId, ...args)) as
            unknown[][] | null;
        } catch (error) {
          if (!isMissingGroup(error)) throw error;
          missing = true;
          return null;
        }
      });
      if (missing) return await this.#restore(seen);
      if (read === undefined) return;
      this.#lastRead = read.entries.at(-1)?.[0] ?? this.#lastRead;
      // A group created again starts at the oldest unsettled entry, so it
      // delivers one a handler is still working on a second time.
      const entries = read.entries.filter(([id]) => !this.#delivering.has(id));
      for (const [id] of entries) this.#unsettled.add(id);
      await this.#deliver(entries.map((entry) => [entry, 1] as const));
      if (!read.again) return;
    }
  }

  async #reclaim(): Promise<void> {
    const { client, topic, groupId, consumerId, policy, batch } = this.#deps;
    const delayAfter = (attempts: number): number => retryDelay(policy, Math.max(1, attempts));
    const pending = (await client.xpending(
      topic,
      groupId,
      'IDLE',
      String(delayAfter(1)),
      this.#pendingStart,
      '+',
      String(RECLAIM_PAGE),
    )) as [id: string, owner: string, idle: number, deliveries: number][];
    const last = pending.at(-1);
    this.#pendingStart = pending.length === RECLAIM_PAGE ? `(${last![0]}` : '-';
    const claimed: Delivery[] = [];
    const next = this.#pendingStart;
    try {
      for (const [id, , listedIdle, listedDeliveries] of pending) {
        if (this.#stopped) break;
        // Should this entry end the pass with an error, the next one begins
        // behind it: it must not keep the later ones waiting.
        this.#pendingStart = `(${id}`;
        if (listedIdle < delayAfter(listedDeliveries) || this.#delivering.has(id)) continue;
        // Handlers may have run since the page was listed, and another consumer
        // may have handled this entry meanwhile: its count and its wait are new.
        const [current] = (await client.xpending(
          topic,
          groupId,
          'IDLE',
          String(delayAfter(1)),
          id,
          id,
          '1',
        )) as typeof pending;
        if (current === undefined) continue;
        const [, , idle, deliveries] = current;
        const delay = delayAfter(deliveries);
        if (idle < delay || this.#delivering.has(id)) continue;
        // The server rechecks min-idle atomically. An empty reply can mean a
        // lost race OR a trimmed entry: never ACK it (that could ACK the winner).
        const entries = (await client.xclaim(
          topic,
          groupId,
          consumerId,
          String(delay),
          id,
        )) as (StreamEntry | null)[];
        for (const entry of entries) {
          // Redis 6.2 claims a trimmed PEL entry and returns null; Redis 7
          // drops it server-side and returns no entry. Only null proves a
          // successful claim of missing data; an empty reply may be a race.
          if (entry === null) {
            await client.xack(topic, groupId, id);
            continue;
          }
          this.#unsettled.add(id);
          this.#delivering.add(id);
          if (batch && !this.#stopped && deliveries < policy.maxAttempts) {
            claimed.push([entry, deliveries + 1]);
            continue;
          }
          try {
            if (this.#stopped) await this.#giveBack([[entry, deliveries + 1]]);
            // Claimed for its fields, but never handled beyond its budget.
            else if (deliveries >= policy.maxAttempts) await this.#deadLetter(entry, deliveries);
            else await this.#deliver([[entry, deliveries + 1]]);
          } finally {
            this.#delivering.delete(id);
          }
        }
      }
      this.#pendingStart = next;
    } finally {
      // Claiming counted a delivery, so these are handled also after an error.
      await this.#deliver(claimed);
    }
    if (this.#stopped) return;
    await this.#sweepConsumers();
    await this.#maintain();
  }

  /** Hands entries to the handler: in batches of at most `count`, or one after the other. */
  async #deliver(deliveries: readonly Delivery[]): Promise<void> {
    const { batch, count, track } = this.#deps;
    const size = batch ? count : 1;
    const failures: unknown[] = [];
    // All of them from the start: a group created again meanwhile delivers those
    // that still wait a second time.
    for (const [[id]] of deliveries) this.#delivering.add(id);
    const release = (ended: readonly Delivery[]): void => {
      for (const [[id]] of ended) this.#delivering.delete(id);
    };
    for (let at = 0; at < deliveries.length; at += size) {
      if (this.#stopped) {
        const rest = deliveries.slice(at);
        await this.#giveBack(rest).finally(() => release(rest));
        break;
      }
      const chunk = deliveries.slice(at, at + size);
      // Each delivery is counted already, so an error keeps none from the handler.
      await track(this.#run(chunk)).catch((error: unknown) => failures.push(error));
      release(chunk);
    }
    if (failures.length > 0) throw failures[0];
  }

  async #run(deliveries: readonly Delivery[]): Promise<void> {
    const { topic, logger } = this.#deps;
    const items: BatchMessage<unknown>[] = [];
    const kept: Delivery[] = [];
    // A copy that cannot be stored must not keep the rest from the handler.
    const failures: unknown[] = [];
    for (const [index, delivery] of deliveries.entries()) {
      if (this.#stopped && index > 0) {
        return await this.#giveBack([...kept, ...deliveries.slice(index)]);
      }
      const [entry, attempt] = delivery;
      const item = this.#deps.parse(entry);
      if (item === null) {
        const unreadable = `Redis message ${entry[0]} of ${JSON.stringify(topic)} could not be read`;
        try {
          await this.#deadLetter(entry, attempt);
          logger?.warn(`${unreadable}; dead-lettered`);
        } catch (error) {
          logger?.warn(`${unreadable}, nor dead-lettered yet`);
          failures.push(error);
        }
        continue;
      }
      items.push(item);
      kept.push(delivery);
    }
    if (items.length > 0) await this.#handle(items, kept);
    if (failures.length > 0) throw failures[0];
  }

  /** Runs the handler for messages that could be read, and settles them. */
  async #handle(items: readonly BatchMessage<unknown>[], kept: readonly Delivery[]): Promise<void> {
    const { client, topic, groupId } = this.#deps;
    try {
      await this.#deps.handle(items);
    } catch (error) {
      const { logger, policy } = this.#deps;
      const verdict = sharedVerdict(error, policy, (described) =>
        logger?.error(`Retry classifier failed: ${described}`),
      );
      for (const [entry, attempt] of kept) await this.#fail(entry, attempt, error, verdict);
      return;
    }
    // An ACK error is a transport failure, never the handler's: it reaches
    // the pass's report, and the entries stay pending for the reclaim.
    for (const [[id]] of kept) {
      if (this.#abandoned) return;
      await client.xack(topic, groupId, id);
      this.#unsettled.delete(id);
    }
  }

  /** A failed entry stays pending for the reclaim, or is dead-lettered. */
  async #fail(
    entry: StreamEntry,
    attempt: number,
    error: unknown,
    verdict: () => Promise<boolean>,
  ): Promise<void> {
    if (this.#abandoned) return;
    const { logger, policy } = this.#deps;
    logger?.error(`Message handler failed: ${describeError(error)}`);
    const final = await verdict();
    if (this.#abandoned) return;
    if (final || attempt >= policy.maxAttempts) await this.#deadLetter(entry, attempt);
  }

  async #deadLetter([id, fields]: StreamEntry, deliveries: number): Promise<void> {
    const { client, topic, groupId, phase, logger, deadLetterMaxLen } = this.#deps;
    // An unreadable reply has no reader left who could use a copy.
    if (phase !== null) {
      // Only the broker writes these names, whoever published the message.
      const kept = fields.filter((_, at) => !DEAD_FIELDS.has(fields[at - (at % 2)]!.toLowerCase()));
      const body = kept.findIndex((name, at) => at % 2 === 0 && name === 'payload');
      const fits = kept.length <= MAX_DEAD_VALUES;
      await client.xadd(
        deadStreamName(topic, groupId),
        'MAXLEN',
        '~',
        String(deadLetterMaxLen),
        '*',
        ...(fits ? kept : body === -1 ? [] : kept.slice(body, body + 2)),
        'x-setu-source-id',
        id,
        'x-setu-deliveries',
        String(deliveries),
      );
      if (!fits) {
        logger?.warn(
          `Redis entry ${id} of ${JSON.stringify(topic)} (group ${JSON.stringify(groupId)}) has ` +
            'too many fields to dead-letter: the copy lacks all but the payload',
        );
      }
    }
    // XADD must succeed BEFORE XACK: a crash may duplicate, but cannot lose the source.
    if (this.#abandoned) return;
    await client.xack(topic, groupId, id);
    this.#unsettled.delete(id);
  }

  /**
   * Returns entries that will not be handled here to the group: another
   * consumer takes them at its next reclaim, and the delivery is not counted.
   * One that another consumer has taken over already is left to it. A client
   * without `call()` cannot do this in one step, so there the entry stays with
   * this consumer, and the next reclaim takes it as a counted delivery.
   */
  async #giveBack(deliveries: readonly Delivery[]): Promise<void> {
    const { client, topic, groupId, consumerId, policy } = this.#deps;
    if (client.call === undefined) return;
    for (const [[id], attempt] of deliveries) {
      if (this.#abandoned) return;
      const before = attempt - 1;
      const due = String(retryDelay(policy, Math.max(1, before)));
      const count = String(before);
      await client.call('EVAL', GIVE_BACK, '1', topic, groupId, consumerId, id, due, count);
      this.#unsettled.delete(id);
    }
  }

  /** Creates the lost group again; concurrent callers share one attempt. */
  #restore(seen: number): Promise<void> {
    if (seen !== this.#restored) return Promise.resolve();
    return (this.#restoring ??= this.#recreate().finally(() => {
      this.#restoring = undefined;
    }));
  }

  async #recreate(): Promise<void> {
    if (this.#stopped) return;
    const { client, topic, groupId, logger, startId } = this.#deps;
    const name = `Redis consumer group ${JSON.stringify(groupId)} of ${JSON.stringify(topic)}`;
    if (!this.#groupLost) {
      this.#groupLost = true;
      this.#restoreFailed = false;
      logger?.warn(`${name} no longer exists; creating it again`);
    }
    let oldest: string | undefined;
    for (const id of this.#unsettled) {
      if (oldest === undefined || isOlder(id, oldest)) oldest = id;
    }
    // Entries settled after the oldest unsettled one are delivered again; the
    // alternative is to lose the unsettled one.
    const from = oldest === undefined ? (this.#lastRead ?? startId) : idBefore(oldest);
    let moved = true;
    try {
      if (!(await createGroup(client, topic, groupId, from))) {
        // Another process created it first, at its own position. What this one has
        // not settled must still be delivered, so the older position wins.
        const answer =
          oldest === undefined
            ? 0
            : await client.call?.('EVAL', MOVE_GROUP_BACK, '1', topic, groupId, from);
        moved = answer === 1;
      }
    } catch (error) {
      if (this.#restoreFailed) return;
      this.#restoreFailed = true;
      logger?.error(`${name} could not be created again: ${describeError(error)}`);
      return;
    }
    this.#groupLost = false;
    this.#restored++;
    logger?.info(
      moved
        ? `${name} exists again and reads from ${from}`
        : `${name} exists again; another process created it`,
    );
    try {
      await this.#renew();
    } catch (error) {
      // The inbox works without it; the upkeep sets it later.
      logger?.warn(`${name} exists again without an expiry: ${describeError(error)}`);
    }
  }

  /** Keeps the stream of a reply inbox from expiring while its owner is open. */
  async #renew(): Promise<void> {
    const { client, topic, phase } = this.#deps;
    if (phase === null) await client.call?.('EXPIRE', topic, String(INBOX_EXPIRY_S));
  }

  /** The upkeep that runs at most once a minute. */
  async #maintain(): Promise<void> {
    const { runtime, trim } = this.#deps;
    const now = runtime.hrtime();
    if (now - this.#maintainedAt < MAINTENANCE_MS) return;
    this.#maintainedAt = now;
    await this.#renew();
    await this.#forgetTaken();
    await trim();
  }

  /** Forgets failed entries another consumer has taken over since. */
  async #forgetTaken(): Promise<void> {
    if (this.#unsettled.size === 0) return;
    const { client, topic, groupId, consumerId } = this.#deps;
    const known = [...this.#unsettled];
    const own = (await client.xpending(topic, groupId, '-', '+', '1', consumerId)) as [string][];
    const oldest = own[0]?.[0];
    for (const id of known) {
      if (this.#delivering.has(id)) continue;
      if (oldest === undefined || isOlder(id, oldest)) this.#unsettled.delete(id);
    }
  }

  async #sweepConsumers(): Promise<void> {
    const { client, topic, groupId, consumerId, consumerIdleSweepMs } = this.#deps;
    // Clients without call() keep foreign consumers: a snapshot followed by
    // DELCONSUMER could drop work delivered in between.
    await client.call?.(
      'EVAL',
      SWEEP_CONSUMERS,
      '1',
      topic,
      groupId,
      consumerId,
      String(consumerIdleSweepMs),
    );
  }

  /** Removes the inbox stream, or this consumer when it leaves nothing pending. */
  async #cleanUp(active: () => boolean): Promise<void> {
    const { client, topic, groupId, consumerId, phase } = this.#deps;
    if (!active()) return;
    if (phase === null && client.call !== undefined) {
      await client.call('DEL', topic);
      return;
    }
    let consumers: unknown[][];
    try {
      consumers = (await client.xinfo('CONSUMERS', topic, groupId)) as unknown[][];
    } catch (error) {
      if (isMissingGroup(error)) return;
      throw error;
    }
    for (const fields of consumers) {
      if (!active()) return;
      const read = (name: string): unknown => {
        for (let i = 0; i < fields.length; i += 2) if (fields[i] === name) return fields[i + 1];
        return undefined;
      };
      if (read('name') === consumerId && read('pending') === 0) {
        await client.xgroup('DELCONSUMER', topic, groupId, consumerId);
      }
    }
  }
}

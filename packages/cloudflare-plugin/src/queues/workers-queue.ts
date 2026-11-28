/**
 * `WorkersQueue` — the committed {@linkcode IQueue} over a Cloudflare Queues
 * producer binding, plus the consumer-side dispatch its `queue` handler drives.
 *
 * The two halves of a Cloudflare queue live in different places: producing is a
 * binding method callable from any request, while consuming happens in a
 * separate `queue()` invocation of the Worker. One object owns both so that the
 * processors registered through `IQueue.process` are the processors the batch
 * handler dispatches into.
 *
 * @module
 */

import type {
  AddJobOptions,
  IJob,
  IQueue,
  JobProcessor,
  LogMetadata,
  ProcessOptions,
  RecurringOptions,
} from '@setu-ts/common';
import type { LoggerSource } from '../background/wait-until.ts';
import type {
  IQueueMessage,
  IQueueMessageBatch,
  IQueueProducer,
  QueueSendOptions,
} from '../bindings/facades.ts';
import { describeError } from '@setu-ts/common';
import { CloudflareUnsupportedError } from '../errors.ts';
import { runBounded } from './bounded-map.ts';
import type { JobEnvelope } from './job-envelope.ts';
import { encodeJobEnvelope, isJobEnvelope, readEnvelopeHeaders } from './job-envelope.ts';

/** The platform's maximum `delaySeconds`, and this queue's default cap. */
const PLATFORM_MAX_DELAY_SECONDS = 86_400;

/** Default per-processor concurrency, matching `ProcessOptions`' documented default. */
const DEFAULT_CONCURRENCY = 1;

/** The platform's default `max_retries`, and this queue's default `maxRetries`. */
const DEFAULT_MAX_RETRIES = 3;

/**
 * Serialization for a forwarded body JSON carries, named rather than left to
 * the default, which `no_queues_json_messages` turns to `v8`.
 */
const JSON_BODY: QueueSendOptions = { contentType: 'json' };

/** Serialization for a forwarded body JSON cannot carry: structured clone. */
const STRUCTURED_CLONE: QueueSendOptions = { contentType: 'v8' };

/** Serialization for a binary body forwarded as it arrived: pull consumers can read `bytes`. */
const BYTES: QueueSendOptions = { contentType: 'bytes' };

/** Nesting past this depth is not walked; such a body is sent with structured clone. */
const JSON_CHECK_DEPTH = 64;

/**
 * Whether JSON carries `value` unchanged: strings, finite numbers other than
 * `-0`, booleans, `null`, and arrays (dense, with no other keys) and plain
 * objects of those, within {@linkcode JSON_CHECK_DEPTH}. An object reached a
 * second time (a cycle, or one shared by two references, which JSON would
 * write out at each) is not, so the walk visits each object once.
 *
 * @param value - A message body
 * @returns `true` when JSON serialization loses nothing
 */
function isJsonCarried(value: unknown): boolean {
  return carried(value, 0, new Set());
}

/** {@linkcode isJsonCarried}'s walk; `seen` holds every object visited so far. */
function carried(value: unknown, depth: number, seen: Set<object>): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== 'object' || depth >= JSON_CHECK_DEPTH || seen.has(value)) return false;
  seen.add(value);
  let items: unknown[];
  if (Array.isArray(value)) {
    // A hole or an extra key: JSON writes `null` for one and drops the other.
    // Every index present and as many keys as indexes rules out both, also
    // together.
    if (Object.keys(value).length !== value.length) return false;
    for (let index = 0; index < value.length; index++) {
      if (!Object.hasOwn(value, index)) return false;
    }
    items = value;
  } else {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    items = Object.values(value);
  }
  return items.every((item) => carried(item, depth + 1, seen));
}

/** How a forwarded original JSON cannot carry is sent: bytes alone as `bytes`. */
function originalSerialization(body: unknown): QueueSendOptions {
  return body instanceof ArrayBuffer ? BYTES : STRUCTURED_CLONE;
}

/** The platform's largest `max_retries`. */
const MAX_RETRIES_LIMIT = 100;

/**
 * Retry spacing: a fixed number of seconds, or a function of the attempt that
 * just failed (1 on the first delivery).
 * @since 0.14.0
 */
export type RetryDelaySeconds = number | ((attempts: number) => number);

/**
 * The id source this queue needs. {@linkcode IRuntimeServices} satisfies it.
 *
 * A source rather than a direct `crypto.randomUUID()` call, because
 * AI_GUIDELINES §4.2 routes every runtime capability through
 * `IRuntimeServices` — which is also why the plugin, not the application,
 * constructs this class.
 *
 * @since 0.2.0
 */
export interface JobIdSource {
  /**
   * A fresh unique id.
   *
   * @returns The id
   */
  uuid(): string;
}

/**
 * Options for {@linkcode WorkersQueue}.
 *
 * @since 0.2.0
 */
export interface WorkersQueueOptions {
  /**
   * Resolves the logger at the moment a dispatch path needs it, reporting on
   * the four cases that would otherwise be silent: a message whose name has no
   * processor, an unreadable body, a processor that threw, and a job that
   * exhausted its attempts.
   *
   * A **thunk**, not an `ILogger`, for the same reason `resolveWaitUntil` takes
   * one: the plugin context resolves `logger` lazily through a Proxy that
   * answers `undefined` until a logger is registered, and a capability may be
   * registered imperatively without a `provides` declaration the resolver can
   * order against. Capturing the value during `register()` freezes whatever was
   * registered by then, so a logger registered afterwards would never receive a
   * report. Omitted leaves every path silent.
   */
  readonly logger?: LoggerSource;
  /**
   * Largest `delayMs` this queue will accept, in **seconds**. Defaults to
   * 86400, the platform maximum. A larger delay throws rather than being
   * silently truncated by the platform. As the cap on `retryDelaySeconds` it
   * is floored to whole seconds. A value that is not a number from 0 to 86400
   * throws a `RangeError` when the queue is built.
   */
  readonly maxDelaySeconds?: number;
  /**
   * The consumer's `max_retries` from `wrangler.toml`, which the binding does
   * not expose: a whole number from 1 to 100, default 3 (the platform's
   * default). The two must match. A job's attempt budget is
   * `min(maxAttempts, maxRetries)` (a `maxAttempts` below 1 or not whole
   * counts as `max(1, floor(maxAttempts))`), which keeps the platform's last delivery
   * (`maxRetries + 1`) in reserve for a dead-letter send that failed; 0 is
   * refused because it leaves no such reserve.
   * @since 0.14.0
   */
  readonly maxRetries?: number;
  /**
   * Where an exhausted job goes: a Queues producer for the dead-letter queue,
   * or `false` to discard exhausted jobs (one warning per discard, never the
   * payload). Required before `process()`: the adapter cannot see a
   * `dead_letter_queue` in `wrangler.toml`, and without one the platform
   * deletes an exhausted job.
   * @since 0.14.0
   */
  readonly deadLetter?: IQueueProducer | false;
  /**
   * Seconds before a failed job is redelivered: a number, or a function of
   * the attempt that failed. Rounded up to whole seconds and bounded to 0 to
   * `maxDelaySeconds` (itself floored, since the platform takes whole seconds
   * only). Omitted, the queue's own `retry_delay` applies.
   * @since 0.14.0
   */
  readonly retryDelaySeconds?: RetryDelaySeconds;
  /**
   * Wall clock for the dead-letter copy's `failedAt`. The plugin passes
   * `runtime.now`; omitted, the copy carries no `failedAt`.
   * @since 0.14.0
   */
  readonly now?: () => number;
}

/** A registered processor and the options its registration asked for. */
interface Registration {
  readonly processor: JobProcessor<unknown>;
  readonly concurrency: number;
  readonly onFailed: ProcessOptions['onFailed'];
  /** Where this name's exhausted jobs go, fixed when `process()` accepted it. */
  readonly deadLetter: IQueueProducer | false;
}

/** A message paired with the envelope `dispatch` already read out of it. */
interface Delivery {
  readonly message: IQueueMessage;
  readonly envelope: JobEnvelope;
}

/**
 * A background job queue backed by Cloudflare Queues.
 *
 * Two of the three committed methods map onto the platform directly.
 * {@linkcode addRecurring} does not and throws: Cloudflare has no recurring
 * queue message, and the platform's answer — Cron Triggers — is a different
 * mechanism with its own handler export, reached through `WorkersCron`.
 *
 * Consuming requires the application to export the handler
 * {@linkcode createQueueHandler} builds:
 *
 * @example
 * ```typescript
 * const app = createApplication({
 *   plugins: [
 *     RuntimePlugin({ env, waitUntil }),
 *     CloudflarePlugin({
 *       env,
 *       queue: { binding: 'JOBS', maxRetries: 3, deadLetterQueue: 'JOBS_DLQ' },
 *     }),
 *   ],
 * });
 * await app.start();
 *
 * const queue = app.services.get<IQueue>(CAPABILITIES.QUEUE);
 * queue.process<{ to: string }>('send-email', async (job) => {
 *   await mailer.send(job.data);
 * }, { concurrency: 5 });
 *
 * export default { fetch: app.fetch, queue: createQueueHandler(app) };
 * ```
 * @since 0.2.0
 */
export class WorkersQueue implements IQueue {
  readonly #producer: IQueueProducer;
  readonly #ids: JobIdSource;
  readonly #logger: LoggerSource | undefined;
  readonly #maxDelaySeconds: number;
  readonly #maxRetries: number;
  readonly #deadLetter: IQueueProducer | false | undefined;
  readonly #retryDelay: RetryDelaySeconds | undefined;
  readonly #now: (() => number) | undefined;
  readonly #processors = new Map<string, Registration>();
  /** Job names already warned about, so each warning fires once per isolate. */
  readonly #capWarned = new Set<string>();
  readonly #pastBudgetWarned = new Set<string>();
  #retryDelayWarned = false;

  /**
   * @param producer - The Queues producer binding
   * @param ids - Unique id source; pass `IRuntimeServices`
   * @param options - Logger and delay cap
   * @throws {RangeError} When `maxRetries` is not a whole number from 1 to
   *   100, `retryDelaySeconds` is a negative or non-finite number, or
   *   `maxDelaySeconds` is not a number from 0 to 86400
   */
  constructor(producer: IQueueProducer, ids: JobIdSource, options?: WorkersQueueOptions) {
    this.#producer = producer;
    this.#ids = ids;
    this.#logger = options?.logger;
    const maxDelaySeconds = options?.maxDelaySeconds ?? PLATFORM_MAX_DELAY_SECONDS;
    // A fraction is allowed and floored where it caps a retry; a value outside
    // the platform's range would reach `retry()` or `send()` as one it refuses.
    if (
      !Number.isFinite(maxDelaySeconds) ||
      maxDelaySeconds < 0 ||
      maxDelaySeconds > PLATFORM_MAX_DELAY_SECONDS
    ) {
      throw new RangeError(
        `WorkersQueue: maxDelaySeconds must be a number from 0 to ${PLATFORM_MAX_DELAY_SECONDS}, ` +
          `got ${String(maxDelaySeconds)}`,
      );
    }
    this.#maxDelaySeconds = maxDelaySeconds;
    const maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES;
    if (!Number.isInteger(maxRetries) || maxRetries < 1 || maxRetries > MAX_RETRIES_LIMIT) {
      throw new RangeError(
        `WorkersQueue: maxRetries must be a whole number from 1 to ${MAX_RETRIES_LIMIT} ` +
          `(the consumer's max_retries in wrangler.toml), got ${String(maxRetries)}`,
      );
    }
    const delay = options?.retryDelaySeconds;
    if (typeof delay === 'number' && (!Number.isFinite(delay) || delay < 0)) {
      throw new RangeError(
        `WorkersQueue: retryDelaySeconds must be a finite number of seconds from 0, got ${String(delay)}`,
      );
    }
    if (options?.deadLetter === producer) {
      throw new CloudflareUnsupportedError(
        'WorkersQueue: deadLetter is the producer of the queue it serves; an exhausted job would ' +
          'be re-enqueued and run again without end. Bind a separate dead-letter queue.',
      );
    }
    this.#maxRetries = maxRetries;
    this.#deadLetter = options?.deadLetter;
    this.#retryDelay = delay;
    this.#now = options?.now;
  }

  /**
   * Enqueues a job.
   *
   * The returned id is generated here rather than by the platform, because
   * `producer.send()` resolves to `void`. It travels inside the message
   * envelope, so the id this returns is the id the processor sees as
   * `job.id`.
   *
   * @typeParam T - The payload type
   * @param name - Job name; a processor must be registered under it to consume
   * @param data - Job payload, serialized as JSON by the platform
   * @param options - `delayMs` (converted to whole seconds, rounded up) and
   * `maxAttempts` (enforced at dispatch, since Cloudflare's `max_retries` is
   * queue-wide configuration rather than per message)
   * @returns The job id
   * @throws {CloudflareUnsupportedError} When `delayMs` exceeds the configured
   * cap
   */
  async add<T>(name: string, data: T, options?: AddJobOptions): Promise<string> {
    // Validated before an id is minted, so a refused send does not consume one
    // and a retrying caller sees a clean sequence.
    const sendOptions = this.#sendOptions(name, options?.delayMs);

    const id = this.#ids.uuid();
    const envelope = encodeJobEnvelope(name, id, data, options?.maxAttempts, options?.headers);

    await this.#producer.send(envelope, sendOptions);
    return id;
  }

  /**
   * Registers a processor for a job name.
   *
   * Registering twice under one name replaces the earlier processor, matching
   * `QueueService.process` in `queue-plugin` so the committed port behaves the
   * same way on every backend.
   *
   * @typeParam T - The payload type
   * @param name - Job name
   * @param processor - Invoked per delivered job
   * @param options - `concurrency` bounds how many of one batch's messages for
   * this name run at a time; `onFailed` runs once when a job of this name
   * exhausts its attempts, before it is dead-lettered or discarded
   * @throws {CloudflareUnsupportedError} When the queue has no dead-letter
   * producer and no `deadLetterQueue: false`
   */
  process<T>(name: string, processor: JobProcessor<T>, options?: ProcessOptions): void {
    const deadLetter = this.#deadLetter;
    if (deadLetter === undefined) {
      throw new CloudflareUnsupportedError(
        `WorkersQueue cannot consume '${name}' without a dead-letter target: the platform ` +
          'deletes a job that exhausts max_retries unless wrangler.toml configures a ' +
          "dead_letter_queue, and the adapter cannot see that setting. Set the queue arm's " +
          "deadLetterQueue to a producer binding name (deadLetterQueue: 'JOBS_DLQ'), or to " +
          'false to discard exhausted jobs.',
      );
    }
    this.#processors.set(name, {
      processor: processor as JobProcessor<unknown>,
      concurrency: options?.concurrency ?? DEFAULT_CONCURRENCY,
      onFailed: options?.onFailed,
      deadLetter,
    });
  }

  /**
   * Not supported on Cloudflare Queues.
   *
   * @typeParam T - The payload type
   * @param name - Job name
   * @param _data - Ignored
   * @param options - The cron expression that cannot be honored here
   * @returns Never resolves
   * @throws {CloudflareUnsupportedError} Always
   */
  // eslint-disable-next-line require-await -- IQueue.addRecurring is async by contract
  async addRecurring<T>(name: string, _data: T, options: RecurringOptions): Promise<void> {
    throw new CloudflareUnsupportedError(
      `Cloudflare Queues has no recurring message, so addRecurring('${name}', …) with cron ` +
        `'${options.cron}' cannot be honored. Declare the schedule in wrangler.toml under ` +
        '[triggers] crons, register a handler on a WorkersCron for the same expression, and ' +
        'export createScheduledHandler(cron) as `scheduled` — that handler can call ' +
        `queue.add('${name}', …) itself if the work belongs on the queue.`,
    );
  }

  /**
   * Dispatches one delivered batch into the registered processors.
   *
   * Every message is settled exactly once:
   *
   * - a body that is not a readable envelope, or a name with no registered
   *   processor → `retry()` while it has attempts left, because acking would
   *   discard it permanently and silently; on its last processor attempt
   *   (`maxRetries`) it is forwarded to the dead-letter producer, or discarded
   *   with a warning when the target is `false`, or (no target at all, a
   *   producer-only queue) retried for the platform's own `dead_letter_queue`;
   * - `attempts` past the job's budget (`min(maxAttempts, maxRetries)`, at
   *   least 1) →
   *   forwarded or discarded without running the processor;
   * - a processor that throws before its last attempt → `retry()` (spaced by
   *   `retryDelaySeconds`); on its last attempt → `onFailed`, then forwarded
   *   or discarded;
   * - a processor that resolves → `ack()`.
   *
   * @param batch - The delivered batch
   * @returns Resolves once every message has been acked or retried
   */
  async dispatch(batch: IQueueMessageBatch): Promise<void> {
    // Unroutable messages settled on their last attempt, awaited with the rest.
    const pending: Promise<void>[] = [];
    // Grouped by name first so each processor's own `concurrency` bounds only
    // its own messages — a batch legitimately mixes names, and one name's
    // limit must not throttle another's. The envelope is carried alongside the
    // message rather than re-read later, so the narrowing done here is the
    // narrowing the processor path uses.
    const routable = new Map<string, { readonly at: Registration; readonly work: Delivery[] }>();

    for (const message of batch.messages) {
      const envelope = isJobEnvelope(message.body) ? message.body : undefined;
      const registration = envelope === undefined ? undefined : this.#processors.get(envelope.name);

      if (envelope === undefined || registration === undefined) {
        const target = this.#deadLetter;
        const last = message.attempts >= this.#maxRetries && target !== undefined;
        this.#reportUnroutable(
          batch.queue,
          message,
          envelope,
          !last
            ? 'retried'
            : target === false
              ? 'discarded'
              : 'forwarding to the dead-letter queue',
        );
        if (last) {
          // The platform's next exhaustion would delete it: keep it instead.
          const reason =
            envelope === undefined ? 'body is not a job envelope' : 'no processor registered';
          pending.push(this.#settleExhausted(target, batch.queue, message, envelope, reason));
        } else {
          this.#retry(message);
        }
        continue;
      }

      const group = routable.get(envelope.name);
      if (group === undefined) {
        routable.set(envelope.name, { at: registration, work: [{ message, envelope }] });
      } else {
        group.work.push({ message, envelope });
      }
    }

    await Promise.all([
      ...pending,
      ...[...routable].map(([name, group]) =>
        runBounded(group.work, group.at.concurrency, (delivery) =>
          this.#runOne(batch.queue, name, group.at, delivery),
        ),
      ),
    ]);
  }

  /** Runs one message through its processor and settles its disposition. */
  async #runOne(
    queue: string,
    name: string,
    registration: Registration,
    delivery: Delivery,
  ): Promise<void> {
    const { message, envelope } = delivery;
    const budget = this.#budget(name, envelope);

    if (message.attempts > budget) {
      // A redelivery after a failed dead-letter send, an older message, or a
      // budget lowered by a deploy: onFailed already ran, or cannot be told
      // apart from a job whose final attempt did, so it is not run again.
      if (!this.#pastBudgetWarned.has(name)) {
        this.#pastBudgetWarned.add(name);
        this.#reportQuietly('warn', 'cloudflare-queue: job arrived past its attempt budget', {
          queue,
          job: name,
          id: envelope.id,
          attempts: message.attempts,
          budget,
        });
      }
      await this.#settleExhausted(
        registration.deadLetter,
        queue,
        message,
        envelope,
        'attempt budget exhausted',
      );
      return;
    }

    // The final attempt's dead-letter copy is the payload as it arrived: the
    // processor and onFailed get `job.data` itself and may change it.
    const arrived = message.attempts >= budget ? cloneOf(envelope) : envelope;
    const headers = readEnvelopeHeaders(envelope.headers);
    const job: IJob = {
      id: envelope.id,
      name,
      data: envelope.data,
      attempts: message.attempts,
      ...(headers === undefined ? {} : { headers }),
    };

    try {
      await registration.processor(job);
    } catch (error: unknown) {
      if (message.attempts >= budget) {
        this.#reportQuietly('warn', 'cloudflare-queue: job exhausted its attempts', {
          queue,
          job: name,
          id: envelope.id,
          attempts: message.attempts,
          budget,
        });
        await this.#notifyFailed(registration, job, error);
        await this.#settleExhausted(registration.deadLetter, queue, message, arrived, error);
        return;
      }
      this.#reportQuietly('error', 'cloudflare-queue: processor failed, message retried', {
        queue,
        job: name,
        id: envelope.id,
        attempts: message.attempts,
        error: failureText(error),
      });
      this.#retry(message);
      return;
    }

    message.ack();
  }

  /**
   * A job's attempt budget: `maxRetries`, or the job's own `maxAttempts`
   * (as a whole number of at least 1) when lower. A larger `maxAttempts` is capped (the platform stops first), with
   * one warning per job name.
   */
  #budget(name: string, envelope: JobEnvelope): number {
    const given = envelope.maxAttempts;
    // Another producer can send any number through structured clone, and
    // `add` writes the caller's: one that is not finite (NaN would disable
    // both budget checks) counts as unset, and any other is a whole number of
    // at least 1, so no budget is 0 and a failed last attempt reaches onFailed.
    if (given === undefined || !Number.isFinite(given)) return this.#maxRetries;
    const requested = Math.max(1, Math.floor(given));
    if (requested > this.#maxRetries && !this.#capWarned.has(name)) {
      this.#capWarned.add(name);
      this.#reportQuietly(
        'warn',
        'cloudflare-queue: maxAttempts above what the queue retries; capped',
        {
          job: name,
          maxAttempts: requested,
          maxRetries: this.#maxRetries,
          budget: this.#maxRetries,
          advice: "raise max_retries in wrangler.toml and the queue arm's maxRetries together",
        },
      );
    }
    return Math.min(requested, this.#maxRetries);
  }

  /** Runs the registration's `onFailed`, guarded: a throw is logged, never rethrown. */
  async #notifyFailed(registration: Registration, job: IJob, error: unknown): Promise<void> {
    if (registration.onFailed === undefined) return;
    try {
      await registration.onFailed(job, error);
    } catch (callbackError: unknown) {
      this.#reportQuietly('error', 'cloudflare-queue: onFailed callback threw', {
        job: job.name,
        id: job.id,
        error: failureKind(callbackError),
      });
    }
  }

  /**
   * Settles an exhausted message: forwards it to the dead-letter producer and
   * acks, or acks and warns when the target is `false`. A failed send retries,
   * so the payload is not lost while a delivery remains; on the platform's
   * last delivery a refused copy is sent once more as the job arrived, without
   * the dead-letter fields, and only if that fails too does the job leave the
   * adapter's hands (the platform writes it to `dead_letter_queue` or deletes
   * it), which is logged.
   * @param reason - The processor's error, or the reason no processor ran
   */
  async #settleExhausted(
    target: IQueueProducer | false,
    queue: string,
    message: IQueueMessage,
    envelope: JobEnvelope | undefined,
    reason: unknown,
  ): Promise<void> {
    const where =
      envelope === undefined ? { messageId: message.id } : { job: envelope.name, id: envelope.id };
    if (target === false) {
      message.ack();
      this.#reportQuietly(
        'warn',
        `cloudflare-queue: job discarded after ${message.attempts} attempts; deadLetterQueue is false`,
        { queue, ...where, attempts: message.attempts },
      );
      return;
    }
    // On a delivery past the processor's last attempt the copy carries no
    // error text, so a payload near the Queues size limit is not pushed over it.
    const lastChance = message.attempts > this.#maxRetries;
    // A clock that throws leaves `failedAt` out, as having none does.
    let failedAt: number | undefined;
    try {
      failedAt = this.#now?.();
    } catch {
      failedAt = undefined;
    }
    // Cloned as one graph and the fields added to the clone, so an envelope
    // that refers to itself still does in the copy.
    const base: object = envelope === undefined ? { body: message.body } : envelope;
    const copy = cloneOf(base) as Record<string, unknown>;
    Object.assign(copy, {
      ...(failedAt === undefined ? {} : { failedAt }),
      attempts: message.attempts,
      ...(lastChance ? {} : { error: describeError(reason) }),
    });
    // A body JSON cannot carry (an ArrayBuffer becomes `{}`, a Date a string),
    // whether or not it is a job envelope, is forwarded with structured clone.
    // Everything else stays JSON: pull consumers and the dashboard cannot
    // decode `v8`.
    // Judged on the payload as it arrived, which the processor cannot have
    // changed.
    const lossless = !isJsonCarried(base);
    try {
      await target.send(copy, lossless ? STRUCTURED_CLONE : JSON_BODY);
    } catch (error: unknown) {
      // On the last delivery the added fields can push a job near the Queues
      // size limit over it; the original body is sent instead, once, so
      // the job still reaches the dead-letter queue.
      if (lastChance && (await this.#sendOriginal(target, message, lossless))) {
        // Settled before it is reported, so a logger that throws cannot undo it.
        message.ack();
        this.#reportQuietly(
          'warn',
          'cloudflare-queue: dead-letter copy refused on the last delivery; the original job was sent',
          {
            queue,
            ...where,
            attempts: message.attempts,
          },
        );
        return;
      }
      this.#retry(message);
      this.#reportQuietly(
        'error',
        lastChance
          ? 'cloudflare-queue: dead-letter send failed on the last delivery; the job leaves the ' +
              "adapter (the platform's dead_letter_queue, or deleted)"
          : 'cloudflare-queue: dead-letter send failed, message retried',
        {
          queue,
          ...where,
          attempts: message.attempts,
          error: failureKind(error),
        },
      );
      return;
    }
    message.ack();
  }

  /**
   * Sends the message's body as it arrived (a job envelope, or an unroutable
   * body as is), so nothing is added to a message near the size limit.
   *
   * @param lossless - Whether the body needs more than JSON to arrive intact
   * @returns Whether the send succeeded
   */
  async #sendOriginal(
    target: IQueueProducer,
    message: IQueueMessage,
    lossless: boolean,
  ): Promise<boolean> {
    try {
      await target.send(message.body, lossless ? originalSerialization(message.body) : JSON_BODY);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Logs a queue event; a logger that throws loses only the line, never a
   * message's settlement or its dead-letter forward.
   */
  #reportQuietly(level: 'warn' | 'error', text: string, meta?: LogMetadata): void {
    try {
      this.#logger?.()?.[level](text, meta);
    } catch {
      // Only the log line is lost; the caller settles the message either way.
    }
  }

  /** Retries a message with the configured spacing, or the queue's own `retry_delay`. */
  #retry(message: IQueueMessage): void {
    const delay = this.#retryDelay;
    if (delay === undefined) {
      message.retry();
      return;
    }
    let seconds: number;
    try {
      seconds = typeof delay === 'number' ? delay : delay(message.attempts);
    } catch {
      seconds = Number.NaN;
    }
    if (!Number.isFinite(seconds)) {
      message.retry();
      if (!this.#retryDelayWarned) {
        this.#retryDelayWarned = true;
        this.#reportQuietly(
          'warn',
          "cloudflare-queue: retryDelaySeconds threw or returned a non-finite value; retried with the queue's own retry_delay",
        );
      }
      return;
    }
    // Passed even when 0: a bare retry() keeps the consumer's `retry_delay`,
    // and an explicit 0 is how Cloudflare overrides it.
    // The cap is floored too: the platform takes whole seconds only.
    const bounded = Math.min(Math.floor(this.#maxDelaySeconds), Math.max(0, Math.ceil(seconds)));
    message.retry({ delaySeconds: bounded });
  }

  /**
   * Reports a message the consumer could not route.
   *
   * @param queue - The queue the batch came from
   * @param message - The message being retried
   * @param envelope - Present when the body parsed but its name had no
   * processor; absent when the body is not an envelope at all
   */
  #reportUnroutable(
    queue: string,
    message: IQueueMessage,
    envelope: JobEnvelope | undefined,
    outcome: 'retried' | 'discarded' | 'forwarding to the dead-letter queue' = 'retried',
  ): void {
    this.#reportQuietly(
      'error',
      outcome === 'retried'
        ? 'cloudflare-queue: message not routable, retried'
        : `cloudflare-queue: message not routable on its last attempt, ${outcome}`,
      {
        queue,
        messageId: message.id,
        ...(envelope === undefined
          ? { reason: 'body is not a job envelope' }
          : { reason: 'no processor registered', job: envelope.name }),
        registered: [...this.#processors.keys()],
      },
    );
  }

  /**
   * Translates `AddJobOptions.delayMs` into the platform's `delaySeconds`.
   *
   * Rounded **up**, so a caller asking for 1500 ms never has the job delivered
   * early; clamped at zero, so a negative delay is "now" rather than a value
   * the platform rejects.
   */
  #sendOptions(name: string, delayMs: number | undefined): { readonly delaySeconds?: number } {
    if (delayMs === undefined) return {};

    const delaySeconds = Math.max(0, Math.ceil(delayMs / 1000));
    if (delaySeconds > this.#maxDelaySeconds) {
      throw new CloudflareUnsupportedError(
        `Cloudflare Queues accepts a delay of at most ${this.#maxDelaySeconds}s, but ` +
          `add('${name}', …) asked for ${delaySeconds}s (${delayMs}ms). Schedule the work with ` +
          'a Cron Trigger instead, or enqueue it closer to when it should run.',
      );
    }
    return { delaySeconds };
  }
}

/**
 * A failure's text for a log line: an `Error`'s message or `String(value)`,
 * either of which can throw (a null-prototype object, a revoked proxy).
 */
function failureText(value: unknown): string {
  try {
    return value instanceof Error ? value.message : String(value);
  } catch {
    // A revoked proxy or a throwing getter: `describeError` never throws.
    return describeError(value);
  }
}

/**
 * A failure's kind for a log line, never its text: an `Error`'s name, or the
 * value's type. `instanceof` can throw (a revoked proxy); that reads as
 * `object`, the only type such a value has.
 */
function failureKind(value: unknown): string {
  try {
    return value instanceof Error ? value.name : typeof value;
  } catch {
    return 'object';
  }
}

/**
 * A structured clone of `value`, which keeps shared and self references as
 * they are, or a shallow copy when it cannot be cloned.
 */
function cloneOf<T extends object>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return { ...value };
  }
}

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
  JobProgress,
  JobStateRecord,
  LogMetadata,
  ProcessOptions,
  RecurringOptions,
  RecurringSchedule,
  TimerHandle,
} from '@setu-ts/common';
import type { LoggerSource } from '../background/wait-until.ts';
import type {
  IQueueMessage,
  IQueueMessageBatch,
  IQueueProducer,
  QueueSendOptions,
} from '../bindings/facades.ts';
import {
  describeError,
  DuplicateProcessorError,
  JobPriorityUnsupportedError,
  JobStateUnavailableError,
  JobTimeoutError,
  optionChecks,
  QueueRateLimitUnsupportedError,
} from '@setu-ts/common';
import { isQueueProducer } from '../bindings/facades.ts';
import { CloudflareUnsupportedError } from '../errors.ts';
import { runBounded } from './bounded-map.ts';
import { checkJob, checkJobName } from './job-checks.ts';
import { oversizedMessageError } from './message-size-limit.ts';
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
export type RetryDelaySeconds = number | ((attempts: number) => number | Promise<number>);

/**
 * The timer port the per-attempt timeout needs, so no timer API outside
 * `packages/runtime` is called directly. `IRuntimeServices` satisfies it,
 * which is what the plugin passes.
 *
 * @since 0.14.0
 */
export interface QueueTimers {
  /**
   * Schedules the deadline (or the one late-settle warning).
   *
   * @param fn - Invoked when the delay elapses
   * @param ms - The delay
   * @returns The handle to cancel with
   */
  setTimeout(fn: () => void, ms: number): TimerHandle;
  /**
   * Cancels a scheduled deadline.
   *
   * @param handle - The handle from {@linkcode QueueTimers.setTimeout}
   */
  clearTimeout(handle: TimerHandle): void;
}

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

const queueChecks = optionChecks('cloudflare-plugin', {
  error: (message) => new RangeError(message),
});

const processChecks = optionChecks('cloudflare-plugin');

/**
 * Reads the delivery settings shared by the plugin's `queue` arm and the class.
 *
 * @param options - The options as given
 * @param path - What precedes each option's name in a message
 * @returns The settings with their defaults
 * @throws {RangeError} When a setting is not usable
 * @since 0.15.0
 * @internal
 */
export function readQueueDeliveryOptions(
  options: Pick<WorkersQueueOptions, 'maxDelaySeconds' | 'maxRetries' | 'retryDelaySeconds'>,
  path = '',
): {
  readonly maxDelaySeconds: number;
  readonly maxRetries: number;
  readonly retryDelaySeconds: RetryDelaySeconds | undefined;
} {
  const delay = options.retryDelaySeconds;
  const retryDelaySeconds =
    typeof delay === 'function'
      ? queueChecks.func(`${path}retryDelaySeconds`, delay)?.bind(options)
      : queueChecks.number(`${path}retryDelaySeconds`, delay, { min: 0 });
  return {
    maxDelaySeconds:
      queueChecks.number(`${path}maxDelaySeconds`, options.maxDelaySeconds, {
        min: 0,
        max: PLATFORM_MAX_DELAY_SECONDS,
      }) ?? PLATFORM_MAX_DELAY_SECONDS,
    maxRetries:
      queueChecks.number(`${path}maxRetries`, options.maxRetries, {
        min: 1,
        max: MAX_RETRIES_LIMIT,
        integer: true,
      }) ?? DEFAULT_MAX_RETRIES,
    retryDelaySeconds,
  };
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
   * `min(maxAttempts, maxRetries)` (`add` refuses a `maxAttempts` that is not
   * a whole number of at least 1; in another producer's message it counts as
   * `max(1, floor(maxAttempts))`), which keeps the platform's last delivery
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
  /**
   * Timers for the per-attempt timeout (`ProcessOptions.timeoutMs` and
   * `AddJobOptions.timeoutMs`). The plugin passes `ctx.runtime`; omitted, a
   * `timeoutMs` on `add` or `process` refuses, since no timer API may be
   * called directly here.
   * @since 0.14.0
   */
  readonly timers?: QueueTimers;
  /**
   * Never accepted: Cloudflare Queues keeps no job records, so
   * `IQueue.getJob` always rejects with a `JobStateUnavailableError`. The
   * member exists to refuse the option by name at construction instead of
   * silently ignoring it.
   * @since 0.14.0
   */
  readonly results?: unknown;
}

/** A registered processor and the options its registration asked for. */
interface Registration {
  readonly processor: JobProcessor<unknown>;
  readonly concurrency: number;
  readonly onFailed: ProcessOptions['onFailed'];
  /** Runs after the acknowledgement, with the processor's resolved value. */
  readonly onCompleted: ProcessOptions['onCompleted'];
  /** Runs on every reported progress value. */
  readonly onProgress: ProcessOptions['onProgress'];
  /** This name's default attempt timeout in milliseconds, when configured. */
  readonly timeoutMs?: number;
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
 * The recurring methods throw: Cloudflare has no recurring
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
  readonly #timers: QueueTimers | undefined;
  #noTimersWarned = false;
  #retryDelayWarned = false;

  /** Says once per isolate that a sent timeout cannot be armed here. */
  #warnNoTimers(): void {
    if (this.#noTimersWarned) return;
    this.#noTimersWarned = true;
    this.#reportQuietly(
      'warn',
      'cloudflare-queue: a job carried timeoutMs but the queue was built without timers; ' +
        'running WITHOUT the bound — build the queue with the `timers` option to enforce it',
    );
  }

  /**
   * @param producer - The Queues producer binding
   * @param ids - Unique id source; pass `IRuntimeServices`
   * @param options - Logger, delay cap, dead-letter target and timers
   * @throws {RangeError} When `maxRetries` is not a whole number from 1 to
   *   100, `retryDelaySeconds` is a negative or non-finite number, or
   *   `maxDelaySeconds` is not a number from 0 to 86400
   * @throws {CloudflareUnsupportedError} When `results` is supplied — the
   *   platform keeps no job records
   */
  constructor(producer: IQueueProducer, ids: JobIdSource, options?: WorkersQueueOptions) {
    const config = queueChecks.object('options', options) ?? {};
    this.#producer = producer;
    this.#ids = ids;
    this.#logger = queueChecks.func('logger', config.logger)?.bind(config);
    this.#timers = config.timers;
    if (config.results !== undefined) {
      throw new CloudflareUnsupportedError(
        'WorkersQueue: results is not supported — Cloudflare Queues keeps no job records, so ' +
          "IQueue.getJob always rejects. Keep results from an onCompleted handler instead, or use QueuePlugin's memory or redis adapter.",
      );
    }
    // A fraction is allowed and floored where it caps a retry; a value outside
    // the platform's range would reach `retry()` or `send()` as one it refuses.
    const delivery = readQueueDeliveryOptions(config);
    this.#maxDelaySeconds = delivery.maxDelaySeconds;
    this.#maxRetries = delivery.maxRetries;
    const deadLetter = config.deadLetter;
    if (deadLetter === producer) {
      throw new CloudflareUnsupportedError(
        'WorkersQueue: deadLetter is the producer of the queue it serves; an exhausted job would ' +
          'be re-enqueued and run again without end. Bind a separate dead-letter queue.',
      );
    }
    if (deadLetter !== undefined && deadLetter !== false && !isQueueProducer(deadLetter)) {
      throw new CloudflareUnsupportedError(
        "WorkersQueue: 'deadLetter' must be a Queues producer or false.",
      );
    }
    this.#deadLetter = deadLetter;
    this.#retryDelay = delivery.retryDelaySeconds;
    this.#now = queueChecks.func('now', config.now)?.bind(config);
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
   * @param options - `delayMs` (converted to whole seconds, rounded up),
   * `maxAttempts` (enforced at dispatch, since Cloudflare's `max_retries` is
   * queue-wide configuration rather than per message), `timeoutMs` (carried
   * in the envelope, enforced at dispatch) and `priority`
   * @returns The job id
   * @throws {CloudflareUnsupportedError} When `delayMs` exceeds the configured
   * cap, or the platform refused the send and the JSON message is larger than
   * the 128 KB a queue message takes (the original error as `cause`)
   * @throws {TypeError} When the name is not non-blank text without control
   * characters, the payload is `undefined`, a function, a symbol or an object
   * whose `toJSON` gives none, or the options or a header has the wrong type
   * @throws {RangeError} When `maxAttempts` is not a whole number of at least
   * 1, `delayMs` is not finite, `timeoutMs` is not a whole number from 1 to
   * 2147483647, or `priority` is not a whole number from 0 to 9
   * @throws {JobPriorityUnsupportedError} When `priority` is above 0 — the
   * platform has no message priority; use one job name per priority
   */
  async add<T>(name: string, data: T, options?: AddJobOptions): Promise<string> {
    const { maxAttempts, headers } = checkJob(name, data, options);
    // Validated before an id is minted, so a refused send does not consume one
    // and a retrying caller sees a clean sequence.
    const sendOptions = this.#sendOptions(name, options?.delayMs);
    // Whole 0–9, then the platform's refusal above 0 (plan M149 D4).
    const priority = options?.priority;
    if (priority !== undefined) {
      if (!Number.isInteger(priority) || priority < 0 || priority > 9) {
        throw new RangeError('add(): options.priority must be a whole number from 0 to 9');
      }
      if (priority > 0) throw new JobPriorityUnsupportedError('cloudflare-queues');
    }
    // Whole 1–2147483647, carried in the envelope for the consumer (plan M149 D1).
    const timeoutMs = options?.timeoutMs;
    if (
      timeoutMs !== undefined &&
      (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)
    ) {
      throw new RangeError(
        'add(): options.timeoutMs must be a whole number of milliseconds from 1 to 2147483647',
      );
    }
    // M2: a queue built without timers cannot enforce the limit, and a
    // silently-unenforced timeout would be worse than the refusal.
    if (timeoutMs !== undefined && this.#timers === undefined) {
      throw new CloudflareUnsupportedError(
        'WorkersQueue: add() with timeoutMs needs timers, which the queue was built without. ' +
          'Construct it with the `timers` option (CloudflarePlugin passes runtime timers) ' +
          'or drop the timeoutMs.',
      );
    }

    const id = this.#ids.uuid();
    const envelope = encodeJobEnvelope(name, id, data, maxAttempts, headers, timeoutMs);

    try {
      await this.#producer.send(envelope, sendOptions);
    } catch (error: unknown) {
      // A send refused for its size is named as such; every other failure
      // passes through exactly as the platform raised it. The dead-letter
      // sends are not translated: their failure is settlement (retry, then
      // the platform's own dead_letter_queue), never a caller-facing throw.
      throw oversizedMessageError(envelope, error) ?? error;
    }
    return id;
  }

  /**
   * Registers a processor for a job name.
   *
   * One job name holds one processor: a second registration under a name
   * that has one refuses with a `DuplicateProcessorError` and the first
   * registration stands, matching `QueueService.process` in `queue-plugin`
   * so the committed port behaves the same way on every backend.
   *
   * @typeParam T - The payload type
   * @param name - Job name
   * @param processor - Invoked per delivered job
   * @param options - `concurrency` bounds how many of one batch's messages for
   * this name run at a time; `onFailed` runs once when a job of this name
   * exhausts its attempts, before it is dead-lettered or discarded;
   * `onCompleted` runs after the acknowledgement; `onProgress` runs on every
   * reported progress value; `timeoutMs` bounds every attempt, aborting
   * `job.signal` with a `JobTimeoutError` and settling the attempt as failed
   * at the deadline
   * @throws {DuplicateProcessorError} When a processor is already registered
   *   under this name
   * @throws {CloudflareUnsupportedError} When the queue has no dead-letter
   * producer and no `deadLetterQueue: false`
   * @throws {TypeError} When the name is not non-blank text without control
   * characters
   * @throws {QueueRateLimitUnsupportedError} When `options.limiter` is
   * supplied — the platform has no shared window; bound throughput with
   * concurrency times the instance count
   * @throws {RangeError} When `options.timeoutMs` is not a whole number from
   * 1 to 2147483647, or a timeout is configured but the queue was built
   * without timers
   */
  process<T>(name: string, processor: JobProcessor<T>, options?: ProcessOptions): void {
    checkJobName(name);
    const config = processChecks.object('options', options);
    const concurrency =
      processChecks.number('concurrency', config?.concurrency, { min: 1, integer: true }) ??
      DEFAULT_CONCURRENCY;
    const run = processChecks.required.func('processor', processor);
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
    if (config?.limiter !== undefined) {
      throw new QueueRateLimitUnsupportedError('cloudflare-queues');
    }
    const timeoutMs = config?.timeoutMs;
    if (
      timeoutMs !== undefined &&
      (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)
    ) {
      throw new RangeError(
        'process(): options.timeoutMs must be a whole number of milliseconds from 1 to 2147483647',
      );
    }
    if (timeoutMs !== undefined && this.#timers === undefined) {
      throw new CloudflareUnsupportedError(
        'WorkersQueue: a timeoutMs needs timers, which the queue was built without. ' +
          'Construct it with the `timers` option (CloudflarePlugin passes runtime timers) ' +
          'or drop the timeoutMs.',
      );
    }
    // Checked LAST, so a registration refused above does not consume the name.
    if (this.#processors.has(name)) throw new DuplicateProcessorError(name);
    this.#processors.set(name, {
      processor: run as JobProcessor<unknown>,
      concurrency,
      onFailed: processChecks.func('onFailed', config?.onFailed)?.bind(config),
      onCompleted: processChecks.func('onCompleted', config?.onCompleted)?.bind(config),
      onProgress: processChecks.func('onProgress', config?.onProgress)?.bind(config),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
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

  /** Refuses recurring schedule removal. @since 0.15.0 */
  removeRecurring(_id: string): Promise<boolean> {
    return Promise.reject(
      new CloudflareUnsupportedError(
        'Cloudflare Queues does not support removeRecurring. Use Cron Triggers to manage schedules.',
      ),
    );
  }

  /** Refuses listing recurring schedules. @since 0.15.0 */
  listRecurring(): Promise<readonly RecurringSchedule[]> {
    return Promise.reject(
      new CloudflareUnsupportedError(
        'Cloudflare Queues does not support listRecurring. Use Cron Triggers to manage schedules.',
      ),
    );
  }

  /**
   * Never resolves: Cloudflare Queues keeps no job records (plan M149 D2).
   *
   * @param _name - The job name the job was added under
   * @param _id - The id {@linkcode WorkersQueue.add} returned
   * @returns Never
   * @throws {JobStateUnavailableError} Always
   */
  // eslint-disable-next-line require-await -- IQueue.getJob is async by contract
  async getJob(_name: string, _id: string): Promise<JobStateRecord | null> {
    throw new JobStateUnavailableError('cloudflare-queues');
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
          pending.push(this.#retry(message));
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
    // Plan M149 D1: the attempt's timeout — the job's own `timeoutMs` from the
    // envelope wins over the registration's default. It aborts `job.signal`
    // with a `JobTimeoutError` at the deadline and settles the attempt as
    // failed then, while the processor keeps running until it notices the
    // signal. After the deadline the attempt is INERT: a late resolve or
    // reject runs nothing, and `updateProgress` resolves without notifying.
    // The deadline is built INSIDE the try: a timeout on a queue
    // built without timers must fail through the settle path — retried or
    // dead-lettered — never as a throw that rejects the whole dispatch.
    const effectiveTimeoutMs = envelopeTimeoutMs(envelope) ?? registration.timeoutMs;
    let deadline: AttemptDeadline | undefined;
    let running: Promise<unknown> | undefined;
    let resolved: unknown;
    let job: IJob | undefined;
    try {
      if (effectiveTimeoutMs !== undefined) {
        if (this.#timers === undefined) {
          // A producer in another Worker sent a timeoutMs to a queue that
          // cannot arm a deadline: run WITHOUT the bound, said once.
          this.#warnNoTimers();
        } else {
          // M5: no per-id dedupe here — `AttemptDeadline` warns once per
          // ATTEMPT (the timer fires once and the settle disarms it), so an
          // unbounded per-isolate id set would buy nothing.
          deadline = new AttemptDeadline(
            this.#timers,
            effectiveTimeoutMs,
            envelope.id,
            name,
            (text, meta) => this.#reportQuietly('warn', text, meta),
          );
        }
      }
      const liveDeadline = deadline;
      const attemptJob: IJob = {
        id: envelope.id,
        name,
        data: envelope.data,
        attempts: message.attempts,
        ...(headers === undefined ? {} : { headers }),
        // H1: a job WITHOUT a timeout gets a live signal — `IJob.signal`
        // aborts only at the timeout (or a queue shutdown), and a processor
        // passing it to `fetch` must never see an already-aborted one.
        signal: liveDeadline === undefined ? new AbortController().signal : liveDeadline.signal,
        updateProgress: async (progress: JobProgress): Promise<void> => {
          if (liveDeadline?.inert) return;
          validateProgress(progress);
          await this.#notifyProgress(registration.onProgress, attemptJob, progress);
        },
      };
      job = attemptJob;

      if (liveDeadline === undefined) {
        resolved = await registration.processor(attemptJob);
      } else {
        // The processor's settle is reported to the deadline either way, so a
        // settle after the deadline disarms the late warning, and a late
        // REJECTION is handled here rather than surfacing unhandled. The
        // race's rejection is awaited by the outer try, so the catch below
        // sees it — and that catch (M3) awaits the abandoned processor
        // before the concurrency slot frees.
        running = Promise.resolve().then(() => registration.processor(attemptJob));
        running.then(
          () => liveDeadline.processorSettled(),
          () => liveDeadline.processorSettled(),
        );
        resolved = await liveDeadline.race(running);
      }
    } catch (error: unknown) {
      deadline?.dispose();
      if (message.attempts >= budget) {
        this.#reportQuietly('warn', 'cloudflare-queue: job exhausted its attempts', {
          queue,
          job: name,
          id: envelope.id,
          attempts: message.attempts,
          budget,
          error: failureText(error),
        });
        if (job !== undefined) await this.#notifyFailed(registration, job, error);
        await this.#settleExhausted(registration.deadLetter, queue, message, arrived, error);
        // M3: the concurrency slot of an attempt whose processor ignored the
        // signal stays taken in this process until that processor ends; its
        // retry does not wait, and starts on a free slot.
        await running?.catch(() => undefined);
        return;
      }
      this.#reportQuietly('error', 'cloudflare-queue: processor failed, message retried', {
        queue,
        job: name,
        id: envelope.id,
        attempts: message.attempts,
        error: failureText(error),
      });
      await this.#retry(message);
      await running?.catch(() => undefined);
      return;
    }
    // The processor settled under its own power; the deadline is over.
    deadline?.dispose();

    message.ack();
    // Plan M149 F4: onCompleted runs AFTER the acknowledgement. A callback
    // that throws is logged and swallowed, and never changes the disposition.
    if (registration.onCompleted !== undefined) {
      try {
        await registration.onCompleted(job, resolved);
      } catch (callbackError: unknown) {
        this.#reportQuietly('error', 'cloudflare-queue: onCompleted callback threw', {
          queue,
          job: name,
          id: envelope.id,
          error: failureKind(callbackError),
        });
      }
    }
  }

  /** Runs the registration's `onProgress`, guarded: a throw is logged. */
  async #notifyProgress(
    onProgress: ProcessOptions['onProgress'],
    job: IJob,
    progress: JobProgress,
  ): Promise<void> {
    if (onProgress === undefined) return;
    try {
      await onProgress(job, progress);
    } catch (callbackError: unknown) {
      this.#reportQuietly('error', 'cloudflare-queue: onProgress callback threw', {
        job: job.name,
        id: job.id,
        error: failureKind(callbackError),
      });
    }
  }

  /**
   * A job's attempt budget: `maxRetries`, or the job's own `maxAttempts`
   * (as a whole number of at least 1) when lower. A larger `maxAttempts` is capped (the platform stops first), with
   * one warning per job name.
   */
  #budget(name: string, envelope: JobEnvelope): number {
    const given = envelope.maxAttempts;
    // `add` checks its caller's number, but another producer can send any through
    // structured clone: one that is not finite (NaN would disable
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
        { queue, ...where, attempts: message.attempts, error: failureText(reason) },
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
      await this.#retry(message);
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
  async #retry(message: IQueueMessage): Promise<void> {
    const delay = this.#retryDelay;
    if (delay === undefined) {
      message.retry();
      return;
    }
    let seconds: number;
    try {
      seconds = typeof delay === 'number' ? delay : await delay(message.attempts);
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
   * the platform rejects. A value that is not finite is refused, as
   * `QueueService` refuses it.
   */
  #sendOptions(name: string, delayMs: number | undefined): { readonly delaySeconds?: number } {
    if (delayMs === undefined) return {};
    if (!Number.isFinite(delayMs)) {
      throw new RangeError('add(): options.delayMs must be a finite number of milliseconds');
    }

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

/**
 * Validates one progress value the way `IJob.updateProgress` documents it: a
 * number from 0 to 100, or a JSON object of at most 4 KiB encoded.
 *
 * This is the queue arm's own copy of the bound: plugins may not import one
 * another (AI_GUIDELINES §2.2), and the contract in `common` is the shared
 * definition both copies implement.
 *
 * @param progress - The value the processor passed
 * @throws {RangeError} When the value is out of range, not a plain JSON
 *   object, or larger than 4096 bytes encoded
 */
function validateProgress(progress: JobProgress): void {
  if (typeof progress === 'number') {
    if (!Number.isFinite(progress) || progress < 0 || progress > 100) {
      throw new RangeError('queue job progress must be a number from 0 to 100');
    }
    return;
  }
  if (typeof progress !== 'object' || progress === null || Array.isArray(progress)) {
    throw new RangeError('queue job progress must be a number from 0 to 100 or a JSON object');
  }
  const proto: unknown = Object.getPrototypeOf(progress);
  if (proto !== Object.prototype && proto !== null) {
    throw new RangeError('queue job progress must be a number from 0 to 100 or a JSON object');
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(progress);
  } catch {
    throw new RangeError('queue job progress must be a JSON object of at most 4096 bytes');
  }
  // Bytes when encoded, not UTF-16 code units.
  if (new TextEncoder().encode(encoded).length > 4096) {
    throw new RangeError('queue job progress must be a JSON object of at most 4096 bytes');
  }
}

/**
 * The attempt timeout an envelope carries, when it is one a delivery can
 * honour: a whole number from 1 to 2147483647. Anything else another producer
 * wrote is read as no limit, the same leniency the headers field applies to
 * its observability data.
 */
function envelopeTimeoutMs(envelope: JobEnvelope): number | undefined {
  const value = (envelope as { timeoutMs?: unknown }).timeoutMs;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 2147483647) {
    return undefined;
  }
  return value;
}

/**
 * One attempt's deadline for a Workers delivery — the queue arm's own copy of
 * the deadline contract `queue-plugin`'s `AttemptTimeout` implements, minus
 * the lease this platform does not have: the signal aborts with a
 * `JobTimeoutError` at the deadline, the attempt's result race rejects so the
 * normal retry path settles at once, the attempt goes inert, and one warning
 * per ATTEMPT names a processor still running a full `timeoutMs` after the
 * abort.
 */
class AttemptDeadline {
  readonly #timers: QueueTimers;
  readonly #timeoutMs: number;
  readonly #jobId: string;
  readonly #jobName: string;
  readonly #warn: (message: string, meta?: LogMetadata) => void;
  readonly #controller = new AbortController();
  readonly #deadline: Promise<never> & { reject: (reason?: unknown) => void };
  #deadlineHandle: TimerHandle | undefined;
  #lateHandle: TimerHandle | undefined;
  #elapsed = false;
  #processorSettled = false;
  #lateWarned = false;

  constructor(
    timers: QueueTimers,
    timeoutMs: number,
    jobId: string,
    jobName: string,
    warn: (message: string, meta?: LogMetadata) => void,
  ) {
    this.#timers = timers;
    this.#timeoutMs = timeoutMs;
    this.#jobId = jobId;
    this.#jobName = jobName;
    this.#warn = warn;
    this.signal = this.#controller.signal;
    const deadline = Promise.withResolvers<never>();
    this.#deadline = deadline.promise as Promise<never> & { reject: (reason?: unknown) => void };
    this.#deadline.reject = (reason?: unknown) => deadline.reject(reason);
    this.#deadlineHandle = timers.setTimeout(() => this.#fire(), timeoutMs);
  }

  /** The signal the processor receives as `IJob.signal`. */
  readonly signal: AbortSignal;

  /** Whether the deadline fired — the attempt is inert from here on. */
  get inert(): boolean {
    return this.#elapsed;
  }

  /**
   * Races the processor against the deadline: resolves with its value, or
   * rejects with the deadline's `JobTimeoutError` at the deadline while the
   * processor keeps running.
   *
   * @param running - The processor's promise
   * @returns The processor's value
   */
  race<T>(running: Promise<T>): Promise<T> {
    return Promise.race([running, this.#deadline]);
  }

  /** Marks the processor settled, so the late warning does not fire. */
  processorSettled(): void {
    this.#processorSettled = true;
    if (this.#deadlineHandle !== undefined) {
      this.#timers.clearTimeout(this.#deadlineHandle);
      this.#deadlineHandle = undefined;
    }
    this.#clearLateHandle();
  }

  /** Disarms the deadline timer once the attempt finished on its own. */
  dispose(): void {
    if (this.#deadlineHandle !== undefined) {
      this.#timers.clearTimeout(this.#deadlineHandle);
      this.#deadlineHandle = undefined;
    }
  }

  #fire(): void {
    this.#deadlineHandle = undefined;
    this.#elapsed = true;
    this.#controller.abort(new JobTimeoutError(this.#jobName, this.#timeoutMs));
    this.#deadline.reject(new JobTimeoutError(this.#jobName, this.#timeoutMs));
    if (this.#processorSettled) return;
    this.#lateHandle = this.#timers.setTimeout(() => {
      this.#lateHandle = undefined;
      if (this.#processorSettled || this.#lateWarned) return;
      this.#lateWarned = true;
      this.#warn('cloudflare-queue: processor still running after its timeout elapsed', {
        job: this.#jobName,
        id: this.#jobId,
        timeoutMs: this.#timeoutMs,
      });
    }, this.#timeoutMs);
  }

  #clearLateHandle(): void {
    if (this.#lateHandle !== undefined) {
      this.#timers.clearTimeout(this.#lateHandle);
      this.#lateHandle = undefined;
    }
  }
}

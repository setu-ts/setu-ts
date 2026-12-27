/**
 * SQS queue adapter implementation.
 *
 * Implements the internal {@linkcode QueueAdapter} seam over AWS SQS, selected
 * via `QueuePlugin({ adapter: 'sqs', sqs: { queues: { ... } } })` and wrapped
 * by {@linkcode QueueService}. Uses per-name queue URLs (`queues` config maps
 * job name → queue URL), receipt-handle bookkeeping,
 * `ApproximateReceiveCount` as the attempt ladder, visibility-timeout backoff,
 * and dead-letter ordering.
 *
 * @module
 */

import type { IRuntimeServices } from '@setu-ts/common';
import {
  BackendOutcomeUnknownError,
  JobPriorityUnsupportedError,
  OptionalDependencyUnavailableError,
  resolveProbeTiming,
  withDeadline,
} from '@setu-ts/common';
import type { ReserveOptions } from './queue-adapter.ts';
import { checks } from '../options.ts';
import { checkAwsClientOptions, resolveSqsRequestTimeout, toSqsFault } from './sqs-faults.ts';
import { decodeSqsEnvelope, encodeSqsEnvelope } from './sqs-envelope.ts';
import { assertSqsLayout, withoutUserinfo } from './sqs-layout.ts';
import { SqsRedrive } from './sqs-redrive.ts';
import type { ISqsRedriveTarget } from './sqs-redrive.ts';
import type { QueueAdapter } from './queue-adapter.ts';
import type { StoredJob, StoredRecurring } from '../interfaces/index.ts';
import {
  QueueBackendUnavailableError,
  StaleClaimError,
  SqsDelayTooLongError,
  SqsDeadLetterTargetMissingError,
  SqsQueueNotConfiguredError,
} from '../errors.ts';

/** SQS maximum DelaySeconds (900 s). */
const SQS_MAX_DELAY_SECONDS = 900;

/** SQS maximum MaxNumberOfMessages per ReceiveMessage. */
const SQS_MAX_RECEIVE = 10;

/** Default visibility timeout in seconds. */
const DEFAULT_VISIBILITY_TIMEOUT = 30;
const SQS_PROBE_CALL_TIMEOUT_MS = 1500;
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Attempts a job had spent before this message was sent, on a job a shutdown
 * returned. SQS counts receives and cannot take one back, so the job is sent
 * again and this carries the count over. Not `setu-attempts`, which dead-letter
 * forwards write: a job moved back from a dead-letter queue has its full budget.
 */
const SPENT_ATTEMPTS_ATTRIBUTE = 'setu-spent-attempts';
const MAX_SPENT_ATTEMPTS = 1000;

/**
 * Bounds each call `disconnect()` waits for when `requestTimeoutMs` is 0: the
 * return of an unspent job and the retirement of an unreadable message.
 */
const SHUTDOWN_CALL_TIMEOUT_MS = 10_000;

/** Waits before each repeat of a redrive-policy read that failed; the last one repeats. */
const POLICY_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 5000, 10_000, 30_000];

/** Internal SDK probe lane: ordinary attribute reads keep the application's retry policy. */
const probeReaders = new WeakMap<ISqsTransport, NonNullable<ISqsTransport['getQueueAttributes']>>();

/**
 * Declares the constructors used from the real AWS SQS SDK v3.
 */
export interface SqsSdkModule {
  SQSClient: new (config: {
    region?: string | undefined;
    credentials?: unknown;
    endpoint?: string | undefined;
    maxAttempts?: number;
  }) => {
    send(command: unknown, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
    destroy(): Promise<void>;
  };
  SendMessageCommand: new (input: Record<string, unknown>) => unknown;
  ReceiveMessageCommand: new (input: Record<string, unknown>) => unknown;
  DeleteMessageCommand: new (input: Record<string, unknown>) => unknown;
  ChangeMessageVisibilityCommand: new (input: Record<string, unknown>) => unknown;
  /**
   * Reads source redrive policy.
   * @param input - SDK command input
   * @returns The SDK command
   * @throws Never
   * @since 0.14.0
   */
  GetQueueAttributesCommand: new (input: Record<string, unknown>) => unknown;
  /**
   * Resolves a policy ARN target.
   * @param input - SDK command input
   * @returns The SDK command
   * @throws Never
   * @since 0.14.0
   */
  GetQueueUrlCommand: new (input: Record<string, unknown>) => unknown;
}

/** A message received from SQS with its receipt handle. */
export interface SqsReceivedMessage {
  /** Stable source SQS id, used in dead-letter attributes and warnings. @since 0.14.0 */
  messageId?: string;
  /** The message body (JSON string). */
  body: string;
  /** Receipt handle for settle operations. */
  receiptHandle: string;
  /** Approximate receive count (system attribute). May be undefined if the attribute is not requested. */
  approximateReceiveCount: string | undefined;
  /**
   * The message's `setu-spent-attempts` attribute, by name: `{}` when the
   * message carries none. Leave it out when the transport does not read message
   * attributes; a job a shutdown interrupts then spends its attempt.
   * @since 0.15.0
   */
  messageAttributes?: Readonly<Record<string, string>>;
}

/**
 * Domain port for SQS operations. The adapter depends on this, not the SDK.
 */
export interface ISqsTransport {
  /**
   * Sends a body with optional dead-letter metadata.
   * @param queueUrl - Destination URL
   * @param body - Body bytes as a string
   * @param delaySeconds - Delivery delay
   * @param attributes - SQS message attributes; producer attributes are not copied
   * @returns Resolves after sending
   * @throws {Error} On transport rejection
   * @since 0.14.0
   */
  send(
    queueUrl: string,
    body: string,
    delaySeconds?: number,
    attributes?: Readonly<Record<string, { DataType: 'String' | 'Number'; StringValue: string }>>,
    options?: { abortSignal?: AbortSignal },
  ): Promise<void>;
  /**
   * Reads named queue attributes.
   * @param queueUrl - Source URL
   * @param names - Attribute names
   * @returns Present attributes
   * @throws {Error} On transport rejection
   * @since 0.14.0
   */
  getQueueAttributes?(
    queueUrl: string,
    names: readonly string[],
    options?: { abortSignal?: AbortSignal },
  ): Promise<Readonly<Record<string, string>>>;
  /**
   * Resolves a dead-letter queue in its owner's account.
   * @param queueName - Queue name from the policy ARN
   * @param ownerAccountId - Account from the policy ARN
   * @returns Queue URL
   * @throws {Error} On transport rejection
   * @since 0.14.0
   */
  getQueueUrl?(
    queueName: string,
    ownerAccountId: string,
    options?: { abortSignal?: AbortSignal },
  ): Promise<string>;
  /** Receive messages from a queue. */
  receive(
    queueUrl: string,
    max: number,
    visibilitySeconds: number,
    waitTimeSeconds?: number,
    options?: { abortSignal?: AbortSignal },
  ): Promise<readonly SqsReceivedMessage[]>;
  /** Delete a message (ack). */
  delete(
    queueUrl: string,
    receiptHandle: string,
    options?: { abortSignal?: AbortSignal },
  ): Promise<void>;
  /** Change visibility timeout (requeue). */
  changeVisibility(
    queueUrl: string,
    receiptHandle: string,
    seconds: number,
    options?: { abortSignal?: AbortSignal },
  ): Promise<void>;
  /**
   * Optional custom reachability probe. SqsQueue probes configured queue URLs
   * through getQueueAttributes when available (including the SDK path). A minimal fake still
   * type-checks; a transport that omits it is *unknown*, not `false`.
   *
   * @returns `true` when the queue is reachable
   * @since 0.1.0
   */
  isHealthy?(): Promise<boolean>;
  /** Close the client. */
  close(): Promise<void>;
}

/**
 * Options for SQS queue adapter.
 */
export interface SqsQueueOptions {
  /**
   * Whole-call bound in ms, default 15000; 0 disables it. Redrive reads stay
   * finite, and at 0 each call that `disconnect()` waits for (returning a job a
   * shutdown stopped, retiring an unreadable message) keeps a 10 second bound.
   * @since 0.14.0
   */
  requestTimeoutMs?: number;
  /** SQS long poll duration, integer 0–20, default 20. @since 0.14.0 */
  waitTimeSeconds?: number;
  /**
   * Job name → queue URL mapping. Each name needs a standard queue of its own:
   * a URL used twice, or a FIFO queue, throws at construction.
   */
  queues: Record<string, string>;
  /**
   * Consumed name → target URL, or false to discard exhausted work. A URL wins
   * over the queue policy; false bypasses policy reads and budget clamps.
   * @since 0.14.0
   */
  deadLetterQueues?: Record<string, string | false>;
  /** Visibility timeout in seconds for claims (default 30). */
  visibilityTimeoutSeconds?: number;
  /** AWS region (for lazy SDK load). */
  region?: string;
  /** AWS credentials (for lazy SDK load). */
  credentials?: unknown;
  /** Custom endpoint URL (for ElasticMQ / local testing). */
  endpoint?: string;
  /** Injected transport (bypasses lazy SDK load). */
  client?: ISqsTransport;
}

/**
 * Lazy-load the AWS SQS SDK v3.
 */
export async function loadSqsModule(): Promise<SqsSdkModule> {
  try {
    return (await import('@aws-sdk/client-sqs')) as unknown as SqsSdkModule;
  } catch (error) {
    throw new OptionalDependencyUnavailableError('@aws-sdk/client-sqs', {
      requiredBy: '@setu-ts/queue-plugin',
      cause: error,
    });
  }
}

/**
 * Adapts the real AWS SQS SDK v3 module to the domain port. The SDK never
 * receives a user name or password written in a queue URL, which it can print.
 *
 * @param mod - The loaded SDK module
 * @param options - Client constructor options
 * @returns A domain-shaped transport
 */
export function adaptSqsModule(
  mod: SqsSdkModule,
  options: { region?: string | undefined; credentials?: unknown; endpoint?: string | undefined },
): ISqsTransport {
  const clientConfig: Record<string, unknown> = {};
  if (options.region !== undefined) clientConfig.region = options.region;
  if (options.credentials !== undefined) clientConfig.credentials = options.credentials;
  if (options.endpoint !== undefined) clientConfig.endpoint = options.endpoint;
  const client = new mod.SQSClient(clientConfig);
  const probeClient = new mod.SQSClient({ ...clientConfig, maxAttempts: 1 });

  const transport: ISqsTransport = {
    send: async (queueUrl, body, delaySeconds, attributes, callOptions): Promise<void> => {
      const input: Record<string, unknown> = {
        QueueUrl: withoutUserinfo(queueUrl),
        MessageBody: body,
      };
      if (delaySeconds !== undefined) {
        input.DelaySeconds = delaySeconds;
      }
      if (attributes !== undefined) input.MessageAttributes = attributes;
      await client.send(new mod.SendMessageCommand(input), callOptions);
    },
    receive: async (
      queueUrl: string,
      max: number,
      visibilitySeconds: number,
      waitTimeSeconds?: number,
      callOptions?: { abortSignal?: AbortSignal },
    ): Promise<readonly SqsReceivedMessage[]> => {
      const result = await client.send(
        new mod.ReceiveMessageCommand({
          QueueUrl: withoutUserinfo(queueUrl),
          MaxNumberOfMessages: max,
          VisibilityTimeout: visibilitySeconds,
          ...(waitTimeSeconds === undefined ? {} : { WaitTimeSeconds: waitTimeSeconds }),
          MessageAttributeNames: [SPENT_ATTEMPTS_ATTRIBUTE],
          MessageSystemAttributeNames: ['ApproximateReceiveCount'],
        }),
        callOptions,
      );

      const messages = (result as { Messages?: unknown[] }).Messages ?? [];
      return messages.map((m: unknown) => {
        const msg = m as {
          Body?: string;
          MessageId?: string;
          ReceiptHandle?: string;
          MessageAttributes?: Record<string, { StringValue?: string }>;
          MD5OfMessageBody?: string;
          Attributes?: Record<string, string>;
        };
        return {
          ...(msg.MessageId === undefined ? {} : { messageId: msg.MessageId }),
          body: msg.Body ?? '',
          receiptHandle: msg.ReceiptHandle ?? '',
          approximateReceiveCount: msg.Attributes?.ApproximateReceiveCount,
          messageAttributes: stringAttributes(msg.MessageAttributes),
        };
      });
    },
    delete: async (
      queueUrl: string,
      receiptHandle: string,
      callOptions?: { abortSignal?: AbortSignal },
    ): Promise<void> => {
      await client.send(
        new mod.DeleteMessageCommand({
          QueueUrl: withoutUserinfo(queueUrl),
          ReceiptHandle: receiptHandle,
        }),
        callOptions,
      );
    },
    changeVisibility: async (
      queueUrl: string,
      receiptHandle: string,
      seconds: number,
      callOptions?: { abortSignal?: AbortSignal },
    ): Promise<void> => {
      await client.send(
        new mod.ChangeMessageVisibilityCommand({
          QueueUrl: withoutUserinfo(queueUrl),
          ReceiptHandle: receiptHandle,
          VisibilityTimeout: seconds,
        }),
        callOptions,
      );
    },
    getQueueAttributes: async (queueUrl, names, callOptions) => {
      const result = await client.send(
        new mod.GetQueueAttributesCommand({
          QueueUrl: withoutUserinfo(queueUrl),
          AttributeNames: names,
        }),
        callOptions,
      );
      return (result as { Attributes?: Record<string, string> }).Attributes ?? {};
    },
    getQueueUrl: async (queueName, ownerAccountId, callOptions) => {
      const result = await client.send(
        new mod.GetQueueUrlCommand({
          QueueName: queueName,
          QueueOwnerAWSAccountId: ownerAccountId,
        }),
        callOptions,
      );
      const url = (result as { QueueUrl?: string }).QueueUrl;
      if (!url) throw new Error('SQS GetQueueUrl returned no QueueUrl');
      return url;
    },
    close: async () => {
      await client.destroy();
      await probeClient.destroy();
    },
  };
  probeReaders.set(transport, async (queueUrl, names, callOptions) => {
    const result = await probeClient.send(
      new mod.GetQueueAttributesCommand({
        QueueUrl: withoutUserinfo(queueUrl),
        AttributeNames: names,
      }),
      callOptions,
    );
    return (result as { Attributes?: Record<string, string> }).Attributes ?? {};
  });
  return transport;
}

/**
 * Checks and completes the SQS options, for `QueuePlugin` and for `SqsQueue`
 * itself. The queue maps are copies.
 *
 * @param options - The options as given
 * @returns The queue maps and the three times, with their defaults
 * @throws {TypeError} When an option has the wrong type, or a name has no queue URL
 * @throws {RangeError} When a time is out of its range, two names share a queue
 *   URL, or a queue is a FIFO queue
 * @internal
 */
export function resolveSqsQueueOptions(options: SqsQueueOptions): {
  readonly requestTimeoutMs: number;
  readonly waitTimeSeconds: number;
  readonly visibilityTimeoutSeconds: number;
  readonly queues: Readonly<Record<string, string>>;
  readonly deadLetterQueues: Readonly<Record<string, string | false>>;
} {
  checks.required.object('sqs', options);
  const requestTimeoutMs = resolveSqsRequestTimeout(options.requestTimeoutMs);
  const { waitTimeSeconds = 20, visibilityTimeoutSeconds = DEFAULT_VISIBILITY_TIMEOUT } = options;
  if (!Number.isInteger(waitTimeSeconds) || waitTimeSeconds < 0 || waitTimeSeconds > 20)
    throw new RangeError('waitTimeSeconds must be an integer from 0 to 20');
  const queues = checks.required.record('sqs.queues', options.queues);
  const deadLetterQueues = checks.record('sqs.deadLetterQueues', options.deadLetterQueues) ?? {};
  assertSqsLayout(queues, deadLetterQueues);
  if (
    !Number.isInteger(visibilityTimeoutSeconds) ||
    visibilityTimeoutSeconds < 1 ||
    visibilityTimeoutSeconds > 43_200
  ) {
    throw new RangeError('visibilityTimeoutSeconds must be an integer from 1 to 43200');
  }
  checkAwsClientOptions('sqs.', options, [
    'send',
    'receive',
    'delete',
    'changeVisibility',
    'close',
  ]);
  return { requestTimeoutMs, waitTimeSeconds, visibilityTimeoutSeconds, queues, deadLetterQueues };
}

/** Per-delivery receipt state, fenced against replacement while I/O is pending. */
interface ReceiptEntry {
  readonly name: string;
  readonly receiptHandle: string;
  readonly claimExpiresAtMs: number;
  readonly receivedAtMs: number;
  readonly body: string;
  readonly claimToken: string;
  readonly attempts: number;
  readonly messageId: string;
  /** Identifies the message across its deliveries. */
  readonly messageKey: string;
  /** Whether the transport reports message attributes, so a resend's count is read back. */
  readonly readsAttributes: boolean;
  /** Shared by renewed snapshots of this delivery, never by a redelivery. */
  readonly activity: {
    /** Owns the entire settle, including preparation and forwarding. */
    settlementInProgress: boolean;
    /** Fences renewal only around the final receipt operation. */
    settling: boolean;
    renewal: Promise<boolean> | undefined;
  };
}

/** Stops claim renewal for the final receipt operation; see `#settle`. */
type SettleFence = (recheck?: boolean, renewalMs?: number) => Promise<boolean>;

/** Runs a log call; a logger that throws must not fail queue work. */
function writeLine(write: () => void): void {
  try {
    write();
  } catch {
    // Nothing to tell it to.
  }
}

/**
 * SQS queue adapter.
 *
 * @since 0.1.0
 */
export class SqsQueue implements QueueAdapter {
  #runtime: IRuntimeServices;
  #queues: Readonly<Record<string, string>>;
  #deadLetterQueues: Readonly<Record<string, string | false>>;
  #visibilityTimeoutSeconds: number;
  #region: string | undefined;
  #credentials: unknown;
  #endpoint: string | undefined;
  #injectedClient: ISqsTransport | undefined;
  #transport: ISqsTransport | null = null;
  #ready = false;
  readonly #requestTimeoutMs: number;
  readonly #waitTimeSeconds: number;
  readonly #receives = new Set<AbortController>();
  /** Set by `abortReserves()` when a drain starts; cleared by `connect()`. */
  #reservesAborted = false;
  /**
   * Probes every distinct configured queue URL when getQueueAttributes exists;
   * otherwise delegates to an injected isHealthy or stays absent (unknown).
   *
   * @param probeTimeoutMs - Outer health deadline, default 2000; each request
   * gets min(1500, floor(0.75 times this bound)). A zero call budget reads down.
   * @since 0.1.0
   */
  isHealthy?: (probeTimeoutMs?: number) => Promise<boolean>;
  /** Live claims, one per delivery: two messages can carry one job id. */
  readonly #receipts = new Map<string, ReceiptEntry>();
  /** The current claim of each message, so a redelivery replaces the older one. */
  readonly #currentClaims = new Map<string, string>();
  #recurring: Map<string, StoredRecurring>;
  #logger: { error: (msg: string) => void; warn: (msg: string) => void } | undefined;
  #defaultMaxAttempts: number;
  #redrive = new SqsRedrive();
  #preparations = new Map<string, Promise<ISqsRedriveTarget>>();
  #connection = 0;
  readonly #retirements = new Set<Promise<void>>();
  /** Jobs being returned unspent, awaited by `disconnect()` before the transport closes. */
  readonly #unspentReturns = new Set<Promise<void>>();
  /** Names whose redrive policy is still unread, and when to read it again. */
  readonly #unreadPolicies = new Map<string, { failures: number; retryAt: number }>();
  #targets = new Map<string, ISqsRedriveTarget>();
  #clampWarned = new Set<string>();
  /**
   * No shared state to hold a global rate window, so `QueueService.process`
   * refuses a `ProcessOptions.limiter` with a `QueueRateLimitUnsupportedError`
   * (plan M149 D5).
   *
   * @since 0.14.0
   */
  readonly supportsRateLimit = false;
  /**
   * Per-receipt renewal, driven and cleared by QueueService.
   * @since 0.14.0
   */
  readonly claimRenewal: {
    /** Renewal cadence in milliseconds, one third of visibility. @since 0.14.0 */
    readonly intervalMs: number;
    /**
     * Extends the current, unexpired receipt, including during dead-letter
     * preparation and forwarding. A valid fenced receipt succeeds without I/O
     * during its final delete or visibility change; an expired one returns false.
     * @param name - Job name
     * @param id - Job id
     * @param claimToken - Delivery fence
     * @returns True after extension or while a valid final receipt operation is fenced
     * @throws Never
     * @since 0.14.0
     */
    extend(name: string, id: string, claimToken: string): Promise<boolean>;
  };

  /**
   * @param runtime - Clock, timers and delivery token generator
   * @param options - Queue URLs and SQS connection options
   * @param logger - Optional sink; warnings fall back to error when warn is absent
   * @param defaults - Consumer attempt default for externally published work (default 3)
   * @returns The queue adapter
   * @throws {TypeError} When an option has the wrong type, or a name has no queue URL
   * @throws {RangeError} For an invalid visibilityTimeoutSeconds or maxAttempts default, two
   *   names with one queue URL, or a FIFO queue
   * @since 0.14.0
   */

  constructor(
    runtime: IRuntimeServices,
    options: SqsQueueOptions,
    logger?: { error: (msg: string) => void; warn?: (msg: string) => void },
    defaults?: { maxAttempts?: number },
  ) {
    this.#runtime = runtime;
    const resolved = resolveSqsQueueOptions(options);
    this.#requestTimeoutMs = resolved.requestTimeoutMs;
    this.#waitTimeSeconds = resolved.waitTimeSeconds;
    this.#queues = resolved.queues;
    this.#deadLetterQueues = resolved.deadLetterQueues;
    this.#visibilityTimeoutSeconds = resolved.visibilityTimeoutSeconds;
    this.#defaultMaxAttempts = defaults?.maxAttempts ?? 3;
    if (!Number.isInteger(this.#defaultMaxAttempts) || this.#defaultMaxAttempts < 1) {
      throw new RangeError('maxAttempts must be a positive integer');
    }
    this.claimRenewal = {
      intervalMs: Math.floor((this.#visibilityTimeoutSeconds * 1000) / 3),
      extend: (name, id, token) => this.#extend(name, id, token),
    };
    this.#region = options.region;
    this.#credentials = options.credentials;
    this.#endpoint = options.endpoint;
    this.#injectedClient = options.client;
    this.#recurring = new Map();
    this.#logger =
      logger === undefined
        ? undefined
        : {
            error: (message) => writeLine(() => logger.error(message)),
            warn: (message) => writeLine(() => (logger.warn ?? logger.error).call(logger, message)),
          };
  }

  /** Get the queue URL for a job name, or throw if unconfigured. */
  #getQueueUrl(name: string): string {
    const url = Object.hasOwn(this.#queues, name) ? this.#queues[name] : undefined;
    if (url === undefined) {
      throw new SqsQueueNotConfiguredError(name, Object.keys(this.#queues) as string[]);
    }
    return url;
  }

  async connect(): Promise<void> {
    this.#reservesAborted = false;
    if (this.#ready) return;

    if (this.#runtime.platform() === 'cloudflare-workers') {
      throw new QueueBackendUnavailableError('SQS', '@aws-sdk/client-sqs');
    }

    if (this.#injectedClient !== undefined) {
      this.#transport = this.#injectedClient;
    } else {
      const mod = await loadSqsModule();
      this.#transport = adaptSqsModule(mod, {
        region: this.#region,
        credentials: this.#credentials,
        endpoint: this.#endpoint,
      });
    }

    this.#connection++;
    this.#redrive = new SqsRedrive();
    this.#ready = true;
    this.#installProbe();
    if (this.#waitTimeSeconds > 0 && Object.keys(this.#queues).length >= 50)
      this.#logger?.warn(
        'SQS long polling at 50 or more configured names can exhaust the SDK default 50 HTTP sockets; sends may wait behind receives',
      );
  }

  /**
   * M70c: installs `isHealthy` from the transport's optional member when
   * present; leaves it absent (unknown) otherwise.
   */
  #installProbe(): void {
    const transport = this.#transport;
    if (transport !== null && transport.getQueueAttributes !== undefined) {
      const read = probeReaders.get(transport) ?? transport.getQueueAttributes.bind(transport);
      this.isHealthy = async (probeTimeoutMs = 2000): Promise<boolean> => {
        const timeoutMs = Math.min(SQS_PROBE_CALL_TIMEOUT_MS, Math.floor(0.75 * probeTimeoutMs));
        // At the minimum outer budget (1 ms), rounding leaves no call budget.
        // Report down immediately; withDeadline(0) would disable the bound.
        if (timeoutMs === 0) return false;
        const outcomes = await Promise.all(
          [...new Set(Object.values(this.#queues))].map(async (url) => {
            try {
              await withDeadline((abortSignal) => read(url, ['QueueArn'], { abortSignal }), {
                timeoutMs,
                onTimeout: () => new Error('SQS probe timed out'),
                timing: resolveProbeTiming(this.#runtime),
              });
              return true;
            } catch (error) {
              const value = error as {
                name?: string;
                $metadata?: { httpStatusCode?: number };
              } | null;
              const status = value?.$metadata?.httpStatusCode;
              return (
                typeof status === 'number' &&
                status < 500 &&
                !['QueueDoesNotExist', 'AWS.SimpleQueueService.NonExistentQueue'].includes(
                  value?.name ?? '',
                )
              );
            }
          }),
        );
        return outcomes.every(Boolean);
      };
    } else if (transport !== null && typeof transport.isHealthy === 'function') {
      const probe = transport.isHealthy;
      this.isHealthy = (): Promise<boolean> => probe.call(transport);
    } else {
      delete this.isHealthy;
    }
  }

  /**
   * Aborts every in-flight long poll and answers later reserves with no jobs
   * until the next `connect()`, so a stopping consumer does not wait out an
   * idle `waitTimeSeconds`. An abort cannot recall a message SQS is already
   * handing over: it becomes visible again after the visibility timeout, and
   * the receive counts, as on `disconnect()`. `QueueService` calls it when its
   * shutdown drain starts; an application has no reason to call it.
   *
   * @since 0.14.0
   */
  abortReserves(): void {
    this.#reservesAborted = true;
    for (const controller of this.#receives) controller.abort(new Error('SqsQueue is draining'));
  }

  async disconnect(): Promise<void> {
    this.#connection++;
    this.#ready = false;
    for (const controller of this.#receives)
      controller.abort(new Error('SqsQueue is disconnecting'));
    this.#redrive.close();
    await Promise.allSettled(this.#preparations.values());
    await Promise.allSettled(this.#retirements);
    while (this.#unspentReturns.size > 0) await Promise.allSettled(this.#unspentReturns);
    this.#preparations.clear();
    this.#unreadPolicies.clear();
    this.#targets.clear();
    this.#clampWarned.clear();
    if (this.#transport) {
      await this.#transport.close();
      this.#transport = null;
    }
    this.#receipts.clear();
    this.#currentClaims.clear();
    this.#ready = false;
    delete this.isHealthy;
  }

  isReady(): boolean {
    return this.#ready;
  }

  async enqueue<T>(job: StoredJob<T>): Promise<void> {
    if (!this.#transport) throw new Error('SqsQueue is not connected');

    // SQS has no message priority; AWS's advice is one queue name per
    // priority, so a priority above 0 is refused rather than silently dropped
    // (plan M149 D4).
    if ((job.priority ?? 0) > 0) {
      throw new JobPriorityUnsupportedError('sqs');
    }

    const queueUrl = this.#getQueueUrl(job.name);

    // Calculate delay seconds from availableAtMs
    let delaySeconds: number | undefined;
    if (job.availableAtMs > 0) {
      const now = this.#runtime.now();
      const delayMs = Math.max(0, job.availableAtMs - now);
      delaySeconds = Math.ceil(delayMs / 1000);

      if (delaySeconds > SQS_MAX_DELAY_SECONDS) {
        throw new SqsDelayTooLongError(delayMs);
      }
    }

    const body = encodeSqsEnvelope({
      id: job.id,
      name: job.name,
      data: job.data,
      maxAttempts: job.maxAttempts,
      ...(job.timeoutMs === undefined ? {} : { timeoutMs: job.timeoutMs }),
      ...(job.headers === undefined ? {} : { headers: job.headers }),
    });

    const transport = this.#transport;
    await this.#call('send', (abortSignal) =>
      transport.send(queueUrl, body, delaySeconds, undefined, { abortSignal }),
    );
  }

  /**
   * Coalesces preparation of one consumed name. Successful targets and definite
   * refusals are retained; transient attribute or URL failures can be retried.
   * @param name - Consumed job name
   * @returns Resolves after a target is proved
   * @throws {SqsDeadLetterTargetMissingError} If no target is available
   * @throws {Error} If disconnected or the name is not configured
   * @since 0.14.0
   */
  async prepareConsumer(name: string): Promise<void> {
    if (!this.#ready || !this.#transport) throw new Error('SqsQueue is not connected');
    let preparation = this.#preparations.get(name);
    if (!preparation) {
      const transport = this.#transport;
      const connection = this.#connection;
      preparation = this.#redrive
        .resolve(
          this.#runtime,
          transport,
          name,
          this.#getQueueUrl(name),
          Object.hasOwn(this.#deadLetterQueues, name) ? this.#deadLetterQueues[name] : undefined,
          (message) => this.#logger?.warn(message),
          this.#requestTimeoutMs,
        )
        .then((target) => {
          if (!this.#ready || this.#connection !== connection)
            throw new Error('SqsQueue is not connected');
          this.#targets.set(name, target);
          if (target.policyUnread === true) this.#schedulePolicyRead(name, 0);
          return target;
        });
      this.#preparations.set(name, preparation);
      const pending = preparation;
      void pending.catch((error: unknown) => {
        if (
          error instanceof SqsDeadLetterTargetMissingError &&
          (error.reason === 'attributes-unavailable' || error.reason === 'target-unresolvable') &&
          this.#preparations.get(name) === pending
        )
          this.#preparations.delete(name);
      });
    }
    await preparation;
  }

  async reserve<T>(
    name: string,
    limit: number,
    nowMs: number,
    _options?: ReserveOptions,
  ): Promise<readonly StoredJob<T>[]> {
    if (!this.#transport) throw new Error('SqsQueue is not connected');
    const connection = this.#connection;
    await this.prepareConsumer(name);
    const transport = this.#transport;
    if (!this.#ready || !transport || this.#connection !== connection)
      throw new Error('SqsQueue is not connected');
    this.#rereadPolicy(name, transport);
    const queueUrl = this.#getQueueUrl(name);
    // A drain has started: open no new long poll.
    if (this.#reservesAborted) return [];
    const receivedAtMs = this.#runtime.now();
    const controller = new AbortController();
    this.#receives.add(controller);
    let messages: readonly SqsReceivedMessage[];
    try {
      messages = await this.#call(
        'receive',
        (abortSignal) => {
          const signal = AbortSignal.any([abortSignal, controller.signal]);
          return transport.receive(
            queueUrl,
            Math.min(limit, SQS_MAX_RECEIVE),
            this.#visibilityTimeoutSeconds,
            this.#waitTimeSeconds,
            { abortSignal: signal },
          );
        },
        this.#requestTimeoutMs === 0
          ? 0
          : Math.min(MAX_TIMER_MS, this.#waitTimeSeconds * 1000 + this.#requestTimeoutMs),
      );
    } finally {
      this.#receives.delete(controller);
    }
    if (!this.#ready || this.#connection !== connection)
      throw new Error('SqsQueue is not connected');
    // Read after the receive: a policy read may have ended while it waited.
    const target = this.#targets.get(name)!;
    // Waiting for a long poll is not time spent handling its returned delivery.
    // Keep the request start only for the conservative twelve-hour ceiling.
    const claimExpiresAtMs = this.#runtime.now() + this.#visibilityTimeoutSeconds * 1000;
    const jobs: StoredJob<T>[] = [];
    for (const msg of messages) {
      if (!msg.receiptHandle) {
        this.#logger?.error('SQS message with no ReceiptHandle skipped on reserve');
        continue;
      }
      const decoded = decodeSqsEnvelope(msg.body, name);
      const receives =
        msg.approximateReceiveCount === undefined ? 1 : Number(msg.approximateReceiveCount);
      const validCount = Number.isInteger(receives) && receives >= 1;
      const attempts = receives + spentAttempts(msg.messageAttributes);
      if (!decoded.ok || !validCount) {
        const reason = !decoded.ok ? decoded.reason : 'invalid ApproximateReceiveCount';
        const retirement = this.#retireUnreadable(name, msg, validCount ? attempts : 0, reason);
        this.#retirements.add(retirement);
        void retirement.finally(() => this.#retirements.delete(retirement));
        continue;
      }
      const envelope = decoded.envelope;
      const headers = readStringMap(envelope.headers);
      if (envelope.headers !== undefined && headers === undefined) {
        this.#logger?.error(
          `SQS reserve: malformed headers dropped on "${name}" job ${logId(envelope.id)} — job runs untraced`,
        );
      }
      let maxAttempts = envelope.maxAttempts ?? this.#defaultMaxAttempts;
      if (target.maxReceiveCount !== undefined) {
        const budget = Math.max(1, Math.min(maxAttempts, target.maxReceiveCount - 1));
        if (
          (budget < maxAttempts || target.maxReceiveCount === 1) &&
          !this.#clampWarned.has(name)
        ) {
          this.#clampWarned.add(name);
          this.#logger?.warn(
            `SQS "${name}": maxAttempts=${maxAttempts}, maxReceiveCount=${target.maxReceiveCount}, effective budget=${budget}; recommend maxReceiveCount = maxAttempts + 1` +
              (target.maxReceiveCount === 1
                ? '; a worker dying on this attempt leaves native redrive without onFailed'
                : ''),
          );
        }
        maxAttempts = budget;
      }
      const claimToken = this.#runtime.uuid();
      this.#hold(envelope.id, {
        name,
        receiptHandle: msg.receiptHandle,
        receivedAtMs,
        claimExpiresAtMs,
        body: msg.body,
        claimToken,
        attempts,
        messageId: msg.messageId ?? 'unknown',
        // A transport that gives no message id leaves the job id to go by.
        messageKey: JSON.stringify([
          name,
          msg.messageId === undefined,
          msg.messageId ?? envelope.id,
        ]),
        readsAttributes: msg.messageAttributes !== undefined,
        activity: { settlementInProgress: false, settling: false, renewal: undefined },
      });
      jobs.push({
        id: envelope.id,
        name,
        data: envelope.data as T,
        attempts,
        maxAttempts,
        availableAtMs: nowMs,
        claimToken,
        ...(envelope.timeoutMs === undefined ? {} : { timeoutMs: envelope.timeoutMs }),
        ...(headers === undefined ? {} : { headers }),
      });
    }
    // A bounded retirement enters its transport in a microtask; let that entry
    // run before exposing claims, then recheck the connection generation.
    await Promise.resolve();
    if (!this.#ready || this.#connection !== connection)
      throw new Error('SqsQueue is not connected');
    return jobs;
  }

  ack(name: string, id: string, claimToken: string): Promise<void> {
    return this.#settle(name, id, claimToken, async (entry, fence, transport) => {
      await fence();
      await this.#call('delete', (abortSignal) =>
        transport.delete(this.#getQueueUrl(name), entry.receiptHandle, { abortSignal }),
      );
    });
  }

  /**
   * Makes a delivery available again. When `attempts` is not above the
   * delivery's own count (a shutdown ended the attempt), the job is sent again
   * with the attempts it had spent and the original is deleted, because SQS has
   * already counted this receive.
   */
  requeue(
    name: string,
    id: string,
    availableAtMs: number,
    attempts: number,
    claimToken: string,
  ): Promise<void> {
    let unspent = false;
    const settled = this.#settle(name, id, claimToken, async (entry, fence, transport) => {
      unspent = attempts <= entry.attempts;
      // A disconnect waits for an unspent return, so every call of it is bounded.
      const timeoutMs = this.#requestTimeoutMs || (unspent ? SHUTDOWN_CALL_TIMEOUT_MS : 0);
      if (
        unspent &&
        (await this.#returnUnspent(name, id, availableAtMs, entry, fence, transport, timeoutMs))
      )
        return;
      // The connection may be closing by now; only the claim decides here.
      if (!(await fence(!unspent, timeoutMs))) throw new StaleClaimError();
      const seconds = Math.ceil(Math.max(0, availableAtMs - this.#runtime.now()) / 1000);
      const remaining = this.#remainingVisibility(entry);
      if (remaining >= 1)
        await this.#call(
          'change visibility',
          (abortSignal) =>
            transport.changeVisibility(
              this.#getQueueUrl(name),
              entry.receiptHandle,
              Math.min(seconds, remaining),
              { abortSignal },
            ),
          timeoutMs,
        );
    });
    if (unspent) {
      this.#unspentReturns.add(settled);
      const done = (): void => void this.#unspentReturns.delete(settled);
      settled.then(done, done);
    }
    return settled;
  }

  /**
   * Forwards terminal work before deleting the source, or explicitly discards it.
   * @param name - Consumed name
   * @param id - Job id
   * @param _nowMs - Caller time (receipt expiry uses the adapter clock)
   * @param claimToken - Delivery fence
   * @param reason - Final failure or dead-worker abandonment
   * A copy reaching the target is counted as dead-lettered even if the claim
   * lapses during forwarding; a warning records the at-least-once duplicate risk.
   * @returns Discard marker only after a successful opt-out deletion
   * @throws {StaleClaimError} If stale before forwarding or before an explicit discard
   * @throws {Error} On transport rejection; the receipt is kept until its visibility
   * timeout. A later delivery may forward a second copy after a failed source delete.
   * @since 0.14.0
   */
  deadLetter(
    name: string,
    id: string,
    _nowMs: number,
    claimToken: string,
    reason: 'attempts-exhausted' | 'abandoned' = 'attempts-exhausted',
    _failureName?: string,
  ): Promise<void | 'discarded'> {
    return this.#settle(name, id, claimToken, (entry, fence) =>
      this.#retire(
        name,
        entry.body,
        entry.receiptHandle,
        entry.messageId,
        entry.attempts,
        reason,
        id,
        fence,
      ),
    );
  }

  /**
   * Sends the job again with the attempts it had spent, then deletes the
   * original. A send that fails leaves the original to be released, which
   * spends the attempt.
   *
   * @returns Whether the job was sent again
   * @throws {Error} When the original cannot be deleted; it may then run twice
   */
  async #returnUnspent(
    name: string,
    id: string,
    availableAtMs: number,
    entry: ReceiptEntry,
    fence: SettleFence,
    transport: ISqsTransport,
    timeoutMs: number,
  ): Promise<boolean> {
    const spent = (why: string): false => {
      this.#logger?.warn(
        `SQS "${name}" job ${logId(id)} was interrupted by shutdown and ${why}; it returns with this attempt counted`,
      );
      return false;
    };
    if (!entry.readsAttributes) return spent('the transport reports no message attributes');
    // The next reserve would ignore the count and start the job over.
    if (entry.attempts - 1 > MAX_SPENT_ATTEMPTS)
      return spent(`has already spent more than ${MAX_SPENT_ATTEMPTS} attempts`);
    const queueUrl = this.#getQueueUrl(name);
    const delaySeconds = Math.min(
      SQS_MAX_DELAY_SECONDS,
      Math.ceil(Math.max(0, availableAtMs - this.#runtime.now()) / 1000),
    );
    try {
      await this.#call(
        'send',
        (abortSignal) =>
          transport.send(
            queueUrl,
            entry.body,
            // Zero is sent too: left out, SQS applies the queue's own delay.
            delaySeconds,
            {
              [SPENT_ATTEMPTS_ATTRIBUTE]: {
                DataType: 'Number',
                StringValue: String(entry.attempts - 1),
              },
            },
            { abortSignal },
          ),
        timeoutMs,
      );
    } catch {
      return spent('could not be sent again');
    }
    // The copy exists, so the original is deleted even if its claim just lapsed.
    await fence(false, timeoutMs);
    await this.#call(
      'delete',
      (abortSignal) => transport.delete(queueUrl, entry.receiptHandle, { abortSignal }),
      timeoutMs,
    );
    return true;
  }

  /** Repeats a redrive-policy read that failed, beside the reserve that calls this. */
  #rereadPolicy(name: string, transport: ISqsTransport): void {
    const unread = this.#unreadPolicies.get(name);
    if (unread === undefined || this.#runtime.hrtime() < unread.retryAt) return;
    // Not due again while this read runs; its end sets the next time.
    unread.retryAt = Infinity;
    const connection = this.#connection;
    const read = this.#redrive
      .resolve(
        this.#runtime,
        transport,
        name,
        this.#getQueueUrl(name),
        this.#deadLetterQueues[name],
        // The first failure warned; an outage must not warn at every retry.
        () => {},
        this.#requestTimeoutMs,
      )
      .then(
        (target) => {
          if (!this.#ready || this.#connection !== connection) return;
          if (target.policyUnread === true) {
            this.#schedulePolicyRead(name, unread.failures + 1);
            return;
          }
          this.#unreadPolicies.delete(name);
          this.#targets.set(name, target);
        },
        // Only a disconnect rejects a read that has an explicit target.
        () => {},
      );
    this.#retirements.add(read);
    void read.finally(() => this.#retirements.delete(read));
  }

  #schedulePolicyRead(name: string, failures: number): void {
    const delay = POLICY_RETRY_DELAYS_MS[Math.min(failures, POLICY_RETRY_DELAYS_MS.length - 1)]!;
    this.#unreadPolicies.set(name, { failures, retryAt: this.#runtime.hrtime() + delay });
  }

  /** Owns one settle while allowing renewal until its final receipt operation takes the fence. */
  async #settle<T>(
    name: string,
    id: string,
    token: string,
    call: (entry: ReceiptEntry, fence: SettleFence, transport: ISqsTransport) => Promise<T>,
  ): Promise<T> {
    const transport = this.#transport;
    if (!transport) throw new Error('SqsQueue is not connected');
    const entry = this.#claim(name, id, token);
    const activity = entry.activity;
    if (activity.settlementInProgress) throw new StaleClaimError();
    activity.settlementInProgress = true;
    // `recheck: false` is for the source delete after a successful forward: the
    // copy is already in the target, so the delete is always attempted. A stale
    // receipt handle makes SQS skip it harmlessly; refusing here would leave the
    // source to be delivered and forwarded again.
    // `renewalMs` bounds the wait for a renewal in flight; 0 waits for its end.
    // Resolves whether this delivery still owns the claim.
    const fence: SettleFence = async (recheck = true, renewalMs = 0) => {
      activity.settling = true;
      const { renewal } = activity;
      if (renewal !== undefined) {
        await withDeadline(() => renewal, {
          timeoutMs: renewalMs,
          onTimeout: () => new Error('SQS claim renewal is still unanswered'),
          timing: resolveProbeTiming(this.#runtime),
        }).catch(() => {});
      }
      if (recheck) {
        this.#claim(name, id, token);
        return true;
      }
      const current = this.#findReceipt(id, token);
      return current !== undefined && current.name === name && current.claimToken === token;
    };
    try {
      const result = await call(entry, fence, transport);
      this.#forget(id, entry);
      return result;
    } finally {
      activity.settling = false;
      activity.settlementInProgress = false;
    }
  }

  async #retire(
    name: string,
    body: string,
    receiptHandle: string,
    messageId: string,
    attempts: number,
    reason: 'attempts-exhausted' | 'abandoned' | 'unreadable',
    id = messageId,
    fence?: SettleFence,
    timeoutMs = this.#requestTimeoutMs,
  ): Promise<void | 'discarded'> {
    // reserve already prepared unreadable work; claimed settles keep renewing
    // while their own preparation completes.
    if (reason !== 'unreadable') await this.prepareConsumer(name);
    const transport = this.#transport!;
    const target = this.#targets.get(name)!;
    if (target.url === false) {
      if (fence !== undefined) await fence();
      await this.#call(
        'delete',
        (abortSignal) => transport.delete(this.#getQueueUrl(name), receiptHandle, { abortSignal }),
        timeoutMs,
      );
      if (reason !== 'unreadable') {
        this.#logger?.warn(
          `SQS "${name}" job ${logId(id)} discarded after ${attempts} attempts; deadLetterQueues[name] is false`,
        );
      }
      return 'discarded';
    }
    try {
      const targetUrl = target.url;
      await this.#call(
        'send',
        (abortSignal) =>
          transport.send(
            targetUrl,
            body,
            undefined,
            {
              'setu-dead-letter-reason': { DataType: 'String', StringValue: reason },
              'setu-attempts': { DataType: 'Number', StringValue: String(attempts) },
              'setu-source-message-id': { DataType: 'String', StringValue: messageId },
            },
            { abortSignal },
          ),
        timeoutMs,
      );
    } catch (error) {
      // SendMessage size refusal confirmed with the installed SDK against
      // LocalStack. Attributes count towards the limit; never match error text.
      if (
        typeof error !== 'object' ||
        error === null ||
        !('name' in error) ||
        error.name !== 'InvalidParameterValue'
      )
        throw error;
      this.#logger?.warn(
        `SQS deadLetter: forwarding "${name}" without setu- attributes after InvalidParameterValue; dead-letter metadata omitted`,
      );
      const targetUrl = target.url;
      await this.#call(
        'send',
        (abortSignal) => transport.send(targetUrl, body, undefined, undefined, { abortSignal }),
        timeoutMs,
      );
    }
    try {
      const owned = fence === undefined ? true : await fence(false);
      await this.#call(
        'delete',
        (abortSignal) => transport.delete(this.#getQueueUrl(name), receiptHandle, { abortSignal }),
        timeoutMs,
      );
      if (!owned) {
        this.#logger?.warn(
          `SQS deadLetter: the claim on "${name}" job ${logId(id)} lapsed during the forward; the source may be delivered and dead-lettered again`,
        );
      }
    } catch (error) {
      this.#logger?.error(
        `SQS deadLetter: source delete for "${name}" failed (possible duplicate on re-claim)`,
      );
      throw error;
    }
  }

  async #extend(name: string, id: string, token: string): Promise<boolean> {
    const transport = this.#transport;
    const entry = this.#findReceipt(id, token);
    if (!this.#ready || !transport || !entry || entry.name !== name || entry.claimToken !== token)
      return false;
    // Only the final receipt operation suppresses renewal, and only while the
    // claim is still valid. Slow preparation and forwarding keep renewing.
    if (entry.activity.settling) return true;
    if (entry.activity.renewal !== undefined) return entry.activity.renewal;
    const pending = Promise.withResolvers<boolean>();
    entry.activity.renewal = pending.promise;
    // Publish the in-flight promise before entering the transport, including
    // an injected transport that synchronously calls back into the adapter.
    void this.#renewReceipt(name, id, entry, transport).then(pending.resolve, pending.reject);
    try {
      return await pending.promise;
    } finally {
      entry.activity.renewal = undefined;
    }
  }

  /** Whole seconds remaining, rounded down with one second of request headroom. */
  #remainingVisibility(entry: ReceiptEntry): number {
    return Math.max(
      0,
      Math.floor((43_200_000 - (this.#runtime.now() - entry.receivedAtMs) - 1000) / 1000),
    );
  }

  /** Retires unreadable bytes independently of the valid batch claims. */
  async #retireUnreadable(
    name: string,
    msg: SqsReceivedMessage,
    attempts: number,
    reason: string,
  ): Promise<void> {
    try {
      const disposition = await this.#retire(
        name,
        msg.body,
        msg.receiptHandle!,
        msg.messageId ?? 'unknown',
        attempts,
        'unreadable',
        undefined,
        undefined,
        // `disconnect()` waits for this, so every call of it is bounded.
        this.#requestTimeoutMs || SHUTDOWN_CALL_TIMEOUT_MS,
      );
      this.#logger?.warn(
        `SQS unreadable message on "${name}", message id "${msg.messageId ?? 'unknown'}": ${reason}; ${disposition === 'discarded' ? 'discarded; deadLetterQueues[name] is false' : 'forwarded unchanged to its dead-letter target and deleted'}`,
      );
    } catch {
      try {
        this.#logger?.warn(
          `SQS unreadable message on "${name}", message id "${msg.messageId ?? 'unknown'}": ${reason}; forwarding or deletion failed; left for its visibility timeout`,
        );
      } catch {
        /* Diagnostics cannot reject detached retirement. */
      }
    }
  }

  async #renewReceipt(
    name: string,
    id: string,
    entry: ReceiptEntry,
    transport: ISqsTransport,
  ): Promise<boolean> {
    const now = this.#runtime.now();
    const remaining = this.#remainingVisibility(entry);
    if (remaining <= 0) return false;
    const seconds = Math.min(this.#visibilityTimeoutSeconds, remaining);
    try {
      await this.#call('change visibility', (abortSignal) =>
        transport.changeVisibility(this.#getQueueUrl(name), entry.receiptHandle, seconds, {
          abortSignal,
        }),
      );
    } catch {
      return false;
    }
    const key = receiptKey(id, entry.claimToken);
    if (!this.#ready || this.#transport !== transport || this.#receipts.get(key) !== entry)
      return false;
    this.#receipts.set(key, { ...entry, claimExpiresAtMs: now + seconds * 1000 });
    return true;
  }

  #claim(name: string, id: string, token: string): ReceiptEntry {
    this.#getQueueUrl(name);
    const entry = this.#findReceipt(id, token);
    if (!entry || entry.name !== name || entry.claimToken !== token) throw new StaleClaimError();
    return entry;
  }

  async #call<T>(
    operation: string,
    run: (signal: AbortSignal) => Promise<T>,
    timeoutMs = this.#requestTimeoutMs,
  ): Promise<T> {
    const source = `queue-plugin: sqs ${operation}`;
    try {
      return await withDeadline(run, {
        timeoutMs,
        onTimeout: () =>
          new BackendOutcomeUnknownError(source, {
            cause: new Error(`SQS ${operation} exceeded requestTimeoutMs (${timeoutMs}ms)`),
          }),
        timing: resolveProbeTiming(this.#runtime),
      });
    } catch (error) {
      throw toSqsFault(error, source);
    }
  }

  #forget(id: string, entry: ReceiptEntry): void {
    this.#drop(receiptKey(id, entry.claimToken), entry);
  }

  #drop(key: string, entry: ReceiptEntry): void {
    this.#receipts.delete(key);
    if (this.#currentClaims.get(entry.messageKey) === key)
      this.#currentClaims.delete(entry.messageKey);
  }

  /**
   * Records a delivery's claim, dropping the claim of an earlier delivery of the
   * same message. Another message with the same job id keeps its own claim.
   */
  #hold(id: string, entry: ReceiptEntry): void {
    const key = receiptKey(id, entry.claimToken);
    const previous = this.#currentClaims.get(entry.messageKey);
    if (previous !== undefined) this.#receipts.delete(previous);
    this.#currentClaims.set(entry.messageKey, key);
    this.#receipts.set(key, entry);
  }

  storeRecurring(rec: StoredRecurring): Promise<void> {
    this.#recurring.set(rec.id, rec);
    return Promise.resolve();
  }

  fetchRecurringDue(nowMs: number): Promise<readonly StoredRecurring[]> {
    const due: StoredRecurring[] = [];
    for (const rec of this.#recurring.values()) {
      if (rec.nextRunAtMs <= nowMs) {
        due.push(rec);
      }
    }
    return Promise.resolve(due as readonly StoredRecurring[]);
  }

  advanceRecurring(id: string, nextRunAtMs: number): Promise<void> {
    const rec = this.#recurring.get(id);
    if (rec) {
      this.#recurring.set(id, { ...rec, nextRunAtMs });
    }
    return Promise.resolve();
  }

  /** The live claim of one delivery. */
  #findReceipt(id: string, token: string): ReceiptEntry | undefined {
    const key = receiptKey(id, token);
    const entry = this.#receipts.get(key);
    if (!entry) {
      return undefined;
    }
    // Sweep expired entries.
    if (entry.claimExpiresAtMs <= this.#runtime.now()) {
      this.#drop(key, entry);
      return undefined;
    }
    return entry;
  }
}

/** One delivery's key: the job id alone is not unique, since a sender chooses it. */
function receiptKey(id: string, claimToken: string): string {
  return JSON.stringify([id, claimToken]);
}

/** Keeps the string values of the SDK's message attributes. */
function stringAttributes(
  attributes: Readonly<Record<string, { StringValue?: string }>> | undefined,
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(attributes ?? {}).flatMap(([name, value]) =>
      value.StringValue === undefined ? [] : [[name, value.StringValue]],
    ),
  );
}

/** Attempts spent before this message was sent; 0 for anything but a whole number in range. */
function spentAttempts(attributes: Readonly<Record<string, string>> | undefined): number {
  const raw = attributes?.[SPENT_ATTEMPTS_ATTRIBUTE];
  if (raw === undefined || !/^\d{1,4}$/.test(raw)) return 0;
  const spent = Number(raw);
  return spent <= MAX_SPENT_ATTEMPTS ? spent : 0;
}

/**
 * Renders a sender-chosen job id for a log line: JSON-quoted, so a CR/LF or a
 * quote cannot forge a second record in a plain-text logger, and cut to 128
 * characters, so a large id cannot flood the log.
 *
 * @param id - The envelope id, as the sender wrote it
 * @returns The quoted, bounded id
 */
function logId(id: string): string {
  return JSON.stringify(id.length > 128 ? `${id.slice(0, 128)}…` : id);
}

/**
 * Narrows an envelope's `headers` to a flat string map, or reports `undefined`
 * when it is absent or malformed.
 *
 * SQS bodies are arbitrary JSON written by whoever holds the queue URL, so the
 * value arrives as `unknown` and cannot be trusted to be the shape
 * `IJob.headers` promises its consumers. One non-string value is enough to
 * reject the whole map: a partially-typed map would hand a processor a
 * `Record<string, string>` containing something that is not a string, which is
 * the kind of lie a type assertion exists to prevent.
 *
 * Absent and malformed deliberately collapse to the same answer HERE — both
 * mean "no usable channel" — while the caller keeps them apart for reporting,
 * because only the second is worth an operator's attention.
 *
 * @param value - The envelope's raw `headers` member
 * @returns The map when every value is a string, otherwise `undefined`
 */
function readStringMap(value: unknown): Readonly<Record<string, string>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  for (const [, entry] of entries) {
    if (typeof entry !== 'string') {
      return undefined;
    }
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

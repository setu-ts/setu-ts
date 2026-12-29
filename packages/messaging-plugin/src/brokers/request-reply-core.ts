/**
 * Transport-agnostic request-reply coordination shared by every reply-capable
 * broker.
 *
 * Rather than depend on transport headers (which not every broker populates —
 * the in-memory and Redis Streams adapters build metadata with none), the core
 * carries correlation *inside a message envelope* that rides each broker's
 * existing `publish`/`subscribe` path and its serializer. A broker gains
 * request-reply by delegating `request`/`respond` here, supplying its own
 * `publish`, `subscribe`, `uuid`, timer primitives, and — because what counts
 * as a reply inbox is transport-specific — its own {@link OpenInbox}.
 *
 * RPC traffic rides a channel derived from the caller's topic
 * (`rr.req.<topic>`), keeping it disjoint from plain `publish`/`subscribe` on
 * that topic: a pub/sub consumer never sees a request envelope, and a plain
 * publish is never swallowed by a responder.
 *
 * @module
 */

import type {
  ISubscription,
  MessageMetadata,
  RequestOptions,
  SubscribeOptions,
  TimerHandle,
} from '@setu-ts/common';
import { checkMessageTopic, withHttpStatusHint } from '@setu-ts/common';
import { readRequestTimeout } from '../options.ts';
import type { OpenInbox, ReplyInbox } from './inbox.ts';
import { RemoteHandlerError, ReplyInboxUnavailableError, RequestTimeoutError } from '../errors.ts';
import { describeError, describeLogText } from './describe-error.ts';
import { SerializedMessage } from './serialized-message.ts';

/** Default reply wait budget when {@link RequestOptions.timeoutMs} is omitted. */
const DEFAULT_TIMEOUT_MS = 5000;

/** The inbox name an open-limit refusal carries when the broker names none. */
const DEFAULT_INBOX_NAME = 'rr.inbox';

/** Opens a request may try before refusing, when each inbox it gets is retired first. */
const MAX_INBOX_ACQUIRE_ATTEMPTS = 3;

/**
 * How far a responder's clock may be past a request's expiry before the
 * request is dropped. It absorbs ordinary clock differences between machines.
 */
const EXPIRY_TOLERANCE_MS = 5000;

/** What the caller learns when the responder's result cannot be sent. */
const UNSERIALIZABLE_RESULT = 'The responder returned a result that cannot be serialized';

/**
 * Prefix separating the RPC channel from plain pub/sub on the same topic.
 *
 * Requests are published to, and responders subscribe to, `rr.req.<topic>` —
 * never `<topic>` itself.
 */
const RR_REQUEST_PREFIX = 'rr.req.';

/** Derives the RPC channel a request travels on from its caller-facing topic. */
export function requestChannel(topic: string): string {
  return `${RR_REQUEST_PREFIX}${topic}`;
}

/** Envelope wrapping a request so its correlation travels with the payload. */
interface RequestEnvelope {
  readonly kind: 'rr-request';
  readonly correlationId: string;
  readonly replyTo: string;
  /**
   * Wall-clock milliseconds after which the caller has given up. Absent from a
   * request sent by an older version, which then never expires.
   */
  readonly expiresAt?: number;
  readonly payload: unknown;
}

/** Envelope wrapping a reply, correlated back to its originating request. */
interface ReplyEnvelope {
  readonly kind: 'rr-reply';
  readonly correlationId: string;
  readonly ok: boolean;
  readonly payload?: unknown;
  readonly error?: string;
}

/**
 * The broker primitives {@link RequestReplyCore} composes. Every reply-capable
 * broker already implements these; the core needs nothing transport-specific.
 */
export interface RequestReplyDeps {
  /**
   * Reports an ignored fanOut request on a responder, a responder handler that
   * threw (naming the topic and the failure), and an inbox cleanup wait in
   * `close()` that ran past its bound.
   * @param message - The diagnostic: fixed warning text, or one carrying the
   *   request topic and the handler's rendered error — never a message value
   * @returns Nothing
   * @throws Never; failures are swallowed by the core
   * @since 0.14.0
   */
  warn?(message: string): void;
  /** Publish a serialized message to a topic (the broker's own `publish`). */
  publish(
    topic: string,
    message: unknown,
    headers?: Readonly<Record<string, string>>,
  ): Promise<void>;
  /**
   * Sends a serialized reply to a reply address. Left out, `publish` does; a
   * broker supplies it when publishing would create a missing address.
   */
  publishReply?(address: string, reply: SerializedMessage): Promise<void>;
  /**
   * Whether a request's reply address can be one of this broker's: a reply
   * inbox, or a valid topic where the requester's configuration names it.
   */
  isReplyAddress?(address: string): boolean;
  /**
   * Whether a reply could not be sent because of an outage, or was refused for a
   * reason that will pass. Only then does the request come back; any other
   * failure would repeat with every attempt.
   */
  isOutage?(error: unknown): Promise<boolean>;
  /** Subscribe to a topic (the broker's own `subscribe`). */
  subscribe(
    topic: string,
    handler: (message: unknown, metadata: MessageMetadata) => void | Promise<void>,
    options?: SubscribeOptions,
  ): Promise<ISubscription>;
  /**
   * Serializes a reply with the broker's serializer, before it is published,
   * so a result that cannot be written is told apart from a transport failure.
   */
  serialize(message: unknown): string;
  /** Wall clock in milliseconds (the broker's `runtime.now`). */
  now(): number;
  /** Correlation-id source (the broker's `runtime.uuid`). */
  uuid(): string;
  /** Timer scheduling (the broker's `runtime.setTimeout`). */
  setTimeout(fn: () => void, ms: number): TimerHandle;
  /** Timer cancellation (the broker's `runtime.clearTimeout`). */
  clearTimeout(handle: TimerHandle): void;
  /**
   * Opens this broker's reply inbox. Transport-specific: brokers with cheap,
   * per-instance-addressable topics pass `createTopicInbox(...)`, while a
   * broker whose topics are durable cluster resources supplies its own.
   */
  openInbox: OpenInbox;
  /**
   * The longest an inbox may take to open, in milliseconds; left out, there is
   * no limit. Past it the waiting requests get
   * {@linkcode ReplyInboxUnavailableError}, the next request opens a new inbox,
   * and an open that settles later is closed.
   * @since 0.15.0
   */
  openTimeoutMs?: number;
  /**
   * The inbox's name in that error; left out, `rr.inbox`.
   * @since 0.15.0
   */
  inboxName?: string;
}

/** A request awaiting its correlated reply. */
interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  readonly timer: TimerHandle;
}

function isRequestEnvelope(value: unknown): value is RequestEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === 'rr-request'
  );
}

/**
 * Whether the fields a responder acts on have the shape a request has. The
 * reply address in particular comes from the message, so it is checked before
 * the handler runs.
 */
function isAnswerable(envelope: RequestEnvelope): boolean {
  const { correlationId, replyTo, expiresAt } = envelope as {
    readonly correlationId: unknown;
    readonly replyTo: unknown;
    readonly expiresAt?: unknown;
  };
  return (
    typeof correlationId === 'string' &&
    correlationId !== '' &&
    typeof replyTo === 'string' &&
    replyTo !== '' &&
    (expiresAt === undefined || (typeof expiresAt === 'number' && Number.isFinite(expiresAt)))
  );
}

function isReplyEnvelope(value: unknown): value is ReplyEnvelope {
  return (
    typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'rr-reply'
  );
}

/**
 * Coordinates brokered request-reply over a broker's publish/subscribe pair.
 *
 * @since 0.1.0
 */
export class RequestReplyCore {
  #deps: RequestReplyDeps;
  #pending: Map<string, PendingRequest> = new Map();
  /** Requests whose deadline is running while they still acquire an inbox. */
  #acquiring: Set<PendingRequest> = new Set();
  /**
   * The in-flight or settled active inbox open. Detached opens remain tracked
   * until retirement completes, so invalidation and close cannot lose an
   * allocation that is still pending.
   */
  #inboxInit: Promise<ReplyInbox> | null = null;
  /**
   * The transport's own open. The cached promise can settle first, at the open
   * limit, so this is the one that is followed to close the inbox.
   */
  #inboxOpening: Promise<ReplyInbox> | null = null;
  /** The open limit's timer, while an open is racing it. */
  #openTimer: TimerHandle | undefined;
  #inboxReply: ((message: unknown) => void) | null = null;
  readonly #retiringInboxes = new Set<Promise<void>>();
  /**
   * Lifecycle generation counter. Incremented on every `close()` call.
   * A request captures the current generation during inbox initialization.
   * After inbox initialization resolves, we verify the generation still
   * matches the current one before installing pending state or publishing.
   */
  #generation = 0;
  #warnedFanOut = false;

  /**
   * @param deps - The broker primitives to compose over
   */
  constructor(deps: RequestReplyDeps) {
    this.#deps = deps;
  }

  /**
   * Sends a request and awaits its single correlated reply.
   *
   * @typeParam TRes - The reply payload type
   * @param topic - Destination topic a responder is listening on
   * @param message - The request payload
   * @param options - Reply timeout behavior
   * @returns The reply payload
   * @throws {TypeError} When the topic is not non-blank text or `timeoutMs` is no number
   * @throws {RangeError} When `timeoutMs` is not a whole number from 1 to 2147483647
   * @throws {RequestTimeoutError} When no reply arrives within `timeoutMs` of
   *   this call, which covers opening the reply inbox and publishing
   * @throws {ReplyInboxUnavailableError} When the broker reports that its reply
   *   inbox is unavailable, or it does not open within the broker's limit
   * @throws {Error} When `close()` runs before the reply arrives
   * @throws {RemoteHandlerError} When the responder throws
   * @throws {Error} When three inboxes in a row are retired before the request can be sent
   * @since 0.1.0
   */
  async request<TRes>(
    topic: string,
    message: unknown,
    options?: RequestOptions,
    headers?: Readonly<Record<string, string>>,
  ): Promise<TRes> {
    checkMessageTopic(topic);
    const timeoutMs = readRequestTimeout(options) ?? DEFAULT_TIMEOUT_MS;
    const expiresAt = this.#deps.now() + timeoutMs;
    let correlationId: string | undefined = undefined;

    // The deadline runs from this call, so a reply inbox that never finishes
    // opening still ends the request at `timeoutMs`. Tracking the request in
    // `#acquiring` until it has an inbox lets `close()` reject it there too.
    let entry!: PendingRequest;
    const reply = new Promise<TRes>((resolve, reject) => {
      const timer = this.#deps.setTimeout(() => {
        this.#acquiring.delete(entry);
        if (correlationId !== undefined) this.#pending.delete(correlationId);
        reject(new RequestTimeoutError(undefined, { topic, timeoutMs }));
      }, timeoutMs);
      entry = { resolve: resolve as (value: unknown) => void, reject, timer };
    });
    this.#acquiring.add(entry);
    // The deadline can fire while the inbox opens or publish is pending,
    // before the caller holds `reply`; observe it now so that rejection is
    // never unhandled. The caller still receives it through the returned promise.
    reply.catch(() => undefined);
    const abandon = (): void => {
      this.#deps.clearTimeout(entry.timer);
      this.#acquiring.delete(entry);
      if (correlationId !== undefined) this.#pending.delete(correlationId);
    };

    const acquiring = this.#acquireInbox();
    // The deadline or close() may win the race; a later open failure is then
    // nobody's to report.
    acquiring.catch(() => undefined);
    let inbox: ReplyInbox;
    try {
      // `reply` cannot resolve before the request is published, so the race
      // only ever ends early by rejecting with the deadline or the disconnect.
      inbox = await Promise.race([acquiring, reply as Promise<never>]);
    } catch (err) {
      abandon();
      throw err;
    }
    // A deadline or close() that landed in the same turn as the open.
    if (!this.#acquiring.delete(entry)) return reply;
    correlationId = this.#deps.uuid();
    this.#pending.set(correlationId, entry);

    const envelope: RequestEnvelope = {
      kind: 'rr-request',
      correlationId,
      replyTo: inbox.address,
      expiresAt,
      payload: message,
    };

    try {
      // As with the inbox open, a publish that outlives the deadline (or
      // close()) must not hold the caller; its later failure is nobody's to report.
      const publishing = this.#deps.publish(requestChannel(topic), envelope, headers);
      publishing.catch(() => undefined);
      await Promise.race([publishing, reply as Promise<never>]);
    } catch (err) {
      abandon();
      throw err;
    }

    return reply;
  }

  /**
   * Opens or reuses the reply inbox, reacquiring when the one awaited was
   * retired before it could be used.
   * @returns The current inbox
   * @throws {Error} When `close()` ran while waiting, or three inboxes in a row
   *   were retired first
   */
  async #acquireInbox(): Promise<ReplyInbox> {
    let acquired = await this.#ensureInboxWithGeneration();
    // An inbox retired while its open was pending can still resolve; publishing
    // with its address may lose the reply. Reacquire, a bounded number of
    // times, until the inbox this request uses is the current one.
    for (let attempt = 1; ; attempt++) {
      // If `close()` was called while we were waiting, the generation will
      // have advanced and we must reject immediately.
      if (acquired.generation !== this.#generation) {
        throw new Error('Broker disconnected before a reply was received');
      }
      if (acquired.current()) return acquired.inbox;
      if (attempt >= MAX_INBOX_ACQUIRE_ATTEMPTS) {
        throw new Error('Reply inbox was retired before the request could be sent');
      }
      acquired = await this.#ensureInboxWithGeneration();
    }
  }

  /**
   * Registers a responder for a request topic. The handler's resolved value is
   * sent back to the caller; a thrown error is propagated as a
   * {@link RemoteHandlerError}, and is reported first through {@linkcode
   * RequestReplyDeps.warn} in the responder's own process — one line naming
   * the topic and the failure, when a reporter is configured.
   *
   * The handler does not run for a request whose caller gave up more than
   * five seconds ago, whose envelope is malformed, or whose reply address
   * cannot be used: each finishes with one warning and no reply. A result that
   * cannot be serialized is answered once, as a failure. A reply the broker
   * refuses ends the request with one warning. Only an outage while the reply
   * is sent, or a refusal that will pass, makes the transport deliver the request
   * again.
   *
   * @param topic - The request topic to respond on
   * @param handler - Invoked per request; its result is returned to the caller
   * @param options - Consumer group behavior (load-balance competing responders)
   * @returns The active subscription
   * @since 0.1.0
   */
  respond(
    topic: string,
    handler: (message: unknown, metadata: MessageMetadata) => unknown | Promise<unknown>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    if (options?.fanOut === true && !this.#warnedFanOut) {
      this.#warnedFanOut = true;
      try {
        this.#deps.warn?.(
          "Messaging respond ignores fanOut; responders get the broker's queue-less delivery (every responder on RabbitMQ and memory, competing on the other brokers); pass queue to choose the group",
        );
      } catch {
        /* Reporting cannot prevent registration. */
      }
    }
    const competing =
      options?.fanOut === true
        ? options.queue === undefined
          ? undefined
          : { queue: options.queue }
        : options;
    return this.#deps.subscribe(
      requestChannel(topic),
      async (message, metadata) => {
        if (!isRequestEnvelope(message)) {
          return;
        }
        if (!isAnswerable(message)) {
          this.#warn(`Messaging responder ignored a malformed request on topic "${topic}"`);
          return;
        }
        const { correlationId, replyTo, payload, expiresAt } = message;
        if (this.#deps.isReplyAddress?.(replyTo) === false) {
          this.#warn(
            `Messaging responder ignored a request on topic "${topic}": its reply address cannot be used`,
          );
          return;
        }
        if (expiresAt !== undefined && this.#deps.now() > expiresAt + EXPIRY_TOLERANCE_MS) {
          this.#warn(
            `Messaging responder skipped an expired request on topic "${topic}": its caller stopped waiting`,
          );
          return;
        }
        let response: ReplyEnvelope;
        try {
          const result = await handler(payload, metadata);
          response = { kind: 'rr-reply', correlationId, ok: true, payload: result };
        } catch (err) {
          const remoteMessage = err instanceof Error ? err.message : String(err);
          response = { kind: 'rr-reply', correlationId, ok: false, error: remoteMessage };
          // Report it where it happened. The caller learns only the message
          // (`RemoteHandlerError`), so without this line the responder's own
          // process holds no record of which topic failed or with what error.
          // The topic is application text, so the whole line goes through the
          // same normalising bound the dead-letter lines use; the reply
          // envelope is built above and is unchanged by a reporter that throws.
          this.#warn(`Messaging responder failed on topic "${topic}": ${describeError(err)}`);
        }
        const text = this.#writeReply(topic, response);
        if (text === undefined) return;
        try {
          if (this.#deps.publishReply !== undefined) await this.#deps.publishReply(replyTo, text);
          else await this.#deps.publish(replyTo, text);
        } catch (err) {
          if (this.#deps.isOutage === undefined || (await this.#deps.isOutage(err))) throw err;
          this.#warn(
            `Messaging responder on topic "${topic}" could not send its reply: ${describeError(err)}`,
          );
        }
      },
      competing,
    );
  }

  /**
   * Serializes a reply. A result that cannot be written becomes a failed
   * reply; when even that cannot be written there is nothing to send, and the
   * caller's own deadline ends its wait.
   */
  #writeReply(topic: string, response: ReplyEnvelope): SerializedMessage | undefined {
    try {
      return new SerializedMessage(this.#deps.serialize(response));
    } catch (err) {
      this.#warn(
        `Messaging responder on topic "${topic}" returned a result that cannot be serialized: ${describeError(err)}`,
      );
    }
    const { kind, correlationId } = response;
    try {
      return new SerializedMessage(
        this.#deps.serialize({ kind, correlationId, ok: false, error: UNSERIALIZABLE_RESULT }),
      );
    } catch {
      return undefined;
    }
  }

  /** Reports one line; a reporter that throws changes nothing. */
  #warn(text: string): void {
    try {
      this.#deps.warn?.(describeLogText(text));
    } catch {
      /* Reporting cannot change a delivery. */
    }
  }

  /**
   * Tears down the reply inbox and rejects every in-flight request. Call from
   * the broker's `disconnect` so no timer or subscription leaks.
   *
   * With `retireBoundMs`, the wait for inbox opens and closes still in flight
   * is bounded: past it, one warning is logged and close returns, while each
   * open that settles later is still closed in the background.
   *
   * @param options - `retireBoundMs`: bound on the inbox cleanup wait, in ms
   * @since 0.1.0
   */
  async close(options?: { retireBoundMs?: number }): Promise<void> {
    // Increment the generation to invalidate any in-flight requests.
    this.#generation++;

    for (const pending of [...this.#pending.values(), ...this.#acquiring]) {
      this.#deps.clearTimeout(pending.timer);
      pending.reject(new Error('Broker disconnected before a reply was received'));
    }
    this.#pending.clear();
    this.#acquiring.clear();

    // Await an in-flight open before tearing down. Checking `#inbox` alone
    // missed the case where `close()` lands while `openInbox` is still
    // pending: the open then resolved into a live subscription that nothing
    // owned, and a later `request()` would open a second one on top of it.
    const opening = this.#inboxOpening;
    this.#inboxInit = null;
    this.#inboxOpening = null;
    this.#inboxReply = null;
    this.#clearOpenLimit();
    if (opening !== null) this.#retireInbox(opening);
    const retiring = Promise.all([...this.#retiringInboxes]);
    const bound = options?.retireBoundMs;
    if (bound === undefined) {
      await retiring;
      return;
    }
    let timer: unknown;
    const expired = new Promise<boolean>((resolve) => {
      timer = this.#deps.setTimeout(() => resolve(true), bound);
    });
    const timedOut = await Promise.race([retiring.then(() => false), expired]);
    this.#deps.clearTimeout(timer);
    if (timedOut) {
      try {
        this.#deps.warn?.(
          `Messaging reply inbox cleanup did not finish within ${bound}ms; disconnect continues and closes it when it settles`,
        );
      } catch {
        /* Reporting cannot prevent close. */
      }
    }
  }

  /**
   * Drops only the inbox owned by this reply callback and closes it in the
   * background. Existing requests retain their original reply deadlines.
   * @param onReply - Identity supplied to the transport's inbox open
   * @returns Nothing; close also waits for detached inbox cleanup
   * @throws Never; retirement failures are contained as during close
   * @since 0.14.0
   * @internal
   */
  invalidateInbox(onReply: (message: unknown) => void): void {
    if (this.#inboxReply !== onReply) return;
    const opening = this.#inboxOpening;
    this.#inboxInit = null;
    this.#inboxOpening = null;
    this.#inboxReply = null;
    this.#clearOpenLimit();
    if (opening !== null) this.#retireInbox(opening);
  }

  /**
   * Drops whatever reply inbox is cached and closes it in the background. A
   * broker calls it once its transport has closed, so an inbox a request
   * opened while `disconnect()` was draining is never reused after reconnect.
   * @returns Nothing
   * @throws Never; retirement failures are contained as during close
   * @since 0.14.0
   * @internal
   */
  discardInbox(): void {
    const opening = this.#inboxOpening;
    this.#inboxInit = null;
    this.#inboxOpening = null;
    this.#inboxReply = null;
    this.#clearOpenLimit();
    if (opening !== null) this.#retireInbox(opening);
  }

  /**
   * Tracks the transport's own open through cleanup, without leaking a
   * rejection.
   */
  #retireInbox(opening: Promise<ReplyInbox>): void {
    const retiring = opening
      .then((inbox) => inbox.close())
      .catch(() => {
        // An open or close failure must not prevent other inbox cleanup.
      })
      .finally(() => this.#retiringInboxes.delete(retiring));
    this.#retiringInboxes.add(retiring);
  }

  /** Cancels the open limit of the current open. */
  #clearOpenLimit(): void {
    if (this.#openTimer !== undefined) {
      this.#deps.clearTimeout(this.#openTimer);
      this.#openTimer = undefined;
    }
  }

  /** Drops a cached open that is still the current one, so the next request starts anew. */
  #forgetOpen(opening: Promise<ReplyInbox>): void {
    if (this.#inboxOpening !== opening) return;
    this.#inboxOpening = null;
    this.#inboxInit = null;
    this.#inboxReply = null;
  }

  /**
   * Calls the transport's open once and returns the promise callers follow. It
   * ends at {@linkcode RequestReplyDeps.openTimeoutMs}, when that is set.
   *
   * @param onReply - Where the inbox delivers what it receives
   * @returns The open, or the open-limit refusal, whichever settles first
   */
  #openInbox(onReply: (message: unknown) => void): Promise<ReplyInbox> {
    const opening = this.#deps.openInbox(onReply);
    this.#inboxOpening = opening;
    const limit = this.#deps.openTimeoutMs;
    if (limit === undefined) {
      return opening.catch((error: unknown) => {
        this.#forgetOpen(opening);
        throw error;
      });
    }
    const refused = Promise.withResolvers<never>();
    this.#openTimer = this.#deps.setTimeout(() => {
      this.#openTimer = undefined;
      this.#forgetOpen(opening);
      this.#retireInbox(opening);
      refused.reject(
        withHttpStatusHint(
          new ReplyInboxUnavailableError(this.#deps.inboxName ?? DEFAULT_INBOX_NAME, {
            reason: `it did not open within ${limit} ms`,
          }),
          {
            status: 503,
            title: 'Service Unavailable',
            detail: 'The reply inbox did not open in time; the request was not sent.',
          },
        ),
      );
    }, limit);
    return Promise.race([
      opening.then(
        (inbox) => {
          // The timer belongs to the current open: an abandoned one leaves it.
          if (this.#inboxOpening === opening) this.#clearOpenLimit();
          return inbox;
        },
        (error: unknown) => {
          if (this.#inboxOpening === opening) this.#clearOpenLimit();
          this.#forgetOpen(opening);
          throw error;
        },
      ),
      refused.promise,
    ]);
  }

  /**
   * Lazily opens the per-instance reply inbox exactly once.
   *
   * A FAILED open must not be cached: the promise was memoized
   * unconditionally, so if the very first `request()` hit a broker that was
   * down, `#inboxInit` stayed a rejected promise and every later request failed
   * with that same stale error — forever, even after the broker recovered. On
   * rejection the memo is cleared so the next call retries.
   */
  /**
   * Ensures the reply inbox is open and returns it along with the current generation.
   * The generation is used to detect if `close()` was called while waiting for the inbox.
   * We capture the generation BEFORE awaiting the inbox open, so that a concurrent close()
   * will be detected when the inbox finally resolves.
   */
  #ensureInboxWithGeneration(): Promise<{
    inbox: ReplyInbox;
    generation: number;
    current: () => boolean;
  }> {
    // Capture generation BEFORE awaiting the inbox open.
    const generationAtStart = this.#generation;

    if (!this.#inboxInit) {
      const onReply = (message: unknown): void => {
        if (this.#inboxReply === onReply) this.#onReply(message);
      };
      this.#inboxReply = onReply;
      this.#inboxInit = this.#openInbox(onReply);
    }
    const init = this.#inboxInit;
    return init.then((inbox) => ({
      inbox,
      generation: generationAtStart,
      current: () => this.#inboxInit === init,
    }));
  }

  /** Resolves or rejects the pending request a reply correlates to. */
  #onReply(message: unknown): void {
    if (!isReplyEnvelope(message)) {
      return;
    }
    const pending = this.#pending.get(message.correlationId);
    if (!pending) {
      // Late reply after timeout, or a duplicate from a second responder.
      return;
    }
    this.#deps.clearTimeout(pending.timer);
    this.#pending.delete(message.correlationId);
    if (message.ok) {
      pending.resolve(message.payload);
    } else {
      pending.reject(new RemoteHandlerError(message.error ?? 'unknown error'));
    }
  }
}

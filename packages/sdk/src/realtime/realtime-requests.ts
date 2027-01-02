/**
 * Request/acknowledgement correlation for the realtime client.
 *
 * Kept apart from {@linkcode RealtimeClient} so the correlation rules are
 * testable without a socket: which inbound frame settles which pending request,
 * what a server push reaches, and what a disconnect does to everything in
 * flight.
 *
 * **Why the frame shapes are written here as literals.** The SDK is deliberately
 * free of `@setu-ts/common` runtime code — `test/unit/type-only-common.test.ts`
 * pins that to exactly one leaf module — so the wire shapes the client reads or
 * writes cannot come from `common`'s `realtime-events.ts`. The directions are
 * the protocol's: the client sends `{ event, data? }` for a push and
 * `{ event, data?, id? }` for a request; it receives `{ event, data? }` pushes
 * and `{ id, data? }` / `{ id, error: { status, title } }` replies.
 *
 * **What counts as a reply.** Exactly an object whose members are an `id` plus
 * at most `data` and `error` — and no `event` — whose `id` is one THIS client
 * minted (`r<n>`, within the ids issued). The shape alone is not enough: an
 * application message like `{ id: '42', data: { … } }` or `{ id: 'abc' }`
 * spells a reply but correlates to nothing, so it reaches `onMessage`. A frame
 * that IS a reply but names no request still in flight — one that outlived its
 * deadline, or a disconnect — is dropped, never delivered to `onMessage` as a
 * `{ id, data }` message. The client consults this correlator only while a
 * request is in flight, a listener is subscribed, or any id was minted at all —
 * so a late reply is recognised even in an otherwise idle client; only a
 * client that never requested has every frame belong to its application.
 *
 * @module
 * @since 0.14.0
 */

import { observeCallback } from '@setu-ts/common/checks';
import { requestChecks } from '../http/client-checks.ts';
import type { IClientTiming } from '../http/contracts.ts';
import { markTransportError } from '../http/transport-status.ts';
import { RealtimeAckError, RealtimeAckTimeoutError, RealtimeDisconnectedError } from '../errors.ts';

/** Deadline applied to a request that names none, in milliseconds. */
export const DEFAULT_REALTIME_ACK_TIMEOUT_MS = 10_000;

/**
 * The prefix every correlation id carries, so an application message that
 * happens to number its own ids is unlikely to spell one of ours.
 */
const ID_PREFIX = 'r';

/** What a pending request needs from the frame that settles it. */
interface PendingRequest {
  /** The event asked for, so the timeout can name it. */
  readonly event: string;
  readonly resolve: (data: unknown) => void;
  readonly reject: (error: unknown) => void;
  /**
   * Aborts the deadline's sleep, which is how its timer is cleared. Every
   * settle path aborts it, so no timer outlives its request.
   */
  readonly controller: AbortController;
}

/**
 * The outcome of reading an inbound text frame as a protocol frame.
 *
 * `parsed` carries the JSON value that was already read, so the caller need not
 * parse the same text again when its own `parse` option is absent.
 *
 * @since 0.14.0
 */
export type AcceptedRealtimeFrame =
  { readonly handled: true } | { readonly handled: false; readonly parsed?: unknown };

/** One server push listener. */
export type RealtimeEventListener = (data: unknown) => unknown | Promise<unknown>;

/**
 * The client-side half of the event protocol: correlation ids, deadlines,
 * server pushes, and the rejections a disconnect causes.
 *
 * Internal: not exported from `src/index.ts`; the client is the public seam.
 *
 * @since 0.14.0
 */
export class RealtimeRequests {
  readonly #timing: IClientTiming;
  readonly #send: (text: string) => void;
  readonly #report: (error: unknown) => void;
  readonly #pending = new Map<string, PendingRequest>();
  readonly #listeners = new Map<string, Set<RealtimeEventListener>>();
  /**
   * The last id issued. Ids are per client and NEVER reset — not on a
   * reconnect, not on a close — so a late reply from an old connection can
   * never be taken for a new request's. A counter is enough: ids only have to
   * be unique among the requests this client has in flight, and they are what
   * the server echoes back.
   */
  #lastId = 0;

  /**
   * Creates the correlator.
   *
   * @param timing - The client's injectable clock, whose `sleep` is the deadline
   * @param send - Writes one text frame, or throws while the socket is not open
   * @param report - Receives a listener's thrown error; must not throw
   */
  constructor(
    timing: IClientTiming,
    send: (text: string) => void,
    report: (error: unknown) => void,
  ) {
    this.#timing = timing;
    this.#send = send;
    this.#report = report;
  }

  /**
   * Sends a fire-and-forget event: no id, so the server answers nothing.
   *
   * @param event - The event name
   * @param data - The payload; omitted from the frame when `undefined`
   * @throws {TypeError} Synchronously, if `event` is empty — no gateway can
   *   hold it
   * @throws {TypeError} If `data` cannot be serialized — a cycle, or a BigInt
   * @throws {RealtimeDisconnectedError} If the client is not connected
   */
  emit(event: string, data?: unknown): void {
    event = requestChecks.required.text('emit.event', event);
    this.#send(JSON.stringify({ event, ...(data === undefined ? {} : { data }) }));
  }

  /**
   * Sends an event and resolves with its acknowledgement's `data`.
   *
   * The id is generated here — prefixed (`r1`, `r2`, …) so an application
   * message is unlikely to spell one — and never reused, so two concurrent
   * requests on one client never share one. Every settle path — the reply, the
   * deadline, a disconnect, and a send that throws — clears the deadline's
   * timer and drops the entry.
   *
   * @param event - The event name
   * @param data - The payload; omitted from the frame when `undefined`
   * @param options - The request's deadline
   * @returns The acknowledgement's `data`
   * @throws {RangeError} Through the promise, if `timeoutMs` is outside the timer range
   * @throws {TypeError} Through the promise, if `event` is empty — no gateway
   *   can hold it
   * @throws {TypeError} Through the promise, if `data` cannot be serialized —
   *   a cycle, or a BigInt
   * @throws {RealtimeAckTimeoutError} Through the promise, if no reply arrives
   *   within the deadline
   * @throws {RealtimeDisconnectedError} Through the promise, if the connection
   *   closed first, or was not open when the request was made
   * @throws {RealtimeAckError} Through the promise, if the server answered with
   *   an error reply
   * @example
   * ```typescript
   * const client = createRealtimeClient({ url, onMessage: () => {} });
   * // `request` writes to the socket, so make it only once the client's own
   * // `onStateChange` has reported `'open'`; an earlier call rejects with
   * // `RealtimeDisconnectedError`.
   * if (client.state === 'open') {
   *   const reply = await client.request('room.create', { name: 'lobby' });
   * }
   * ```
   */
  async request(
    event: string,
    data?: unknown,
    options?: { readonly timeoutMs?: number },
  ): Promise<unknown> {
    const timeoutMs =
      requestChecks.timerMs('request.timeoutMs', options?.timeoutMs) ??
      DEFAULT_REALTIME_ACK_TIMEOUT_MS;
    // Validate before minting a correlation ID for the outgoing request.
    event = requestChecks.required.text('request.event', event);
    return await new Promise<unknown>((resolve, reject) => {
      const id = `${ID_PREFIX}${String(++this.#lastId)}`;
      const controller = new AbortController();
      this.#pending.set(id, { event, resolve, reject, controller });
      void this.#timing.sleep(timeoutMs, controller.signal).then(
        () => {
          this.#settle(id, markTransportError(new RealtimeAckTimeoutError(event, timeoutMs), 504));
        },
        () => {
          // The sleep was aborted because the request settled some other way;
          // that path has already rejected it.
        },
      );
      try {
        this.#send(JSON.stringify({ event, data, id }));
      } catch (error: unknown) {
        // A socket that is not open rejects the request rather than throwing
        // out of a promise-returning call. The reply, if one ever arrives, has
        // no entry left to settle.
        this.#settle(id, error);
      }
    });
  }

  /**
   * Subscribes to a server `sendEvent` push.
   *
   * @param event - The event name to listen for
   * @param handler - Receives the push's `data`; its own throw is reported
   *   through the client's `onError`
   * @returns An unsubscribe function, safe to call more than once
   */
  on(event: string, handler: RealtimeEventListener): () => void {
    event = requestChecks.required.text('on.event', event);
    handler = requestChecks.required.func('on.handler', handler);
    const listeners = this.#listeners.get(event) ?? new Set<RealtimeEventListener>();
    listeners.add(handler);
    this.#listeners.set(event, listeners);
    return (): void => {
      listeners.delete(handler);
      if (listeners.size === 0 && this.#listeners.get(event) === listeners) {
        this.#listeners.delete(event);
      }
    };
  }

  /**
   * Whether any protocol frame could currently be consumed: a request in
   * flight, a listener subscribed, or a correlation id this client has minted
   * at all — a reply for a request that already timed out must still be
   * recognised as the protocol's and dropped, not handed to the application.
   *
   * The client reads the protocol only while this holds, so an application
   * that uses neither `request` nor `on` never has its text pre-parsed behind
   * its own `parse` option.
   *
   * @returns `true` when a protocol frame could be consumed
   */
  hasInterest(): boolean {
    return this.#pending.size > 0 || this.#listeners.size > 0 || this.#lastId > 0;
  }

  /**
   * Reads one inbound text frame as a protocol frame.
   *
   * A frame is a reply when it is exactly `{ id, data? }` or `{ id, error }` —
   * an id plus at most those two members, and no `event` — AND its `id` is one
   * this client minted (`r<n>`, decimal digits, within the ids issued so far).
   * The shape alone is not enough: an application message like
   * `{ id: '42', data: { … } }` spells a reply but is nobody's correlation, so
   * it reaches `onMessage` untouched. Settled while its request is in flight;
   * dropped when it is late, because a reply that outlived its deadline or a
   * disconnect is a dead correlation, not a message the application sent. A
   * push is a frame whose `event` names one this client has a listener for.
   * Anything else is not the protocol's: it reaches the application's own
   * `onMessage` path unchanged, which is what keeps an existing message shape
   * working.
   *
   * @param text - The inbound text frame
   * @param only - `'replies'` for a frame read ahead of its turn, and
   *   `'pushes'` when its turn comes: a reply is taken on arrival only, so a
   *   frame that waited cannot answer a request made after it
   * @returns Whether the frame was consumed, and the value it parsed to
   */
  accept(text: string, only?: 'replies' | 'pushes'): AcceptedRealtimeFrame {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return { handled: false };
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return { handled: false, parsed: value };
    }
    const frame = value as {
      readonly id?: unknown;
      readonly event?: unknown;
      readonly data?: unknown;
      readonly error?: unknown;
    };
    const id = frame.id;
    if (
      only !== 'pushes' &&
      typeof id === 'string' &&
      isReplyFrame(frame) &&
      isMintedReplyId(id, this.#lastId)
    ) {
      // Consumed either way: settled while pending, dropped when late.
      this.#reply(id, frame);
      return { handled: true };
    }
    if (only === 'replies') return { handled: false };
    const event = frame.event;
    if (typeof event === 'string') {
      const listeners = this.#listeners.get(event);
      if (listeners !== undefined && listeners.size > 0) {
        for (const listener of [...listeners]) {
          observeCallback(() => listener(frame.data), this.#report);
        }
        return { handled: true };
      }
    }
    return { handled: false, parsed: value };
  }

  /**
   * Rejects every request still in flight, clearing each deadline's timer.
   *
   * Called when the connection closes, whether the client will reconnect from
   * it or was closed for good: a reply arriving on a new connection could not
   * be the one that was asked for, and the caller deserves an answer now rather
   * than a deadline later. Listeners survive, because a rejoin is the point of
   * reconnecting.
   */
  disconnect(callerClosed = false): void {
    if (this.#pending.size === 0) return;
    for (const [id, pending] of [...this.#pending]) {
      this.#pending.delete(id);
      pending.controller.abort();
      const error = new RealtimeDisconnectedError();
      pending.reject(callerClosed ? error : markTransportError(error, 504));
    }
  }

  /**
   * Settles one pending request: the reply's `data`, or its error's status and
   * title.
   */
  #reply(id: string, frame: { readonly data?: unknown; readonly error?: unknown }): void {
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    this.#pending.delete(id);
    pending.controller.abort();
    if (frame.error === undefined) {
      pending.resolve(frame.data);
      return;
    }
    pending.reject(replyErrorOf(frame.error));
  }

  /** Rejects one pending request, if it is still there, and clears its timer. */
  #settle(id: string, error: unknown): void {
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    this.#pending.delete(id);
    pending.controller.abort();
    pending.reject(error);
  }
}

/**
 * Whether a frame is shaped as a reply: an `id` string plus at most `data` and
 * `error`, and no `event`. A member beyond those — an application message's own
 * fields — makes it application traffic whatever its id spells.
 *
 * @param frame - The parsed frame
 * @returns `true` when only reply members are present
 */
function isReplyFrame(frame: object): boolean {
  if ('event' in frame) return false;
  for (const key of Object.keys(frame)) {
    if (key !== 'id' && key !== 'data' && key !== 'error') return false;
  }
  return true;
}

/**
 * Whether an id is one THIS client minted: the `r` prefix, then a decimal
 * number in canonical form — first digit 1–9, so `r01` is not `r1` — numbering
 * at most the ids issued so far. An application message whose own id happens
 * to be a string — `'42'`, `'abc'`, `'r01'`, an `r`-number larger than
 * anything issued — never matches, so it reaches the application untouched.
 *
 * @param id - The frame's `id` member, known to be a string
 * @param lastId - The last correlation id this client issued
 * @returns `true` when the id could have been minted here
 */
function isMintedReplyId(id: string, lastId: number): boolean {
  if (!id.startsWith(ID_PREFIX)) return false;
  const digits = id.slice(ID_PREFIX.length);
  if (!/^[1-9]\d*$/.test(digits)) return false;
  const number = Number(digits);
  return number <= lastId;
}

/**
 * Reads a reply's `error` member into the rejection the caller receives.
 *
 * A malformed body — anything but `{ status: number, title: string }` — is
 * answered as the masked `500` the server would itself have sent for a fault it
 * could not describe, rather than trusting a partial shape.
 *
 * @param error - The reply's `error` member
 * @returns The rejection
 */
function replyErrorOf(error: unknown): RealtimeAckError {
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { status?: unknown; title?: unknown };
    const status = candidate.status;
    const title = candidate.title;
    if (typeof status === 'number' && typeof title === 'string') {
      return new RealtimeAckError(status, title);
    }
  }
  return new RealtimeAckError(500, 'Internal Server Error');
}

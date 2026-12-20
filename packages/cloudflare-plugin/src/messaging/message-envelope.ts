/**
 * The wire shape every message on a Setu-TS Cloudflare queue carries.
 *
 * A Cloudflare queue has no topic concept — a binding addresses one queue and
 * nothing else — so the topic has to travel inside the body, alongside enough
 * discriminant to tell an ordinary publish from an RPC request. That is the
 * whole reason this envelope exists.
 *
 * The shape is **internal to this package**. No other broker in the repository
 * speaks Cloudflare Queues, so there is no cross-broker wire compatibility to
 * preserve, which is what lets the RPC channel be a `kind` discriminant here
 * rather than the derived `rr.req.<topic>` channel `messaging-plugin` needs.
 * There, a request published to `<topic>` would leak into plain `subscribe()`
 * consumers; here, dispatch reads `kind` before it consults the subscription
 * table, so a plain subscriber structurally cannot observe a request.
 *
 * @module
 * @since 0.2.0
 */

import {
  BAGGAGE_MAX_BYTES,
  DEDUPLICATION_ID_HEADER,
  isValidPublishId,
  MAX_PUBLISH_HEADERS,
  ORDERING_KEY_HEADER,
  publishHeaderNameProblem,
  publishHeaderValueProblem,
} from '@setu-ts/common';

/** Current envelope version. A body carrying anything else is not ours. */
const ENVELOPE_VERSION = 1;

/** An ordinary `publish` travelling to a topic's subscribers. */
export interface PublishEnvelope {
  /** Envelope version. */
  readonly v: typeof ENVELOPE_VERSION;
  /** Discriminant. */
  readonly kind: 'msg';
  /** The topic the caller published to. */
  readonly topic: string;
  /** Message id, surfaced to handlers as `MessageMetadata.messageId`. */
  readonly id: string;
  /** The caller's payload. */
  readonly payload: unknown;
  /** The publisher's ordering key, when one was supplied (M106). */
  readonly orderingKey?: string;
  /** The publisher's de-duplication id, when one was supplied (M106). */
  readonly deduplicationId?: string;
  /**
   * The publisher's own headers (M106). A Cloudflare queue has no transport
   * header channel, so they ride the envelope and are surfaced on delivery.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * The producer span's W3C `traceparent`, written by the framework when a
   * telemetry service is registered (V13-210). Framework-owned and never
   * merged with `headers`, so the caller's reserved-name rule is unchanged.
   * @since 0.14.0
   */
  readonly trace?: string;
  /**
   * The W3C `baggage` header value the producer's telemetry accepted against
   * its allowlist, serialized by `common`'s codec. Framework-owned,
   * like {@linkcode PublishEnvelope.trace}.
   * @since 0.14.0
   */
  readonly baggage?: string;
}

/** An RPC request awaiting a correlated reply. */
export interface RequestEnvelope {
  /** Envelope version. */
  readonly v: typeof ENVELOPE_VERSION;
  /** Discriminant. */
  readonly kind: 'rpc-req';
  /** The topic a responder is registered on. */
  readonly topic: string;
  /** Message id, surfaced to the responder as `MessageMetadata.messageId`. */
  readonly id: string;
  /** Correlates the reply back to the waiting caller. */
  readonly correlationId: string;
  /** The reply inbox address — a Durable Object name, never a queue topic. */
  readonly replyTo: string;
  /** The caller's request payload. */
  readonly payload: unknown;
  /**
   * The producer span's W3C `traceparent`, as on {@linkcode PublishEnvelope}.
   * @since 0.14.0
   */
  readonly trace?: string;
  /**
   * The producer's serialized allowlisted `baggage`, as on
   * {@linkcode PublishEnvelope}.
   * @since 0.14.0
   */
  readonly baggage?: string;
}

/**
 * A reply travelling back to its caller.
 *
 * Never carried on the queue: replies reach the caller's isolate through the
 * reply-inbox Durable Object, because a queue can only reach the one Worker
 * configured as its consumer.
 */
export interface ReplyEnvelope {
  /** Envelope version. */
  readonly v: typeof ENVELOPE_VERSION;
  /** Discriminant. */
  readonly kind: 'rpc-reply';
  /** The request this replies to. */
  readonly correlationId: string;
  /** Whether the responder resolved (`true`) or threw (`false`). */
  readonly ok: boolean;
  /** The responder's resolved value, when `ok`. */
  readonly payload?: unknown;
  /** The responder's error message, when not `ok`. */
  readonly error?: string;
}

/** Every envelope a Cloudflare queue carries for this broker. */
export type QueueEnvelope = PublishEnvelope | RequestEnvelope;

/** Reads a candidate's own `kind`, or `undefined` when it is not an object. */
function kindOf(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  return (value as { kind?: unknown }).kind;
}

/** Whether a candidate carries the current version and string `topic`/`id`. */
function hasEnvelopeHead(value: object): boolean {
  const head = value as { v?: unknown; topic?: unknown; id?: unknown };
  return (
    head.v === ENVELOPE_VERSION && typeof head.topic === 'string' && typeof head.id === 'string'
  );
}

/**
 * Builds the body of an ordinary publish.
 *
 * @param topic - The caller's topic
 * @param id - Message id, from `IRuntimeServices.uuid()`
 * @param payload - The caller's payload
 * @param fields - Optional validated ordering key, de-duplication id and
 *   caller headers (M106)
 * @returns The envelope to hand to the producer binding
 * @example
 * ```typescript
 * await producer.send(encodePublishEnvelope('user.created', runtime.uuid(), { id: 7 }));
 * ```
 * @since 0.2.0
 */
export function encodePublishEnvelope(
  topic: string,
  id: string,
  payload: unknown,
  fields?: {
    orderingKey?: string;
    deduplicationId?: string;
    headers?: Readonly<Record<string, string>>;
    trace?: string;
    baggage?: string;
  },
): PublishEnvelope {
  return {
    v: ENVELOPE_VERSION,
    kind: 'msg',
    topic,
    id,
    payload,
    ...(fields?.orderingKey !== undefined ? { orderingKey: fields.orderingKey } : {}),
    ...(fields?.deduplicationId !== undefined ? { deduplicationId: fields.deduplicationId } : {}),
    ...(fields?.headers !== undefined ? { headers: fields.headers } : {}),
    ...(fields?.trace !== undefined ? { trace: fields.trace } : {}),
    ...(fields?.baggage !== undefined ? { baggage: fields.baggage } : {}),
  };
}

/**
 * Surfaces a delivered envelope's ordering and de-duplication fields as the
 * transport headers a handler reads (M106 §3.3).
 *
 * A field that is not a string satisfying the shared id rule, a header entry
 * failing the shared name or value rule, and every caller header when the
 * record holds more than `MAX_PUBLISH_HEADERS` entries are **dropped**, never
 * surfaced: the envelope is a JSON body a foreign producer may have written,
 * and this broker never re-runs the publish-side validator (§3.4).
 *
 * @param envelope - The decoded envelope
 * @returns The headers to attach to `MessageMetadata`
 * @since 0.9.0
 */
export function envelopeHeaders(envelope: QueueEnvelope): Record<string, string> {
  if (envelope.kind !== 'msg') return {};
  const entries: [string, string][] = [];

  // The caller's own headers first, so the framework's two id headers below
  // always win. A caller cannot name those anyway: `x-setu-*` is reserved, so
  // such an entry is dropped here by the same rule the publish side refuses.
  const carried: unknown = envelope.headers;
  if (typeof carried === 'object' && carried !== null && !Array.isArray(carried)) {
    // A record over the publish-side count bound was not written by this
    // broker's publish, so every caller header is dropped rather than a prefix
    // surfaced — the same "fails the shared rules, is dropped" disposition as a
    // bad single entry.
    const carriedEntries = Object.entries(carried as Record<string, unknown>);
    if (carriedEntries.length > MAX_PUBLISH_HEADERS) carriedEntries.length = 0;
    for (const [name, value] of carriedEntries) {
      if (publishHeaderNameProblem(name) !== null) continue;
      if (publishHeaderValueProblem(value) !== null) continue;
      entries.push([name, value as string]);
    }
  }

  if (isValidPublishId(envelope.orderingKey)) {
    entries.push([ORDERING_KEY_HEADER, envelope.orderingKey]);
  }
  if (isValidPublishId(envelope.deduplicationId)) {
    entries.push([DEDUPLICATION_ID_HEADER, envelope.deduplicationId]);
  }
  // `Object.fromEntries`, never assignment: workerd keeps the
  // `Object.prototype.__proto__` setter, which would swallow a `__proto__`
  // header. A later entry for the same name wins, as assignment did.
  return Object.fromEntries(entries);
}

/**
 * Builds the body of an RPC request.
 *
 * @param topic - The topic a responder is registered on
 * @param id - Message id, from `IRuntimeServices.uuid()`
 * @param correlationId - Correlates the reply back to this caller
 * @param replyTo - The reply inbox address the responder delivers to
 * @param payload - The caller's request payload
 * @returns The envelope to hand to the producer binding
 * @since 0.2.0
 */
export function encodeRequestEnvelope(
  topic: string,
  id: string,
  correlationId: string,
  replyTo: string,
  payload: unknown,
  trace?: string,
  baggage?: string,
): RequestEnvelope {
  return {
    v: ENVELOPE_VERSION,
    kind: 'rpc-req',
    topic,
    id,
    correlationId,
    replyTo,
    payload,
    ...(trace !== undefined ? { trace } : {}),
    ...(baggage !== undefined ? { baggage } : {}),
  };
}

/**
 * The `traceparent` a delivered envelope carries, or `null` when it carries
 * none (a string is required; the value itself is validated by the parser).
 *
 * @param envelope - The delivered envelope
 * @returns The carried value, or `null`
 * @since 0.14.0
 */
export function envelopeTrace(envelope: QueueEnvelope): string | null {
  const trace: unknown = (envelope as { trace?: unknown }).trace;
  return typeof trace === 'string' ? trace : null;
}

/**
 * The serialized allowlisted `baggage` a delivered envelope carries, or `null`
 * when it carries none or one over the W3C header bound. Raw non-ASCII
 * members are dropped before parsing. The producer percent-encodes them.
 *
 * @param envelope - The delivered envelope
 * @returns The carried value, or `null`
 * @since 0.14.0
 */
export function envelopeBaggage(envelope: QueueEnvelope): string | null {
  const baggage: unknown = (envelope as { baggage?: unknown }).baggage;
  if (typeof baggage !== 'string' || baggage.length > BAGGAGE_MAX_BYTES) return null;
  const accepted = baggage
    .split(',')
    .filter((member) => !/[^ -~]/.test(member))
    .join(',');
  return accepted === '' ? null : accepted;
}

/**
 * Builds a reply.
 *
 * @param correlationId - The request being replied to
 * @param outcome - The responder's resolved value, or the message it threw
 * @returns The reply envelope to deliver to the caller's inbox
 * @since 0.2.0
 */
export function encodeReplyEnvelope(
  correlationId: string,
  outcome:
    | { readonly ok: true; readonly payload: unknown }
    | {
        readonly ok: false;
        readonly error: string;
      },
): ReplyEnvelope {
  return outcome.ok
    ? { v: ENVELOPE_VERSION, kind: 'rpc-reply', correlationId, ok: true, payload: outcome.payload }
    : { v: ENVELOPE_VERSION, kind: 'rpc-reply', correlationId, ok: false, error: outcome.error };
}

/**
 * Narrows a queue message body to an envelope this broker produced.
 *
 * @param value - The message body, as the platform delivered it
 * @returns Whether it is a readable envelope
 * @since 0.2.0
 */
export function isQueueEnvelope(value: unknown): value is QueueEnvelope {
  return isPublishEnvelope(value) || isRequestEnvelope(value);
}

/**
 * Narrows a queue message body to an ordinary publish.
 *
 * @param value - The message body
 * @returns Whether it is a publish envelope
 * @since 0.2.0
 */
export function isPublishEnvelope(value: unknown): value is PublishEnvelope {
  return kindOf(value) === 'msg' && hasEnvelopeHead(value as object);
}

/**
 * Narrows a queue message body to an RPC request.
 *
 * @param value - The message body
 * @returns Whether it is a request envelope
 * @since 0.2.0
 */
export function isRequestEnvelope(value: unknown): value is RequestEnvelope {
  if (kindOf(value) !== 'rpc-req' || !hasEnvelopeHead(value as object)) return false;
  const candidate = value as { correlationId?: unknown; replyTo?: unknown };
  return typeof candidate.correlationId === 'string' && typeof candidate.replyTo === 'string';
}

/**
 * Narrows a body delivered to a reply inbox to a reply.
 *
 * @param value - The delivered body
 * @returns Whether it is a reply envelope
 * @since 0.2.0
 */
export function isReplyEnvelope(value: unknown): value is ReplyEnvelope {
  if (kindOf(value) !== 'rpc-reply') return false;
  const candidate = value as { v?: unknown; correlationId?: unknown; ok?: unknown };
  return (
    candidate.v === ENVELOPE_VERSION &&
    typeof candidate.correlationId === 'string' &&
    typeof candidate.ok === 'boolean'
  );
}

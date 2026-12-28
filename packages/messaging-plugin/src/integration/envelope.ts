/**
 * The integration-event wire envelope, in both directions: the shape
 * {@linkcode createEnvelope} writes on publish and
 * {@linkcode validateEnvelope} checks before an application handler runs.
 *
 * Producer and consumer share one file so they cannot drift about what a
 * field is called or how it is checked. The envelope is payload data — the
 * whole `message` argument to `IMessageBroker.publish` — never transport
 * headers, because payload is the one channel every broker arm carries.
 *
 * @module
 */
import { describeValueKind } from '@setu-ts/common';
import { callbackAnswers } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';

import { IntegrationEventRejectedError } from '../errors.ts';
import type { IntegrationEventDefinition } from './definition.ts';
import type { IntegrationEventMetadata } from './publish.ts';

/**
 * The wire shape of a published integration event.
 *
 * `occurredAt` is an ISO-8601 **string**, not a `Date`: the in-memory broker's
 * `JsonSerializer` round-trips payloads through `JSON.parse`, so a `Date`
 * would arrive at the consumer as a string regardless of what the producer
 * put in — declaring the field a string is the honest type on every transport.
 * It is named `occurredAt` (not `occurredOn`, the `Date`-typed field the
 * events-plugin `DomainEvent` carries) so the two cannot be conflated.
 *
 * Unknown extra top-level fields are allowed by the consumer's structural
 * check, so an additive envelope change on a later framework version is not a
 * breaking deployment.
 *
 * @typeParam T - The payload type the consuming definition's parser produces
 * @since 0.6.0
 */
export interface IntegrationEventEnvelope<T = unknown> {
  /** Producer-assigned event identity (`runtime.uuid()`). */
  readonly id: string;
  /** The definition's semantic event name. */
  readonly type: string;
  /** The definition's contract version. */
  readonly version: number;
  /** Publish time as an ISO-8601 string (`new Date(runtime.now()).toISOString()`). */
  readonly occurredAt: string;
  /** The event payload, as the producer published it. */
  readonly data: T;
  /** ID of the chain root this event descends from, when propagated. */
  readonly correlationId?: string;
  /** ID of the event that directly caused this one, when propagated. */
  readonly causationId?: string;
  /** ID of the aggregate the event concerns, when supplied. */
  readonly aggregateId?: string;
  /** Version of the aggregate the event concerns, when supplied. */
  readonly aggregateVersion?: number;
}

/**
 * The envelope's optional text fields — the ONE list both directions read, so
 * the producer cannot accept a value the consumer refuses, or the reverse.
 *
 * @internal
 * @since 0.15.0
 */
export const ENVELOPE_TEXT_FIELDS = ['correlationId', 'causationId', 'aggregateId'] as const;

/**
 * Whether a value can be the envelope's `data` once the envelope is
 * serialized as JSON. A JSON serializer drops a key whose value is
 * `undefined`, a function or a symbol, and it calls a value's own `toJSON`
 * before deciding — so a payload, or what its `toJSON` returns, of one of
 * those kinds arrives at the consumer with no `data` at all. Every other
 * value has a JSON form as far as this check is concerned: what a serializer
 * does with a `bigint` is the serializer's business, not the envelope's.
 *
 * `toJSON` is called only when the payload has one, with the key the field is
 * written under — the call a JSON serializer makes.
 *
 * @internal
 * @param payload - The value about to be written as `data`
 * @returns Whether the value survives serialization as a `data` field
 */
function hasJsonForm(payload: unknown): boolean {
  let json = payload;
  if ((typeof payload === 'object' && payload !== null) || typeof payload === 'function') {
    const toJSON = (payload as { readonly toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') json = toJSON.call(payload, 'data') as unknown;
  }
  return json !== undefined && typeof json !== 'function' && typeof json !== 'symbol';
}

/**
 * Builds the outgoing envelope. Internal — the only writer, so the producer
 * side cannot drift from the documented field set.
 *
 * Optional causal fields are **omitted** when their metadata member is absent,
 * never written as `undefined` (`exactOptionalPropertyTypes`).
 *
 * The producer refuses what {@linkcode validateEnvelope} refuses: a text field
 * that is present but not a string (`null` included; an empty string is legal
 * on both sides), and a payload with no JSON form. A refusal names the field
 * or the type — never the value received.
 *
 * @internal
 * @param runtime - Runtime services supplying `uuid()` and `now()`
 * @param definition - The contract being published
 * @param payload - The caller's already-typed payload, carried verbatim
 * @param metadata - Optional causal metadata
 * @returns The envelope to publish
 * @throws {TypeError} When a text field of `metadata` is present and not a
 *   string, when `aggregateVersion` is not a finite number, or when the
 *   payload has no JSON form
 */
export function createEnvelope<T>(
  runtime: IRuntimeServices,
  definition: IntegrationEventDefinition<T>,
  payload: T,
  metadata?: IntegrationEventMetadata,
): IntegrationEventEnvelope<T> {
  // The declared type says a text field is a string; the check reads each one
  // through a widened view, so a caller that bypassed the type is refused too.
  const caused = metadata as { readonly [field: string]: unknown } | undefined;
  for (const field of ENVELOPE_TEXT_FIELDS) {
    const value = caused?.[field];
    if (value !== undefined && typeof value !== 'string') {
      throw new TypeError(
        `publishIntegrationEvent: "${field}" must be a string when supplied; the consumer refuses any other value; received ${describeValueKind(value)}`,
      );
    }
  }
  // `data` is mandatory on the wire, and a JSON serializer DROPS a value with
  // no JSON form — so such a payload publishes cleanly and then arrives with
  // no `data` at all, which every consumer refuses as malformed. On the
  // default in-memory composition that refusal is reported and dropped, so
  // the event vanishes silently. Refuse at the producer, and name the
  // one-character remedy: a payloadless event carries `null`.
  if (!hasJsonForm(payload)) {
    throw new TypeError(
      `publishIntegrationEvent: "${definition.type}" payload has no JSON form, so a serializer would drop it — ` +
        'a payloadless integration event must publish `null` instead',
    );
  }
  // A non-finite number serializes to `null`, so the consumer would receive an
  // aggregate version it cannot use while the producer believes it sent one.
  if (metadata?.aggregateVersion !== undefined && !Number.isFinite(metadata.aggregateVersion)) {
    throw new TypeError(
      `publishIntegrationEvent: "aggregateVersion" must be a finite number; received ${
        typeof metadata.aggregateVersion === 'number'
          ? String(metadata.aggregateVersion)
          : describeValueKind(metadata.aggregateVersion)
      }`,
    );
  }
  return {
    id: runtime.uuid(),
    type: definition.type,
    version: definition.version,
    occurredAt: new Date(runtime.now()).toISOString(),
    data: payload,
    ...(metadata?.correlationId !== undefined ? { correlationId: metadata.correlationId } : {}),
    ...(metadata?.causationId !== undefined ? { causationId: metadata.causationId } : {}),
    ...(metadata?.aggregateId !== undefined ? { aggregateId: metadata.aggregateId } : {}),
    ...(metadata?.aggregateVersion !== undefined
      ? { aggregateVersion: metadata.aggregateVersion }
      : {}),
  };
}

/**
 * An ISO-8601 instant, in the interoperable RFC 3339 profile: a full date, a
 * time to at least seconds, and an explicit UTC designator or numeric offset.
 *
 * `Date.parse` alone is far weaker than the wire contract. It accepts
 * date-only values (`2026-01-01`), implementation-defined formats such as RFC
 * 2822 (`Thu, 01 Jan 1970 00:00:00 GMT`), and — the case that actually
 * corrupts data — a zone-less `2026-01-01T00:00:00`, which every engine reads
 * in its OWN local time. Measured: that string resolves to
 * `2025-12-31T18:30:00.000Z` on a `+05:30` host, so a cross-service event
 * carrying one would mean a different instant on every consumer.
 *
 * The `T` and `Z` are matched case-insensitively because RFC 3339 permits the
 * lowercase forms and some emitters use them; everything else is exact, so an
 * impossible date is then caught by the `Date.parse` check that follows.
 */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

/**
 * Reports whether a string is an ISO-8601 instant this contract accepts.
 *
 * @internal
 * @param value - The candidate timestamp
 * @returns `true` when the value is a well-formed, real instant
 */
function isIsoInstant(value: string): boolean {
  return ISO_INSTANT.test(value) && !Number.isNaN(Date.parse(value));
}

/**
 * Builds the malformed-envelope refusal for one detail.
 * @internal
 */
function malformed(
  definition: IntegrationEventDefinition<unknown>,
  detail: string,
): IntegrationEventRejectedError {
  return new IntegrationEventRejectedError({
    reason: 'malformed',
    topic: definition.topic,
    expectedType: definition.type,
    expectedVersion: definition.version,
    detail,
  });
}

/**
 * Validates the delivered message structurally against the definition.
 * Internal — the only reader, so the consumer side cannot drift from the
 * documented check.
 *
 * Requires the mandatory fields to be present and of the right primitive type
 * (`id`/`type`/`occurredAt` strings, `version` a number, `data` present),
 * checks `type` and `version` for exact equality with the definition, and
 * IGNORES any additional top-level field it does not recognise — a producer on
 * a later framework version may add an envelope field this consumer's build
 * does not know about, and refusing it would make every additive envelope
 * change a coordinated deployment. Payload strictness is `parse`'s job, where
 * the application owns the policy.
 *
 * @internal
 * @param value - The message the broker delivered
 * @param definition - The contract the consumer subscribed with
 * @returns The validated envelope, typed over `unknown` data until parsed
 * @throws {IntegrationEventRejectedError} With reason `'malformed'` when the
 *   value is not an object or a mandatory field is missing or mistyped;
 *   `'type-mismatch'` when `type` differs from the definition; and
 *   `'version-mismatch'` when `version` differs from the definition
 */
export function validateEnvelope(
  value: unknown,
  definition: IntegrationEventDefinition<unknown>,
): IntegrationEventEnvelope<unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw malformed(definition, 'the delivered message is not a JSON object');
  }
  const envelope = value as Record<string, unknown>;
  if (envelope['id'] === undefined) {
    throw malformed(definition, 'the envelope is missing the "id" field');
  }
  if (typeof envelope['id'] !== 'string') {
    throw malformed(definition, 'the "id" field must be a string');
  }
  if (envelope['type'] === undefined) {
    throw malformed(definition, 'the envelope is missing the "type" field');
  }
  if (typeof envelope['type'] !== 'string') {
    throw malformed(definition, 'the "type" field must be a string');
  }
  if (envelope['version'] === undefined) {
    throw malformed(definition, 'the envelope is missing the "version" field');
  }
  if (typeof envelope['version'] !== 'number') {
    throw malformed(definition, 'the "version" field must be a number');
  }
  if (envelope['occurredAt'] === undefined) {
    throw malformed(definition, 'the envelope is missing the "occurredAt" field');
  }
  if (typeof envelope['occurredAt'] !== 'string') {
    throw malformed(definition, 'the "occurredAt" field must be a string');
  }
  if (!isIsoInstant(envelope['occurredAt'])) {
    throw malformed(
      definition,
      `the "occurredAt" field is not an ISO-8601 instant: "${envelope['occurredAt']}"`,
    );
  }
  if (envelope['data'] === undefined) {
    throw malformed(definition, 'the envelope is missing the "data" field');
  }
  // The optional causal fields are typed `string`/`number` on
  // `IntegrationEventEnvelope`, and the consumer hands them to application code
  // (and to `causedBy`, which propagates `correlationId` into the NEXT event).
  // A foreign producer that sends the wrong primitive would otherwise make that
  // declared type a lie, one hop before it is copied onward. The list is the
  // one {@linkcode createEnvelope} checks, so the two cannot drift.
  for (const field of ENVELOPE_TEXT_FIELDS) {
    if (envelope[field] !== undefined && typeof envelope[field] !== 'string') {
      throw malformed(definition, `the "${field}" field must be a string when present`);
    }
  }
  if (
    envelope['aggregateVersion'] !== undefined &&
    (typeof envelope['aggregateVersion'] !== 'number' ||
      !Number.isFinite(envelope['aggregateVersion']))
  ) {
    throw malformed(
      definition,
      'the "aggregateVersion" field must be a finite number when present',
    );
  }
  if (envelope['type'] !== definition.type) {
    throw new IntegrationEventRejectedError({
      reason: 'type-mismatch',
      topic: definition.topic,
      expectedType: definition.type,
      expectedVersion: definition.version,
      detail: `the envelope declares type "${envelope['type']}"`,
    });
  }
  if (envelope['version'] !== definition.version) {
    throw new IntegrationEventRejectedError({
      reason: 'version-mismatch',
      topic: definition.topic,
      expectedType: definition.type,
      expectedVersion: definition.version,
      detail: `the envelope declares version ${envelope['version']}`,
    });
  }
  return envelope as unknown as IntegrationEventEnvelope<unknown>;
}

/** `parse` is synchronous: a promise would pass for the parsed payload. */
const parseAnswer = callbackAnswers('defineIntegrationEvent', 'parse');

/**
 * Runs the definition's parser over a validated envelope's `data`, turning a
 * throw or a promise into the `'parse'` rejection. Internal — the plain and the inbox
 * subscription paths share it, so the two cannot drift about what a parse
 * failure is.
 *
 * @internal
 * @param envelope - The validated envelope
 * @param definition - The contract the consumer subscribed with
 * @returns The parsed payload
 * @throws {IntegrationEventRejectedError} With reason `'parse'`, the parser's
 *   thrown value as `cause`
 */
export function parseEnvelopeData<T>(
  envelope: IntegrationEventEnvelope<unknown>,
  definition: IntegrationEventDefinition<T>,
): T {
  try {
    return parseAnswer.sync(definition.parse(envelope.data));
  } catch (cause) {
    throw new IntegrationEventRejectedError({
      reason: 'parse',
      topic: definition.topic,
      expectedType: definition.type,
      expectedVersion: definition.version,
      detail: `the parse function rejected the payload — ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      cause,
    });
  }
}

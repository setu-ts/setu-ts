/**
 * W3C `traceparent` / `tracestate` / `baggage` header codec and propagation
 * helper, shared by every outbound trace site and by the SDK.
 *
 * This module is a LEAF: it imports nothing, so the SDK may import it at
 * runtime (`@setu-ts/common/trace-headers`) without pulling any other `common`
 * code, the same rule `@setu-ts/common/breaker-window` follows. The
 * `TelemetryContext`-shaped wrappers live in `trace-context.ts`, which
 * re-exports the codec from here.
 *
 * Baggage follows the W3C Baggage grammar and limits: at most 64 members, a
 * total header of at most 8192 bytes, each member at most 4096 bytes, keys
 * from the token charset, values percent-encoded. A malformed member is
 * dropped, never thrown — baggage crosses trust boundaries and a hostile
 * header must not turn propagation into an error path.
 *
 * @module
 * @since 0.14.0
 */

/** The W3C header carrying a trace parent. Exported on `@setu-ts/common` since 0.2.0, in this module since 0.14.0. @since 0.14.0 */
export const TRACEPARENT_HEADER = 'traceparent';

/** The W3C header carrying vendor trace state. Exported on `@setu-ts/common` since 0.2.0, in this module since 0.14.0. @since 0.14.0 */
export const TRACESTATE_HEADER = 'tracestate';

/** The W3C header carrying baggage. @since 0.14.0 */
export const BAGGAGE_HEADER = 'baggage';

/** The most members a baggage list may hold (W3C Baggage). @since 0.14.0 */
export const BAGGAGE_MAX_MEMBERS = 64;

/** The most bytes a serialized baggage header may hold (W3C Baggage). @since 0.14.0 */
export const BAGGAGE_MAX_BYTES = 8192;

/** The most bytes one baggage member (comma-separated entry) may hold. @since 0.14.0 */
export const BAGGAGE_MAX_MEMBER_BYTES = 4096;

/**
 * The span identity fields accepted by {@linkcode contextToTraceparent} and
 * {@linkcode traceHeaders}.
 *
 * Both `TelemetryContext` and `SpanContext` satisfy this structural contract.
 * `TelemetryContext` carries `_opaque`, which the source never reads — the
 * {@linkcode TelemetryContextSource} compatibility overload accepts it.
 *
 * @since 0.14.0
 */
export interface TraceHeaderSource {
  /** Lowercase 32-hex-digit W3C trace identifier. */
  readonly traceId?: string;
  /** Lowercase 16-hex-digit W3C span identifier. */
  readonly spanId?: string;
  /** Lowercase two-hex-digit W3C trace flags. */
  readonly traceFlags?: string;
  /** Raw `tracestate` header value, when the context carries one. */
  readonly tracestate?: string;
}

/**
 * The opaque-marker shape legacy callers pass (a `TelemetryContext` literal).
 * Structural only; no field is read.
 *
 * @since 0.14.0 (exported from `@setu-ts/common` since 0.2.0)
 */
export interface TelemetryContextSource {
  /** The opaque `TelemetryContext` marker legacy callers pass; structural only, never read. */
  readonly _opaque: symbol;
  /** Lowercase 32-hex-digit W3C trace identifier. */
  readonly traceId?: string;
  /** Lowercase 16-hex-digit W3C span identifier. */
  readonly spanId?: string;
  /** Lowercase two-hex-digit W3C trace flags. */
  readonly traceFlags?: string;
  /** Raw `tracestate` header value, when the context carries one. */
  readonly tracestate?: string;
}

/** A parsed, identity-valid `traceparent` value. @since 0.14.0 */
export interface ParsedTraceparent {
  /** Lowercase 32-hex-digit W3C trace identifier. */
  readonly traceId: string;
  /** Lowercase 16-hex-digit W3C span identifier. */
  readonly spanId: string;
  /** Lowercase two-hex-digit W3C trace flags. */
  readonly traceFlags: string;
}

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;
const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';
const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const TRACE_FLAGS_RE = /^[0-9a-f]{2}$/;

/**
 * The W3C Baggage key charset: RFC 7230 token characters — the grammar's
 * `token` production (alphanumerics and `!#$%&'*+-.^_`|~`). `=` and every
 * other non-token character is refused, on read AND on write, so a key can
 * never smuggle a second `=` or a separator into the wire format.
 */
const BAGGAGE_KEY_RE = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;

/**
 * Parses a W3C `traceparent` value into its identity fields. A version newer
 * than `00` is read by its first four fields, as the specification asks;
 * version `ff`, and more fields in version `00`, are invalid.
 *
 * @param header - Header value, or `null` when it is absent
 * @returns The parsed identity, or `null` when the value is absent or invalid
 * @since 0.14.0
 */
export function parseTraceparentValue(header: string | null | undefined): ParsedTraceparent | null {
  if (!header) return null;
  const match = TRACEPARENT_RE.exec(header);
  if (
    !match ||
    match[1] === 'ff' ||
    (match[1] === '00' && match[5] !== undefined) ||
    match[2] === ZERO_TRACE_ID ||
    match[3] === ZERO_SPAN_ID
  ) {
    return null;
  }
  return { traceId: match[2]!, spanId: match[3]!, traceFlags: match[4]! };
}

/**
 * Formats a span context as a W3C `traceparent` value.
 *
 * @param context - The trace context to format
 * @returns A header value, or `null` when the context has no valid identity
 * @since 0.14.0 (exported from `@setu-ts/common` since 0.2.0)
 */
export function contextToTraceparent(context: TraceHeaderSource): string | null;
/** @internal Compatibility overload for existing opaque-context object literals. */
export function contextToTraceparent(context: TelemetryContextSource): string | null;
export function contextToTraceparent(
  context: TraceHeaderSource | TelemetryContextSource,
): string | null {
  const traceId = context.traceId;
  const spanId = context.spanId;
  const traceFlags = context.traceFlags ?? '01';
  if (
    !traceId ||
    !spanId ||
    !TRACE_ID_RE.test(traceId) ||
    !SPAN_ID_RE.test(spanId) ||
    !TRACE_FLAGS_RE.test(traceFlags) ||
    traceId === ZERO_TRACE_ID ||
    spanId === ZERO_SPAN_ID
  ) {
    return null;
  }
  return `00-${traceId}-${spanId}-${traceFlags}`;
}

/**
 * Parses a W3C `baggage` header value into its entries.
 *
 * The W3C Baggage grammar is `key=value` per member, OWS around the separators,
 * and `;`-separated member properties after the value. **Properties are
 * dropped** — this codec carries entries only. The `=` is REQUIRED: a member
 * without one (a bare key, `qux` alone) carries no entry and is dropped,
 * exactly as the real propagators drop it.
 *
 * Dropped, never thrown: members beyond the W3C limits (64 members, 8192
 * header bytes, 4096 bytes per member), members without a `key=value` shape,
 * members whose key is outside the token charset, and duplicate keys (the
 * first wins; OpenTelemetry's propagator keeps the last). A value whose
 * percent-escaping is malformed (a percent sign not followed by two hex
 * digits) is kept raw, undecoded; OpenTelemetry's propagator drops that
 * member instead. Other values are percent-decoded, and re-encoded on write.
 *
 * @param header - Header value, or `null` when it is absent
 * @returns The entries, in header order
 * @since 0.14.0
 */
export function parseBaggage(header: string | null | undefined): Readonly<Record<string, string>> {
  const entries: Record<string, string> = {};
  if (!header) return entries;
  let bytes = 0;
  let members = 0;
  // One pass, left to right; the W3C limits stop the loop, so a hostile
  // header of any length costs bounded work.
  for (const rawMember of header.split(',')) {
    const member = rawMember.trim();
    if (member.length === 0) continue;
    if (member.length > BAGGAGE_MAX_MEMBER_BYTES) continue;
    if (bytes + member.length > BAGGAGE_MAX_BYTES) break;
    if (members >= BAGGAGE_MAX_MEMBERS) break;
    // The W3C grammar requires `key=value`: a member with no `=` is a bare
    // key and is dropped, as the real propagators drop it. The value runs
    // from the `=` to the first `;` (member properties live after it).
    const equals = member.indexOf('=');
    if (equals < 0) continue;
    const semicolon = member.indexOf(';', equals);
    const key = member.slice(0, equals).trim();
    if (!BAGGAGE_KEY_RE.test(key)) continue;
    let value = member.slice(equals + 1, semicolon < 0 ? member.length : semicolon).trim();
    if (value.includes('%')) {
      try {
        value = decodeURIComponent(value);
      } catch {
        // A percent sign that is not valid escaping keeps the value raw.
      }
    }
    if (Object.hasOwn(entries, key)) continue;
    entries[key] = value;
    bytes += member.length + 1;
    members++;
  }
  return entries;
}

/**
 * Serializes entries as a W3C `baggage` header value.
 *
 * Members are written as `key=value`, comma-separated — the shape the W3C
 * grammar and every standard propagator write. Values are percent-encoded
 * (W3C: encode what the header cannot carry); a key outside the token charset
 * — `=` included — is dropped, so the wire format never carries a key a
 * parser would read differently. Entries are written in the record's own
 * order until a limit is reached (64 members, 8192 bytes, 4096 bytes per
 * member) — the rest is dropped. A value that cannot be percent-encoded (a
 * lone surrogate) drops its member. Never throws.
 *
 * @param baggage - The entries to serialize
 * @returns The header value, or `null` when no entry survives the limits
 *   and encoding
 * @since 0.14.0
 */
export function serializeBaggage(baggage: Readonly<Record<string, string>>): string | null {
  const parts: string[] = [];
  let bytes = 0;
  for (const [key, rawValue] of Object.entries(baggage)) {
    if (parts.length >= BAGGAGE_MAX_MEMBERS) break;
    if (!BAGGAGE_KEY_RE.test(key)) continue;
    let value: string;
    try {
      value = encodeURIComponent(rawValue);
    } catch {
      // A lone surrogate cannot be percent-encoded; the member is dropped.
      continue;
    }
    const part = `${key}=${value}`;
    if (part.length > BAGGAGE_MAX_MEMBER_BYTES) continue;
    const next = bytes + part.length + (parts.length > 0 ? 1 : 0);
    if (next > BAGGAGE_MAX_BYTES) break;
    parts.push(part);
    bytes = next;
  }
  return parts.length > 0 ? parts.join(',') : null;
}

/**
 * Builds the W3C propagation headers for an outgoing call: `traceparent`
 * (and `tracestate` when the context carries one), plus `baggage` when entries
 * are supplied.
 *
 * Every outbound site that propagated a hand-built `traceparent` calls this
 * instead, so the trace headers and the baggage header are written by one
 * codec. Only identity-valid contexts produce a `traceparent`; only
 * serializable entries produce a `baggage`.
 *
 * @param context - The span context to propagate
 * @param baggage - Optional baggage entries to carry alongside the trace
 * @returns The headers to merge into the outgoing call, at most three
 * @since 0.14.0
 */
export function traceHeaders(
  context: TraceHeaderSource,
  baggage?: Readonly<Record<string, string>>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const traceparent = contextToTraceparent(context);
  if (traceparent !== null) {
    headers[TRACEPARENT_HEADER] = traceparent;
  }
  if (context.tracestate !== undefined && context.tracestate.length > 0) {
    headers[TRACESTATE_HEADER] = context.tracestate;
  }
  if (baggage !== undefined) {
    const serialized = serializeBaggage(baggage);
    if (serialized !== null) {
      headers[BAGGAGE_HEADER] = serialized;
    }
  }
  return headers;
}

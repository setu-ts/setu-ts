/**
 * W3C Trace Context codec shared by transport integrations.
 *
 * The wire codec itself lives in `trace-headers.ts` — a dependency-free leaf
 * module the SDK imports directly — and is re-exported here unchanged; this
 * file adds the `TelemetryContext`-shaped wrappers on top of it.
 *
 * @module
 * @since 0.2.0
 */

import { TELEMETRY_CONTEXT_OPAQUE, type TelemetryContext } from './services/telemetry.ts';
import {
  contextToTraceparent,
  parseTraceparentValue,
  TRACEPARENT_HEADER,
  TRACESTATE_HEADER,
} from './trace-headers.ts';

export { contextToTraceparent, TRACEPARENT_HEADER, TRACESTATE_HEADER };

/**
 * The span identity fields accepted by {@linkcode contextToTraceparent}.
 *
 * Both `TelemetryContext` and `SpanContext` satisfy this structural contract.
 *
 * @since 0.9.0
 */
export interface TraceparentSource {
  /** Lowercase 32-hex-digit W3C trace identifier. */
  readonly traceId?: string;
  /** Lowercase 16-hex-digit W3C span identifier. */
  readonly spanId?: string;
  /** Lowercase two-hex-digit W3C trace flags. */
  readonly traceFlags?: string;
}

/**
 * Parses a W3C `traceparent` value.
 *
 * @param header - Header value, or `null` when it is absent
 * @returns The parsed context, or an opaque context when invalid
 * @since 0.2.0
 */
export function parseTraceparentToContext(header: string | null): TelemetryContext {
  const parsed = parseTraceparentValue(header);
  if (parsed === null) {
    return { _opaque: TELEMETRY_CONTEXT_OPAQUE };
  }
  return {
    _opaque: TELEMETRY_CONTEXT_OPAQUE,
    traceId: parsed.traceId,
    spanId: parsed.spanId,
    traceFlags: parsed.traceFlags,
  };
}

/**
 * Extracts W3C trace context from web-standard headers.
 *
 * @param headers - Incoming headers
 * @returns The extracted context
 * @since 0.2.0
 */
export function extractContextFromHeaders(headers: Headers): TelemetryContext {
  const context = parseTraceparentToContext(headers.get(TRACEPARENT_HEADER));
  const tracestate = headers.get(TRACESTATE_HEADER);
  return tracestate ? { ...context, tracestate } : context;
}

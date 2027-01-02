/**
 * Hides the user and password of an address in what a span exports. A
 * connection error often quotes the whole address it failed to reach.
 *
 * @module
 * @since 0.15.0
 */

import type { Span, SpanProcessor } from '@opentelemetry/sdk-trace';
import { maskUrlUserinfo } from '@setu-ts/common';

/**
 * Masks the addresses in one attribute value.
 *
 * @param value - The attribute's value
 * @returns The value, with the user and password of every address replaced
 * @internal
 */
export function maskAttribute<T>(value: T): T {
  if (typeof value === 'string') return maskUrlUserinfo(value) as T;
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'string' ? maskUrlUserinfo(item) : item)) as T;
  }
  return value;
}

/**
 * An error as a span records it: the same error when nothing had to be hidden,
 * else a copy of what the exception event carries.
 *
 * A numeric `code` (a gRPC status) is dropped: the OpenTelemetry SDK takes
 * `exception.code` as `exception.type` when it exists, so a gRPC error would
 * be recorded as `5` instead of its name. A text code (`ECONNREFUSED`) stays,
 * as it is the type the SDK records today.
 *
 * @param error - The error
 * @returns The error to record
 * @internal
 */
export function maskException(error: Error): Error {
  const { name, message, stack } = error;
  const code = (error as { readonly code?: unknown }).code;
  const numeric = typeof code === 'number';
  const maskedMessage = maskAttribute(message);
  const maskedStack = maskAttribute(stack);
  if (maskedMessage === message && maskedStack === stack && !numeric) return error;
  const copy = new Error(maskedMessage);
  copy.name = name;
  if (maskedStack === undefined) delete copy.stack;
  else copy.stack = maskedStack;
  return numeric || code === undefined ? copy : Object.assign(copy, { code });
}

/** Masks each value of an attribute record in place. */
function maskRecord(attributes: Record<string, unknown> | undefined): void {
  if (attributes === undefined) return;
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value === 'string' || Array.isArray(value)) attributes[key] = maskAttribute(value);
  }
}

/**
 * Masks every span of the built-in provider as it ends, those of the
 * instrumentation libraries included, before the exporter reads it.
 *
 * @returns The processor, to be placed before the exporting one
 * @internal
 */
export function addressMaskingProcessor(): SpanProcessor {
  return {
    onStart(): void {},
    onEnding(span: Span): void {
      if (span.name.includes('://')) span.updateName(maskUrlUserinfo(span.name));
      maskRecord(span.attributes);
      for (const event of span.events) maskRecord(event.attributes);
      const { code, message } = span.status;
      if (message?.includes('://')) span.setStatus({ code, message: maskUrlUserinfo(message) });
    },
    onEnd(): void {},
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
}

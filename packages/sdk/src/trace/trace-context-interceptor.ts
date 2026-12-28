/**
 * SDK trace-context request interceptor.
 *
 * The propagation headers — `traceparent` (and `tracestate` when the source
 * reports one) beside the source's `baggage` — come from the dependency-free
 * `@setu-ts/common/trace-headers` leaf, so the SDK writes the
 * W3C headers with the same codec every framework site uses instead of its
 * own mirror of the validation.
 *
 * @module
 */

import { callbackAnswers, optionChecks } from '@setu-ts/common/checks';
import type { SpanContext } from '@setu-ts/common';
import { traceHeaders, type TraceHeaderSource } from '@setu-ts/common/trace-headers';

import type { ClientRequestInterceptor } from '../http/contracts.ts';

/**
 * Creates an interceptor that propagates the active W3C trace parent — and the
 * baggage the active telemetry context carries.
 *
 * The source is read for every request. An existing header of the same name
 * wins. Missing or malformed span identities are ignored; baggage arrives
 * already allowlisted by the telemetry plugin, and is written only when the
 * source reports entries.
 *
 * @param source - Provider of the currently active span, and of its allowlisted
 *   baggage
 * @returns A request interceptor
 * @since 0.9.0
 */
export function createTraceContextInterceptor(source: {
  readonly activeSpanContext?: () => SpanContext | undefined;
  /**
   * The active telemetry context's allowlisted W3C baggage entries, when the
   * application wires a provider that can report them.
   * @since 0.14.0
   */
  readonly activeBaggage?: () => Readonly<Record<string, string>> | undefined;
}): ClientRequestInterceptor {
  const checks = optionChecks('sdk');
  // Both members are optional, so a function counts only when it carries one of them.
  if (
    typeof source !== 'function' ||
    !('activeSpanContext' in source || 'activeBaggage' in source)
  ) {
    checks.required.object('source', source);
  }
  const activeSpanContext = checks.func('activeSpanContext', source.activeSpanContext);
  const activeBaggage = checks.func('activeBaggage', source.activeBaggage);
  const spanAnswers = callbackAnswers('sdk', 'activeSpanContext');
  const baggageAnswers = callbackAnswers('sdk', 'activeBaggage');
  return (ctx): void => {
    // A caller-supplied `traceparent` means the caller owns the propagation
    // context: adding our active baggage beside their trace would misattribute
    // the entries to a trace we know nothing about.
    if (ctx.headers.has('traceparent')) return;
    const active = spanAnswers.sync(activeSpanContext?.call(source));
    if (active === undefined) return;
    const baggage = baggageAnswers.sync(activeBaggage?.call(source));
    const headers = traceHeaders(
      active as TraceHeaderSource,
      baggage !== undefined && Object.keys(baggage).length > 0 ? baggage : undefined,
    );
    for (const [name, value] of Object.entries(headers)) {
      if (!ctx.headers.has(name)) ctx.headers.set(name, value);
    }
  };
}

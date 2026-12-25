/**
 * The request-state key of the server span.
 *
 * @module
 * @since 0.15.0
 */

/**
 * The key the telemetry plugin stores the request's server span under on
 * `ctx.state`. Read it as `ctx.state.get(TELEMETRY_SPAN_KEY) as ISpan | undefined`.
 * The span may already have ended for middleware that runs outside the
 * telemetry middleware; its `spanContext()` still names the trace.
 *
 * `@setu-ts/telemetry-plugin` re-exports it.
 *
 * @since 0.15.0
 */
export const TELEMETRY_SPAN_KEY = 'telemetry-plugin:span';

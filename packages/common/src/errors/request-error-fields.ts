/**
 * The fields of a log line about a request that failed. The kernel and
 * `errorHandler` both write such lines, and a log query must find them by the
 * same names.
 *
 * @module
 * @since 0.15.0
 */
import type { IRequestContext } from '../http.ts';
import { createRedactionService } from '../redaction/redaction-service.ts';
import type { LogMetadata } from '../services/logger.ts';
import type { ISpan } from '../services/telemetry.ts';
import { TELEMETRY_SPAN_KEY } from '../telemetry-span-key.ts';
import { describeError } from './describe-error.ts';
import { ResponseSchemaError } from './response-schema.ts';
import { serializeError } from './serialize-error.ts';
import { withoutStacks } from './without-stacks.ts';

/** Masks URL userinfo in every string, for a sink that has no redaction. */
const URL_USERINFO_MASK = createRedactionService({ fields: {} });

/**
 * Builds the fields of an error line for one request:
 *
 * - `requestId`, `method`, `path`, and the served `status`;
 * - `trace_id` and `span_id` of the request, when telemetry recorded it. The
 *   line is written after the request's span has ended, so a logger cannot
 *   find them by itself;
 * - `error`, the error as one line of text, and its `cause`, `errors` and
 *   `classifiers` when it has them;
 * - `stack`, for a status of 500 or more. A client's mistake can repeat with
 *   every request, and its frames say nothing about it;
 * - `route`, `responseStatus` and `issues`, for an answer that did not match
 *   its declared schema. No value of the body is included.
 *
 * Credentials in addresses are masked in every text.
 *
 * @param ctx - The request
 * @param error - What was thrown
 * @param status - The status the client gets
 * @returns The fields, ready for a logger or for `runtime.reportError`
 * @since 0.15.0
 */
export function requestErrorFields(
  ctx: IRequestContext,
  error: unknown,
  status: number,
): LogMetadata {
  const serialized = serializeError(error);
  const {
    name: _name,
    message: _message,
    ...details
  } = status < 500 ? withoutStacks(serialized) : serialized;
  return {
    requestId: ctx.id,
    method: ctx.request.method,
    ...URL_USERINFO_MASK.redactRecord({ path: ctx.request.path }),
    status,
    ...requestTraceFields(ctx),
    error: describeError(error),
    ...URL_USERINFO_MASK.redactRecord(details),
    ...(error instanceof ResponseSchemaError
      ? {
          route: error.route,
          responseStatus: error.status,
          issues: error.issues.map((issue) => issue.path),
        }
      : {}),
  };
}

/**
 * The `trace_id` and `span_id` of a request, for a log line that is written
 * after its span has ended.
 *
 * @param ctx - The request
 * @returns The two fields, or none when telemetry did not record the request
 * @since 0.15.0
 */
export function requestTraceFields(ctx: IRequestContext): LogMetadata {
  try {
    const span = ctx.state.get(TELEMETRY_SPAN_KEY) as ISpan | undefined;
    const context = span?.spanContext();
    // A span that records nothing has an id of zeros, which joins nothing.
    if (context === undefined || /^0*$/.test(context.traceId)) return {};
    return { trace_id: context.traceId, span_id: context.spanId };
  } catch {
    // The span is an exchangeable service's object: the error line matters more.
    return {};
  }
}

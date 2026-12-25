/**
 * Flushes a batching span processor at the end of each request on a platform
 * that may stop once the response is done.
 *
 * @module
 * @since 0.15.0
 */

import type { IRuntimeServices } from '@setu-ts/common';
import { keepAlive } from '../exporters/reporting-exporter.ts';

/** The ended span's fields this file reads. */
interface EndedSpan {
  readonly parentSpanContext?: { readonly isRemote?: boolean };
  spanContext(): { readonly traceFlags: number };
}

/**
 * Creates a processor that hands a `forceFlush()` of `batch` to `waitUntil`
 * when a span without a local parent ends: the server span of a request, or
 * the consumer span of a queue delivery. It must come after `batch` in the
 * provider's list, so that the span is already in the batch.
 *
 * @param batch - The batching processor
 * @param runtime - The runtime services holding `waitUntil`
 * @returns A span processor
 * @internal
 */
export function requestFlushProcessor(
  batch: { forceFlush(): Promise<void> },
  runtime: Pick<IRuntimeServices, 'waitUntil'>,
): {
  onStart(): void;
  onEnd(span: EndedSpan): void;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
} {
  return {
    onStart(): void {},
    onEnd(span: EndedSpan): void {
      const parent = span.parentSpanContext;
      if (parent !== undefined && parent.isRemote !== true) return;
      // An unsampled span never entered the batch.
      if ((span.spanContext().traceFlags & 1) === 0) return;
      keepAlive(runtime, batch.forceFlush());
    },
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
}

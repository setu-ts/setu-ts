/**
 * Tells when the body of a streamed answer has ended, for whoever measures or
 * logs a request.
 *
 * @module
 * @since 0.15.0
 */
import type { IResponse } from '../http.ts';

/**
 * How a streamed body ended: `sent` whole, `failed` because its source threw,
 * or `cancelled` because the client left or nobody read it.
 *
 * @since 0.15.0
 */
export type ResponseEnd = 'sent' | 'failed' | 'cancelled';

/** The listeners of a body that is already observed, so that it is wrapped once. */
const LISTENERS = new WeakMap<ReadableStream<Uint8Array>, ((end: ResponseEnd) => void)[]>();

/**
 * Calls `listener` once when the streamed body of a response ends. Call it
 * after `next()`, when the answer is known. The stream does not hold the
 * shutdown drain because of it, unlike one with a `ctx.defer` cleanup.
 *
 * Code that replaces a streamed answer with another stream has to cancel the
 * first one. Nobody reads or ends it otherwise, so `listener` is never called.
 *
 * @param response - The response
 * @param listener - Gets how the body ended; what it throws is ignored
 * @returns `false` for an answer that is not streamed, which is complete
 *   already; the listener is then not called
 * @since 0.15.0
 */
export function onResponseEnd(response: IResponse, listener: (end: ResponseEnd) => void): boolean {
  const snapshot = response.snapshot();
  if (!snapshot.streaming || snapshot.body.locked) return false;
  const known = LISTENERS.get(snapshot.body);
  if (known !== undefined) {
    known.push(listener);
    return true;
  }
  const listeners = [listener];
  const observed = observe(snapshot.body, listeners);
  LISTENERS.set(observed, listeners);
  response.stream(
    observed,
    snapshot.trailers === undefined ? undefined : { trailers: snapshot.trailers },
  );
  return true;
}

/** Passes a body on chunk by chunk and reports its end once. */
function observe(
  body: ReadableStream<Uint8Array>,
  listeners: ((end: ResponseEnd) => void)[],
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const report = (end: ResponseEnd): void => {
    for (const listener of listeners.splice(0)) {
      try {
        listener(end);
      } catch {
        // Measuring an answer must not break it.
      }
    }
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller): Promise<void> {
        try {
          const chunk = await reader.read();
          if (!chunk.done) return controller.enqueue(chunk.value);
          report('sent');
          controller.close();
        } catch (error) {
          report('failed');
          controller.error(error);
        }
      },
      cancel(reason: unknown): Promise<void> {
        report('cancelled');
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

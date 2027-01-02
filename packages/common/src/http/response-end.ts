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

/** The bodies that are already observed, so that each is wrapped once. */
const OBSERVED = new WeakMap<ReadableStream<Uint8Array>, ObservedBody>();

/** Gets how a body ended and, for `failed`, the error of its source. */
type ResponseEndListener = (end: ResponseEnd, error?: unknown) => void;

/** Who waits for the end of a body, and that end once it is known. */
interface ObservedBody {
  readonly listeners: ResponseEndListener[];
  ended?: readonly [ResponseEnd, unknown];
}

/**
 * Calls `listener` once when the streamed body of a response ends. Call it
 * after `next()`, when the answer is known. The stream does not hold the
 * shutdown drain because of it, unlike one with a `ctx.defer` cleanup.
 *
 * Code that replaces a streamed answer with another stream has to cancel the
 * first one. Nobody reads or ends it otherwise, so `listener` is only called if
 * its source fails.
 *
 * @param response - The response
 * @param listener - Gets how the body ended and, for `failed`, the error of its source; what the
 *   listener throws is ignored
 * @returns `false` for an answer that is not streamed, which is complete
 *   already; the listener is then not called
 * @since 0.15.0
 */
export function onResponseEnd(
  response: IResponse,
  listener: (end: ResponseEnd, error?: unknown) => void,
): boolean {
  const snapshot = response.snapshot();
  if (!snapshot.streaming || snapshot.body.locked) return false;
  const known = OBSERVED.get(snapshot.body);
  if (known !== undefined) {
    known.listeners.push(listener);
    // A source can fail before the next middleware asks.
    if (known.ended !== undefined) tell(known, ...known.ended);
    return true;
  }
  const state: ObservedBody = { listeners: [listener] };
  const observed = observe(snapshot.body, state);
  OBSERVED.set(observed, state);
  response.stream(
    observed,
    snapshot.trailers === undefined ? undefined : { trailers: snapshot.trailers },
  );
  return true;
}

/** Tells every waiting listener, once each. */
function tell(state: ObservedBody, end: ResponseEnd, error: unknown): void {
  for (const listener of state.listeners.splice(0)) {
    try {
      listener(end, error);
    } catch {
      // Measuring an answer must not break it.
    }
  }
}

/** Passes a body on chunk by chunk and reports its end once. */
function observe(
  body: ReadableStream<Uint8Array>,
  state: ObservedBody,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const report = (end: ResponseEnd, error?: unknown): void => {
    state.ended ??= [end, error];
    tell(state, ...state.ended);
  };
  let reading: Promise<void> = Promise.resolve();
  const pump = async (controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
    const chunk = await reader.read().catch(() => undefined);
    if (chunk === undefined) return;
    if (!chunk.done) return controller.enqueue(chunk.value);
    report('sent');
    controller.close();
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller): void {
        // Also seen while nobody reads: a client that stopped reading asks for no chunk.
        void reader.closed.catch(async (error: unknown) => {
          // A read that already received bytes hands them on first. It rejects
          // when the reader has left by then.
          await reading.catch(() => undefined);
          report('failed', error);
          controller.error(error);
        });
      },
      pull: (controller) => (reading = pump(controller)),
      cancel(reason: unknown): Promise<void> {
        report('cancelled');
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

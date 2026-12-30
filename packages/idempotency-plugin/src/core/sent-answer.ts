/**
 * The answer a request was given, kept for the record of a claimed key.
 *
 * A time limit can answer while the handler is still running. The handler then
 * writes to the same `ctx.response`, so by the time the key is settled the
 * response no longer holds the answer that was sent.
 *
 * @module
 */
import type { IRequestContext, ResponseSnapshot } from '@setu-ts/common';

/** Holds the `504` one request was answered with; empty when it was not one. */
export interface SentAnswer {
  /** The `504`, set by {@linkcode keepSentAnswer}. */
  timeout?: ResponseSnapshot;
}

/** Where the middleware leaves the holder. */
const SENT_ANSWER_STATE_KEY = 'idempotency-plugin:sent-answer';

/**
 * Leaves a holder on a request whose key was claimed.
 *
 * @param ctx - The request
 * @returns The holder
 */
export function awaitSentAnswer(ctx: IRequestContext): SentAnswer {
  // Two `idempotent()` layers on one request share its answer.
  const present = ctx.state.get(SENT_ANSWER_STATE_KEY) as SentAnswer | undefined;
  if (present !== undefined) return present;
  const holder: SentAnswer = {};
  ctx.state.set(SENT_ANSWER_STATE_KEY, holder);
  return holder;
}

/**
 * The plugin's `onResponse` hook: keeps the `504` that answers a request
 * with a holder. The kernel runs it when the middleware chain has answered, whether or
 * not the handler is still running.
 *
 * @param ctx - The request
 */
export function keepSentAnswer(ctx: IRequestContext): void {
  const holder = ctx.state.get(SENT_ANSWER_STATE_KEY) as SentAnswer | undefined;
  if (holder === undefined) return;
  const answer = ctx.response.snapshot();
  if (answer.status !== 504) return;
  // The copy matters: a snapshot reads its headers from the live response. A
  // streamed body is never stored, so its place is taken by an empty stream
  // rather than by the one being sent.
  const headers = new Headers(answer.headers);
  holder.timeout = answer.streaming
    ? { streaming: true, status: 504, headers, body: new ReadableStream<Uint8Array>() }
    : { streaming: false, status: 504, headers, body: answer.body };
}

/**
 * Shared middleware-chain executor — classic next()-chaining with a
 * double-`next` guard and defense-in-depth against a stage that responds
 * AND calls `next()`.
 *
 * Both the global pipeline ({@linkcode MiddlewarePipeline}) and the
 * per-route middleware chain (dispatched from the application) delegate to
 * this helper so the chaining semantics are defined in exactly one place
 * (AI_GUIDELINES §11.1 — DRY).
 *
 * @module
 */
import type { DiagnosticsEventOutcome, IRequestContext, MiddlewareFunction } from '@setu-ts/common';

import { isPromiseLike } from '@setu-ts/common';
import type { ResponseBuilder } from '../context/response.ts';
import { monotonicElapsed } from '../diagnostics/projection.ts';

/**
 * One executed stage's completion record, reported in actual completion order.
 * Skipped stages (the defense-in-depth early returns) emit no record.
 *
 * @since 0.8.0
 */
export interface ChainStageObservation {
  /** 0-based index of the stage in the chain it was registered in. */
  readonly position: number;
  /** How the stage completed. */
  readonly outcome: Extract<
    DiagnosticsEventOutcome,
    'ok' | 'error' | 'short-circuit' | 'downstream-skipped'
  >;
  /** Monotonic start offset, or `null` when no runtime clock is available. */
  readonly startedAtMs: number | null;
  /** Inclusive monotonic elapsed ms (including downstream `next()` work). */
  readonly durationMs: number | null;
}

/**
 * The diagnostics observer the application passes to instrument a chain. The
 * clock is injected because observation must not read ambient time.
 *
 * @since 0.8.0
 */
export interface ChainObserver {
  /** Monotonic clock; returns `null` when no runtime clock is available. */
  readonly clock: () => number | null;
  /** Called once per EXECUTED stage, in completion order. */
  readonly onStage: (observation: ChainStageObservation) => void;
}

/**
 * Executes a chain of middleware with classic `next()`-chaining semantics.
 *
 * Each middleware receives a `next` function that advances to the next
 * stage. A stage that returns without calling `next()` short-circuits the
 * chain — subsequent stages and the terminal are not invoked. As
 * defense-in-depth, before invoking the next stage (and before the
 * terminal) the executor also checks `ResponseBuilder.ended` on
 * `ctx.response`: if a stage has already produced a terminal response
 * (e.g. called `json()`), downstream stages are skipped even if that
 * stage incorrectly called `next()`.
 *
 * @param chain - The ordered middleware functions to execute
 * @param ctx - The request context (its `response` is a {@linkcode ResponseBuilder})
 * @param terminal - Called when every middleware has called `next()`
 * @param names - Optional diagnostic names, positionally matching `chain`, used
 * to identify the offending stage in the double-`next()` error. The global
 * pipeline supplies the names registered through `MiddlewareOptions.name`;
 * route-level chains have none and fall back to the function's own name.
 * @param observer - Optional diagnostics observer. When absent the executor
 * performs no additional work beyond the original path; when present, each
 * stage's completion is observed inline without changing dispatch semantics —
 * a throw is recorded and re-thrown with its identity intact, and the
 * `downstream-skipped` outcome records a stage that called `next()` after the
 * response had already ended.
 * @param checkResponseShape - Whether a stage can leave a failed response shape check
 * @param onLost - Told about an error of `next()` that a stage can no longer pass on, because it
 * finished without awaiting it
 * @returns A promise settling when the chain completes; a stage or terminal
 * that throws synchronously rejects it rather than throwing to the caller
 * @throws {Error} If `next()` is called multiple times within a single middleware
 * @since 0.1.0
 */
export function executeChain(
  chain: readonly MiddlewareFunction[],
  ctx: IRequestContext,
  terminal: () => Promise<void>,
  names?: readonly string[],
  observer?: ChainObserver,
  checkResponseShape = false,
  onLost?: LostErrorReporter,
): Promise<void> {
  return observer === undefined
    ? executeUnobserved(chain, ctx, terminal, names, checkResponseShape, onLost)
    : executeObserved(chain, ctx, terminal, names, observer, checkResponseShape, onLost);
}

/** Gets an error that no stage and no caller will see. @internal */
export type LostErrorReporter = (ctx: IRequestContext, error: unknown) => void;

/**
 * Keeps a rejected `next()` that nobody awaited within its request, and reports its error when the
 * stage that called it has already finished. The caller still gets the original promise, so an
 * awaiting stage gets the error.
 *
 * @param promise - What `next()` returns
 * @param stage - What the stage returned, or `undefined` while it runs or when it threw
 */
function guardNext(
  promise: Promise<void>,
  stage: () => { readonly result: unknown } | undefined,
  ctx: IRequestContext,
  onLost: LostErrorReporter | undefined,
): void {
  promise.catch((error: unknown) => {
    const returned = stage();
    if (onLost === undefined || returned === undefined || returned.result === promise) return;
    // A stage that had finished runs its reaction before the check queued after it. One that this
    // very rejection wakes up finishes later, and handles the error itself.
    let finished = false;
    Promise.resolve(returned.result).then(
      () => {
        finished = true;
      },
      () => undefined,
    );
    queueMicrotask(() => {
      if (finished) onLost(ctx, error);
    });
  });
}

const SETTLED: Promise<void> = Promise.resolve();

/**
 * Defense in depth: stop once a prior stage has ended the response. The
 * check is guarded so callers passing a minimal context (e.g. the pipeline
 * unit tests with an empty object) don't crash on a missing `response` —
 * only a real ResponseBuilder exposes `ended`.
 */
function responseEnded(ctx: IRequestContext): boolean {
  const response = ctx.response as Partial<ResponseBuilder> | undefined;
  return typeof response?.ended === 'boolean' ? response.ended : false;
}

/** The error a stage gets when it calls `next()` a second time. */
function doubleNextError(
  names: readonly string[] | undefined,
  position: number,
  fn: MiddlewareFunction,
): Error {
  // Prefer the name registered via `MiddlewareOptions.name`, then the
  // function's own name. `fn.name` is ALWAYS a string — `''` for an
  // anonymous function — so `??` never fell back and the message read
  // "…in middleware " with a blank name. `||` is the correct operator.
  const label = names?.[position] || fn.name || '<anonymous>';
  return new Error(`next() called multiple times in middleware ${label}`);
}

/**
 * The dispatch path when no diagnostics observer is attached — every request
 * unless diagnostics are enabled. A shaping stage checks the kept response
 * before returning to its caller. Other stages return their own promises.
 */
function executeUnobserved(
  chain: readonly MiddlewareFunction[],
  ctx: IRequestContext,
  terminal: () => Promise<void>,
  names: readonly string[] | undefined,
  checkResponseShape: boolean,
  onLost: LostErrorReporter | undefined,
): Promise<void> {
  let index = 0;
  const response = ctx.response as Partial<ResponseBuilder> | undefined;
  const verifyResponse = checkResponseShape
    ? (): void => response?.assertResponseShape?.()
    : undefined;
  const dispatch = (): Promise<void> => {
    // Defense in depth: a prior stage ended the response — run neither the
    // next stage nor the terminal.
    if (responseEnded(ctx)) return SETTLED;
    if (index >= chain.length) {
      try {
        return Promise.resolve(terminal());
      } catch (error) {
        return Promise.reject(error);
      }
    }
    const fn = chain[index]!;
    const position = index;
    index++;
    let nextCalled = false;
    let stage: { readonly result: unknown } | undefined;
    const next = (): Promise<void> => {
      if (nextCalled) throw doubleNextError(names, position, fn);
      nextCalled = true;
      const promise = dispatch();
      guardNext(promise, () => stage, ctx, onLost);
      return promise;
    };
    try {
      const result = fn(ctx, next);
      stage = { result };
      if (verifyResponse === undefined) return Promise.resolve(result) as Promise<void>;
      if (isPromiseLike(result)) {
        return Promise.resolve(result).then((value) => {
          verifyResponse();
          return value;
        }) as Promise<void>;
      }
      verifyResponse();
      return Promise.resolve(result) as Promise<void>;
    } catch (error) {
      return Promise.reject(error);
    }
  };
  return dispatch();
}

/** The dispatch path with a diagnostics observer: every stage's completion is recorded. */
async function executeObserved(
  chain: readonly MiddlewareFunction[],
  ctx: IRequestContext,
  terminal: () => Promise<void>,
  names: readonly string[] | undefined,
  observer: ChainObserver,
  checkResponseShape: boolean,
  onLost: LostErrorReporter | undefined,
): Promise<void> {
  let index = 0;

  const elapsed = (startedAtMs: number | null): number | null =>
    monotonicElapsed(observer.clock, startedAtMs);

  const run = async (): Promise<void> => {
    if (index >= chain.length) {
      // Defense in depth: do not run the terminal if a prior stage
      // already ended the response.
      if (responseEnded(ctx)) {
        return;
      }
      await terminal();
      return;
    }
    // Defense in depth: a prior stage ended the response — stop.
    if (responseEnded(ctx)) {
      return;
    }
    const fn = chain[index]!;
    const position = index;
    index++;
    let nextCalled = false;
    let downstreamSkipped = false;
    let stage: { readonly result: unknown } | undefined;
    const next: () => Promise<void> = () => {
      if (nextCalled) throw doubleNextError(names, position, fn);
      nextCalled = true;
      if (responseEnded(ctx)) {
        // The stage called next() after ending the response; run()'s own
        // ended check below will skip the downstream. Recorded for the
        // caller's completion record — the outcome, not a new behavior.
        downstreamSkipped = true;
      }
      const promise = run();
      guardNext(promise, () => stage, ctx, onLost);
      return promise;
    };
    const startedAtMs = observer.clock();
    try {
      const result = fn(ctx, next);
      stage = { result };
      await result;
      if (checkResponseShape) {
        (ctx.response as Partial<ResponseBuilder> | undefined)?.assertResponseShape?.();
      }
    } catch (error) {
      observer.onStage({
        position,
        outcome: 'error',
        startedAtMs,
        durationMs: elapsed(startedAtMs),
      });
      throw error;
    }
    observer.onStage({
      position,
      outcome: !nextCalled ? 'short-circuit' : downstreamSkipped ? 'downstream-skipped' : 'ok',
      startedAtMs,
      durationMs: elapsed(startedAtMs),
    });
  };

  await run();
}

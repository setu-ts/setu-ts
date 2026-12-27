/**
 * Job executor with retry and backoff.
 *
 * Runs the handler, and on rejection with `attempt < retry.limit`
 * waits the computed backoff in bounded, due-checked timer chunks and retries.
 * At `attempt === retry.limit` it gives up.
 *
 * @module
 */
import type {
  IIngressBehavior,
  ILogger,
  IngressContext,
  IRuntimeServices,
  RetryOptions,
  ScheduledJob,
  SchedulerJobHandler,
  TimerHandle,
} from '@setu-ts/common';
import { composeBehaviorChain, isAbortRejection, JobTimeoutError } from '@setu-ts/common';
import { SchedulerShutdownError } from '../errors.ts';
import { computeBackoffMs } from '../retry/retry-handler.ts';
import { sleepUntil } from '../timers/bounded-timer.ts';
import type { SchedulerAttemptObserver } from '../diagnostics/scheduler-observations.ts';

/**
 * The handlers {@linkcode withIngressBehaviors} returned (M98k). Such a
 * function is the behaviour CHAIN, not the application's handler: a
 * behaviour may decline the dispatch, call `next()` more than once, or call
 * it after its own step returned, so {@linkcode run} must not treat invoking
 * the chain as a handler attempt. The chain measures the handler itself,
 * through {@linkcode invokeHandler}.
 */
const CHAIN_WRAPPED = new WeakSet<object>();

/**
 * The attempt observer's `begin` for each OBSERVED job object, registered by
 * {@linkcode run}. Every handler invocation for that job — however many the
 * chain makes, and whenever it makes them — begins and settles its own
 * attempt. Only an observed dispatch registers one, so an unobserved
 * dispatch pays one `WeakMap.get` and no allocation.
 */
const ATTEMPT_BEGINS = new WeakMap<object, () => (succeeded: boolean, error?: unknown) => void>();

/**
 * How a call site adopts the handler's result when UNOBSERVED. The observed
 * path adopts it with the same operation, so observation does not change
 * which accessors the adoption reads, when a thenable's `then` runs, or
 * whether a malformed value throws synchronously or rejects. On the
 * `'await'` path it also does not change which `then` a native promise is
 * subscribed through; on the `'resolve'` path what the caller RECEIVES
 * differs — see the K1 note at {@linkcode invokeHandler}.
 *
 * - `'await'` — the value is handed to `await` (the executor's direct
 *   dispatch, and the zero-behaviour chain dispatch, whose raw result the
 *   executor awaits).
 * - `'resolve'` — the value is handed to `Promise.resolve` (the behaviour
 *   chain's terminal step).
 */
type Adoption = 'await' | 'resolve';

/**
 * Invokes the application's handler — the one place it runs — adopting its
 * result exactly as the unobserved call site does. For an OBSERVED job it
 * also records that invocation as one attempt, settled by the adopted
 * result: fulfilled, rejected, or a synchronous throw from the handler or
 * from the adoption itself.
 *
 * Settlement never subscribes through a result's own `then`: the `'await'`
 * form is a plain `await` inside an async function, and the `'resolve'`
 * form attaches through the intrinsic `Promise.prototype.then` to the
 * promise `Promise.resolve` produced. On the `'resolve'` path the caller
 * receives a promise that settles with the handler's own value or error; on
 * the `'await'` path — whose only consumer, the executor, discards the value
 * — it settles with the handler's error, or with nothing. Either way an
 * ignored rejection is still reported as unhandled — observation never
 * marks it handled.
 *
 * Known, accepted difference (audit K1, maintainer-accepted 2026-09-29):
 * on the `'resolve'` path the observed call returns that DERIVED promise,
 * not the one `Promise.resolve` produced, so a behaviour holding `next()`'s
 * return value can tell: it is not identical to the handler's promise,
 * carries none of that promise's own properties, settles one microtask
 * later, and is not subscribed through a handler-promise's own `then`
 * override. Returning the adopted promise itself would need a side
 * reaction to observe it, and that marks its rejection handled — turning a
 * rejection a behaviour ignores (a process-level unhandled rejection when
 * unobserved) into a silent one when observed. The derived promise is the
 * lesser difference.
 *
 * Scope of the guarantee (audits K2–K5; maintainer decision 2026-09-29).
 * An ORDINARY handler result is `undefined`, a primitive, or an unmodified
 * native promise that fulfils with `undefined` or a primitive or rejects —
 * with no `then` added to the built-in prototypes. For ordinary results:
 *
 * - IDENTICAL observed and unobserved: the value or error `next()` settles
 *   with (pinned by off/on tests), whether the executor retries, and
 *   whether an ignored rejection is reported as unhandled.
 * - May DIFFER behind a behaviour chain (accepted as K1): microtask timing
 *   — a behaviour resumes from `await next()`, or runs a `.then` attached
 *   to it, one microtask later, and an outer behaviour chaining on an inner
 *   one sees the shift — and a behaviour that holds or returns `next()`'s
 *   result gets a different object.
 *
 * For any OTHER result — a thenable, an object, a promise fulfilling with
 * one, a native promise with own properties or an overridden `then` or
 * `constructor`, or any value whose accessors have effects or answer
 * differently on each read — observed and unobserved runs may differ in
 * more ways, including how often those accessors are read, when they run,
 * how the dispatch settles and whether it retries. That whole class is
 * accepted by the maintainer as part of K1: no guarantee is made for it.
 *
 * @param handler - The application's handler
 * @param job - The delivered job
 * @param adoption - How the unobserved call site adopts the result
 * @returns What the unobserved call site would return, or its observed equivalent
 */
function invokeHandler<T>(
  handler: SchedulerJobHandler<T>,
  job: ScheduledJob<T>,
  adoption: Adoption,
): void | Promise<void> {
  const begin = ATTEMPT_BEGINS.get(job);
  if (begin === undefined) {
    return adoption === 'await' ? handler(job) : Promise.resolve(handler(job));
  }
  const settle = begin();
  if (adoption === 'await') {
    return (async (): Promise<void> => {
      let result: void | Promise<void>;
      try {
        result = handler(job);
      } catch (error) {
        settle(false, error);
        throw error;
      }
      try {
        await result;
      } catch (error) {
        settle(false, error);
        throw error;
      }
      settle(true);
      // Deliberately returns nothing (audit K5): the executor, this form's
      // only consumer, discards the value, and returning it would make the
      // promise re-read its `then` — adopting a late-appearing `then` that
      // the unobserved `await` never sees.
    })();
  }
  let adopted: Promise<void>;
  try {
    adopted = Promise.resolve(handler(job));
  } catch (error) {
    // A synchronous throw from the handler OR from `Promise.resolve` (a
    // native promise whose `constructor` read throws) — thrown on, exactly
    // as the unobserved terminal step throws it.
    settle(false, error);
    throw error;
  }
  return Reflect.apply(Promise.prototype.then, adopted, [
    // Fulfil with the handler's OWN value (audit K4): a behaviour's
    // `await next()` must receive what the handler settled with.
    (value: unknown) => {
      settle(true);
      return value;
    },
    (error: unknown) => {
      settle(false, error);
      throw error;
    },
  ]) as Promise<void>;
}

/**
 * Options passed to `run()`.
 */
interface RunOptions {
  runtime: IRuntimeServices;
  logger?: ILogger | undefined;
  /** Reads the current logger. @since 0.15.0 */
  getLogger?: (() => ILogger | undefined) | undefined;
  /** Maximum duration of one attempt. @since 0.15.0 */
  timeoutMs?: number | undefined;
  /** Tracks the controller of the current attempt, if any. @since 0.15.0 */
  onAttempt?: (controller: AbortController | undefined) => void;
  /** Called when the time limit aborts the attempt. @since 0.15.0 */
  onTimeout?: () => void;
  /** Stops future attempts and cancels backoff; an in-flight handler may settle. */
  signal?: AbortSignal;
  /**
   * The M98k attempt observer for an observed dispatch. Absent — the
   * default — the executor runs exactly the pre-M98k path: no observation
   * object is allocated. Present, the observer times each attempt itself.
   */
  attempts?: SchedulerAttemptObserver | undefined;
}

/**
 * Internal fire result; exhausted retries still reject and are classified by the caller.
 * `not-started` means the signal came before the handler's first call.
 */
export type RunOutcome = 'succeeded' | 'failed' | 'cancelled' | 'not-started' | 'shutdown';

/**
 * Runs a handler with retry and backoff.
 *
 * @param jobId - Unique job identifier
 * @param jobName - Human-readable job name
 * @param handler - The handler to invoke
 * @param data - Optional payload
 * @param retry - Optional retry configuration
 * @param options - Runtime and optional logger
 * @returns `succeeded`; `cancelled` when stopped before a final outcome; `shutdown` when the handler
 *   ended because the scheduler is stopping; `not-started` when stopped before the first attempt
 * @throws The handler's error when retries are exhausted (the `failed` outcome)
 */
export async function run<T = unknown>(
  jobId: string,
  jobName: string,
  handler: SchedulerJobHandler<T>,
  data: T | undefined,
  retry: RetryOptions | undefined,
  options: RunOptions,
): Promise<RunOutcome> {
  const { runtime, attempts, signal, timeoutMs, onAttempt, onTimeout } = options;
  const logger = options.getLogger ?? (() => options.logger);
  const limit = retry?.limit ?? 1;
  let attempt = 0;

  while (!signal?.aborted) {
    attempt++;
    const controller = new AbortController();
    const job: ScheduledJob<T> = {
      id: jobId,
      name: jobName,
      data: copyJobData(jobName, data) as T,
      attempts: attempt,
      signal: controller.signal,
    };

    // An observed attempt starts at the application's handler, inside any behavior chain.
    if (attempts !== undefined) {
      const isRetry = attempt > 1;
      ATTEMPT_BEGINS.set(job, () => {
        const settle = attempts.begin(isRetry);
        return (succeeded, error) => {
          const reason: unknown = job.signal.reason;
          settle(
            reason instanceof JobTimeoutError
              ? false
              : reason instanceof SchedulerShutdownError && isAbortRejection(error, reason)
                ? null
                : succeeded,
          );
        };
      });
    }

    let timer: TimerHandle | undefined;
    const clearDeadline = (): void => {
      if (timer !== undefined) runtime.clearTimeout(timer);
    };
    let timedOut: JobTimeoutError | undefined;
    if (timeoutMs !== undefined) {
      controller.signal.addEventListener('abort', clearDeadline, { once: true });
      timer = runtime.setTimeout(() => {
        if (controller.signal.aborted) return;
        timedOut = new JobTimeoutError(jobName, timeoutMs);
        controller.abort(timedOut);
        onTimeout?.();
      }, timeoutMs);
    }

    let failure: { error: unknown } | undefined;
    onAttempt?.(controller);
    try {
      await (attempts === undefined || CHAIN_WRAPPED.has(handler)
        ? handler(job)
        : invokeHandler(handler, job, 'await'));
    } catch (error) {
      failure = { error };
    } finally {
      clearDeadline();
      controller.signal.removeEventListener('abort', clearDeadline);
      onAttempt?.(undefined);
    }

    if (timedOut !== undefined) {
      logger()?.warn(`Job '${jobName}': handler ended after its time limit`);
      failure = { error: timedOut };
    } else if (failure === undefined) {
      return 'succeeded';
    } else {
      const reason: unknown = job.signal.reason;
      if (reason instanceof SchedulerShutdownError && isAbortRejection(failure.error, reason)) {
        return 'shutdown';
      }
    }

    const message = messageOf(failure.error);
    if (attempt === limit) {
      logger()?.error(`Job '${jobName}' failed after ${attempt} attempt(s)`, { error: message });
      throw failure.error;
    }
    if (signal?.aborted) {
      logger()?.warn(`Job '${jobName}' attempt ${attempt} failed and is not retried`, {
        error: message,
        reason: 'the job or the scheduler was stopped',
      });
      return 'cancelled';
    }
    const backoffMs = retry === undefined ? 1000 : computeBackoffMs(attempt, retry);
    logger()?.warn(`Job '${jobName}' attempt ${attempt} failed, retrying in ${backoffMs}ms`, {
      error: message,
    });
    await sleepUntil(runtime, runtime.hrtime() + backoffMs, signal, () => runtime.hrtime());
  }
  return attempt === 0 ? 'not-started' : 'cancelled';
}

/** The text a log line carries for what was thrown. It never throws, so no retry depends on it. */
export function messageOf(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return 'A non-Error value was thrown and could not be described.';
  }
}

/**
 * Copies job data without exposing copy errors.
 * @param name - Job name
 * @param data - Payload to copy
 * @returns A new copy of the payload
 * @since 0.15.0
 */
export function copyJobData<T>(name: string, data: T): T {
  if (data === undefined) return data;
  try {
    return structuredClone(data);
  } catch {
    throw new TypeError(`Job '${name}': data must be structured-cloneable`);
  }
}

/**
 * Wraps one handler in the scheduler arm of the transport-neutral ingress
 * behaviour chain.
 *
 * The returned handler is what the registry stores, so the chain sits exactly
 * around the `await handler(job)` dispatch inside {@linkcode run}: the
 * existing retry machinery needs no knowledge of it, and because `run` is
 * reached only after the distributed lock has been acquired, the chain runs
 * INSIDE the lock — a replica that loses the lock runs neither the handler
 * nor any behaviour (M86 §3.10). The envelope is built PER FIRE and is
 * immutable, carrying `kind: 'scheduler'`, the job name, the delivered
 * `ScheduledJob` as `payload`, and the 1-based `attempt`.
 *
 * With an EMPTY behaviour list the original handler is invoked directly with
 * no chain allocated: a synchronous throw propagates synchronously and the
 * handler's own return value is handed back as-is, so the zero-configuration
 * dispatch is byte-identical to the unwrapped call. (An OBSERVED dispatch —
 * M98k diagnostics — returns a promise settling with the handler's own
 * result and error instead, so the attempt can be settled by it.)
 *
 * @typeParam T - The job payload type
 * @param handler - The handler to wrap
 * @param behaviors - The behaviours to run ahead of the handler, in declared
 * order. Read LIVE on every fire: entries resolved after the handler was
 * registered (the plugin's `onInit` factory arm) are picked up without
 * re-registering.
 * @param chainReady - Held while behaviour FACTORIES are unresolved, so a
 * short-delay job armed during startup cannot fire through a PARTIAL chain.
 * Supplied only when a factory is declared; omitted, a fire is never
 * deferred. It gates the plugin's own declared jobs AND any a later plugin
 * schedules imperatively through the resolved scheduler.
 * @returns A handler with the same signature running the chain first
 * @since 0.3.0
 */
export function withIngressBehaviors<T>(
  handler: SchedulerJobHandler<T>,
  behaviors: readonly IIngressBehavior[],
  chainReady?: Promise<void>,
): SchedulerJobHandler<T> {
  let gate = chainReady;
  // Clear the gate once open so the steady state costs nothing. A REJECTED
  // gate is deliberately left in place: startup failed, the chain is never
  // completed, and running through a partial chain is what this prevents.
  void chainReady?.then(
    () => {
      gate = undefined;
    },
    () => {},
  );

  const dispatch = (job: ScheduledJob<T>): void | Promise<void> => {
    if (behaviors.length === 0) {
      // Zero-configuration dispatch — byte-identical to the pre-chain
      // behaviour: a direct invocation, no envelope, no promise mediation.
      return invokeHandler(handler, job, 'await');
    }

    return composeBehaviorChain<IngressContext<ScheduledJob<T>>, void>(
      { kind: 'scheduler', name: job.name, payload: job, attempt: job.attempts },
      behaviors,
      // The terminal step: the one place the application's handler runs.
      () => invokeHandler(handler, job, 'resolve') as Promise<void>,
    );
  };

  const wrapped = (job: ScheduledJob<T>): void | Promise<void> => {
    // The deferred result is RETURNED so a handler failure still reaches the
    // executor's retry path rather than becoming an unhandled rejection.
    return gate === undefined ? dispatch(job) : gate.then(() => dispatch(job));
  };
  CHAIN_WRAPPED.add(wrapped);
  return wrapped;
}

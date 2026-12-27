/**
 * Job processor runner.
 *
 * Runs job processors and handles ack/requeue/dead-letter based on result.
 *
 * @module
 */

import type {
  IIngressBehavior,
  IJob,
  IngressContext,
  JobProgress,
  QueueProcessorOutcome,
  QueueSettlementState,
} from '@setu-ts/common';
import { composeBehaviorChain, isAbortRejection } from '@setu-ts/common';
import type { StoredJob } from '../interfaces/index.ts';
import { roundWaitMs } from '../options.ts';
import { computeBackoffMs } from '../retry/retry-strategy.ts';
import type { IRuntimeServices } from '@setu-ts/common';
import type { AttemptTimeout } from './job-timeout.ts';

/**
 * Internal interface for the adapter methods JobRunner needs.
 * Not barrel-exported.
 */
interface JobRunnerAdapter {
  ack(
    name: string,
    id: string,
    claimToken: string,
    resultJson?: string,
    failureName?: string,
  ): Promise<void>;
  requeue(
    name: string,
    id: string,
    availableAtMs: number,
    attempts: number,
    claimToken: string,
    waitMs?: number,
  ): Promise<void>;
  deadLetter(
    name: string,
    id: string,
    nowMs: number,
    claimToken: string,
    reason?: 'attempts-exhausted' | 'abandoned',
    failureName?: string,
  ): Promise<void | 'discarded'>;
}

/**
 * How a job's processor finished, as reported to
 * {@linkcode JobRunnerHooks.onProcessorOutcome}.
 *
 * `retried` and `dead_lettered` are separate because they answer different
 * questions: retries measure flakiness, dead letters measure LOST WORK, and
 * collapsing them into one failure count hides the second behind the first.
 *
 * Metrics are reported only after settlement resolves. Explicit SQS discard
 * is counted separately from work retained in a dead-letter store.
 * Diagnostics report an intentional discard as `discarded` as well.
 *
 * @since 0.3.0
 */
export type JobOutcome = 'completed' | 'retried' | 'dead_lettered' | 'discarded';

/**
 * Observers the queue service threads into {@linkcode runJob}.
 *
 * @typeParam T - The job payload type
 * @since 0.3.0
 */
export interface JobRunnerHooks<T> {
  /** Configured delay; absent retains exponential backoff. @since 0.14.0 */
  readonly retryDelayMs?: number | ((attempts: number) => number);
  /**
   * Reports a bad retry function through the service's once-only warning sink.
   * @param message - Fixed warning without callback error text
   * @returns Nothing
   * @since 0.14.0
   */
  readonly warn?: (message: string) => void;
  /**
   * The application's `ProcessOptions.onFailed`, invoked once on the final
   * attempt, immediately before the job is dead-lettered.
   */
  readonly onFailed?: (job: IJob<T>, error: unknown) => void | Promise<void>;
  /**
   * The application's `ProcessOptions.onCompleted`, invoked after the job was
   * acknowledged and its record written, with the processor's resolved value
   * (plan M149 D3, F4). A callback that throws is reported and swallowed.
   *
   * @since 0.14.0
   */
  readonly onCompleted?: (job: IJob<T>, result: unknown) => void | Promise<void>;
  /**
   * The attempt's timeout: the signal the processor received, the deadline
   * race, and the late-settle warning. Absent when no limit applies and no
   * drain abort can reach the job — never in practice, since the drain abort
   * reaches every attempt.
   *
   * @since 0.14.0
   */
  readonly timeout?: AttemptTimeout;
  /**
   * The attempt's `IJob.updateProgress`, built by the service against the
   * adapter's record store and the registration's `onProgress` handler.
   *
   * @since 0.14.0
   */
  readonly updateProgress?: (progress: JobProgress) => Promise<void>;
  /**
   * Encodes one resolved value for the record write and the ack call: the
   * result JSON when it is kept, or the not-stored failure name. Absent when
   * no result is ever kept.
   *
   * @since 0.14.0
   */
  readonly outcomeFor?: (result: unknown) => { resultJson?: string; failureName?: string };
  /**
   * Called once at the deadline with the processor's still-running promise,
   * so the service can hold the attempt's concurrency slot until that promise
   * settles even though the attempt itself has already been retried or
   * dead-lettered (plan M149 D1).
   *
   * @param running - The processor's promise, still pending
   * @since 0.14.0
   */
  readonly onAbandoned?: (running: Promise<unknown>) => void;
  /**
   * The service's metrics sink, invoked once after a successful settlement.
   * A rejected settlement counts nothing.
   */
  readonly onProcessorOutcome?: (name: string, outcome: JobOutcome) => void;
  /**
   * The diagnostics observer (M98f), invoked once per attempt AFTER the
   * settlement call returned: with the requested settlement when the call
   * resolved, or `failed` when it rejected (the rejection is then rethrown
   * exactly as before). It receives only fixed primitives — never the job,
   * its payload or headers, the claim token, the attempt limit or a thrown
   * value.
   */
  readonly onAttemptSettled?: (
    outcome: QueueProcessorOutcome,
    settlement: QueueSettlementState,
  ) => void;
}

/** The live attempt members an `IJob` carries beyond its stored fields. */
export interface AttemptMembers {
  /** The attempt's abort signal: deadline and shutdown drain. */
  readonly signal: AbortSignal;
  /** Reports progress against the record store and the `onProgress` handler. */
  readonly updateProgress: (progress: JobProgress) => Promise<void>;
}

/** The signal of an attempt that can never run: aborted before delivery. */
let inertSignal: AbortSignal | undefined;

/**
 * Builds the job a processor and `onFailed` receive from a stored job. One
 * construction for both the dispatch path and the abandoned-job path, so the
 * two cannot disagree about which fields a job carries.
 *
 * Without `attempt` members the job is INERT (plan M149 F1): its `signal` is
 * already aborted and its `updateProgress` resolves without writing anything
 * or calling a handler — the shape handed to `onFailed` on the abandoned-job
 * path, where no processor will ever run.
 *
 * @typeParam T - The job payload type
 * @param storedJob - The stored job
 * @param attempt - The live attempt members; omitted builds the inert shape
 * @returns The job handed to application code
 */
export function toJob<T>(storedJob: StoredJob<T>, attempt?: AttemptMembers): IJob<T> {
  return {
    id: storedJob.id,
    name: storedJob.name,
    data: storedJob.data,
    attempts: storedJob.attempts,
    // Conditional spread, never `headers: storedJob.headers`: the plain
    // assignment would create an own property whose value is `undefined`, so a
    // consumer testing presence (`'headers' in job`) would see a channel that
    // does not exist — the exact inversion of the contract's three states.
    ...(storedJob.headers === undefined ? {} : { headers: storedJob.headers }),
    signal: attempt === undefined ? inertAbortSignal() : attempt.signal,
    updateProgress:
      attempt === undefined
        ? (_progress: JobProgress): Promise<void> => Promise.resolve()
        : attempt.updateProgress,
  };
}

/** One shared aborted signal for every inert job (aborting is idempotent). */
function inertAbortSignal(): AbortSignal {
  inertSignal ??= AbortSignal.abort();
  return inertSignal;
}

/**
 * Runs a job processor and handles the result.
 *
 * On success: calls `ack` — with the stored result when one is kept — and
 * then the application's `onCompleted` (plan M149 F4: after the
 * acknowledgement and the record write).
 * On failure with attempts < maxAttempts: calls `requeue` with backoff.
 * On failure at maxAttempts: calls `deadLetter` after `onFailed`.
 * On a rejection that answers the drain's abort — the attempt's signal was
 * aborted by the drain, and the rejection is its reason, a wrapped one, or
 * the platform's `AbortError` — requeues at once WITHOUT spending an attempt
 * and WITHOUT `onFailed`.
 * At the timeout deadline: settles the attempt as failed with the deadline's
 * `JobTimeoutError` through the normal path at once, while the processor's
 * promise keeps running detached — its late settle runs nothing (plan M149
 * D1, F1).
 *
 * @param runtime - Runtime services for clock and timers
 * @param adapter - The queue adapter for ack/requeue/deadLetter
 * @param storedJob - The stored job with attempts and maxAttempts
 * @param processor - The user-provided processor function
 * @param report - Optional sink for the processor's failure. Without it a
 * failing job is completely silent: the error was caught to drive
 * requeue/dead-letter and then discarded, so nothing logged it anywhere.
 * @param hooks - Optional observers. `onFailed` is the application's callback,
 * invoked ONCE on the final attempt before the job is dead-lettered;
 * `onCompleted` runs after the acknowledgement; `onProcessorOutcome` is the
 * service's metrics sink, invoked after a resolving settlement call;
 * `onAttemptSettled` is the diagnostics observer, invoked after it. All are
 * guarded: a throwing observer is reported and swallowed, because losing the
 * job as well as the notification would be strictly worse than losing the
 * notification.
 * @since 0.1.0
 */
export async function runJob<T>(
  runtime: IRuntimeServices,
  adapter: JobRunnerAdapter,
  storedJob: StoredJob<T>,
  processor: (job: IJob<T>) => unknown,
  report?: (message: string, error: unknown, meta?: Record<string, unknown>) => void,
  hooks?: JobRunnerHooks<T>,
): Promise<void> {
  const job = toJob(storedJob, attemptMembers(hooks));

  // The claim token identifies THIS delivery, so an adapter can reject a settle
  // that belongs to a superseded one. Adapters with no transport-level claim
  // (memory, or Redis without eval) leave `claimToken` unset and ignore the argument,
  // so the job id is a serviceable stand-in; Redis, RabbitMQ and SQS set it in `reserve` and
  // validates it on every settle. Passing the id unconditionally made every SQS
  // settle fail its own claim check, so nothing was ever deleted, requeued, or
  // dead-lettered.
  const claimToken = storedJob.claimToken ?? storedJob.id;

  // Execute the processor - if it fails, requeue or dead-letter
  let resolved: unknown;
  try {
    resolved = await invokeProcessor(processor, job, hooks);
  } catch (error) {
    // A rejection that answers the drain's abort requeues WITHOUT spending an
    // attempt and WITHOUT `onFailed`: the job never got its chance. Everything
    // else is a normal failure — also a shutdown error thrown while nothing
    // stops this attempt, and a time limit that fired before the drain's
    // abort reached the signal.
    const stopped: boolean = isStoppedByDrain(error, hooks);
    if (stopped) {
      await settle(
        hooks,
        'retryable-error',
        'requeued',
        () =>
          // The job waits none: the next connection can take it at once.
          adapter.requeue(
            storedJob.name,
            storedJob.id,
            runtime.now(),
            storedJob.attempts,
            claimToken,
            0,
          ),
        report,
      );
      notifyOutcome(hooks, storedJob.name, 'retried', report);
      return;
    }
    // Failure: requeue or dead-letter — and say so, rather than discarding the
    // reason the job failed.
    if (storedJob.attempts < storedJob.maxAttempts) {
      const nextAttempts = storedJob.attempts + 1;
      let backoffMs: number;
      const delay = hooks?.retryDelayMs;
      if (delay === undefined) backoffMs = computeBackoffMs(nextAttempts);
      else {
        let result: number | undefined;
        try {
          result = typeof delay === 'function' ? delay(storedJob.attempts) : delay;
        } catch {
          // Callback errors follow the same fixed warning path as bad results.
        }
        if (result === undefined || !Number.isFinite(result)) {
          backoffMs = 0;
          hooks?.warn?.(
            'queue retryDelayMs function failed or returned a non-finite value; retrying without delay',
          );
        } else backoffMs = Math.max(0, Math.min(roundWaitMs(result), 2147483647));
      }
      const availableAtMs = runtime.now() + backoffMs;
      report?.('queue job failed — retrying', error, {
        job: storedJob.id,
        name: storedJob.name,
        attempts: storedJob.attempts,
        maxAttempts: storedJob.maxAttempts,
        retryInMs: backoffMs,
      });
      await settle(
        hooks,
        'retryable-error',
        'requeued',
        () =>
          adapter.requeue(
            storedJob.name,
            storedJob.id,
            availableAtMs,
            nextAttempts,
            claimToken,
            backoffMs,
          ),
        report,
      );
      notifyOutcome(hooks, storedJob.name, 'retried', report);
      return;
    } else {
      // At max attempts: dead-letter
      report?.('queue job failed — dead-lettered', error, {
        job: storedJob.id,
        name: storedJob.name,
        attempts: storedJob.attempts,
        maxAttempts: storedJob.maxAttempts,
      });
      // BEFORE the dead-letter, so an application that compensates in the
      // callback still sees the job in flight rather than already discarded.
      await notifyFailed(hooks, job, error, report);
      const disposition = await settle(
        hooks,
        'terminal-error',
        'dead-lettered',
        () =>
          adapter.deadLetter(
            storedJob.name,
            storedJob.id,
            runtime.now(),
            claimToken,
            'attempts-exhausted',
            failureNameOf(error),
          ),
        report,
      );
      notifyOutcome(
        hooks,
        storedJob.name,
        disposition === 'discarded' ? 'discarded' : 'dead_lettered',
        report,
      );
      return;
    }
  }

  // The processor resolved. Encode its value once: the kept result rides the
  // ack (and so the record write), and `onCompleted` receives the raw value.
  const outcome = hooks?.outcomeFor?.(resolved);

  // Success: acknowledge (outside the try/catch so ack errors don't trigger requeue)
  await settle(
    hooks,
    'completed',
    'acknowledged',
    () =>
      adapter.ack(
        storedJob.name,
        storedJob.id,
        claimToken,
        outcome?.resultJson,
        outcome?.failureName,
      ),
    report,
  );
  notifyOutcome(hooks, storedJob.name, 'completed', report);
  await notifyCompleted(hooks, job, resolved, report);
}

/**
 * Invokes the processor, racing it against the attempt's timeout when one
 * applies: at the deadline the race rejects with the deadline's
 * `JobTimeoutError` while the processor's promise keeps running detached, so
 * the failure path settles at once and the late settle settles nothing
 * (plan M149 D1, F1). Deliberately NOT an async function: the
 * zero-configuration path must keep the synchronous throw synchronous (M86
 * §3.9), which an async wrapper would convert into a rejection.
 *
 * @typeParam T - The job payload type
 * @param processor - The wrapped processor
 * @param job - The job as the processor receives it
 * @param hooks - The observers carrying the timeout
 * @returns The processor's resolved value, or its promise
 */
function invokeProcessor<T>(
  processor: (job: IJob<T>) => unknown,
  job: IJob<T>,
  hooks: JobRunnerHooks<T> | undefined,
): unknown {
  const timeout = hooks?.timeout;
  if (timeout === undefined) {
    // The zero-configuration dispatch stays SYNCHRONOUS (M86 §3.9): a
    // processor that throws synchronously reaches the failure path before the
    // caller's next statement, so no promise mediation is interposed.
    return processor(job);
  }
  // The async wrapper turns a synchronous throw into the rejection the race
  // already handles; the settle handlers silence the LATE rejection so it
  // never surfaces as an unhandled one, and mark the settle for the late
  // warning.
  const running = Promise.resolve().then(() => processor(job));
  running.then(
    (value) => {
      timeout.processorSettled();
      return value;
    },
    () => {
      timeout.processorSettled();
    },
  );
  // The race REJECTS as a promise, so the abandoned handling rides its catch —
  // a synchronous try/catch here would never see the deadline's rejection and
  // the concurrency slot would free while the processor still runs (a
  // defect found in review). Only the DEADLINE's rejection counts as
  // abandoned: the drain's shutdown abort (plan M149 R4) requeues through the
  // normal failure path without holding a slot, and a processor that fails on
  // its own has already settled.
  return timeout.race(running).catch((error: unknown) => {
    if (timeout.inert) {
      hooks?.onAbandoned?.(running);
    }
    throw error;
  });
}

/** The live attempt members the hooks carry, or nothing. */
function attemptMembers<T>(hooks: JobRunnerHooks<T> | undefined): AttemptMembers | undefined {
  const timeout = hooks?.timeout;
  const updateProgress = hooks?.updateProgress;
  if (timeout === undefined || updateProgress === undefined) return undefined;
  return { signal: timeout.signal, updateProgress };
}

/**
 * Whether a rejection is the answer to the drain's abort, so the job is put
 * back without spending an attempt. BOTH must hold: this attempt's own
 * signal was aborted by the drain — not by its time limit — and the
 * rejection is the answer to that abort, the reason itself, one behind up to
 * eight `cause` links, or the platform's `AbortError`. An error that cannot
 * be read, such as a revoked proxy, is a normal failure.
 *
 * @param error - The thrown value
 * @param hooks - The observers carrying the attempt's timeout
 * @returns Whether the drain's abort caused the rejection
 */
function isStoppedByDrain<T>(error: unknown, hooks: JobRunnerHooks<T> | undefined): boolean {
  const timeout = hooks?.timeout;
  if (timeout === undefined || !timeout.abortedByDrain) return false;
  return isAbortRejection(error, timeout.signal.reason);
}

/**
 * Keeps a bounded, identifier-shaped failure name in the job record.
 *
 * @param error - The thrown value
 * @returns The name to store
 */
function failureNameOf(error: unknown): string {
  try {
    const name: unknown = error instanceof Error ? error.name : typeof error;
    return typeof name === 'string' && /^[A-Za-z_$][\w$.]{0,63}$/.test(name) ? name : 'Error';
  } catch {
    // Reading the name or checking a revoked proxy's type can throw.
    return 'Error';
  }
}

/**
 * Performs one settlement call and reports it to the diagnostics observer
 * only AFTER it returned: the requested settlement on resolution, `failed` on
 * rejection — and then the rejection is rethrown unchanged, so the caller's
 * existing failure path (the dispatcher's settlement-failure report) runs
 * exactly as before. With no observer this is the bare awaited call.
 *
 * @typeParam T - The job payload type
 * @param hooks - The observers, when any were supplied
 * @param outcome - How the dispatched work completed
 * @param settlement - The settlement this call requests
 * @param call - The adapter settlement call
 * @param report - Sink for a failure inside the observer itself
 */
async function settle<T, R>(
  hooks: JobRunnerHooks<T> | undefined,
  outcome: QueueProcessorOutcome,
  settlement: QueueSettlementState,
  call: () => Promise<R>,
  report?: (message: string, error: unknown, meta?: Record<string, unknown>) => void,
): Promise<R> {
  let result: R;
  try {
    result = await call();
  } catch (error) {
    notifySettled(hooks, outcome, 'failed', report);
    throw error;
  }
  notifySettled(hooks, outcome, result === 'discarded' ? 'discarded' : settlement, report);
  return result;
}

/**
 * Reports a settled attempt to the diagnostics observer, guarded for the same
 * reason as {@linkcode notifyOutcome}: observing the settlement must never be
 * able to change it.
 *
 * @typeParam T - The job payload type
 * @param hooks - The observers, when any were supplied
 * @param outcome - How the dispatched work completed
 * @param settlement - What was observed about settling it
 * @param report - Sink for a failure inside the observer itself
 */
function notifySettled<T>(
  hooks: JobRunnerHooks<T> | undefined,
  outcome: QueueProcessorOutcome,
  settlement: QueueSettlementState,
  report?: (message: string, error: unknown, meta?: Record<string, unknown>) => void,
): void {
  try {
    hooks?.onAttemptSettled?.(outcome, settlement);
  } catch (observerError) {
    report?.('queue diagnostics observer threw', observerError, { outcome, settlement });
  }
}

/**
 * Wraps one processor in the queue arm of the transport-neutral ingress
 * behaviour chain, keeping the terminal's resolved value in a closure OUTSIDE
 * the chain (plan M149 R1): a behaviour that returns without calling `next`
 * short-circuits, and its own return value must never masquerade as the
 * processor's result — only the terminal's value does, and a short-circuit
 * yields `undefined`.
 *
 * The returned processor is what the worker dispatches, so the chain sits
 * exactly around the `await processor(job)` dispatch in {@linkcode runJob}:
 * the existing retry/dead-letter machinery needs no knowledge of it. The
 * envelope is built PER JOB and is immutable — under `concurrency` above 1
 * every in-flight job sees its own `IngressContext` instance — carrying
 * `kind: 'queue'`, the job name, the delivered `IJob` as `payload`, and
 * `attempt` equal to `IJob.attempts`.
 *
 * With an EMPTY behaviour list the original processor is invoked directly
 * with no chain allocated: a synchronous throw propagates synchronously and a
 * returned promise is handed back as-is, so the zero-configuration dispatch
 * is byte-identical to the unwrapped call.
 *
 * @typeParam T - The job payload type
 * @param processor - The processor to wrap
 * @param behaviors - The behaviours to run ahead of the processor, in
 * declared order. Read LIVE on every delivery: entries resolved after the
 * processor was registered (the plugin's `onInit` factory arm) are picked up
 * without re-registering.
 * @param chainReady - Held while behaviour FACTORIES are unresolved, so a
 * durable job reserved during startup cannot run through a PARTIAL chain.
 * Supplied only when a factory is declared; omitted, dispatch is never
 * deferred. It gates the plugin's own declared processors AND any a later
 * plugin registers imperatively through the resolved queue.
 * @returns A processor with the same signature running the chain first
 * @since 0.3.0
 */
export function withIngressBehaviors<T>(
  processor: (job: IJob<T>) => unknown,
  behaviors: readonly IIngressBehavior[],
  chainReady?: Promise<void>,
): (job: IJob<T>) => unknown {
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

  const dispatch = (job: IJob<T>): unknown => {
    if (behaviors.length === 0) {
      // Zero-configuration dispatch — byte-identical to the pre-chain
      // behaviour: a direct invocation, no envelope, no promise mediation.
      return processor(job);
    }

    // The result lives in this closure, outside the chain: the composer hands
    // a short-circuiting behaviour's own return value back as the chain
    // result, and that must never be read as the processor's result.
    let result: unknown;
    return composeBehaviorChain<IngressContext<IJob<T>>, unknown>(
      {
        kind: 'queue',
        name: job.name,
        payload: job,
        attempt: job.attempts,
        // The queue's consumer identity is its job name (M109a §3.19): one
        // queue, one consumer, so a re-delivered job is a duplicate of itself.
        consumer: job.name,
        // Same conditional spread, for the same reason: `IngressContext.headers`
        // documents ABSENT as "there was no channel", so a queue job that
        // carried none must leave the member off rather than present-and-
        // `undefined`. A behaviour reads the queue arm exactly as it reads the
        // messaging one.
        ...(job.headers === undefined ? {} : { headers: job.headers }),
      },
      behaviors,
      async () => {
        result = await processor(job);
        return result;
      },
    ).then(() => result);
  };

  return (job: IJob<T>): unknown => {
    // The deferred result is RETURNED so a processor failure still reaches
    // the retry/dead-letter machinery rather than becoming an unhandled
    // rejection.
    return gate === undefined ? dispatch(job) : gate.then(() => dispatch(job));
  };
}

/**
 * Invokes the application's `onFailed`, guarded.
 *
 * A callback that throws — or returns a rejecting promise — must not abort the
 * dead-letter that follows it: the job would then be neither retried nor
 * recorded, which is a worse outcome than a lost notification.
 *
 * @typeParam T - The job payload type
 * @param hooks - The observers, when any were supplied
 * @param job - The job as its processor received it
 * @param error - What the processor threw on the final attempt
 * @param report - Sink for a failure inside the callback itself
 */
export async function notifyFailed<T>(
  hooks: JobRunnerHooks<T> | undefined,
  job: IJob<T>,
  error: unknown,
  report?: (message: string, error: unknown, meta?: Record<string, unknown>) => void,
): Promise<void> {
  if (hooks?.onFailed === undefined) {
    return;
  }
  try {
    await hooks.onFailed(job, error);
  } catch (callbackError) {
    report?.('queue onFailed callback threw', callbackError, {
      job: job.id,
      name: job.name,
    });
  }
}

/**
 * Invokes the application's `onCompleted`, guarded — AFTER the acknowledgement
 * and the record write (plan M149 F4). A callback that throws is reported and
 * swallowed, and never changes the job's outcome.
 *
 * @typeParam T - The job payload type
 * @param hooks - The observers, when any were supplied
 * @param job - The job as its processor received it
 * @param result - The processor's resolved value (`undefined` when a
 *   behaviour short-circuited the chain — plan M149 R1)
 * @param report - Sink for a failure inside the callback itself
 * @since 0.14.1
 */
export async function notifyCompleted<T>(
  hooks: JobRunnerHooks<T> | undefined,
  job: IJob<T>,
  result: unknown,
  report?: (message: string, error: unknown, meta?: Record<string, unknown>) => void,
): Promise<void> {
  if (hooks?.onCompleted === undefined) {
    return;
  }
  try {
    await hooks.onCompleted(job, result);
  } catch (callbackError) {
    report?.('queue onCompleted callback threw', callbackError, {
      job: job.id,
      name: job.name,
    });
  }
}

/**
 * Records a settled job with the instrumentation sink, guarded for the same
 * reason as {@linkcode notifyFailed}: an instrument write is a throwing call
 * (a metrics service validates its labels), and observing the work must never
 * be able to lose it.
 *
 * @typeParam T - The job payload type
 * @param hooks - The observers, when any were supplied
 * @param name - The job name
 * @param outcome - How the job settled
 * @param report - Sink for a failure inside the sink itself
 */
function notifyOutcome<T>(
  hooks: JobRunnerHooks<T> | undefined,
  name: string,
  outcome: JobOutcome,
  report?: (message: string, error: unknown, meta?: Record<string, unknown>) => void,
): void {
  try {
    hooks?.onProcessorOutcome?.(name, outcome);
  } catch (sinkError) {
    report?.('queue outcome sink threw', sinkError, { name, outcome });
  }
}

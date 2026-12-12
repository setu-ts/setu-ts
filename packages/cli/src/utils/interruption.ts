/** Internal cooperative-interruption helpers for the CLI dispatch and write boundaries. */

import { EXIT_HANGUP, EXIT_INTERRUPTED, EXIT_TERMINATED } from '../constants.ts';
import { escapeName } from './names.ts';

/** Raised when an interrupted CLI run reaches a safe stopping point. */
export class InterruptedError extends Error {
  constructor() {
    super('CLI operation interrupted');
    this.name = 'InterruptedError';
  }
}

/** Throws when the supplied interruption signal has been aborted. */
export function throwIfInterrupted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw new InterruptedError();
}

/**
 * Stops awaiting a plugin handler when interrupted; its owning application must
 * then run shutdown hooks to release the handler's resources. The handler's
 * promise remains observed, including any late rejection.
 *
 * The command-level claim (taken in `src/cli.ts` for the dispatched command's
 * whole run) is what keeps a signal on this cooperative path: a signal aborts
 * the wait and the owning command's teardown runs, rather than the process
 * boundary ending the process with the application still started.
 *
 * @param operation - The plugin handler to start and observe
 * @param signal - Rejects the await with InterruptedError when aborted
 * @returns The handler result if it settles before interruption
 * @throws {InterruptedError} When the signal is aborted
 */
export async function awaitInterruptibly<T>(
  operation: () => Promise<T> | T,
  signal?: AbortSignal,
): Promise<T> {
  throwIfInterrupted(signal);
  if (signal === undefined) return await operation();
  let rejectInterrupted: (cause: InterruptedError) => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    rejectInterrupted = reject;
  });
  const abort = (): void => rejectInterrupted(new InterruptedError());
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        throwIfInterrupted(signal);
        return operation();
      }),
      interrupted,
    ]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/**
 * The conventional exit status for the signal that aborted a run: 128 plus the
 * signal number. An abort whose reason is not one of the registered signals
 * keeps the SIGINT status, the code every interrupted path returned before the
 * others were handled.
 *
 * @param reason - The abort reason of the run's interruption signal
 * @returns The exit status the interrupted run reports
 */
export function interruptedExitCode(reason: unknown): number {
  if (reason === 'SIGTERM') return EXIT_TERMINATED;
  if (reason === 'SIGHUP') return EXIT_HANGUP;
  return EXIT_INTERRUPTED;
}

/**
 * The dispatched command's hold on the run's interrupt, keyed by the signal.
 *
 * Registering a listener for SIGTERM or SIGHUP removes Node's default
 * termination, so a command that never reads the interrupt (`setu build`,
 * `--help`) would run to completion and exit 0 after `kill`. The dispatcher
 * claims the signal for the whole run of every command that reads the interrupt
 * (the table beside the dispatch in `src/cli.ts`); the process boundary ends
 * the process at once when nothing holds a claim. A second signal forces the
 * exit with the first signal's status — except during a journaled write phase,
 * which holds the separate write-phase claim below so the rollback completes.
 */
const heldClaims = new WeakMap<AbortSignal, number>();

/** Marks the start of one claim on the run's interruption signal. */
export function claimInterrupt(signal: AbortSignal | undefined): void {
  if (signal === undefined) return;
  heldClaims.set(signal, (heldClaims.get(signal) ?? 0) + 1);
}

/** Marks the end of one claim on the run's interruption signal. */
export function releaseInterrupt(signal: AbortSignal | undefined): void {
  if (signal === undefined) return;
  const held = heldClaims.get(signal) ?? 0;
  if (held <= 1) heldClaims.delete(signal);
  else heldClaims.set(signal, held - 1);
}

/** Whether the dispatched command currently holds the interruption signal. */
export function interruptClaimed(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && (heldClaims.get(signal) ?? 0) > 0;
}

/**
 * The journaled write phase's hold on the run's interrupt, keyed by the signal.
 *
 * The dispatched command's claim covers its whole run, but a SECOND signal
 * forces the exit everywhere else — the one exception is a journaled write
 * phase in flight: every write, move and formatter load inside a journal, and
 * the rollback that a first signal triggers, hold this claim, and a signal
 * during them does nothing so the phase ends with the tree restored. One Ctrl-C
 * can arrive TWICE (npm forwards it and the terminal sends it, milliseconds
 * apart), so the second copy would otherwise land on the in-flight write before
 * any rollback has started.
 */
const heldWritePhases = new WeakMap<AbortSignal, number>();

/** Whether a journaled write phase (its operations and its rollback) is running. */
export function writePhaseClaimed(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && (heldWritePhases.get(signal) ?? 0) > 0;
}

/**
 * Runs one journaled write phase — its operations and its rollback — under the
 * write-phase claim.
 *
 * @param signal - The run's interruption signal
 * @param phase - The phase to run; a second signal during it does nothing
 * @returns The phase's result
 */
export async function withWritePhaseClaim<T>(
  signal: AbortSignal | undefined,
  phase: () => Promise<T> | T,
): Promise<T> {
  if (signal === undefined) return await phase();
  heldWritePhases.set(signal, (heldWritePhases.get(signal) ?? 0) + 1);
  try {
    return await phase();
  } finally {
    const held = heldWritePhases.get(signal) ?? 0;
    if (held <= 1) heldWritePhases.delete(signal);
    else heldWritePhases.set(signal, held - 1);
  }
}

/**
 * Whether a caught value is the kernel's cancelled-start rejection — the
 * `start()` a `stop()` cancelled before it finished.
 *
 * The check is structural (`StartCancelledError` fixes its `name`): the kernel
 * is a development-only dependency of the CLI, so the class itself is not
 * importable here. In the ordinary flow the abort race rejects first and the
 * kernel's cancellation rejection is absorbed by the race; this recognises a
 * cancelled start that surfaces directly, which is the interrupted path rather
 * than a boot failure.
 *
 * @param cause - The caught value
 * @returns Whether it is a cancelled start
 */
export function isStartCancelled(cause: unknown): boolean {
  return cause instanceof Error && cause.name === 'StartCancelledError';
}

/**
 * Runs the dispatched command under a claim on the interruption signal, for
 * its whole run from start to return.
 *
 * @param signal - The run's interruption signal
 * @param run - The command to run; a signal during it aborts the run (the
 * command rolls back) instead of ending the process
 * @returns The command's result
 */
export async function withInterruptClaim<T>(
  signal: AbortSignal | undefined,
  run: () => Promise<T> | T,
): Promise<T> {
  claimInterrupt(signal);
  try {
    return await run();
  } finally {
    releaseInterrupt(signal);
  }
}

/** Returns the user-facing interruption result, including incomplete rollback detail. */
export function interruptionMessage(cause: unknown): string | undefined {
  if (cause instanceof InterruptedError) {
    return 'Interrupted; the files this run wrote were removed.';
  }
  if (cause instanceof AggregateError && cause.cause instanceof InterruptedError) {
    return `Interrupted; rollback was incomplete: ${escapeName(cause.message)}`;
  }
  return undefined;
}

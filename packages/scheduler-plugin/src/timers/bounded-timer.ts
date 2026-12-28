/** Timer waits that honour an absolute deadline. @module */
import type { IRuntimeServices, TimerHandle } from '@setu-ts/common';

const MAX_TIMER_MS = 2_147_483_647;

/**
 * Arms bounded chunks, checking the clock after every wake before dispatching.
 * An early wake (including a clock step backwards) re-arms for at least 1 ms.
 *
 * @param runtime - Clock and timer services
 * @param dueAtMs - Absolute deadline on the selected clock
 * @param onDue - Called once, only at or after the deadline
 * @param onArm - Receives every live handle so the owner can cancel it
 * @param clock - Clock used for the deadline. @since 0.15.0
 * @returns The initial timer handle
 * @internal
 */
export function armAt(
  runtime: IRuntimeServices,
  dueAtMs: number,
  onDue: () => void | Promise<void>,
  onArm: (handle: TimerHandle) => void,
  clock: () => number = () => runtime.now(),
): TimerHandle {
  const arm = (minimum: number): TimerHandle => {
    const delay = Math.min(Math.max(minimum, dueAtMs - clock()), MAX_TIMER_MS);
    const handle = runtime.setTimeout(() => {
      if (clock() < dueAtMs) {
        arm(1);
        return;
      }
      return onDue();
    }, delay);
    onArm(handle);
    return handle;
  };
  return arm(0);
}

/**
 * Waits until an absolute deadline using bounded, due-checked timer chunks.
 *
 * @param runtime - Clock and timer services
 * @param dueAtMs - Absolute deadline on the selected clock
 * @param signal - Cancels the live chunk and resolves the wait immediately
 * @param clock - Clock used for the deadline. @since 0.15.0
 * @returns A promise resolved when due or cancelled, even for long waits
 * @internal
 */
export function sleepUntil(
  runtime: IRuntimeServices,
  dueAtMs: number,
  signal?: AbortSignal,
  clock?: () => number,
): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let liveHandle: TimerHandle;
    const finish = (): void => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    };
    const cancel = (): void => {
      runtime.clearTimeout(liveHandle);
      finish();
    };
    armAt(
      runtime,
      dueAtMs,
      finish,
      (handle) => {
        liveHandle = handle;
      },
      clock,
    );
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

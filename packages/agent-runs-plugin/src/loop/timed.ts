import type { TimerHandle } from '@setu-ts/common';
import type { Lease } from '../lease/lease.ts';

/** Private deadline marker; model timeouts still follow the ordinary failure path. @internal */
export class CallTimeout extends Error {
  override readonly name = 'CallTimeout';
}

/** Bound a call with runtime timers, linked to holder cancellation. @internal */
export async function timed<T>(
  lease: Lease,
  ms: number | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const abort = (): void => controller.abort(lease.controller.signal.reason);
  lease.controller.signal.addEventListener('abort', abort, { once: true });
  if (lease.controller.signal.aborted) abort();
  let timer: TimerHandle | undefined;
  if (ms !== undefined)
    timer = lease.runtime.setTimeout(
      () => controller.abort(new CallTimeout('Agent call timed out.')),
      ms,
    );
  try {
    controller.signal.throwIfAborted();
    // Race ensures a tool ignoring its signal cannot keep the holder alive forever.
    const aborted = new Promise<never>((_, reject) =>
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
        once: true,
      }),
    );
    return await Promise.race([work(controller.signal), aborted]);
  } finally {
    if (timer !== undefined) lease.runtime.clearTimeout(timer);
    lease.controller.signal.removeEventListener('abort', abort);
  }
}

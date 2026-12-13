/**
 * E2E fixture task for I8 (M149): for mode `poison` it returns a result
 * holding a function — it cannot cross the thread boundary, so the worker's
 * reply post throws DataCloneError INSIDE the worker. The task port must
 * report that as the task's error instead of crashing the worker.
 */
import { defineWorkerTask } from '@setu-ts/runtime/worker';

defineWorkerTask<{ mode: 'poison' | 'good' }, unknown>((input) => {
  if (input.mode === 'poison') {
    // Not clonable: the reply post refuses it (the I8 case).
    return { fn: () => 1 };
  }
  return { n: input.mode };
});

/** E2E fixture task: fails with a code and a cause, or by filling its heap. */
import { defineWorkerTask } from '@setu-ts/runtime/worker';

defineWorkerTask<'code' | 'memory', never>((kind) => {
  if (kind === 'memory') {
    const kept: number[][] = [];
    for (;;) kept.push(new Array<number>(100_000).fill(1.5));
  }
  const cause = Object.assign(new TypeError('no template'), { code: 'ENOENT' });
  throw Object.assign(new Error('no report', { cause }), { code: 'E_REPORT' });
});

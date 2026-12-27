/**
 * The shared job-state sequences, run on the Memory store: what a record
 * reads through runs, failures, retries, outcomes, a stop put back, and a
 * wait that comes due.
 */
import { describe, expect, it } from 'vitest';
import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import type { StoredJob } from '../../src/interfaces/index.ts';
import { JOB_STATE_SEQUENCES } from '../fixtures/store-tables.ts';

describe('the job-state sequences on the memory store', () => {
  for (const sequence of JOB_STATE_SEQUENCES) {
    it(sequence.name, async () => {
      const clock = { now: 1000 };
      const queue = new MemoryQueue({ now: () => clock.now });
      await queue.connect();
      try {
        let reserved: StoredJob | undefined;
        let read: { state: string; attempts: number } | undefined;
        for (const step of sequence.steps) {
          const action = step.action;
          switch (action.kind) {
            case 'add':
              // A direct store call goes by the carried time when it gives no
              // wait; `waitMs: 0` would mean the job waits none.
              await queue.enqueue({
                id: 'seq',
                name: 'work',
                data: {},
                attempts: 0,
                maxAttempts: 3,
                availableAtMs: action.availableAtMs,
              });
              break;
            case 'reserve': {
              const [taken] = await queue.reserve('work', 1, clock.now);
              reserved = taken;
              break;
            }
            case 'requeue':
              await queue.requeue(
                'work',
                reserved!.id,
                action.availableAtMs,
                action.attempts,
                reserved!.claimToken,
                action.waitMs,
              );
              break;
            case 'deadLetter':
              await queue.deadLetter('work', reserved!.id, clock.now, reserved!.claimToken);
              break;
            case 'ack':
              await queue.ack('work', reserved!.id, reserved!.claimToken);
              break;
            case 'advance':
              clock.now = action.toMs;
              break;
            case 'read': {
              const record = await queue.getJobRecord('work', 'seq');
              read =
                record === null ? undefined : { state: record.state, attempts: record.attempts };
              break;
            }
          }
          if (step.expect !== null) {
            expect(read, `${sequence.name} / ${step.label}`).toEqual(step.expect);
          }
        }
      } finally {
        await queue.disconnect();
      }
    });
  }
});

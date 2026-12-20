/**
 * `SqsQueue.abortReserves()`: the drain cancels an idle long poll instead of
 * waiting out `waitTimeSeconds`, and opens no new poll until `connect()`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { SqsReceivedMessage } from '../../src/adapters/sqs-queue.ts';
import { sqsHarness } from '../fixtures/sqs-harness.ts';

/** A receive that answers only when its signal aborts, like an idle long poll. */
function blockingReceive(calls: { count: number }) {
  return (
    _queueUrl: string,
    _max: number,
    _visibility: number,
    _wait?: number,
    options?: { abortSignal?: AbortSignal },
  ): Promise<readonly SqsReceivedMessage[]> => {
    calls.count++;
    return new Promise((_resolve, reject) => {
      options?.abortSignal?.addEventListener('abort', () => {
        reject(options.abortSignal?.reason as Error);
      });
    });
  };
}

describe('SqsQueue.abortReserves', () => {
  it('cancels an in-flight long poll and answers later reserves with no jobs until connect()', async () => {
    const calls = { count: 0 };
    const { queue } = await sqsHarness({}, { receive: blockingReceive(calls) });
    const reserving = queue.reserve('build', 1, 0);
    // Let the reserve reach its receive.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls.count).toBe(1);

    queue.abortReserves();
    await expect(reserving).rejects.toThrow('SqsQueue is draining');

    // No new long poll is opened after the drain started.
    await expect(queue.reserve('build', 1, 0)).resolves.toEqual([]);
    expect(calls.count).toBe(1);

    // `connect()` clears the flag, even while still connected.
    await queue.connect();
    const again = queue.reserve('build', 1, 0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls.count).toBe(2);
    await queue.disconnect();
    await expect(again).rejects.toThrow();
  });
});

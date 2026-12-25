/**
 * `disconnect()` waits for unreadable messages being retired, so each of their
 * calls is bounded even when `requestTimeoutMs: 0` turns the bound off.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ISqsTransport } from '../../src/adapters/sqs-queue.ts';
import { sqsHarness } from '../fixtures/sqs-harness.ts';

const never = (): Promise<never> => new Promise(() => {});

async function flush(): Promise<void> {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}

/** Each call of a retirement that can stay unanswered, and how it is reached. */
const SILENT: Record<
  string,
  { deadLetterQueues: Record<string, string | false>; method: 'send' | 'delete'; sent: number }
> = {
  'the forward': { deadLetterQueues: { build: 'dead' }, method: 'send', sent: 0 },
  'the delete after the forward': {
    deadLetterQueues: { build: 'dead' },
    method: 'delete',
    sent: 1,
  },
  'the delete of a discarded message': {
    deadLetterQueues: { build: false },
    method: 'delete',
    sent: 0,
  },
};

describe('SQS shutdown while an unreadable message is retired', () => {
  for (const [name, { deadLetterQueues, method, sent }] of Object.entries(SILENT)) {
    it.each([
      { requestTimeoutMs: 0, boundMs: 10_000 },
      { requestTimeoutMs: 1000, boundMs: 1000 },
      { requestTimeoutMs: 20_000, boundMs: 20_000 },
    ])(
      `ends after ${name} stays unanswered for $boundMs ms (requestTimeoutMs: $requestTimeoutMs)`,
      async ({ requestTimeoutMs, boundMs }) => {
        const { queue, transport, runtime, logger } = await sqsHarness({
          requestTimeoutMs,
          queues: { build: 'source' },
          deadLetterQueues,
        });
        await queue.prepareConsumer('build');
        await transport.send('source', '{unreadable');
        const silent = vi.spyOn(transport, method).mockImplementation(never);
        expect(await queue.reserve('build', 1, 0)).toEqual([]);
        await flush();
        expect(silent).toHaveBeenCalledOnce();

        const closed = vi.fn();
        const closing = queue.disconnect().then(closed);
        await flush();
        await runtime.advanceMs(boundMs - 1);
        await flush();
        expect(closed).not.toHaveBeenCalled();
        await runtime.advanceMs(1);
        await flush();
        await closing;

        // The message was not deleted, so SQS delivers it again.
        expect(transport.depth('source')).toBe(1);
        expect(transport.depth('dead')).toBe(sent);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('left for its visibility timeout'),
        );
        expect(runtime.timerCount).toBe(0);
      },
    );
  }

  it('also bounds the second forward, sent without attributes', async () => {
    const send = vi
      .fn<ISqsTransport['send']>()
      .mockRejectedValueOnce(Object.assign(new Error('too big'), { name: 'InvalidParameterValue' }))
      .mockImplementation(never);
    const { queue, transport, runtime } = await sqsHarness({ requestTimeoutMs: 0 });
    await queue.prepareConsumer('build');
    await transport.send('source', '{unreadable');
    Object.assign(transport, { send });
    expect(await queue.reserve('build', 1, 0)).toEqual([]);
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
    const closing = queue.disconnect();
    await runtime.advanceMs(10_000);
    await closing;
    expect(transport.depth('source')).toBe(1);
  });
});

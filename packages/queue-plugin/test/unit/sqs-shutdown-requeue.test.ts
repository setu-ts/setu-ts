/**
 * A job a shutdown interrupts returns to SQS with the attempts it had: SQS
 * counts every receive, so the adapter sends the job again and carries the
 * count over.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { QueueService } from '../../src/services/queue-service.ts';
import type { ISqsTransport } from '../../src/adapters/sqs-queue.ts';
import { envelope, sqsHarness } from '../fixtures/sqs-harness.ts';

const SPENT = 'setu-spent-attempts';
const spentOf = (value: string) => ({
  [SPENT]: { DataType: 'Number' as const, StringValue: value },
});

/** A harness whose queue reads its policy, so the only warnings are the requeue's. */
const harness = (options: Parameters<typeof sqsHarness>[0] = {}) =>
  sqsHarness(options, { getQueueAttributes: () => Promise.resolve({}) });

/** Reserves the one waiting job. */
async function claim(h: Awaited<ReturnType<typeof sqsHarness>>) {
  const [job] = await h.queue.reserve('build', 1, h.runtime.now());
  return job!;
}

describe('SQS requeue after a shutdown', () => {
  it('sends the job again unspent and deletes the original', async () => {
    const h = await harness();
    await h.transport.send('source', envelope());
    const first = await claim(h);
    expect(first.attempts).toBe(1);

    await h.queue.requeue('build', 'j1', h.runtime.now(), first.attempts, first.claimToken!);

    expect(h.transport.sent.at(-1)).toEqual({
      queueUrl: 'source',
      body: envelope(),
      delaySeconds: 0,
      attributes: spentOf('0'),
    });
    expect(h.transport.visibilityChanges).toEqual([]);
    expect(h.transport.depth('source')).toBe(1);
    expect((await claim(h)).attempts).toBe(1);
    expect(h.logger.warn).not.toHaveBeenCalled();
    await h.queue.disconnect();
  });

  it('keeps the attempts spent before it, across several shutdowns', async () => {
    const h = await harness();
    await h.transport.send('source', envelope(3));
    let job = await claim(h);
    // A failed attempt counts; three shutdowns after it do not.
    await h.queue.requeue('build', 'j1', h.runtime.now(), job.attempts + 1, job.claimToken!);
    for (let restart = 0; restart < 3; restart++) {
      job = await claim(h);
      expect(job.attempts).toBe(2);
      await h.queue.requeue('build', 'j1', h.runtime.now(), job.attempts, job.claimToken!);
    }
    expect(h.transport.sent.at(-1)?.attributes).toEqual(spentOf('1'));
    expect(h.transport.depth('source')).toBe(1);
    await h.queue.disconnect();
  });

  it('keeps a requested delay', async () => {
    const h = await harness();
    await h.transport.send('source', envelope());
    const job = await claim(h);
    await h.queue.requeue('build', 'j1', h.runtime.now() + 1500, 1, job.claimToken!);
    expect(h.transport.sent.at(-1)?.delaySeconds).toBe(2);
    await h.queue.disconnect();
  });

  it.each(['1e3', '-1', '1.5', '1001', '99999', 'NaN', ''])(
    'ignores a spent count of "%s"',
    async (value) => {
      const h = await harness();
      await h.transport.send('source', envelope(), undefined, spentOf(value));
      expect((await claim(h)).attempts).toBe(1);
      await h.queue.disconnect();
    },
  );

  it('gives a job moved back from its dead-letter queue its full budget', async () => {
    const h = await harness();
    await h.transport.send('source', envelope(3), undefined, spentOf('2'));
    const job = await claim(h);
    expect(job.attempts).toBe(3);

    await h.queue.deadLetter('build', 'j1', 0, job.claimToken!);

    const dead = h.transport.sent.at(-1)!;
    expect(dead.queueUrl).toBe('dead');
    expect(dead.attributes).toHaveProperty('setu-attempts');
    expect(dead.attributes).not.toHaveProperty(SPENT);
    // A redrive copies the attributes too.
    await h.transport.send('source', dead.body, undefined, dead.attributes);
    expect((await claim(h)).attempts).toBe(1);
    await h.queue.disconnect();
  });

  it.each([
    [1001, '1000'],
    [1002, undefined],
  ])(
    'at attempt %i sends a copy only when the next receive can read its count',
    async (at, sent) => {
      const h = await harness();
      await h.transport.send('source', envelope(2000), undefined, spentOf('1000'));
      let job = await claim(h);
      while (job.attempts < at) {
        await h.queue.requeue('build', 'j1', h.runtime.now(), job.attempts + 1, job.claimToken!);
        job = await claim(h);
      }
      expect(job.attempts).toBe(at);

      await h.queue.requeue('build', 'j1', h.runtime.now(), job.attempts, job.claimToken!);

      expect(h.transport.sent).toHaveLength(sent === undefined ? 1 : 2);
      if (sent !== undefined) expect(h.transport.sent.at(-1)?.attributes).toEqual(spentOf(sent));
      // Without a copy this delivery counts; the attempts never start over.
      expect((await claim(h)).attempts).toBe(sent === undefined ? at + 1 : at);
      expect(h.logger.warn).toHaveBeenCalledTimes(sent === undefined ? 1 : 0);
      await h.queue.disconnect();
    },
  );

  it('still releases the original when the logger throws', async () => {
    const h = await harness();
    await h.transport.send('source', envelope());
    const job = await claim(h);
    vi.spyOn(h.transport, 'send').mockRejectedValue(new Error('throttled'));
    h.logger.warn.mockImplementation(() => {
      throw new Error('log sink is down');
    });

    await h.queue.requeue('build', 'j1', h.runtime.now(), 1, job.claimToken!);

    expect(h.logger.warn).toHaveBeenCalledOnce();
    expect(h.transport.visibilityChanges.map((v) => v.seconds)).toEqual([0]);
    await h.queue.disconnect();
  });

  it.each(['rejects', 'never answers'])(
    'releases the original and says so when the send %s',
    async (how) => {
      const h = await harness({ requestTimeoutMs: 1000 });
      await h.transport.send('source', envelope());
      const job = await claim(h);
      vi.spyOn(h.transport, 'send').mockImplementation(() =>
        how === 'rejects' ? Promise.reject(new Error('throttled')) : new Promise<void>(() => {}),
      );
      const settled = h.queue.requeue('build', 'j1', h.runtime.now(), 1, job.claimToken!);
      await h.runtime.advanceMs(1000);
      await settled;

      expect(h.transport.deleted).toEqual([]);
      expect(h.transport.visibilityChanges.map((v) => v.seconds)).toEqual([0]);
      expect(h.logger.warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(
          /"j1".*could not be sent again; it returns with this attempt counted/,
        ),
      );
      await h.queue.disconnect();
    },
  );

  it('releases the original when the transport reports no message attributes', async () => {
    const h = await harness();
    const receive = h.transport.receive.bind(h.transport);
    vi.spyOn(h.transport, 'receive').mockImplementation(async (...args) =>
      (await receive(...args)).map(({ messageAttributes: _omitted, ...message }) => message),
    );
    await h.transport.send('source', envelope());
    const job = await claim(h);
    await h.queue.requeue('build', 'j1', h.runtime.now(), 1, job.claimToken!);

    expect(h.transport.sent).toHaveLength(1);
    expect(h.transport.visibilityChanges).toHaveLength(1);
    expect(h.logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('the transport reports no message attributes'),
    );
    await h.queue.disconnect();
  });

  it('deletes the original even when its claim lapsed during the send', async () => {
    const h = await harness();
    await h.transport.send('source', envelope());
    const job = await claim(h);
    const gate = Promise.withResolvers<void>();
    const send = h.transport.send.bind(h.transport);
    vi.spyOn(h.transport, 'send').mockImplementation(async (...args) => {
      await gate.promise;
      await send(...args);
    });
    const settled = h.queue.requeue('build', 'j1', h.runtime.now(), 1, job.claimToken!);
    await h.runtime.advanceMs(4000);
    gate.resolve();
    await settled;

    expect(h.transport.deleted).toHaveLength(1);
    expect(h.transport.depth('source')).toBe(1);
    await h.queue.disconnect();
  });

  it('leaves the message to SQS when the send fails and the claim has lapsed', async () => {
    const h = await harness({ requestTimeoutMs: 5000 });
    await h.transport.send('source', envelope());
    const job = await claim(h);
    vi.spyOn(h.transport, 'send').mockReturnValue(new Promise<void>(() => {}));
    const settled = h.queue.requeue('build', 'j1', h.runtime.now(), 1, job.claimToken!);
    const refused = expect(settled).rejects.toThrow('queue job claim is stale');
    await h.runtime.advanceMs(5000);
    await refused;
    expect(h.transport.visibilityChanges).toEqual([]);
    await h.queue.disconnect();
  });

  it('disconnects only after a resend and its delete, bounded when the request bound is 0', async () => {
    const h = await harness({ requestTimeoutMs: 0, visibilityTimeoutSeconds: 60 });
    await h.transport.send('source', envelope());
    const job = await claim(h);
    const signals: (AbortSignal | undefined)[] = [];
    vi.spyOn(h.transport, 'send').mockImplementation(
      (...args: Parameters<ISqsTransport['send']>) => {
        signals.push(args[4]?.abortSignal);
        return new Promise<void>(() => {});
      },
    );
    const settled = h.queue.requeue('build', 'j1', h.runtime.now(), 1, job.claimToken!);
    let closed = false;
    const closing = h.queue.disconnect().then(() => {
      closed = true;
    });
    await h.runtime.advanceMs(9900);
    expect([closed, h.transport.closed]).toEqual([false, false]);
    await h.runtime.advanceMs(100);
    await settled;
    await closing;
    expect(h.transport.closed).toBe(true);
    expect(signals[0]?.aborted).toBe(true);
    // The fallback release still went out before the transport closed.
    expect(h.transport.visibilityChanges.map((v) => v.seconds)).toEqual([0]);
  });
});

describe('a claim renewal that is never answered, with the request bound at 0', () => {
  it.each([
    ['the copy is sent', true, 10_000],
    ['the copy cannot be sent either', false, 20_000],
  ])('holds a disconnect no longer than its bounds: %s', async (_name, sends, endsAfter) => {
    const h = await harness({ requestTimeoutMs: 0, visibilityTimeoutSeconds: 60 });
    await h.transport.send('source', envelope());
    const job = await claim(h);
    const change = vi
      .spyOn(h.transport, 'changeVisibility')
      .mockReturnValueOnce(new Promise<void>(() => {}));
    void h.queue.claimRenewal.extend('build', 'j1', job.claimToken!);
    if (!sends) vi.spyOn(h.transport, 'send').mockReturnValue(new Promise<void>(() => {}));

    const settled = h.queue.requeue('build', 'j1', h.runtime.now(), 1, job.claimToken!);
    const closing = h.queue.disconnect();
    // The bound starts once the copy is sent, and the clock moves before that.
    for (let i = 0; i < 100; i++) await Promise.resolve();
    await h.runtime.advanceMs(endsAfter - 100);
    expect(h.transport.closed).toBe(false);
    await h.runtime.advanceMs(100);
    await settled;
    await closing;

    expect(h.transport.closed).toBe(true);
    expect(h.transport.deleted).toHaveLength(sends ? 1 : 0);
    expect(change).toHaveBeenCalledTimes(sends ? 1 : 2);
    expect(h.runtime.timerCount).toBe(0);
  });
});

describe('a queue shutdown on SQS', () => {
  it('returns a one-attempt job unspent when its processor stops 50 ms after its signal', async () => {
    const h = await harness({ visibilityTimeoutSeconds: 60 });
    const onFailed = vi.fn();
    const running = vi.fn();
    const service = new QueueService(h.queue, h.runtime, {
      pollIntervalMs: 100,
      drainTimeoutMs: 5000,
    });
    await service.connect();
    service.process(
      'build',
      (job) =>
        new Promise((_, reject) => {
          running();
          job.signal.addEventListener('abort', () => {
            h.runtime.setTimeout(() => reject(job.signal.reason), 50);
          });
        }),
      { onFailed },
    );
    await h.transport.send('source', envelope(1));
    await vi.waitFor(async () => {
      await h.runtime.advanceMs(100);
      expect(running).toHaveBeenCalledTimes(1);
    });

    const stopping = service.disconnect();
    await h.runtime.advanceMs(3900);
    expect(h.transport.sent).toHaveLength(1);
    await h.runtime.advanceMs(200);
    await stopping;

    expect(h.transport.sent.at(-1)?.attributes).toEqual(spentOf('0'));
    expect(h.transport.sent.filter((s) => s.queueUrl === 'dead')).toEqual([]);
    expect(h.transport.depth('source')).toBe(1);
    expect(onFailed).not.toHaveBeenCalled();
    expect(h.runtime.timerCount).toBe(0);
  });
  it('gives a one-attempt job back unspent when its reserve answers during the stop', async () => {
    const h = await harness({ visibilityTimeoutSeconds: 60 });
    const onFailed = vi.fn();
    const service = new QueueService(h.queue, h.runtime, {
      pollIntervalMs: 100,
      drainTimeoutMs: 5000,
    });
    await service.connect();
    const processor = vi.fn();
    service.process('build', processor, { onFailed });
    await h.transport.send('source', envelope(1));
    await h.runtime.advanceMs(200);
    // The first reserve is still in flight when the stop starts; its answer
    // arrives after intake has stopped, so the job goes back before the store
    // closes, with the receive count it had and no attempt spent.
    const stopping = service.disconnect();
    await h.runtime.advanceMs(3900);
    await stopping;

    expect(processor).not.toHaveBeenCalled();
    expect(h.transport.sent).toHaveLength(2);
    expect(h.transport.sent.at(-1)?.attributes).toEqual(spentOf('0'));
    expect(h.transport.sent.filter((s) => s.queueUrl === 'dead')).toEqual([]);
    expect(h.transport.depth('source')).toBe(1);
    expect(onFailed).not.toHaveBeenCalled();
    expect(h.runtime.timerCount).toBe(0);
  });
});

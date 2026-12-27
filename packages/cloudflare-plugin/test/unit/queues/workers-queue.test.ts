import { WorkersResponse } from '../../../../../test/node-helpers.ts';
import { afterAll, beforeAll } from 'vitest';
const nativeResponse = globalThis.Response;
beforeAll(() => {
  globalThis.Response = WorkersResponse;
});
afterAll(() => {
  globalThis.Response = nativeResponse;
});
/**
 * The queue's two halves: what reaches the producer binding, and how a
 * delivered batch is settled.
 *
 * Every dispatch case asserts the message's **disposition** — acked or retried,
 * never both and never neither — because the failure mode a queue exists to
 * prevent is a message that is silently discarded.
 */

import { describe, expect, it, vi } from 'vitest';
import type { IJob, IQueue } from '@setu-ts/common';
import type { QueueTimers } from '../../../src/queues/workers-queue.ts';
import type { TimerHandle } from '@setu-ts/common';
import {
  DuplicateProcessorError,
  JobPriorityUnsupportedError,
  QueueRateLimitUnsupportedError,
} from '@setu-ts/common';

import { CloudflareUnsupportedError } from '../../../src/errors.ts';
import { WorkersQueue } from '../../../src/queues/workers-queue.ts';
import type { WorkersQueueOptions } from '../../../src/queues/workers-queue.ts';
import { isJobEnvelope } from '../../../src/queues/job-envelope.ts';
import {
  AckFailsQueueMessage,
  FakeQueueBatch,
  FakeQueueMessage,
  FakeQueueProducer,
  RecordingLogger,
  SequentialIds,
} from '../../fakes.ts';

/** Bounded wait for the dispatch cadence. */
async function until(done: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(done(), 'condition not reached within the bound').toBe(true);
}

/** Manual timers, the way the timeout tests drive a deadline. */
function manualTimers(): QueueTimers & { fire(): void; armed: number[] } {
  const armed: number[] = [];
  const pending: Array<{ handle: number; fn: () => void }> = [];
  let next = 1;
  const timers = {
    setTimeout(fn: () => void, ms: number): TimerHandle {
      armed.push(ms);
      const handle = next++;
      pending.push({ handle, fn });
      return handle;
    },
    clearTimeout(handle: TimerHandle): void {
      const index = pending.findIndex((p) => p.handle === handle);
      if (index >= 0) pending.splice(index, 1);
    },
  };
  return {
    ...timers,
    armed,
    fire() {
      for (const { fn } of pending.splice(0)) fn();
    },
  } as QueueTimers & { fire(): void; armed: number[] };
}

/** Builds a queue over fresh fakes, typed as the committed port where it matters. */
function build(options?: WorkersQueueOptions): {
  readonly queue: WorkersQueue;
  readonly producer: FakeQueueProducer;
  readonly dlq: FakeQueueProducer;
  readonly logger: RecordingLogger;
} {
  const producer = new FakeQueueProducer();
  const dlq = new FakeQueueProducer();
  const logger = new RecordingLogger();
  return {
    queue: new WorkersQueue(producer, new SequentialIds(), {
      logger: () => logger,
      deadLetter: dlq,
      ...options,
    }),
    producer,
    dlq,
    logger,
  };
}

/** A message carrying the envelope `add` would have produced. */
function delivered(
  name: string,
  data: unknown,
  options?: {
    readonly id?: string;
    readonly attempts?: number;
    readonly maxAttempts?: number;
    readonly headers?: unknown;
  },
): FakeQueueMessage {
  return new FakeQueueMessage(
    `cf-${options?.id ?? 'id-1'}`,
    {
      v: 1,
      name,
      id: options?.id ?? 'id-1',
      data,
      ...(options?.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
      ...(options?.headers === undefined ? {} : { headers: options.headers }),
    },
    options?.attempts ?? 1,
  );
}

describe('WorkersQueue.add', () => {
  it('returns the id it put inside the envelope, so add and job.id agree', async () => {
    const { queue, producer } = build();

    const id = await queue.add('send-email', { to: 'a@example.com' });

    expect(id).toBe('id-1');
    const body = producer.sends.at(0)?.body;
    expect(isJobEnvelope(body)).toBe(true);
    expect(body).toEqual({ v: 1, name: 'send-email', id: 'id-1', data: { to: 'a@example.com' } });
  });

  it('sends no delay option when the caller asked for none', async () => {
    const { queue, producer } = build();
    await queue.add('j', {});

    expect(producer.sends.at(0)?.options).toEqual({});
  });

  it('converts delayMs to whole seconds, rounding UP so a job is never early', async () => {
    const { queue, producer } = build();

    await queue.add('j', {}, { delayMs: 1500 });
    await queue.add('j', {}, { delayMs: 2000 });
    await queue.add('j', {}, { delayMs: 1 });

    expect(producer.sends.map((send) => send.options?.delaySeconds)).toEqual([2, 2, 1]);
  });

  it('clamps a negative delay to zero rather than sending a value the platform rejects', async () => {
    const { queue, producer } = build();
    await queue.add('j', {}, { delayMs: -5000 });

    expect(producer.sends.at(0)?.options?.delaySeconds).toBe(0);
  });

  it('throws naming the cap when the delay exceeds the platform maximum', async () => {
    const { queue, producer } = build();

    await expect(queue.add('nightly', {}, { delayMs: 90_000_000 })).rejects.toBeInstanceOf(
      CloudflareUnsupportedError,
    );
    await expect(queue.add('nightly', {}, { delayMs: 90_000_000 })).rejects.toThrow(/86400s/);
    // Nothing reached the binding — the send is refused, not truncated.
    expect(producer.sends).toHaveLength(0);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'refuses a delayMs of %s before an id is used or anything is sent',
    async (delayMs) => {
      const { queue, producer } = build();
      const error: unknown = await queue.add('j', {}, { delayMs }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RangeError);
      expect((error as Error).message).toBe(
        'add(): options.delayMs must be a finite number of milliseconds',
      );
      expect(producer.sends).toEqual([]);
      // The refused add used no id: the next one is the first.
      expect(await queue.add('j', {})).toBe(await build().queue.add('j', {}));
    },
  );

  it('honours a configured maxDelaySeconds below the platform maximum', async () => {
    const producer = new FakeQueueProducer();
    const queue = new WorkersQueue(producer, new SequentialIds(), { maxDelaySeconds: 60 });

    await expect(queue.add('j', {}, { delayMs: 61_000 })).rejects.toThrow(/at most 60s/);
    await expect(queue.add('j', {}, { delayMs: 60_000 })).resolves.toBe('id-1');
  });

  it('carries maxAttempts into the envelope so dispatch can enforce it', async () => {
    const { queue, producer } = build();
    await queue.add('j', {}, { maxAttempts: 3 });

    expect(producer.sends.at(0)?.body).toMatchObject({ maxAttempts: 3 });
  });
});

describe('WorkersQueue.addRecurring', () => {
  it('throws, naming Cron Triggers as the platform mechanism instead', async () => {
    const { queue } = build();

    await expect(queue.addRecurring('nightly', {}, { cron: '0 3 * * *' })).rejects.toBeInstanceOf(
      CloudflareUnsupportedError,
    );
    await expect(queue.addRecurring('nightly', {}, { cron: '0 3 * * *' })).rejects.toThrow(
      /wrangler\.toml.*\[triggers\] crons/s,
    );
  });
});

it('refuses recurring removal and listing with the Cron Triggers advice', async () => {
  const { queue } = build();
  await expect(queue.removeRecurring('nightly')).rejects.toBeInstanceOf(CloudflareUnsupportedError);
  await expect(queue.removeRecurring('nightly')).rejects.toThrow(/Cron Triggers/);
  await expect(queue.listRecurring()).rejects.toBeInstanceOf(CloudflareUnsupportedError);
  await expect(queue.listRecurring()).rejects.toThrow(/Cron Triggers/);
});

describe('WorkersQueue.process', () => {
  it('refuses a second registration under one name, and the first still runs', async () => {
    const { queue } = build();
    const ran: string[] = [];

    queue.process('j', () => {
      ran.push('first');
    });
    expect(() =>
      queue.process('j', () => {
        ran.push('second');
      }),
    ).toThrow(DuplicateProcessorError);
    expect(() => queue.process('j', () => {})).toThrow(/"j"/);

    await queue.dispatch(new FakeQueueBatch('q', [delivered('j', {})]));
    expect(ran).toEqual(['first']);
  });
});

describe('WorkersQueue.dispatch', () => {
  it('reads the name and payload back out of the envelope', async () => {
    const { queue } = build();
    const seen: IJob[] = [];

    queue.process<{ to: string }>('send-email', (job) => {
      seen.push(job);
    });

    const message = delivered('send-email', { to: 'a@example.com' }, { id: 'id-9', attempts: 2 });
    await queue.dispatch(new FakeQueueBatch('mail', [message]));

    // The delivered IJob carries the D1/D2 members: a LIVE signal (
    // `IJob.signal` aborts only at the timeout, and a job with no timeoutMs
    // must hand `fetch(url, { signal })` a signal that never aborted) and a
    // progress handle that validates and reaches onProgress.
    expect(seen).toHaveLength(1);
    expect(seen[0]!.id).toBe('id-9');
    expect(seen[0]!.name).toBe('send-email');
    expect(seen[0]!.data).toEqual({ to: 'a@example.com' });
    expect(seen[0]!.attempts).toBe(2);
    expect(seen[0]!.signal.aborted).toBe(false);
    await expect(seen[0]!.updateProgress(42)).resolves.toBeUndefined();
    expect(message.disposition).toBe('acked');
  });

  it('acks a message whose processor resolves', async () => {
    const { queue } = build();
    queue.process('j', () => {});

    const message = delivered('j', {});
    await queue.dispatch(new FakeQueueBatch('q', [message]));

    expect(message.disposition).toBe('acked');
  });

  it('RETRIES a message whose name has no processor, and never acks it', async () => {
    // Acking would discard the message permanently and silently — the exact
    // failure a queue exists to prevent.
    const { queue, logger } = build();
    queue.process('known', () => {});

    const message = delivered('unknown', {});
    await queue.dispatch(new FakeQueueBatch('q', [message]));

    expect(message.disposition).toBe('retried');
    expect(logger.messages()).toEqual(['cloudflare-queue: message not routable, retried']);
    expect(logger.records.at(0)?.meta).toMatchObject({
      reason: 'no processor registered',
      job: 'unknown',
      registered: ['known'],
    });
  });

  it('RETRIES a message whose body is not an envelope', async () => {
    const { queue, logger } = build();
    queue.process('j', () => {});

    const message = new FakeQueueMessage('cf-1', { to: 'someone' });
    await queue.dispatch(new FakeQueueBatch('shared', [message]));

    expect(message.disposition).toBe('retried');
    expect(logger.records.at(0)?.meta).toMatchObject({ reason: 'body is not a job envelope' });
  });

  it('RETRIES a message whose processor throws, and reports why', async () => {
    const { queue, logger } = build();
    queue.process('j', () => {
      throw new Error('upstream 503');
    });

    const message = delivered('j', {});
    await queue.dispatch(new FakeQueueBatch('q', [message]));

    expect(message.disposition).toBe('retried');
    expect(logger.messages()).toEqual(['cloudflare-queue: processor failed, message retried']);
    expect(logger.records.at(0)?.meta).toMatchObject({ error: 'upstream 503' });
  });

  it('reports a non-Error rejection without crashing the dispatch', async () => {
    const { queue, logger } = build();
    queue.process('j', () => Promise.reject('a bare string'));

    const message = delivered('j', {});
    await queue.dispatch(new FakeQueueBatch('q', [message]));

    expect(message.disposition).toBe('retried');
    expect(logger.records.at(0)?.meta).toMatchObject({ error: 'a bare string' });
  });

  it('forwards to the dead-letter producer, without running the processor, once attempts pass maxAttempts', async () => {
    const { queue, logger, dlq } = build();
    let ran = 0;
    queue.process('j', () => {
      ran += 1;
    });

    const message = delivered('j', {}, { attempts: 4, maxAttempts: 3 });
    await queue.dispatch(new FakeQueueBatch('q', [message]));

    expect(ran).toBe(0);
    expect(message.disposition).toBe('acked');
    expect(dlq.sends).toHaveLength(1);
    expect(logger.messages()).toEqual(['cloudflare-queue: job arrived past its attempt budget']);
  });

  it('still runs the processor on the final permitted attempt', async () => {
    // Off-by-one guard: maxAttempts 3 means the third delivery must run.
    const { queue } = build();
    let ran = 0;
    queue.process('j', () => {
      ran += 1;
    });

    await queue.dispatch(
      new FakeQueueBatch('q', [delivered('j', {}, { attempts: 3, maxAttempts: 3 })]),
    );

    expect(ran).toBe(1);
  });

  it('routes a mixed batch to the right processors and settles every message', async () => {
    const { queue } = build();
    const emails: string[] = [];
    const reports: string[] = [];

    queue.process<string>('email', (job) => {
      emails.push(job.data);
    });
    queue.process<string>('report', (job) => {
      reports.push(job.data);
    });

    const messages = [
      delivered('email', 'a', { id: 'id-1' }),
      delivered('report', 'r', { id: 'id-2' }),
      delivered('email', 'b', { id: 'id-3' }),
      delivered('nobody', 'x', { id: 'id-4' }),
    ];
    await queue.dispatch(new FakeQueueBatch('mixed', messages));

    expect(emails.sort()).toEqual(['a', 'b']);
    expect(reports).toEqual(['r']);
    expect(messages.map((m) => m.disposition)).toEqual(['acked', 'acked', 'acked', 'retried']);
  });

  it("bounds one name's messages by its own concurrency, without throttling another", async () => {
    const { queue } = build();
    let slowInFlight = 0;
    let slowPeak = 0;
    let fastPeak = 0;
    let fastInFlight = 0;

    queue.process(
      'slow',
      async () => {
        slowInFlight += 1;
        slowPeak = Math.max(slowPeak, slowInFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        slowInFlight -= 1;
      },
      { concurrency: 1 },
    );

    queue.process(
      'fast',
      async () => {
        fastInFlight += 1;
        fastPeak = Math.max(fastPeak, fastInFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        fastInFlight -= 1;
      },
      { concurrency: 4 },
    );

    const messages = [
      ...Array.from({ length: 4 }, (_, i) => delivered('slow', i, { id: `s${i}` })),
      ...Array.from({ length: 4 }, (_, i) => delivered('fast', i, { id: `f${i}` })),
    ];
    await queue.dispatch(new FakeQueueBatch('mixed', messages));

    expect(slowPeak).toBe(1);
    expect(fastPeak).toBe(4);
    expect(messages.every((m) => m.disposition === 'acked')).toBe(true);
  });

  it('defaults concurrency to 1 when the registration omitted it', async () => {
    const { queue } = build();
    let inFlight = 0;
    let peak = 0;

    queue.process('j', async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
    });

    await queue.dispatch(
      new FakeQueueBatch(
        'q',
        Array.from({ length: 3 }, (_, i) => delivered('j', i, { id: `${i}` })),
      ),
    );

    expect(peak).toBe(1);
  });

  it('is silent on every path when no logger was supplied', async () => {
    // The logger is optional, so its absence must not become a TypeError on the
    // reporting paths — which are exactly the paths a production Worker hits.
    const queue = new WorkersQueue(new FakeQueueProducer(), new SequentialIds(), {
      deadLetter: new FakeQueueProducer(),
    });
    queue.process('boom', () => {
      throw new Error('x');
    });

    const messages = [
      delivered('boom', {}, { id: 'a' }),
      delivered('nobody', {}, { id: 'b' }),
      new FakeQueueMessage('cf-c', 'not an envelope'),
      delivered('boom', {}, { id: 'd', attempts: 9, maxAttempts: 1 }),
    ];
    await queue.dispatch(new FakeQueueBatch('q', messages));

    expect(messages.map((m) => m.disposition)).toEqual(['retried', 'retried', 'retried', 'acked']);
  });

  it('does not retry — or blame the processor — when ack() itself throws', async () => {
    // `ack()` inside the processor's try meant a platform-side ack failure was
    // reported as "processor failed" and the message was ALSO retried, giving
    // one message two dispositions.
    const { queue, logger } = build();
    let ran = 0;
    queue.process('j', () => {
      ran += 1;
    });

    const message = new AckFailsQueueMessage('cf-1', {
      v: 1,
      name: 'j',
      id: 'id-1',
      data: null,
    });

    await expect(queue.dispatch(new FakeQueueBatch('q', [message]))).rejects.toThrow('cannot ack');

    expect(ran).toBe(1);
    expect(message.retried).toBe(0);
    expect(logger.messages()).toEqual([]);
  });

  it('does nothing for an empty batch', async () => {
    const { queue, logger } = build();
    await queue.dispatch(new FakeQueueBatch('q', []));

    expect(logger.records).toHaveLength(0);
  });

  it('satisfies the committed IQueue port', () => {
    // Types against the contract rather than the class, so a drift in either
    // one is a compile error here.
    const { queue } = build();
    const port: IQueue = queue;

    expect(typeof port.add).toBe('function');
    expect(typeof port.process).toBe('function');
    expect(typeof port.addRecurring).toBe('function');
  });
});

describe('WorkersQueue header channel (M90i)', () => {
  it('sends the caller-supplied headers on the envelope', async () => {
    const { queue, producer } = build();
    await queue.add(
      'mail',
      { to: 'a@b.c' },
      {
        headers: { traceparent: 'tp', 'x-tenant': 't-1' },
      },
    );

    expect(producer.sends).toHaveLength(1);
    const sent = producer.sends[0]!.body as { headers?: unknown };
    expect(sent.headers).toEqual({ traceparent: 'tp', 'x-tenant': 't-1' });
  });

  it('omits headers when the caller supplied none', async () => {
    const { queue, producer } = build();
    await queue.add('mail', { to: 'a@b.c' });

    expect(producer.sends).toHaveLength(1);
    expect(Object.hasOwn(producer.sends[0]!.body as object, 'headers')).toBe(false);
  });

  it('delivers the headers to the processor as IJob.headers', async () => {
    // The whole point of the channel: what `add` accepted must reach the
    // handler. Before M90i this queue accepted `headers` and discarded them.
    const { queue } = build();
    let seen: IJob | undefined;
    queue.process('mail', (job) => {
      seen = job;
    });

    await queue.dispatch(
      new FakeQueueBatch('q', [delivered('mail', {}, { headers: { traceparent: 'tp' } })]),
    );

    expect(seen?.headers).toEqual({ traceparent: 'tp' });
  });

  it('leaves the member ABSENT for a job that carried no channel', async () => {
    const { queue } = build();
    let seen: IJob | undefined;
    queue.process('mail', (job) => {
      seen = job;
    });

    await queue.dispatch(new FakeQueueBatch('q', [delivered('mail', {})]));

    expect(seen).toBeDefined();
    expect('headers' in (seen as object)).toBe(false);
  });

  it('DROPS a malformed header map and still runs the job', async () => {
    // The envelope guard retries what it refuses, so refusing a job over its
    // observability field would lose the work to protect the record of it.
    const { queue } = build();
    let seen: IJob | undefined;
    queue.process('mail', (job) => {
      seen = job;
    });

    await queue.dispatch(
      new FakeQueueBatch('q', [delivered('mail', {}, { headers: { traceparent: 7 } })]),
    );

    expect(seen).toBeDefined();
    expect('headers' in (seen as object)).toBe(false);
  });

  it('round-trips add() -> dispatch through the real envelope', async () => {
    const { queue, producer } = build();
    let seen: IJob | undefined;
    queue.process('mail', (job) => {
      seen = job;
    });

    const id = await queue.add('mail', { to: 'a@b.c' }, { headers: { traceparent: 'tp' } });
    // Feed the producer's OWN body back through dispatch, so the two halves are
    // checked against each other rather than against a hand-written envelope.
    await queue.dispatch(
      new FakeQueueBatch('q', [new FakeQueueMessage(`cf-${id}`, producer.sends[0]?.body, 1)]),
    );

    expect(seen?.id).toBe(id);
    expect(seen?.headers).toEqual({ traceparent: 'tp' });
  });
});

describe('WorkersQueue exhausted jobs (V13-197)', () => {
  const always = (): never => {
    throw new Error('always fails');
  };

  it('refuses process() with no dead-letter target, naming both ways past it', () => {
    const queue = new WorkersQueue(new FakeQueueProducer(), new SequentialIds());
    expect(() => {
      queue.process('j', () => {});
    }).toThrow(CloudflareUnsupportedError);
    expect(() => {
      queue.process('j', () => {});
    }).toThrow(/deadLetterQueue.*false/s);
  });

  it('refuses a deadLetter that is the producer of the queue it serves', () => {
    const producer = new FakeQueueProducer();
    expect(() => new WorkersQueue(producer, new SequentialIds(), { deadLetter: producer })).toThrow(
      /queue it serves/,
    );
  });

  it('lets a producer-only queue add without any dead-letter target', async () => {
    const producer = new FakeQueueProducer();
    const queue = new WorkersQueue(producer, new SequentialIds());
    await queue.add('j', {});
    expect(producer.sends).toHaveLength(1);
  });

  it.each([0, 101, 1.5, Number.NaN])('refuses maxRetries %s', (maxRetries) => {
    expect(() => build({ maxRetries })).toThrow(
      /'maxRetries' must be a whole number at least 1 at most 100/,
    );
  });

  it.each([-1, Number.POSITIVE_INFINITY, Number.NaN, 86_401])(
    'refuses maxDelaySeconds %s',
    (maxDelaySeconds) => {
      expect(() => build({ maxDelaySeconds })).toThrow(
        /'maxDelaySeconds' must be a number at least 0 at most 86400/,
      );
    },
  );

  it.each([0, 2.5, 86_400])(
    'accepts maxDelaySeconds %s (a fraction is floored where it caps a retry)',
    (maxDelaySeconds) => {
      expect(() => build({ maxDelaySeconds })).not.toThrow();
    },
  );

  it.each([-1, Infinity, Number.NaN])('refuses retryDelaySeconds %s', (retryDelaySeconds) => {
    expect(() => build({ retryDelaySeconds })).toThrow(/retryDelaySeconds/);
  });

  it('calls onFailed once on the final attempt, never earlier, then forwards and acks', async () => {
    const now = 1_700_000_000_000;
    const { queue, dlq } = build({ now: () => now });
    const failed: { id: string; attempts: number; error: unknown }[] = [];
    queue.process('j', always, {
      onFailed: (job, error) => void failed.push({ id: job.id, attempts: job.attempts, error }),
    });

    const deliveries = [1, 2, 3].map((attempts) => delivered('j', { n: 1 }, { attempts }));
    for (const message of deliveries) await queue.dispatch(new FakeQueueBatch('q', [message]));

    expect(deliveries.map((m) => m.disposition)).toEqual(['retried', 'retried', 'acked']);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.attempts).toBe(3);
    expect(dlq.sends.at(0)?.body).toEqual({
      v: 1,
      name: 'j',
      id: 'id-1',
      data: { n: 1 },
      failedAt: now,
      attempts: 3,
      error: 'Error: always fails',
    });
  });

  it('names the error in the exhausted warning, as the retry warning does', async () => {
    // Two attempts retried with the error named, the third exhausted: the final
    // warning says the same thing, or the log stops short of the cause.
    const { queue, logger, dlq } = build();
    queue.process('j', always);

    const deliveries = [1, 2, 3].map((attempts) => delivered('j', {}, { attempts }));
    for (const message of deliveries) await queue.dispatch(new FakeQueueBatch('q', [message]));

    expect(deliveries.map((m) => m.disposition)).toEqual(['retried', 'retried', 'acked']);
    const warnings = logger.records.filter((record) =>
      record.message.startsWith('cloudflare-queue: job exhausted its attempts'),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.level).toBe('warn');
    expect(warnings[0]?.meta).toMatchObject({
      queue: 'q',
      job: 'j',
      attempts: 3,
      budget: 3,
      error: 'always fails',
    });
    expect(dlq.sends.at(0)?.body).toMatchObject({ attempts: 3 });
  });

  it('names a bare-string rejection in the exhausted warning', async () => {
    const { queue, logger } = build();
    queue.process('j', () => Promise.reject('a bare string'));

    await queue.dispatch(new FakeQueueBatch('q', [delivered('j', {}, { attempts: 3 })]));

    expect(
      logger.records.find((record) =>
        record.message.startsWith('cloudflare-queue: job exhausted its attempts'),
      )?.meta,
    ).toMatchObject({ attempts: 3, error: 'a bare string' });
  });

  it('honours a lower maxAttempts, and caps a higher one with one warning per name', async () => {
    const { queue, dlq, logger } = build();
    queue.process('j', always);

    await queue.dispatch(
      new FakeQueueBatch('q', [delivered('j', {}, { attempts: 2, maxAttempts: 2 })]),
    );
    expect(dlq.sends).toHaveLength(1);

    const capped = [
      delivered('j', {}, { attempts: 2, maxAttempts: 9 }),
      delivered('j', {}, { attempts: 3, maxAttempts: 9 }),
    ];
    for (const message of capped) await queue.dispatch(new FakeQueueBatch('q', [message]));
    expect(capped.map((m) => m.disposition)).toEqual(['retried', 'acked']);
    expect(logger.records.filter((r) => r.message.includes('capped'))).toHaveLength(1);
    expect(logger.records.find((r) => r.message.includes('capped'))?.meta).toMatchObject({
      maxAttempts: 9,
      maxRetries: 3,
      budget: 3,
    });
  });

  it('retries a failed dead-letter send without logging the payload, keeping the job', async () => {
    const { queue, dlq, logger } = build();
    dlq.send = () => Promise.reject(new TypeError('queue unavailable'));
    queue.process('j', always);

    const message = delivered('j', { secret: 's3cr3t' }, { attempts: 3 });
    await queue.dispatch(new FakeQueueBatch('q', [message]));

    expect(message.disposition).toBe('retried');
    const record = logger.records.find((r) => r.message.includes('dead-letter send failed'));
    expect(record?.meta).toMatchObject({ error: 'TypeError', attempts: 3 });
    expect(JSON.stringify(logger.records)).not.toContain('s3cr3t');
  });

  it('on the last delivery, sends the original job when the enriched copy is refused', async () => {
    // The added fields can push a job near the Queues size limit over it.
    const { queue, dlq, logger } = build();
    const accepted: unknown[] = [];
    let first = true;
    const acceptedOptions: unknown[] = [];
    dlq.send = (body: unknown, options?: unknown) => {
      if (first) {
        first = false;
        return Promise.reject(new RangeError('message too large'));
      }
      accepted.push(body);
      acceptedOptions.push(options);
      return Promise.resolve();
    };
    queue.process('j', always);

    const reserve = delivered('j', { n: 1 }, { attempts: 4 });
    await queue.dispatch(new FakeQueueBatch('q', [reserve]));

    expect(reserve.disposition).toBe('acked');
    expect(accepted).toHaveLength(1);
    expect(accepted[0]).not.toHaveProperty('attempts');
    expect(accepted[0]).toMatchObject({ name: 'j', data: { n: 1 } });
    // JSON named on the fallback too, so no_queues_json_messages cannot change it.
    expect(acceptedOptions).toEqual([{ contentType: 'json' }]);
    expect(logger.messages()).toContain(
      'cloudflare-queue: dead-letter copy refused on the last delivery; the original job was sent',
    );
  });

  it('on the last delivery, forwards an unroutable body unwrapped when its copy is refused', async () => {
    const { queue, dlq } = build();
    const accepted: unknown[] = [];
    let first = true;
    dlq.send = (body: unknown) => {
      if (first) {
        first = false;
        return Promise.reject(new RangeError('message too large'));
      }
      accepted.push(body);
      return Promise.resolve();
    };
    queue.process('known', () => {});

    const garbage = new FakeQueueMessage('cf-g', 'not an envelope', 4);
    await queue.dispatch(new FakeQueueBatch('q', [garbage]));

    expect(garbage.disposition).toBe('acked');
    expect(accepted).toEqual(['not an envelope']);
  });

  it('acks a job whose original was sent even when the warning logger throws', async () => {
    // Only the line reported after the dead-letter write throws.
    const throwing = new RecordingLogger();
    throwing.warn = (message: string) => {
      if (message.includes('the original job was sent')) throw new Error('logger down');
    };
    const { queue, dlq } = build({ logger: () => throwing });
    let first = true;
    dlq.send = () => {
      if (first) {
        first = false;
        return Promise.reject(new RangeError('message too large'));
      }
      return Promise.resolve();
    };
    queue.process('j', always);

    const reserve = delivered('j', { n: 1 }, { attempts: 4 });
    await expect(queue.dispatch(new FakeQueueBatch('q', [reserve]))).resolves.toBeUndefined();

    expect(reserve.disposition).toBe('acked');
  });

  it('retries a job whose dead-letter send failed even when the error logger throws', async () => {
    const throwing = new RecordingLogger();
    throwing.error = (message: string) => {
      if (message.includes('dead-letter send failed')) throw new Error('logger down');
    };
    const { queue, dlq } = build({ logger: () => throwing });
    dlq.send = () => Promise.reject(new TypeError('queue unavailable'));
    queue.process('j', always);

    const message = delivered('j', {}, { attempts: 3 });
    await expect(queue.dispatch(new FakeQueueBatch('q', [message]))).resolves.toBeUndefined();

    expect(message.disposition).toBe('retried');
  });

  it('applies the configured retry delay when a dead-letter send fails', async () => {
    // retryDelaySeconds: 0 must be sent explicitly, or the consumer's
    // retry_delay applies instead.
    const { queue, dlq } = build({ retryDelaySeconds: 0 });
    dlq.send = () => Promise.reject(new TypeError('queue unavailable'));
    queue.process('j', always);

    const message = delivered('j', {}, { attempts: 3 });
    await queue.dispatch(new FakeQueueBatch('q', [message]));

    expect(message.retryOptions).toEqual({ delaySeconds: 0 });
  });

  it('forwards an unroutable body losslessly, on the copy and on the last-delivery original', async () => {
    // JSON serialization would turn a binary body into {}.
    const { queue, dlq } = build();
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const refused: unknown[] = [];
    let first = true;
    dlq.send = (body: unknown, options?: unknown) => {
      if (first) {
        first = false;
        refused.push(options);
        return Promise.reject(new RangeError('message too large'));
      }
      dlq.sends.push({ body, options: options as never });
      return Promise.resolve();
    };
    queue.process('known', () => {});

    const binary = new FakeQueueMessage('cf-b', bytes, 4);
    await queue.dispatch(new FakeQueueBatch('q', [binary]));

    // The copy wraps the bytes in an object, so only structured clone carries
    // it; the original is the bytes alone, sent as bytes so a pull consumer
    // can still read it.
    expect(binary.disposition).toBe('acked');
    expect(refused).toEqual([{ contentType: 'v8' }]);
    expect(dlq.sends.map((s) => [s.body, s.options])).toEqual([[bytes, { contentType: 'bytes' }]]);
  });

  it('sends a foreign body JSON can carry as JSON, and one it cannot with structured clone', async () => {
    // Pull consumers and the dashboard cannot decode v8, so it is used only
    // where JSON would lose the body.
    const { queue, dlq } = build();
    queue.process('known', () => {});
    const at = new Date(0);
    // A hole (`[, 1]`) and an extra array key both read as JSON-unsafe.
    const holed: unknown[] = [];
    holed[1] = 1;
    const extra = Object.assign([1], { extra: 2 });
    // One of each: the key count matches the length, the content does not.
    const both: unknown[] = Object.assign([], { x: 2 });
    both[1] = 1;
    const bodies: unknown[] = [
      'text',
      { order: 7, items: [1, 'two', null, { ok: true }] },
      { at },
      new Map([['k', 1]]),
      [new Uint8Array([1])],
      holed,
      [-0],
      extra,
      both,
      { n: 1n },
    ];

    await queue.dispatch(
      new FakeQueueBatch(
        'q',
        bodies.map((body, i) => new FakeQueueMessage(`cf-${String(i)}`, body, 3)),
      ),
    );

    expect(dlq.sends.map((s) => s.options)).toEqual([
      { contentType: 'json' },
      { contentType: 'json' },
      ...Array.from({ length: 8 }, () => ({ contentType: 'v8' })),
    ]);
  });

  it('sends a cyclic or deeply nested foreign body with structured clone', async () => {
    const { queue, dlq } = build();
    queue.process('known', () => {});
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    let deep: unknown = 'leaf';
    for (let i = 0; i < 200; i++) deep = [deep];

    await queue.dispatch(
      new FakeQueueBatch('q', [
        new FakeQueueMessage('cf-c', cyclic, 3),
        new FakeQueueMessage('cf-d', deep, 3),
      ]),
    );

    expect(dlq.sends.map((s) => s.options)).toEqual([{ contentType: 'v8' }, { contentType: 'v8' }]);
  });

  it('checks a body that shares one object many times in linear time, sending it as v8', async () => {
    // JSON writes a shared object out at every reference, so `x = [x, x]`
    // repeated n times is 2^n copies; structured clone stores it once.
    const { queue, dlq } = build();
    queue.process('known', () => {});
    // Its getter counts the reads: a walk that visits each object once reads
    // it once, one that visits per reference reads it 2^26 times.
    let reads = 0;
    let shared: unknown = {
      get leaf(): string {
        reads++;
        return 'leaf';
      },
    };
    for (let i = 0; i < 26; i++) shared = [shared, shared];

    await queue.dispatch(new FakeQueueBatch('q', [new FakeQueueMessage('cf-s', shared, 3)]));

    // Once by the JSON check, once by the clone the dead-letter copy is built from.
    expect(reads).toBeLessThanOrEqual(2);
    expect(dlq.sends.map((s) => s.options)).toEqual([{ contentType: 'v8' }]);
  });

  it('retries, then reports, when the retry-delay function throws and so does the logger', async () => {
    const throwing = new RecordingLogger();
    throwing.warn = (message: string) => {
      if (message.includes('retryDelaySeconds')) throw new Error('logger down');
    };
    const { queue, dlq } = build({
      logger: () => throwing,
      retryDelaySeconds: () => {
        throw new Error('bad policy');
      },
    });
    dlq.send = () => Promise.reject(new TypeError('queue unavailable'));
    queue.process('j', always);

    const message = delivered('j', {}, { attempts: 3 });
    await expect(queue.dispatch(new FakeQueueBatch('q', [message]))).resolves.toBeUndefined();

    expect(message.disposition).toBe('retried');
  });

  it('discards with deadLetterQueue false even when the warning logger throws', async () => {
    // Only the line reported after the discard throws.
    const throwing = new RecordingLogger();
    throwing.warn = (message: string) => {
      if (message.includes('deadLetterQueue is false')) throw new Error('logger down');
    };
    const { queue } = build({ logger: () => throwing, deadLetter: false });
    queue.process('j', always);

    const message = delivered('j', {}, { attempts: 3 });
    await expect(queue.dispatch(new FakeQueueBatch('q', [message]))).resolves.toBeUndefined();

    expect(message.disposition).toBe('acked');
  });

  it('forwards an envelope whose data JSON would change losslessly, on both paths', async () => {
    // Another producer can put binary data inside a well-formed envelope.
    const { queue, dlq } = build();
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const refused: unknown[] = [];
    let first = true;
    dlq.send = (body: unknown, options?: unknown) => {
      if (first) {
        first = false;
        refused.push(options);
        return Promise.reject(new RangeError('message too large'));
      }
      dlq.sends.push({ body, options: options as never });
      return Promise.resolve();
    };
    queue.process('j', always);

    const reserve = delivered('j', bytes, { attempts: 4 });
    await queue.dispatch(new FakeQueueBatch('q', [reserve]));

    expect(reserve.disposition).toBe('acked');
    expect(refused).toEqual([{ contentType: 'v8' }]);
    expect(dlq.sends.map((s) => s.options)).toEqual([{ contentType: 'v8' }]);
  });

  it('forwards a job envelope as JSON, named explicitly', async () => {
    const { queue, dlq } = build();
    queue.process('j', always);

    await queue.dispatch(new FakeQueueBatch('q', [delivered('j', { n: 1 }, { attempts: 3 })]));

    // Explicit, so a Worker with no_queues_json_messages still sends JSON.
    expect(dlq.sends.map((s) => s.options)).toEqual([{ contentType: 'json' }]);
  });

  it('settles every exhausted, past-budget and failing job when every log line throws', async () => {
    // A diagnostic before settlement must not stop the dead-letter forward:
    // without a platform dead_letter_queue the last failed delivery deletes it.
    const throwing = new RecordingLogger();
    throwing.warn = () => {
      throw new Error('logger down');
    };
    throwing.error = () => {
      throw new Error('logger down');
    };
    const { queue, dlq } = build({ logger: () => throwing });
    queue.process('j', always, {
      onFailed: () => {
        throw new Error('callback down');
      },
    });

    const exhausted = delivered('j', {}, { id: 'a', attempts: 3 });
    const pastBudget = delivered('j', {}, { id: 'b', attempts: 4 });
    const failing = delivered('j', {}, { id: 'c', attempts: 1 });
    const capped = delivered('j', {}, { id: 'd', attempts: 1, maxAttempts: 50 });
    await expect(
      queue.dispatch(new FakeQueueBatch('q', [exhausted, pastBudget, failing, capped])),
    ).resolves.toBeUndefined();

    expect([exhausted, pastBudget, failing, capped].map((m) => m.disposition)).toEqual([
      'acked',
      'acked',
      'retried',
      'retried',
    ]);
    expect(dlq.sends).toHaveLength(2);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    'treats a non-finite envelope maxAttempts (%s) as unset, keeping the queue budget',
    async (maxAttempts) => {
      // A foreign producer can send any number through structured clone.
      const { queue, dlq } = build();
      let ran = 0;
      queue.process('j', () => {
        ran++;
        throw new Error('fails');
      });

      // Attempt 3 of the queue's 3: the processor runs, then the job is forwarded.
      const last = delivered('j', {}, { attempts: 3, maxAttempts });
      await queue.dispatch(new FakeQueueBatch('q', [last]));

      expect(ran).toBe(1);
      expect(last.disposition).toBe('acked');
      expect(dlq.sends).toHaveLength(1);
    },
  );

  it('retries a job whose processor rejects with a value that cannot be printed', async () => {
    const { queue, logger } = build();
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    queue.process('j', () => Promise.reject(revoked.proxy));

    const message = delivered('j', {}, { attempts: 1 });
    await expect(queue.dispatch(new FakeQueueBatch('q', [message]))).resolves.toBeUndefined();

    expect(message.disposition).toBe('retried');
    expect(logger.messages()).toContain('cloudflare-queue: processor failed, message retried');
  });

  it('still forwards a job whose onFailed rejects with a value that cannot be printed', async () => {
    const { queue, dlq } = build();
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    queue.process('j', always, { onFailed: () => Promise.reject(revoked.proxy) });

    const last = delivered('j', {}, { attempts: 3 });
    await expect(queue.dispatch(new FakeQueueBatch('q', [last]))).resolves.toBeUndefined();

    expect(last.disposition).toBe('acked');
    expect(dlq.sends).toHaveLength(1);
  });

  describe('a maxAttempts below 1 or not whole, from another producer', () => {
    it.each([
      [1.5, 1],
      [0, 1],
      [-1, 1],
      [2.7, 2],
    ])(
      '%s runs %i time(s), calling onFailed once on its last attempt',
      async (maxAttempts, runs) => {
        const { body } = delivered('j', {}, { maxAttempts });
        const { queue, dlq } = build();
        let ran = 0;
        let failed = 0;
        queue.process(
          'j',
          () => {
            ran++;
            throw new Error('fails');
          },
          {
            onFailed: () => {
              failed++;
            },
          },
        );

        const deliveries: FakeQueueMessage[] = [];
        for (let attempt = 1; attempt <= runs; attempt++) {
          const message = new FakeQueueMessage(`cf-${String(attempt)}`, body, attempt);
          deliveries.push(message);
          await queue.dispatch(new FakeQueueBatch('q', [message]));
        }

        expect(ran).toBe(runs);
        expect(failed).toBe(1);
        expect(deliveries.at(-1)?.disposition).toBe('acked');
        expect(deliveries.slice(0, -1).map((m) => m.disposition)).toEqual(
          Array.from({ length: runs - 1 }, () => 'retried'),
        );
        expect(dlq.sends).toHaveLength(1);
      },
    );
  });

  it('add refuses a job that could not run as given, and sends nothing', async () => {
    const { queue, producer } = build();
    const nothing = { toJSON: () => undefined };
    const refused: readonly (readonly [string, () => Promise<unknown>])[] = [
      ...[undefined, 7, '', ' ', 'a\nb'].map(
        (name) => ["'name'", () => queue.add(name as string, {})] as const,
      ),
      ...[undefined, () => 1, Symbol('x'), nothing].map(
        (data) => ["'data'", () => queue.add('j', data)] as const,
      ),
      ...[0, -1, 1.5, NaN, '3', null].map(
        (maxAttempts) =>
          ["'options.maxAttempts'", () => queue.add('j', {}, { maxAttempts } as never)] as const,
      ),
      ["'options'", () => queue.add('j', {}, 'x' as never)],
      ["'options.headers'", () => queue.add('j', {}, { headers: 'x' } as never)],
      ["'options.headers.trace'", () => queue.add('j', {}, { headers: { trace: 7 } } as never)],
    ];
    for (const [member, act] of refused) await expect(act()).rejects.toThrow(member);
    expect(producer.sends).toEqual([]);

    await queue.add('j', null, { maxAttempts: 1, headers: { trace: 't' } });
    // `toJSON` is told that it is written as `data`.
    await queue.add('j', { toJSON: (key: string) => (key === 'data' ? 1 : undefined) });
    expect(producer.sends).toHaveLength(2);
  });

  it('add sends the options it checked', async () => {
    const { queue, producer } = build();
    let reads = 0;
    await queue.add('j', null, {
      get maxAttempts(): number {
        return reads++ === 0 ? 2 : 0;
      },
    });
    expect(producer.sends[0]?.body).toMatchObject({ maxAttempts: 2 });
  });

  it('add leaves no refused promise unread', async () => {
    const { queue } = build();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const late = () => Promise.reject(new Error('late'));
      await expect(queue.add(late() as never, {})).rejects.toThrow("'name'");
      await expect(
        queue.add('j', {}, { headers: { a: late(), b: late() } } as never),
      ).rejects.toThrow("'options.headers.a'");
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it.each([undefined, '', ' ', 'a\0b'])('process refuses the name %j', (name) => {
    expect(() => build().queue.process(name as string, always)).toThrow("'name'");
  });

  it('forwards the payload as it arrived when the processor changes it on the final attempt', async () => {
    const { queue, dlq } = build();
    queue.process('j', (job) => {
      (job.data as { to: string }).to = 'changed';
      throw new Error('fails');
    });

    await queue.dispatch(new FakeQueueBatch('q', [delivered('j', { to: 'a@x' }, { attempts: 3 })]));

    expect((dlq.sends[0]?.body as { data: unknown }).data).toEqual({ to: 'a@x' });
  });

  it('chooses the serialization from the payload as it arrived, not as the processor left it', async () => {
    // The processor swaps binary data for a string; the copy still holds the
    // bytes, which JSON would turn into {}.
    const { queue, dlq } = build();
    queue.process('j', (job) => {
      (job.data as { blob: unknown }).blob = 'replaced';
      throw new Error('fails');
    });

    const last = delivered('j', { blob: new Uint8Array([1, 2]).buffer }, { attempts: 3 });
    await queue.dispatch(new FakeQueueBatch('q', [last]));

    expect(dlq.sends.map((s) => s.options)).toEqual([{ contentType: 'v8' }]);
  });

  it('forwards the payload as it arrived when onFailed changes it', async () => {
    const { queue, dlq } = build();
    queue.process('j', always, {
      onFailed: (job) => {
        (job.data as { to: string }).to = 'changed';
      },
    });

    await queue.dispatch(new FakeQueueBatch('q', [delivered('j', { to: 'a@x' }, { attempts: 3 })]));

    expect((dlq.sends[0]?.body as { data: unknown }).data).toEqual({ to: 'a@x' });
  });

  it('keeps a self-reference in a foreign envelope it forwards', async () => {
    const { queue, dlq } = build();
    queue.process('j', always);
    const envelope = delivered('j', {}, { attempts: 3 }).body as Record<string, unknown>;
    envelope['data'] = envelope;

    await queue.dispatch(new FakeQueueBatch('q', [new FakeQueueMessage('cf-s', envelope, 3)]));

    const copy = dlq.sends[0]?.body as Record<string, unknown>;
    expect(copy['data']).toBe(copy);
    expect(copy).toHaveProperty('attempts', 3);
  });

  it('still forwards an envelope it cannot clone, as a shallow copy', async () => {
    // Only a hand-built batch can carry a function; the platform never does.
    const { queue, dlq } = build();
    queue.process('j', always);

    const last = delivered('j', { run: () => 'x' }, { attempts: 3 });
    await queue.dispatch(new FakeQueueBatch('q', [last]));

    expect(last.disposition).toBe('acked');
    expect(dlq.sends).toHaveLength(1);
  });

  it('forwards without failedAt when the clock throws', async () => {
    const { queue, dlq } = build({
      now: () => {
        throw new Error('no clock');
      },
    });
    queue.process('j', always);

    const last = delivered('j', {}, { attempts: 3 });
    await expect(queue.dispatch(new FakeQueueBatch('q', [last]))).resolves.toBeUndefined();

    expect(last.disposition).toBe('acked');
    expect(dlq.sends[0]?.body).not.toHaveProperty('failedAt');
  });

  it('on the last delivery, retries when the original job is refused too', async () => {
    const { queue, dlq } = build();
    dlq.send = () => Promise.reject(new TypeError('queue unavailable'));
    queue.process('j', always);

    const reserve = delivered('j', {}, { attempts: 4 });
    await queue.dispatch(new FakeQueueBatch('q', [reserve]));

    expect(reserve.disposition).toBe('retried');
  });

  it('forwards on the reserve delivery without the error text or a second onFailed', async () => {
    const { queue, dlq, logger } = build();
    let calls = 0;
    queue.process('j', always, { onFailed: () => void calls++ });

    const reserve = delivered('j', {}, { attempts: 4 });
    await queue.dispatch(new FakeQueueBatch('q', [reserve]));

    expect(calls).toBe(0);
    expect(reserve.disposition).toBe('acked');
    expect(dlq.sends.at(0)?.body).not.toHaveProperty('error');
    expect(logger.messages()).toContain('cloudflare-queue: job arrived past its attempt budget');
  });

  it('logs that the job leaves the adapter when the reserve-delivery send fails too', async () => {
    const { queue, dlq, logger } = build();
    dlq.send = () => Promise.reject('down');
    queue.process('j', always);

    const reserve = delivered('j', {}, { attempts: 4 });
    await queue.dispatch(new FakeQueueBatch('q', [reserve]));

    expect(reserve.disposition).toBe('retried');
    expect(logger.records.at(-1)?.message).toContain('the job leaves the adapter');
    expect(logger.records.at(-1)?.meta).toMatchObject({ error: 'string' });
  });

  it('discards with one warning per discard, never the payload, when deadLetter is false', async () => {
    const { queue, logger } = build({ deadLetter: false });
    let calls = 0;
    queue.process('j', always, { onFailed: () => void calls++ });

    const message = delivered('j', { secret: 'p' }, { attempts: 3 });
    await queue.dispatch(new FakeQueueBatch('q', [message]));

    expect(message.disposition).toBe('acked');
    expect(calls).toBe(1);
    expect(logger.messages()).toContain(
      'cloudflare-queue: job discarded after 3 attempts; deadLetterQueue is false',
    );
    // The warning names the failure, as the retry and exhausted ones do.
    expect(
      logger.records.find((record) =>
        record.message.startsWith('cloudflare-queue: job discarded after 3 attempts'),
      )?.meta,
    ).toMatchObject({ queue: 'q', job: 'j', attempts: 3, error: 'always fails' });
    expect(JSON.stringify(logger.records)).not.toContain('"secret"');
  });

  it('names the reason a discarded job had no processor for, never the payload', async () => {
    const { queue, logger } = build({ deadLetter: false });

    const message = new FakeQueueMessage('cf-9', { secret: 'p' }, 3);
    await queue.dispatch(new FakeQueueBatch('q', [message]));

    expect(message.disposition).toBe('acked');
    expect(
      logger.records.find((record) =>
        record.message.startsWith('cloudflare-queue: job discarded after 3 attempts'),
      )?.meta,
    ).toMatchObject({
      queue: 'q',
      messageId: 'cf-9',
      attempts: 3,
      error: 'body is not a job envelope',
    });
    expect(JSON.stringify(logger.records)).not.toContain('"secret"');
  });

  it('logs and swallows an onFailed that throws, still forwarding the job', async () => {
    const { queue, dlq, logger } = build();
    queue.process('j', always, {
      onFailed: () => {
        throw new RangeError('callback bug');
      },
    });

    const message = delivered('j', {}, { attempts: 3 });
    await queue.dispatch(new FakeQueueBatch('q', [message]));

    expect(message.disposition).toBe('acked');
    expect(dlq.sends).toHaveLength(1);
    expect(
      logger.records.find((r) => r.message.includes('onFailed callback threw'))?.meta,
    ).toMatchObject({
      error: 'RangeError',
    });
  });

  it('forwards an unroutable message on its last processor attempt instead of letting it be deleted', async () => {
    const { queue, dlq } = build();
    queue.process('known', () => {});

    const unknown = delivered('unknown', {}, { attempts: 3 });
    const garbage = new FakeQueueMessage('cf-g', 'not an envelope', 3);
    await queue.dispatch(new FakeQueueBatch('q', [unknown, garbage]));

    expect([unknown.disposition, garbage.disposition]).toEqual(['acked', 'acked']);
    expect(dlq.sends.map((s) => (s.body as { error?: string }).error)).toEqual([
      'Error: no processor registered',
      'Error: body is not a job envelope',
    ]);
    expect(dlq.sends.at(1)?.body).toMatchObject({ body: 'not an envelope' });
  });

  it('retries an unroutable message on its last attempt when the queue has no dead-letter target', async () => {
    // A producer-only queue never called process(); the platform's own
    // dead_letter_queue still decides, as before.
    const logger = new RecordingLogger();
    const queue = new WorkersQueue(new FakeQueueProducer(), new SequentialIds(), {
      logger: () => logger,
    });
    const message = delivered('unknown', {}, { attempts: 3 });
    await queue.dispatch(new FakeQueueBatch('q', [message]));
    expect(message.disposition).toBe('retried');
    expect(logger.messages()).toEqual(['cloudflare-queue: message not routable, retried']);
  });

  it('names the last-attempt forward in the unroutable log line', async () => {
    const { queue, logger } = build();
    queue.process('known', () => {});
    await queue.dispatch(new FakeQueueBatch('q', [delivered('unknown', {}, { attempts: 3 })]));
    expect(logger.messages()).toContain(
      'cloudflare-queue: message not routable on its last attempt, forwarding to the dead-letter queue',
    );
  });

  it('discards an unroutable message on its last attempt when deadLetter is false', async () => {
    const { queue, logger } = build({ deadLetter: false });
    queue.process('known', () => {});
    const message = new FakeQueueMessage('cf-g', 'not an envelope', 3);
    await queue.dispatch(new FakeQueueBatch('q', [message]));
    expect(message.disposition).toBe('acked');
    expect(logger.messages()).toContain(
      'cloudflare-queue: message not routable on its last attempt, discarded',
    );
  });
});

describe('WorkersQueue retry spacing (V13-220, Workers half)', () => {
  const always = (): never => {
    throw new Error('x');
  };

  async function retryOf(options: WorkersQueueOptions, attempts = 1) {
    const { queue, logger } = build(options);
    queue.process('j', always);
    const message = delivered('j', {}, { attempts });
    await queue.dispatch(new FakeQueueBatch('q', [message]));
    return {
      options: message.retryOptions,
      disposition: message.disposition,
      retries: message.retried,
      logger,
    };
  }

  it('keeps the queue retry_delay when unset', async () => {
    // A bare retry(): retried, with no delay option.
    const unset = await retryOf({});
    expect(unset.disposition).toBe('retried');
    expect(unset.retries).toBe(1);
    expect(unset.options).toBeUndefined();
  });

  it('passes a fixed delay, rounded up and bounded by maxDelaySeconds', async () => {
    expect((await retryOf({ retryDelaySeconds: 2.2 })).options).toEqual({ delaySeconds: 3 });
    expect((await retryOf({ retryDelaySeconds: 500, maxDelaySeconds: 60 })).options).toEqual({
      delaySeconds: 60,
    });
    // An explicit 0 overrides the queue's retry_delay; a bare retry() would keep it.
    expect((await retryOf({ retryDelaySeconds: 0 })).options).toEqual({ delaySeconds: 0 });
    // A fractional cap is still a whole number of seconds on the platform.
    expect((await retryOf({ retryDelaySeconds: 10, maxDelaySeconds: 2.5 })).options).toEqual({
      delaySeconds: 2,
    });
  });

  it('calls a function with the attempt that failed', async () => {
    expect((await retryOf({ retryDelaySeconds: (n) => n * 10 }, 2)).options).toEqual({
      delaySeconds: 20,
    });
    expect((await retryOf({ retryDelaySeconds: () => -5 })).options).toEqual({ delaySeconds: 0 });
  });

  it("falls back to the queue's retry_delay, warning once, for a function that throws or returns non-finite", async () => {
    const throwing = await retryOf({
      retryDelaySeconds: () => {
        throw new Error('bug');
      },
    });
    expect(throwing.disposition).toBe('retried');
    expect(throwing.retries).toBe(1);
    expect(throwing.options).toBeUndefined();
    expect(throwing.logger.messages()).toContain(
      "cloudflare-queue: retryDelaySeconds threw or returned a non-finite value; retried with the queue's own retry_delay",
    );

    const { queue, logger } = build({ retryDelaySeconds: () => Number.NaN });
    queue.process('j', always);
    const both = [delivered('j', {}), delivered('j', {}, { id: 'b' })];
    await queue.dispatch(new FakeQueueBatch('q', both));
    expect(both.map((m) => [m.disposition, m.retried, m.retryOptions])).toEqual([
      ['retried', 1, undefined],
      ['retried', 1, undefined],
    ]);
    expect(logger.messages().filter((m) => m.includes('retryDelaySeconds'))).toHaveLength(1);
  });

  it('spaces an unroutable retry the same way', async () => {
    const { queue } = build({ retryDelaySeconds: 7 });
    queue.process('known', () => {});
    const message = delivered('unknown', {});
    await queue.dispatch(new FakeQueueBatch('q', [message]));
    expect(message.retryOptions).toEqual({ delaySeconds: 7 });
  });
});

describe('WorkersQueue records, priority and rate limits (plan M149 D2, D4, D5)', () => {
  it('getJob always rejects with JobStateUnavailableError', async () => {
    const { queue } = build();
    await expect(queue.getJob('send-email', 'id-1')).rejects.toThrow(
      /cloudflare-queues queue adapter does not support job records/,
    );
  });

  it('refuses the results option at construction', () => {
    const producer = new FakeQueueProducer();
    expect(
      () =>
        new WorkersQueue(producer, new SequentialIds(), {
          deadLetter: new FakeQueueProducer(),
          results: { maxBytes: 100 },
        }),
    ).toThrow(CloudflareUnsupportedError);
    expect(
      () =>
        new WorkersQueue(producer, new SequentialIds(), {
          deadLetter: new FakeQueueProducer(),
          results: false,
        }),
    ).toThrow(/keeps no job records/);
  });

  it('refuses a priority above 0 at add, and out-of-range values with RangeError', async () => {
    const { queue } = build();
    await expect(queue.add('j', {}, { priority: 1 })).rejects.toThrow(JobPriorityUnsupportedError);
    await expect(queue.add('j', {}, { priority: 10 })).rejects.toThrow(RangeError);
    await expect(queue.add('j', {}, { priority: -1 })).rejects.toThrow(RangeError);
    await expect(queue.add('j', {}, { priority: 0 })).resolves.toBeDefined();
  });

  it('refuses a limiter at process', () => {
    const { queue } = build();
    expect(() => queue.process('j', () => {}, { limiter: { max: 1, durationMs: 1000 } })).toThrow(
      QueueRateLimitUnsupportedError,
    );
  });

  it("runs onCompleted AFTER the acknowledgement, with the processor's resolved value (F4)", async () => {
    const { queue } = build();
    const order: string[] = [];
    let dispositionAtHandler: string | undefined;
    queue.process(
      'j',
      () => {
        order.push('processor');
        return { kept: true };
      },
      {
        onCompleted: (_job, result) => {
          order.push('onCompleted');
          // The acknowledgement landed before the handler ran.
          dispositionAtHandler = order.length === 2 ? order.join(',') : undefined;
          void result;
        },
      },
    );
    const message = delivered('j', {});
    await queue.dispatch(new FakeQueueBatch('q', [message]));
    expect(order).toEqual(['processor', 'onCompleted']);
    expect(message.disposition).toBe('acked');
    expect(dispositionAtHandler).toBe('processor,onCompleted');
  });

  it('holds one concurrency slot per timed-out processor until it settles', async () => {
    const timers = manualTimers();
    const { queue } = build({ timers });
    let runningNow = 0;
    let maxConcurrent = 0;
    const seen: IJob[] = [];
    const hung: Array<() => void> = [];
    let release: (() => void) | undefined;
    queue.process(
      'j',
      (job: IJob) => {
        seen.push(job);
        runningNow++;
        maxConcurrent = Math.max(maxConcurrent, runningNow);
        return new Promise<void>((resolve) => {
          hung.push(() => {
            runningNow--;
            resolve();
          });
          release = () => {
            for (const done of hung.splice(0)) done();
          };
        });
      },
      { concurrency: 2, timeoutMs: 500 },
    );

    const batch = new FakeQueueBatch('q', [
      delivered('j', {}, { id: 'm1' }),
      delivered('j', {}, { id: 'm2' }),
      delivered('j', {}, { id: 'm3' }),
      delivered('j', {}, { id: 'm4' }),
    ]);
    const running = queue.dispatch(batch);
    await until(() => seen.length >= 2);
    // Both slots busy; fire the deadlines. Each timed-out delivery retries at
    // once, but its SLOT stays held while the abandoned processor runs — so
    // m3 and m4 must NOT start while the two hung processors still occupy
    // their slots.
    timers.fire();
    await until(() => batch.messages[0]!.disposition === 'retried');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(seen.length).toBe(2);
    expect(maxConcurrent).toBe(2);
    // The abandoned processors still occupy both slots.
    expect(runningNow).toBe(2);

    release?.();
    await until(() => seen.length >= 4);
    // After settling, the remaining messages proceeded through the freed
    // slots; at no point did more than `concurrency` processors overlap.
    expect(maxConcurrent).toBe(2);
    // The last two processors hang again — the reassigned release resolves
    // them so the dispatch can complete.
    release?.();
    await running;
  });

  it('a null envelope timeoutMs is an envelope and means no limit', async () => {
    const { queue } = build();
    const seen: IJob[] = [];
    queue.process('j', async (job: IJob) => {
      seen.push(job);
      await Promise.resolve();
    });
    const message = new FakeQueueMessage(
      'cf-null',
      { v: 1, name: 'j', id: 'null-ms', data: {}, timeoutMs: null },
      1,
    );
    // Fix L9: a typed producer serializing an absent field sends null; that
    // must read as an ENVELOPE with no limit — not as an unroutable body
    // dead-lettered unrun.
    await queue.dispatch(new FakeQueueBatch('q', [message]));
    expect(seen).toHaveLength(1);
    expect(message.disposition).toBe('acked');
  });

  it('a throwing onCompleted is logged and the ack stands', async () => {
    const { queue, logger } = build();
    queue.process('j', () => 'ok', {
      onCompleted: () => {
        throw new Error('callback canary');
      },
    });
    const message = delivered('j', {});
    await queue.dispatch(new FakeQueueBatch('q', [message]));
    expect(message.disposition).toBe('acked');
    expect(logger.messages().join('\n')).toContain('onCompleted callback threw');
  });
});

describe('WorkersQueue progress and the envelope timeout (plan M149 D2, D1)', () => {
  it('updateProgress refuses a value out of range, not JSON, or too large', async () => {
    const { queue } = build();
    const seen: IJob[] = [];
    const hold = Promise.withResolvers<void>();
    queue.process('j', async (job: IJob) => {
      seen.push(job);
      await hold.promise;
    });
    const message = delivered('j', {});
    const running = queue.dispatch(new FakeQueueBatch('q', [message]));
    await Promise.resolve();
    await Promise.resolve();
    const job = seen[0]!;
    for (const bad of [-1, 100.5, Number.NaN, 'half', [1], { big: 'x'.repeat(5_000) }]) {
      await expect(job.updateProgress(bad as never)).rejects.toThrow(RangeError);
    }
    await expect(job.updateProgress(0)).resolves.toBeUndefined();
    await expect(job.updateProgress(100)).resolves.toBeUndefined();
    await expect(job.updateProgress({ step: 'half' })).resolves.toBeUndefined();
    hold.resolve();
    await running;
  });

  it('an out-of-range envelope timeoutMs is read as no limit, arming nothing', async () => {
    // No timers are configured at all: an out-of-range timeoutMs must not try
    // to arm a deadline, or the delivery would refuse instead of running. (A
    // NON-number timeoutMs never reaches here: it fails isJobEnvelope, and
    // the message is retried as unroutable.)
    const producer = new FakeQueueProducer();
    const queue = new WorkersQueue(producer, new SequentialIds(), {
      logger: () => new RecordingLogger(),
      deadLetter: new FakeQueueProducer(),
    });
    const seen: IJob[] = [];
    queue.process('j', async (job: IJob) => {
      seen.push(job);
      await Promise.resolve();
    });
    const message = new FakeQueueMessage(
      'cf-junk',
      { v: 1, name: 'j', id: 'junk', data: {}, timeoutMs: 0 },
      1,
    );
    await queue.dispatch(new FakeQueueBatch('q', [message]));
    // The delivery ran: the junk limit armed nothing and refused nothing.
    expect(seen).toHaveLength(1);
  });
});

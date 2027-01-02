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
 * The queue size limit, diagnosed on refusal: a failed send whose JSON body is
 * larger than the 128 KB a queue message takes is named as such, with the
 * platform's own failure as the cause. Measured only after a failure, and only
 * for JSON bodies.
 */

import { describe, expect, it } from 'vitest';
import { httpStatusHintOf } from '@setu-ts/common';
import type { IQueue } from '@setu-ts/common';
import { FakeDurableObjectNamespace } from '../../do-fakes.ts';
import type { JobIdSource } from '../../../src/index.ts';
import { CloudflareUnsupportedError } from '../../../src/errors.ts';
import {
  oversizedMessageError,
  QUEUE_MAX_MESSAGE_BYTES,
} from '../../../src/queues/message-size-limit.ts';
import { WorkersQueue } from '../../../src/queues/workers-queue.ts';
import { WorkersBroker } from '../../../src/messaging/workers-broker.ts';
import { ExplodingQueueProducer, FakeBrokerRuntime } from '../../messaging-fakes.ts';

/** A payload whose JSON form carries `bytes` bytes, `:` being one byte. */
const payloadOf = (bytes: number): { readonly big: string } => ({ big: 'x'.repeat(bytes - 10) });

describe('oversizedMessageError', () => {
  it('names the 128 KB limit and keeps the platform failure as the cause', () => {
    const failure = new Error('queue put failed');
    const refusal = oversizedMessageError(payloadOf(QUEUE_MAX_MESSAGE_BYTES + 1), failure);
    expect(refusal).toBeInstanceOf(CloudflareUnsupportedError);
    expect(refusal?.message).toContain('128000');
    expect(refusal?.message).not.toContain('xxxxx');
    expect(refusal?.cause).toBe(failure);
    expect(httpStatusHintOf(refusal)).toEqual({
      status: 400,
      title: 'Bad Request',
      detail: expect.stringContaining('128000 bytes'),
    });
  });

  it('accepts a body of exactly the limit', () => {
    expect(
      oversizedMessageError(payloadOf(QUEUE_MAX_MESSAGE_BYTES), new Error('x')),
    ).toBeUndefined();
  });

  it('measures bytes, not code units', () => {
    // 70,000 two-byte characters: 70,000 code units, 140,000 bytes.
    const refusal = oversizedMessageError({ big: 'é'.repeat(70_000) }, new Error('x'));
    expect(refusal).toBeInstanceOf(CloudflareUnsupportedError);
  });

  it('lets a body with no JSON form pass unchanged', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(oversizedMessageError(cyclic, new Error('x'))).toBeUndefined();
    expect(oversizedMessageError(undefined, new Error('x'))).toBeUndefined();
  });

  it('lets a small body pass unchanged', () => {
    expect(oversizedMessageError({ id: 1 }, new Error('x'))).toBeUndefined();
  });
});

describe('WorkersQueue.add refusals by size', () => {
  const ids: JobIdSource = { uuid: () => 'job-1' };

  function queue(producer: unknown): IQueue {
    return new WorkersQueue(producer as never, ids, { deadLetter: false });
  }

  it('names the size limit when the platform refuses an oversized job', async () => {
    const caught = await queue(new ExplodingQueueProducer())
      .add('emails', payloadOf(QUEUE_MAX_MESSAGE_BYTES + 1))
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(caught).toBeInstanceOf(CloudflareUnsupportedError);
    expect((caught as Error).message).toContain('128000');
    // The platform's own refusal is kept as the cause.
    expect((caught as { cause?: Error }).cause?.message).toBe('queue send failed');
  });

  it('passes a refusal of a small job through unchanged', async () => {
    const caught = await queue(new ExplodingQueueProducer())
      .add('emails', { id: 1 })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect((caught as Error).message).toBe('queue send failed');
    expect(caught).not.toBeInstanceOf(CloudflareUnsupportedError);
  });
});

describe('WorkersBroker send refusals by size', () => {
  it('names the size limit when the platform refuses an oversized publish', async () => {
    const broker = new WorkersBroker(new ExplodingQueueProducer(), new FakeBrokerRuntime());
    const caught = await broker.publish('events', payloadOf(QUEUE_MAX_MESSAGE_BYTES + 1)).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(CloudflareUnsupportedError);
    expect((caught as Error).message).toContain('128000');
    expect((caught as { cause?: Error }).cause?.message).toBe('queue send failed');
  });

  it('passes a refusal of a small publish through unchanged', async () => {
    const broker = new WorkersBroker(new ExplodingQueueProducer(), new FakeBrokerRuntime());
    await expect(broker.publish('events', { id: 1 })).rejects.toThrow('queue send failed');
  });

  it('names the size limit when the platform refuses an oversized request', async () => {
    const producer = new ExplodingQueueProducer();
    const broker = new WorkersBroker(producer, new FakeBrokerRuntime(), {
      replyInbox: { namespace: new FakeDurableObjectNamespace('reply-inbox'), binding: 'INBOX' },
    });

    const caught = await broker.request('sum', payloadOf(QUEUE_MAX_MESSAGE_BYTES + 1)).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(CloudflareUnsupportedError);
    expect((caught as Error).message).toContain('128000');
    await broker.disconnect();
  });
});

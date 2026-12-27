/** Which failed replies come back, and which reply addresses a broker takes. */
import { describe, expect, it, vi } from 'vitest';
import { BackendUnavailableError } from '@setu-ts/common';
import { isTopicInboxAddress } from '../../src/brokers/inbox.ts';
import { isReplyOutage } from '../../src/brokers/reply-outage.ts';
import { PublishTimeoutError } from '../../src/index.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

const { runtime } = clockRuntime();
const timedOut = new PublishTimeoutError('late', { topic: 't', timeoutMs: 1 });

const unknownTopic = 'UNKNOWN_TOPIC_OR_PARTITION';
const refused = (fields: object): Error => Object.assign(new Error('refused'), fields);
const gaveUp = (fields: object): Error =>
  Object.assign(new Error('gave up', { cause: refused(fields) }), { retriable: false });

describe('a reply that could not be sent', () => {
  it.each([
    ['this broker is not connected', new Error('NatsBroker is not connected'), true, true],
    [
      'the broker is unavailable',
      new BackendUnavailableError('test', { cause: undefined }),
      true,
      true,
    ],
    ['it timed out and the broker is gone', timedOut, false, true],
    ['it timed out although the broker is reachable', timedOut, true, false],
    ['Kafka has no leader', refused({ retriable: true, type: 'LEADER_NOT_AVAILABLE' }), true, true],
    [
      'kafkajs gave up on that',
      gaveUp({ retriable: true, type: 'NOT_ENOUGH_REPLICAS' }),
      true,
      true,
    ],
    ['the topic is unknown', gaveUp({ retriable: true, type: unknownTopic }), true, false],
    ['Redis became a replica', new Error("READONLY You can't write"), true, true],
    ['Redis runs a script', new Error('BUSY Redis is busy running a script.'), true, true],
    ['the broker refused it', new Error('no such topic'), false, false],
  ])('when %s', async (_label, error, reachable, outage) => {
    const probe = vi.fn(() => Promise.resolve(reachable));
    await expect(isReplyOutage(error, probe, runtime)).resolves.toBe(outage);
    expect(probe).toHaveBeenCalledTimes(error === timedOut ? 1 : 0);
  });
});

describe('the address of a reply inbox', () => {
  it.each([
    [`rr.inbox.${crypto.randomUUID()}`, true],
    ['rr.inbox.id_1', true],
    ['rr.inbox.', false],
    ['orders', false],
    ['rr.inbox.a.b', false],
    ['rr.inbox.*', false],
    ['rr.inbox.a b', false],
    ['rr.inbox.a\r\nb', false],
    ['rr.inbox.a\n', false],
    [`rr.inbox.${'a'.repeat(65)}`, false],
  ])('%j: %s', (address, valid) => {
    expect(isTopicInboxAddress(address)).toBe(valid);
  });
});

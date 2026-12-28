import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mocked } from 'vitest';
import type { Admin } from 'kafkajs';
import { createServedTopics, fetchTopicOffsets } from '../fixtures/kafka-topics.ts';

type TopicsAdmin = Pick<Admin, 'createTopics' | 'fetchTopicOffsets'>;
type TopicOffsets = Awaited<ReturnType<Admin['fetchTopicOffsets']>>;

/** The error types a topic that is still being served can answer with. */
const SERVING_TYPES = [
  'UNKNOWN_TOPIC_OR_PARTITION',
  'LEADER_NOT_AVAILABLE',
  'NOT_LEADER_FOR_PARTITION',
] as const;

/** A kafkajs-shaped protocol error answering `type`. */
function servingError(type: string): Error {
  return Object.assign(new Error('broker answered'), { type });
}

/** An admin whose `createTopics` succeeds and whose offsets answers come from `fetch`. */
function fakeAdmin(fetch: (topic: string) => Promise<TopicOffsets>): Mocked<TopicsAdmin> {
  return {
    createTopics: vi.fn((_options: Parameters<Admin['createTopics']>[0]) => Promise.resolve(true)),
    fetchTopicOffsets: vi.fn(fetch),
  };
}

const topicConfig = { topic: 'served-topic', numPartitions: 1, replicationFactor: 1 };

describe('the shared Kafka topic fixtures', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([...SERVING_TYPES])(
    'retries %s once and resolves when the topic then serves',
    async (type) => {
      let calls = 0;
      const admin = fakeAdmin(() => {
        calls++;
        if (calls === 1) return Promise.reject(servingError(type));
        return Promise.resolve([]);
      });
      const served = createServedTopics(admin, [topicConfig]);
      await vi.advanceTimersByTimeAsync(200);
      await expect(served).resolves.toBeUndefined();
      expect(calls).toBe(2);
      expect(admin.fetchTopicOffsets).toHaveBeenCalledTimes(2);
      expect(admin.createTopics).toHaveBeenCalledTimes(1);
      expect(admin.createTopics.mock.calls[0]?.[0]).toEqual({
        topics: [topicConfig],
        waitForLeaders: false,
      });
    },
  );

  it('retries a serving type found only on the wrapped cause', async () => {
    let calls = 0;
    const admin = fakeAdmin(() => {
      calls++;
      if (calls === 1) {
        return Promise.reject(
          new Error('wrapped', { cause: servingError('LEADER_NOT_AVAILABLE') }),
        );
      }
      return Promise.resolve([]);
    });
    const served = createServedTopics(admin, [topicConfig]);
    await vi.advanceTimersByTimeAsync(200);
    await expect(served).resolves.toBeUndefined();
    expect(calls).toBe(2);
  });

  it.each([
    ['a plain refusal', new Error('policy refused the topic')],
    [
      'a retriable error of another kind',
      Object.assign(new Error('network gone'), { retriable: true }),
    ],
  ] as Array<[string, Error]>)(
    'rejects at once on %s, rethrowing the same object',
    async (_label, refusal) => {
      const admin = fakeAdmin(() => Promise.reject(refusal));
      const served = createServedTopics(admin, [topicConfig]).catch((error: unknown) => error);
      await expect(served).resolves.toBe(refusal);
      expect(admin.fetchTopicOffsets).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects with the timeout message and the last error as cause when the topic never serves', async () => {
    const answers: Error[] = [];
    const admin = fakeAdmin(() => {
      const answer = servingError('UNKNOWN_TOPIC_OR_PARTITION');
      answers.push(answer);
      return Promise.reject(answer);
    });
    const outcome = fetchTopicOffsets(admin, 'never-serving-topic', 250).catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    const caught = await outcome;
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(
      'Kafka did not serve topic never-serving-topic within 250 ms',
    );
    expect((caught as Error).cause).toBe(answers.at(-1));
    // Three serving answers at 0, 100 and 200 ms; at 300 ms the deadline has passed.
    expect(answers).toHaveLength(4);
  });

  it('waits for every topic of the list', async () => {
    const topics = ['first-topic', 'second-topic'].map((topic) => ({
      topic,
      numPartitions: 1,
      replicationFactor: 1,
    }));
    const fetched: string[] = [];
    const admin = fakeAdmin((topic: string) => {
      fetched.push(topic);
      const mine = fetched.filter((name) => name === topic).length;
      if (mine === 1) return Promise.reject(servingError('NOT_LEADER_FOR_PARTITION'));
      return Promise.resolve([]);
    });
    const served = createServedTopics(admin, topics);
    await vi.advanceTimersByTimeAsync(400);
    await expect(served).resolves.toBeUndefined();
    expect(fetched).toEqual(['first-topic', 'first-topic', 'second-topic', 'second-topic']);
    expect(admin.createTopics.mock.calls[0]?.[0]).toEqual({ topics, waitForLeaders: false });
  });
});

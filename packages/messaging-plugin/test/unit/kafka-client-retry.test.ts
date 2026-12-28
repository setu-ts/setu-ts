import { describe, expect, it } from 'vitest';
import { kafkaClientRetry } from '../../src/brokers/kafka-broker.ts';
import type { KafkaOptions } from '../../src/interfaces/index.ts';

describe('kafkaClientRetry', () => {
  it('passes on the fields that are set and leaves the others to kafkajs', () => {
    expect(kafkaClientRetry(undefined)).toEqual({});
    const retry = { retries: undefined, initialRetryTime: 50 } as unknown as KafkaOptions['retry'];
    class Policy {
      get retries(): number {
        return 9;
      }
    }
    expect(kafkaClientRetry(new Policy())).toEqual({ retry: { retries: 9 } });
    const { retry: passed } = kafkaClientRetry(retry);
    expect(Object.entries(passed ?? {})).toEqual([['initialRetryTime', 50]]);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { guardLogger } from '../../src/brokers/broker-logger.ts';
import { kafkaLogCreator } from '../../src/brokers/kafka-log.ts';

describe('what kafkajs logs', () => {
  const written = (entry: object): unknown[] => {
    const warn = vi.fn();
    kafkaLogCreator(guardLogger({ error: vi.fn(), warn })!)()(entry);
    return warn.mock.calls.map(([line]) => line as unknown);
  };

  it.each<[string, object, string[]]>([
    [
      'an error, with its source and broker, and nothing else of the entry',
      {
        namespace: 'Connection',
        level: 1,
        log: { message: 'Connection error', broker: 'kafka:9092', payload: 'secret' },
      },
      ['kafkajs Connection: Connection error (broker kafka:9092)'],
    ],
    [
      'a warning without either',
      { namespace: '', level: 2, log: { message: 'Slow' } },
      ['kafkajs: Slow'],
    ],
    ['no information', { level: 4, log: { message: 'Starting' } }, []],
    ['no entry without a level', { log: { message: 'x' } }, []],
    ['no entry without a message', { level: 1, log: { message: 5 } }, []],
    ['no empty entry', { level: 1 }, []],
    [
      'not the notice about its default partitioner',
      { level: 2, log: { message: 'KafkaJS v2.0.0 switched default partitioner. To retain' } },
      [],
    ],
  ])('%s', (_label, entry, lines) => {
    expect(written(entry)).toEqual(lines);
  });
});

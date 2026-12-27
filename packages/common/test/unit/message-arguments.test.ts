import { describe, expect, it } from 'vitest';
import {
  checkMessageHandler,
  checkMessageTopic,
  checkSerializedMessage,
  describeValueKind,
  hasTopicWildcard,
  refuseTopicWildcard,
} from '../../src/index.ts';

describe('message argument checks', () => {
  it.each([undefined, null, '', ' ', '\t\n', 0, 42, {}, [], ['orders'], Symbol('x')])(
    'refuses the topic %o',
    (topic) => {
      expect(() => checkMessageTopic(topic)).toThrow(
        new TypeError(
          `A message topic must be non-blank text; received ${describeValueKind(topic)}`,
        ),
      );
    },
  );

  it('accepts any other string as a topic', () => {
    for (const topic of ['orders', 'orders.created', ' orders ', '*']) {
      expect(() => checkMessageTopic(topic)).not.toThrow();
    }
  });

  it.each([undefined, null, 'handler', {}, 1])('refuses the handler %o', (handler) => {
    expect(() => checkMessageHandler(handler)).toThrow(
      new TypeError(`A message handler must be a function; received ${describeValueKind(handler)}`),
    );
  });

  it('accepts a function as a handler', () => {
    expect(() => checkMessageHandler(() => {})).not.toThrow();
  });

  it.each([undefined, () => {}, Symbol('x')])(
    'refuses what %o serializes to, and accepts null',
    (message) => {
      expect(() => checkSerializedMessage(JSON.stringify(message))).toThrow(TypeError);
      expect(checkSerializedMessage(JSON.stringify(null))).toBe('null');
      expect(checkSerializedMessage('')).toBe('');
    },
  );

  it.each([
    ['*', true],
    ['>', true],
    ['#', true],
    ['orders.*', true],
    ['*.created', true],
    ['orders.>', true],
    ['a.#.b', true],
    ['orders', false],
    ['orders.c#', false],
    ['orders.*x', false],
    ['a>b', false],
    ['a..b', false],
  ])('reads the wildcard in %s as %s', (topic, wildcard) => {
    expect(hasTopicWildcard(topic)).toBe(wildcard);
    const refuse = (): void => refuseTopicWildcard('TestBroker', topic);
    if (wildcard) expect(refuse).toThrow(/^TestBroker does not support wildcard topics/);
    else expect(refuse).not.toThrow();
  });
});

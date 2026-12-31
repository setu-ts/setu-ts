/**
 * How a failed `send` is answered: `503` when every channel was unavailable,
 * `504` when the notification may have gone out, and `500` otherwise.
 */
import { describe, expect, it } from 'vitest';
import {
  BackendOutcomeUnknownError,
  BackendUnavailableError,
  httpStatusHintOf,
} from '@setu-ts/common';

import type { NotificationChannel } from '../../src/interfaces/index.ts';
import { NotificationService } from '../../src/services/notification-service.ts';

const SECRET = 'https://hooks.example/secret';
const FAILURES = {
  sent: undefined,
  unavailable: new BackendUnavailableError('slack', { cause: new Error(SECRET) }),
  unknown: new BackendOutcomeUnknownError('slack', { cause: new Error(SECRET) }),
  refused: new Error(`refused at ${SECRET}`),
} as const;
type Outcome = keyof typeof FAILURES;

const NOT_SENT = {
  status: 503,
  title: 'Service Unavailable',
  detail: 'The notification was not sent: every channel was unavailable.',
};
const MAYBE_SENT = {
  status: 504,
  title: 'Gateway Timeout',
  detail:
    'The notification may have been sent on some channels; at least one was unavailable or did not confirm it.',
};

const CASES: ReadonlyArray<readonly [readonly Outcome[], typeof NOT_SENT | undefined]> = [
  [['unavailable'], NOT_SENT],
  [['unavailable', 'unavailable'], NOT_SENT],
  [['unknown'], MAYBE_SENT],
  [['unavailable', 'unknown'], MAYBE_SENT],
  [['sent', 'unavailable'], MAYBE_SENT],
  [['sent', 'unknown'], MAYBE_SENT],
  [['refused'], undefined],
  [['sent', 'refused'], undefined],
  [['unavailable', 'refused'], undefined],
  [['unknown', 'refused'], undefined],
];

function serviceFor(outcomes: readonly Outcome[]) {
  const channels = new Map<string, NotificationChannel>();
  outcomes.forEach((outcome, index) => {
    const failure = FAILURES[outcome];
    const name = `c${index}`;
    channels.set(name, {
      name,
      send: () => (failure === undefined ? Promise.resolve() : Promise.reject(failure)),
    });
  });
  const notification = { channels: [...channels.keys()], to: {}, body: 'hello' };
  return { service: new NotificationService(channels), notification };
}

describe('the status of a failed NotificationService.send', () => {
  for (const [outcomes, expected] of CASES) {
    it(`${outcomes.join(' + ')} answers ${expected?.status ?? 500}`, async () => {
      const { service, notification } = serviceFor(outcomes);
      const error: unknown = await service.send(notification).catch((reason: unknown) => reason);

      // The error is the one `send` always threw, member for member.
      if (!(error instanceof AggregateError)) throw new Error('send did not reject');
      expect(error.message).toBe('One or more notification channels failed');
      expect(error.errors.map((member: Error) => member.cause)).toEqual(
        outcomes.map((outcome) => FAILURES[outcome]).filter((failure) => failure !== undefined),
      );
      expect(httpStatusHintOf(error)).toEqual(expected);
    });
  }

  it('an unknown channel name keeps the 500', async () => {
    const { service, notification } = serviceFor(['unavailable']);
    const error: unknown = await service
      .send({ ...notification, channels: ['c0', 'missing'] })
      .catch((reason: unknown) => reason);
    // Names are checked before anything is sent, so no channel failure is in it.
    expect(error).not.toBeInstanceOf(AggregateError);
    expect(String(error)).toContain('missing');
    expect(httpStatusHintOf(error)).toBeUndefined();
  });

  it('keeps the aggregate when a failure cannot be inspected', async () => {
    let reads = 0;
    // Passes the first type test, then throws from the next one.
    const hostile = new Proxy(new Error('refused'), {
      getPrototypeOf: () => {
        if (reads++ > 0) throw new Error('trap');
        return Error.prototype;
      },
    });
    const service = new NotificationService(
      new Map([['c0', { name: 'c0', send: () => Promise.reject(hostile) }]]),
    );
    const error: unknown = await service
      .send({ channels: ['c0'], to: {}, body: 'hello' })
      .catch((reason: unknown) => reason);
    if (!(error instanceof AggregateError)) throw new Error('send did not reject as documented');
    expect((error.errors[0] as Error).cause).toBe(hostile);
    expect(httpStatusHintOf(error)).toBeUndefined();
    expect(reads).toBe(2);
  });

  it('sendSettled still reports every channel and never rejects', async () => {
    const { service, notification } = serviceFor(['sent', 'unavailable']);
    const settled = await service.sendSettled(notification);
    expect(settled.map(({ channel, ok }) => [channel, ok])).toEqual([
      ['c0', true],
      ['c1', false],
    ]);
  });
});

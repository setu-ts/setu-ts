/**
 * How a failed publish is classified: a broker refusal before the send is an
 * outage with no question asked; an uncertain outcome asks the broker whether
 * it is reachable, bounded; anything else is an ordinary failure. The names are
 * matched after an `instanceof Error` check, so a class from another installed
 * copy of `common` is still recognised.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { BackendOutcomeUnknownError, BackendUnavailableError } from '@setu-ts/common';

import { PublishTimeoutError } from '../../../src/errors.ts';
import { classifyPublishFailure, isBrokerOutage } from '../../../src/outbox/publish-failure.ts';
import { flush, outboxClock } from '../../fixtures/outbox.ts';

/** An error carrying a name, as another installed copy of a class would. */
function named(name: string): Error {
  const error = new Error('a publish failed');
  error.name = name;
  return error;
}

describe('classifyPublishFailure', () => {
  it.each([
    ['BackendUnavailableError', 'unavailable'],
    ['BackendOutcomeUnknownError', 'outcome-unknown'],
    ['PublishTimeoutError', 'outcome-unknown'],
    ['SomeOtherError', 'ordinary'],
  ])('classifies an error named %s as %s', (name, kind) => {
    expect(classifyPublishFailure(named(name), false)).toBe(kind);
  });

  it('recognises the real classes by name', () => {
    expect(
      classifyPublishFailure(new BackendUnavailableError('test', { cause: null }), false),
    ).toBe('unavailable');
    expect(
      classifyPublishFailure(new BackendOutcomeUnknownError('test', { cause: null }), false),
    ).toBe('outcome-unknown');
    expect(
      classifyPublishFailure(new PublishTimeoutError('late', { topic: 't', timeoutMs: 1 }), false),
    ).toBe('outcome-unknown');
  });

  it('treats the relay’s own publish timeout as an uncertain outcome', () => {
    expect(classifyPublishFailure(new Error('anything'), true)).toBe('outcome-unknown');
    expect(classifyPublishFailure(named('BackendUnavailableError'), true)).toBe('unavailable');
  });

  it.each([['a string'], [42], [null], [undefined], [{ name: 'BackendUnavailableError' }]])(
    'classifies a non-Error (%s) as ordinary',
    (value) => {
      expect(classifyPublishFailure(value, false)).toBe('ordinary');
    },
  );
});

describe('isBrokerOutage', () => {
  const unavailable = new BackendUnavailableError('test', { cause: null });
  const unknown = new BackendOutcomeUnknownError('test', { cause: null });
  const ordinary = new Error('an unroutable message');

  /** A reachability question that fails the test if it is ever asked. */
  const neverAsk = (): Promise<boolean | undefined> => {
    throw new Error('the broker was asked');
  };

  it('answers outage for an unavailable broker without asking anything', async () => {
    const clock = outboxClock();
    const ask = vi.fn(neverAsk);
    expect(await isBrokerOutage(unavailable, false, ask, clock.runtime, 100)).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it('answers ordinary for an ordinary failure without asking anything', async () => {
    const clock = outboxClock();
    const ask = vi.fn(neverAsk);
    expect(await isBrokerOutage(ordinary, false, ask, clock.runtime, 100)).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });

  it('answers outage for an uncertain outcome with no probe', async () => {
    const clock = outboxClock();
    expect(await isBrokerOutage(unknown, false, undefined, clock.runtime, 100)).toBe(true);
  });

  const ANSWERS: readonly [string, () => Promise<boolean | undefined>, boolean][] = [
    ['true', () => Promise.resolve(true), false],
    ['false', () => Promise.resolve(false), true],
    ['undefined', () => Promise.resolve(undefined), true],
    ['a rejection', () => Promise.reject(new Error('probe failed')), true],
  ];

  it.each(ANSWERS)(
    'answers a reachability question resolving %s',
    async (_label, reachable, outage) => {
      const clock = outboxClock();
      expect(await isBrokerOutage(unknown, false, reachable, clock.runtime, 100)).toBe(outage);
      expect(clock.timerCount()).toBe(0);
    },
  );

  it('answers outage when the reachability question never settles within its bound', async () => {
    const clock = outboxClock();
    const reachable = (): Promise<boolean | undefined> => new Promise(() => {});
    const promise = isBrokerOutage(unknown, false, reachable, clock.runtime, 100);
    await flush();
    await clock.advance(100);
    expect(await promise).toBe(true);
    expect(clock.timerCount()).toBe(0);
  });

  it.each([0, -5])('answers outage without asking when %i ms are left', async (boundMs) => {
    const clock = outboxClock();
    // A rejection counts as an outage too, so only the call itself shows it.
    const ask = vi.fn(neverAsk);
    expect(await isBrokerOutage(unknown, false, ask, clock.runtime, boundMs)).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it('waits a whole number of milliseconds', async () => {
    const clock = outboxClock();
    const reachable = (): Promise<boolean | undefined> => new Promise(() => {});
    let outage: boolean | undefined;
    void isBrokerOutage(unknown, false, reachable, clock.runtime, 0.4).then((o) => (outage = o));
    await flush();
    await clock.advance(1);
    await flush();
    expect(outage).toBe(true);
  });

  it('asks the broker for the relay’s own publish timeout too', async () => {
    const clock = outboxClock();
    expect(
      await isBrokerOutage(ordinary, true, () => Promise.resolve(true), clock.runtime, 100),
    ).toBe(false);
    expect(
      await isBrokerOutage(ordinary, true, () => Promise.resolve(false), clock.runtime, 100),
    ).toBe(true);
  });
});

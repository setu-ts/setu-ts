import { once, EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { finished } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { isAbortRejection } from '../../src/index.ts';

const reason = new Error('stopping');

/** An error with the reason `links` causes away. */
function wrapped(links: number): unknown {
  let error: Error = reason;
  for (let index = 0; index < links; index++) error = new Error('outer', { cause: error });
  return error;
}

async function rejectionOf(run: (signal: AbortSignal) => Promise<unknown>): Promise<unknown> {
  const controller = new AbortController();
  const pending = run(controller.signal);
  controller.abort(reason);
  return await pending.then(
    () => 'resolved',
    (error: unknown) => error,
  );
}

const looping = new Error('loop');
looping.cause = looping;
const revoked = Proxy.revocable({}, {});
revoked.revoke();
const throwingCause = Object.defineProperty(new Error('outer'), 'cause', {
  get(): never {
    throw new Error('unreadable');
  },
});

describe('isAbortRejection', () => {
  it.each<[string, () => unknown, boolean]>([
    ['the reason', () => reason, true],
    ['the reason behind one error', () => wrapped(1), true],
    ['the reason behind eight errors', () => wrapped(8), true],
    ['the reason behind nine errors', () => wrapped(9), false],
    ['another error', () => new Error('disk full'), false],
    ['another error with the same message', () => new Error('stopping'), false],
    ['a cause chain that loops', () => looping, false],
    ['a revoked proxy', () => revoked.proxy, false],
    ['a cause that throws when it is read', () => throwingCause, false],
    ['nothing', () => undefined, false],
    ['null', () => null, false],
    ['text', () => 'stopping', false],
    ['the abort error of the platform', () => new DOMException('x', 'AbortError'), true],
    ['an object with the code of an abort', () => ({ code: 'ABORT_ERR' }), true],
  ])('%s', (_label, error, expected) => {
    expect(isAbortRejection(error(), reason)).toBe(expected);
  });

  it('does not match a missing reason with an error that has no cause', () => {
    expect(isAbortRejection(new Error('disk full'), undefined)).toBe(false);
    expect(isAbortRejection(undefined, undefined)).toBe(false);
  });

  it.each<[string, (signal: AbortSignal) => Promise<unknown>]>([
    ['timers', (signal) => sleep(60_000, undefined, { signal })],
    ['events', (signal) => once(new EventEmitter(), 'never', { signal })],
    ['streams', (signal) => finished(new PassThrough(), { signal })],
  ])('recognises the rejection of node %s', async (_label, run) => {
    const error = await rejectionOf(run);
    expect(error).not.toBe(reason);
    expect(isAbortRejection(error, reason)).toBe(true);
  });
});

/** One PING per connection until a call on it is answered again. */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  replaceSilentConnections,
  SILENT_PING_TIMEOUT_MS,
} from '../../src/client/silent-connection.ts';

type Reply = (error: Error | null) => void;

function connection(ping: (reply: Reply) => boolean) {
  const session = { closed: false, destroyed: false, ping: vi.fn(ping), destroy: vi.fn() };
  const manager = {
    request: (): Promise<EventEmitter> =>
      Promise.resolve(Object.assign(new EventEmitter(), { session })),
  };
  replaceSilentConnections(manager, () => new Error('lost'));
  const call = async (answered: boolean): Promise<void> => {
    const stream = await manager.request();
    if (answered) stream.emit('response');
    stream.emit('close');
  };
  return { session, call };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('replaceSilentConnections', () => {
  it('sends one PING until a call is answered again', async () => {
    const { session, call } = connection((reply) => {
      reply(null);
      return true;
    });
    for (let i = 0; i < 5; i++) await call(false);
    expect(session.ping).toHaveBeenCalledTimes(1);
    await call(true);
    expect(session.ping).toHaveBeenCalledTimes(1);
    await call(false);
    expect(session.ping).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(SILENT_PING_TIMEOUT_MS * 2);
    expect(session.destroy).not.toHaveBeenCalled();
  });

  it('gives up a connection that does not answer the PING', async () => {
    const { session, call } = connection(() => true);
    await call(false);
    vi.advanceTimersByTime(SILENT_PING_TIMEOUT_MS - 1);
    expect(session.destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(session.destroy).toHaveBeenCalledTimes(1);
  });

  it('leaves a connection that ended by itself', async () => {
    const { session, call } = connection(() => {
      throw new Error('closed');
    });
    await call(false);
    vi.advanceTimersByTime(SILENT_PING_TIMEOUT_MS);
    expect(session.destroy).not.toHaveBeenCalled();
    session.closed = true;
    await call(false);
    expect(session.ping).toHaveBeenCalledTimes(1);
  });
});

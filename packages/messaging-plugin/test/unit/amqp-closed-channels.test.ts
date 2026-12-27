/** A new channel waits for the last frames of one the server closed. */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { ClosedChannels } from '../../src/brokers/amqp-closed-channels.ts';
import type { IAmqpConnection } from '../../src/interfaces/index.ts';
import { flushCloud } from '../fixtures/cloud-transports.ts';

class Connection extends EventEmitter implements IAmqpConnection {
  createChannel = (): Promise<unknown> => Promise.resolve();
  close = (): Promise<void> => Promise.resolve();
}

/** A channel as amqplib keeps it: its frames wait in the buffer of its number. */
function channelOf(buffer: unknown): unknown {
  return { ch: 1, connection: { channels: [null, { buffer }] } };
}

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function isDone(work: Promise<void>): Promise<boolean> {
  let done = false;
  void work.then(() => (done = true));
  await flushCloud();
  await turn();
  return done;
}

describe('a closed channel', () => {
  it('holds back the next one until its last frame is sent', async () => {
    const [closed, connection, buffer] = [
      new ClosedChannels(),
      new Connection(),
      new PassThrough({ objectMode: true }),
    ];
    const closedByServer = closed.opened(connection, channelOf(buffer));
    expect(await isDone(closed.sent(connection))).toBe(true);
    buffer.write('body');
    closedByServer();
    buffer.end();
    const sent = closed.sent(connection);
    expect(await isDone(sent)).toBe(false);
    expect(await isDone(closed.sent(new Connection()))).toBe(true);
    expect(buffer.read()).toBe('body');
    buffer.resume();
    await sent;
    expect(connection.listenerCount('close')).toBe(0);
    expect(await isDone(closed.sent(connection))).toBe(true);
  });

  it('holds back nothing once the connection is closed', async () => {
    const [closed, connection, buffer] = [
      new ClosedChannels(),
      new Connection(),
      new PassThrough({ objectMode: true }),
    ];
    const ends = buffer.listenerCount('end');
    const closedByServer = closed.opened(connection, channelOf(buffer));
    buffer.write('body');
    closedByServer();
    const sent = closed.sent(connection);
    expect(await isDone(sent)).toBe(false);
    connection.emit('close');
    await sent;
    expect(buffer.listenerCount('end')).toBe(ends);
  });

  it.each([
    ['no number', {}],
    ['no connection', { ch: 1 }],
    ['no buffer', channelOf(undefined)],
    ['a buffer without events', channelOf({ on: () => {} })],
  ])('holds back nothing when it has %s', async (_, channel) => {
    const [closed, connection] = [new ClosedChannels(), new Connection()];
    closed.opened(connection, channel)();
    expect(await isDone(closed.sent(connection))).toBe(true);
  });
});

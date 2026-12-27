/**
 * Lets a channel the server closed finish sending before the next one opens.
 *
 * amqplib gives the number of a closed channel to the next one at once, so the
 * old one must have sent everything first. amqplib has no public way to ask:
 * this reads the buffer it keeps for each channel, and does not wait where
 * there is none.
 *
 * @module
 */
import type { IAmqpConnection } from '../interfaces/index.ts';

type Emitter = Required<Pick<IAmqpConnection, 'on' | 'off'>>;

function isEmitter(value: unknown): value is Emitter {
  const { on, off } = (value ?? {}) as Partial<Emitter>;
  return typeof on === 'function' && typeof off === 'function';
}

/** The buffer amqplib writes a channel's frames to, until the socket takes them. */
function bufferOf(channel: unknown): Emitter | null {
  const { ch, connection } = channel as {
    readonly ch?: number;
    readonly connection?: { readonly channels?: readonly ({ buffer?: unknown } | null)[] };
  };
  const buffer = ch === undefined ? undefined : connection?.channels?.[ch]?.buffer;
  return isEmitter(buffer) ? buffer : null;
}

/** What closed channels still have to send, per connection. */
export class ClosedChannels {
  readonly #sending = new WeakMap<object, Set<Promise<void>>>();

  /**
   * Notes a channel that was just opened.
   *
   * @param connection - The connection it was opened on
   * @param channel - The channel
   * @returns What to call when the server closes the channel
   */
  opened(connection: IAmqpConnection, channel: unknown): () => void {
    // Read now: amqplib forgets the buffer when it closes the channel.
    const buffer = bufferOf(channel);
    return () => {
      if (buffer === null) return;
      const sending = this.#sending.get(connection) ?? new Set();
      this.#sending.set(connection, sending);
      const sent = new Promise<void>((resolve) => {
        const done = (): void => {
          buffer.off('end', done);
          connection.off?.('close', done);
          resolve();
        };
        buffer.on('end', done);
        // Nothing is sent after that.
        connection.on?.('close', done);
      }).then(() => void sending.delete(sent));
      sending.add(sent);
    };
  }

  /**
   * Waits until every channel the server closed has sent its last frame, or
   * the connection is closed.
   *
   * @param connection - The connection the next channel opens on
   */
  async sent(connection: IAmqpConnection): Promise<void> {
    const sending = this.#sending.get(connection);
    while (sending !== undefined && sending.size > 0) await Promise.all(sending);
  }
}

/**
 * A message body that is already text.
 *
 * The request-reply core serializes a reply BEFORE it publishes, so a result
 * that cannot be written is told apart from a transport failure. It then hands
 * the text to the broker's ordinary publish in this wrapper, and
 * {@linkcode serializeMessage} returns that text instead of serializing again.
 *
 * Package-internal, and never exported from `src/index.ts`: an application
 * cannot build one, so application data is always serialized.
 *
 * @module
 */
import { checkSerializedMessage } from '@setu-ts/common';
import type { ISerializer } from '../serializers/serializer.ts';

/** Text a serializer already produced. @internal */
export class SerializedMessage {
  /** The serialized body. */
  readonly text: string;

  /** @param text - The serialized body */
  constructor(text: string) {
    this.text = text;
  }
}

/**
 * The one place a broker turns a message into the text it sends.
 *
 * @param serializer - The configured serializer
 * @param message - The payload, or text that is already serialized
 * @returns The text to send
 * @throws {TypeError} When the serializer returns no text
 * @throws Whatever the serializer throws
 * @internal
 */
export function serializeMessage(serializer: ISerializer, message: unknown): string {
  return message instanceof SerializedMessage
    ? message.text
    : checkSerializedMessage(serializer.serialize(message));
}

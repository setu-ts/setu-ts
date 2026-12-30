/**
 * Matches a reply frame to the request that opened its inbox.
 *
 * @module
 * @since 0.2.0
 */

import { CloudflareRemoteHandlerError } from '../errors.ts';
import { isReplyEnvelope } from './message-envelope.ts';

/** Reply budget when the call and binding both omit one. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 5000;

/** The reply and delivery callbacks for one request. */
interface IRequestCorrelation<T> {
  readonly reply: Promise<T>;
  reject(reason: unknown): void;
  onReply(raw: string): void;
}

/**
 * Creates a reply promise for one correlation id.
 *
 * @param correlationId - The id the reply must carry
 * @returns The reply promise and callbacks for its inbox
 * @internal
 * @since 0.15.0
 */
export function createRequestCorrelation<T>(correlationId: string): IRequestCorrelation<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  // An inbox can drop while its upgrade is still finishing.
  void promise.catch(() => undefined);
  return {
    reply: promise,
    reject,
    onReply(raw) {
      let reply: unknown;
      try {
        reply = JSON.parse(raw);
      } catch {
        return;
      }
      if (!isReplyEnvelope(reply) || reply.correlationId !== correlationId) return;
      if (reply.ok) resolve(reply.payload as T);
      else reject(new CloudflareRemoteHandlerError(reply.error ?? 'unknown error'));
    },
  };
}

/**
 * LogProvider — the zero-dependency default backend. It never sends a real
 * email: each message is recorded in memory, forwarded to an optional `sink`,
 * and logged via the resolved {@linkcode ILogger}. Works on every runtime
 * (including Cloudflare Workers); intended for testing and local development.
 *
 * @module
 */
import { describeError, observeCallback } from '@setu-ts/common';
import type { MailSendResult } from '@setu-ts/common';
import type { ILogger, MailProvider, OutgoingMail } from '../interfaces/index.ts';
import { readLogOptions } from '../option-checks.ts';

/**
 * Options for {@linkcode LogProvider}.
 *
 * @since 0.1.0
 */
export interface LogProviderOptions {
  /** Logger to write each send to (typically `ctx.logger`). */
  logger?: ILogger;
  /** Called with each sent message — a read-back seam for tests/hooks. */
  sink?: (message: OutgoingMail) => void;
}

/**
 * Records outgoing mail instead of sending it.
 *
 * @since 0.1.0
 */
export class LogProvider implements MailProvider {
  readonly #logger: ILogger | undefined;
  readonly #sink: ((message: OutgoingMail) => void) | undefined;
  readonly #messages: OutgoingMail[] = [];
  #ready = false;

  /**
   * @param options - Logger and read-back sink
   */
  constructor(options?: LogProviderOptions) {
    if (options !== undefined) readLogOptions(options);
    this.#logger = options?.logger;
    this.#sink = options?.sink;
  }

  /** The most recent 1,000 messages, in send order; the sink receives every message. */
  get messages(): readonly OutgoingMail[] {
    return this.#messages;
  }

  connect(): Promise<void> {
    this.#ready = true;
    return Promise.resolve();
  }

  disconnect(): Promise<void> {
    this.#ready = false;
    return Promise.resolve();
  }

  isReady(): boolean {
    return this.#ready;
  }

  /**
   * M70c: a log provider never touches a network, so it is always reachable
   * (M47).
   *
   * @returns `true`
   * @since 0.1.0
   */
  isHealthy(): Promise<boolean> {
    return Promise.resolve(true);
  }

  /**
   * Records and logs a message.
   *
   * Refused outside `connect()`..`disconnect()`, like every other provider, so
   * a send after `app.stop()` reports the failure rather than a delivery that
   * a real provider would have refused. No backend is touched, so nothing is
   * ever reported as refused.
   *
   * @param message - The outgoing mail
   * @returns An empty refusal list: the log "server" takes every recipient
   * @throws {Error} If the provider is not connected (as a rejection)
   */
  send(message: OutgoingMail): Promise<MailSendResult> {
    if (!this.#ready) {
      return Promise.reject(new Error('LogProvider is not connected'));
    }
    this.#messages.push(message);
    if (this.#messages.length > 1_000) {
      this.#messages.shift();
    }
    if (this.#sink !== undefined) {
      const sink = this.#sink;
      observeCallback(
        () => sink(message),
        (error) => {
          this.#logger?.warn('mail sink failed', { error: describeError(error) });
        },
      );
    }
    this.#logger?.info('mail sent (log provider)', {
      from: message.from,
      to: Array.isArray(message.to) ? message.to.join(', ') : message.to,
      subject: message.subject,
      ...(message.replyTo === undefined
        ? {}
        : {
            replyTo: Array.isArray(message.replyTo) ? message.replyTo.join(', ') : message.replyTo,
          }),
      ...(message.headers === undefined ? {} : { headers: Object.keys(message.headers) }),
      ...(message.attachments === undefined
        ? {}
        : {
            attachments: message.attachments.map((attachment) => ({
              filename: attachment.filename,
              ...(attachment.contentType === undefined
                ? {}
                : { contentType: attachment.contentType }),
              bytes: attachment.content.byteLength,
            })),
          }),
    });
    return Promise.resolve({ rejected: [] });
  }
}

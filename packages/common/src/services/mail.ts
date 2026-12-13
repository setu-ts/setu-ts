/**
 * Email contract, implemented by the MailPlugin's providers (SMTP, SES,
 * SendGrid, log) under `CAPABILITIES.MAIL`.
 *
 * @module
 */

/** In-memory attachment; string content is UTF-8 text. @since 0.13.0 */
export interface MailAttachment {
  /** Well-formed filename, 1–255 characters, without C0 controls or DEL. @since 0.13.0 */
  readonly filename: string;
  /** Attachment bytes, or text to encode as UTF-8. @since 0.13.0 */
  readonly content: Uint8Array | string;
  /** MIME type without parameters. @since 0.13.0 */
  readonly contentType?: string;
  /** Header-safe id without angle brackets; makes the attachment inline. @since 0.13.0 */
  readonly contentId?: string;
}

/**
 * An outgoing email message.
 *
 * @since 0.1.0
 */
export interface MailMessage {
  /** Recipient address(es). */
  readonly to: string | readonly string[];
  /** Sender address; omitted to use the provider default. */
  readonly from?: string;
  /** Subject line. */
  readonly subject: string;
  /** HTML body. */
  readonly html?: string;
  /** Plain-text body. */
  readonly text?: string;
  /** Carbon-copy recipients. */
  readonly cc?: readonly string[];
  /** Blind-carbon-copy recipients. */
  readonly bcc?: readonly string[];
  /** In-memory attachments; a contentId supports HTML cid: references. @since 0.13.0 */
  readonly attachments?: readonly MailAttachment[];
}

/**
 * Changes an outgoing message, or cancels it by returning `false`. Interceptors
 * run in order after template rendering and before the mailer fills defaults
 * and validates, so validation applies to the final message. A throwing
 * interceptor fails the send.
 *
 * @param message - The message as the previous interceptor left it
 * @returns The message to send (the same one or a new one), or `false`
 * @since 0.14.0
 */
export type MailInterceptor = (
  message: MailMessage,
) => MailMessage | false | Promise<MailMessage | false>;

/**
 * The envelope of a message, as mail events carry it — never the body or
 * attachment bytes. `bcc` is included: every listener sees it.
 *
 * @since 0.14.0
 */
export interface MailEnvelope {
  /** Sender, when known. */
  readonly from?: string;
  /** Recipients. */
  readonly to: readonly string[];
  /** Carbon-copy recipients. */
  readonly cc: readonly string[];
  /** Blind-carbon-copy recipients. */
  readonly bcc: readonly string[];
  /** Subject line. */
  readonly subject: string;
  /** Attachment names and sizes in bytes. */
  readonly attachments: readonly { readonly filename: string; readonly size: number }[];
  /**
   * Present only when a list was cut. Each list keeps its first 1000 entries;
   * a member is present only for a cut list and counts the entries left out
   * (its length minus 1000), so a send to 1001 recipients carries the first
   * 1000 in `to` and `truncated.to === 1`. The message itself goes to every
   * entry.
   *
   * @since 0.14.0
   */
  readonly truncated?: {
    readonly to?: number;
    readonly cc?: number;
    readonly bcc?: number;
    readonly attachments?: number;
  };
}

/**
 * One mail lifecycle event. `failed` carries the error's `name` only.
 *
 * @since 0.14.0
 */
export type MailEvent =
  | { readonly type: 'sending'; readonly envelope: MailEnvelope }
  | { readonly type: 'sent'; readonly envelope: MailEnvelope }
  | { readonly type: 'failed'; readonly envelope: MailEnvelope; readonly error: string }
  | { readonly type: 'cancelled'; readonly envelope: MailEnvelope };

/**
 * Mail lifecycle events, registered under `CAPABILITIES.MAIL_EVENTS`. A
 * throwing listener is logged and never changes a send's outcome.
 *
 * @example
 * ```typescript
 * const events = ctx.services.get(CAPABILITIES.MAIL_EVENTS);
 * const stop = events.subscribe((event) => {
 *   if (event.type === 'failed') alerts.raise(event.error);
 * });
 * ```
 * @since 0.14.0
 */
export interface IMailEventSource {
  /**
   * Adds a listener.
   *
   * @param listener - Called for every event, in send order
   * @returns A function that removes the listener
   */
  subscribe(listener: (event: MailEvent) => void | Promise<void>): () => void;
}

/**
 * Email sender.
 *
 * @example
 * ```typescript
 * const mailer = ctx.services.get<IMailer>(CAPABILITIES.MAIL);
 * await mailer.send({ to: user.email, subject: 'Welcome', text: 'Welcome!' });
 * ```
 * @since 0.1.0
 */
export interface IMailer {
  /**
   * Sends an email.
   *
   * @param message - The message to send
   * @throws {Error} If the provider rejects the message
   */
  send(message: MailMessage): Promise<void>;
  /**
   * Renders a named template and sends the result.
   *
   * @param template - Template name
   * @param message - Envelope (recipients, subject overrides)
   * @param data - Template variables
   * @throws {Error} If the template is unknown or the provider rejects the message
   */
  sendTemplate(
    template: string,
    message: Omit<MailMessage, 'html' | 'text'>,
    data: Readonly<Record<string, unknown>>,
  ): Promise<void>;
  /**
   * Reports whether the mail transport is REACHABLE right now, distinct from
   * whether the mailer was constructed. Optional: a mailer whose transport
   * exposes no side-effect-free probe omits it, and so does an implementation
   * that does not answer the question at all.
   *
   * A `false` means the transport was contacted and did not answer. An
   * `undefined` means the question could not be asked — never read it as
   * healthy. This is the tri-state every reachability seam in the framework
   * uses (`IRedisClient.ping`, `StorageProvider.isHealthy`,
   * `IMessageBroker.isHealthy`), and it exists so a holder of an `IMailer` —
   * `notification-plugin`'s email channel, an application's own health
   * indicator — can report the transport without importing `mail-plugin`,
   * which AI_GUIDELINES §2.2 forbids.
   *
   * @returns `true` reachable, `false` contacted and unreachable, `undefined`
   * when reachability cannot be determined
   * @since 0.6.0
   */
  isHealthy?(): Promise<boolean | undefined>;
}

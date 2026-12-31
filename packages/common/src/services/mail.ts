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
  /**
   * A MIME type. The only parameters allowed are `charset` on a `text/*` type
   * and `method` on `text/calendar` (an RFC 5545 `METHOD`, such as
   * `text/calendar; method=REQUEST`); every other type is bare type/subtype.
   * String content is UTF-8 text, so a `charset` other than `utf-8` is refused
   * and a `text/*` type without one is given `charset=utf-8`.
   *
   * @since 0.13.0
   */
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
  /**
   * Recipient(s). Each value is one address, alone or as `"Name" <address>`;
   * pass a list for several people.
   */
  readonly to: string | readonly string[];
  /**
   * Sender address: one address, alone or as `"Name" <address>`. Omitted to
   * use the provider default.
   */
  readonly from?: string;
  /** Subject line. */
  readonly subject: string;
  /** HTML body. */
  readonly html?: string;
  /** Plain-text body. */
  readonly text?: string;
  /**
   * Carbon-copy recipients. Each value is one address, alone or as
   * `"Name" <address>`; pass a list for several people.
   */
  readonly cc?: readonly string[];
  /**
   * Blind-carbon-copy recipients. Each value is one address, alone or as
   * `"Name" <address>`; pass a list for several people.
   */
  readonly bcc?: readonly string[];
  /**
   * Where replies go. Each value is one address, alone or as
   * `"Name" <address>`; pass a list for several people.
   *
   * @since 0.15.0
   */
  readonly replyTo?: string | readonly string[];
  /**
   * Extra headers set on the message, copied once when the message is
   * validated. The message's own headers (`from`, `to`, `subject`,
   * `content-type`, …) are refused under any casing. For one-click
   * unsubscribe (RFC 8058), for example:
   *
   * ```
   * headers: {
   *   'List-Unsubscribe': '<https://example.com/unsub/a1b2>, <mailto:unsub@example.com>',
   *   'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
   * }
   * ```
   *
   * @since 0.15.0
   */
  readonly headers?: Readonly<Record<string, string>>;
  /** In-memory attachments; a contentId supports HTML cid: references. @since 0.13.0 */
  readonly attachments?: readonly MailAttachment[];
}

/**
 * What a mailer reports about a message it handed over.
 *
 * @since 0.15.0
 */
export interface MailSendResult {
  /** The id the provider gave the message, when it gives one. */
  readonly messageId?: string;
  /**
   * The addresses the server refused while it took the message for the others,
   * without a display name and spelled as the message has them; empty when it
   * took all.
   */
  readonly rejected: readonly string[];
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
  | {
      readonly type: 'sent';
      readonly envelope: MailEnvelope;
      /**
       * The addresses the server refused while it took the message for the
       * others; present ONLY when it refused some, as a copy of the list the
       * send result reports. The envelope's `to`/`cc`/`bcc` still name
       * everyone the mail was addressed to, refused recipients included.
       *
       * @since 0.15.0
       */
      readonly rejected?: readonly string[];
    }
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
   * A message the server refused for SOME recipients resolves, and the
   * refused addresses are listed in `rejected`; a message refused for ALL of
   * them rejects. A send an interceptor cancelled also resolves, with an empty
   * `rejected` and no `messageId` — the `cancelled` event tells it apart.
   *
   * @param message - The message to send
   * @returns What the provider reported about the message, or nothing: no
   *   result means the mailer gives no information about refused recipients,
   *   never that all were accepted
   * @throws {Error} If the provider rejects the message
   */
  send(message: MailMessage): Promise<MailSendResult | void>;
  /**
   * Renders a named template and sends the result.
   *
   * A message the server refused for SOME recipients resolves, and the
   * refused addresses are listed in `rejected`; a message refused for ALL of
   * them rejects. A send an interceptor cancelled also resolves, with an empty
   * `rejected` and no `messageId` — the `cancelled` event tells it apart.
   *
   * The `subject` is the one field `sendTemplate` makes optional: when the
   * message gives none, the template's own `subject` is filled in instead;
   * the message's own subject wins and is never filled in. `send` still
   * requires a subject.
   *
   * @param template - Template name
   * @param message - Envelope (recipients, optional subject)
   * @param data - Template variables
   * @returns What the provider reported about the message, or nothing: no
   *   result means the mailer gives no information about refused recipients,
   *   never that all were accepted
   * @throws {Error} If the template is unknown or the provider rejects the message
   */
  sendTemplate(
    template: string,
    message: Omit<MailMessage, 'html' | 'text' | 'subject'> & { readonly subject?: string },
    data: Readonly<Record<string, unknown>>,
  ): Promise<MailSendResult | void>;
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

/** A control character (a line break and NUL included) or a Unicode line separator. */
const CONTROL = /[\p{Cc}\u2028\u2029]/u;

/** An address alone, or in angle brackets after an optional quoted or plain name. */
const SENDER = /^(?:([^<>"]+)|(?:"((?:[^"\\]|\\.)*)"\s*|([^@<>()[\]\\,;:"]*))<([^<>]+)>)$/u;

/**
 * One label of an address: no space, no invisible character, and none of the
 * characters that separate or group addresses.
 */
const LABEL = String.raw`[^\s@.<>()[\]\\,;:"\p{Cf}\p{DI}]+`;
const ADDRESS = new RegExp(String.raw`^${LABEL}(?:\.${LABEL})*@${LABEL}(?:\.${LABEL})*$`, 'u');

/** The longest address SMTP carries (RFC 5321, section 4.5.3.1.3, less its angle brackets). */
const MAX_ADDRESS_LENGTH = 254;

/**
 * One parsed address, as {@linkcode parseMailAddress} reports it.
 *
 * @since 0.15.0
 */
export interface ParsedMailAddress {
  /** The address itself, without any display name. */
  readonly address: string;
  /** The display name, trimmed, without quotes or backslash escapes, when one is given. */
  readonly name?: string;
}

/**
 * Parses ONE mail address: alone, or with a display name as
 * `"Name" <address>` or `Name <address>`. A list value ("a@x.test,
 * b@x.test"), group syntax, control characters (line breaks and NUL included)
 * or Unicode line separators refuse it, exactly as the sender check this
 * parser was extracted from did. A mail library rewrites a domain to its
 * compatibility form, so a full-width comma or an ideographic full stop in the
 * domain refuses it as well. The length is checked before any normalization,
 * which takes quadratic time on a long run of combining marks.
 *
 * @param value - The text to read one address from
 * @returns The address and, when one is given, its display name — `undefined`
 *   when `value` is not one address
 * @example
 * ```typescript
 * parseMailAddress('Shop <shop@example.com>');
 * // → { address: 'shop@example.com', name: 'Shop' }
 * parseMailAddress('"Doe, Jane" <jane@example.com>');
 * // → { address: 'jane@example.com', name: 'Doe, Jane' }
 * parseMailAddress('a@example.com, b@example.com'); // → undefined
 * ```
 * @since 0.15.0
 */
export function parseMailAddress(value: string): ParsedMailAddress | undefined {
  // A JavaScript caller can pass anything; only text is read.
  if (typeof value !== 'string') return undefined;
  if (CONTROL.test(value)) return undefined;
  const match = SENDER.exec(value.trim());
  if (match === null) return undefined;
  const address = match[1] ?? match[4];
  if (address === undefined || address.length > MAX_ADDRESS_LENGTH) return undefined;
  // A mail library rewrites a domain to its compatibility form, which turns a
  // full-width comma into a plain one, and reads an ideographic full stop as a
  // dot, so that form is checked as well.
  const rewritten = address.normalize('NFKC').replaceAll('\u3002', '.');
  if (!ADDRESS.test(address) || !ADDRESS.test(rewritten)) return undefined;
  // A quoted name loses its quotes and its backslash escapes; the plain form
  // arrives as is. An empty name is left out.
  const rawName = match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : match[3];
  const name = rawName?.trim();
  return { address, ...(name === undefined || name === '' ? {} : { name }) };
}

/**
 * Public interfaces/types and the internal provider port for the mail plugin.
 *
 * @module
 */
import type {
  Component,
  ILogger,
  MailAttachment,
  MailInterceptor,
  MailMessage,
  MailSendResult,
} from '@setu-ts/common';

/**
 * An outgoing email whose sender has already been resolved by
 * {@linkcode MailService} (from the message or the configured default). This is
 * the shape every {@linkcode MailProvider} receives — `from` is never absent.
 * Attachments have been validated and their text content encoded to UTF-8 bytes.
 *
 * @since 0.1.0
 */
export type OutgoingMail = Omit<MailMessage, 'attachments'> & {
  readonly from: string;
  /** Validated attachments with text encoded to UTF-8 bytes. @since 0.13.0 */
  readonly attachments?: readonly (Omit<MailAttachment, 'content'> & {
    readonly content: Uint8Array;
  })[];
};

/**
 * Supported mail provider backends.
 *
 * - `'log'` — writes each message to the resolved {@linkcode ILogger} (and an
 *   optional sink); the zero-dependency default, works on every runtime
 *   including Cloudflare Workers. For testing/local development.
 * - `'smtp'` — SMTP via `nodemailer` (injected transport or lazy dynamic
 *   import); Node/Deno/Bun only (raw sockets, not available on Workers).
 * - `'ses'` — AWS Simple Email Service via `@aws-sdk/client-sesv2` (injected
 *   client or lazy dynamic import).
 * - `'sendgrid'` — SendGrid v3 HTTP API over web-standard `fetch`
 *   (zero-dependency, Workers-portable).
 *
 * @since 0.1.0
 */
export type MailProviderType = 'log' | 'smtp' | 'ses' | 'sendgrid';

/**
 * Structural shape of a `nodemailer` transport. The plugin never hard-depends on
 * `nodemailer`; inject this shape, or {@linkcode SmtpProvider} lazily loads the
 * package and adapts it to this facade.
 *
 * @since 0.1.0
 */
export interface ISmtpTransport {
  /**
   * Sends one message.
   *
   * @param mail - The nodemailer message fields
   * @returns Resolves when the transport accepts the message
   */
  sendMail(mail: {
    from: string;
    to: string;
    subject: string;
    text?: string;
    html?: string;
    cc?: string;
    bcc?: string;
    /** Where replies go, joined like `to`. @since 0.15.0 */
    replyTo?: string;
    /** Extra header lines, as a nodemailer `headers` object. @since 0.15.0 */
    headers?: Readonly<Record<string, string>>;
    /** Portable nodemailer attachments using base64 content. @since 0.13.0 */
    attachments?: {
      /** Attachment filename. @since 0.13.0 */
      filename: string;
      /** Base64-encoded attachment bytes. @since 0.13.0 */
      content: string;
      /** Tells nodemailer to decode the content. @since 0.13.0 */
      encoding: 'base64';
      /** MIME type, with `charset` or `method` when the attachment gives one. @since 0.13.0 */
      contentType?: string;
      /** Inline content id. @since 0.13.0 */
      cid?: string;
      /** `'inline'` for an attachment the body references by `cid`. @since 0.14.0 */
      contentDisposition?: 'inline';
    }[];
  }): Promise<unknown>;
  /**
   * M70c: verifies the SMTP connection. nodemailer's real transport exposes
   * this; a minimal injected fake may omit it, in which case the provider
   * reports *unknown* reachability rather than `false`.
   *
   * @returns Resolves when the connection is verified
   * @since 0.1.0
   */
  verify?(): Promise<unknown>;
  /**
   * Closes the transport's pooled connections. nodemailer's real transport
   * exposes this; the provider calls it on a transport it built itself, when
   * `dnsTtlMs` replaces it or `disconnect()` retires it (after its sends settle).
   * A transport passed in as `transport` is never closed.
   *
   * @since 0.14.0
   */
  close?(): void;
}

/**
 * Structural shape of an AWS SESv2 client facade (injected or SDK-adapted). The
 * plugin never hard-depends on `@aws-sdk/client-sesv2`.
 *
 * @since 0.1.0
 */
export interface ISesClient {
  /**
   * Sends one message via SES.
   *
   * @param message - The already-resolved outgoing mail
   * @returns The message id SES gave, when it gives one. A `void` answer —
   *   what clients written before `MailSendResult` existed return — is read
   *   as "no id", so every client that type-checked before still fits.
   * @since 0.1.0
   */
  sendEmail(message: OutgoingMail): Promise<{ readonly messageId?: string } | void>;
  /**
   * M70c: reports whether the SES account is reachable — the real adapter
   * issues `GetAccount`. Optional so a minimal injected fake still
   * type-checks; a client that omits it is *unknown*, not `false`.
   *
   * @returns `true` when the account is reachable
   * @since 0.1.0
   */
  isHealthy?(): Promise<boolean>;
}

/**
 * A `fetch`-shaped function used by {@linkcode SendGridProvider} so it stays
 * runtime-agnostic and testable.
 *
 * @since 0.1.0
 */
export type IMailHttp = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * The string arm of {@linkcode MailTemplate}: named `{{ variable }}` bodies.
 * At least one of `html`/`text` must be present. `view` is forbidden so a
 * template cannot mix the two arms — the mix is a compile error, not a
 * precedence rule.
 *
 * @since 0.9.0
 */
export interface MailStringTemplate {
  /** HTML body template with `{{ variable }}` placeholders (values escaped). */
  html?: string;
  /** Plain-text body template with `{{ variable }}` placeholders (raw). */
  text?: string;
  /**
   * Subject template with `{{ variable }}` placeholders (values not escaped:
   * a subject is plain text), used by `sendTemplate` when the message gives
   * no subject of its own.
   *
   * @since 0.15.0
   */
  subject?: string;
  /** Never present on the string arm. */
  view?: never;
}

/**
 * The component arm of {@linkcode MailTemplate} (M102): bodies rendered through
 * the view engine registered under `CAPABILITIES.VIEW`, with `sendTemplate`'s
 * `data` passed to each component verbatim as its props.
 *
 * Configuring one requires a `CAPABILITIES.VIEW` provider — `MailPlugin`
 * refuses at `register()` otherwise, naming both remedies. Escaping is the
 * rendering runtime's (a JSX component and an `html` tagged template escape
 * their interpolations; a hand-written template literal does not — the caveat
 * `IViewEngine.render` states applies unchanged to a mail body). Unlike the
 * string arm, there is NO missing-key check: a component reads whatever it
 * reads, so a key absent from `data` renders as `undefined` rather than
 * throwing. The compile-time route is to call `engine.render(Component, props)`
 * and `mailer.send` by hand.
 *
 * `Component<never>` is the one type every component is assignable to; the
 * props are not checked at this boundary because the committed
 * `IMailer.sendTemplate` types `data` as `Record<string, unknown>`.
 *
 * @since 0.9.0
 */
export interface MailComponentTemplate {
  /** Renders the HTML body. */
  view: Component<never>;
  /**
   * Renders the plain-text body, used verbatim — so write it as a plain
   * `(props) => string` function, whose output the engine returns unchanged.
   * A text component written with the `html` tag or JSX is HTML-escaped by its
   * rendering runtime like any other, which puts entities into a plain-text
   * mail: `Hi ${name}` with `name = 'A & B'` arrives as `Hi A &amp; B`.
   */
  text?: Component<never>;
  /**
   * Subject template with `{{ variable }}` placeholders (values not escaped:
   * a subject is plain text), used by `sendTemplate` when the message gives
   * no subject of its own. Unlike the bodies, it is interpolated like a
   * string template, so a missing key refuses the send.
   *
   * @since 0.15.0
   */
  subject?: string;
  /** Never present on the component arm. */
  html?: never;
}

/**
 * A named body template: either `{{ variable }}` strings
 * ({@linkcode MailStringTemplate}) or view components
 * ({@linkcode MailComponentTemplate}). The two arms never mix in one template.
 *
 * @since 0.1.0
 */
export type MailTemplate = MailStringTemplate | MailComponentTemplate;

/**
 * TLS options for an SMTP transport the provider builds itself, copied by
 * name into nodemailer's `tls`. An injected `transport` decides encryption
 * itself and refuses these together with `requireTls`.
 *
 * @since 0.15.0
 */
export interface SmtpTlsOptions {
  /** Certificate authority data trusted for the server certificate. */
  ca?: string | Uint8Array | readonly (string | Uint8Array)[] | undefined;
  /** Client certificate data, when the server asks for one. */
  cert?: string | Uint8Array | undefined;
  /** Client private key data, matching `cert`. */
  key?: string | Uint8Array | undefined;
  /** Server name presented and verified, overriding the configured host. */
  servername?: string | undefined;
  /** Whether to reject an untrusted server certificate. */
  rejectUnauthorized?: boolean | undefined;
  /** Lowest TLS version accepted. */
  minVersion?: 'TLSv1.2' | 'TLSv1.3' | undefined;
}

/**
 * Options for the `log` provider's `options`.
 *
 * @since 0.15.0
 */
export interface LogMailProviderOptions {
  /** (`log`) Called with each sent message — a read-back seam for tests/hooks. */
  sink?: (message: OutgoingMail) => void;
}

/**
 * SMTP `options` naming a server to connect to.
 *
 * @since 0.15.0
 */
export interface SmtpHostOptions {
  /** (`smtp`) SMTP server host. */
  host: string;
  /** (`smtp`) SMTP server port. Default `587`. */
  port?: number;
  /**
   * (`smtp`) Use an implicit TLS connection. Default `false`, except `true`
   * for port 465 when absent.
   */
  secure?: boolean;
  /** (`smtp`) SMTP auth credentials. */
  auth?: { user: string; pass: string };
  /** Never present on the host arm. */
  transport?: never;
  /**
   * (`smtp`) Require an encrypted connection (nodemailer `requireTLS`). When
   * absent, encryption is required only when `auth` is set and the configured
   * `host` is not local; never set when `secure` is `true`.
   *
   * @since 0.15.0
   */
  requireTls?: boolean;
  /**
   * (`smtp`) TLS options copied by name into nodemailer's `tls`.
   *
   * @since 0.15.0
   */
  tls?: SmtpTlsOptions;
  /**
   * (`smtp`) How long to wait for the TCP connection, in milliseconds
   * (nodemailer `connectionTimeout`; default 15000 ms). Also bounds each
   * DNS refresh when `dnsTtlMs` is set.
   *
   * @since 0.14.0
   */
  connectionTimeoutMs?: number;
  /**
   * (`smtp`) How long to wait for the server's greeting, in milliseconds
   * (nodemailer `greetingTimeout`; default 15000 ms).
   *
   * @since 0.14.0
   */
  greetingTimeoutMs?: number;
  /**
   * (`smtp`) How long an idle connection may stay silent, in milliseconds
   * (nodemailer `socketTimeout`; default 15000 ms).
   *
   * @since 0.14.0
   */
  socketTimeoutMs?: number;
  /**
   * (`smtp`) Re-resolve the SMTP host through the runtime's DNS at most this
   * often, in milliseconds, and connect to the address found. Absent:
   * nodemailer resolves the host itself and caches the answer for 5 minutes,
   * so a server that moves to a new address stays unreachable until then. An
   * IP address and `localhost` are not looked up this way.
   *
   * @since 0.14.0
   */
  dnsTtlMs?: number;
}

/**
 * SMTP `options` injecting a transport instead of a server.
 *
 * @since 0.15.0
 */
export interface SmtpTransportOptions {
  /** (`smtp`) Injected transport facade; bypasses the lazy `nodemailer` import. */
  transport: ISmtpTransport;
  /** Never present on the transport arm. */
  host?: never;
  /** Never present on the transport arm. */
  port?: never;
  /** Never present on the transport arm. */
  secure?: never;
  /** Never present on the transport arm. */
  auth?: never;
  /** Never present on the transport arm. */
  requireTls?: never;
  /** Never present on the transport arm. */
  tls?: never;
  /** Never present on the transport arm. */
  connectionTimeoutMs?: never;
  /** Never present on the transport arm. */
  greetingTimeoutMs?: never;
  /** Never present on the transport arm. */
  socketTimeoutMs?: never;
  /** Never present on the transport arm. */
  dnsTtlMs?: never;
}

/**
 * SMTP `options`: a server to connect to, or an injected transport alone.
 *
 * @since 0.15.0
 */
export type SmtpMailProviderOptions = SmtpHostOptions | SmtpTransportOptions;

/**
 * Options for the `ses` provider's `options`.
 *
 * @since 0.15.0
 */
export interface SesMailProviderOptions {
  /** (`ses`) Bound on one send, in milliseconds. Default `15000`. @since 0.14.0 */
  requestTimeoutMs?: number;
  /** (`ses`) AWS region for the lazily-loaded client. */
  region?: string;
  /** (`ses`) AWS access key id for the lazily-loaded client. */
  accessKeyId?: string;
  /** (`ses`) AWS secret access key for the lazily-loaded client. */
  secretAccessKey?: string;
  /** (`ses`) Injected client facade; bypasses the lazy SDK import. */
  client?: ISesClient;
  /**
   * (`ses`) Endpoint. The SES v2 endpoint, default AWS.
   * @since 0.14.0
   */
  endpoint?: string;
}

/**
 * Options for the `sendgrid` provider's `options`.
 *
 * @since 0.15.0
 */
export interface SendGridMailProviderOptions {
  /** (`sendgrid`) SendGrid API key sent as a Bearer token. */
  apiKey: string;
  /**
   * (`sendgrid`) Endpoint. The full send URL, default
   * `https://api.sendgrid.com/v3/mail/send`.
   */
  endpoint?: string;
  /** (`sendgrid`) Injected `fetch`-shaped function; defaults to global `fetch`. */
  http?: IMailHttp;
  /** (`sendgrid`) Bound on one send, in milliseconds. Default `15000`. @since 0.14.0 */
  requestTimeoutMs?: number;
}

/**
 * Provider-specific options: the union of the four providers' option
 * objects, selected by the `provider` of the {@linkcode MailPluginOptions}
 * arm that carries them.
 *
 * Retained as a named type because it is the parameter type of the internal
 * provider factory and appears in the package's documented surface; the arm
 * a configuration takes is selected by `MailPluginOptions`, never by
 * matching against this union.
 *
 * @since 0.1.0
 */
export type MailProviderOptions =
  | LogMailProviderOptions
  | SmtpMailProviderOptions
  | SesMailProviderOptions
  | SendGridMailProviderOptions;

/**
 * Members every {@linkcode MailPluginOptions} arm shares.
 *
 * @since 0.15.0
 */
export interface MailPluginSharedOptions {
  /**
   * Message defaults applied when a message omits the field. `from` must be
   * one address, alone or as `"Name" <address>`; refused at creation otherwise.
   */
  defaults?: { from?: string };
  /**
   * Named body templates available to `sendTemplate` — `{{ variable }}`
   * strings, or view components rendered through `CAPABILITIES.VIEW`
   * (which must then be registered; see {@linkcode MailComponentTemplate}).
   */
  templates?: Record<string, MailTemplate>;
  /**
   * Application-owned message interceptors. They run in array order after
   * template rendering and before the mailer fills defaults and validates
   * attachments, so validation applies to the final message. Each receives the
   * previous one's output and returns the message to send (the same one or a
   * new one) or `false` to cancel the send; an interceptor that throws, or
   * that returns neither a message nor `false`, fails the send — the latter
   * with a `TypeError` naming its position. Validated when the plugin is
   * created: a non-array value or a non-function element is refused with a
   * `TypeError`.
   *
   * @since 0.14.0
   */
  interceptors?: readonly MailInterceptor[];
  /**
   * Limits of the mail event delivery to `CAPABILITIES.MAIL_EVENTS` listeners.
   *
   * @since 0.15.0
   */
  events?: MailEventOptions;
}

/**
 * The `log` arm: the default backend, which takes no configuration beyond an
 * optional sink.
 *
 * The arm declares a real `options` object rather than `options?: never`
 * (or a `Record<string, never>`): a never-typed member would bind every
 * object literal to this arm and report every property of it as
 * `not assignable to type 'never'`, never naming the offending key. With a
 * real shape, one unknown key inside another arm's `options` reports once,
 * on that key.
 *
 * @since 0.15.0
 */
export interface LogMailOptions extends MailPluginSharedOptions {
  /** Provider backend. Optional — an omitted provider means `'log'`. */
  provider?: 'log';
  /** Provider-specific options. */
  options?: LogMailProviderOptions;
}

/**
 * The `smtp` arm: `options` is required — a host, or an injected transport.
 *
 * @since 0.15.0
 */
export interface SmtpMailOptions extends MailPluginSharedOptions {
  /** Provider backend. */
  provider: 'smtp';
  /** Provider-specific options. */
  options: SmtpMailProviderOptions;
}

/**
 * The `ses` arm.
 *
 * @since 0.15.0
 */
export interface SesMailOptions extends MailPluginSharedOptions {
  /** Provider backend. */
  provider: 'ses';
  /** Provider-specific options. */
  options?: SesMailProviderOptions;
}

/**
 * The `sendgrid` arm: `options` is required, with a non-empty `apiKey`.
 *
 * @since 0.15.0
 */
export interface SendGridMailOptions extends MailPluginSharedOptions {
  /** Provider backend. */
  provider: 'sendgrid';
  /** Provider-specific options. */
  options: SendGridMailProviderOptions;
}

/**
 * Options for the {@linkcode MailPlugin} factory: a union discriminated on
 * `provider`, so each backend's `options` are checked against that backend's
 * own shape. The `log` arm keeps `provider` optional, so an omitted provider
 * still means `'log'` and `MailPlugin()` is unchanged.
 *
 * @example
 * ```typescript
 * app.register(MailPlugin({
 *   provider: 'smtp',
 *   options: { host: 'smtp.example.com', port: 587, auth: { user, pass } },
 *   defaults: { from: 'noreply@myapp.com' },
 * }));
 * ```
 * @since 0.1.0
 */
export type MailPluginOptions =
  LogMailOptions | SmtpMailOptions | SesMailOptions | SendGridMailOptions;

/**
 * Limits of the mail event delivery. Each listener has its own queue and gets
 * one event at a time.
 *
 * @since 0.15.0
 */
export interface MailEventOptions {
  /**
   * The most events waiting for one listener (default 10,000). An event arriving
   * at a full queue is dropped for that listener, with a warning.
   */
  readonly maxPending?: number;
  /**
   * When a listener call still running is reported, in milliseconds (default
   * 5000). The call goes on, and that listener's next event waits for it.
   */
  readonly listenerTimeoutMs?: number;
  /**
   * How long each of the two drains at shutdown waits for listeners, in
   * milliseconds (default 5000). What the last one leaves is discarded, with a
   * warning giving the count.
   */
  readonly drainTimeoutMs?: number;
}

/**
 * Internal provider port. NOT exported from `src/index.ts` — the committed
 * public contract is `IMailer`; providers are an internal seam behind
 * {@linkcode MailService}. Every provider receives an {@linkcode OutgoingMail}
 * whose `from` the service has already resolved.
 */
export interface MailProvider {
  /** Establishes any backing connection/client. No-op for stateless providers. */
  connect(): Promise<void>;
  /** Releases any backing connection/client. No-op for stateless providers. */
  disconnect(): Promise<void>;
  /** Reports whether the provider is ready to send. */
  isReady(): boolean;
  /**
   * Sends one message.
   *
   * @param message - The outgoing mail with a resolved `from`
   * @returns What the backend reported about the message — the refused
   *   recipients, and the message id when the backend gives one
   * @throws {Error} If the provider rejects the message — including when it
   *   refused every recipient
   */
  send(message: OutgoingMail): Promise<MailSendResult>;
  /**
   * M70c: reports whether the provider's backend is reachable right now, for
   * the plugin's health indicator.
   *
   * Optional: a provider with no meaningful liveness check omits it, and the
   * indicator then reports only the lifecycle state (`isReady`). This answers a
   * fact (reachability), not a policy: the indicator owns the `up`/`down`
   * mapping.
   *
   * @returns `true` when the backend is reachable
   * @since 0.1.0
   */
  isHealthy?(): Promise<boolean>;
}

/** Re-exported for provider constructors that accept a logger. */
export type { ILogger };

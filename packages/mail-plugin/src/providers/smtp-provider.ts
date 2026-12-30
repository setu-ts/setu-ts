/**
 * SmtpProvider — sends over SMTP via `nodemailer`. The package is never a hard
 * dependency: inject an {@linkcode ISmtpTransport}, or the provider lazily
 * imports `nodemailer` and adapts its transporter. Requires raw sockets, so it
 * is Node/Deno/Bun only (not Cloudflare Workers).
 *
 * @module
 */
import type { DeadlineOptions, IDnsResolver, MailSendResult } from '@setu-ts/common';
import { OptionalDependencyUnavailableError, withDeadline } from '@setu-ts/common';
import type {
  ISmtpTransport,
  MailProvider,
  OutgoingMail,
  SmtpTlsOptions,
} from '../interfaces/index.ts';
import { readSmtpOptions } from '../option-checks.ts';
import { hasMethods } from './shape.ts';
import { toBase64 } from './encoding.ts';
import {
  DEFAULT_MAIL_REQUEST_TIMEOUT_MS,
  isAggregateConnectFailure,
  toSmtpError,
} from './bounded-send.ts';
import { readSendResult } from './send-result.ts';

/** Methods an injected transport facade must expose. */
const REQUIRED_METHODS = ['sendMail'] as const;

/** Default SMTP submission port. */
const DEFAULT_PORT = 587;

/**
 * Pool bounds for a transport the provider builds itself: connections are
 * reused across sends instead of opening one per mail, capped so a busy
 * sender cannot hold the server's connections unboundedly, and a pooled
 * connection is retired after this many messages.
 */
const SMTP_POOL_MAX_CONNECTIONS = 5;
const SMTP_POOL_MAX_MESSAGES = 100;

/** The subset of `nodemailer` the adapter uses. */
export interface NodemailerModule {
  createTransport: (options: Record<string, unknown>) => ISmtpTransport;
}

/**
 * Options for {@linkcode SmtpProvider}.
 *
 * @since 0.1.0
 */
export interface SmtpProviderOptions {
  /** SMTP server host. */
  host?: string | undefined;
  /** SMTP server port. Default `587`. */
  port?: number | undefined;
  /** Use an implicit TLS connection. Default `false`, except `true` for port 465 when absent. */
  secure?: boolean | undefined;
  /** SMTP auth credentials. */
  auth?: { user: string; pass: string } | undefined;
  /** Injected transport facade; bypasses the lazy `nodemailer` import. */
  transport?: ISmtpTransport | undefined;
  /**
   * Require an encrypted connection (nodemailer `requireTLS`). When absent,
   * encryption is required only when `auth` is set and the configured `host`
   * is not local (`localhost` in any case, `127.0.0.1` or `::1`); never set
   * when `secure` is `true`. Refused with an injected `transport`, which
   * decides encryption itself.
   *
   * @since 0.15.0
   */
  requireTls?: boolean | undefined;
  /**
   * TLS options copied by name into nodemailer's `tls`; under `dnsTtlMs` the
   * result is `{ servername: host, ...given }`. Refused with an injected
   * `transport`, which decides encryption itself.
   *
   * @since 0.15.0
   */
  tls?: SmtpTlsOptions | undefined;
  /**
   * How long to wait for the TCP connection, in milliseconds (nodemailer
   * `connectionTimeout`; default 15000 ms). Also bounds each DNS refresh
   * under `dnsTtlMs`.
   *
   * @since 0.14.0
   */
  connectionTimeoutMs?: number | undefined;
  /**
   * How long to wait for the server's greeting, in milliseconds (nodemailer
   * `greetingTimeout`; default 15000 ms).
   *
   * @since 0.14.0
   */
  greetingTimeoutMs?: number | undefined;
  /**
   * How long an idle connection may stay silent, in milliseconds (nodemailer
   * `socketTimeout`; default 15000 ms).
   *
   * @since 0.14.0
   */
  socketTimeoutMs?: number | undefined;
  /**
   * Re-resolve `host` through the runtime's DNS at most this often, in
   * milliseconds, and connect to the address found, presenting and verifying
   * `host` as the TLS server name. Absent: nodemailer resolves `host` itself
   * and caches the answer for 5 minutes. An IP address and `localhost` are not
   * looked up this way. Refused with an injected `transport`, and on a runtime
   * without DNS.
   *
   * @since 0.14.0
   */
  dnsTtlMs?: number | undefined;
}

/** What `SmtpProvider` needs from the runtime for `dnsTtlMs`. */
export interface SmtpRuntime {
  /** The runtime's resolver (`IRuntimeServices.dns`). */
  readonly dns?: IDnsResolver | undefined;
  /** Monotonic clock in milliseconds (`IRuntimeServices.hrtime`). */
  readonly hrtime: () => number;
  /** Runtime timers for bounding DNS refreshes; ambient timers when absent. */
  readonly timing?: DeadlineOptions['timing'];
  /**
   * A number in `[0, 1)` that picks which resolved address a new transport
   * starts on, so senders spread over a multi-address answer; `Math.random`
   * when absent.
   */
  readonly random?: (() => number) | undefined;
}

/** Most addresses one send tries: the first and up to three more. */
export const SMTP_MAX_ADDRESS_TRIES = 4;

/**
 * `true` for a failure before any SMTP command was sent, read from the shapes
 * nodemailer 10.6.0 was measured to give: a TCP connect that failed
 * (`ESOCKET`, `syscall: 'connect'`: refused or unreachable), a connection that
 * never opened (`ETIMEDOUT`, `timeoutType: 'CONNECT_TIMEOUT'`) and a server
 * that never greeted (`GREETING_TIMEOUT`; the client sends nothing before the
 * greeting). A host with several addresses also rejects as an
 * `AggregateError` (`ESOCKET`/`CONN`, no `syscall`) whose every entry failed
 * on `connect`. Only then may the same message go to another address.
 *
 * nodemailer reports a dropped connection as `ECONNECTION`/`CONN` and a stall
 * as `ETIMEDOUT`/`SOCKET_TIMEOUT` in every phase, after the message body
 * included, when the server may have accepted it: those are never retried.
 *
 * @param error - The send's rejection
 * @returns Whether no command reached the server
 */
export function isPreCommandFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, command, syscall, timeoutType } = error as {
    code?: unknown;
    command?: unknown;
    syscall?: unknown;
    timeoutType?: unknown;
  };
  if (command !== 'CONN') return false;
  if (code === 'ESOCKET') return syscall === 'connect' || isAggregateConnectFailure(error);
  if (code === 'ETIMEDOUT') {
    return timeoutType === 'CONNECT_TIMEOUT' || timeoutType === 'GREETING_TIMEOUT';
  }
  return false;
}

/**
 * Validates that an injected object matches {@linkcode ISmtpTransport}.
 *
 * @param transport - The candidate transport
 * @returns `true` when the shape is valid
 */
export function validateSmtpTransport(transport: unknown): transport is ISmtpTransport {
  return hasMethods(transport, REQUIRED_METHODS);
}

/**
 * Adapts the `nodemailer` module to a transport facade. Pure — unit-tested with
 * a fake module; the real module is supplied on the lazy path by
 * {@linkcode loadNodemailerModule}.
 *
 * @param mod - The `nodemailer` module (real or fake)
 * @param options - SMTP connection options
 * @param address - The address to connect to instead of `options.host` (the
 *   provider's `dnsTtlMs` resolution); `options.host` stays the TLS server name
 * @returns The transport facade
 */
export function adaptNodemailerModule(
  mod: NodemailerModule,
  options: SmtpProviderOptions,
  address?: string,
): ISmtpTransport {
  return mod.createTransport(buildTransportConfig(options, address));
}

/**
 * Lazily imports `nodemailer`. Only exercised on the lazy path.
 *
 * @returns The `nodemailer` module
 * @throws {Error} If `nodemailer` cannot be resolved
 */
export async function loadNodemailerModule(): Promise<NodemailerModule> {
  try {
    return (await import('nodemailer')) as unknown as NodemailerModule;
  } catch (error) {
    throw new OptionalDependencyUnavailableError('nodemailer', {
      requiredBy: '@setu-ts/mail-plugin',
      cause: error,
    });
  }
}

/** Whether the configured host names the local machine. */
function isLocalHost(host: string | undefined): boolean {
  if (host === undefined) return false;
  return host.toLowerCase() === 'localhost' || host === '127.0.0.1' || host === '::1';
}

/** Whether the connection is encrypted from the start: `secure`, else port 465. */
function isImplicitTls(options: SmtpProviderOptions): boolean {
  return options.secure ?? options.port === 465;
}

/**
 * The `requireTLS` value for a built transport, or `undefined` to leave it
 * unset: never set for an implicit-TLS connection, the configured
 * `requireTls` when given, `true` when credentials go to a non-local host,
 * and unset otherwise. The local check reads the configured host, never a
 * resolved address.
 */
function requireTlsValue(options: SmtpProviderOptions): boolean | undefined {
  if (isImplicitTls(options)) return undefined;
  if (options.requireTls !== undefined) return options.requireTls;
  return options.auth !== undefined && !isLocalHost(options.host) ? true : undefined;
}

/** Copies the defined `tls` members by name, without assigning `undefined`. */
function copyTls(tls: SmtpTlsOptions | undefined): Record<string, unknown> {
  if (tls === undefined) return {};
  const result: Record<string, unknown> = {};
  if (tls.ca !== undefined) result.ca = tls.ca;
  if (tls.cert !== undefined) result.cert = tls.cert;
  if (tls.key !== undefined) result.key = tls.key;
  if (tls.servername !== undefined) result.servername = tls.servername;
  if (tls.rejectUnauthorized !== undefined) result.rejectUnauthorized = tls.rejectUnauthorized;
  if (tls.minVersion !== undefined) result.minVersion = tls.minVersion;
  return result;
}

/**
 * Builds a transport config without assigning `undefined` to optional fields.
 * With `address`, the transport connects to that address and presents `host`
 * as the TLS server name, so the certificate is still checked against `host`;
 * a given `tls.servername` still wins over that default.
 */
export function buildTransportConfig(
  options: SmtpProviderOptions,
  address?: string,
): Record<string, unknown> {
  const config: Record<string, unknown> = {
    port: options.port ?? DEFAULT_PORT,
    // nodemailer assumes TLS only when `secure` is undefined, but the
    // explicit value is kept: port 465 defaults to an implicit TLS
    // connection, every other port to none.
    secure: isImplicitTls(options),
  };
  const requireTls = requireTlsValue(options);
  if (requireTls !== undefined) {
    config.requireTLS = requireTls;
  }
  if (address !== undefined) {
    config.host = address;
    config.tls = { servername: options.host, ...copyTls(options.tls) };
  } else {
    if (options.host !== undefined) {
      config.host = options.host;
    }
    if (options.tls !== undefined) {
      config.tls = copyTls(options.tls);
    }
  }
  if (options.auth !== undefined) {
    config.auth = options.auth;
  }
  config.connectionTimeout = options.connectionTimeoutMs ?? DEFAULT_MAIL_REQUEST_TIMEOUT_MS;
  config.greetingTimeout = options.greetingTimeoutMs ?? DEFAULT_MAIL_REQUEST_TIMEOUT_MS;
  config.socketTimeout = options.socketTimeoutMs ?? DEFAULT_MAIL_REQUEST_TIMEOUT_MS;
  // Only transports built here are pooled; an injected transport is used as
  // given. Each address under `dnsTtlMs` builds its own transport, so each
  // gets its own pool.
  config.pool = true;
  config.maxConnections = SMTP_POOL_MAX_CONNECTIONS;
  config.maxMessages = SMTP_POOL_MAX_MESSAGES;
  return config;
}

/** The refusal for a call on a provider that is not connected. */
function notConnected(): Error {
  return new Error('SmtpProvider is not connected');
}

/** Reports whether a host is an IP literal (no DNS to re-resolve). */
function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

/** Maps an {@linkcode OutgoingMail} to nodemailer's message fields. */
export function toNodemailerMessage(
  message: OutgoingMail,
): Parameters<ISmtpTransport['sendMail']>[0] {
  const mail: Parameters<ISmtpTransport['sendMail']>[0] = {
    from: message.from,
    to: joinAddresses(message.to),
    subject: message.subject,
  };
  if (message.text !== undefined) {
    mail.text = message.text;
  }
  if (message.html !== undefined) {
    mail.html = message.html;
  }
  if (message.cc !== undefined) {
    mail.cc = message.cc.join(', ');
  }
  if (message.bcc !== undefined) {
    mail.bcc = message.bcc.join(', ');
  }
  if (message.replyTo !== undefined) {
    mail.replyTo = joinAddresses(message.replyTo);
  }
  if (message.headers !== undefined) {
    mail.headers = message.headers;
  }
  if (message.attachments !== undefined) {
    mail.attachments = message.attachments.map((attachment) => ({
      filename: attachment.filename,
      content: toBase64(attachment.content),
      encoding: 'base64',
      ...(attachment.contentType === undefined ? {} : { contentType: attachment.contentType }),
      // A `contentId` attachment is referenced from the body (`cid:`), so it
      // goes out inline; nodemailer would only infer that for an image.
      ...(attachment.contentId === undefined
        ? {}
        : { cid: attachment.contentId, contentDisposition: 'inline' as const }),
    }));
  }
  return mail;
}

/** Joins one-or-many addresses into a comma-separated header value. */
function joinAddresses(to: string | readonly string[]): string {
  return Array.isArray(to) ? to.join(', ') : (to as string);
}

/**
 * SMTP provider over `nodemailer`.
 *
 * @since 0.1.0
 */
export class SmtpProvider implements MailProvider {
  #transport: ISmtpTransport | null = null;
  readonly #options: SmtpProviderOptions;
  readonly #runtime: SmtpRuntime | undefined;
  /** The module, kept so `dnsTtlMs` can build a transport for a new address. */
  #module: NodemailerModule | null = null;
  /** The address the current transport connects to, under `dnsTtlMs`. */
  #address: string | undefined;
  /** Every address of the last answer, under `dnsTtlMs`: the failover list. */
  #addresses: readonly string[] = [];
  /** The address each pinned transport connects to. */
  readonly #addressOf = new WeakMap<ISmtpTransport, string>();
  /** Last DNS attempt (including failed/empty lookups), monotonic ms. */
  #triedAt = Number.NEGATIVE_INFINITY;
  /** A generation shares one lookup, including with concurrent sends. */
  #refresh: { generation: number; promise: Promise<ISmtpTransport> } | null = null;
  /**
   * The resolver call still running, even after its deadline passed: the
   * deadline only stops waiting for it, so no second lookup starts beside it.
   */
  #lookup: Promise<readonly string[]> | null = null;
  readonly #users = new Map<ISmtpTransport, number>();
  readonly #retired = new Set<ISmtpTransport>();
  readonly #closed = new WeakSet<ISmtpTransport>();
  /** Bumped by `disconnect()`, so a refresh still in flight cannot reconnect. */
  #generation = 0;
  /**
   * M70c: present only when the transport exposes `verify()`; its absence is
   * *unknown* reachability, not `false` (a minimal injected fake has not told
   * us the server is dead).
   *
   * @since 0.1.0
   */
  isHealthy?: () => Promise<boolean>;

  /**
   * @param options - SMTP connection/injection options
   * @param runtime - The runtime's resolver and clock, read only for
   *   `dnsTtlMs`; `MailPlugin` supplies them
   * @throws {Error} When `dnsTtlMs` is set with an injected transport, without
   *   a `host`, or without a runtime resolver; or when `requireTls` or `tls`
   *   is set with an injected transport
   * @throws {RangeError} When `dnsTtlMs` is not a finite number `>= 0`, or a
   *   timeout option is not a whole number of milliseconds in `1`–`2147483647`
   */
  constructor(options?: SmtpProviderOptions, runtime?: SmtpRuntime) {
    if (options !== undefined) readSmtpOptions(options);
    this.#options = options ?? {};
    this.#runtime = runtime;
    const ttl = this.#options.dnsTtlMs;
    if (ttl !== undefined) {
      if (this.#options.host === undefined) {
        throw new Error('SmtpProvider options.dnsTtlMs needs options.host to resolve');
      }
      if (this.#options.transport !== undefined) {
        throw new Error(
          'SmtpProvider options.dnsTtlMs cannot apply to an injected transport, which resolves its own host',
        );
      }
      if (runtime?.dns === undefined) {
        throw new Error(
          'SmtpProvider options.dnsTtlMs needs a runtime with DNS (IRuntimeServices.dns), and this runtime has none',
        );
      }
    }
  }

  async connect(): Promise<void> {
    const injected = this.#options.transport;
    if (injected !== undefined) {
      if (!validateSmtpTransport(injected)) {
        throw new Error('Injected SMTP transport is missing the required sendMail method');
      }
      this.#transport = injected;
    } else {
      const generation = this.#generation;
      const module = await loadNodemailerModule();
      // A disconnect while the module loaded wins: the provider stays closed.
      if (generation !== this.#generation) throw notConnected();
      this.#module = module;
      const transport = this.#usesDnsTtl()
        ? await this.#refreshTransport()
        : adaptNodemailerModule(this.#module, this.#options);
      if (generation !== this.#generation) {
        this.#retire(transport);
        if (this.#transport === transport) this.#transport = null;
        throw notConnected();
      }
      this.#transport = transport;
    }
    this.#installProbe();
  }

  /**
   * `true` when the provider resolves the host itself (`dnsTtlMs` on a name).
   * Never for `localhost`, which means this machine and not a DNS answer.
   */
  #usesDnsTtl(): boolean {
    const host = this.#options.host;
    return (
      this.#options.dnsTtlMs !== undefined &&
      host !== undefined &&
      !isIpLiteral(host) &&
      !isLocalHost(host)
    );
  }

  /**
   * Under `dnsTtlMs`: re-resolves the host once its answer is older than the
   * TTL, and replaces the transport when the address changed. Returns the
   * transport to use.
   */
  #refreshTransport(): Promise<ISmtpTransport> {
    const generation = this.#generation;
    if (this.#refresh?.generation === generation) return this.#refresh.promise;
    const refresh = { generation, promise: this.#resolveTransport(generation) };
    this.#refresh = refresh;
    void refresh.promise
      .finally(() => {
        if (this.#refresh === refresh) this.#refresh = null;
      })
      .catch(() => {});
    return refresh.promise;
  }

  async #resolveTransport(generation: number): Promise<ISmtpTransport> {
    const runtime = this.#runtime!;
    const now = runtime.hrtime();
    if (this.#transport !== null && now - this.#triedAt < this.#options.dnsTtlMs!) {
      return this.#transport;
    }
    // A lookup that outlived its deadline is still running: keep the transport
    // in use rather than stacking another resolver call on it.
    if (this.#transport !== null && this.#lookup !== null) return this.#transport;
    this.#triedAt = now;
    const host = this.#options.host!;
    let addresses: readonly string[];
    try {
      // With no transport (a reconnect), a lookup still running from before is
      // waited on again rather than joined by another: one resolver call at a
      // time, however often the provider reconnects.
      const pending = this.#lookup;
      const lookup = pending ?? runtime.dns!.resolveHost(host);
      if (pending === null) {
        this.#lookup = lookup;
        void lookup
          .finally(() => {
            if (this.#lookup === lookup) this.#lookup = null;
          })
          .catch(() => {});
      }
      addresses = await withDeadline(() => lookup, {
        timeoutMs: this.#options.connectionTimeoutMs ?? DEFAULT_MAIL_REQUEST_TIMEOUT_MS,
        onTimeout: () => new Error(`SmtpProvider: DNS lookup for '${host}' timed out`),
        ...(runtime.timing === undefined ? {} : { timing: runtime.timing }),
      });
    } catch (error) {
      // A failed or timed-out refresh keeps the last good transport; with none
      // yet, nodemailer resolves the name itself (the runtime resolver reads
      // DNS only, so a name only `/etc/hosts` knows still connects).
      if (generation !== this.#generation) throw notConnected();
      if (this.#transport !== null) return this.#transport;
      if (this.#module === null) throw error;
      this.#transport = adaptNodemailerModule(this.#module, this.#options);
      return this.#transport;
    }
    if (generation !== this.#generation) throw notConnected();
    if (addresses.length === 0) {
      if (this.#transport !== null) return this.#transport;
      throw new Error(`SmtpProvider: '${host}' resolved to no address`);
    }
    this.#addresses = addresses;
    // The address in use stays while the answer still lists it.
    if (
      this.#transport !== null &&
      this.#address !== undefined &&
      addresses.includes(this.#address)
    ) {
      return this.#transport;
    }
    const drawn = (runtime.random ?? Math.random)();
    // A value outside [0, 1) (or NaN) starts on the first address.
    const fraction = drawn >= 0 && drawn < 1 ? drawn : 0;
    return this.#pinAddress(addresses[Math.floor(fraction * addresses.length)]!);
  }

  /** Replaces the transport with one for `address`, retiring the old one. */
  #pinAddress(address: string): ISmtpTransport {
    if (this.#transport !== null) this.#retire(this.#transport);
    this.#address = address;
    this.#transport = adaptNodemailerModule(this.#module!, this.#options, address);
    this.#addressOf.set(this.#transport, address);
    return this.#transport;
  }

  /**
   * After a send could not connect on an address, moves it to one this send
   * has not tried: the transport in use if another send already moved there,
   * otherwise the next untried address in the answer. `false` when none is
   * left, or the provider is not on resolved addresses.
   */
  #failover(tried: ReadonlySet<string>): boolean {
    if (this.#transport === null || this.#module === null || this.#addresses.length < 2) {
      return false;
    }
    if (this.#address !== undefined && !tried.has(this.#address)) return true;
    const from = Math.max(0, this.#addresses.indexOf(this.#address ?? ''));
    for (let step = 1; step <= this.#addresses.length; step++) {
      const candidate = this.#addresses[(from + step) % this.#addresses.length]!;
      if (!tried.has(candidate)) {
        this.#pinAddress(candidate);
        return true;
      }
    }
    return false;
  }

  /** How many addresses one send may try. */
  #addressTries(): number {
    return this.#usesDnsTtl() ? Math.min(this.#addresses.length, SMTP_MAX_ADDRESS_TRIES) : 1;
  }

  /** A refresh must not close a transport while an earlier send still uses it. */
  #retire(transport: ISmtpTransport): void {
    if ((this.#users.get(transport) ?? 0) > 0) this.#retired.add(transport);
    else this.#close(transport);
  }

  #close(transport: ISmtpTransport): void {
    if (this.#closed.has(transport)) return;
    this.#closed.add(transport);
    transport.close?.();
  }

  /** The transport for the next call, refreshed first under `dnsTtlMs`. */
  // eslint-disable-next-line require-await -- the not-connected refusal must REJECT, not throw synchronously
  async #currentTransport(refresh = true): Promise<ISmtpTransport> {
    if (this.#transport === null) {
      throw notConnected();
    }
    return refresh && this.#usesDnsTtl() ? this.#refreshTransport() : this.#transport;
  }

  /**
   * M70c: installs `isHealthy` from the transport's `verify()` when present;
   * leaves it absent (unknown) otherwise. It tries the addresses `send` would,
   * so a mail server that `send` can reach is not reported as down.
   */
  #installProbe(): void {
    const transport = this.#transport;
    if (transport !== null && typeof transport.verify === 'function') {
      this.isHealthy = async (): Promise<boolean> => {
        try {
          await this.#onAnyAddress((current) => current.verify!());
          return true;
        } catch {
          return false;
        }
      };
    } else {
      delete this.isHealthy;
    }
  }

  disconnect(): Promise<void> {
    this.#generation++;
    const transport = this.#transport;
    this.#transport = null;
    this.#address = undefined;
    this.#addresses = [];
    this.#triedAt = Number.NEGATIVE_INFINITY;
    delete this.isHealthy;
    // A transport the application passed in stays open: it owns that one.
    return Promise.resolve().then(() => {
      if (transport !== null && this.#options.transport === undefined) this.#retire(transport);
    });
  }

  isReady(): boolean {
    return this.#transport !== null;
  }

  /**
   * Sends a message over SMTP.
   *
   * A server that refuses SOME recipients does not fail the send: the answer's
   * `rejected` addresses are reported and the rest were delivered. A server
   * that refuses EVERY recipient fails it (nodemailer answers
   * "all recipients were rejected").
   *
   * @param message - The outgoing mail
   * @returns What the transport answered — the refused recipients and the
   *   message id, read defensively: an injected transport answering
   *   `undefined`, `null` or anything else reports an empty refusal list
   * @throws {Error} If the provider is not connected or the server refuses the mail
   * @throws {BackendUnavailableError} When the connection could not be opened,
   *   the host is unknown, the greeting timed out, or on a `4yz` reply
   * @throws {BackendOutcomeUnknownError} When an opened connection was otherwise
   *   lost or stalled: the server may have accepted the mail
   */
  async send(message: OutgoingMail): Promise<MailSendResult> {
    const mail = toNodemailerMessage(message);
    try {
      const answer: unknown = await this.#onAnyAddress((transport) => transport.sendMail(mail));
      return readSendResult(answer);
    } catch (error) {
      throw toSmtpError(
        error,
        isPreCommandFailure(error),
        this.#options.transport === undefined && requireTlsValue(this.#options) === true,
      );
    }
  }

  /**
   * Runs one operation, a send or a health probe, on the first resolved address
   * that takes it.
   *
   * @param run - The operation, given the transport to use
   * @returns The operation's answer, from the address that took it
   * @throws The last address's failure, or the first one that is not a failed connection
   */
  async #onAnyAddress(run: (transport: ISmtpTransport) => Promise<unknown>): Promise<unknown> {
    // Under `dnsTtlMs` a connection that fails before any command is tried on
    // the next resolved address (RFC 5321 §5.1), each address at most once and
    // at most `SMTP_MAX_ADDRESS_TRIES` in all; the last failure is the answer.
    const tried = new Set<string>();
    let lastError: unknown;
    // Each round either runs or moves to an untried address; the bound only
    // stops a pathological race between calls from looping.
    for (let round = 0; round < SMTP_MAX_ADDRESS_TRIES * 2; round++) {
      let used: ISmtpTransport | undefined;
      let stale = false;
      let answer: unknown;
      try {
        // A retry runs on the address `#failover` chose, with no refresh: a
        // fresh answer (or another call) could otherwise put it back on one
        // this call already tried.
        answer = await this.#useTransport((transport) => {
          used = transport;
          const address = this.#addressOf.get(transport);
          if (address !== undefined && tried.has(address)) {
            stale = true;
            return Promise.resolve();
          }
          return run(transport);
        }, tried.size === 0);
        if (!stale) return answer;
      } catch (error) {
        const address = used === undefined ? undefined : this.#addressOf.get(used);
        if (address === undefined || !isPreCommandFailure(error)) throw error;
        tried.add(address);
        lastError = error;
        if (tried.size >= this.#addressTries()) throw error;
      }
      // Moved back to a tried address in between, or failed before any
      // command: go to an untried one, or answer with the last failure.
      if (!this.#failover(tried)) throw lastError;
    }
    throw lastError;
  }

  /** Pins a transport for a send or probe until that operation settles. */
  async #useTransport(
    run: (transport: ISmtpTransport) => Promise<unknown>,
    refresh = true,
  ): Promise<unknown> {
    const generation = this.#generation;
    const transport = await this.#currentTransport(refresh);
    // A disconnect while the transport was chosen retires it (and closes it,
    // with no user yet): this send must not run on it.
    if (generation !== this.#generation) throw notConnected();
    this.#users.set(transport, (this.#users.get(transport) ?? 0) + 1);
    try {
      return await run(transport);
    } finally {
      const remaining = this.#users.get(transport)! - 1;
      if (remaining > 0) this.#users.set(transport, remaining);
      else {
        this.#users.delete(transport);
        if (this.#retired.delete(transport)) this.#close(transport);
      }
    }
  }
}

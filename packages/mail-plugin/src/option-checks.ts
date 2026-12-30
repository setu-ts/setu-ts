import {
  deadlineRangeError,
  describeValueKind,
  optionChecks,
  parseMailAddress,
} from '@setu-ts/common';
import type { MailTemplate } from './interfaces/index.ts';

/** Reads this package's option values. @since 0.15.0 */
export const checks: ReturnType<typeof optionChecks> = optionChecks('mail-plugin');

/**
 * Checks a default sender and returns it trimmed. `MailPlugin` (`defaults.from`)
 * and a directly built `MailService` (`defaultFrom`) refuse through this one
 * helper, so the two entry points cannot disagree about what one address is.
 * The refusal does not offer a list: a message has one sender.
 *
 * @param value - The raw option value
 * @returns The trimmed sender, or `undefined` when absent
 * @throws {TypeError} When the value is present and is not one address
 * @since 0.15.0
 */
export function readDefaultFrom(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || parseMailAddress(value) === undefined) {
    throw new TypeError(
      'defaults.from must be one address, such as a@example.com or "Name" <a@example.com>',
    );
  }
  return value.trim();
}

/** Input shape for {@linkcode readSmtpOptions}, before checking. @since 0.15.0 */
interface SmtpOptionInput {
  readonly host?: unknown;
  readonly port?: unknown;
  readonly secure?: unknown;
  readonly auth?: unknown;
  readonly transport?: unknown;
  readonly requireTls?: unknown;
  readonly tls?: unknown;
  readonly connectionTimeoutMs?: unknown;
  readonly greetingTimeoutMs?: unknown;
  readonly socketTimeoutMs?: unknown;
  readonly dnsTtlMs?: unknown;
}

/** Input shape for {@linkcode readSesOptions}, before checking. @since 0.15.0 */
interface SesOptionInput {
  readonly region?: unknown;
  readonly accessKeyId?: unknown;
  readonly secretAccessKey?: unknown;
  readonly endpoint?: unknown;
  readonly requestTimeoutMs?: unknown;
  readonly client?: unknown;
}

/** Input shape for {@linkcode readSendGridOptions}, before checking. @since 0.15.0 */
interface SendGridOptionInput {
  readonly apiKey?: unknown;
  readonly endpoint?: unknown;
  readonly http?: unknown;
  readonly requestTimeoutMs?: unknown;
}

/** Input shape for {@linkcode readLogOptions}, before checking. @since 0.15.0 */
interface LogOptionInput {
  readonly sink?: unknown;
}

/** The largest delay a runtime timer accepts. */
const MAX_TIMER_MS = 2_147_483_647;

function checkCredential(name: string, value: unknown): void {
  if (typeof value !== 'string' || value === '') {
    throw new TypeError(
      `mail-plugin: '${name}' must be a non-empty string; received ${describeValueKind(value)}.`,
    );
  }
}

function checkRequestTimeoutMs(value: unknown): void {
  if (value === undefined) return;
  const refusal = deadlineRangeError('requestTimeoutMs', value as number);
  if (refusal !== null) throw refusal;
}

function checkTlsBytes(name: string, value: unknown): void {
  if (value !== undefined && typeof value !== 'string' && !(value instanceof Uint8Array)) {
    throw new TypeError(
      `mail-plugin: '${name}' must be a string or Uint8Array; received ${describeValueKind(value)}.`,
    );
  }
}

function checkTlsBytesOrList(name: string, value: unknown): void {
  if (value === undefined) return;
  if (typeof value === 'string' || value instanceof Uint8Array) return;
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) {
      if (typeof entry !== 'string' && !(entry instanceof Uint8Array)) {
        throw new TypeError(
          `mail-plugin: '${name}[${index}]' must be a string or Uint8Array; received ${describeValueKind(entry)}.`,
        );
      }
    }
    return;
  }
  throw new TypeError(
    `mail-plugin: '${name}' must be a string, Uint8Array or a list of those; received ${describeValueKind(value)}.`,
  );
}

/**
 * Checks SMTP `tls` options. Only checks; the provider keeps reading the object it was given.
 *
 * @param value - The raw `tls` value
 * @throws {TypeError} If a member is malformed
 */
function checkSmtpTls(value: unknown): void {
  const tls = checks.object('tls', value as Record<string, unknown> | null | undefined);
  if (tls === undefined) return;
  checkTlsBytesOrList('tls.ca', tls.ca);
  checkTlsBytes('tls.cert', tls.cert);
  checkTlsBytes('tls.key', tls.key);
  checks.text('tls.servername', tls.servername);
  checks.boolean('tls.rejectUnauthorized', tls.rejectUnauthorized);
  checks.oneOf('tls.minVersion', tls.minVersion, ['TLSv1.2', 'TLSv1.3'] as const);
}

/**
 * Checks SMTP options. Only checks; the provider keeps reading the object it was given.
 *
 * @param options - The SMTP options object
 * @throws {TypeError | RangeError} If a member is malformed
 * @since 0.15.0
 */
export function readSmtpOptions(options: SmtpOptionInput): void {
  const checked = checks.required.object('options', options);
  checks.text('host', checked.host);
  checks.number('port', checked.port, { min: 1, max: 65535, integer: true });
  checks.boolean('secure', checked.secure);
  checks.boolean('requireTls', checked.requireTls);
  checkSmtpTls(checked.tls);
  if (
    checked.transport !== undefined &&
    (checked.requireTls !== undefined || checked.tls !== undefined)
  ) {
    throw new Error(
      "mail-plugin: 'requireTls' and 'tls' cannot be set with an injected 'transport': the transport decides encryption itself.",
    );
  }
  const auth = checks.object('auth', checked.auth as Record<string, unknown> | null | undefined);
  if (auth !== undefined) {
    checkCredential('auth.user', auth.user);
    checkCredential('auth.pass', auth.pass);
  }
  checks.object('transport', checked.transport as object | null | undefined);
  for (const name of ['connectionTimeoutMs', 'greetingTimeoutMs', 'socketTimeoutMs'] as const) {
    const value: unknown = checked[name];
    // nodemailer passes these to `socket.setTimeout`, which throws inside a
    // socket callback for a negative or infinite value — a process crash —
    // and silently uses its default for 0 or NaN.
    if (
      value !== undefined &&
      (typeof value !== 'number' ||
        !Number.isSafeInteger(value) ||
        value < 1 ||
        value > MAX_TIMER_MS)
    ) {
      throw new RangeError(
        `SmtpProvider options.${name} must be a whole number of milliseconds between 1 and ${MAX_TIMER_MS}`,
      );
    }
  }
  const ttl: unknown = checked.dnsTtlMs;
  if (ttl !== undefined && (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl < 0)) {
    throw new RangeError('SmtpProvider options.dnsTtlMs must be a finite number >= 0');
  }
}

/**
 * Refuses SMTP plugin options that name neither a host nor an injected
 * transport. Only {@linkcode MailPlugin} calls this — a directly built
 * {@linkcode SmtpProvider} still refuses in `connect()` — and only after
 * {@linkcode readSmtpOptions} has refused an empty or non-string host.
 *
 * @param options - The raw `options` value, or `undefined` when missing
 * @throws {TypeError} When neither `host` nor `transport` is present
 * @since 0.15.0
 */
export function requireSmtpTarget(options: unknown): void {
  const target =
    typeof options === 'object' && options !== null
      ? (options as { readonly host?: unknown; readonly transport?: unknown })
      : undefined;
  if (target?.host === undefined && target?.transport === undefined) {
    throw new TypeError(
      "mail-plugin: 'options.host' must be a non-empty string, or 'options.transport' must be an injected transport; received neither.",
    );
  }
}

/**
 * Refuses SendGrid plugin options with no non-empty `apiKey`. Only
 * {@linkcode MailPlugin} calls this — a directly built
 * {@linkcode SendGridProvider} still refuses in `connect()` — and only after
 * {@linkcode readSendGridOptions} has refused an empty or non-string one.
 *
 * @param options - The raw `options` value, or `undefined` when missing
 * @throws {TypeError} When `apiKey` is not a non-empty string
 * @since 0.15.0
 */
export function requireSendGridApiKey(options: unknown): void {
  const apiKey =
    typeof options === 'object' && options !== null
      ? (options as { readonly apiKey?: unknown }).apiKey
      : undefined;
  checks.required.text('apiKey', apiKey);
}

/**
 * Checks SES options. Only checks; the provider keeps reading the object it was given.
 *
 * @param options - The SES options object
 * @throws {TypeError | RangeError} If a member is malformed
 * @since 0.15.0
 */
export function readSesOptions(options: SesOptionInput): void {
  const checked = checks.required.object('options', options);
  const accessKeyId = checks.text('accessKeyId', checked.accessKeyId);
  const secretAccessKey = checks.text('secretAccessKey', checked.secretAccessKey);
  if ((accessKeyId === undefined) !== (secretAccessKey === undefined)) {
    throw new TypeError(
      "mail-plugin: 'accessKeyId' and 'secretAccessKey' go together. Set both, or leave out both to use the AWS SDK's own credentials.",
    );
  }
  checks.text('region', checked.region);
  checks.text('endpoint', checked.endpoint);
  checks.object('client', checked.client as object | null | undefined);
  checkRequestTimeoutMs(checked.requestTimeoutMs);
}

/**
 * Checks SendGrid options. Only checks; the provider keeps reading the object it was given.
 *
 * @param options - The SendGrid options object
 * @throws {TypeError | RangeError} If a member is malformed
 * @since 0.15.0
 */
export function readSendGridOptions(options: SendGridOptionInput): void {
  const checked = checks.required.object('options', options);
  const apiKey = checks.text('apiKey', checked.apiKey);
  // The value is never repeated: it is a secret.
  if (apiKey !== undefined && /[^\x20-\x7E]/.test(apiKey)) {
    throw new TypeError("mail-plugin: 'apiKey' must be printable ASCII characters on one line.");
  }
  checks.text('endpoint', checked.endpoint);
  checks.func('http', checked.http as ((...args: never[]) => unknown) | null | undefined);
  checkRequestTimeoutMs(checked.requestTimeoutMs);
}

/**
 * Checks log provider options. `logger` is not checked. Only checks; the
 * provider keeps reading the object it was given.
 *
 * @param options - The log provider options object
 * @throws {TypeError} If `sink` is present and is not a function
 * @since 0.15.0
 */
export function readLogOptions(options: LogOptionInput): void {
  const checked = checks.required.object('options', options);
  checks.func('sink', checked.sink as ((...args: never[]) => unknown) | null | undefined);
}

function checkTemplateString(name: string, value: unknown): void {
  if (typeof value !== 'string') {
    throw new TypeError(
      `mail-plugin: '${name}' must be a string; received ${describeValueKind(value)}.`,
    );
  }
}

/**
 * Checks a template map and returns a copy. Each template is copied, so a
 * later change to the caller's object has no effect.
 *
 * @param templates - The configured template map, or `undefined` when left out
 * @returns A copy of the templates, or an empty record when left out
 * @throws {TypeError} If a template is malformed
 * @since 0.15.0
 */
export function readTemplates(
  templates: Readonly<Record<string, unknown>> | null | undefined,
): Readonly<Record<string, MailTemplate>> {
  const record = checks.record('templates', templates);
  if (record === undefined) return {};
  const result: [string, MailTemplate][] = [];
  for (const [name, template] of Object.entries(record)) {
    const prefix = `templates.${name}`;
    if (template === null || typeof template !== 'object' || Array.isArray(template)) {
      throw new TypeError(`mail-plugin: template '${name}' needs 'view', 'html' or 'text'.`);
    }
    // Read by name, so that a template given as a class instance keeps its getters.
    const { html, text, view, subject } = template as Record<string, unknown>;
    const fields = { html, text, view, subject };
    const hasView = fields.view !== undefined;
    const hasHtml = fields.html !== undefined;
    const hasText = fields.text !== undefined;
    if (!hasView && !hasHtml && !hasText) {
      throw new TypeError(`mail-plugin: template '${name}' needs 'view', 'html' or 'text'.`);
    }
    if (fields.subject !== undefined) checkTemplateString(`${prefix}.subject`, fields.subject);
    if (hasView) {
      checks.required.func(`${prefix}.view`, fields.view as (...args: never[]) => unknown);
      if (hasHtml) {
        throw new TypeError(`mail-plugin: '${prefix}.html' must be absent when 'view' is present.`);
      }
      if (hasText) {
        checks.required.func(`${prefix}.text`, fields.text as (...args: never[]) => unknown);
      }
    } else {
      if (hasHtml) checkTemplateString(`${prefix}.html`, fields.html);
      if (hasText) checkTemplateString(`${prefix}.text`, fields.text);
    }
    const given = Object.entries(fields).filter(([, value]) => value !== undefined);
    result.push([name, Object.fromEntries(given) as unknown as MailTemplate]);
  }
  return Object.fromEntries(result);
}

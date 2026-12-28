/**
 * MailService — the {@linkcode IMailer} implementation registered under
 * `CAPABILITIES.MAIL`. Resolves the sender once, renders templates through the
 * {@linkcode TemplateEngine}, and dispatches to a {@linkcode MailProvider}.
 *
 * @module
 */
import {
  createCachedProbe,
  describeError,
  describeValueKind,
  observeRefusedInput,
  type ILogger,
  type IMailer,
  type MailEnvelope,
  type MailEvent,
  type MailInterceptor,
  type MailMessage,
  type ProbeTiming,
  serializeError,
} from '@setu-ts/common';
import type { MailProvider, OutgoingMail } from '../interfaces/index.ts';
import { checks } from '../option-checks.ts';
import type { RenderedTemplate, TemplateEngine } from '../templates/template-engine.ts';

/**
 * Options for {@linkcode MailService}.
 *
 * @since 0.1.0
 */
export interface MailServiceOptions {
  /** Default sender used when a message omits `from`. */
  defaultFrom?: string;
  /**
   * Monotonic clock and timers used to cache and bound
   * {@linkcode MailService.isHealthy}.
   *
   * Supplied by `MailPlugin` from `ctx.runtime`. When omitted the probe is
   * delegated straight through, uncached and unbounded, because there is no
   * clock this package may lawfully read without one (AI_GUIDELINES §4.1).
   *
   * @since 0.6.0
   */
  probeTiming?: ProbeTiming;
  /**
   * Message interceptors, run in order after template rendering and BEFORE
   * `#resolve` fills defaults and validates attachments, so validation applies
   * to the final message. Each receives the previous one's output; one that
   * returns `false` cancels the send (the provider is never called), one that
   * throws or rejects fails the send with that error, and one that returns
   * neither a message nor `false` fails it with a `TypeError` naming the
   * interceptor's position.
   *
   * @since 0.14.0
   */
  interceptors?: readonly MailInterceptor[];
  /**
   * The sink every mail lifecycle event is dispatched to, wired by `MailPlugin`
   * to the `CAPABILITIES.MAIL_EVENTS` source. When omitted (a directly built
   * service), no events are dispatched. The sink is called at each step and
   * resolved once the event is queued; a sink that rejects is reported at warn
   * (when `logger` is registered) and swallowed — the send's outcome is never
   * changed by the sink.
   *
   * @since 0.14.0
   */
  onEvent?: (event: MailEvent) => Promise<void>;
  /**
   * The logger capability used to report a rejecting event sink at `warn`.
   * Supplied by `MailPlugin` from `ctx.logger`; when omitted (a directly built
   * service), a sink failure is swallowed silently. A sink failure never
   * changes a send's outcome either way.
   *
   * @since 0.14.0
   */
  logger?: ILogger;
}

/** The attachment shape every provider receives: validated, text encoded to bytes. */
type ResolvedAttachment = NonNullable<OutgoingMail['attachments']>[number];

/** Header-safe MIME type without parameters. */
const CONTENT_TYPE = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/;
/** Composite types: a provider embeds them as nested MIME structure, not as a file. */
const COMPOSITE_TYPE = /^(?:message|multipart)\//i;
/** Header-safe content id: no angle brackets, whitespace or controls. */
const CONTENT_ID = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.@-]+$/;

/**
 * The one line a rejecting mail event sink produces: fixed text, never the
 * event itself.
 */
const SINK_FAILURE_WARNING = 'A mail event sink failed; the send outcome is unaffected';

/** The largest recipient or attachment list copied into an event envelope. */
const MAX_ENVELOPE_LIST_LENGTH = 1000;

/**
 * Validates attachments and encodes text content to UTF-8 bytes. Each
 * attachment's fields are read once into a new object; `Uint8Array` content is
 * passed through, not copied. A refusal names the attachment's index and
 * field, never its content.
 *
 * @param value - The message's `attachments`
 * @returns The attachments every provider receives
 * @throws {TypeError} When the list or an attachment is invalid
 */
function resolveAttachments(value: unknown): ResolvedAttachment[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`Mail attachments must be an array; received ${describeValueKind(value)}`);
  }
  return value.map((attachment: unknown, index): ResolvedAttachment => {
    const refuse = (field: string, received: unknown): never => {
      observeRefusedInput(value);
      const kind = describeValueKind(attachment);
      throw new TypeError(
        `Mail attachment ${index}: invalid ${field}; received ` +
          (kind === 'an object' ? describeValueKind(received) : kind),
      );
    };
    if (attachment === null || typeof attachment !== 'object' || Array.isArray(attachment))
      refuse('attachment', attachment);
    const { filename, content, contentType, contentId } = attachment as Record<string, unknown>;
    if (
      typeof filename !== 'string' ||
      filename.length < 1 ||
      filename.length > 255 ||
      !filename.isWellFormed() ||
      Array.from(filename).some((character) => {
        const code = character.charCodeAt(0);
        // C0, DEL and C1 (U+0080–U+009F, NEL included) are all refused.
        return code < 0x20 || (code >= 0x7f && code <= 0x9f);
      })
    )
      refuse('filename', filename);
    if (!(content instanceof Uint8Array) && typeof content !== 'string') refuse('content', content);
    if (
      contentType !== undefined &&
      (typeof contentType !== 'string' ||
        !CONTENT_TYPE.test(contentType) ||
        COMPOSITE_TYPE.test(contentType))
    )
      refuse('contentType', contentType);
    if (
      contentId !== undefined &&
      (typeof contentId !== 'string' ||
        contentId.length < 1 ||
        contentId.length > 255 ||
        !CONTENT_ID.test(contentId))
    )
      refuse('contentId', contentId);
    return {
      filename: filename as string,
      content:
        typeof content === 'string' ? new TextEncoder().encode(content) : (content as Uint8Array),
      ...(contentType === undefined ? {} : { contentType: contentType as string }),
      ...(contentId === undefined ? {} : { contentId: contentId as string }),
    };
  });
}

/**
 * Takes the dense snapshot every later step reads from an array-valued list,
 * and refuses an array with holes. A value that is not an array passes through
 * unchanged (a lone `to` address stays a string) to the checks that own it.
 *
 * The caller's array is read here and never again: a JavaScript caller can
 * pass `Object.assign([], { length: 2 ** 32 - 1 })`, grow a list after
 * `send()` returns its promise, or hand over a `Proxy` whose `length` changes
 * between reads, and every per-entry step after this one (the attachment
 * `map`, a provider's address `join`, the event envelope) would otherwise walk
 * whatever the list has become. `length` is read exactly once; `Object.keys`
 * listing fewer keys than that proves a hole; otherwise every index below it is
 * checked present before any entry is read, then each is read once, so both
 * walks are bounded by the key count just taken. (`Object.keys` itself, on
 * V8, visits every slot of an array up to 2^25 slots long, about 35 ms at
 * that size, and only the present entries of a longer one.) The snapshot is
 * frozen. The refusal names the field, never its content.
 *
 * @param field - The message field, for the refusal
 * @param value - The field's value on the message copy
 * @returns The frozen dense copy of an array, or the value itself otherwise
 * @throws {TypeError} When the value is an array with a missing entry, or
 *   one whose `length` is not a non-negative safe integer (only a `Proxy` can
 *   report one)
 */
function snapshotList(field: string, value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const length: unknown = value.length;
  const refuse = (): never => {
    throw new TypeError(`Mail ${field} must be a list without holes`);
  };
  // A real array's length is always a safe integer; a `Proxy` can report
  // anything, and a length that is not one cannot describe a dense list.
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) refuse();
  const count = length as number;
  if (Object.keys(value).length < count) refuse();
  for (let index = 0; index < count; index++) {
    if (!Object.hasOwn(value, index)) refuse();
  }
  const entries: unknown[] = [];
  for (let index = 0; index < count; index++) entries.push(value[index]);
  return Object.freeze(entries);
}

/** Reachability outcome cache lifetime, in milliseconds. */
const PROBE_TTL_MS = 5000;

/** Per-probe timeout, in milliseconds. A slower probe counts as unreachable. */
const PROBE_TIMEOUT_MS = 2000;

/**
 * Mailer backed by a pluggable provider and a template engine.
 *
 * `send` and `sendTemplate` both run the configured interceptors (in order,
 * each seeing the previous one's output), then resolve the envelope and
 * validate attachments through `#resolve` before dispatching to the provider,
 * so validation applies to the final message. Every step emits a
 * {@linkcode MailEvent} through the injected `onEvent` sink: `cancelled` when
 * an interceptor cancels, `sending` once the message is validated and about to
 * reach the provider, then `sent` or `failed` — a `sendTemplate` render
 * failure emits `failed` with the message envelope. A rejecting sink is
 * reported at warn and swallowed on EVERY emit, so no sink failure ever
 * changes a send's outcome: `sending` never blocks the provider, `failed`
 * never replaces the error that triggered it, and a delivered send stays
 * delivered.
 *
 * @since 0.1.0
 */
export class MailService implements IMailer {
  readonly #provider: MailProvider;
  readonly #templates: TemplateEngine;
  readonly #defaultFrom: string | undefined;
  readonly #probe: (() => Promise<boolean | undefined>) | undefined;
  readonly #interceptors: readonly MailInterceptor[];
  readonly #onEvent: ((event: MailEvent) => Promise<void>) | undefined;
  readonly #logger: ILogger | undefined;

  /**
   * @param provider - The backing provider adapter
   * @param templates - The template engine (built from plugin options)
   * @param options - Default sender, interceptors, the event sink and the
   *   sink-failure logger
   * @throws {TypeError} When `defaultFrom` is not non-empty text with clean
   *   edges, `interceptors` is not a list of functions, or a present
   *   `onEvent` is no function
   */
  constructor(provider: MailProvider, templates: TemplateEngine, options?: MailServiceOptions) {
    this.#provider = provider;
    this.#templates = templates;
    this.#defaultFrom = checks.text('defaultFrom', options?.defaultFrom);
    this.#probe = buildProbe(provider, options?.probeTiming);
    // Checked at construction, so a directly built service refuses an
    // interceptor or sink that can never run, instead of failing at the first
    // send or losing every event. (`MailPlugin` validates its own `interceptors` option with its
    // own messages before it builds this service.)
    this.#interceptors = checks.functionList('interceptors', options?.interceptors) ?? [];
    this.#onEvent = checks.func('onEvent', options?.onEvent);
    this.#logger = options?.logger;
  }

  /**
   * Sends an email, resolving `from` from the message or the configured default.
   *
   * @param message - The message to send
   * @throws {Error} If an interceptor rejects or returns a value that is
   *   neither a message nor `false`, no `from` can be resolved, attachments
   *   are invalid, or the provider rejects it
   */
  async send(message: MailMessage): Promise<void> {
    await this.#dispatch(message);
  }

  /**
   * Renders a named template and sends the result. The `subject` is taken
   * verbatim from `message`; the template supplies the `html`/`text` bodies —
   * `{{ variable }}` strings, or view components rendered through
   * `CAPABILITIES.VIEW` with `data` as their props (M102). The rendered message
   * then takes the SAME interceptor and event path as {@linkcode MailService.send}.
   *
   * @param template - Template name
   * @param message - Envelope (recipients, subject, optional `from`/`cc`/`bcc`)
   * @param data - Template variables, or the component's props
   * @throws {Error} If the template is unknown, a string-template variable is
   *   missing, a component throws while rendering — each after emitting the
   *   matching `failed` event with the message envelope — an interceptor
   *   rejects or returns a value that is neither a message nor `false`, no
   *   `from` can be resolved, or the provider rejects the message
   */
  async sendTemplate(
    template: string,
    message: Omit<MailMessage, 'html' | 'text'>,
    data: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    let rendered: RenderedTemplate;
    try {
      rendered = await this.#templates.render(template, data);
    } catch (error) {
      // A render failure is a send that never reached the provider, and the
      // lifecycle is still complete: emit `failed` with the caller's message
      // envelope, then rethrow. The envelope read is defensive, so it cannot
      // replace this error.
      await this.#emitFailed(message, error);
      throw error;
    }
    await this.#dispatch({ ...message, ...rendered });
  }

  /**
   * Reports whether the backing provider's transport is reachable right now.
   *
   * Delegates to the provider's own optional probe, which is the single
   * implementation of this question in the package — `MailPlugin`'s health
   * indicator reads it through here rather than reaching past the service, so
   * the capability and the indicator cannot disagree about what `reachable`
   * means (the one-capability-one-implementation rule).
   *
   * The cache lives HERE, at the capability boundary, rather than in each
   * caller. Two independent callers ask this question on one aggregate health
   * check — the `mail` indicator, and `notification-plugin`'s email channel
   * once per configured alias — so a cache per caller would still hit the
   * transport once per caller, which is what the caching exists to prevent.
   * Cached here they coalesce into one call however many aliases are
   * configured. The probe is bounded too, so a transport that stops answering
   * cannot hold the health endpoint open; a probe that exceeds the bound or
   * rejects resolves `false` — it was reached for and did not answer, which is
   * a different fact from `undefined`, where it could not be asked.
   *
   * @returns `true` reachable, `false` contacted and unreachable, `undefined`
   * when the configured provider exposes no side-effect-free probe or answers
   * `undefined`
   * @since 0.6.0
   */
  isHealthy(): Promise<boolean | undefined> {
    // No probe on the provider means the question cannot be asked at all.
    // `SesProvider` and `SmtpProvider` DELETE theirs when the injected client
    // or transport exposes no side-effect-free probe (no `isHealthy` on the
    // SES client, no `verify()` on the SMTP transport), which is the case this
    // arm exists for. Every provider that ships a probe answers concretely:
    // `LogProvider` is always `true` (it touches no network) and
    // `SendGridProvider` calls the scopes endpoint.
    if (this.#probe === undefined) {
      return Promise.resolve(undefined);
    }
    return this.#probe();
  }

  /**
   * Resolves the sender and validates/encodes attachments for every provider.
   * It runs on the message the interceptors produced, so the snapshot below is
   * taken after they run, not when `send()` is called. The `from` value
   * checked first is the one used: it must resolve, and to a primitive string. A present
   * `subject` must be a primitive string too. A `to` that is neither a string
   * nor an array, or a `cc`/`bcc` present but not an array, is refused before
   * anything else is read from it. The message is then copied once, and every
   * array-valued list on the copy (`to`, `cc`, `bcc`, `attachments`) is
   * replaced by its frozen dense snapshot (`snapshotList`) before any
   * per-entry work, so no list the caller can make arbitrarily long, or change
   * afterwards, reaches `resolveAttachments`, a provider's address join or the
   * event envelope. A recipient list's entries are checked on its snapshot,
   * after the hole check: each must be a primitive string.
   * `resolveAttachments` reads each attachment object's fields once into a new
   * one; `Uint8Array` content is passed through, not copied.
   *
   * The one message returned is both what the provider receives and what the
   * `sending`, `sent` and provider `failed` envelope describes: the `from` read
   * here, the snapshot lists, and the resolved attachment copies, never the
   * caller's attachment objects. An attachment's envelope `size` is the length
   * of its bytes when the envelope is built, at send.
   *
   * @returns The provider message
   * @throws {Error} When no `from` can be resolved
   * @throws {TypeError} When `from` or a present `subject` is not a string, a
   *   resolved `from` is blank, `to` names no address, a recipient field has
   *   the wrong shape, a list has holes, a recipient entry is not a string, or
   *   an attachment is invalid
   */
  #resolve(message: MailMessage): OutgoingMail {
    const read: unknown[] = [];
    try {
      return this.#checked(message, read);
    } catch (refusal) {
      observeRefusedInput(read);
      throw refusal;
    }
  }

  /** `#resolve`'s checks. Adds what it reads to `read`, for a refusal. */
  #checked(message: MailMessage, read: unknown[]): OutgoingMail {
    const from: unknown = message.from ?? this.#defaultFrom;
    read.push(from);
    if (from === undefined) {
      throw new Error('MailMessage requires a "from" address or a configured default');
    }
    // A `String` object, a number or an address object would reach the
    // provider as given while the envelope could only report the default.
    if (typeof from !== 'string') {
      throw new TypeError(`Mail from must be a string; received ${describeValueKind(from)}`);
    }
    if (from.trim() === '') throw new TypeError('Mail from must not be blank');
    const { attachments, ...envelope } = message;
    read.push(attachments, envelope);
    // An absent subject stays allowed (the provider decides); a present one
    // must be the text every provider and envelope show.
    const subject: unknown = envelope.subject;
    if (subject !== undefined && typeof subject !== 'string') {
      throw new TypeError(`Mail subject must be a string; received ${describeValueKind(subject)}`);
    }
    // Only a string or an array can be copied into a snapshot; anything else
    // (a `String` or `Set` object, a plain object) would reach the provider
    // uncopied while every envelope reported it as empty.
    const to: unknown = envelope.to;
    if (typeof to !== 'string' && !Array.isArray(to)) {
      throw new TypeError(`Mail to must be a string or a list; received ${describeValueKind(to)}`);
    }
    for (const field of ['cc', 'bcc'] as const) {
      const value: unknown = envelope[field];
      if (value !== undefined && !Array.isArray(value)) {
        throw new TypeError(`Mail ${field} must be a list; received ${describeValueKind(value)}`);
      }
    }
    // The snapshots keep the field types: a dense copy of a list is the same
    // list, and a lone `to` string is passed through untouched.
    const lists = {
      to: snapshotList('to', to) as MailMessage['to'],
      ...(envelope.cc === undefined
        ? {}
        : { cc: snapshotList('cc', envelope.cc) as NonNullable<MailMessage['cc']> }),
      ...(envelope.bcc === undefined
        ? {}
        : { bcc: snapshotList('bcc', envelope.bcc) as NonNullable<MailMessage['bcc']> }),
    };
    // Entries are checked on the snapshots, after the hole check, so a sparse
    // list is refused before any slot is read here. A non-string entry (a
    // `String` object, a nested array, an object with a `toString`) would be
    // stringified by the provider while the envelope left it out.
    for (const field of ['to', 'cc', 'bcc'] as const) {
      const list: unknown = lists[field];
      if (Array.isArray(list) && list.some((entry: unknown) => typeof entry !== 'string')) {
        const atFault = list.find((entry: unknown) => typeof entry !== 'string');
        throw new TypeError(
          `Mail ${field} entries must be strings; received ${describeValueKind(atFault)}`,
        );
      }
    }
    const toList: unknown = lists.to;
    if (
      (typeof toList === 'string' && toList.trim() === '') ||
      (Array.isArray(toList) &&
        (toList.length === 0 || toList.every((entry) => entry.trim() === '')))
    ) {
      throw new TypeError('Mail to must name at least one address');
    }
    const listed = attachments === undefined ? undefined : snapshotList('attachments', attachments);
    // `from` goes last: the rest spread above read the field a second time,
    // and only the value checked here may reach the provider or the envelope.
    return {
      ...envelope,
      ...lists,
      from,
      ...(listed === undefined ? {} : { attachments: resolveAttachments(listed) }),
    };
  }

  /**
   * The shared send pipeline for `send` and `sendTemplate`: interceptors, then
   * `#resolve`, then the provider, emitting a lifecycle event at each step.
   *
   * Termination: the interceptor loop runs once per configured interceptor and
   * each pass either advances `current` or returns/cancels, so it always ends.
   *
   * @param message - The message as the caller (or the template) produced it
   * @throws {Error} If an interceptor rejects or returns a value that is
   *   neither a message nor `false`, `#resolve` refuses the message, or the
   *   provider rejects it — always after emitting the matching event, and
   *   never with a sink's error in its place: every emit is guarded inside
   *   `#emit`, so a rejecting sink is reported at warn and swallowed.
   */
  async #dispatch(message: MailMessage): Promise<void> {
    let current = message;
    for (const [index, interceptor] of this.#interceptors.entries()) {
      let outcome: MailMessage | false;
      try {
        outcome = await interceptor(current);
        // The interceptor contract is a message or `false`; anything else is
        // refused HERE, naming the position, instead of crashing further down
        // the pipeline where the bad value is read (an `undefined` return
        // would otherwise surface as a `TypeError` from inside `#resolve`,
        // far from its cause). The refusal fails the send exactly like an
        // interceptor throw.
        if (outcome !== false && !isMessageObject(outcome)) {
          throw new TypeError(`mail interceptor #${index + 1} must return a message or false`);
        }
      } catch (error) {
        await this.#emitFailed(current, error);
        throw error;
      }
      if (outcome === false) {
        await this.#emit({ type: 'cancelled', envelope: this.#envelope(current) });
        return;
      }
      current = outcome;
    }

    let mail: OutgoingMail;
    try {
      mail = this.#resolve(current);
    } catch (error) {
      await this.#emitFailed(current, error);
      throw error;
    }

    // The envelope is built once, from the very message the provider
    // receives (the checked `from`, the snapshot lists and the resolved
    // attachment copies), before the provider runs; `sending`, `sent` and the
    // provider `failed` event all carry it, whatever the caller does to its
    // own lists or attachment objects meanwhile.
    const envelope = resolvedEnvelope(mail);
    await this.#emit({ type: 'sending', envelope });
    try {
      await this.#provider.send(mail);
    } catch (error) {
      // The `failed` emit cannot replace this error: #emit guards the sink, so
      // a rejecting sink is reported at warn and swallowed, and `throw error`
      // below always runs with the provider's own error.
      await this.#emit({ type: 'failed', envelope, error: serializeError(error).name });
      throw error;
    }
    // The provider delivered the message. Every emit is guarded inside `#emit`:
    // a sink that rejects on `sent` is reported at warn and swallowed, so a
    // delivered send stays delivered.
    await this.#emit({ type: 'sent', envelope });
  }

  /**
   * Builds the observer-facing envelope of a message as given, for the
   * `cancelled` event and a `failed` event raised before `#resolve` returned
   * (an interceptor throw or bad return, a `#resolve` refusal, a template
   * render failure); a resolved message is described by `resolvedEnvelope`.
   * The envelope holds the addresses, subject and attachment names/sizes —
   * never a body or attachment byte. `to` is
   * always an array (a lone address becomes a one-element list); `cc`/`bcc`
   * default to empty; a field the types do not describe — which a JavaScript
   * caller can supply — also reads as an empty list, and a getter that throws
   * reads as unreadable rather than throwing (`readField`): this read never
   * throws. It runs on the FAILED and CANCELLED paths and even with no sink at
   * all (the envelope is `#emit`'s argument), where throwing would replace the
   * error that triggered it. `from` is the effective sender (the message's,
   * else the configured default when the message has none) and is omitted
   * when that sender is not a string, including a getter that threw. Each
   * list keeps its first {@linkcode MAX_ENVELOPE_LIST_LENGTH}
   * entries; `truncated` counts the entries left out of each cut list and is
   * present only when a list was cut.
   *
   * @param message - The message to describe
   * @returns The envelope the event carries
   */
  #envelope(message: MailMessage): MailEnvelope {
    const rawFrom = readFieldOrUnreadable(message, 'from');
    // Only an absent sender falls back to the configured one, as the send
    // does. A present sender that is not a string, a getter that threw, or a
    // default that is not a string is omitted: the send refuses each of them,
    // so the envelope must not name a sender that was never used.
    const candidate = rawFrom === undefined || rawFrom === null ? this.#defaultFrom : rawFrom;
    const from = typeof candidate === 'string' ? candidate : undefined;
    const subject = readField(message, 'subject');
    const to = envelopeAddresses(readField(message, 'to'));
    const cc = envelopeAddresses(readField(message, 'cc'));
    const bcc = envelopeAddresses(readField(message, 'bcc'));
    const attachments = envelopeAttachments(readField(message, 'attachments'));
    // A subject that is not a string reads as empty rather than throwing.
    return freezeEnvelope(from, typeof subject === 'string' ? subject : '', {
      to,
      cc,
      bcc,
      attachments,
    });
  }

  /**
   * Emits one event to the injected sink; a no-op without one. A rejecting
   * sink never changes a send's outcome — whichever event it is: the failure
   * is reported at warn (when a logger is registered) and swallowed, so
   * `sending` never blocks the provider, `failed` never replaces the error
   * that triggered it, and a delivered send stays delivered.
   *
   * @param event - The lifecycle event to emit
   */
  async #emit(event: MailEvent): Promise<void> {
    if (this.#onEvent === undefined) return;
    try {
      await this.#onEvent(Object.freeze(event));
    } catch (error) {
      this.#reportSinkFailure(event.type, error);
    }
  }

  /** Emits `failed` for a send that ended in `error`; the payload is its name only. */
  async #emitFailed(message: MailMessage, error: unknown): Promise<void> {
    await this.#emit({
      type: 'failed',
      envelope: this.#envelope(message),
      error: serializeError(error).name,
    });
  }

  /**
   * Reports a rejecting event sink at `warn` when a logger is registered. The
   * send the sink belongs to has already succeeded or failed on its own terms:
   * a sink failure never changes an outcome, and a logger that throws of its
   * own is swallowed (the kernel's `#logSafely` rule — logging never changes
   * the outcome it reports).
   *
   * @param eventType - The type of the event whose sink rejected
   * @param error - The value the sink rejected with
   */
  #reportSinkFailure(eventType: MailEvent['type'], error: unknown): void {
    if (this.#logger === undefined) return;
    try {
      this.#logger.warn(SINK_FAILURE_WARNING, { eventType, error: describeError(error) });
    } catch {
      // See above: a broken logger leaves no safe channel, and the send must
      // not pay for it.
    }
  }
}

/** The four envelope lists, each with its count of entries left out. */
interface EnvelopeLists {
  readonly to: EnvelopeList<string>;
  readonly cc: EnvelopeList<string>;
  readonly bcc: EnvelopeList<string>;
  readonly attachments: EnvelopeList<MailEnvelope['attachments'][number]>;
}

/**
 * Freezes an envelope from its parts. `from` is omitted when undefined; only
 * the lists that were cut appear in `truncated`, and `truncated` itself only
 * when at least one was.
 *
 * @param from - The sender, when known
 * @param subject - The subject line
 * @param lists - The copied lists and their omitted counts
 * @returns The frozen envelope
 */
function freezeEnvelope(
  from: string | undefined,
  subject: string,
  lists: EnvelopeLists,
): MailEnvelope {
  const { to, cc, bcc, attachments } = lists;
  const truncated = Object.freeze({
    ...(to.omitted > 0 ? { to: to.omitted } : {}),
    ...(cc.omitted > 0 ? { cc: cc.omitted } : {}),
    ...(bcc.omitted > 0 ? { bcc: bcc.omitted } : {}),
    ...(attachments.omitted > 0 ? { attachments: attachments.omitted } : {}),
  });
  return Object.freeze({
    ...(from === undefined ? {} : { from }),
    to: Object.freeze(to.entries),
    cc: Object.freeze(cc.entries),
    bcc: Object.freeze(bcc.entries),
    subject,
    attachments: Object.freeze(attachments.entries),
    ...(Object.keys(truncated).length > 0 ? { truncated } : {}),
  });
}

/**
 * The first {@linkcode MAX_ENVELOPE_LIST_LENGTH} entries of a list
 * `#resolve` produced (a frozen dense snapshot), and how many were left out.
 *
 * @param list - The checked list, or `undefined` when the field is absent
 * @returns The entries the envelope carries
 */
function firstEntries<T>(list: readonly T[] | undefined): EnvelopeList<T> {
  if (list === undefined) return { entries: [], omitted: 0 };
  const entries = list.slice(0, MAX_ENVELOPE_LIST_LENGTH);
  return { entries, omitted: list.length - entries.length };
}

/**
 * The envelope of the message `#resolve` returned, which the provider
 * receives: its `from` and `subject` are checked strings (an absent subject
 * reads as empty), its recipient lists are frozen snapshots of strings, and
 * its attachments are the resolved copies, so each is reported directly. Only
 * an attachment's size stays a guarded read: its `Uint8Array` bytes are the
 * caller's, passed through rather than copied, so the size is the length read
 * here.
 *
 * @param mail - The provider message
 * @returns The envelope `sending`, `sent` and the provider `failed` carry
 */
function resolvedEnvelope(mail: OutgoingMail): MailEnvelope {
  const subject: string | undefined = mail.subject;
  return freezeEnvelope(mail.from, subject ?? '', {
    to: typeof mail.to === 'string' ? { entries: [mail.to], omitted: 0 } : firstEntries(mail.to),
    cc: firstEntries(mail.cc),
    bcc: firstEntries(mail.bcc),
    attachments: resolvedAttachments(mail.attachments),
  });
}

/**
 * The `{ filename, size }` entries of resolved attachments, the first
 * {@linkcode MAX_ENVELOPE_LIST_LENGTH} of them.
 *
 * @param attachments - The resolved attachments, or `undefined` when none
 * @returns The entries the envelope carries, and how many were left out
 */
function resolvedAttachments(
  attachments: OutgoingMail['attachments'],
): EnvelopeLists['attachments'] {
  const { entries, omitted } = firstEntries(attachments);
  return {
    entries: entries.map((attachment) =>
      Object.freeze({ filename: attachment.filename, size: attachmentSize(attachment.content) }),
    ),
    omitted,
  };
}

/**
 * Whether a value an interceptor returned could be a message at all: a
 * non-null, non-array object. The full message validation stays in `#resolve`
 * — this only refuses what can never be a message, so the interceptor
 * contract ("a message or `false`") is enforced at the boundary where it was
 * broken rather than crashing further down the pipeline.
 *
 * @param value - The interceptor's return value
 * @returns True when the value is an object an interceptor could have meant
 */
function isMessageObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The byte size an event envelope reports for an attachment: the length of
 * `Uint8Array` bytes, or of the UTF-8 encoding of string content. Content that
 * is neither (which `#resolve` refuses before any provider sees it) reports 0,
 * so building an envelope can never throw while one is being emitted.
 *
 * @param content - The attachment's raw content
 * @returns The size in bytes
 */
function attachmentSize(content: unknown): number {
  if (typeof content === 'string') return new TextEncoder().encode(content).byteLength;
  try {
    if (content instanceof Uint8Array) {
      const size = readField(content, 'byteLength');
      return typeof size === 'number' ? size : 0;
    }
  } catch {
    // A proxy can throw when its prototype is inspected.
  }
  return 0;
}

/**
 * Reads one field of a message for the envelope without ever throwing. A
 * getter that throws — only a JavaScript caller can produce one — reads as
 * `undefined`: building an envelope runs on the FAILED and CANCELLED paths and
 * even with no sink at all, where a throw would replace the error that
 * triggered it, so caller code must not be able to do that from inside an
 * observer-facing read.
 *
 * @param value - The message, list or attachment to describe
 * @param field - The field to read
 * @returns The field's value, or `undefined` when reading it throws
 */
function readField(value: object, field: PropertyKey): unknown {
  try {
    return Reflect.get(value, field);
  } catch {
    return undefined;
  }
}

/** Marks a field whose getter threw, so the envelope can tell it from an absent one. */
const UNREADABLE: unique symbol = Symbol('unreadable');

/**
 * Reads one field for the envelope like {@linkcode readField}, but answers
 * {@linkcode UNREADABLE} when the read throws.
 *
 * @param value - The message to read
 * @param field - The field to read
 * @returns The field's value, or `UNREADABLE` when reading it throws
 */
function readFieldOrUnreadable(value: object, field: PropertyKey): unknown {
  try {
    return Reflect.get(value, field);
  } catch {
    return UNREADABLE;
  }
}

/** Identifies arrays for the envelope, including when the value may be a revoked proxy. */
function isEnvelopeArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

/** A list as an envelope copies it: the first entries, and how many were left out. */
interface EnvelopeList<T> {
  readonly entries: T[];
  /** Entries past {@linkcode MAX_ENVELOPE_LIST_LENGTH} that were not copied; 0 when none. */
  readonly omitted: number;
}

/**
 * Copies at most the first {@linkcode MAX_ENVELOPE_LIST_LENGTH} entries of a
 * list through guarded reads, without invoking a user-supplied iterator, and
 * counts the entries left out. A value that is not an array, or whose `length`
 * is not a safe integer, copies as empty with nothing omitted (a negative
 * length copies nothing and omits nothing).
 */
function readEnvelopeList(value: unknown): EnvelopeList<unknown> {
  if (!isEnvelopeArray(value)) return { entries: [], omitted: 0 };
  const length = readField(value, 'length');
  if (typeof length !== 'number' || !Number.isSafeInteger(length)) {
    return { entries: [], omitted: 0 };
  }
  const copied = Math.min(length, MAX_ENVELOPE_LIST_LENGTH);
  const entries: unknown[] = [];
  for (let index = 0; index < copied; index++) entries.push(readField(value, index));
  return { entries, omitted: length - copied };
}

/**
 * The address list an event envelope reports for one `to`/`cc`/`bcc` field: a
 * lone address becomes a one-element list and arrays contribute their readable
 * string entries. Other values describe an empty list. Only the first
 * {@linkcode MAX_ENVELOPE_LIST_LENGTH} entries of an array are read.
 *
 * @param value - The message's raw `to`, `cc` or `bcc` value
 * @returns The addresses the envelope reports, and how many entries were left out
 */
function envelopeAddresses(value: unknown): EnvelopeList<string> {
  if (typeof value === 'string') return { entries: [value], omitted: 0 };
  const { entries, omitted } = readEnvelopeList(value);
  return {
    entries: entries.filter((address): address is string => typeof address === 'string'),
    omitted,
  };
}

/**
 * The attachment entries an event envelope reports: `{ filename, size }` for
 * every readable attachment, never a content byte.
 *
 * An envelope is built on the CANCELLED and FAILED paths too, where the message
 * is precisely the one that failed validation — so an attachment here can be
 * `null`, a primitive, an array, or an object with a malformed field. This
 * describes what is readable and skips the rest rather than throwing: emitting
 * an event must never replace the error that triggered it.
 *
 * @param attachments - The message's raw `attachments` value — `readField`'s
 *   output, so possibly `undefined` from a getter that threw
 * @returns One `{ filename, size }` entry per readable attachment among the
 *   first {@linkcode MAX_ENVELOPE_LIST_LENGTH}, and how many entries were left out
 */
function envelopeAttachments(
  attachments: unknown,
): EnvelopeList<MailEnvelope['attachments'][number]> {
  const result: { filename: string; size: number }[] = [];
  const { entries, omitted } = readEnvelopeList(attachments);
  for (const attachment of entries) {
    if (attachment === null || typeof attachment !== 'object' || isEnvelopeArray(attachment)) {
      continue;
    }
    const filename = readField(attachment, 'filename');
    result.push(
      Object.freeze({
        filename: typeof filename === 'string' ? filename : '',
        size: attachmentSize(readField(attachment, 'content')),
      }),
    );
  }
  return { entries: result, omitted };
}

/**
 * Builds the cached, bounded reachability probe, or `undefined` when there is
 * nothing to probe.
 *
 * Returns `undefined` in two distinct cases that the caller treats alike: the
 * provider exposes no probe, and no {@linkcode ProbeTiming} was injected. The
 * second is not a silent degradation to an ambient clock — outside
 * `packages/runtime` there is none to read — so an unbounded, uncached
 * delegation is what an uninjected `MailService` gets.
 *
 * @param provider - The backing provider
 * @param timing - Runtime clock and timers, when the caller has them
 * @returns The probe, or `undefined` when none can be built
 */
function buildProbe(
  provider: MailProvider,
  timing: ProbeTiming | undefined,
): (() => Promise<boolean | undefined>) | undefined {
  const isHealthy = provider.isHealthy;
  if (typeof isHealthy !== 'function') {
    return undefined;
  }
  // Bound call: a provider's probe reads its own transport, so it must be
  // invoked on its owner. Only an answer of exactly `true` is reachable;
  // `undefined` stays "cannot tell"; anything else is `false`.
  const bound = async (): Promise<boolean | undefined> => {
    const answer: unknown = await isHealthy.call(provider);
    if (answer === true) return true;
    if (answer === undefined) return undefined;
    return false;
  };
  if (timing === undefined) {
    return bound;
  }
  return createCachedProbe<boolean | undefined>({
    probe: bound,
    fallback: false,
    ttlMs: PROBE_TTL_MS,
    timeoutMs: PROBE_TIMEOUT_MS,
    hrtime: timing.hrtime,
    setTimer: timing.setTimer,
    clearTimer: timing.clearTimer,
  });
}

/**
 * Dependency-free `Accept` parsing and content negotiation.
 *
 * One parser answers every check in the repository that used to hand-roll its
 * own comparison: `negotiateMediaType` picks an offered type,
 * `acceptsMediaType` answers whether one named type is acceptable, and
 * `respondByAccept` runs the handler for the negotiated type (or refuses with
 * a `406`).
 *
 * @module
 */
import { optionChecks } from '../checks.ts';
import type { HandlerResult, IRequestContext, IResponse, RouteHandler } from '../http.ts';
import { ERROR_TYPE_BASE } from '../errors/problem-types.ts';
import { withHttpStatusHint } from '../errors/status-hint.ts';

const checks = optionChecks('common');

/**
 * One parsed entry of an `Accept` header.
 *
 * @since 0.14.0
 */
export interface AcceptMediaRange {
  /** Lowercased type, or `*`. */
  readonly type: string;
  /** Lowercased subtype, or `*`. */
  readonly subtype: string;
  /** Quality factor from `q`, in `[0, 1]`. */
  readonly q: number;
  /** Position in the header, so a same-specificity tie keeps the first. */
  readonly order: number;
  /**
   * The range's other parameters, keyed by lowercased name; a quoted value is
   * unquoted. `q` itself is NOT included — read {@linkcode AcceptMediaRange.q}.
   */
  readonly params: Readonly<Record<string, string>>;
}

/**
 * The RFC 9110 §12.4.2 `qvalue` grammar, matched IN FULL: `0` or `1` with at
 * most three decimals. A looser number parse would read `.5`, `0.1234` or
 * `1.000` with a fourth zero as qualities the grammar refuses.
 */
const Q_VALUE_RE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

/** Parses one offered media type into its lowercased type and subtype. */
function splitMediaType(value: string): { type: string; subtype: string } | undefined {
  const media = value.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const slash = media.indexOf('/');
  if (slash <= 0 || slash === media.length - 1) return undefined;
  return { type: media.slice(0, slash), subtype: media.slice(slash + 1) };
}

/** Unquotes one `Accept` parameter value (`"utf-8"` → `utf-8`). */
function unquote(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1)
    : value;
}

/**
 * Parses an `Accept` header into media ranges, skipping malformed entries.
 *
 * This is the repository's ONE `Accept` parser: {@linkcode negotiateMediaType},
 * {@linkcode acceptsMediaType} and the kernel's media-type versioning all read
 * it. A parameter without `=` is skipped; a `q` outside the RFC 9110 `qvalue`
 * grammar (`0`–`1` with at most three decimals, matched in full) makes its
 * whole range unusable; every parameter before `q` is kept with a lowercased name and an
 * unquoted value, and an accept-extension after `q` is not kept (it never
 * selects a representation, RFC 9110 §12.5.1). Parameter objects have a null
 * prototype, so a name such as `constructor` is a plain miss.
 *
 * @param accept - The header value, or `null`/`undefined`
 * @returns The valid ranges, in header order
 * @since 0.14.0
 */
export function parseAcceptHeader(accept: string | null | undefined): readonly AcceptMediaRange[] {
  const ranges: AcceptMediaRange[] = [];
  if (accept === null || accept === undefined) return ranges;
  let order = 0;
  for (const part of accept.split(',')) {
    const [rangePart, ...parameters] = part.split(';');
    const media = rangePart?.trim().toLowerCase() ?? '';
    const slash = media.indexOf('/');
    if (slash <= 0 || slash === media.length - 1) continue;
    const type = media.slice(0, slash);
    const subtype = media.slice(slash + 1);
    if (type === '*' && subtype !== '*') continue;
    let q = 1;
    let valid = true;
    // Null-prototype: a parameter named `constructor` or `__proto__` is a
    // plain lookup miss, never an inherited function.
    const params: Record<string, string> = Object.create(null) as Record<string, string>;
    // RFC 9110 §12.5.1: `q` ends the media-type parameters; what follows it is
    // an accept-extension, which never selects a representation.
    let afterQ = false;
    for (const parameter of parameters) {
      const equals = parameter.indexOf('=');
      if (equals < 0) continue;
      const name = parameter.slice(0, equals).trim().toLowerCase();
      const raw = parameter.slice(equals + 1).trim();
      if (name === 'q') {
        if (!Q_VALUE_RE.test(raw)) {
          valid = false;
          break;
        }
        q = Number(raw);
        afterQ = true;
        continue;
      }
      if (afterQ) continue;
      params[name] = unquote(raw);
    }
    if (!valid) continue;
    ranges.push({ type, subtype, q, order: order++, params });
  }
  return ranges;
}

/** Returns the specificity of a range against a type/subtype: exact, type wildcard or any. */
function specificityOf(range: AcceptMediaRange, type: string, subtype: string): number {
  if (range.type === type && range.subtype === subtype) return 2;
  if (range.type === type && range.subtype === '*') return 1;
  if (range.type === '*' && range.subtype === '*') return 0;
  return -1;
}

/**
 * Returns the quality the header assigns to one offered media type.
 *
 * The most specific matching range decides (RFC 9110 §12.5.1): `type/sub`
 * before `type/*` before `* / *`. A header with no usable range is treated as
 * `* / *`, so an absent, empty or wholly malformed `Accept` accepts anything.
 *
 * @param ranges - Parsed header ranges
 * @param type - Offered type, lowercased
 * @param subtype - Offered subtype, lowercased
 * @returns The quality in `[0, 1]`, or `undefined` when no range matches
 */
function qualityOf(
  ranges: readonly AcceptMediaRange[],
  type: string,
  subtype: string,
): number | undefined {
  if (ranges.length === 0) return 1;
  let best: AcceptMediaRange | undefined;
  let bestSpecificity = -1;
  for (const range of ranges) {
    const specificity = specificityOf(range, type, subtype);
    if (specificity < 0) continue;
    if (specificity > bestSpecificity) {
      best = range;
      bestSpecificity = specificity;
    }
  }
  return best?.q;
}

/**
 * Negotiates the offered media type the client prefers.
 *
 * The quality factor of an offered type comes from the most specific matching
 * range; `q=0` makes it unacceptable. When two offered types tie, the earlier
 * entry in `offered` wins. An absent, empty or wholly malformed header is
 * treated as `* / *`, so the first offered type is returned.
 *
 * @param accept - The request's `Accept` header value
 * @param offered - Offered media types, in the server's preference order
 * @returns The chosen offered type exactly as passed, or `undefined` when none is acceptable
 * @example
 * ```typescript
 * negotiateMediaType('text/html;q=0.8, application/json', ['application/json', 'text/html']);
 * // 'application/json'
 * ```
 * @since 0.14.0
 */
export function negotiateMediaType(
  accept: string | null | undefined,
  offered: readonly string[],
): string | undefined {
  const ranges = parseAcceptHeader(accept);
  let chosen: string | undefined;
  let chosenQ = 0;
  for (const candidate of checks.required.textList('offered', offered)) {
    const parts = splitMediaType(candidate);
    if (parts === undefined) continue;
    const q = qualityOf(ranges, parts.type, parts.subtype);
    if (q === undefined || q <= 0) continue;
    // Strictly greater, so the first offered type wins every tie.
    if (q > chosenQ) {
      chosen = candidate;
      chosenQ = q;
    }
  }
  return chosen;
}

/**
 * Options for {@linkcode acceptsMediaType}.
 *
 * @since 0.14.0
 */
export interface AcceptsMediaTypeOptions {
  /**
   * Require the type to be NAMED by the header. With `true`, only an exact
   * `type/sub` range with `q > 0` matches: `* / *` and `type/*` do not, and
   * `q=0` means "not acceptable" (RFC 9110 §12.4.2). Defaults to `false`.
   */
  readonly explicit?: boolean;
}

/**
 * Reports whether one media type is acceptable.
 *
 * With `explicit: true` the header must name the type itself — the rule a
 * browser-navigation check wants, because `curl` sends only `* / *`. With
 * `explicit: false` (the default) a wildcard match is enough, and a missing or
 * unparseable header accepts the type.
 *
 * @param accept - The request's `Accept` header value
 * @param type - The media type to check, e.g. `text/html`
 * @param options - Whether the type must be named explicitly
 * @returns `true` when the type is acceptable
 * @example
 * ```typescript
 * acceptsMediaType('text/*', 'text/html', { explicit: true }); // false
 * acceptsMediaType('text/html', 'text/html', { explicit: true }); // true
 * ```
 * @since 0.14.0
 */
export function acceptsMediaType(
  accept: string | null | undefined,
  type: string,
  options: AcceptsMediaTypeOptions = {},
): boolean {
  const explicit = checks.boolean('explicit', options.explicit);
  const offered = splitMediaType(type);
  if (offered === undefined) return false;
  const ranges = parseAcceptHeader(accept);
  if (explicit === true) {
    return ranges.some(
      (range) => range.q > 0 && range.type === offered.type && range.subtype === offered.subtype,
    );
  }
  const q = qualityOf(ranges, offered.type, offered.subtype);
  return q !== undefined && q > 0;
}

/**
 * Options for {@linkcode respondByAccept}.
 *
 * @since 0.14.0
 */
export interface RespondByAcceptOptions {
  /**
   * What to do when no offered type is acceptable. `'first'` (the default)
   * runs the first offered handler; `'refuse'` throws a `406` Not Acceptable
   * error. The Problem Details formatter adds the `offered` extension.
   * The default error formatter lists the offered types in `details.detail`.
   */
  readonly onUnacceptable?: 'first' | 'refuse' | undefined;
}

/**
 * Appends one name to `Vary`, keeping one entry.
 *
 * The current value is read from the response's snapshot only. A name already
 * present — compared case-insensitively — is not added twice, an existing
 * `Vary: *` is left alone (`*` already says every header selects the
 * representation), and an unset `Vary` is written as the name itself.
 *
 * @param response - The response under construction
 * @param name - The header name that selected the representation
 * @example
 * ```typescript
 * appendVary(ctx.response, 'Accept-Language');
 * ```
 * @since 0.14.0
 */
export function appendVary(response: IResponse, name: string): void {
  const existing = response.snapshot().headers.get('vary');
  if (existing === null || existing.trim() === '') {
    response.header('Vary', name);
    return;
  }
  const values = existing
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (values.includes('*')) return;
  if (values.some((value) => value.toLowerCase() === name.toLowerCase())) return;
  values.push(name);
  response.header('Vary', values.join(', '));
}

/**
 * A refusal served as `406` Problem Details that lists only offered types.
 *
 * The offered types are the server's own vocabulary, never a request value, so
 * the body is caller-safe.
 *
 * @since 0.14.0
 */
class NotAcceptableError extends Error {
  /**
   * @param offered - The types the endpoint offers
   */
  constructor(offered: readonly string[]) {
    super(`None of the offered media types is acceptable: ${offered.join(', ')}.`);
    this.name = 'NotAcceptableError';
    withHttpStatusHint(this, {
      status: 406,
      title: 'Not Acceptable',
      detail: `Acceptable media types: ${offered.join(', ')}.`,
      problem: {
        type: `${ERROR_TYPE_BASE}/not-acceptable`,
        title: 'Not Acceptable',
        extensions: { offered: [...offered] },
      },
    });
  }
}

/**
 * Negotiates the response media type and runs the handler for it.
 *
 * Always sets `Vary: Accept`. When nothing is acceptable, `'first'` (the
 * default) runs the first offered handler and `'refuse'` throws a `406`. With the Problem Details formatter, the body includes
 * an `offered` extension. The default format lists the offers in `details.detail`.
 *
 * @param ctx - The request context
 * @param handlers - Handlers keyed by offered media type, in preference order
 * @param options - The unacceptable-content policy
 * @returns The chosen handler's result
 * @throws {TypeError} When `handlers` is empty
 * @throws {Error} When `onUnacceptable` is `'refuse'` and no offered type is acceptable
 * @example
 * ```typescript
 * register(ctx: IPluginContext): void {
 *   ctx.router.get('/report', (request) =>
 *     respondByAccept(request, {
 *       'application/json': (c) => c.response.json(report),
 *       'text/html': (c) => c.response.html(page),
 *     }),
 *   );
 * }
 * ```
 * @since 0.14.0
 */
export function respondByAccept(
  ctx: IRequestContext,
  handlers: Readonly<Record<string, RouteHandler>>,
  options: RespondByAcceptOptions = {},
): HandlerResult | Promise<HandlerResult> {
  const onUnacceptable = checks.oneOf('onUnacceptable', options.onUnacceptable, [
    'first',
    'refuse',
  ]);
  const offered = Object.keys(handlers);
  if (offered.length === 0) {
    throw new TypeError('respondByAccept requires at least one offered media type.');
  }
  appendVary(ctx.response, 'Accept');
  const chosen = negotiateMediaType(ctx.request.headers.get('accept'), offered);
  if (chosen !== undefined) {
    return handlers[chosen]!(ctx);
  }
  if (onUnacceptable === 'refuse') {
    throw new NotAcceptableError(offered);
  }
  return handlers[offered[0]!]!(ctx);
}

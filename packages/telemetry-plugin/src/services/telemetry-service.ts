/**
 * Telemetry service implementations — real (OTel-backed) and noop.
 *
 * @module
 * @since 0.2.0
 */

import type {
  ISpan,
  ITelemetryService,
  SpanAttributeValue,
  SpanContext,
  SpanKind,
  SpanOptions,
  SpanStatus,
  TelemetryContext,
} from '@setu-ts/common';
import { maskAttribute, maskException } from '../attributes/mask-addresses.ts';
import { filterBaggage } from './filter-baggage.ts';
import type { TracerHost } from '../interfaces/index.ts';
import { normalizeTraceFlags } from '../tracing/trace-flags.ts';

/**
 * Internal span operations available on an OTel span or a fake for testing.
 *
 * @internal
 */
interface SpanHandle {
  setAttribute(key: string, value: SpanAttributeValue): void;
  setAttributes(attributes: Record<string, SpanAttributeValue>): void;
  /** OTel's `Span.setStatus` takes a `{ code }` object, never a string. */
  setStatus(status: { readonly code: number }): void;
  recordException(error: Error): void;
  end(): void;
  /** OTel's own span context, whose `traceState` is an object. */
  spanContext?(): SpanContext & { readonly traceState?: { serialize(): string } };
  /**
   * OTel's `Span.updateName`, present when the wrapped span can be renamed.
   * A span without it keeps its start name.
   */
  updateName?(name: string): void;
}

/**
 * Maps framework `SpanKind` to the numeric `@opentelemetry/api` `SpanKind`
 * enum — `INTERNAL = 0, SERVER = 1, CLIENT = 2, PRODUCER = 3, CONSUMER = 4`
 * (`api/build/esm/trace/span_kind.d.ts`). These are the API values a span
 * carries in memory; the OTLP exporter adds one when it encodes the wire
 * `SPAN_KIND_*` enum. Using the wire numbering here (a previous revision did)
 * exported every server span as CLIENT and every consumer span as an
 * out-of-range kind.
 *
 * @internal
 */
const SPAN_KIND_MAP: Record<SpanKind, number> = {
  internal: 0,
  server: 1,
  client: 2,
  producer: 3,
  consumer: 4,
};

/**
 * Maps framework `SpanStatus` to the `@opentelemetry/api` `SpanStatusCode`
 * enum — `UNSET = 0, OK = 1, ERROR = 2`. OTel's `Span.setStatus` reads
 * `status.code` off an object; handing it the bare string (a previous
 * revision did) left every span's status `{}` — an error the exporter never
 * saw as one.
 *
 * @internal
 */
const SPAN_STATUS_CODE: Record<SpanStatus, number> = {
  unset: 0,
  ok: 1,
  error: 2,
};

/** A copy of the attributes, with the user and password of every address hidden. */
function maskAttributes<T>(attributes: Readonly<Record<string, T>>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(attributes).map(([key, value]) => [key, maskAttribute(value)]),
  );
}

/**
 * A span wrapper that translates framework types to OTel span calls.
 *
 * @internal
 */
class OtelSpan implements ISpan {
  readonly #span: SpanHandle;

  constructor(span: SpanHandle) {
    this.#span = span;
  }

  setAttribute(key: string, value: SpanAttributeValue): this {
    this.#span.setAttribute(key, maskAttribute(value));
    return this;
  }

  /**
   * Delegates to OTel's native batch `setAttributes` when available (E2 fix).
   */
  setAttributes(attributes: Readonly<Record<string, SpanAttributeValue>>): this {
    const masked = maskAttributes(attributes);
    if (typeof this.#span.setAttributes === 'function') {
      this.#span.setAttributes(masked);
    } else {
      // Fallback: loop individual setAttribute calls.
      for (const [key, value] of Object.entries(masked)) {
        this.#span.setAttribute(key, value);
      }
    }
    return this;
  }

  /**
   * Delegates to the wrapped OTel span's `updateName` when it has one (the
   * OTel API `Span.updateName`), and returns this span for chaining. A
   * wrapped span without the method keeps its start name — the rename is an
   * enhancement, never a requirement.
   */
  updateName(name: string): this {
    if (typeof this.#span.updateName === 'function') {
      this.#span.updateName(name);
    }
    return this;
  }

  setStatus(status: SpanStatus): void {
    this.#span.setStatus({ code: SPAN_STATUS_CODE[status] });
  }

  recordException(error: Error): void {
    try {
      this.#span.recordException(maskException(error));
    } catch {
      // An error whose fields cannot be read; the caller still gets that error.
    }
  }

  end(): void {
    this.#span.end();
  }

  spanContext(): SpanContext {
    if (typeof this.#span.spanContext === 'function') {
      const raw = this.#span.spanContext();
      const tracestate = raw.traceState?.serialize();
      return {
        traceId: String(raw.traceId ?? ''),
        spanId: String(raw.spanId ?? ''),
        traceFlags: normalizeTraceFlags(raw.traceFlags),
        ...(tracestate === undefined || tracestate === '' ? {} : { tracestate }),
      };
    }
    // Fallback: return empty strings (not truthy all-zeros) so the
    // middleware's falsy check in telemetry-middleware.ts skips injection.
    return { traceId: '', spanId: '', traceFlags: '' };
  }
}

/**
 * OTel-backed telemetry service.
 *
 * @internal
 */
export class TelemetryService implements ITelemetryService {
  readonly #tracerHost: TracerHost;
  readonly #deliveredAllowlist: ((key: string) => boolean) | undefined;
  /** @inheritdoc */
  readonly serviceName?: string;

  /**
   * @param tracerHost - The host seam this service drives
   * @param deliveredAllowlist - The plugin's compiled W3C baggage allowlist —
   *   the SAME function inbound HTTP filters with — applied to entries
   *   delivered out of band. Absent (baggage off), delivered baggage is not
   *   restored. Owned HERE, not by the host: a host from the application's
   *   `tracerProviderFactory` cannot see the plugin's options, and the filter
   *   must not depend on which host was built.
   * @param serviceName - The name the exported spans carry; omitted when the
   *   host is the application's own and no name was given
   */
  constructor(
    tracerHost: TracerHost,
    deliveredAllowlist?: (key: string) => boolean,
    serviceName?: string,
  ) {
    this.#tracerHost = tracerHost;
    this.#deliveredAllowlist = deliveredAllowlist;
    if (serviceName !== undefined) this.serviceName = serviceName;
  }

  async withSpan<T>(
    name: string,
    fn: (span: ISpan) => Promise<T>,
    options?: SpanOptions,
  ): Promise<T> {
    const startSpanOptions: {
      kind?: number;
      attributes?: Record<string, unknown>;
      parentContext?: TelemetryContext;
      links?: readonly TelemetryContext[];
      root?: boolean;
    } = {};
    if (options?.kind) {
      startSpanOptions.kind = SPAN_KIND_MAP[options.kind];
    }
    if (options?.attributes) {
      startSpanOptions.attributes = maskAttributes(options.attributes);
    }
    // Use parentContext directly from SpanOptions (F5: no bridge).
    if (options?.parentContext) {
      startSpanOptions.parentContext = options.parentContext;
    }
    // Span links ride the same seam: the host converts each context exactly as
    // it converts `parentContext`. Omitted when absent or empty so a caller
    // that never asked for links hands the host the options it always did.
    if (options?.links !== undefined && options.links.length > 0) {
      startSpanOptions.links = options.links;
    }
    // Omitted rather than assigned `false`, so a caller that never asked for a
    // root span hands the host exactly the options it always did.
    if (options?.root === true) {
      startSpanOptions.root = true;
    }
    const span = this.#tracerHost.startSpan(name, startSpanOptions) as SpanHandle;
    const heSpan = new OtelSpan(span);

    // An implicit child inherits the active span's baggage. An explicit
    // parent supplies its own entries, and an independent root starts empty.
    const parent = options?.parentContext;
    let baggage: Readonly<Record<string, string>> | undefined;
    if (options?.root !== true) {
      baggage = parent === undefined ? this.activeBaggage() : parent.baggage;
    }

    try {
      if (this.#tracerHost.activate) {
        return await this.#tracerHost.activate(
          span,
          () => fn(heSpan),
          baggage !== undefined && Object.keys(baggage).length > 0 ? baggage : undefined,
        );
      }
      return await fn(heSpan);
    } catch (error) {
      heSpan.setStatus('error');
      if (error instanceof Error) {
        heSpan.recordException(error);
      }
      throw error;
    } finally {
      heSpan.end();
    }
  }

  /**
   * Reports the active span's identifiers by asking the tracer host, which is
   * the only layer that can see the OTel context.
   *
   * Declared unconditionally while the HOST's member is optional, so this
   * returns `undefined` for a host that cannot see as well as for one that
   * sees nothing running. The distinction is preserved where it is actionable
   * — on `TracerHost` — and collapsed here, because a consumer holding an
   * `ITelemetryService` has the same thing to do in both cases: enrich nothing.
   *
   * @returns The active span's identifiers, or `undefined` when none is active
   * or the host cannot report one
   */
  activeSpanContext(): SpanContext | undefined {
    // Guarded because `ITelemetryService` documents this member as no-throw and
    // the host is an APPLICATION-SUPPLIED seam (`tracerProviderFactory` is a
    // public option), so without this the framework's own service violates its
    // own contract for a custom host — probed, not assumed. A host that cannot
    // answer collapses to `undefined`, the same answer as "nothing running",
    // because a caller has the same thing to do in both cases: enrich nothing.
    //
    // Nothing is reported: the only sink a telemetry service could reach is the
    // logger, which is this member's own principal caller, so reporting would
    // recurse through the failing read on every record.
    try {
      return this.#tracerHost.activeSpanContext?.();
    } catch {
      return undefined;
    }
  }

  /**
   * Reports the W3C baggage entries the active span carries — the request's
   * allowlisted entries, scoped by activation — by asking the tracer host.
   *
   * Declared unconditionally while the HOST's member is optional, for the same
   * reason {@linkcode TelemetryService.activeSpanContext} is: a consumer
   * holding an `ITelemetryService` enriches nothing in every failure case, so
   * the host-level distinction (cannot see vs. nothing carried) collapses to
   * `{}` here. No-throw by contract.
   *
   * @returns The active allowlisted baggage entries, or `{}` when none is
   * carried
   * @since 0.14.0
   */
  activeBaggage(): Readonly<Record<string, string>> {
    try {
      return this.#tracerHost.activeBaggage?.() ?? {};
    } catch {
      return {};
    }
  }

  /**
   * Filters delivered entries through the plugin's baggage allowlist — the
   * one shared gate every consumer hop (queue, Workers, outbox, broker) uses
   * and inbound HTTP filters with: the plugin compiles the allowlist once at
   * construction and hands the same compiled filter to this service and to
   * the middleware, so a key refused on HTTP is refused here too, whatever
   * host the application supplied. Unwired (baggage off), delivered baggage
   * is not restored, so the answer is `{}`.
   *
   * @param entries - The delivered baggage entries
   * @returns The accepted entries, or `{}` when baggage is off
   * @since 0.14.0
   */
  filterDeliveredBaggage(
    entries: Readonly<Record<string, string>>,
  ): Readonly<Record<string, string>> {
    return filterBaggage(this.#deliveredAllowlist, entries);
  }
}

/**
 * A no-op span that discards all calls.
 *
 * @internal
 */
class NoopSpan implements ISpan {
  setAttribute(_key: string, _value: SpanAttributeValue): this {
    return this;
  }

  setAttributes(_attributes: Readonly<Record<string, SpanAttributeValue>>): this {
    return this;
  }

  updateName(_name: string): this {
    return this;
  }

  setStatus(_status: SpanStatus): void {
    // no-op
  }

  recordException(_error: Error): void {
    // no-op
  }

  end(): void {
    // no-op
  }

  spanContext(): SpanContext {
    // Noop spans have no real context — return null-like values.
    return { traceId: '', spanId: '', traceFlags: '' };
  }
}

/** Shared singleton NoopSpan — E1 fix: allocate once, not per withSpan call. */
const NOOP_SPAN: NoopSpan = new NoopSpan();

/**
 * A telemetry service that does nothing — used when no exporter is configured.
 *
 * `withSpan` still runs the callback and returns its value, but all span
 * operations are no-ops.
 *
 * @since 0.2.0
 */
export class NoopTelemetryService implements ITelemetryService {
  /** @inheritdoc */
  readonly serviceName?: string;

  /** @param serviceName - The application's service name, when it has one */
  constructor(serviceName?: string) {
    if (serviceName !== undefined) this.serviceName = serviceName;
  }

  async withSpan<T>(
    _name: string,
    fn: (span: ISpan) => Promise<T>,
    _options?: SpanOptions,
  ): Promise<T> {
    try {
      return await fn(NOOP_SPAN);
    } finally {
      // F1 fix: NoopTelemetryService now owns span ending (exactly once).
      NOOP_SPAN.end();
    }
  }
}

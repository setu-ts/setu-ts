/**
 * Baggage tests: the middleware keeps only allowlisted entries, on the
 * request and on the active telemetry context, `copyToSpans` records them
 * as span attributes only through a redaction service, and the service filters
 * delivered entries through the ONE allowlist the plugin compiled.
 *
 * @module
 * @since 0.14.0
 */
import { describe, expect, it } from 'vitest';
import type {
  ISpan,
  ITelemetryService,
  NextFunction,
  SpanContext,
  TelemetryContext,
} from '@setu-ts/common';
import { BAGGAGE_HEADER, createRedactionService, TELEMETRY_CONTEXT_OPAQUE } from '@setu-ts/common';
import * as api from '@opentelemetry/api';
import { W3CBaggagePropagator } from '@opentelemetry/core';
import type { TracerHost } from '../../src/interfaces/index.ts';
import { TELEMETRY_BAGGAGE_STATE_KEY, TELEMETRY_SPAN_KEY } from '../../src/interfaces/index.ts';
import { parseBaggage, serializeBaggage, traceHeaders } from '@setu-ts/common';
import { telemetryMiddleware } from '../../src/middleware/telemetry-middleware.ts';
import { TelemetryPlugin } from '../../src/plugin/telemetry-plugin.ts';
import { TelemetryService } from '../../src/services/telemetry-service.ts';

/** A span context the fake host reports for every span. */
const SPAN_CONTEXT: SpanContext = {
  traceId: 'a'.repeat(32),
  spanId: 'b'.repeat(16),
  traceFlags: '01',
};

/**
 * A TracerHost double that scopes baggage the way the real one does for a
 * single async chain: `activate` installs the entries for the callback's
 * duration and restores whatever was active before, and `activeBaggage` reads
 * what is installed. Sequential tests only — enough to hold the contract the
 * service and middleware actually exercise.
 */
function createScopingFakeHost(): TracerHost {
  let installed: Readonly<Record<string, string>> = {};
  const saved: Readonly<Record<string, string>>[] = [];
  return {
    startSpan(_name: string) {
      return {
        setAttribute: () => ({}),
        setStatus: () => {},
        recordException: () => {},
        end: () => {},
        spanContext: () => SPAN_CONTEXT,
      };
    },
    activate<T>(
      _span: unknown,
      fn: () => Promise<T>,
      baggage?: Readonly<Record<string, string>>,
    ): Promise<T> {
      saved.push(installed);
      if (baggage !== undefined && Object.keys(baggage).length > 0) installed = baggage;
      return fn().finally(() => {
        installed = saved.pop()!;
      });
    },
    activeBaggage() {
      return installed;
    },
    extractContext(headers: Headers): TelemetryContext {
      const match = headers
        .get('traceparent')
        ?.match(/^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/);
      if (!match) return { _opaque: TELEMETRY_CONTEXT_OPAQUE };
      return {
        _opaque: TELEMETRY_CONTEXT_OPAQUE,
        traceId: match[1],
        spanId: match[2],
        traceFlags: match[3],
      };
    },
    injectContext() {
      return {};
    },
    shutdown: async () => {},
    forceFlush: async () => {},
  };
}

interface MiddlewareHarness {
  readonly recordedSpans: Array<{ name: string; attributes: Record<string, unknown> }>;
  readonly capturedParentContexts: Array<TelemetryContext | undefined>;
  readonly activeBaggageDuringRequest: Array<Readonly<Record<string, string>>>;
  readonly state: Map<string, unknown>;
  run(headers: Record<string, string>): Promise<void>;
}

/** Builds the middleware over a real TelemetryService and the scoping fake. */
function harness(
  allowlist: ((key: string) => boolean) | undefined,
  copyToSpans = false,
  redaction?: ReturnType<typeof createRedactionService>,
): MiddlewareHarness & { service: TelemetryService; host: TracerHost } {
  const host = createScopingFakeHost();
  const service = new TelemetryService(host);
  const recordedSpans: Array<{ name: string; attributes: Record<string, unknown> }> = [];
  const capturedParentContexts: Array<TelemetryContext | undefined> = [];
  const activeBaggageDuringRequest: Array<Readonly<Record<string, string>>> = [];
  const middleware = telemetryMiddleware(
    {
      async withSpan<T>(
        name: string,
        fn: (span: ISpan) => Promise<T>,
        options?: { parentContext?: TelemetryContext },
      ): Promise<T> {
        capturedParentContexts.push(options?.parentContext);
        const attributes: Record<string, unknown> = {};
        const span: ISpan = {
          setAttribute(key, value) {
            attributes[key] = value;
            return span;
          },
          setAttributes(attrs) {
            for (const [k, v] of Object.entries(attrs)) attributes[k] = v;
            return span;
          },
          setStatus: () => {},
          recordException: () => {},
          end: () => {},
          spanContext: () => SPAN_CONTEXT,
        };
        recordedSpans.push({ name, attributes });
        // The REAL service's activation contract, exercised by hand: the
        // parent context's baggage scopes the callback. The active read is
        // taken INSIDE the activation, as an outbound site would. The scoping
        // fake always defines `activate`, so the optional member is present.
        return await host.activate!(
          span,
          () => {
            activeBaggageDuringRequest.push(service.activeBaggage());
            return fn(span);
          },
          options?.parentContext?.baggage,
        );
      },
      activeSpanContext: () => SPAN_CONTEXT,
    } as unknown as ITelemetryService,
    host,
    'omit',
    redaction,
    allowlist,
    copyToSpans,
  );
  const state = new Map<string, unknown>();
  return {
    service,
    host,
    recordedSpans,
    capturedParentContexts,
    activeBaggageDuringRequest,
    state,
    async run(headers: Record<string, string>): Promise<void> {
      const next: NextFunction = async () => {};
      await middleware(
        {
          request: {
            method: 'GET',
            url: 'http://localhost/orders',
            headers: new Headers(headers),
          },
          response: {
            snapshot: () => ({ status: 200, headers: new Headers(), body: null }),
            header: () => {},
          },
          state,
          route: undefined,
        } as never,
        next,
      );
    },
  };
}

const ALLOWED: Readonly<Record<string, string>> = { 'tenant.id': 't-1', 'session.ref': 'abc' };

describe('baggage middleware', () => {
  it('is off by default: the header is never read and nothing is kept', async () => {
    const h = harness(undefined);
    await h.run({ [BAGGAGE_HEADER]: 'tenant.id=t-1' });
    expect(h.state.has(TELEMETRY_BAGGAGE_STATE_KEY)).toBe(false);
    // The request span was still created — only baggage processing is off.
    expect(h.state.has(TELEMETRY_SPAN_KEY)).toBe(true);
    expect(h.host.activeBaggage?.()).toEqual({});
  });

  it('keeps allowed entries on the request and on the active telemetry context', async () => {
    const h = harness((key) => key === 'tenant.id' || key === 'session.ref');
    await h.run({ [BAGGAGE_HEADER]: 'tenant.id=t-1,session.ref=abc' });
    expect(h.state.get(TELEMETRY_BAGGAGE_STATE_KEY)).toEqual(ALLOWED);
    // The extracted parent context carried the accepted entries, which the
    // service forwarded into activation — the read the outbound sites make.
    expect(h.capturedParentContexts[0]?.baggage).toEqual(ALLOWED);
    // During the request the allowed entries were the active baggage — the
    // exact read the outbound sites make.
    expect(h.activeBaggageDuringRequest[0]).toEqual(ALLOWED);
    // When the request ends, the scoping is restored: nothing leaks.
    expect(h.service.activeBaggage()).toEqual({});
  });

  it('drops disallowed entries before anything is kept or recorded', async () => {
    const h = harness((key) => key === 'tenant.id');
    await h.run({
      [BAGGAGE_HEADER]: 'tenant.id=t-1,user.email=zoe%40example.com,role=admin',
    });
    // The request state holds ONLY the allowed key; the hostile values are gone.
    expect(h.state.get(TELEMETRY_BAGGAGE_STATE_KEY)).toEqual({ 'tenant.id': 't-1' });
    expect(h.capturedParentContexts[0]?.baggage).toEqual({ 'tenant.id': 't-1' });
    // A malformed member never throws the request.
    await expect(
      h.run({ [BAGGAGE_HEADER]: 'tenant.id=t-2,member-without-equals,k=%zz' }),
    ).resolves.toBeUndefined();
    expect(h.state.get(TELEMETRY_BAGGAGE_STATE_KEY)).toEqual({ 'tenant.id': 't-2' });
  });

  it('writes only allowed entries outbound, through the active telemetry context', async () => {
    const host = createScopingFakeHost();
    const service = new TelemetryService(host);
    const parent: TelemetryContext = { _opaque: TELEMETRY_CONTEXT_OPAQUE, baggage: ALLOWED };
    await service.withSpan(
      'op',
      async () => {
        expect(service.activeBaggage()).toEqual(ALLOWED);
        // A nested span inherits the scoping: this is what a broker site sees.
        await service.withSpan(
          'nested',
          () => {
            expect(service.activeBaggage()).toEqual(ALLOWED);
            return Promise.resolve();
          },
          { parentContext: parent },
        );
      },
      { parentContext: parent },
    );
    expect(service.activeBaggage()).toEqual({});
  });

  it('a throwing predicate fails closed on HTTP, as on every consumer path', async () => {
    const throwing = (): boolean => {
      throw new Error('predicate bug');
    };
    const h = harness(throwing);
    await expect(h.run({ [BAGGAGE_HEADER]: 'tenant.id=t-1' })).resolves.toBeUndefined();
    expect(h.state.get(TELEMETRY_BAGGAGE_STATE_KEY)).toEqual({});
    expect(h.capturedParentContexts[0]?.baggage).toBeUndefined();
    const service = new TelemetryService(createScopingFakeHost(), throwing);
    expect(service.filterDeliveredBaggage({ 'tenant.id': 't-1' })).toEqual({});
  });

  it('copyToSpans records allowed entries through the redaction seam', async () => {
    const redaction = createRedactionService({ fields: { 'session.ref': 'secret' } });
    const h = harness((key) => key === 'tenant.id' || key === 'session.ref', true, redaction);
    await h.run({ [BAGGAGE_HEADER]: 'tenant.id=t-1,session.ref=abc' });
    const attributes = h.recordedSpans[0]?.attributes ?? {};
    expect(attributes['tenant.id']).toBe('t-1');
    // The classified value reaches the span only through the redaction seam.
    expect(attributes['session.ref']).toBe('[Redacted]');
  });

  it('copyToSpans with no redaction policy records no baggage attribute', async () => {
    const h = harness((key) => key === 'tenant.id', true);
    await h.run({ [BAGGAGE_HEADER]: 'tenant.id=t-1' });
    expect(h.recordedSpans[0]?.attributes).not.toHaveProperty('tenant.id');
  });

  it('the service filters delivered entries through its OWN compiled allowlist, no-throw', () => {
    // The allowlist the plugin compiled — the SAME function inbound HTTP
    // filters with — belongs to the service, not the host: a host from the
    // application's `tracerProviderFactory` has no say in it.
    const allowlisted = new TelemetryService(createScopingFakeHost(), (key) => key === 'tenant.id');
    expect(
      allowlisted.filterDeliveredBaggage({ 'tenant.id': 't-1', 'user.email': 'x@y.z' }),
    ).toEqual({ 'tenant.id': 't-1' });
    // Baggage off (no allowlist wired): `{}` — delivered baggage is not
    // restored, whatever the host does.
    const bare = new TelemetryService(createScopingFakeHost());
    expect(bare.filterDeliveredBaggage({ 'tenant.id': 't-1' })).toEqual({});
    // A predicate option is application code: a THROWING predicate fails
    // closed to `{}` (no-throw by contract).
    const throwing = new TelemetryService(createScopingFakeHost(), () => {
      throw new Error('telemetry broke');
    });
    expect(throwing.filterDeliveredBaggage({ 'tenant.id': 't-1' })).toEqual({});
  });

  it('a baggage option naming no allowlist refuses at construction', () => {
    expect(() => TelemetryPlugin({ baggage: { copyToSpans: true } as never })).toThrowError(
      /baggage\.keys/,
    );
  });
});

describe('W3CBaggagePropagator interop', () => {
  // The real @opentelemetry/core propagator: a header it WROTE parses through
  // the codec, and a header the codec WRITES parses through the propagator.
  const propagator = new W3CBaggagePropagator();
  const getter = api.defaultTextMapGetter;
  const setter = api.defaultTextMapSetter;

  it('a propagator-written header parses through the codec', () => {
    const baggage = api.propagation.createBaggage({
      'tenant.id': { value: 't-1' },
      'user.email': { value: 'x@y.z' },
      'with-prop': { value: 'v', metadata: api.baggageEntryMetadataFromString('meta') },
    } as never);
    const carrier: Record<string, string> = {};
    propagator.inject(api.propagation.setBaggage(api.context.active(), baggage), carrier, setter);
    const header = carrier[BAGGAGE_HEADER];
    // The real writer uses `=`, percent-encodes values, and carries the
    // baggage-entry metadata as a `;prop` member property.
    expect(header).toContain('tenant.id=t-1');
    expect(header).toContain('user.email=x%40y.z');
    expect(header).toContain('with-prop=v;meta');
    expect(parseBaggage(header)).toEqual({
      'tenant.id': 't-1',
      'with-prop': 'v',
      'user.email': 'x@y.z',
    });
  });

  it('a codec-written header parses through the propagator', () => {
    const header = serializeBaggage({ 'tenant.id': 't-1', 'user.email': 'x@y.z' });
    const carrier = { [BAGGAGE_HEADER]: header };
    const ctx = propagator.extract(api.context.active(), carrier, getter);
    const baggage = api.propagation.getBaggage(ctx);
    expect(baggage?.getAllEntries()).toEqual([
      ['tenant.id', { value: 't-1', metadata: undefined }],
      ['user.email', { value: 'x@y.z', metadata: undefined }],
    ]);
  });

  it('the full codec round-trip keeps propagator-written entries', () => {
    const carrier = { [BAGGAGE_HEADER]: 'tenant.id=t-1,user.email=x@y.z;trace=true,qux' };
    const ours = parseBaggage(carrier[BAGGAGE_HEADER]);
    // Properties dropped (`trace=true`); the bare key `qux` is DROPPED — the
    // W3C grammar requires `key=value`.
    expect(ours).toEqual({ 'tenant.id': 't-1', 'user.email': 'x@y.z' });
    // The real propagator's reader agrees: it drops the bare key from the
    // SAME header, so a W3C-strict peer sees the entries we kept.
    const theirs = propagator.extract(api.context.active(), carrier, getter);
    expect(
      api.propagation
        .getBaggage(theirs)
        ?.getAllEntries()
        .map(([k, e]) => [k, e.value]),
    ).toEqual([
      ['tenant.id', 't-1'],
      ['user.email', 'x@y.z'],
    ]);
    const written = traceHeaders(
      { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: '01' },
      ours,
    )[BAGGAGE_HEADER];
    const ctx = propagator.extract(api.context.active(), { [BAGGAGE_HEADER]: written! }, getter);
    const entries = api.propagation
      .getBaggage(ctx)
      ?.getAllEntries()
      .map(([k, e]) => [k, e.value]);
    expect(entries).toEqual([
      ['tenant.id', 't-1'],
      ['user.email', 'x@y.z'],
    ]);
  });

  it('a non-token key is refused on write; both parsers read `k=eq=y` as key `k`', () => {
    // This codec never writes a member whose key is outside the token
    // charset: the member is dropped instead of written as `k=eq=y` — the
    // wire shape every parser reads as key `k`, value `eq=y`, which is NOT
    // the entry the caller handed over.
    expect(serializeBaggage({ 'k=eq': 'y', ok: 'v' })).toBe('ok=v');
    // The corrupted shape the refusal prevents, read by BOTH parsers:
    const corrupted = { [BAGGAGE_HEADER]: 'k=eq=y' };
    expect(parseBaggage(corrupted[BAGGAGE_HEADER])).toEqual({ k: 'eq=y' });
    const ctx = propagator.extract(api.context.active(), corrupted, getter);
    expect(
      api.propagation
        .getBaggage(ctx)
        ?.getAllEntries()
        .map(([k, e]) => [k, e.value]),
    ).toEqual([['k', 'eq=y']]);
  });
});

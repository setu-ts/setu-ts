/**
 * The exemplar store: the latest SAMPLED trace and span id per
 * series — per bucket for histograms — recorded on observation and read by the
 * OpenMetrics renderer.
 *
 * The telemetry capability is resolved LAZILY and re-checked on every
 * observation until it is found: an observation made before the telemetry
 * plugin registers must not fix "no telemetry" forever. Once the capability is
 * found it is kept, so later observations cost no registry lookup. Each
 * observation reads `activeSpanContext()` FRESH — two spans, two observations,
 * two distinct exemplars. An exemplar is kept only when the active span is
 * sampled (`traceFlags & 1`).
 *
 * @module
 * @since 0.14.0
 */

import type { ITelemetryService, SpanContext } from '@setu-ts/common';

/** One recorded exemplar: the span that observed the sample, and the sample. */
export interface Exemplar {
  /** Lowercase 32-hex-digit trace id of the sampled active span. */
  readonly traceId: string;
  /** Lowercase 16-hex-digit span id of the sampled active span. */
  readonly spanId: string;
  /** The observed value. */
  readonly value: number;
}

/**
 * What the metric instruments call on observation, and what the OpenMetrics
 * renderer reads back. Satisfied by {@linkcode ExemplarStore}.
 *
 * @since 0.14.1
 */
export interface ExemplarLookup {
  /** Records the latest exemplar of a counter series. */
  counter(name: string, seriesKey: string, value: number): void;
  /** Records the latest exemplar of one histogram bucket of a series. */
  histogram(name: string, seriesKey: string, bound: number, value: number): void;
  /**
   * Runs `record` with `context` as the span every observation in it belongs
   * to, in place of the active one. For a caller that observes after the span
   * has ended. `record` is synchronous, so no other observation sees it.
   */
  withContext(context: SpanContext, record: () => void): void;
  /** The latest exemplar of a counter series, for rendering. */
  counterFor(name: string, seriesKey: string): Exemplar | undefined;
  /** The latest exemplar of one histogram bucket, for rendering. */
  histogramFor(name: string, seriesKey: string, bound: number): Exemplar | undefined;
}

/**
 * The store the metrics service builds when the `exemplars` option is on.
 *
 * @since 0.14.1
 */
export class ExemplarStore implements ExemplarLookup {
  readonly #counter = new Map<string, Exemplar>();
  readonly #histogram = new Map<string, Map<number, Exemplar>>();
  readonly #resolveService: () => ITelemetryService | undefined;
  #service: ITelemetryService | undefined;
  /** The span the running {@linkcode withContext} call names. */
  #context: SpanContext | undefined;

  /**
   * Creates the store.
   *
   * @param resolveService - Finds the telemetry capability; called on every
   *   observation until it answers, then never again (the found service is
   *   kept, so the registry is not consulted per observation)
   */
  constructor(resolveService: () => ITelemetryService | undefined) {
    this.#resolveService = resolveService;
  }

  /**
   * The telemetry capability: resolved on the first observation, re-checked on
   * every later one until it answers.
   */
  #capability(): ITelemetryService | undefined {
    if (this.#service !== undefined) return this.#service;
    this.#service = this.#resolveService();
    return this.#service;
  }

  /** @inheritdoc */
  withContext(context: SpanContext, record: () => void): void {
    this.#context = context;
    try {
      record();
    } finally {
      this.#context = undefined;
    }
  }

  /** The sampled span context of the CURRENT observation. */
  #sampled(): SpanContext | undefined {
    const active = this.#context ?? this.#capability()?.activeSpanContext?.();
    if (active === undefined) return undefined;
    const flags = Number.parseInt(active.traceFlags, 16);
    return Number.isNaN(flags) || (flags & 1) === 0 ? undefined : active;
  }

  /** @inheritdoc */
  counter(name: string, seriesKey: string, value: number): void {
    const active = this.#sampled();
    if (active === undefined) return;
    this.#counter.set(exemplarKey(name, seriesKey), {
      traceId: active.traceId,
      spanId: active.spanId,
      value,
    });
  }

  /** @inheritdoc */
  histogram(name: string, seriesKey: string, bound: number, value: number): void {
    const active = this.#sampled();
    if (active === undefined) return;
    let perBucket = this.#histogram.get(exemplarKey(name, seriesKey));
    if (perBucket === undefined) {
      perBucket = new Map();
      this.#histogram.set(exemplarKey(name, seriesKey), perBucket);
    }
    perBucket.set(bound, {
      traceId: active.traceId,
      spanId: active.spanId,
      value,
    });
  }

  /** @inheritdoc */
  counterFor(name: string, seriesKey: string): Exemplar | undefined {
    return this.#counter.get(exemplarKey(name, seriesKey));
  }

  /** @inheritdoc */
  histogramFor(name: string, seriesKey: string, bound: number): Exemplar | undefined {
    return this.#histogram.get(exemplarKey(name, seriesKey))?.get(bound);
  }
}

/** Identifies an instrument and its label set without delimiter collisions. */
function exemplarKey(name: string, seriesKey: string): string {
  return `${name.length}:${name}${seriesKey}`;
}

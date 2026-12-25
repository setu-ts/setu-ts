/**
 * HTTP metrics collector and middleware.
 *
 * @module
 */
import type {
  ICounter,
  IErrorResponder,
  IGauge,
  IHistogram,
  IRequestContext,
  IRuntimeServices,
  ISpan,
  MetricOptions,
  NextFunction,
  PathPattern,
} from '@setu-ts/common';
import {
  createPathMatcher,
  ERROR_RESPONDER_STATE_KEY,
  fallbackErrorStatus,
  TELEMETRY_SPAN_KEY,
} from '@setu-ts/common';
import type { MetricsService } from '../services/metrics-service.ts';

/** Case-sensitive known HTTP methods; keep traffic from creating arbitrary series. */
const KNOWN_HTTP_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'DELETE',
  'CONNECT',
  'OPTIONS',
  'TRACE',
  'PATCH',
]);

/** Maps unknown methods to the OpenTelemetry HTTP semantic-convention label. */
function methodLabel(method: string): string {
  return KNOWN_HTTP_METHODS.has(method) ? method : '_OTHER';
}

/**
 * Priority constant for metrics middleware (outermost, just inside error-handler).
 */
export const MIDDLEWARE_PRIORITY = {
  METRICS: 20,
} as const;

/**
 * Built-in HTTP metric names.
 */
export const HTTP_METRICS = {
  DURATION: 'http_request_duration_seconds',
  REQUESTS: 'http_requests_total',
  ERRORS: 'http_request_errors_total',
  ACTIVE: 'http_active_requests',
} as const;

/**
 * Paths excluded from HTTP metrics by default, when the plugin is given no
 * explicit {@linkcode MetricsPluginOptions.excludePaths}: the health plugin's
 * probe routes. Literals because §2.2 forbids `metrics-plugin` importing
 * `health-plugin`; an application that moved its probes passes them here.
 */
export const DEFAULT_EXCLUDED_PATHS: readonly PathPattern[] = ['/health', '/live', '/ready'];

/**
 * HTTP metrics collector — registers and tracks HTTP request metrics.
 */
export class HttpCollector {
  readonly #metricsService: MetricsService;
  readonly #runtime: IRuntimeServices;
  readonly #isExcluded: (path: string) => boolean;

  // Metric instances
  #durationHistogram?: IHistogram;
  #requestsCounter?: ICounter;
  #errorsCounter?: ICounter;
  #activeGauge?: IGauge;

  readonly #durationOptions: MetricOptions;
  readonly #requestsOptions: MetricOptions;
  readonly #errorsOptions: MetricOptions;
  readonly #activeOptions: MetricOptions;

  /**
   * Creates the HTTP collector.
   *
   * @param metricsService - The metrics service
   * @param runtime - The runtime services
   * @param options - Collector options
   */
  /**
   * @param metricsService - The metrics service the instruments register into
   * @param runtime - Runtime services (monotonic `hrtime`)
   * @param durationBuckets - Upper bounds for the duration histogram; the
   *   plugin passes its `defaultBuckets` here so that option governs the
   *   built-in HTTP histogram (plan §4.1).
   */
  constructor(
    metricsService: MetricsService,
    runtime: IRuntimeServices,
    durationBuckets: readonly number[],
    excludedPaths?: readonly PathPattern[],
  ) {
    this.#metricsService = metricsService;
    this.#runtime = runtime;
    // Partitioned once at construction — for the all-string lists this option
    // is given in practice the per-request cost is the same `Set.has` lookup
    // the collector performed inline before M90a.
    this.#isExcluded = createPathMatcher(excludedPaths ?? []);

    // HTTP series are labelled by method + status ONLY — never by path
    // (unbounded cardinality). These labels are fixed, not configurable.
    const labels: readonly string[] = ['method', 'status'];

    this.#durationOptions = {
      help: 'HTTP request duration in seconds',
      labels,
      buckets: durationBuckets,
    };
    this.#requestsOptions = { help: 'Total HTTP requests', labels };
    this.#errorsOptions = { help: 'Total HTTP request errors (5xx)', labels };
    this.#activeOptions = { help: 'Active HTTP requests' };
  }

  /**
   * Registers the HTTP metrics.
   */
  register(): void {
    this.#durationHistogram = this.#metricsService.histogram(
      HTTP_METRICS.DURATION,
      this.#durationOptions,
    );
    this.#requestsCounter = this.#metricsService.counter(
      HTTP_METRICS.REQUESTS,
      this.#requestsOptions,
    );
    this.#errorsCounter = this.#metricsService.counter(HTTP_METRICS.ERRORS, this.#errorsOptions);
    this.#activeGauge = this.#metricsService.gauge(HTTP_METRICS.ACTIVE, this.#activeOptions);
  }

  /**
   * Creates the metrics middleware.
   *
   * This middleware:
   * - Wraps the request in try/catch/finally
   * - Increments active requests gauge before next()
   * - Records duration and request count in finally
   * - Records errors in catch and rethrows
   *
   * @param ctx - The request context
   * @param next - The next handler
   */
  async middleware(ctx: IRequestContext, next: NextFunction): Promise<void> {
    // X10-7: skip our own scrape and the health probes BEFORE any instrument
    // is touched, so an excluded request never perturbs even
    // `http_active_requests` and `/metrics` does not count its own scrapes.
    if (this.#isExcluded(ctx.request.path)) {
      await next();
      return;
    }

    const start = this.#runtime.hrtime();
    let errorOccurred = false;

    // Increment active requests
    this.#activeGauge?.inc(1);

    try {
      await next();
    } catch (error) {
      errorOccurred = true;
      // The status the request is actually served with: the error responder's
      // prediction under errorHandler, else the kernel's fallback rule (M131b).
      const responder = ctx.state.get(ERROR_RESPONDER_STATE_KEY) as IErrorResponder | undefined;
      const code = responder?.statusFor?.(error) ?? fallbackErrorStatus(error);
      this.#record(ctx, start, code);

      // Rethrow to preserve error handling
      throw error;
    } finally {
      // Always record duration and request count for non-error paths
      if (!errorOccurred) {
        // Decrement active requests
        this.#activeGauge?.dec(1);

        // `snapshot().status` is a non-optional number (IResponse contract).
        this.#record(ctx, start, ctx.response.snapshot().status);
      } else {
        // Decrement active requests even on error
        this.#activeGauge?.dec(1);
      }
    }
  }
  /** Records one finished request, with its own span as the exemplar. */
  #record(ctx: IRequestContext, start: number, code: number): void {
    const labels = { method: methodLabel(ctx.request.method), status: String(code) };
    const duration = (this.#runtime.hrtime() - start) / 1000;
    const record = (): void => {
      this.#durationHistogram?.observe(duration, labels);
      this.#requestsCounter?.inc(1, labels);
      if (code >= 500) this.#errorsCounter?.inc(1, labels);
    };
    // The telemetry middleware runs inside this one, so its span has ended and
    // nothing is active any more: the span it left on the request is read.
    const exemplars = this.#metricsService.exemplars;
    const span = exemplars && (ctx.state.get(TELEMETRY_SPAN_KEY) as ISpan | undefined);
    if (exemplars === undefined || span === undefined) {
      record();
    } else {
      exemplars.withContext(span.spanContext(), record);
    }
  }
}

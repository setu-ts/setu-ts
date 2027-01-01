/**
 * HTTP metrics collector and middleware.
 *
 * @module
 */
import type {
  ICounter,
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
  onResponseEnd,
  servedStatusOf,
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

/** The `route` of every request that reached no route; a real one starts with `/`. */
const UNMATCHED_ROUTE = 'unmatched';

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
  readonly #routeLabel: boolean;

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
   * @param metricsService - The metrics service the instruments register into
   * @param runtime - Runtime services (monotonic `hrtime`)
   * @param durationBuckets - Upper bounds for the duration histogram; the
   *   plugin passes its `defaultBuckets` here so that option governs the
   *   built-in HTTP histogram (plan §4.1).
   * @param excludedPaths - Paths no instrument is touched for
   * @param routeLabel - Whether the series carry the route's pattern
   */
  constructor(
    metricsService: MetricsService,
    runtime: IRuntimeServices,
    durationBuckets: readonly number[],
    excludedPaths?: readonly PathPattern[],
    routeLabel: boolean = true,
  ) {
    this.#routeLabel = routeLabel;
    this.#metricsService = metricsService;
    this.#runtime = runtime;
    // Partitioned once at construction — for the all-string lists this option
    // is given in practice the per-request cost is the same `Set.has` lookup
    // the collector performed inline before M90a.
    this.#isExcluded = createPathMatcher(excludedPaths ?? []);

    // The route is the pattern, such as `/users/:id`, never the path: a series
    // for every id would have no limit.
    const labels: readonly string[] = routeLabel
      ? ['method', 'status', 'route']
      : ['method', 'status'];

    this.#durationOptions = {
      help: 'HTTP request duration in seconds',
      labels,
      buckets: durationBuckets,
    };
    this.#requestsOptions = { help: 'Total HTTP requests', labels };
    this.#errorsOptions = {
      help: 'Total HTTP request errors (5xx, or a streamed body that broke through no fault of the client)',
      labels,
    };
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
   * - Increments active requests gauge before next()
   * - Records duration, count and errors when the answer is finished: for a
   *   streamed one, when its body ends
   * - Records a thrown error and rethrows it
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

    this.#activeGauge?.inc(1);
    try {
      await next();
    } catch (error) {
      // The status the request is actually served with: the one shared rule
      // (`servedStatusOf`), the error responder's prediction under errorHandler,
      // the kernel's fallback rule, a client that left, or the 500 of a request
      // nothing answered.
      const code = servedStatusOf(ctx, { error });
      this.#finish(ctx, start, code, code >= 500);
      throw error;
    }
    const code = servedStatusOf(ctx);
    // A streamed answer is finished when its body ends. One that broke half
    // way keeps the status that was sent, and counts as an error unless the
    // client caused it, such as one that reads too slowly.
    const streamed = onResponseEnd(ctx.response, (end, error) =>
      this.#finish(
        ctx,
        start,
        code,
        code >= 500 || (end === 'failed' && servedStatusOf(ctx, { error }) >= 500),
      ),
    );
    if (!streamed) this.#finish(ctx, start, code, code >= 500);
  }

  /** Records one finished request, with its own span as the exemplar. */
  #finish(ctx: IRequestContext, start: number, code: number, failed: boolean): void {
    this.#activeGauge?.dec(1);
    const labels: Record<string, string> = {
      method: methodLabel(ctx.request.method),
      status: String(code),
      ...(this.#routeLabel ? { route: ctx.route ?? UNMATCHED_ROUTE } : {}),
    };
    const duration = (this.#runtime.hrtime() - start) / 1000;
    const record = (): void => {
      this.#durationHistogram?.observe(duration, labels);
      this.#requestsCounter?.inc(1, labels);
      if (failed) this.#errorsCounter?.inc(1, labels);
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

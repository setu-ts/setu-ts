/**
 * HTTP probe indicator.
 *
 * @module
 */
import type { HealthCheckResult, IHealthIndicator } from '@setu-ts/common';
import { checks } from '../options.ts';

/**
 * Options for creating an HTTP probe indicator.
 *
 * @since 0.2.0
 */
export interface HttpIndicatorOptions {
  /**
   * The URL to probe. Must be non-empty text with clean edges.
   */
  readonly url: string;

  /**
   * Timeout in milliseconds for the request.
   *
   * Must be a whole number from 1 to 2147483647. Defaults to `5000`
   * (5 seconds).
   */
  readonly timeoutMs?: number;

  /**
   * Injectable fetcher for testing. Called without a receiver.
   *
   * Defaults to `globalThis.fetch`, read when the indicator is created.
   */
  readonly fetcher?: typeof fetch;
}

/**
 * Creates an HTTP probe indicator.
 *
 * This indicator performs an HTTP GET request to the specified URL and
 * reports 'up' if the response status is 2xx or 3xx, 'down' otherwise. The
 * request is aborted after `timeoutMs` via the web-standard
 * {@linkcode AbortSignal.timeout}, so the indicator needs no runtime services
 * and can be constructed at app-registration time. Per-indicator latency is
 * measured by the health service, not here.
 *
 * The `fetcher` option allows injecting a custom fetch implementation
 * for testing purposes.
 *
 * @param name - Indicator name; must be non-empty text with clean edges
 * @param options - Configuration options
 * @returns An indicator that probes an HTTP endpoint
 * @throws {TypeError} If `name`, `url`, `timeoutMs` or `fetcher` has the wrong type
 * @throws {RangeError} If `timeoutMs` is outside its range
 *
 * @example
 * ```typescript
 * const indicator = createHttpIndicator('external-api', {
 *   url: 'https://api.example.com/health',
 *   timeoutMs: 3000,
 * });
 * app.register(HealthPlugin({
 *   indicators: [indicator],
 * }));
 * ```
 *
 * @since 0.2.0
 */
export function createHttpIndicator(name: string, options: HttpIndicatorOptions): IHealthIndicator {
  const checkedName = checks.required.text('name', name);
  const supplied = checks.object('options', options);
  const url = checks.required.text('url', supplied?.url);
  const timeoutMs = checks.timerMs('timeoutMs', supplied?.timeoutMs, { zero: false }) ?? 5000;
  const suppliedFetcher = checks.func('fetcher', supplied?.fetcher);
  const fetcher =
    suppliedFetcher === undefined ? globalThis.fetch : suppliedFetcher.bind(undefined);

  return {
    name: checkedName,
    async check(): Promise<HealthCheckResult> {
      try {
        const response = await fetcher(url, {
          signal: AbortSignal.timeout(timeoutMs),
          method: 'GET',
        });

        // 2xx and 3xx are considered up
        if (response.status >= 200 && response.status < 400) {
          return {
            status: 'up',
            data: { statusCode: response.status },
          };
        }

        // Any other status is down
        return {
          status: 'down',
          data: {
            statusCode: response.status,
            error: `Unexpected status code: ${response.status}`,
          },
        };
      } catch (error) {
        // AbortSignal.timeout aborts with a TimeoutError; a caller-supplied
        // signal or fake may surface an AbortError — treat both as a timeout.
        if (
          error instanceof DOMException &&
          (error.name === 'TimeoutError' || error.name === 'AbortError')
        ) {
          return { status: 'down', data: { error: 'timeout' } };
        }

        const errorMessage = error instanceof Error ? error.message : String(error);
        return { status: 'down', data: { error: errorMessage } };
      }
    },
  };
}

/**
 * Reports the outages of the OTLP metrics export. The SDK hands a failure to a
 * diagnostics channel nothing listens to, so without this a collector that is
 * down goes unnoticed.
 *
 * @module
 * @since 0.15.0
 */

import type { ILogger, IRuntimeServices } from '@setu-ts/common';
import { serializeError } from '@setu-ts/common';

/** How long no export may fail before a success counts as recovery. */
const RECOVERY_MS = 60_000;

/** The result an exporter reports; `code` 0 is success. @internal */
export interface ExportOutcome {
  readonly code: number;
  readonly error?: unknown;
}

/** The part of a metric exporter this file replaces. @internal */
export interface ExportsMetrics {
  export(metrics: unknown, done: (result: ExportOutcome) => void): void;
}

/** What reporting needs from the application. @internal */
export interface PushReportEnvironment {
  readonly runtime: Pick<IRuntimeServices, 'hrtime'>;
  /** Read at each report, so a logger registered later is still found. */
  readonly logger: () => ILogger | undefined;
}

/**
 * The class and code of an export failure. Never its message: an HTTP client
 * may quote a header value in it, and the headers carry the credential.
 */
function faultFields(error: unknown): Record<string, unknown> {
  if (error === undefined) return {};
  const { name, classifiers, cause } = serializeError(error);
  const code = classifiers?.code ?? cause?.classifiers?.code;
  return { error: name, ...(code === undefined ? {} : { code }) };
}

/**
 * Makes an exporter report its outages: one `warn` at the first failure and
 * one `info` once an export succeeds and none has failed for 60 seconds.
 *
 * @param exporter - The exporter, whose `export` is replaced in place; every
 *   other member, the aggregation selectors included, stays its own
 * @param endpoint - The collector URL; only its origin is logged
 * @param environment - The clock and the logger
 * @internal
 */
export function reportPushes(
  exporter: ExportsMetrics,
  endpoint: string,
  environment: PushReportEnvironment,
): void {
  const { runtime, logger } = environment;
  const fields = { endpoint: new URL(endpoint).origin };
  let failedAt: number | undefined;
  const send = exporter.export.bind(exporter);

  const report = (result: ExportOutcome): void => {
    try {
      const now = runtime.hrtime();
      if (result.code !== 0) {
        const starts = failedAt === undefined;
        failedAt = now;
        if (starts) {
          logger()?.warn(
            'Metrics could not be exported; the next export sends the current totals',
            {
              ...fields,
              ...faultFields(result.error),
            },
          );
        }
      } else if (failedAt !== undefined && now - failedAt >= RECOVERY_MS) {
        failedAt = undefined;
        logger()?.info('Metrics are exported again', fields);
      }
    } catch {
      // A logger that throws must not reach the SDK or replace its error.
    }
  };

  exporter.export = (metrics, done) => {
    try {
      send(metrics, (result) => {
        done(result);
        report(result);
      });
    } catch (error) {
      report({ code: 1, error });
      throw error;
    }
  };
}

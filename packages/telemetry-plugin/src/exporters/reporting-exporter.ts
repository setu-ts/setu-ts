/**
 * Reports what the OTLP trace exporter does with the spans it is given, and
 * keeps a Workers invocation alive until each export has settled.
 *
 * The SDK hands an export's failure to a diagnostics channel nothing listens
 * to, so without this a collector that is down loses every span silently.
 *
 * @module
 * @since 0.15.0
 */

import type { ILogger, IRuntimeServices } from '@setu-ts/common';
import { serializeError } from '@setu-ts/common';
import type { SpanProcessorKind } from '../interfaces/index.ts';

/** How long no export may fail before a success counts as recovery. */
const RECOVERY_MS = 60_000;

/** The message of the OTLP exporter's own refusal of a 31st export at once. */
const CONCURRENCY_LIMIT_MESSAGE = 'Concurrent export limit reached';

/** The result an exporter reports; `code` 0 is success. @internal */
export interface ExportOutcome {
  readonly code: number;
  readonly error?: unknown;
}

/** The part of a span exporter this file replaces. @internal */
export interface ExportsSpans {
  export(spans: unknown[], done: (result: ExportOutcome) => void): void;
}

/** What reporting needs from the application. @internal */
export interface ExportEnvironment {
  readonly runtime: Pick<IRuntimeServices, 'hrtime' | 'waitUntil'>;
  /** Read at each report, so a logger registered later is still found. */
  readonly logger: () => ILogger | undefined;
}

/**
 * Hands `work` to the platform's `waitUntil`, where there is one. The promise
 * handed over never rejects, and a `waitUntil` that throws is ignored: the
 * extension is lost, the work still runs.
 *
 * @param runtime - The runtime services
 * @param work - The work that must not be cut off with the response
 * @internal
 */
export function keepAlive(
  runtime: Pick<IRuntimeServices, 'waitUntil'>,
  work: Promise<unknown>,
): void {
  const settled = work.then(
    () => undefined,
    () => undefined,
  );
  try {
    runtime.waitUntil?.(settled);
  } catch {
    // Outside a request on Workers `waitUntil` throws.
  }
}

/** One kind of failure: one line when it starts, one when it is over. */
class Outage {
  #failedAt: number | undefined;

  /** @returns Whether this failure starts an outage. */
  failed(now: number): boolean {
    const starts = this.#failedAt === undefined;
    this.#failedAt = now;
    return starts;
  }

  /** @returns Whether this success ends one. */
  succeeded(now: number): boolean {
    if (this.#failedAt === undefined || now - this.#failedAt < RECOVERY_MS) return false;
    this.#failedAt = undefined;
    return true;
  }
}

/**
 * The class and code of an export failure. Never its message: an HTTP client
 * may quote a header value in it, and the headers carry the credential.
 *
 * @param error - What the export or the flush failed with
 * @returns The fields to log
 * @internal
 */
export function faultFields(error: unknown): Record<string, unknown> {
  if (error === undefined) return {};
  const { name, classifiers, cause } = serializeError(error);
  const code = classifiers?.code ?? cause?.classifiers?.code;
  return { error: name, ...(code === undefined ? {} : { code }) };
}

/**
 * Makes an exporter report its outages: one `warn` at the first failure and
 * one `info` once an export succeeds and none has failed for 60 seconds. The
 * exporter's refusal of more than 30 exports at once is reported on its own,
 * with the setting that avoids it.
 *
 * @param exporter - The exporter, whose `export` is replaced in place
 * @param endpoint - The collector URL; only its origin is logged
 * @param kind - The span processor in use, which decides the advice
 * @param environment - The clock, `waitUntil` and the logger
 * @internal
 */
export function reportExports(
  exporter: ExportsSpans,
  endpoint: string,
  kind: SpanProcessorKind,
  environment: ExportEnvironment,
): void {
  const { runtime, logger } = environment;
  const fields = { endpoint: new URL(endpoint).origin };
  const outage = new Outage();
  const overload = new Outage();
  const send = exporter.export.bind(exporter);

  const report = (result: ExportOutcome): void => {
    try {
      const now = runtime.hrtime();
      if (result.code === 0) {
        if (outage.succeeded(now)) logger()?.info('Traces are exported again', fields);
        if (overload.succeeded(now)) logger()?.info('Traces are no longer dropped', fields);
      } else if (
        result.error instanceof Error &&
        result.error.message === CONCURRENCY_LIMIT_MESSAGE
      ) {
        if (overload.failed(now)) {
          logger()?.warn(
            'Traces are dropped: too many exports run at once. ' +
              (kind === 'batch'
                ? "Raise 'batch.maxExportBatchSize', or flush less often."
                : "Set spanProcessor: 'batch'."),
            fields,
          );
        }
      } else if (outage.failed(now)) {
        logger()?.warn('Traces could not be exported and are lost until the collector answers', {
          ...fields,
          ...faultFields(result.error),
        });
      }
    } catch {
      // A logger that throws must not reach the SDK or replace its error.
    }
  };

  exporter.export = (spans, done) => {
    let settle!: () => void;
    keepAlive(runtime, new Promise<void>((resolve) => (settle = resolve)));
    try {
      send(spans, (result) => {
        settle();
        done(result);
        report(result);
      });
    } catch (error) {
      settle();
      report({ code: 1, error });
      throw error;
    }
  };
}

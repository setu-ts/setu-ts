/**
 * The `Accept` check the `/metrics` route needs: does the request's `Accept`
 * header PREFER OpenMetrics over the Prometheus 0.0.4 text?
 *
 * The header is read by the shared `parseAcceptHeader` from `@setu-ts/common`;
 * this module only ranks the route's two offered types, because OpenMetrics is
 * matched by its `version` parameter as well as its type, which a type-only
 * negotiation cannot express.
 *
 * @module
 * @since 0.14.0
 */
import { parseAcceptHeader } from '@setu-ts/common';
import type { AcceptMediaRange } from '@setu-ts/common';

/** One offered type's best match: how specific the range is, and its q. */
interface RangeMatch {
  readonly specificity: number;
  readonly q: number;
}

/**
 * How specifically `range` names OpenMetrics 1.0.0: 3 with `version=1.0.0`,
 * 2 for the exact type without a version, 1 for `application/*`, 0 for the bare
 * wildcard type, `undefined` for no match.
 */
function openMetricsSpecificity(range: AcceptMediaRange): number | undefined {
  if (range.type === 'application' && range.subtype === 'openmetrics-text') {
    const version = range.params['version'];
    return version === undefined ? 2 : version === '1.0.0' ? 3 : undefined;
  }
  return wildcardSpecificity(range, 'application');
}

/** How specifically `range` names the 0.0.4 text format. */
function textSpecificity(range: AcceptMediaRange): number | undefined {
  if (range.type === 'text' && range.subtype === 'plain') {
    const version = range.params['version'];
    return version === undefined ? 2 : version === '0.0.4' ? 3 : undefined;
  }
  return wildcardSpecificity(range, 'text');
}

/** 1 for `<type>/*`, 0 for the bare wildcard type, otherwise `undefined`. */
function wildcardSpecificity(range: AcceptMediaRange, type: string): number | undefined {
  if (range.subtype !== '*') return undefined;
  if (range.type === type) return 1;
  return range.type === '*' ? 0 : undefined;
}

/** The better ranked candidate: higher specificity, then higher q. */
function better(current: RangeMatch | undefined, candidate: RangeMatch): RangeMatch {
  if (current === undefined) return candidate;
  if (candidate.specificity !== current.specificity)
    return candidate.specificity > current.specificity ? candidate : current;
  return candidate.q > current.q ? candidate : current;
}

/**
 * Whether an `Accept` header prefers OpenMetrics.
 *
 * Ranges come from `parseAcceptHeader`, so a `q` outside the RFC 9110 `qvalue`
 * grammar ignores its whole range. Each type takes its quality from the MOST
 * SPECIFIC range that matches it (RFC 9110 §12.5.1), `q=0` included:
 * `text/plain;q=0, *\/*` refuses the text format, and
 * `*\/*;q=0, application/openmetrics-text` still accepts OpenMetrics. A range
 * matches OpenMetrics only as `application/openmetrics-text` with
 * `version=1.0.0` (or no version); the 0.0.4 candidate is `text/plain` with
 * `version=0.0.4` or no version. A matching version beats a bare type, and
 * an exact type beats a wildcard match (`application/…`, `text/…`,
 * or the bare wildcard type) at any q, and within one specificity the higher q
 * wins. OpenMetrics is served when its quality is above 0 and above the text
 * format's; an equal q keeps the 0.0.4 default.
 *
 * @param accept - The request's `Accept` header, or `null` when absent
 * @returns Whether to serve OpenMetrics
 * @since 0.14.0
 */
export function acceptsOpenMetrics(accept: string | null): boolean {
  let openMetrics: RangeMatch | undefined;
  let prometheus: RangeMatch | undefined;
  for (const range of parseAcceptHeader(accept)) {
    const om = openMetricsSpecificity(range);
    if (om !== undefined) openMetrics = better(openMetrics, { specificity: om, q: range.q });
    const text = textSpecificity(range);
    if (text !== undefined) prometheus = better(prometheus, { specificity: text, q: range.q });
  }
  if (openMetrics === undefined || openMetrics.q === 0) return false;
  return prometheus === undefined || openMetrics.q > prometheus.q;
}

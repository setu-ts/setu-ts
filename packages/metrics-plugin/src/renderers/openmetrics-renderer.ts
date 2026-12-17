/**
 * OpenMetrics text exposition format renderer, version 1.0.0.
 *
 * Differences from the 0.0.4 renderer that matter here: a counter registered
 * as `x_total` renders as family `x` (`# TYPE x counter`) with the SAMPLE named
 * `x_total`; exemplars ride `_total` and `_bucket` sample lines; and the body
 * ends with `# EOF`. The content type —
 * `application/openmetrics-text; version=1.0.0` — is the plugin's to set.
 *
 * Gauge, histogram and summary families keep their 0.0.4 line shapes and
 * label-value escaping (the helpers are shared with the 0.0.4 renderer); only
 * `# HELP` escaping differs (`"` is escaped here, per the OpenMetrics
 * grammar) and families are single-newline separated — an OpenMetrics parser
 * treats a blank line as a fatal error.
 *
 * @module
 * @since 0.14.0
 */
import { counterFamilyOf } from '../registry/metrics-registry.ts';
import type { MetricSnapshot } from '../interfaces/index.ts';
import type { ExemplarLookup } from '../services/exemplar-store.ts';
import {
  appendLabel,
  escapeLabelValue,
  formatLabels,
  formatValue,
  replaceUnescapableControls,
} from './prometheus-renderer.ts';

/** The OpenMetrics content type the `/metrics` route answers with. */
export const OPENMETRICS_CONTENT_TYPE =
  'application/openmetrics-text; version=1.0.0; charset=utf-8';

/** The body terminator OpenMetrics requires. */
const EOF = '# EOF';

/**
 * Escapes `# HELP` text per the OpenMetrics exposition grammar: backslash,
 * double quote and newline (the 0.0.4 grammar escapes only backslash and
 * newline — an unescaped `"` is legal there and corrupts an OpenMetrics
 * parser).
 *
 * @param help - The raw help text
 * @returns The escaped help text
 * @since 0.14.0
 */
function escapeHelpOpenMetrics(help: string): string {
  return replaceUnescapableControls(
    help.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n'),
  );
}

/** The exemplar suffix of a sample line: ` # {trace_id="..",span_id=".."} v`. */
function exemplarSuffix(exemplar: { traceId: string; spanId: string; value: number }): string {
  return (
    ` # {trace_id="${escapeLabelValue(exemplar.traceId)}` +
    `",span_id="${escapeLabelValue(exemplar.spanId)}"} ${formatValue(exemplar.value)}`
  );
}

/** Renders one counter family. */
function renderCounter(snapshot: MetricSnapshot, exemplars: ExemplarLookup | undefined): string {
  const family = counterFamilyOf(snapshot.name);
  const lines: string[] = [
    `# HELP ${family} ${escapeHelpOpenMetrics(snapshot.help)}`,
    `# TYPE ${family} counter`,
  ];
  for (const [key, value] of snapshot.values.entries()) {
    const labels = formatLabels(snapshot.labels, snapshot.values, key);
    const exemplar = exemplars?.counterFor(snapshot.name, key);
    const suffix = exemplar === undefined ? '' : exemplarSuffix(exemplar);
    lines.push(`${family}_total${labels} ${formatValue(value.value ?? 0)}${suffix}`);
  }
  return lines.join('\n');
}

/** Renders one gauge family. */
function renderGauge(snapshot: MetricSnapshot): string {
  const lines: string[] = [
    `# HELP ${snapshot.name} ${escapeHelpOpenMetrics(snapshot.help)}`,
    `# TYPE ${snapshot.name} gauge`,
  ];
  for (const [key, value] of snapshot.values.entries()) {
    const labels = formatLabels(snapshot.labels, snapshot.values, key);
    lines.push(`${snapshot.name}${labels} ${formatValue(value.value ?? 0)}`);
  }
  return lines.join('\n');
}

/** Renders one histogram family, with exemplars on the bucket lines. */
function renderHistogram(snapshot: MetricSnapshot, exemplars: ExemplarLookup | undefined): string {
  const lines: string[] = [
    `# HELP ${snapshot.name} ${escapeHelpOpenMetrics(snapshot.help)}`,
    `# TYPE ${snapshot.name} histogram`,
  ];
  for (const [key, value] of snapshot.values.entries()) {
    const labels = formatLabels(snapshot.labels, snapshot.values, key);
    if (value.buckets) {
      const sortedBuckets = Array.from(value.buckets.keys()).sort((a, b) => a - b);
      for (const bound of sortedBuckets) {
        const count = value.buckets.get(bound)!;
        const le = bound === Number.POSITIVE_INFINITY ? '+Inf' : String(bound);
        const bucketLabels = appendLabel(labels, `le="${le}"`);
        const exemplar = exemplars?.histogramFor(snapshot.name, key, bound);
        const suffix = exemplar === undefined ? '' : exemplarSuffix(exemplar);
        lines.push(`${snapshot.name}_bucket${bucketLabels} ${count}${suffix}`);
      }
    }
    lines.push(`${snapshot.name}_sum${labels} ${formatValue(value.sum!)}`);
    lines.push(`${snapshot.name}_count${labels} ${formatValue(value.value!)}`);
  }
  return lines.join('\n');
}

/** Renders one summary family. */
function renderSummary(snapshot: MetricSnapshot): string {
  const lines: string[] = [
    `# HELP ${snapshot.name} ${escapeHelpOpenMetrics(snapshot.help)}`,
    `# TYPE ${snapshot.name} summary`,
  ];
  for (const [key, value] of snapshot.values.entries()) {
    const labels = formatLabels(snapshot.labels, snapshot.values, key);
    if (value.quantiles) {
      for (const [quantile, val] of value.quantiles.entries()) {
        const qLabels = appendLabel(labels, `quantile="${quantile}"`);
        lines.push(`${snapshot.name}${qLabels} ${formatValue(val)}`);
      }
    }
    lines.push(`${snapshot.name}_sum${labels} ${formatValue(value.sum!)}`);
    lines.push(`${snapshot.name}_count${labels} ${formatValue(value.value!)}`);
  }
  return lines.join('\n');
}

/**
 * Renders metrics in OpenMetrics text exposition format 1.0.0, ending with
 * `# EOF`. Exemplars render when the lookup carries them and only on the
 * sample lines OpenMetrics allows: a counter's `_total` and a histogram's
 * `_bucket`.
 *
 * @param snapshots - Array of metric snapshots
 * @param exemplars - The exemplar store, or `undefined` when the `exemplars`
 *   option is off
 * @returns The OpenMetrics exposition format string
 * @since 0.14.0
 */
export function renderOpenMetrics(
  snapshots: readonly MetricSnapshot[],
  exemplars?: ExemplarLookup,
): string {
  if (snapshots.length === 0) {
    return `${EOF}\n`;
  }
  const lines: string[] = [];
  for (const snapshot of snapshots) {
    let rendered: string;
    switch (snapshot.type) {
      case 'counter':
        rendered = renderCounter(snapshot, exemplars);
        break;
      case 'gauge':
        rendered = renderGauge(snapshot);
        break;
      case 'histogram':
        rendered = renderHistogram(snapshot, exemplars);
        break;
      case 'summary':
        rendered = renderSummary(snapshot);
        break;
    }
    lines.push(rendered);
  }
  return `${lines.join('\n')}\n${EOF}\n`;
}

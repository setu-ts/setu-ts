/**
 * Base metric class with shared label validation.
 *
 * @module
 */
import type { IMetric, MetricConfig, MetricType } from '@setu-ts/common';
import { checkMetricNames, checks, readHelp } from './option-checks.ts';
import type { ExemplarLookup } from '../services/exemplar-store.ts';

interface ILabelKeyNode {
  readonly children: Map<string, ILabelKeyNode>;
  key?: string;
}

/**
 * Abstract base class for all metric types.
 *
 * Provides common functionality: name, type, help, and label validation.
 */
export abstract class MetricBase implements IMetric {
  readonly #name: string;
  readonly #type: MetricType;
  readonly #help: string;
  readonly #labelNames: readonly string[] | undefined;
  /**
   * Whether the configured label names are non-empty and pairwise distinct —
   * the condition under which a label set's shape alone proves it valid.
   */
  readonly #shapeProvesValidity: boolean;
  readonly #labelKeys: ILabelKeyNode = { children: new Map() };
  /**
   * The exemplar store the service attached when the `exemplars` option is on.
   * Set once at creation; `undefined` — the default — means the
   * instrument records no exemplars.
   */
  protected exemplars?: ExemplarLookup;

  /**
   * Attaches the exemplar store. Called by the service at instrument creation
   * when the `exemplars` option is on; later calls replace it, though the
   * service never does that.
   *
   * @param store - The exemplar store
   * @since 0.14.0
   */
  attachExemplars(store: ExemplarLookup): void {
    this.exemplars = store;
  }

  /**
   * Creates a new metric.
   *
   * @param name - Metric name
   * @param config - The metric configuration (without name)
   * @param help - Help text (defaults to name if absent)
   * @throws {TypeError} When a name is not one Prometheus reads, the help is not a string or the labels are not a list of names
   */
  constructor(name: string, config: MetricConfig, help?: string) {
    this.#name = name;
    this.#type = config.type;
    this.#help = readHelp(`${name}.help`, help ?? config.help) ?? name;
    this.#labelNames = checks.textList(`${name}.labels`, config.labels);
    checkMetricNames(name, config.type, this.#labelNames);
    this.#shapeProvesValidity =
      this.#labelNames !== undefined &&
      this.#labelNames.length > 0 &&
      new Set(this.#labelNames).size === this.#labelNames.length;
  }

  /**
   * The metric name.
   */
  get name(): string {
    return this.#name;
  }

  /**
   * The metric type.
   */
  get type(): MetricType {
    return this.#type;
  }

  /**
   * The help text.
   */
  get help(): string {
    return this.#help;
  }

  /**
   * Validates that label names match the configured labels.
   *
   * @param labels - The labels to validate
   * @throws {Error} If label names don't match the config
   */
  protected validateLabels(labels: Readonly<Record<string, string>> | undefined): void {
    if (!labels) {
      if (this.#labelNames && this.#labelNames.length > 0) {
        throw new Error(`Metric "${this.#name}" requires labels: ${this.#labelNames.join(', ')}`);
      }
      return;
    }

    const labelNames = this.#labelNames;
    if (labelNames === undefined) {
      const [unknown] = Object.keys(labels);
      if (unknown !== undefined) {
        throw new Error(
          `Metric "${this.#name}" was created without labels and does not have a label "${unknown}". ` +
            `Name it in the metric's labels.`,
        );
      }
    } else {
      // Check that all provided labels are in the config
      for (const key of Object.keys(labels)) {
        if (!labelNames.includes(key)) {
          throw new Error(
            `Metric "${this.#name}" does not have a label "${key}". ` +
              `Valid labels: ${labelNames.join(', ')}`,
          );
        }
      }

      // Check that all required labels are provided
      for (const name of labelNames) {
        if (!(name in labels)) {
          throw new Error(
            `Metric "${this.#name}" is missing required label "${name}". ` +
              `Provided: ${Object.keys(labels).join(', ')}`,
          );
        }
      }
    }
  }

  /**
   * Copies the caller's labels once per observation. Validation, the series key
   * and the stored labels all read this copy, so an accessor returning a
   * different value on each read cannot file a series under one label set and
   * export it under another.
   *
   * Each value is kept as text, also a number or `null` that untyped data
   * brought in: the exporters read text only.
   *
   * @param labels - The caller's labels
   * @returns A private copy, or `undefined` when unlabeled (null included)
   */
  protected snapshotLabels(
    labels: Readonly<Record<string, string>> | undefined,
  ): Readonly<Record<string, string>> | undefined {
    if (!labels) return undefined;
    const snapshot: Record<string, string> = { ...labels };
    for (const name of Object.keys(snapshot)) {
      const value: unknown = snapshot[name];
      if (typeof value !== 'string') snapshot[name] = String(value);
    }
    return snapshot;
  }

  /**
   * Creates a deterministic key from labels for storage/retrieval. A pure
   * lookup: it reads the key cache but never adds to it, so a getter cannot
   * grow the cache — only {@linkcode MetricBase.seriesKey}, for an observed
   * series, does.
   *
   * @param labels - The labels to key by
   * @returns A deterministic string key
   */
  protected labelKey(labels: Readonly<Record<string, string>> | undefined): string {
    // `!labels`, not `=== undefined`: a JavaScript caller may pass null.
    if (!labels) return '';
    const names = Object.keys(labels);
    if (names.length === 0) {
      return '';
    }
    const configured = this.#labelNames;
    if (
      configured !== undefined &&
      names.length === configured.length &&
      configured.every((name) => Object.hasOwn(labels, name))
    ) {
      // Each value is read exactly once: a getter returning different values
      // on each read must not cache a key for a series it did not observe.
      const values = configured.map((name) => labels[name]!);
      let node = this.#labelKeys;
      for (const value of values) {
        const child = node.children.get(value);
        if (child === undefined) return snapshotKey(configured, values);
        node = child;
      }
      // A node at full depth is a leaf, and seriesKey keys every leaf it creates.
      return node.key!;
    }
    // JSON.stringify of sorted entries ensures injectivity:
    // - Distinct label-sets → distinct keys (no collision from |, =, or \ in values)
    // - Same label-set → same key (stable)
    // - Order-independent (entries sorted before stringify)
    return JSON.stringify(Object.entries(labels).sort());
  }

  /**
   * Validates an observation's label snapshot and returns its series key, in
   * one pass when it can. A snapshot (from {@linkcode snapshotLabels}) holds
   * only own, enumerable data properties; when it has exactly as many as the
   * configured names, and every configured name is among them, it carries
   * exactly the configured labels — which is what `validateLabels` checks —
   * provided the configured names are distinct (with `['a', 'a']`, the set
   * `{ a, b }` would pass the count and presence test). Anything else takes
   * `validateLabels`, so an invalid set throws the same error as before.
   *
   * @param snapshot - The observation's own copy of its labels
   * @returns The series key
   * @throws {Error} If the labels do not match the configured names
   */
  protected seriesKey(snapshot: Readonly<Record<string, string>> | undefined): string {
    const configured = this.#labelNames;
    if (
      snapshot !== undefined &&
      this.#shapeProvesValidity &&
      Object.keys(snapshot).length === configured!.length &&
      configured!.every((name) => Object.hasOwn(snapshot, name))
    ) {
      // Shape proven before any node is created: an invalid set must not
      // leave cache entries behind on its way to validateLabels' error.
      let node = this.#labelKeys;
      for (const name of configured!) {
        const value = snapshot[name]!;
        let child = node.children.get(value);
        if (child === undefined) {
          child = { children: new Map() };
          node.children.set(value, child);
        }
        node = child;
      }
      // The snapshot is the observation's own data copy, so reading its
      // values again for a first-seen series cannot change them.
      return (node.key ??= snapshotKey(
        configured!,
        configured!.map((name) => snapshot[name]!),
      ));
    }
    this.validateLabels(snapshot);
    return this.labelKey(snapshot);
  }

  /**
   * Records an observation (implemented by subclasses).
   */
  abstract observe(value?: number, labels?: Readonly<Record<string, string>>): void;
}

/**
 * Builds the label key from values already read, byte-identical to
 * `JSON.stringify(Object.entries(labels).sort())` for the same label set. The
 * default sort compares each pair as the string `name,value`, so the input
 * order matters only when two pairs stringify equally, which needs a comma in a
 * label name; then the configured order decides, the same on every call.
 */
function snapshotKey(names: readonly string[], values: readonly string[]): string {
  return JSON.stringify(names.map((name, index) => [name, values[index]!]).sort());
}

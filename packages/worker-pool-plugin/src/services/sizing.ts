/** Internal worker-budget option validation and resolution. @module */
import type { NumberRange } from '@setu-ts/common';
import { describeValueKind, optionChecks } from '@setu-ts/common';
import type { TaskPoolOptions, WorkerPoolPluginOptions } from '../interfaces/index.ts';
import { assertTaskLabel } from '../metrics/task-label.ts';

/** Default `startupTimeoutMs`: how long a spawned worker may take to signal ready. */
export const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;

/**
 * Largest delay a runtime timer honours: 2^31 - 1 ms (about 24.8 days). A
 * larger delay overflows and the timer fires after about 1 ms, so a deadline
 * meant to be "very long" would instead kill every worker before it started.
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

const checks = optionChecks('worker-pool-plugin');

/** A number of workers: a whole number of at least 1, or `Infinity` for no bound. */
const POOL_SIZE_RANGE: NumberRange = { min: 1, integer: true, infinity: true };

/** A number of pending tasks: a whole number of at least 0, or `Infinity` for no bound. */
const QUEUE_RANGE: NumberRange = { min: 0, integer: true, infinity: true };

/** A memory limit in megabytes; with a few, a worker cannot start and may end the process. */
const MEMORY_RANGE: NumberRange = { min: 16, integer: true };

/** One pool entry's overrides, each field read exactly once. */
export interface PoolOverridesSnapshot {
  /** A whole number of at least 1, `Infinity`, or `undefined`. */
  readonly size: number | undefined;
  /** A whole number of at least 0, `Infinity`, or `undefined`. */
  readonly maxQueue: number | undefined;
  readonly taskTimeoutMs: number | undefined;
  /** A whole number of at least 16, or `undefined`. */
  readonly maxMemoryMb: number | undefined;
}

/**
 * One validated read of every sizing and timeout option. Later code reads only
 * this, never the application's options object again, so an accessor cannot
 * hand the check one value and the pool another.
 */
export interface SizingSnapshot {
  /** The configured bound, or `undefined` to derive the default. */
  readonly maxWorkers: number | undefined;
  /** The resolved startup deadline in milliseconds. */
  readonly startupTimeoutMs: number;
  /** Plugin-wide `defaultPoolSize`: a whole number of at least 1, `Infinity`, or `undefined`. */
  readonly defaultPoolSize: number | undefined;
  /** Plugin-wide `maxQueue`: a whole number of at least 0, `Infinity`, or `undefined`. */
  readonly maxQueue: number | undefined;
  /** Plugin-wide `taskTimeoutMs`, validated. */
  readonly taskTimeoutMs: number | undefined;
  /** Plugin-wide `maxMemoryMb`: a whole number of at least 16, or `undefined`. */
  readonly maxMemoryMb: number | undefined;
  /**
   * Per-module overrides from the OWN enumerable keys of `pools`, which is a
   * plain object with text keys. A `null` or `undefined` entry is kept as
   * "no overrides".
   */
  readonly pools: ReadonlyMap<string, PoolOverridesSnapshot>;
  /** Explicit `pools[specifier].label` values, validated and unique. */
  readonly labels: ReadonlyMap<string, string>;
}

/**
 * Reads and validates the sizing options exactly once. Reading once matters:
 * an accessor on the application's options object could return a validated
 * value here and a different one later, so every consumer takes this snapshot.
 *
 * @param options - The plugin options, if any
 * @returns The validated snapshot
 * @throws {TypeError} When `options` or a pool entry is not an object, `pools`
 *   is not a plain object with text keys, or `defaultPoolSize`, a `maxQueue`,
 *   a `maxMemoryMb` or a pool `size` is not a number
 * @throws {RangeError} When `maxWorkers` is neither `Infinity` nor a positive
 *   safe integer, `startupTimeoutMs` is not a positive integer no greater
 *   than {@linkcode MAX_TIMER_DELAY_MS}, a task timeout is not `0` or such an
 *   integer, a pool `label` is malformed or shared by two pools, or
 *   `defaultPoolSize` or a pool `size` is not a whole number of at least 1, a
 *   `maxMemoryMb` is not one of at least 16, or a `maxQueue` is not one of at
 *   least 0
 */
export function readSizingOptions(options?: WorkerPoolPluginOptions): SizingSnapshot {
  options = checks.object('options', options);
  const maxWorkers: unknown = options?.maxWorkers;
  if (
    maxWorkers !== undefined &&
    maxWorkers !== Infinity &&
    (!Number.isSafeInteger(maxWorkers) || (maxWorkers as number) <= 0)
  ) {
    throw new RangeError(
      `maxWorkers must be a positive safe integer or Infinity; received ${describe(maxWorkers)}`,
    );
  }
  const startup: unknown = options?.startupTimeoutMs;
  if (
    startup !== undefined &&
    (!Number.isSafeInteger(startup) ||
      (startup as number) <= 0 ||
      (startup as number) > MAX_TIMER_DELAY_MS)
  ) {
    // No Infinity opt-out on purpose: without a startup deadline a worker that
    // never signals ready holds its shared slot for as long as the process
    // lives once task timeouts are disabled.
    throw new RangeError(
      `startupTimeoutMs must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}; ` +
        `received ${describe(startup)}`,
    );
  }
  const taskTimeoutMs: unknown = options?.taskTimeoutMs;
  assertTaskTimeout(taskTimeoutMs, 'taskTimeoutMs');
  const defaultPoolSize = checks.number(
    'defaultPoolSize',
    options?.defaultPoolSize,
    POOL_SIZE_RANGE,
  );
  const maxQueue = checks.number('maxQueue', options?.maxQueue, QUEUE_RANGE);
  const maxMemoryMb = checks.number('maxMemoryMb', options?.maxMemoryMb, MEMORY_RANGE);
  const configured = checks.record<TaskPoolOptions>('pools', options?.pools);
  const pools = new Map<string, PoolOverridesSnapshot>();
  const labels = new Map<string, string>();
  const labelOwners = new Map<string, string>();
  for (const [specifier, entry] of Object.entries(configured ?? {})) {
    const name = `pools[${JSON.stringify(specifier)}]`;
    // A `null`/`undefined` entry (easy to produce from JSON config) means "no
    // overrides", exactly as the pool lookup treated it before validation was
    // added; reading through it must not throw TypeError at construction.
    const fields: Partial<Record<keyof PoolOverridesSnapshot | 'label', unknown>> | undefined =
      entry === null ? undefined : checks.object(name, entry);
    const poolTimeout: unknown = fields?.taskTimeoutMs;
    assertTaskTimeout(poolTimeout, `${name}.taskTimeoutMs`);
    const label: unknown = fields?.label;
    if (label !== undefined) {
      assertTaskLabel(label, `${name}.label`);
      const owner = labelOwners.get(label);
      if (owner !== undefined) {
        throw new RangeError(
          `${name}.label ${JSON.stringify(label)} is already the ` +
            `label of pools[${JSON.stringify(owner)}]; each pool needs its own label.`,
        );
      }
      labelOwners.set(label, specifier);
      labels.set(specifier, label);
    }
    pools.set(specifier, {
      size: checks.number(`${name}.size`, fields?.size, POOL_SIZE_RANGE),
      maxQueue: checks.number(`${name}.maxQueue`, fields?.maxQueue, QUEUE_RANGE),
      taskTimeoutMs: poolTimeout as number | undefined,
      maxMemoryMb: checks.number(`${name}.maxMemoryMb`, fields?.maxMemoryMb, MEMORY_RANGE),
    });
  }
  return {
    maxWorkers: maxWorkers as number | undefined,
    startupTimeoutMs: (startup as number | undefined) ?? DEFAULT_STARTUP_TIMEOUT_MS,
    defaultPoolSize,
    maxQueue,
    taskTimeoutMs: taskTimeoutMs as number | undefined,
    maxMemoryMb,
    pools,
    labels,
  };
}

/**
 * Refuses a task timeout the pool would silently misread. Before this, `NaN`
 * or a negative value disabled the timeout (the pool arms a timer only for a
 * value `> 0`), and a value above {@linkcode MAX_TIMER_DELAY_MS} overflowed
 * the runtime timer and timed every task out after about 1 ms.
 *
 * @param value - The configured or per-call timeout; `undefined` is allowed
 * @param name - The option name for the error message
 * @throws {RangeError} Unless `value` is `undefined`, `0` (disabled), or a
 * positive integer no greater than {@linkcode MAX_TIMER_DELAY_MS}
 */
export function assertTaskTimeout(value: unknown, name: string): void {
  if (
    value !== undefined &&
    (!Number.isSafeInteger(value) ||
      (value as number) < 0 ||
      (value as number) > MAX_TIMER_DELAY_MS)
  ) {
    throw new RangeError(
      `${name} must be 0 (disabled) or a positive integer no greater than ` +
        `${MAX_TIMER_DELAY_MS}; received ${describe(value)}`,
    );
  }
}

/**
 * Refuses a per-call `signal` that is not an `AbortSignal` instance of this
 * realm (a `null` from JavaScript, a cast or signal-shaped object, a signal
 * another realm such as jsdom built). Checked before admission: the pool attaches
 * its listener with the instance's own methods. The pool also guards its later
 * reads, so even an `AbortSignal` Proxy whose accessors throw cannot escape a
 * timer or listener callback.
 *
 * @param value - The per-call `signal`; `undefined` is allowed
 * @throws {TypeError} Unless `value` is `undefined` or an `AbortSignal`
 */
export function assertAbortSignal(value: unknown): void {
  if (value !== undefined && !(value instanceof AbortSignal)) {
    throw new TypeError(`signal must be an AbortSignal; received ${describe(value)}`);
  }
}

/**
 * Validates the sizing options at the plugin factory, so a bad value fails
 * when the plugin is constructed rather than at `start()`.
 *
 * @param options - The plugin options, if any
 * @returns The validated snapshot, which `register()` reads in place of the
 *   options object
 * @throws {RangeError} See {@linkcode readSizingOptions}
 * @throws {TypeError} See {@linkcode readSizingOptions}
 */
export function validateSizingOptions(options?: WorkerPoolPluginOptions): SizingSnapshot {
  return readSizingOptions(options);
}

/** Resolves the service-wide bound once, preserving explicitly sized pools. */
export function resolveMaxWorkers(snapshot: SizingSnapshot, parallelism: number): number {
  return (
    snapshot.maxWorkers ??
    Math.max(
      parallelism,
      budgetSize(snapshot.defaultPoolSize),
      [...snapshot.pools.values()].reduce((sum, pool) => sum + budgetSize(pool.size), 0),
    )
  );
}

/**
 * An `Infinity` pool size adds nothing to the derived default; only
 * `maxWorkers: Infinity` lifts the shared bound.
 */
function budgetSize(size: number | undefined): number {
  return size !== undefined && size !== Infinity ? size : 0;
}

/** Longest rendering of a refused value an error message carries. */
const MAX_DESCRIBED_LENGTH = 64;

/**
 * Renders a refused value for an error message: objects and functions are
 * named by their kind (`describeValueKind`), strings are quoted and escaped so
 * control characters cannot forge log lines, and long text is truncated so a
 * caller-supplied value cannot inflate the message.
 */
function describe(value: unknown): string {
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    return describeValueKind(value);
  }
  const text = typeof value === 'string' ? JSON.stringify(value) : String(value);
  return text.length > MAX_DESCRIBED_LENGTH ? `${text.slice(0, MAX_DESCRIBED_LENGTH)}…` : text;
}

/**
 * Splits a Cloudflare Workers `env` record into the entries
 * {@linkcode IRuntimeServices.env} contracts for, and the object bindings it
 * also carries.
 *
 * A Worker's `env` mixes both: `MY_SECRET` is a string, while `MY_KV` is a
 * `KVNamespace` object. `IRuntimeServices.env` is typed
 * `Readonly<Record<string, string | undefined>>` and is iterated by
 * `ConfigPlugin`, so passing a binding through unfiltered stringifies it to
 * `[object Object]` — a silent configuration corruption that type-checks.
 * Bindings are reached through `CAPABILITIES.CLOUDFLARE` instead.
 *
 * It lives in `common` rather than in either consumer because both need the
 * identical partition — `packages/runtime` to build `IRuntimeServices.env`, and
 * `packages/cloudflare-plugin` to build the binding registry — and no plugin
 * may import another (AI_GUIDELINES §2.2). The `IRealtimeBackplane` frame codec
 * (M47) is in `common` for exactly this reason.
 *
 * @module
 */

/**
 * The two halves of a Workers `env` record.
 *
 * @since 0.2.0
 */
export interface SplitWorkerEnv {
  /**
   * Entries safe for `IRuntimeServices.env`, as text: strings as they are,
   * finite numbers and booleans through `String()`, and plain objects and
   * arrays as their JSON text — the forms the platform's own `process.env`
   * shows.
   *
   * @since 0.2.0
   */
  readonly vars: Readonly<Record<string, string>>;
  /**
   * Entries whose value is a non-null object — the platform bindings. A plain
   * object or an array appears here AND in `vars` as JSON, so a caller that
   * needs the real object still reaches it here.
   *
   * @since 0.2.0
   */
  readonly bindings: Readonly<Record<string, object>>;
}

/**
 * Whether `value` is a plain object (its prototype is `Object.prototype` or
 * `null`) or an array — the shapes whose JSON form stands for the value.
 */
function isPlainOrArray(value: object): boolean {
  if (Array.isArray(value)) return true;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The JSON text standing for `value`, or `undefined` when JSON cannot carry it
 * faithfully: a function among `value`'s own entries would be dropped
 * silently, and a cyclic or otherwise unserializable value makes
 * `JSON.stringify` throw. Either way the value stays in `bindings` alone.
 */
function jsonTextOf(value: object): string | undefined {
  for (const entry of Object.values(value)) {
    if (typeof entry === 'function') return undefined;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/**
 * Partitions a Workers `env` record by value type.
 *
 * - A string lands in `vars` as it is, and a finite number or a boolean as its
 *   `String()` text — what the platform's own `process.env` shows.
 * - A plain object (prototype `Object.prototype` or `null`) or an array lands
 *   in `bindings` as today AND in `vars` as its JSON text. When
 *   `JSON.stringify` throws, or the value holds a function among its own
 *   entries (which JSON would drop silently), it lands in `bindings` alone.
 * - Any other object — a real binding such as a KV namespace, D1 database, R2
 *   bucket, queue or service, which is an instance of a class — lands in
 *   `bindings` alone.
 * - Values that are neither text, a finite number, a boolean, nor a non-null
 *   object (`null`, `undefined`, `NaN`, a function) land in neither half:
 *   coercing them would put a value in `env` that was never a variable, and
 *   treating them as a binding would hand a caller something with no methods.
 *
 * @param env - The record the Worker's `env` provides
 * @returns The text variables and the object bindings, separated
 * @example
 * ```typescript
 * const { vars, bindings } = splitWorkerEnv({
 *   API_KEY: 'k',
 *   PORT: 8787,
 *   LIMITS: { body: 1000 },
 *   CACHE: kvNamespace,
 * });
 * // vars     → { API_KEY: 'k', PORT: '8787', LIMITS: '{"body":1000}' }
 * // bindings → { LIMITS: { body: 1000 }, CACHE: kvNamespace }
 * ```
 * @since 0.2.0
 */
export function splitWorkerEnv(env: Readonly<Record<string, unknown>>): SplitWorkerEnv {
  const vars: Record<string, string> = {};
  const bindings: Record<string, object> = {};

  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') {
      vars[key] = value;
      continue;
    }
    if (typeof value === 'boolean') {
      vars[key] = String(value);
      continue;
    }
    if (typeof value === 'number') {
      // Only a finite number has a text the platform itself would show.
      if (Number.isFinite(value)) vars[key] = String(value);
      continue;
    }
    if (typeof value !== 'object' || value === null) continue;
    bindings[key] = value;
    if (!isPlainOrArray(value)) continue;
    const json = jsonTextOf(value);
    if (json !== undefined) vars[key] = json;
  }

  return { vars, bindings };
}

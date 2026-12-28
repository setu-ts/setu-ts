/** Inclusive bounds and representation rules for a numeric option.
 * @since 0.15.0
 */
export interface NumberRange {
  /** Inclusive lower bound. */
  readonly min?: number;
  /** Inclusive upper bound. */
  readonly max?: number;
  /** Require whole numbers. */
  readonly integer?: boolean;
  /** Allow positive Infinity. */
  readonly infinity?: boolean;
}

type Callable = (...args: never[]) => unknown;

/** Reads options without coercion. Absent options return the configured absence type.
 * @since 0.15.0
 */
export interface OptionChecks<Absent> {
  /** Requires a boolean. */
  boolean(name: string, value: unknown): boolean | Absent;
  /** Requires one of the listed words. */
  oneOf<const T extends string>(name: string, value: unknown, allowed: readonly T[]): T | Absent;
  /** Requires non-empty text with clean edges. */
  text(name: string, value: unknown): string | Absent;
  /** Requires a leading slash and no control characters. */
  path(name: string, value: unknown): string | Absent;
  /** Requires a number in the supplied range. */
  number(name: string, value: unknown, range?: NumberRange): number | Absent;
  /** Requires a whole number within the timer bounds. */
  timerMs(name: string, value: unknown, options?: { readonly zero?: boolean }): number | Absent;
  /** Requires an array of text values. */
  textList(name: string, value: unknown): readonly string[] | Absent;
  /** Requires an array of paths or regular expressions. */
  pathPatterns(name: string, value: unknown): readonly (string | RegExp)[] | Absent;
  /** Requires an array of numbers in the supplied range. */
  numberList(name: string, value: unknown, range?: NumberRange): readonly number[] | Absent;
  /** Requires a function. */
  func<T extends Callable>(name: string, value: T | null | undefined): T | Absent;
  /** Requires an array of functions. */
  functionList<T extends Callable>(
    name: string,
    value: readonly T[] | null | undefined,
  ): readonly T[] | Absent;
  /**
   * Requires an object and returns it without copying. Refuses lists, promises
   * and other objects with a `then` method, buffer views, and the built-in
   * values `Map`, `Set`, `Date`, `RegExp`, `Error` and the like. An instance of
   * your own class is accepted, also when it extends `Map`, `Set` or `Error`,
   * but not when it extends a list, a promise or a buffer view.
   */
  object<T extends object>(name: string, value: T | null | undefined): T | Absent;
  /** Requires a plain object with valid text keys. */
  record<V>(
    name: string,
    value: Readonly<Record<string, V>> | null | undefined,
  ): Readonly<Record<string, V>> | Absent;
}

const BAD_TEXT_EDGE = /^[\p{Cc}\p{Cf}\p{White_Space}]|[\p{Cc}\p{Cf}\p{White_Space}]$/u;
const CONTROL = /\p{Cc}/u;
const MAX_TIMER_MS = 2_147_483_647;
const TEXT_RULE = 'a non-empty string with clean edges';
const PATH_RULE = 'a path starting with /, with clean edges and no control characters';
const TEXT_REMEDY = 'Supply text without white space, control or format characters at either edge.';
const PATH_REMEDY = 'Supply an absolute path without control characters or trailing white space.';
const NUMBER_REMEDY = 'Convert environment text yourself with Number(value) and check the bounds.';
const LIST_REMEDY = 'For one entry, use [value].';

/** Observes a refused promise. Any other thenable is left alone: reading it may start its work. */
function observeRefused(value: unknown): void {
  try {
    void Promise.prototype.then.call(value, undefined, ignore);
  } catch {
    // Not a promise.
  }
}

function readThen(value: unknown): unknown {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function'))
    return undefined;
  return (value as { readonly then?: unknown }).then;
}

/** Describes the kind of a refused value for diagnostics without including its contents.
 * A refused promise is observed, because its later rejection has no other reader.
 * @param value - The received value
 * @returns A short description of its kind
 * @since 0.15.0
 */
export function describeValueKind(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return value === '' ? 'an empty string' : 'a string';
    case 'number':
      return Number.isNaN(value) ? 'NaN' : 'a number';
    case 'boolean':
      return 'a boolean';
    case 'bigint':
      return 'a bigint';
    case 'symbol':
      return 'a symbol';
    default:
      try {
        if (Array.isArray(value)) return 'a list';
        observeRefused(value);
        if (typeof readThen(value) === 'function') return 'a promise';
      } catch {
        // An unreadable object still has a kind.
      }
      return typeof value === 'function' ? 'a function' : 'an object';
  }
}

/** The most entries {@linkcode observeRefusedInput} reads, so a refusal stays cheap. */
const MAX_OBSERVED_ENTRIES = 100_000;

/**
 * Reads the later failure of a refused value that is a promise, and of the
 * promises inside its lists and plain objects. It reads at most 100,000
 * entries, plain objects before lists, so long lists of numbers do not use up
 * the limit first. It calls no getter and does not look into an instance of a
 * class: pass the values already read from one in a list.
 *
 * @param value - The refused value
 * @since 0.15.0
 */
export function observeRefusedInput(value: unknown): void {
  const seen = new Set<object>();
  const records: object[] = [];
  const lists: object[] = [];
  const add = (member: unknown): void => {
    if (member === null || (typeof member !== 'object' && typeof member !== 'function')) return;
    try {
      if (!Array.isArray(member) && !isPlainRecord(member)) {
        observeRefused(member);
      } else if (!seen.has(member)) {
        seen.add(member);
        (Array.isArray(member) ? lists : records).push(member);
      }
    } catch {
      // An unreadable value holds nothing that can be observed.
    }
  };
  add(value);
  let left = MAX_OBSERVED_ENTRIES;
  let nextRecord = 0;
  let nextList = 0;
  while (left > 0) {
    const container = records[nextRecord] ?? lists[nextList];
    if (container === undefined) return;
    if (nextRecord < records.length) nextRecord += 1;
    else nextList += 1;
    try {
      const keys = Array.isArray(container) ? undefined : Object.keys(container);
      const count = Math.min(left, keys?.length ?? (container as unknown[]).length);
      left -= count;
      for (let index = 0; index < count; index += 1) {
        add(Object.getOwnPropertyDescriptor(container, keys?.[index] ?? index)?.value);
      }
    } catch {
      // An unreadable container holds nothing that can be observed.
    }
  }
}

function cleanText(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !BAD_TEXT_EDGE.test(value);
}

function cleanPath(value: unknown): value is string {
  return cleanText(value) && value.startsWith('/') && !CONTROL.test(value);
}

function isRegExp(value: unknown): value is RegExp {
  try {
    if (Object.prototype.toString.call(value) !== '[object RegExp]') return false;
    // The source getter checks the internal slots even if an object supplies a tag.
    Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')!.get!.call(value);
    return value !== RegExp.prototype;
  } catch {
    return false;
  }
}

/** Built-in values that are objects and never hold named options. */
const VALUE_TAGS: ReadonlySet<string> = new Set(
  (
    'Array Boolean Number String Symbol BigInt Date RegExp Error Map Set WeakMap WeakSet ' +
    'Promise ArrayBuffer SharedArrayBuffer DataView'
  )
    .split(' ')
    .map((tag) => `[object ${tag}]`),
);

/** Whether an application's own class made `value`, such as a store that extends `Map`. */
function isOwnClass(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  const made: unknown =
    prototype === null
      ? undefined
      : Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
  return (
    typeof made === 'function' &&
    !/\{\s*\[native code\]\s*\}\s*$/.test(Function.prototype.toString.call(made))
  );
}

function isOptionsObject<T extends object>(value: T | null | undefined): value is T {
  if (value === null || typeof value !== 'object') return false;
  try {
    // A class may name its own tag and a module namespace has one, so only
    // the tags of built-in values are refused. An instance of a class that
    // extends one of them is accepted, except a list, a promise, or a view
    // of a buffer such as `DataView`.
    return (
      !Array.isArray(value) &&
      (!VALUE_TAGS.has(Object.prototype.toString.call(value)) || isOwnClass(value)) &&
      !ArrayBuffer.isView(value) &&
      typeof readThen(value) !== 'function'
    );
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: object | null = Object.getPrototypeOf(value);
  return (
    proto === null ||
    (Object.getPrototypeOf(proto) === null && Object.hasOwn(proto, 'hasOwnProperty'))
  );
}

type ErrorKind = 'type' | 'range';
type BuildError = (message: string, kind: ErrorKind) => Error;

/** Creates owner-labelled optional and required checks. Lists and records are frozen shallow copies.
 * @param owner - Label used in errors
 * @param settings - Optional error factory
 * @returns The optional checks and their required equivalents
 * @since 0.15.0
 */
export function optionChecks(
  owner: string,
  settings?: { readonly error?: (message: string, kind: 'type' | 'range') => Error },
): OptionChecks<undefined> & { readonly required: OptionChecks<never> } {
  const error: BuildError =
    settings?.error ??
    ((message, kind) => (kind === 'range' ? new RangeError(message) : new TypeError(message)));

  function refuse(
    name: string,
    value: unknown,
    rule: string,
    remedy: string,
    kind: ErrorKind = 'type',
  ): never {
    // Only a value outside a number's range is shown: elsewhere a number may be a mistyped secret.
    const received =
      kind === 'range' && !Number.isNaN(value) ? `the number ${value}` : describeValueKind(value);
    throw error(`${owner}: '${name}' must be ${rule}; received ${received}. ${remedy}`, kind);
  }

  function numberRule(range: NumberRange = {}): string {
    return `${range.integer ? 'a whole number' : 'a number'}${
      range.min === undefined
        ? ''
        : range.min === Number.MIN_VALUE
          ? ' above 0'
          : ` at least ${range.min}`
    }${range.max === undefined ? '' : ` at most ${range.max}`}${
      range.infinity ? ' (or Infinity)' : ' (finite)'
    }`;
  }

  function numberValue(
    name: string,
    value: unknown,
    range: NumberRange = {},
    remedy = NUMBER_REMEDY,
  ): number {
    if (typeof value !== 'number') return refuse(name, value, numberRule(range), remedy);
    if (value === Infinity && range.infinity) return value;
    if (
      !Number.isFinite(value) ||
      (range.integer && !Number.isInteger(value)) ||
      (range.min !== undefined && value < range.min) ||
      (range.max !== undefined && value > range.max)
    ) {
      return refuse(name, value, numberRule(range), remedy, 'range');
    }
    return value;
  }

  function build<Absent>(
    absent: (name: string, rule: string, remedy: string) => Absent,
  ): OptionChecks<Absent> {
    function checked<T>(
      name: string,
      value: unknown,
      rule: string,
      remedy: string,
      validate: (value: unknown) => value is T,
    ): T | Absent {
      if (value === undefined) return absent(name, rule, remedy);
      if (!validate(value)) return refuse(name, value, rule, remedy);
      return value;
    }

    function list<T>(
      name: string,
      value: unknown,
      rule: string,
      entry: (name: string, value: unknown) => T,
    ): readonly T[] | Absent {
      if (value === undefined) return absent(name, rule, LIST_REMEDY);
      if (!Array.isArray(value)) return refuse(name, value, rule, LIST_REMEDY);
      const items: unknown[] = [];
      for (let index = 0, length = value.length; index < length; index++) {
        items.push(Object.hasOwn(value, index) ? value[index] : undefined);
      }
      try {
        return Object.freeze(items.map((item, index) => entry(`${name}[${index}]`, item)));
      } catch (refusal) {
        // One entry is named; the promises among all of them are observed.
        observeRefusedInput(items);
        throw refusal;
      }
    }

    function entry<T>(
      name: string,
      value: unknown,
      rule: string,
      validate: (value: unknown) => value is T,
    ): T {
      return validate(value) ? value : refuse(name, value, rule, LIST_REMEDY);
    }

    return {
      boolean: (name, value) =>
        checked(
          name,
          value,
          'a boolean',
          "Convert environment text yourself, for example value === 'true'.",
          (item): item is boolean => typeof item === 'boolean',
        ),
      oneOf: (name, value, allowed) => {
        if (typeof value === 'string') {
          const match = allowed.find((word) => word === value);
          if (match !== undefined) return match;
        }
        const rule = `one of ${allowed.map((word) => `'${word}'`).join(', ')}`;
        const remedy = 'Use one of the listed words.';
        return value === undefined ? absent(name, rule, remedy) : refuse(name, value, rule, remedy);
      },
      text: (name, value) => checked(name, value, TEXT_RULE, TEXT_REMEDY, cleanText),
      path: (name, value) => checked(name, value, PATH_RULE, PATH_REMEDY, cleanPath),
      number: (name, value, range) =>
        value === undefined
          ? absent(name, numberRule(range), NUMBER_REMEDY)
          : numberValue(name, value, range),
      timerMs: (name, value, options) => {
        const min = options?.zero === true ? 0 : 1;
        return value === undefined
          ? absent(name, `a whole number from ${min} to ${MAX_TIMER_MS}`, NUMBER_REMEDY)
          : numberValue(name, value, { min, max: MAX_TIMER_MS, integer: true });
      },
      textList: (name, value) =>
        list(name, value, 'a list of strings with clean edges', (key, item) =>
          entry(key, item, TEXT_RULE, cleanText),
        ),
      pathPatterns: (name, value) =>
        list(name, value, 'a list of paths or regular expressions', (key, item) =>
          entry(
            key,
            item,
            `${PATH_RULE} or a regular expression`,
            (candidate): candidate is string | RegExp =>
              cleanPath(candidate) || isRegExp(candidate),
          ),
        ),
      numberList: (name, value, range) =>
        list(name, value, 'a list of numbers', (key, item) =>
          numberValue(key, item, range, `${LIST_REMEDY} ${NUMBER_REMEDY}`),
        ),
      func: <T extends Callable>(name: string, value: T | null | undefined): T | Absent =>
        checked(
          name,
          value,
          'a function',
          'Supply a callback.',
          (item): item is T => typeof item === 'function',
        ),
      functionList: <T extends Callable>(
        name: string,
        value: readonly T[] | null | undefined,
      ): readonly T[] | Absent =>
        list(name, value, 'a list of functions', (key, item) =>
          entry(
            key,
            item,
            'a function',
            (candidate): candidate is T => typeof candidate === 'function',
          ),
        ),
      object: <T extends object>(name: string, value: T | null | undefined): T | Absent =>
        checked(
          name,
          value,
          'an options object',
          'Supply an object with named options.',
          (candidate): candidate is T => isOptionsObject(candidate as T | null | undefined),
        ),
      record: <V>(
        name: string,
        value: Readonly<Record<string, V>> | null | undefined,
      ): Readonly<Record<string, V>> | Absent => {
        const rule = 'a plain object with non-empty text keys with clean edges';
        const remedy = 'Supply an object literal or a null-prototype record.';
        if (value === undefined) return absent(name, rule, remedy);
        if (!isPlainRecord(value)) return refuse(name, value, rule, remedy);
        const copy: Record<string, V> = {};
        for (const key of Object.getOwnPropertyNames(value)) {
          if (!cleanText(key)) return refuse(`${name} key`, key, TEXT_RULE, TEXT_REMEDY);
          Object.defineProperty(copy, key, {
            enumerable: Object.getOwnPropertyDescriptor(value, key)?.enumerable ?? false,
            value: value[key],
          });
        }
        return Object.freeze(copy);
      },
    };
  }

  return {
    ...build(() => undefined),
    required: build((name, rule, remedy) => refuse(name, undefined, rule, remedy)),
  };
}

function ignore(): void {
  // The caller has no consumer for this failure.
}

/** Runs a callback in the background and reports its failure once.
 * @param run - Callback to invoke immediately
 * @param report - Sink for thrown or rejected values; failures in the sink are dropped
 * @returns Nothing
 * @since 0.15.0
 */
export function observeCallback(run: () => unknown, report: (error: unknown) => unknown): void {
  const failed = (error: unknown): void => {
    try {
      void Promise.resolve(report(error)).catch(ignore);
    } catch {
      // Failure reporting is best effort.
    }
  };
  try {
    const result = run();
    if (result !== undefined) void Promise.resolve(result).catch(failed);
  } catch (error) {
    failed(error);
  }
}

/** Reads the answers of one application callback.
 * @since 0.15.0
 */
export interface CallbackAnswers {
  /** Returns a boolean answer or logs and falls back. An explicit undefined answer can be configured. */
  yesNo(answer: unknown, otherwise: boolean, whenUndefined?: boolean): boolean;
  /** Requires a non-blank string. */
  text(answer: unknown): string;
  /** Requires a synchronous answer. */
  sync<T>(answer: T): T;
}

function observeThenable(value: unknown): boolean {
  let then: unknown;
  try {
    then = readThen(value);
  } catch {
    return true;
  }
  if (typeof then !== 'function') return false;
  // Attach the rejection handler before returning control to the caller.
  void new Promise((resolve, reject) => {
    Reflect.apply(then, value, [resolve, reject]);
  }).catch(ignore);
  return true;
}

/** Creates answer checks with per-callback warning suppression.
 * @param owner - Label used in diagnostics
 * @param callback - Callback name
 * @param logger - Optional call-time logger accessor
 * @returns Checks for the callback's answers
 * @since 0.15.0
 */
export function callbackAnswers(
  owner: string,
  callback: string,
  logger?: () => { warn(message: string): void; debug(message: string): void } | undefined,
): CallbackAnswers {
  const label = `${owner}: '${callback}' callback`;
  let warned = false;
  return {
    yesNo(answer, otherwise, whenUndefined): boolean {
      if (typeof answer === 'boolean') return answer;
      if (answer === undefined && whenUndefined !== undefined) return whenUndefined;
      const kind = observeThenable(answer) ? 'a promise' : describeValueKind(answer);
      const message = `${label} must return a boolean; received ${kind}. Using ${otherwise}.`;
      const level = warned ? 'debug' : 'warn';
      warned = true;
      observeCallback(() => logger?.()?.[level](message), ignore);
      return otherwise;
    },
    text(answer): string {
      observeThenable(answer);
      if (typeof answer !== 'string' || answer.trim() === '') {
        throw new TypeError(`${label} must return a non-blank string.`);
      }
      return answer;
    },
    sync<T>(answer: T): T {
      if (observeThenable(answer)) throw new TypeError(`${label} must return synchronously.`);
      return answer;
    },
  };
}

import type { OptionChecks } from '../../src/checks.ts';

/** A labelled factory for one test input. Each call creates a fresh mutable value or promise. */
export interface OddValue {
  readonly label: string;
  readonly make: () => unknown;
}

class OddInstance {}

/** Marker used in received values to test that messages omit their contents. */
export const ODD_VALUE_MARKER: string = 's3cret-marker';

/** A rejected promise that nobody has to handle: the checks refuse it without waiting for it. */
function rejecting(): Promise<never> {
  const promise = Promise.reject(new Error(ODD_VALUE_MARKER));
  promise.catch(() => undefined);
  return promise;
}

/** Inputs to exercise against option boundaries. */
export const oddValues: readonly OddValue[] = [
  { label: 'undefined', make: () => undefined },
  { label: 'null', make: () => null },
  { label: 'empty text', make: () => '' },
  { label: 'blank text', make: () => ' \t' },
  { label: 'zero', make: () => 0 },
  { label: 'negative', make: () => -1 },
  { label: 'fraction', make: () => 1.5 },
  { label: 'NaN', make: () => NaN },
  { label: 'Infinity', make: () => Infinity },
  { label: 'negative Infinity', make: () => -Infinity },
  { label: 'numeric text', make: () => '60' },
  { label: 'true text', make: () => 'true' },
  { label: 'false text', make: () => 'false' },
  { label: 'true', make: () => true },
  { label: 'false', make: () => false },
  { label: 'one', make: () => 1 },
  { label: 'boxed boolean', make: () => new Boolean(true) },
  { label: 'bigint', make: () => 1n },
  { label: 'symbol', make: () => Symbol(ODD_VALUE_MARKER) },
  { label: 'empty list', make: () => [] },
  { label: 'empty text entry', make: () => [''] },
  { label: 'entry with leading space', make: () => [' a'] },
  { label: 'hole', make: () => new Array<unknown>(1) },
  { label: 'undefined entry', make: () => [undefined] },
  { label: 'null entry', make: () => [null] },
  { label: 'empty record', make: () => ({}) },
  { label: 'map', make: () => new Map([[ODD_VALUE_MARKER, ODD_VALUE_MARKER]]) },
  { label: 'class instance', make: () => new OddInstance() },
  { label: 'function', make: () => () => undefined },
  { label: 'resolving promise', make: () => Promise.resolve(ODD_VALUE_MARKER) },
  { label: 'rejecting promise', make: rejecting },
  { label: 'marked text', make: () => ODD_VALUE_MARKER },
  { label: 'text with trailing format character', make: () => `${ODD_VALUE_MARKER}\u200b` },
  { label: 'path with control character', make: () => `/${ODD_VALUE_MARKER}\u0085/x` },
  { label: 'marked list', make: () => [ODD_VALUE_MARKER] },
  { label: 'marked invalid entry', make: () => [` ${ODD_VALUE_MARKER}`] },
  { label: 'marked invalid key', make: () => ({ [` ${ODD_VALUE_MARKER}`]: ODD_VALUE_MARKER }) },
  { label: 'marked record', make: () => ({ [ODD_VALUE_MARKER]: ODD_VALUE_MARKER }) },
];

type Kind = keyof OptionChecks<never>;

const accepted: Readonly<Record<Kind, readonly string[]>> = {
  boolean: ['true', 'false'],
  oneOf: [],
  text: ['numeric text', 'true text', 'false text', 'marked text', 'path with control character'],
  path: [],
  number: ['zero', 'negative', 'fraction', 'one'],
  timerMs: ['one'],
  textList: ['empty list', 'marked list'],
  pathPatterns: ['empty list'],
  numberList: ['empty list'],
  func: ['function'],
  functionList: ['empty list'],
  object: ['empty record', 'class instance', 'marked invalid key', 'marked record'],
  record: ['empty record', 'marked record'],
};

/**
 * Returns the labelled values refused by a method using its default bounds.
 * The table treats undefined as required and uses words outside the fixtures for oneOf.
 * Pass accepted labels to omit values explicitly permitted by the option under test.
 */
export function refusedValues(kind: Kind, accept: readonly string[] = []): readonly OddValue[] {
  return oddValues.filter(
    ({ label }) => !accepted[kind].includes(label) && !accept.includes(label),
  );
}

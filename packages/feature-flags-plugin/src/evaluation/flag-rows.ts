/**
 * Reads stored flag definitions. Every provider keeps only the rows that pass
 * {@linkcode readFlagRow}, so a malformed row is off for everyone and never
 * reaches a request. Internal: not exported from `src/index.ts`.
 *
 * @module
 */
import { describeValueKind, observeRefusedInput, optionChecks } from '@setu-ts/common';
import type { FlagDefinition } from '../interfaces/index.ts';

/** Every refusal names the package directory. */
const checks = optionChecks('feature-flags-plugin');

/**
 * Reads an optional list of ids. Any text is an id: one that is blank or
 * padded matches nobody and does not make the definition malformed.
 */
function readIds(location: string, value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  // `Array.from` reads a hole as `undefined`, which is not text.
  if (Array.isArray(value)) {
    const ids: readonly unknown[] = Array.from(value as readonly unknown[]);
    if (ids.every((id): id is string => typeof id === 'string')) return Object.freeze(ids);
    // One entry is named; the promises among all of them are observed.
    observeRefusedInput(ids);
    const atFault = ids.find((id) => typeof id !== 'string');
    throw new TypeError(
      `feature-flags-plugin: '${location}' must be a list of strings; received a list holding ` +
        `another value; the first one is ${describeValueKind(atFault)}.`,
    );
  }
  throw new TypeError(
    `feature-flags-plugin: '${location}' must be a list of strings; received ${describeValueKind(value)}.`,
  );
}

/**
 * Reads one flag definition: a boolean `enabled`, a finite `percentage`, and
 * lists of strings `users` and `tenants`.
 *
 * @param location - The option path of the row, for the message
 * @param row - The received row
 * @returns The checked, frozen definition
 * @throws {TypeError} When the row is not an object or a member is not of its form
 * @throws {RangeError} When `percentage` is not a finite number
 * @since 0.15.0
 */
export function readFlagRow(location: string, row: unknown): FlagDefinition {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) {
    throw new TypeError(
      `feature-flags-plugin: '${location}' must be a plain object with a boolean 'enabled'; ` +
        `received ${describeValueKind(row)}.`,
    );
  }
  // The row is a non-array object; its members are read once, each checked.
  const source = row as Readonly<Record<string, unknown>>;
  const enabled = checks.required.boolean(`${location}.enabled`, source.enabled);
  const percentage = checks.number(`${location}.percentage`, source.percentage);
  const users = readIds(`${location}.users`, source.users);
  const tenants = readIds(`${location}.tenants`, source.tenants);
  return Object.freeze({
    enabled,
    ...(percentage !== undefined && { percentage }),
    ...(users !== undefined && { users }),
    ...(tenants !== undefined && { tenants }),
  });
}

/**
 * Reads a flag map whose keys are the flag names. Each malformed row is left
 * out: its refusal, which names the flag and the member, is passed to
 * `onProblem`, or thrown when no `onProblem` is given.
 *
 * @param location - The option path of the map, for the message
 * @param flags - The received map
 * @param onProblem - Receives the refusal of each malformed row
 * @returns The checked rows, frozen, each an own property of the map
 * @throws {TypeError} When the map is not an object, or a row is malformed and no `onProblem` is given
 * @since 0.15.0
 */
export function readFlagMap(
  location: string,
  flags: unknown,
  onProblem?: (problem: string) => void,
): Readonly<Record<string, FlagDefinition>> {
  // Any flag name is a key of the map, so the names themselves are not checked.
  const source = checks.required.object(location, flags as Readonly<Record<string, unknown>>);
  const result: Record<string, FlagDefinition> = {};
  for (const flag of Object.keys(source)) {
    try {
      const row = readFlagRow(`${location}[${JSON.stringify(flag)}]`, source[flag]);
      // Defined as an own property, so a flag named `__proto__` is stored.
      Object.defineProperty(result, flag, { value: row, enumerable: true });
    } catch (error) {
      // A row refused by a type or a range is a problem to report, not a failed load.
      if (
        onProblem === undefined ||
        (!(error instanceof TypeError) && !(error instanceof RangeError))
      ) {
        throw error;
      }
      onProblem(error.message);
    }
  }
  return Object.freeze(result);
}

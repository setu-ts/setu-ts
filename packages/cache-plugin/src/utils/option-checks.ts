/**
 * The checks this package makes on what it is given.
 *
 * @module
 */
import { describeValueKind, optionChecks } from '@setu-ts/common';

/** The checks for this package's own options. */
export const checks: ReturnType<typeof optionChecks> = optionChecks('cache-plugin');

/**
 * Checks text that may be empty.
 *
 * @param name - The option, as the caller writes it
 * @param value - The value as given
 * @returns The value
 * @throws {TypeError} When it is neither text nor `undefined`
 */
export function anyText(name: string, value: string | undefined): string | undefined {
  return value === undefined ? undefined : requiredText(name, value);
}

/**
 * Checks text that may be empty but not left out.
 *
 * @param name - The argument, as the caller writes it
 * @param value - The value as given
 * @returns The value
 * @throws {TypeError} When it is no text
 */
export function requiredText(name: string, value: string): string {
  if (typeof value === 'string') return value;
  throw new TypeError(
    `cache-plugin: '${name}' must be text; received ${describeValueKind(value)}.`,
  );
}

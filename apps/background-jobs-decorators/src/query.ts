/**
 * Query-string parsing shared by the example's routes.
 *
 * @module
 */
import { badRequest } from '@setu-ts/exceptions';

/**
 * Plain decimal digits only. `Number()` alone would read an empty value as 0,
 * `0x5` as 5 and `1e3` as 1000, and would ignore surrounding whitespace.
 * Leading zeros are allowed, and a value too long for a number fails the
 * range check.
 */
const DIGITS = /^[0-9]+$/;

/**
 * Reads a whole-number query parameter.
 *
 * @param value - The raw parameter, or `undefined` when absent
 * @param name - The parameter's name, for the refusal
 * @param fallback - Returned when the parameter is absent
 * @param min - The smallest accepted value
 * @param max - The largest accepted value
 * @returns The parsed value
 * @throws {HttpError} 400 when the value is not plain decimal digits, or is out of range
 */
export function wholeNumber(
  value: string | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  const parsed = DIGITS.test(value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw badRequest(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return parsed;
}

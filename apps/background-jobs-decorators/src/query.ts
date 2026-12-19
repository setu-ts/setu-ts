/**
 * Query-string parsing shared by the example's routes.
 *
 * @module
 */
import { badRequest } from '@setu-ts/exceptions';

/**
 * Reads a whole-number query parameter.
 *
 * @param value - The raw parameter, or `undefined` when absent
 * @param name - The parameter's name, for the refusal
 * @param fallback - Returned when the parameter is absent
 * @param min - The smallest accepted value
 * @param max - The largest accepted value
 * @returns The parsed value
 * @throws {HttpError} 400 when the value is not a whole number in range
 */
export function wholeNumber(
  value: string | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw badRequest(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return parsed;
}

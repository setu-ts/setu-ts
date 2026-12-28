import { optionChecks } from '@setu-ts/common';
import type { PathPattern } from '@setu-ts/common';

/** Shared localization option checks. @since 0.15.0 */
export const checks: ReturnType<typeof optionChecks> = optionChecks('localization-plugin');

/**
 * Reads a locale source name: `false` turns the source off, `undefined` leaves
 * it to the caller's default, and any other value must be a name.
 *
 * @param name - The option name, for the refusal message
 * @param value - The configured value
 * @returns The name, `false`, or `undefined` when left out
 * @throws {TypeError} If the value is neither `false` nor a non-empty string
 * @since 0.15.0
 */
export function readSourceName(name: string, value: unknown): string | false | undefined {
  if (value === undefined || value === false) {
    return value;
  }
  return checks.required.text(name, value);
}

/** The checked `query`, `cookie` and `exclude` settings of a locale middleware. */
export interface MiddlewareSettings {
  /** The query parameter name, `false` when disabled, or `undefined` when left out. */
  readonly query: string | false | undefined;
  /** The cookie name, `false` when disabled, or `undefined` when left out. */
  readonly cookie: string | false | undefined;
  /** The excluded paths, or `undefined` when left out. */
  readonly exclude: readonly PathPattern[] | undefined;
}

/**
 * Reads the `query`, `cookie` and `exclude` members of a middleware options
 * object, naming them under `prefix` (`''` for `localeMiddleware`, `'middleware.'`
 * for the plugin's `middleware` object).
 *
 * @param settings - The object holding the members
 * @param prefix - The name prefix for refusal messages
 * @returns The checked settings, preserving `undefined` for left-out members
 * @throws {TypeError | RangeError} If a member is malformed
 * @since 0.15.0
 */
export function readMiddlewareSettings(
  settings: Readonly<{
    readonly query?: unknown;
    readonly cookie?: unknown;
    readonly exclude?: unknown;
  }>,
  prefix: string,
): MiddlewareSettings {
  return {
    query: readSourceName(`${prefix}query`, settings.query),
    cookie: readSourceName(`${prefix}cookie`, settings.cookie),
    exclude: checks.pathPatterns(`${prefix}exclude`, settings.exclude),
  };
}

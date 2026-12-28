/**
 * Input sanitizer — pure string transforms for untrusted user input.
 *
 * Exposes a {@linkcode SanitizationRules} configuration shape and two convenience
 * functions: {@linkcode sanitize} (one-shot) and {@linkcode createSanitizer} (factory).
 *
 * @module
 */

import { describeValueKind, optionChecks } from '@setu-ts/common';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Configuration for sanitizing a string value.
 *
 * All options are optional and composable. When multiple options are
 * enabled they are applied in a fixed, deterministic order:
 * trim → case → pattern → stripTags → htmlEncode → maxLength.
 *
 * Each member is checked when the sanitizer is created. The five switches are
 * booleans. `allowedTags` is a list of tag names: `[]` removes every tag, and
 * a list leaves only the tags it names. `maxLength` is a whole number of
 * characters, `0` or more. A member that is present must be of its type:
 * `null`, and a text spelling of a value (`'true'`, `'60'`), are refused by a
 * `TypeError` or `RangeError` that names the member.
 *
 * @since 0.1.0
 */
export interface SanitizationRules {
  /** A boolean: encode HTML entities (`<`, `>`, `&`, `"`, `'`). */
  htmlEncode?: boolean;
  /** A boolean: remove all HTML tags. */
  stripTags?: boolean;
  /**
   * A list of tag names. Keep only the listed tags and remove every other;
   * `[]` removes every tag.
   */
  allowedTags?: string[];
  /** A whole number of characters, `0` or more: truncate the string to this length (applied after other transforms). */
  maxLength?: number;
  /**
   * A regular expression. Replace the entire string with an empty string if it
   * does not match. The expression is tested from its start on every call,
   * whatever its flags.
   */
  pattern?: RegExp;
  /** A boolean: trim leading and trailing whitespace. */
  trim?: boolean;
  /** A boolean: convert the string to lowercase. */
  toLowerCase?: boolean;
  /** A boolean: convert the string to uppercase. */
  toUpperCase?: boolean;
}

const checks = optionChecks('validation-plugin');

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

/**
 * Sanitize a single string value with the given rules.
 *
 * @param input - The raw string to sanitize
 * @param rules - The sanitization rules to apply
 * @returns The sanitized string
 * @throws {TypeError} When a rule is not of its documented type
 * @throws {RangeError} When `maxLength` is not a whole number of `0` or more
 */
export function sanitize(input: string, rules: SanitizationRules): string {
  const fn = createSanitizer(rules);
  return fn(input);
}

/**
 * Create a sanitization function that applies the given rules to each call.
 *
 * @param rules - The sanitization rules to apply
 * @returns A function that sanitizes a string with the configured rules
 * @throws {TypeError} When a rule is not of its documented type
 * @throws {RangeError} When `maxLength` is not a whole number of `0` or more
 */
export function createSanitizer(rules: SanitizationRules): (input: string) => string {
  rules = checks.required.object('rules', rules);
  const trim = checks.boolean('trim', rules.trim) === true;
  const toLowerCase = checks.boolean('toLowerCase', rules.toLowerCase) === true;
  const toUpperCase = checks.boolean('toUpperCase', rules.toUpperCase) === true;
  const stripTags = checks.boolean('stripTags', rules.stripTags) === true;
  const htmlEncode = checks.boolean('htmlEncode', rules.htmlEncode) === true;
  const allowedTags = checks.textList('allowedTags', rules.allowedTags);
  const maxLength = checks.number('maxLength', rules.maxLength, { min: 0, integer: true });
  const pattern = rules.pattern;
  if (pattern !== undefined && !(pattern instanceof RegExp)) {
    throw new TypeError(
      `validation-plugin: 'pattern' must be a regular expression; received ${describeValueKind(pattern)}. Supply a RegExp such as /^[a-z]+$/.`,
    );
  }
  // A copy of the caller's expression, so each test starts where the first one
  // did and the caller's `lastIndex` is left alone.
  const matcher = pattern === undefined ? undefined : new RegExp(pattern);
  const keep =
    allowedTags === undefined || allowedTags.length === 0
      ? undefined
      : new Set(allowedTags.map((tag) => tag.toLowerCase()));

  return (input: string) => {
    let value = input;

    // 1. Trim
    if (trim) {
      value = value.trim();
    }

    // 2. Case transforms
    if (toLowerCase) {
      value = value.toLowerCase();
    }
    if (toUpperCase) {
      value = value.toUpperCase();
    }

    // 3. Pattern guard (reject if no match)
    if (matcher !== undefined) {
      matcher.lastIndex = 0;
      if (!matcher.test(value)) {
        value = '';
      }
    }

    // 4. Strip HTML tags
    if (allowedTags !== undefined) {
      value = keep === undefined ? stripAllTags(value) : keepAllowedTags(value, keep);
    } else if (stripTags) {
      value = stripAllTags(value);
    }

    // 5. HTML encode
    if (htmlEncode) {
      value = encodeHtml(value);
    }

    // 6. Truncate to maxLength (final step)
    if (maxLength !== undefined && value.length > maxLength) {
      value = value.slice(0, maxLength);
    }

    return value;
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Encode HTML entity characters.
 */
function encodeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

/**
 * Strip all HTML tags from the string.
 */
function stripAllTags(value: string): string {
  return value.replace(/<[^>]*>/g, '');
}

/**
 * Remove all HTML tags except the ones explicitly allowed.
 *
 * @param value - The string to strip
 * @param lowerAllowed - The allowed tag names, in lower case
 */
function keepAllowedTags(value: string, lowerAllowed: ReadonlySet<string>): string {
  return value.replace(/<([^>]+)>/g, (match, inner) => {
    const tagMatch = inner.match(/^\/?(\w+)/);
    if (!tagMatch) {
      return match;
    }
    const tagName = tagMatch[1].toLowerCase();
    if (lowerAllowed.has(tagName)) {
      return match;
    }
    return '';
  });
}

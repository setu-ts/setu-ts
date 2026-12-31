/**
 * ConfigValidator — validates configuration against a structural schema.
 *
 * Accepts a schema object with a `parse(input: unknown): T` method compatible
 * with Zod's API. The schema's `parse()` is called once at startup after
 * merging and expansion, and the parsed output is stored as the configuration
 * snapshot. This preserves Zod coercions and defaults.
 *
 * @module
 */

/**
 * Minimal structural schema interface compatible with Zod's `parse(unknown)`
 * API. Consumers supply a Zod schema without `config-plugin` depending on Zod.
 *
 * @typeParam T - The parsed output type
 * @since 0.1.0
 */
export interface StructuralSchema<T> {
  /**
   * Parses and validates the input, applying coercions and defaults.
   *
   * @param input - The raw input to validate
   * @returns The validated and coerced output
   * @throws On validation failure
   */
  parse(input: unknown): T;
}

const MAX_LISTED_ISSUES = 10;
const ISSUE_PART_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,99}$/;
const ISSUE_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Formats the safe, value-free detail of a schema failure from its `issues`
 * list, or returns `undefined` when the error carries no usable list.
 *
 * Only the first path part and the code are shown, and only when they match
 * the bounded grammars above; issue messages and payloads never cross this
 * boundary. `issues` is read exactly once.
 *
 * @param error - The caught schema error
 * @param prefix - When set, a valid first path part is shown with this prefix
 * @returns The comma-separated detail, or `undefined` for the generic message
 * @internal
 */
export function formatValidationIssueDetail(error: unknown, prefix?: string): string | undefined {
  let issues: unknown;
  try {
    if (error === null || (typeof error !== 'object' && typeof error !== 'function')) {
      return undefined;
    }
    issues = (error as { readonly issues?: unknown }).issues;
  } catch {
    return undefined;
  }
  try {
    if (!Array.isArray(issues) || issues.length === 0) {
      return undefined;
    }
    const listed = issues.slice(0, MAX_LISTED_ISSUES).map((issue) => formatIssue(issue, prefix));
    const remaining = issues.length - listed.length;
    return listed.join(', ') + (remaining > 0 ? ` and ${remaining} more` : '');
  } catch {
    return undefined;
  }
}

function formatIssue(issue: unknown, prefix: string | undefined): string {
  if (issue === null || (typeof issue !== 'object' && typeof issue !== 'function')) {
    return '(unnamed)';
  }
  const { path, code } = issue as { readonly path?: unknown; readonly code?: unknown };
  const first: unknown = Array.isArray(path) ? path[0] : undefined;
  const name =
    typeof first === 'string' && ISSUE_PART_PATTERN.test(first)
      ? prefix === undefined
        ? first
        : `${prefix}${first}`
      : '(unnamed)';
  if (typeof code === 'string' && ISSUE_CODE_PATTERN.test(code)) {
    return `${name} (${code})`;
  }
  return name;
}

/**
 * Validates the raw configuration against the provided schema and returns the
 * validated output.
 *
 * The parsed output must be a non-null, non-array object.
 *
 * @param raw - The raw configuration (string values from env/files)
 * @param schema - The structural schema
 * @returns The validated configuration record
 * @throws {Error} If validation fails or the output is not an object
 */
export function validateConfig(
  raw: Readonly<Record<string, string>>,
  schema: StructuralSchema<unknown>,
): Record<string, unknown> {
  let parsed: unknown;

  try {
    parsed = schema.parse(raw);
  } catch (error) {
    // Schema errors may include configuration values (for example invalid
    // enum input). Never propagate their message or cause across this boundary.
    const detail = formatValidationIssueDetail(error);
    // eslint-disable-next-line preserve-caught-error -- schema errors may carry values; never attach a cause
    throw new Error(
      detail === undefined
        ? 'Configuration validation failed.'
        : `Configuration validation failed: ${detail}.`,
    );
  }

  // Require the parsed output to be a non-null, non-array object.
  if (parsed === null || parsed === undefined) {
    throw new Error('Configuration validation failed: schema output must be a non-null object.');
  }

  if (Array.isArray(parsed)) {
    throw new Error(
      'Configuration validation failed: schema output must not be an array; ' +
        'use z.object({ ... }) for configuration schemas.',
    );
  }

  if (typeof parsed !== 'object') {
    throw new Error('Configuration validation failed: schema output must be an object.');
  }

  // Convert to a plain record (Zod returns the exact shape, which is an object).
  return parsed as Record<string, unknown>;
}

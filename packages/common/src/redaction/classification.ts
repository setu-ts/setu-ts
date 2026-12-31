/**
 * Vocabulary for classifying fields before they leave the process.
 *
 * @module
 */

/** Standard classifications understood by framework redaction policies. */
export const DATA_CLASSIFICATIONS = {
  PII: 'pii',
  PHI: 'phi',
  PCI: 'pci',
  SECRET: 'secret',
} as const;

/** A standard classification or an application-defined classification. */
export type DataClassification =
  (typeof DATA_CLASSIFICATIONS)[keyof typeof DATA_CLASSIFICATIONS] | string;

/**
 * Field names whose value is a secret, each as its words. A name of several
 * words is listed in the three spellings {@linkcode spellings} makes.
 */
const SECRET_FIELD_NAMES: readonly string[] = [
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'new password',
  'old password',
  'current password',
  'confirm password',
  'password confirmation',
  'password hash',
  'hashed password',
  'user password',
  'db password',
  'database password',
  'token',
  'access token',
  'refresh token',
  'id token',
  'auth token',
  'bearer token',
  'session token',
  'csrf token',
  'reset token',
  'api token',
  'x auth token',
  'x csrf token',
  'x access token',
  'secret',
  'client secret',
  'app secret',
  'shared secret',
  'webhook secret',
  'signing secret',
  'jwt secret',
  'secret key',
  'secret access key',
  'aws secret access key',
  'api key',
  'x api key',
  'api secret',
  'access key',
  'private key',
  'signing key',
  'encryption key',
  'authorization',
  'proxy authorization',
  'credentials',
  'client assertion',
  'cookie',
  'set cookie',
  'otp',
  'totp secret',
  'recovery codes',
  'cvv',
  'cvc',
] as const;

/** A name's camelCase, snake_case and kebab-case spelling; one entry for a single word. */
function spellings(name: string): readonly string[] {
  const words = name.split(' ');
  if (words.length === 1) return words;
  const camel = words
    .map((word, index) => (index === 0 ? word : word[0]!.toUpperCase() + word.slice(1)))
    .join('');
  return [camel, words.join('_'), words.join('-')];
}

/**
 * Patterns for the names of secret fields, at any depth: `password`,
 * `accessToken`, `client_secret`, `x-api-key`, `set-cookie` and others, each
 * in camelCase, snake_case and kebab-case. The logger uses them when no
 * `redact` list is given, matching case-insensitively, and the audit trail when
 * no `redaction` is given. A list of your own replaces them; to keep them, start
 * it with these.
 */
export const DEFAULT_SECRET_FIELD_PATTERNS: readonly string[] = Object.freeze(
  SECRET_FIELD_NAMES.flatMap(spellings).map((name) => `**.${name}`),
);

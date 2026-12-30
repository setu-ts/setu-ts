/**
 * The one place that reads a named secret from the secrets manager at start,
 * shared by the JWT secret and the signing secret.
 *
 * @module
 */
import type { ILogger, IServiceRegistry } from '@setu-ts/common';
import { CAPABILITIES, isSecretNotFound, observeCallback } from '@setu-ts/common';

/** The local source used in place of a secret the manager does not have. */
export type LocalSecretSource = 'configuration' | 'the environment';

/**
 * Splits a comma-separated value into a rotation list, trimming each part
 * and dropping empty ones, so a value of only commas yields an empty list.
 *
 * @param value - The comma-separated value
 * @returns The non-empty parts, in order
 */
export function splitList(value: string): readonly string[] {
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/**
 * Reads one secret from the registered secrets manager.
 *
 * @param services - The registry, holding `CAPABILITIES.SECRETS`
 * @param name - The secret's name
 * @returns The value, or `undefined` when the manager reports that the secret does not exist
 * @throws {Error} When the manager fails for any other reason or gives no text; the message names the error's class
 */
export async function readManagedSecret(
  services: IServiceRegistry,
  name: string,
): Promise<string | undefined> {
  let value: unknown;
  try {
    value = await services.get(CAPABILITIES.SECRETS).get(name);
  } catch (error) {
    if (isSecretNotFound(error)) return undefined;
    // eslint-disable-next-line preserve-caught-error -- only the name is kept: a provider's text may hold a credential
    throw new Error(
      `auth-plugin: the secrets manager gave no usable value for '${name}' ` +
        `(${error instanceof Error ? error.name : 'unknown failure'}). ` +
        "Pass the secret in the options or use the 'env' provider.",
    );
  }
  if (typeof value !== 'string' || value === '') {
    throw new TypeError(
      `auth-plugin: the secrets manager gave no usable value for '${name}' (no text). ` +
        "Pass the secret in the options or use the 'env' provider.",
    );
  }
  return value;
}

/**
 * Logs that a local source replaced a secret the manager does not have. A
 * failing logger is ignored.
 *
 * @param logger - The application's logger, when there is one
 * @param name - The secret's name; the value is never written
 * @param source - The source used in its place
 */
export function reportLocalSecret(
  logger: Pick<ILogger, 'warn'> | undefined,
  name: string,
  source: LocalSecretSource,
): void {
  observeCallback(
    () =>
      logger?.warn(`auth-plugin: the secrets manager has no secret '${name}'. Using ${source}.`),
    () => undefined,
  );
}

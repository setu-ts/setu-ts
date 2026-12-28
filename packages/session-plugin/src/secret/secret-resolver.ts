/**
 * Session secret resolution.
 *
 * Runs once during `register()` so a misconfigured secret fails at startup
 * rather than on the first login — every session is unreadable without it, and
 * discovering that in production traffic is strictly worse than at boot.
 *
 * @module
 */
import type { IConfig, ILogger, ISecretManager, IServiceRegistry } from '@setu-ts/common';
import { CAPABILITIES, isSecretNotFound, observeCallback, optionChecks } from '@setu-ts/common';

import { SessionSecretMissingError } from '../errors.ts';
import type { SessionPluginOptions } from '../options.ts';

/** Default name looked up in the secrets manager, configuration and the environment. */
const DEFAULT_SECRET_NAME = 'SESSION_SECRET';

/**
 * Shortest acceptable secret. HKDF tolerates any length, but a short secret is
 * brute-forceable regardless of the derivation, so it is refused outright.
 */
export const MIN_SECRET_LENGTH = 32;

/** What the resolver needs to look a secret up. */
export interface SecretResolverDeps {
  /** The registry, used to find `CAPABILITIES.SECRETS` and `CAPABILITIES.CONFIG` when they are registered. */
  readonly services: IServiceRegistry;
  /** Environment variables, from `IRuntimeServices.env`. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Reports managed-secret fallback. @since 0.15.0 */
  readonly logger?: Pick<ILogger, 'warn'> | undefined;
}

/**
 * Resolves the ordered secret list.
 *
 * Precedence: an explicitly supplied `secret` option wins; otherwise
 * `CAPABILITIES.SECRETS` when registered; then configuration and the environment when the manager reports a missing secret.
 *
 * @param options - The plugin options
 * @param deps - Registry and environment access
 * @returns Secrets in priority order; index 0 seals new cookies
 * @throws {SessionSecretMissingError} If no secret is found, or any is too short
 * @throws {Error} If the secrets manager fails for another reason than a
 * missing secret, or gives no text (`TypeError`)
 * @since 0.2.0
 */
export async function resolveSecrets(
  options: SessionPluginOptions,
  deps: SecretResolverDeps,
): Promise<readonly string[]> {
  return await prepareSecretResolver(options)(deps);
}

/** Captures the secret options and returns the startup lookup.
 * @since 0.15.0
 */
export function prepareSecretResolver(
  options: SessionPluginOptions,
): (deps: SecretResolverDeps) => Promise<readonly string[]> {
  const name =
    optionChecks('session-plugin').text('secretName', options.secretName) ?? DEFAULT_SECRET_NAME;
  const supplied = options.secret;
  if (supplied === undefined) return (deps) => resolveNamedSecret(name, deps);

  if (typeof supplied !== 'string' && !Array.isArray(supplied)) {
    throw new SessionSecretMissingError(
      "session-plugin: 'secret' must be a string or a list of strings.",
    );
  }
  const secrets = validate(
    typeof supplied === 'string' ? [supplied] : [...supplied],
    'the `secret` option',
  );
  return () => Promise.resolve(secrets);
}

async function resolveNamedSecret(
  name: string,
  deps: SecretResolverDeps,
): Promise<readonly string[]> {
  const managed = deps.services.has(CAPABILITIES.SECRETS);
  if (managed) {
    const value = await readFromManager(deps.services, name);
    if (value !== undefined) return validate([value], `secret '${name}' from the secrets manager`);
  }

  function fallback(value: string, source: string): readonly string[] {
    const secrets = validate(normalizeEnv(value), `${source} ${name}`);
    if (managed) {
      observeCallback(
        () => deps.logger?.warn(`Session secret '${name}' was missing. Using ${source}.`),
        () => undefined,
      );
    }
    return secrets;
  }

  const fromConfig = deps.services.has(CAPABILITIES.CONFIG)
    ? deps.services.get<IConfig>(CAPABILITIES.CONFIG).get<unknown>(name)
    : undefined;
  if (typeof fromConfig === 'string' && fromConfig !== '') {
    return fallback(fromConfig, 'configuration');
  }

  const fromEnv = deps.env[name];
  if (fromEnv !== undefined && fromEnv !== '') {
    return fallback(fromEnv, 'environment variable');
  }

  throw new SessionSecretMissingError(
    `No session secret. Supply SessionPlugin({ secret }), register a secrets provider ` +
      `holding '${name}', set ${name} in configuration, or set the ${name} environment variable ` +
      `(minimum ${MIN_SECRET_LENGTH} characters).`,
  );
}

async function readFromManager(
  services: IServiceRegistry,
  name: string,
): Promise<string | undefined> {
  let value: unknown;
  try {
    value = await services.get<ISecretManager>(CAPABILITIES.SECRETS).get(name);
  } catch (error) {
    if (isSecretNotFound(error)) return undefined;
    // eslint-disable-next-line preserve-caught-error -- only the name is kept: a provider's text may hold a credential
    throw new Error(
      `The store did not answer session secret '${name}' ` +
        `(${error instanceof Error ? error.name : 'unknown failure'}). ` +
        "Pass 'secret' or use the 'env' provider.",
    );
  }
  if (typeof value !== 'string' || value === '') {
    throw new TypeError(
      `The store gave no text for session secret '${name}'. ` +
        "Pass 'secret' or use the 'env' provider.",
    );
  }
  return value;
}

/**
 * Splits a comma-separated environment value into a rotation list, so a secret
 * can be rotated through the environment without a code change.
 */
function normalizeEnv(value: string): readonly string[] {
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/** Rejects an empty list or any member below the minimum length. */
function validate(secrets: readonly string[], source: string): readonly string[] {
  if (secrets.length === 0) {
    throw new SessionSecretMissingError(`${source} resolved to an empty secret list.`);
  }
  for (const [index, secret] of secrets.entries()) {
    if (typeof secret !== 'string') {
      throw new SessionSecretMissingError(
        `Session secret at index ${index} from ${source} must be a string.`,
      );
    }
    if (secret.length < MIN_SECRET_LENGTH) {
      throw new SessionSecretMissingError(
        `Session secret at index ${index} from ${source} is ${secret.length} characters; ` +
          `at least ${MIN_SECRET_LENGTH} are required.`,
      );
    }
  }
  return secrets;
}

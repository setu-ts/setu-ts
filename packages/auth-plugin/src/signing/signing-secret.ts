/**
 * Resolves the secret behind signed values: the option, then the secrets
 * manager, then configuration, then the environment, under one name.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, IServiceRegistry } from '@setu-ts/common';
import { AuthPluginConfigurationError } from '../errors.ts';
import type { SignedValuesOptions } from '../interfaces/index.ts';
import { readManagedSecret, reportLocalSecret, splitList } from '../secret/managed-secret.ts';
import type { LocalSecretSource } from '../secret/managed-secret.ts';

/** The default name the secret is looked up under. */
export const DEFAULT_SIGNING_SECRET_NAME = 'SIGNING_SECRET';

/** The shortest accepted secret, in UTF-8 bytes (the HS256 floor). */
const MIN_SECRET_BYTES = 32;

/**
 * Validates a rotation list: non-empty, every entry at least 32 bytes, none
 * equal to any JWT key. Messages name the setting, never a value.
 */
function validate(
  secrets: readonly string[],
  name: string,
  jwtSecret: string | Uint8Array | readonly (string | Uint8Array)[] | undefined,
): readonly string[] {
  if (secrets.length === 0) {
    throw new AuthPluginConfigurationError(
      `auth-plugin: signedValues needs a signing secret. Set ${name} (at least ${MIN_SECRET_BYTES} ` +
        'bytes; several, comma-separated, to rotate) or pass signedValues.secret.',
    );
  }
  const jwtKeys: readonly (string | Uint8Array)[] =
    jwtSecret === undefined ? [] : Array.isArray(jwtSecret) ? jwtSecret : [jwtSecret];
  const jwtBytes = jwtKeys.map((key) =>
    typeof key === 'string' ? new TextEncoder().encode(key) : key,
  );
  secrets.forEach((secret, index) => {
    const bytes = typeof secret === 'string' ? new TextEncoder().encode(secret) : undefined;
    if (bytes === undefined || bytes.length < MIN_SECRET_BYTES) {
      throw new AuthPluginConfigurationError(
        `auth-plugin: ${name} entry ${index} is shorter than ${MIN_SECRET_BYTES} bytes; ` +
          'use a random value of at least 32 bytes.',
      );
    }
    if (
      jwtBytes.some((jwt) => bytes.length === jwt.length && bytes.every((b, i) => b === jwt[i]))
    ) {
      throw new AuthPluginConfigurationError(
        `auth-plugin: ${name} entry ${index} equals the JWT secret; signed values need their own key.`,
      );
    }
  });
  return Object.freeze([...secrets]);
}

/**
 * Resolves the signing secrets at registration. With a secrets manager
 * registered, configuration and the environment are used only when it reports
 * that the secret does not exist, with one warning.
 *
 * @param options - The `signedValues` option
 * @param services - The service registry (secrets manager, configuration)
 * @param env - The runtime environment
 * @param jwtSecret - The resolved JWT keys, which the signing secret must differ from
 * @param logger - Receives the warning when a local source replaces a missing managed secret
 * @returns The rotation list, or a promise of it when a secrets manager is read
 * @throws {AuthPluginConfigurationError} When no secret is found, or one is short or equals a JWT key
 * @throws {Error} When the secrets manager fails for another reason than a missing secret
 */
export function resolveSigningSecrets(
  options: SignedValuesOptions,
  services: IServiceRegistry,
  env: Readonly<Record<string, string | undefined>>,
  jwtSecret: string | Uint8Array | readonly (string | Uint8Array)[] | undefined,
  logger?: Pick<ILogger, 'warn'>,
): readonly string[] | Promise<readonly string[]> {
  const name = options.secretName === undefined ? DEFAULT_SIGNING_SECRET_NAME : options.secretName;
  if (typeof name !== 'string' || name === '') {
    throw new AuthPluginConfigurationError(
      'auth-plugin: signedValues.secretName must be a non-empty string.',
    );
  }
  if (options.secret !== undefined) {
    if (typeof options.secret !== 'string' && !Array.isArray(options.secret)) {
      throw new AuthPluginConfigurationError(
        'auth-plugin: signedValues.secret must be a string or an array of strings.',
      );
    }
    const list = typeof options.secret === 'string' ? [options.secret] : [...options.secret];
    return validate(list, 'signedValues.secret', jwtSecret);
  }
  const local = (used?: (source: LocalSecretSource) => void): readonly string[] => {
    const configured = services.has(CAPABILITIES.CONFIG)
      ? services.get(CAPABILITIES.CONFIG).get<unknown>(name)
      : undefined;
    const fromConfig = typeof configured === 'string' && configured !== '';
    const secrets = validate(
      splitList((fromConfig ? configured : env[name]) ?? ''),
      name,
      jwtSecret,
    );
    used?.(fromConfig ? 'configuration' : 'the environment');
    return secrets;
  };
  if (!services.has(CAPABILITIES.SECRETS)) return local();
  return readManagedSecret(services, name).then((value) =>
    value !== undefined
      ? validate(splitList(value), name, jwtSecret)
      : local((source) => reportLocalSecret(logger, name, source)),
  );
}

/** JWT key resolution and the RFC 7518 HS256 key floor. @module */
import type { ILogger, IServiceRegistry } from '@setu-ts/common';
import { CAPABILITIES, describeValueKind } from '@setu-ts/common';
import { AuthPluginConfigurationError } from '../errors.ts';
import type { JwtOptions } from '../interfaces/index.ts';
import { readManagedSecret, reportLocalSecret, splitList } from './managed-secret.ts';
import type { LocalSecretSource } from './managed-secret.ts';

/** The default name the HS256 key is looked up under. */
export const DEFAULT_JWT_SECRET_NAME = 'JWT_SECRET';

/** One HS256 key: text or raw bytes. */
export type JwtKey = string | Uint8Array;

/** Resolves the algorithm from explicit configuration, then RS256 key material. */
export function jwtAlgorithm(options: JwtOptions): 'HS256' | 'RS256' {
  if (options.algorithm !== undefined) return options.algorithm;
  // The pre-0.13 precedence: an explicit secret means HS256, and any RS256 key
  // means RS256 (so a lone key still fails with the RS256 message); only a
  // configuration with neither resolves its HS256 secret from JWT_SECRET.
  if (options.secret !== undefined) return 'HS256';
  return options.privateKey !== undefined || options.publicKey !== undefined ? 'RS256' : 'HS256';
}

/** Names a typed array's type, and gives `undefined` for anything else. */
const typedArrayName = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  Symbol.toStringTag,
)!.get!;

/** Whether a value is a `Uint8Array`, from another realm included. */
function isUint8Array(value: unknown): value is Uint8Array {
  // The built-in getter, not `instanceof`: the key may come from another realm.
  return typeof value !== 'string' && typedArrayName.call(value) === 'Uint8Array';
}

/**
 * The configured lookup name, or the default. Empty or not text is refused.
 *
 * @param options - The `jwt` option
 * @returns The name looked up in the secrets manager, configuration and environment
 * @throws {AuthPluginConfigurationError} When `jwt.secretName` is empty or not text
 */
export function jwtSecretName(options: JwtOptions): string {
  const name = options.secretName === undefined ? DEFAULT_JWT_SECRET_NAME : options.secretName;
  if (typeof name !== 'string' || name === '') {
    throw new AuthPluginConfigurationError(
      'auth-plugin: jwt.secretName must be a non-empty string.',
    );
  }
  return name;
}

/** Checks one key, copying a byte array. Messages name `where`, never a value. */
function validateKey(key: unknown, where: string): JwtKey {
  if (typeof key !== 'string' && !isUint8Array(key)) {
    throw new AuthPluginConfigurationError(
      `auth-plugin: ${where} must be text or a Uint8Array, got ${describeValueKind(key)}.`,
    );
  }
  const bytes = typeof key === 'string' ? new TextEncoder().encode(key) : key;
  if (bytes.byteLength < 32) {
    throw new AuthPluginConfigurationError(
      `auth-plugin: ${where} must supply at least 32 bytes for HS256 (RFC 7518 §3.2).`,
    );
  }
  return typeof key === 'string' ? key : new Uint8Array(key);
}

/**
 * Checks one key or a rotation list. One text or byte array is one key and is
 * never split.
 *
 * @param secret - One key, or a list of keys
 * @param name - The setting or secret name the messages use; a longer list adds the entry's index
 * @returns A frozen copy of the keys, byte arrays copied
 * @throws {AuthPluginConfigurationError} When there is no key, or one is short or of another type
 */
export function validateJwtSecrets(
  secret: JwtKey | readonly JwtKey[] | undefined,
  name: string,
): readonly JwtKey[] {
  const keys: readonly unknown[] =
    secret === undefined ? [] : Array.isArray(secret) ? secret : [secret];
  if (keys.length === 0) {
    throw new AuthPluginConfigurationError(
      `auth-plugin: ${name} must supply at least 32 bytes for HS256 (RFC 7518 §3.2). ` +
        'Set it through jwt.secret, a secrets provider, configuration, or the environment.',
    );
  }
  return Object.freeze(
    // `Array.from` also visits a missing entry, which `map` skips.
    Array.from(keys, (key, index) =>
      validateKey(key, keys.length === 1 ? name : `${name} entry ${index}`),
    ),
  );
}

/**
 * Resolves option → secrets manager → configuration → environment at
 * registration, under `jwt.secretName` (default `JWT_SECRET`). A value found
 * under the name is split on commas into a rotation list. With a secrets
 * manager registered, the last two are used only when it reports that the
 * secret does not exist, with one warning.
 */
export function resolveJwtSecret(
  options: JwtOptions,
  services: IServiceRegistry,
  env: Readonly<Record<string, string | undefined>>,
  logger?: Pick<ILogger, 'warn'>,
): readonly JwtKey[] | undefined | Promise<readonly JwtKey[]> {
  const name = jwtSecretName(options);
  if (jwtAlgorithm(options) === 'RS256') {
    if (!options.privateKey || !options.publicKey) {
      throw new AuthPluginConfigurationError(
        'auth-plugin: RS256 requires both jwt.privateKey and jwt.publicKey PEM keys.',
      );
    }
    return undefined;
  }
  if (options.secret !== undefined) return validateJwtSecrets(options.secret, 'jwt.secret');
  if (services.has(CAPABILITIES.SECRETS)) {
    return readManagedSecret(services, name).then((value) =>
      value !== undefined
        ? validateJwtSecrets(splitList(value), name)
        : configuredSecret(services, env, name, (source) =>
            reportLocalSecret(logger, name, source),
          ),
    );
  }
  return configuredSecret(services, env, name);
}

/** Resolves the local sources: configuration, then the environment. */
function configuredSecret(
  services: IServiceRegistry,
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  used?: (source: LocalSecretSource) => void,
): readonly JwtKey[] {
  const configured = services.has(CAPABILITIES.CONFIG)
    ? services.get(CAPABILITIES.CONFIG).get<unknown>(name)
    : undefined;
  const fromConfig = typeof configured === 'string' && configured !== '';
  const keys = validateJwtSecrets(splitList(fromConfig ? configured : (env[name] ?? '')), name);
  used?.(fromConfig ? 'configuration' : 'the environment');
  return keys;
}

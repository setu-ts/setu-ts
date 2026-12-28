/** JWT key resolution and the RFC 7518 HS256 key floor. @module */
import type { ILogger, IServiceRegistry } from '@setu-ts/common';
import { CAPABILITIES, describeValueKind } from '@setu-ts/common';
import { AuthPluginConfigurationError } from '../errors.ts';
import type { JwtOptions } from '../interfaces/index.ts';
import { readManagedSecret, reportLocalSecret } from './managed-secret.ts';
import type { LocalSecretSource } from './managed-secret.ts';

const SECRET_NAME = 'JWT_SECRET';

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

/**
 * Refuses HS256 keys that are missing, short, or neither text nor a `Uint8Array`,
 * without including their value in the error.
 */
export function validateJwtSecret(secret: string | Uint8Array | undefined): string | Uint8Array {
  // The built-in getter, not `instanceof`: the key may come from another realm.
  if (
    secret !== undefined &&
    typeof secret !== 'string' &&
    typedArrayName.call(secret) !== 'Uint8Array'
  ) {
    throw new AuthPluginConfigurationError(
      `auth-plugin: jwt.secret must be text or a Uint8Array, got ${describeValueKind(secret)}.`,
    );
  }
  const length =
    typeof secret === 'string' ? new TextEncoder().encode(secret).byteLength : secret?.byteLength;
  if (length === undefined || length < 32) {
    throw new AuthPluginConfigurationError(
      `${SECRET_NAME} must supply at least 32 bytes for HS256 (RFC 7518 §3.2). ` +
        'Set it through jwt.secret, a secrets provider, configuration, or the environment.',
    );
  }
  return secret!;
}

/**
 * Resolves option → secrets manager → configuration → environment at
 * registration. With a secrets manager registered, the last two are used only
 * when it reports that the secret does not exist, with one warning.
 */
export function resolveJwtSecret(
  options: JwtOptions,
  services: IServiceRegistry,
  env: Readonly<Record<string, string | undefined>>,
  logger?: Pick<ILogger, 'warn'>,
): string | Uint8Array | undefined | Promise<string | Uint8Array> {
  if (jwtAlgorithm(options) === 'RS256') {
    if (!options.privateKey || !options.publicKey) {
      throw new AuthPluginConfigurationError(
        'auth-plugin: RS256 requires both jwt.privateKey and jwt.publicKey PEM keys.',
      );
    }
    return undefined;
  }
  if (options.secret !== undefined) return validateJwtSecret(options.secret);
  if (services.has(CAPABILITIES.SECRETS)) {
    return readManagedSecret(services, SECRET_NAME).then((value) =>
      value !== undefined
        ? validateJwtSecret(value)
        : configuredSecret(services, env, (source) =>
            reportLocalSecret(logger, SECRET_NAME, source),
          ),
    );
  }
  return configuredSecret(services, env);
}

/** Resolves the local sources: configuration, then the environment. */
function configuredSecret(
  services: IServiceRegistry,
  env: Readonly<Record<string, string | undefined>>,
  used?: (source: LocalSecretSource) => void,
): string | Uint8Array {
  const configured = services.has(CAPABILITIES.CONFIG)
    ? services.get(CAPABILITIES.CONFIG).get<unknown>(SECRET_NAME)
    : undefined;
  const fromConfig = typeof configured === 'string' && configured !== '';
  const secret = validateJwtSecret(fromConfig ? configured : env[SECRET_NAME]);
  used?.(fromConfig ? 'configuration' : 'the environment');
  return secret;
}

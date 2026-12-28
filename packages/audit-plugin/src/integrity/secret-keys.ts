/**
 * Resolution of secret-naming audit integrity keys at start: the
 * secrets manager, then configuration, then the runtime environment, under
 * one name per key.
 *
 * Configuration and environment are fallback sources for a missing managed secret.
 *
 * No message or log line contains a secret's value or the provider's own
 * error text. Key ids and secret names are identifiers the operator chose.
 * A startup message names the class of a provider's error; the error itself is
 * not kept as a `cause`.
 *
 * @module
 * @since 0.14.0
 */
import { CAPABILITIES, isSecretNotFound } from '@setu-ts/common';
import type { ILogger, IServiceRegistry, IRuntimeServices } from '@setu-ts/common';
import type { AuditIntegrityOptions, AuditPluginIntegrityOptions } from '../interfaces/index.ts';
import { validateIntegrityOptions } from './integrity.ts';

/**
 * Whether a key entry names a secret instead of carrying its bytes: a
 * non-null object that is not a `Uint8Array`. The factory refuses every
 * entry that is neither a literal (`string` or `Uint8Array`) nor a
 * well-formed ref, so by the time an entry reaches this predicate its shape
 * is all that is left to classify.
 *
 * @param value - The widened key entry
 * @returns Whether the entry is a secret-naming ref
 * @since 0.14.0
 */
export function isSecretKeyRef(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !(value instanceof Uint8Array);
}

/**
 * Resolves the configured integrity entries into the literal key set the
 * `AuditService` signs with.
 *
 * Every entry is either a literal — carried through — or an
 * {@linkcode AuditSecretKey}, whose value is read by the chain below. The
 * factory has already refused every entry that is not one of the declared
 * shapes, so a non-literal here is a well-formed ref with a non-empty-string
 * name.
 *
 * Each resolved key passes the SAME {@linkcode validateIntegrityOptions} the
 * factory and the `AuditService` constructor run — on its own first, so a
 * value under the floor refuses HERE with the secret it was read from named
 * beside the message — and the whole resolved set passes it once more, so
 * `current` naming a key holds for the resolved record too. The value itself
 * appears in no message.
 *
 * The resolved record is a NEW frozen object: the plugin keeps no reference
 * to the caller's `keys`, so mutating that record after the factory call
 * changes nothing.
 *
 * @param integrity - The factory-validated options: literal entries plus
 *   well-formed `{ secretName }` entries
 * @param services - The service registry, read for SECRETS and CONFIG
 * @param runtime - The runtime services, read for `env`
 * @param logger - Reports fallback to configuration or the environment
 * @returns The resolved literal key set, frozen, with `current` unchanged
 * @throws {Error} When the secrets manager fails for another reason than a
 * missing secret, or gives no text (`TypeError`)
 * @throws {RangeError} When a named secret is not set under any source, or a
 *   resolved key is shorter than 32 bytes
 * @since 0.14.0
 */
export async function resolveIntegrityKeys(
  integrity: AuditPluginIntegrityOptions,
  services: IServiceRegistry,
  runtime: IRuntimeServices,
  logger?: Pick<ILogger, 'warn'>,
): Promise<AuditIntegrityOptions> {
  // Null-prototype: the key ids are free strings the operator picks, so an
  // own `__proto__` id (a JSON key) must become a real own property, not run
  // a prototype setter that silently drops it.
  const resolved: Record<string, string | Uint8Array> = Object.create(null);
  const named = new Map<string, string>();
  for (const [keyId, key] of Object.entries(integrity.keys)) {
    if (typeof key === 'string' || key instanceof Uint8Array) {
      resolved[keyId] = key;
      continue;
    }
    // Not a literal, so a ref: the factory refused every other shape and
    // every non-string name, so `secretName` is a non-empty string here.
    const cached = named.get(key.secretName);
    const secret =
      cached === undefined
        ? await readNamedSecret(services, runtime, keyId, key.secretName)
        : { value: cached };
    const { value } = secret;
    // The ONE measurement, applied to the one resolved key. The only failure
    // it can report here is the 32-byte floor — the record holds one key and
    // `current` names it — and the secret the key was read from is named
    // beside the message: the NAME, never the value.
    try {
      validateIntegrityOptions({ keys: { [keyId]: value }, current: keyId });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      throw new RangeError(`${error.message} (secret '${key.secretName}')`, { cause: error });
    }
    if (secret.source !== undefined) {
      logger?.warn(`Audit secret '${key.secretName}' was missing. Using ${secret.source}.`);
    }
    named.set(key.secretName, value);
    resolved[keyId] = value;
  }
  const keys: AuditIntegrityOptions = {
    keys: Object.freeze(resolved),
    current: integrity.current,
  };
  // The SAME validation once more over the whole resolved set: every
  // literal (already measured at the factory call) and `current` naming a
  // key of the resolved record.
  validateIntegrityOptions(keys);
  return keys;
}

async function readNamedSecret(
  services: IServiceRegistry,
  runtime: IRuntimeServices,
  keyId: string,
  secretName: string,
): Promise<{ value: string; source?: string }> {
  const managed = services.has(CAPABILITIES.SECRETS);
  if (managed) {
    const value = await readManagedSecret(services, secretName);
    if (value !== undefined) return { value };
  }
  function fallback(value: string, source: string): { value: string; source?: string } {
    return managed ? { value, source } : { value };
  }
  if (services.has(CAPABILITIES.CONFIG)) {
    const configured: unknown = services.get(CAPABILITIES.CONFIG).get<unknown>(secretName);
    if (typeof configured === 'string' && configured !== '')
      return fallback(configured, 'configuration');
  }
  const fromEnv = runtime.env[secretName];
  if (typeof fromEnv === 'string' && fromEnv !== '')
    return fallback(fromEnv, 'environment variable');
  throw new RangeError(
    `AuditPlugin integrity key '${keyId}' names secret '${secretName}', which is not set`,
  );
}

async function readManagedSecret(
  services: IServiceRegistry,
  secretName: string,
): Promise<string | undefined> {
  let value: unknown;
  try {
    value = await services.get(CAPABILITIES.SECRETS).get(secretName);
  } catch (error) {
    if (isSecretNotFound(error)) return undefined;
    // eslint-disable-next-line preserve-caught-error -- only the name is kept: a provider's text may hold a credential
    throw new Error(
      `The store did not answer audit secret '${secretName}' ` +
        `(${error instanceof Error ? error.name : 'unknown failure'}). ` +
        "Pass 'secret' as a literal key or use the 'env' provider.",
    );
  }
  if (typeof value !== 'string' || value === '') {
    throw new TypeError(
      `The store gave no text for audit secret '${secretName}'. ` +
        "Pass 'secret' as a literal key or use the 'env' provider.",
    );
  }
  return value;
}

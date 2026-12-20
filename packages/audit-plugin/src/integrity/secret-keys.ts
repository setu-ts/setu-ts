/**
 * Resolution of secret-naming audit integrity keys at start: the
 * secrets manager, then configuration, then the runtime environment, under
 * one name per key.
 *
 * This mirrors the auth plugin's signing-secret resolution (SECRETS → CONFIG
 * → env, a missing or unreadable managed secret falling through) without
 * importing it — no plugin imports another plugin.
 *
 * No message, log line or error ever contains a secret's VALUE, nor a
 * provider's own error message or name: those can carry paths or values. Key
 * ids and secret NAMES are identifiers the operator chose and are safe to
 * print.
 *
 * @module
 * @since 0.14.0
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IServiceRegistry, IRuntimeServices } from '@setu-ts/common';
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
 * @returns The resolved literal key set, frozen, with `current` unchanged
 * @throws {RangeError} When a named secret is not set under any source, or a
 *   resolved key is shorter than 32 bytes
 * @since 0.14.0
 */
export async function resolveIntegrityKeys(
  integrity: AuditPluginIntegrityOptions,
  services: IServiceRegistry,
  runtime: IRuntimeServices,
): Promise<AuditIntegrityOptions> {
  // Null-prototype: the key ids are free strings the operator picks, so an
  // own `__proto__` id (a JSON key) must become a real own property, not run
  // a prototype setter that silently drops it.
  const resolved: Record<string, string | Uint8Array> = Object.create(null);
  for (const [keyId, key] of Object.entries(integrity.keys)) {
    if (typeof key === 'string' || key instanceof Uint8Array) {
      resolved[keyId] = key;
      continue;
    }
    // Not a literal, so a ref: the factory refused every other shape and
    // every non-string name, so `secretName` is a non-empty string here.
    const value = await readNamedSecret(services, runtime, keyId, key.secretName);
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

/**
 * Reads one named secret: the secrets manager when registered, then
 * configuration when registered, then the runtime environment. A rejection,
 * a synchronous throw, an empty string or a non-string from the manager all
 * mean "not found here" and fall through to the next source; a provider's
 * own error is never carried forward — its message can name paths or values.
 *
 * @param services - The service registry
 * @param runtime - The runtime services, for `env`
 * @param keyId - The integrity key id, named in the refusal
 * @param secretName - The secret name to read
 * @returns The secret value: a non-empty string
 * @throws {RangeError} When no source holds a non-empty string under the
 *   name
 * @since 0.14.0
 */
async function readNamedSecret(
  services: IServiceRegistry,
  runtime: IRuntimeServices,
  keyId: string,
  secretName: string,
): Promise<string> {
  if (services.has(CAPABILITIES.SECRETS)) {
    const managed = await readManagedSecret(services, secretName);
    if (managed !== undefined) return managed;
  }
  if (services.has(CAPABILITIES.CONFIG)) {
    const configured: unknown = services.get(CAPABILITIES.CONFIG).get<unknown>(secretName);
    if (typeof configured === 'string' && configured !== '') return configured;
  }
  const fromEnv: string | undefined = runtime.env[secretName];
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv;
  // Nothing set under the name. The message names the key and the secret —
  // both identifiers the operator chose — and never any value.
  throw new RangeError(
    `AuditPlugin integrity key '${keyId}' names secret '${secretName}', which is not set`,
  );
}

/**
 * Reads the managed secret; a missing or unreadable one — a rejection, a
 * synchronous throw, an empty string, a non-string — is `undefined`, meaning
 * "not found here". The provider's error is swallowed on purpose: its message
 * can contain paths or values, and this plugin must not copy them into its
 * own errors.
 *
 * @param services - The service registry
 * @param secretName - The secret name to read
 * @returns The secret value, or `undefined` when this source holds none
 * @since 0.14.0
 */
async function readManagedSecret(
  services: IServiceRegistry,
  secretName: string,
): Promise<string | undefined> {
  try {
    const value = await services.get(CAPABILITIES.SECRETS).get(secretName);
    return typeof value === 'string' && value !== '' ? value : undefined;
  } catch {
    return undefined;
  }
}

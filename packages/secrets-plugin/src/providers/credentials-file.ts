/**
 * CredentialsFileProvider — reads secrets from an encrypted credentials file,
 * decrypted once at `connect()` with a key from the environment. Read-only.
 *
 * @module
 */
import { checks } from './options.ts';
import type { IConfig, IFileSystem } from '@setu-ts/common';
import { CredentialsFileError, ReadOnlySecretProviderError } from '../errors.ts';
import type { CredentialsFileOptions, SecretProvider } from '../interfaces/index.ts';
import { openCredentials } from '../services/credentials-envelope.ts';

/** The default environment variable holding the key. */
export const DEFAULT_CREDENTIALS_KEY_NAME = 'SETU_CREDENTIALS_KEY';

/** What the provider reads from the runtime. */
export interface CredentialsFileDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  /**
   * The registered configuration, consulted for the key under the same
   * variable name when the environment has none. Only a non-empty string is
   * accepted; anything else counts as not set.
   *
   * @since 0.15.0
   */
  readonly config?: Pick<IConfig, 'get'> | undefined;
  readonly fs: IFileSystem | undefined;
  readonly subtle: SubtleCrypto;
}

/**
 * Validates the `credentialsFile` option.
 *
 * @param options - The option
 * @throws {TypeError} Unless exactly one of `path` and `contents` is given, as a
 *   non-empty string (an empty one is refused, not skipped), and `keyName`, when
 *   given, is a non-empty string
 */
export function validateCredentialsFileOptions(
  options: CredentialsFileOptions | undefined,
): CredentialsFileOptions {
  const checked = checks.required.object('options.credentialsFile', options);
  const path = checks.text('options.credentialsFile.path', checked.path);
  // The file content can end with a newline.
  const contents = checked.contents;
  if (contents !== undefined && (typeof contents !== 'string' || !/\S/u.test(contents))) {
    throw new TypeError(
      'secrets-plugin: options.credentialsFile.contents must contain non-blank text.',
    );
  }
  if ((path === undefined) === (contents === undefined)) {
    throw new TypeError(
      'SecretsPlugin: options.credentialsFile takes exactly one of path and contents.',
    );
  }
  const keyName = checks.text('options.credentialsFile.keyName', checked.keyName);
  return {
    ...(path === undefined ? {} : { path }),
    ...(contents === undefined ? {} : { contents }),
    ...(keyName === undefined ? {} : { keyName }),
  };
}

/**
 * Serves the credentials an encrypted file holds.
 *
 * @since 0.14.1
 */
export class CredentialsFileProvider implements SecretProvider {
  readonly #options: CredentialsFileOptions;
  readonly #deps: CredentialsFileDeps;
  #values: Readonly<Record<string, string>> | undefined;
  /** Bumped by `disconnect()`, so a `connect()` that settles after it stores nothing. */
  #generation = 0;

  /**
   * @param options - Where the file is and which variable holds the key
   * @param deps - The environment, file system and Web Crypto
   */
  constructor(options: CredentialsFileOptions, deps: CredentialsFileDeps) {
    this.#options = validateCredentialsFileOptions(options);
    this.#deps = deps;
  }

  /**
   * Reads and decrypts the file once.
   *
   * The key is read from the environment first; when it is not set there,
   * from the registered configuration under the same variable name, text
   * only. Empty text counts as not set in either source.
   *
   * @throws {CredentialsFileError} When the key is missing or wrong, or the file cannot be read or opened
   */
  async connect(): Promise<void> {
    const where = this.#options.path === undefined ? 'contents' : `'${this.#options.path}'`;
    const keyName = this.#options.keyName ?? DEFAULT_CREDENTIALS_KEY_NAME;
    const key = this.#credentialsKey(keyName);
    if (key === undefined) {
      throw new CredentialsFileError(
        'key',
        `credentials file ${where}: ${keyName} is not set; it holds the key that opens the file.`,
      );
    }
    const generation = this.#generation;
    const text = this.#options.contents ?? (await this.#read(this.#options.path!, where));
    try {
      const values = await openCredentials(this.#deps.subtle, key, text);
      // A disconnect while the read or the decryption was pending wins: the
      // values it forgot are not restored after teardown.
      if (generation === this.#generation) this.#values = values;
    } catch (error) {
      if (error instanceof CredentialsFileError) {
        throw new CredentialsFileError(
          error.reason,
          // A function, so a `$&` or `$'` in the file name is inserted literally.
          error.message.replace('credentials file:', () => `credentials file ${where}:`),
          { cause: error },
        );
      }
      throw error;
    }
  }

  /**
   * Reads the key from the environment first, then the registered
   * configuration under the same variable name. Only a non-empty string
   * counts; an empty text is not set in either source.
   *
   * @param keyName - The variable holding the key
   * @returns The key, or `undefined` when neither source supplies one
   */
  #credentialsKey(keyName: string): string | undefined {
    const fromEnv = this.#deps.env[keyName];
    if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
    const config = this.#deps.config;
    if (config === undefined) return undefined;
    // A replacement `IConfig` may throw; the throw becomes connect()'s rejection.
    const fromConfig: unknown = config.get<unknown>(keyName);
    return typeof fromConfig === 'string' && fromConfig !== '' ? fromConfig : undefined;
  }

  /** Forgets the decrypted values. */
  disconnect(): Promise<void> {
    this.#generation++;
    this.#values = undefined;
    return Promise.resolve();
  }

  /** @returns Whether the file was decrypted */
  isReady(): boolean {
    return this.#values !== undefined;
  }

  /**
   * The file is read once, so reachability is readiness.
   *
   * @returns Whether the file was decrypted
   */
  isHealthy(): Promise<boolean> {
    return Promise.resolve(this.isReady());
  }

  /**
   * @param name - The credential's name
   * @returns Its value, or `null` when the file holds none
   * @throws {Error} If the file is not open
   */
  get(name: string): Promise<string | null> {
    const values = this.#values;
    if (values === undefined)
      return Promise.reject(new Error('CredentialsFileProvider requires an open file.'));
    return Promise.resolve(Object.hasOwn(values, name) ? (values[name] as string) : null);
  }

  /**
   * Always refuses: the file is edited offline and re-encrypted.
   *
   * @returns A rejection with {@linkcode ReadOnlySecretProviderError}
   */
  set(): Promise<void> {
    return Promise.reject(new ReadOnlySecretProviderError('CredentialsFileProvider'));
  }

  /** Reads the file through the runtime's file system. */
  async #read(path: string, where: string): Promise<string> {
    const fs = this.#deps.fs;
    if (fs === undefined) {
      throw new CredentialsFileError(
        'file',
        `credentials file ${where}: this runtime has no file system; pass the file's contents instead of a path.`,
      );
    }
    try {
      return new TextDecoder().decode(await fs.readFile(path));
    } catch (error) {
      throw new CredentialsFileError(
        'file',
        `credentials file ${where}: it cannot be read (${error instanceof Error ? error.name : 'unknown error'}).`,
        { cause: error },
      );
    }
  }
}

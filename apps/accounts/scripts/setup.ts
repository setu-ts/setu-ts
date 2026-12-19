/* eslint-disable no-console -- a setup script reports what it wrote. */
/**
 * Creates the example's credentials file and its key, once.
 *
 * `config/credentials.json` is a sealed envelope holding `JWT_SECRET`,
 * `SIGNING_SECRET`, `SESSION_SECRET` and `AUDIT_SIGNING_KEY` (the audit
 * plugin's integrity key); `.env` holds `SETU_CREDENTIALS_KEY`, the key that
 * opens it. `.env` is ignored by git, because it holds the key; the sealed file
 * may be committed, since it is encrypted. Running this again changes nothing:
 * an existing file is never overwritten, and an existing key line is never
 * replaced.
 */
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { parseEnv } from '@setu-ts/common';
import { createRuntimeServices } from '@setu-ts/runtime';
import { generateCredentialsKey, sealCredentials } from '@setu-ts/secrets-plugin';

/** The sealed envelope. */
const CREDENTIALS_FILE = 'config/credentials.json';
/** The dotenv file holding the key that opens it. */
const ENV_FILE = '.env';
/** The variable the credentials-file provider reads the key from. */
const KEY_NAME = 'SETU_CREDENTIALS_KEY';
/**
 * The secrets sealed into the envelope, each 32 random bytes: `AUDIT_SIGNING_KEY`
 * meets the audit plugin's 32-byte floor as 43 base64url characters.
 */
const SECRET_NAMES = ['JWT_SECRET', 'SIGNING_SECRET', 'SESSION_SECRET', 'AUDIT_SIGNING_KEY'];

const runtime = createRuntimeServices();

// One reading of .env, shared by every presence check below: parseEnv skips
// comments, so a commented or empty line is absent, exactly as Node's
// --env-file sees it.
const envText = (await readText(ENV_FILE)) ?? '';
const env = parseEnv(envText);
const hasCredentials = (await readText(CREDENTIALS_FILE)) !== null;
const credentialsKey = env[KEY_NAME] ?? '';

if (hasCredentials && credentialsKey === '') {
  throw new Error(
    `${CREDENTIALS_FILE} exists but ${ENV_FILE} does not assign ${KEY_NAME}: the sealed file ` +
      `cannot be opened without its key. Restore ${KEY_NAME} in ${ENV_FILE}, or delete ` +
      `${CREDENTIALS_FILE} and run setup again.`,
  );
}
if (hasCredentials) {
  console.log(`${CREDENTIALS_FILE} exists and ${ENV_FILE} holds ${KEY_NAME}; nothing changed.`);
} else {
  await setUp(envText, credentialsKey !== '');
}

/** Reads a file, or answers `null` when it does not exist. */
async function readText(path: string): Promise<string | null> {
  return await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

/** Appends one assignment as its own line. */
function append(text: string, name: string, value: string): string {
  const separator = text === '' || text.endsWith('\n') ? '' : '\n';
  return `${text}${separator}${name}=${value}\n`;
}

/** A base64url secret of 32 random bytes, different from every value in `used`. */
function randomSecret(used: Set<string>): string {
  for (;;) {
    const value = Buffer.from(runtime.randomBytes(32)).toString('base64url');
    if (!used.has(value)) {
      used.add(value);
      return value;
    }
  }
}

/** Writes the credentials file and appends the key that opens it to `.env`. */
async function setUp(currentEnv: string, hasCredentialsKey: boolean): Promise<void> {
  // A leftover key line may belong to a file the caller still needs: refuse
  // rather than replace it. An empty or commented line is absent, not a key.
  if (hasCredentialsKey) {
    throw new Error(
      `${ENV_FILE} already assigns ${KEY_NAME}; remove that line first, since the key it ` +
        'holds may not open the new file.',
    );
  }
  const used = new Set<string>();
  const record: Record<string, string> = {};
  for (const name of SECRET_NAMES) record[name] = randomSecret(used);
  const key = generateCredentialsKey(runtime);
  const sealed = await sealCredentials(runtime.subtle, key, record, (length) =>
    runtime.randomBytes(length),
  );
  await mkdir('config', { recursive: true });
  try {
    // Exclusive: a file another run created since the check above is never replaced.
    await writeFile(CREDENTIALS_FILE, `${sealed}\n`, { flag: 'wx' });
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
    throw new Error(
      `${CREDENTIALS_FILE} was created while setup ran, so nothing was written; run setup again.`,
      { cause: error },
    );
  }
  try {
    // `mode` applies only when the write creates the file, so an existing
    // `.env` is narrowed to its owner before the key goes into it.
    await chmod(ENV_FILE, 0o600).catch((error: unknown) => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    await writeFile(ENV_FILE, append(currentEnv, KEY_NAME, key), { mode: 0o600 });
  } catch (error) {
    // A file without its key is unusable: leave neither behind.
    await rm(CREDENTIALS_FILE, { force: true });
    throw error;
  }
  console.log(`Created ${CREDENTIALS_FILE} and added ${KEY_NAME} to ${ENV_FILE}.`);
}

/** The `code` of a Node system error, or `undefined` for anything else. */
function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

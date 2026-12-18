/* eslint-disable no-console -- a setup script reports what it wrote. */
/**
 * Creates the example's credentials file and its key, once.
 *
 * `config/credentials.json` is a sealed envelope; `SETU_CREDENTIALS_KEY` in
 * `.env` is the key that opens it. Both are ignored by git. Four fresh random
 * secrets are sealed inside, one for each name the application reads. Running
 * this again changes nothing: an existing file is never overwritten, and an
 * existing `SETU_CREDENTIALS_KEY` line is never replaced.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRuntimeServices } from '@setu-ts/runtime';
import { generateCredentialsKey, sealCredentials } from '@setu-ts/secrets-plugin';

/** The sealed envelope. */
const CREDENTIALS_FILE = 'config/credentials.json';
/** The dotenv file holding the key that opens it. */
const ENV_FILE = '.env';
/** The variable the credentials-file provider reads the key from. */
const KEY_NAME = 'SETU_CREDENTIALS_KEY';
/** Every secret the application reads from the envelope. */
const SECRET_NAMES = ['JWT_SECRET', 'SIGNING_SECRET', 'SESSION_SECRET', 'AUDIT_INTEGRITY_KEY'];

const runtime = createRuntimeServices();

if ((await readText(CREDENTIALS_FILE)) !== null) {
  console.log(`${CREDENTIALS_FILE} already exists; nothing changed.`);
} else {
  await createCredentials();
}

/** Reads a file, or answers `null` when it does not exist. */
async function readText(path: string): Promise<string | null> {
  return await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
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

/** Writes the sealed envelope and appends its key to `.env`. */
async function createCredentials(): Promise<void> {
  const env = (await readText(ENV_FILE)) ?? '';
  // A commented-out assignment is refused too: it still says the key is known.
  if (new RegExp(`^\\s*#?\\s*${KEY_NAME}\\s*=`, 'm').test(env)) {
    throw new Error(
      `${ENV_FILE} already assigns ${KEY_NAME}; remove that line first, since the key it holds ` +
        'may not open the new file.',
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
  await writeFile(CREDENTIALS_FILE, `${sealed}\n`);
  try {
    const separator = env === '' || env.endsWith('\n') ? '' : '\n';
    await writeFile(ENV_FILE, `${env}${separator}${KEY_NAME}=${key}\n`, { mode: 0o600 });
  } catch (error) {
    // Without the key the envelope can never be opened: leave neither behind.
    await rm(CREDENTIALS_FILE, { force: true });
    throw error;
  }
  console.log(`Created ${CREDENTIALS_FILE} and added ${KEY_NAME} to ${ENV_FILE}.`);
}

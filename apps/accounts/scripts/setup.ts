/* eslint-disable no-console -- a setup script reports what it wrote. */
/**
 * Creates the example's credentials file, its key and the audit key, once.
 *
 * `config/credentials.json` is a sealed envelope holding `JWT_SECRET`,
 * `SIGNING_SECRET` and `SESSION_SECRET`; `.env` holds `SETU_CREDENTIALS_KEY`,
 * the key that opens it, beside `AUDIT_INTEGRITY_KEY`, which the audit plugin
 * reads as a plain environment value. `.env` is ignored by git, because it
 * holds the keys; the sealed file may be committed, since it is encrypted.
 * Running this again changes nothing: an existing file is never overwritten,
 * and an existing key line is never replaced.
 */
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { parseEnv } from '@setu-ts/common';
import { createRuntimeServices } from '@setu-ts/runtime';
import { generateCredentialsKey, sealCredentials } from '@setu-ts/secrets-plugin';

/** The sealed envelope. */
const CREDENTIALS_FILE = 'config/credentials.json';
/** The dotenv file holding the key that opens it and the audit key. */
const ENV_FILE = '.env';
/** The variable the credentials-file provider reads the key from. */
const KEY_NAME = 'SETU_CREDENTIALS_KEY';
/** The variable the audit plugin's integrity key is read from. */
const AUDIT_KEY_NAME = 'AUDIT_INTEGRITY_KEY';
/** The shortest audit key the audit plugin accepts, in UTF-8 bytes. */
const MIN_AUDIT_KEY_BYTES = 32;
/** The secrets sealed into the envelope. */
const SECRET_NAMES = ['JWT_SECRET', 'SIGNING_SECRET', 'SESSION_SECRET'];

const runtime = createRuntimeServices();

// One reading of .env, shared by every presence check below: parseEnv skips
// comments, so a commented or empty line is absent, exactly as Node's
// --env-file sees it.
const envText = (await readText(ENV_FILE)) ?? '';
const env = parseEnv(envText);
const hasCredentials = (await readText(CREDENTIALS_FILE)) !== null;
const credentialsKey = env[KEY_NAME] ?? '';
const auditKey = env[AUDIT_KEY_NAME] ?? '';

if (hasCredentials && credentialsKey === '') {
  throw new Error(
    `${CREDENTIALS_FILE} exists but ${ENV_FILE} does not assign ${KEY_NAME}: the sealed file ` +
      `cannot be opened without its key. Restore ${KEY_NAME} in ${ENV_FILE}, or delete ` +
      `${CREDENTIALS_FILE} and run setup again.`,
  );
}
// A short key is as unusable as a missing one, and setup never replaces a key
// line: say so instead of reporting that nothing changed, which would leave
// `npm start` refusing the key setup just accepted.
if (auditKey !== '' && Buffer.byteLength(auditKey, 'utf8') < MIN_AUDIT_KEY_BYTES) {
  throw new Error(
    `${AUDIT_KEY_NAME} in ${ENV_FILE} is shorter than ${MIN_AUDIT_KEY_BYTES} bytes; remove that ` +
      'line and run setup again to write a new one.',
  );
}
if (hasCredentials && auditKey !== '') {
  console.log(
    `${CREDENTIALS_FILE} exists and ${ENV_FILE} holds ${AUDIT_KEY_NAME}; nothing changed.`,
  );
} else {
  await setUp(envText, {
    hasCredentials,
    hasAuditKey: auditKey !== '',
    hasCredentialsKey: credentialsKey !== '',
  });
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

/** Writes whichever of the credentials file and the two key lines is missing. */
async function setUp(
  currentEnv: string,
  state: {
    readonly hasCredentials: boolean;
    readonly hasAuditKey: boolean;
    readonly hasCredentialsKey: boolean;
  },
): Promise<void> {
  const added: string[] = [];
  let nextEnv = currentEnv;
  let wroteCredentials = false;
  if (!state.hasCredentials) {
    // A leftover key line may belong to a file the caller still needs: refuse
    // rather than replace it. An empty or commented line is absent, not a key.
    if (state.hasCredentialsKey) {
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
    wroteCredentials = true;
    nextEnv = append(nextEnv, KEY_NAME, key);
    added.push(KEY_NAME);
  }
  if (!state.hasAuditKey) {
    nextEnv = append(nextEnv, AUDIT_KEY_NAME, randomSecret(new Set()));
    added.push(AUDIT_KEY_NAME);
  }
  try {
    if (nextEnv !== currentEnv) {
      // `mode` applies only when the write creates the file, so an existing
      // `.env` is narrowed to its owner before the keys go into it.
      await chmod(ENV_FILE, 0o600).catch((error: unknown) => {
        if (errorCode(error) !== 'ENOENT') throw error;
      });
      await writeFile(ENV_FILE, nextEnv, { mode: 0o600 });
    }
  } catch (error) {
    // A key without its file is unusable: leave neither behind.
    if (wroteCredentials) await rm(CREDENTIALS_FILE, { force: true });
    throw error;
  }
  console.log(
    `Created ${wroteCredentials ? CREDENTIALS_FILE : 'nothing'} and added ${added.join(' and ')} to ${ENV_FILE}.`,
  );
}

/** The `code` of a Node system error, or `undefined` for anything else. */
function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

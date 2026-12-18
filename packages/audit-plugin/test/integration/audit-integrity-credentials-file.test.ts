/**
 * The reproduction: an application whose audit signing key lives in a real
 * `SecretsPlugin` credentials file — sealed with the exported
 * `sealCredentials`/`generateCredentialsKey`, opened by the
 * `credentials-file` provider — serves an `AuditPlugin` whose integrity key
 * NAMES that secret. Entries signed through the app verify with the key
 * stored in the file, and fail with a different one.
 *
 * Without secret-naming support this test fails at the factory call: the
 * `{ secretName }` entry is not a literal key, so `AuditPlugin(...)` refuses
 * it before the application ever starts.
 */
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { generateCredentialsKey, sealCredentials, SecretsPlugin } from '@setu-ts/secrets-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { IAuditLogger, ILogger, LogMetadata } from '@setu-ts/common';
import { AuditPlugin, verifyAuditEntries } from '../../src/index.ts';
import type { StoredAuditEntry } from '../../src/index.ts';
import { tempDir } from '../../../../test/node-helpers.ts';

/** The environment variable holding the credentials file's key. */
const KEY_NAME = 'SETU_TEST_AUDIT_CREDENTIALS_KEY';
/** The secret name inside the file that the audit integrity key names. */
const SECRET_NAME = 'AUDIT_SIGNING_KEY';
/** The signing key stored in the file: at least 32 bytes. */
const AUDIT_KEY = 'credentials-file-audit-signing-key-32b!';
/** A different ≥32-byte key: entries must NOT verify with it. */
const OTHER_KEY = 'a-different-credentials-file-key-32b!!';

const randomBytes = (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n));
const previousKey = process.env[KEY_NAME];
let dir: string | undefined;

afterEach(async () => {
  if (previousKey === undefined) delete process.env[KEY_NAME];
  else process.env[KEY_NAME] = previousKey;
  if (dir !== undefined) {
    await rm(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

/** A capturing `ILogger`: the `log` storage routes every record here. */
function makeCaptureLogger(): { logger: ILogger; records: StoredAuditEntry[] } {
  const records: StoredAuditEntry[] = [];
  const logger: ILogger = {
    level: 'info',
    fatal: () => {},
    error: () => {},
    warn: () => {},
    info: (_message: string, metadata?: LogMetadata) => {
      if (metadata !== undefined) records.push(metadata as unknown as StoredAuditEntry);
    },
    debug: () => {},
    trace: () => {},
    child: () => logger,
  };
  return { logger, records };
}

describe('AuditPlugin integrity key from a real SecretsPlugin credentials file', () => {
  it('signs entries that verify with the key stored in the file', async () => {
    // Seal a credentials file under a generated key, exactly as the
    // secrets-plugin documents: one AES-256-GCM envelope over the record.
    const credentialsKey = generateCredentialsKey({ randomBytes });
    dir = await tempDir({ prefix: 'audit-credentials-' });
    const path = join(dir, 'credentials.json');
    await writeFile(
      path,
      await sealCredentials(
        globalThis.crypto.subtle,
        credentialsKey,
        { [SECRET_NAME]: AUDIT_KEY },
        randomBytes,
      ),
    );
    process.env[KEY_NAME] = credentialsKey;

    const { logger, records } = makeCaptureLogger();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        SecretsPlugin({
          provider: 'credentials-file',
          options: { credentialsFile: { path, keyName: KEY_NAME } },
        }),
        AuditPlugin({
          storage: 'log',
          options: { logger },
          integrity: { keys: { '2026-12': { secretName: SECRET_NAME } }, current: '2026-12' },
        }),
      ],
    });
    await app.start();
    try {
      await app.services.get<IAuditLogger>(CAPABILITIES.AUDIT).log({
        action: 'user.login',
        resource: 'session',
        result: 'success',
      });
      const [entry] = records;
      expect(entry?.integrity?.keyId).toBe('2026-12');
      // The entry verifies with the key stored in the file…
      expect((await verifyAuditEntries([entry!], { '2026-12': AUDIT_KEY })).valid).toBe(true);
      // …and fails with a different one.
      const wrong = await verifyAuditEntries([entry!], { '2026-12': OTHER_KEY });
      expect(wrong.valid).toBe(false);
      expect(wrong.failures).toEqual([{ id: entry!.id, reason: 'mac-mismatch' }]);
    } finally {
      await app.stop();
    }
  });
});

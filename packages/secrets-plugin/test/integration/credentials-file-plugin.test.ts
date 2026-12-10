/**
 * The credentials-file provider through a kernel application on the real Node
 * runtime: the file is read with `runtime.fs`, the key from the environment.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { generateCredentialsKey, sealCredentials, SecretsPlugin } from '../../src/index.ts';

const KEY_NAME = 'SETU_TEST_CREDENTIALS_KEY';
const randomBytes = (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n));
let dir: string | undefined;
const previousKey = process.env[KEY_NAME];

afterEach(async () => {
  if (previousKey === undefined) delete process.env[KEY_NAME];
  else process.env[KEY_NAME] = previousKey;
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('SecretsPlugin credentials-file', () => {
  it('serves the file through ISecretManager and refuses a write', async () => {
    const key = generateCredentialsKey({ randomBytes });
    dir = await mkdtemp(join(tmpdir(), 'setu-credentials-'));
    const path = join(dir, 'credentials.json');
    await writeFile(
      path,
      await sealCredentials(crypto.subtle, key, { DATABASE_URL: 'postgres://db/app' }, randomBytes),
    );
    process.env[KEY_NAME] = key;
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        SecretsPlugin({
          provider: 'credentials-file',
          options: { credentialsFile: { path, keyName: KEY_NAME } },
        }),
      ],
    });
    await app.start();
    try {
      const secrets = app.services.get(CAPABILITIES.SECRETS);
      expect(await secrets.get('DATABASE_URL')).toBe('postgres://db/app');
      expect(await secrets.has('MISSING')).toBe(false);
      await expect(secrets.rotate('DATABASE_URL', 'x')).rejects.toThrow(/read-only/);
    } finally {
      await app.stop();
    }
  });

  it('does not start with a wrong key', async () => {
    dir = await mkdtemp(join(tmpdir(), 'setu-credentials-'));
    const path = join(dir, 'credentials.json');
    await writeFile(
      path,
      await sealCredentials(
        crypto.subtle,
        generateCredentialsKey({ randomBytes }),
        { A: 'x' },
        randomBytes,
      ),
    );
    process.env[KEY_NAME] = generateCredentialsKey({ randomBytes });
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        SecretsPlugin({
          provider: 'credentials-file',
          options: { credentialsFile: { path, keyName: KEY_NAME } },
        }),
      ],
    });
    await expect(app.start()).rejects.toThrow(/the key does not open this file/);
  });
});

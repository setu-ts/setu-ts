/**
 * `SecretsPlugin({ fieldKeys })` provides the keyring `DatabasePlugin({
 * encryption })` resolves when it is given none: the keys come from
 * environment secrets, and the store holds ciphertext.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { SecretsPlugin } from '../../src/index.ts';
import { EnvProvider } from '../../src/providers/env-provider.ts';
import { DatabasePlugin, DatabaseService } from '../../../database-plugin/src/index.ts';
import type { IDatabaseService } from '../../../database-plugin/src/index.ts';
import { MemoryAdapter } from '../../../database-plugin/src/adapters/memory/memory-adapter.ts';

const NAMES = ['FIELD_KEY_V1', 'FIELD_BLIND_INDEX_KEY'] as const;

afterEach(() => {
  for (const name of NAMES) delete process.env[name];
});

describe('SecretsPlugin fieldKeys with DatabasePlugin encryption', () => {
  it('should encrypt with keys read from environment secrets', async () => {
    process.env['FIELD_KEY_V1'] = 'env-field-key-0123456789-0123456789-0';
    process.env['FIELD_BLIND_INDEX_KEY'] = 'env-blind-key-0123456789-0123456789-0';
    const adapter = new MemoryAdapter();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'custom',
          adapter,
          encryption: {
            entities: {
              people: { fields: { name: true, doc: { blindIndex: { column: 'docIndex' } } } },
            },
          },
        }),
        SecretsPlugin({
          fieldKeys: {
            current: 'v1',
            keys: { v1: 'FIELD_KEY_V1' },
            blindIndex: 'FIELD_BLIND_INDEX_KEY',
          },
        }),
      ],
    });
    await app.start();
    try {
      const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      const repo = db.getRepository<Record<string, unknown>>('people');
      await repo.create({ id: 'p1', name: 'Ada', doc: 'D1' });
      expect((await repo.findAll({ where: { doc: 'D1' } })).map((row) => row['name'])).toEqual([
        'Ada',
      ]);
      const raw = new DatabaseService(adapter, (e) => adapter.createDataSource(e), 'memory');
      const stored = (await raw.getRepository<Record<string, unknown>>('people').findById('p1'))!;
      expect(stored['name']).toMatch(/^sfe1:v1:/);
      expect(stored['docIndex']).toMatch(/^[A-Za-z0-9_-]{43}$/);
    } finally {
      await app.stop();
    }
  });

  it('should fail to start on a missing or short key, and disconnect the provider', async () => {
    let ended = 0;
    const start = async (): Promise<unknown> => {
      const provider = vi
        .spyOn(EnvProvider.prototype, 'disconnect')
        .mockImplementation(() => Promise.resolve(void ended++));
      try {
        const app = createApplication({
          plugins: [
            RuntimePlugin(),
            SecretsPlugin({ fieldKeys: { current: 'v1', keys: { v1: 'FIELD_KEY_V1' } } }),
          ],
        });
        const error: unknown = await app.start().then(
          () => undefined,
          (caught: unknown) => caught,
        );
        if (error === undefined) await app.stop();
        return error;
      } finally {
        provider.mockRestore();
      }
    };
    expect(String(await start())).toContain("the secret 'FIELD_KEY_V1' for the key id 'v1'");
    expect(ended).toBe(1);
    process.env['FIELD_KEY_V1'] = 'too-short';
    expect(String(await start())).toMatch(/is not usable: .*shorter than 32 bytes/);
    expect(ended).toBe(2);
    process.env['FIELD_KEY_V1'] = 'env-field-key-0123456789-0123456789-0';
    expect(await start()).toBeUndefined();
  });
});

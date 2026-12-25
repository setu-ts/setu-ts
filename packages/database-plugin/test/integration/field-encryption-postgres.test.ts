/**
 * Field encryption against real PostgreSQL through the Drizzle arm: the row
 * the database holds carries ciphertext and a blind index, equality on the
 * blind-indexed field finds it, and the repository reads plaintext. Guarded on
 * `OUTBOX_POSTGRES_URL`, the variable CI sets on its Postgres service.
 *
 * @module
 */

import { drizzle } from 'drizzle-orm/node-postgres';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { createFieldKeyring } from '@setu-ts/common';

import { DrizzleAdapter } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import { compileEncryptionPlans, FieldCipher } from '../../src/encryption/field-encryption.ts';
import {
  applyFieldEncryption,
  indexPlansByEntityKey,
} from '../../src/services/database-service.ts';
import { createDrizzleDatabase, DatabaseService } from '../../src/index.ts';

const postgresUrl = process.env['OUTBOX_POSTGRES_URL'];

const people = pgTable('people', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  documentNumber: text('document_number'),
  documentNumberIndex: text('document_number_index'),
  fullName: text('full_name'),
});

describe(
  'field encryption over real PostgreSQL (Drizzle)',
  { skip: postgresUrl === undefined },
  () => {
    it('stores ciphertext and finds a row by its blind index', async () => {
      const schema = `field_encryption_${crypto.randomUUID().replaceAll('-', '')}`;
      const admin = new Pool({ connectionString: postgresUrl, max: 1 });
      let pool: Pool | undefined;
      let adapter: DrizzleAdapter | undefined;
      // Everything after the schema exists runs inside the try, so a failure
      // anywhere still drops the schema and closes both pools.
      try {
        await admin.query(`CREATE SCHEMA ${schema}`);
        pool = new Pool({
          connectionString: postgresUrl,
          max: 2,
          options: `-c search_path=${schema}`,
        });
        await pool.query(
          'CREATE TABLE people (id text PRIMARY KEY, tenant_id text NOT NULL, document_number text, ' +
            'document_number_index text, full_name text)',
        );
        const drizzleAdapter = new DrizzleAdapter({
          drizzleInstance: createDrizzleDatabase(drizzle(pool), (db, work) => db.transaction(work)),
          drizzleTables: { People: people },
        });
        adapter = drizzleAdapter;
        await drizzleAdapter.connect();
        const subtle = globalThis.crypto.subtle;
        const encryption = {
          plans: compileEncryptionPlans({
            entities: {
              People: {
                tenantColumn: 'tenantId',
                fields: {
                  documentNumber: { blindIndex: { column: 'documentNumberIndex' } },
                  fullName: true,
                },
              },
            },
          }),
          cipher: new FieldCipher(
            createFieldKeyring(subtle, {
              current: 'v1',
              keys: { v1: 'pg-field-key-0123456789-0123456789-0' },
              blindIndex: 'pg-blind-key-0123456789-0123456789-01',
            }),
            { subtle, randomBytes: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)) },
            'refuse',
          ),
        };
        const service = new DatabaseService(
          drizzleAdapter,
          (entity) => drizzleAdapter.createDataSource(entity),
          'drizzle',
        );
        applyFieldEncryption(
          service,
          encryption,
          indexPlansByEntityKey(drizzleAdapter, encryption.plans),
        );
        const repo = service.getRepository<Record<string, unknown>>('People');
        await repo.create({
          id: 'p1',
          tenantId: 't1',
          documentNumber: 'L01X00T47',
          fullName: 'Erika',
        });
        await repo.create({ id: 'p2', tenantId: 't1', documentNumber: 'L99', fullName: 'Max' });

        const { rows } = await pool.query<Record<string, string>>(
          'SELECT document_number, document_number_index, full_name FROM people WHERE id = $1',
          ['p1'],
        );
        expect(rows[0]?.['document_number']).toMatch(/^sfe1:v1:/);
        expect(rows[0]?.['full_name']).toMatch(/^sfe1:v1:/);
        expect(rows[0]?.['document_number_index']).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(JSON.stringify(rows)).not.toMatch(/Erika|L01X00T47/);

        const found = await repo.findAll({
          where: { tenantId: 't1', documentNumber: 'L01X00T47' },
        });
        expect(found).toEqual([
          { id: 'p1', tenantId: 't1', documentNumber: 'L01X00T47', fullName: 'Erika' },
        ]);

        // One damaged row fails the list, and the error says which one it was.
        await pool.query("UPDATE people SET full_name = 'sfe1:v1:damaged' WHERE id = 'p2'");
        for (const select of [undefined, ['fullName']] as const) {
          const listed = repo.findAll(select === undefined ? {} : { select: [...select] });
          await expect(listed).rejects.toMatchObject({
            name: 'FieldDecryptionError',
            key: { id: 'p2' },
            message: `Encrypted field 'People.fullName' of the row with id "p2" did not decrypt: malformed`,
          });
        }
      } finally {
        try {
          await adapter?.disconnect();
        } finally {
          try {
            await pool?.end();
          } finally {
            try {
              await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
            } finally {
              await admin.end();
            }
          }
        }
      }
    });
  },
);

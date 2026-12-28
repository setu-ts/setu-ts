/** MYSQL_URL, like POSTGRES_URL, selects a shared backend and runs in isolation. */
import { describe, expect, it } from 'vitest';
import { DuplicateKeyError, EntityNotFoundError, InvalidFieldValueError } from '@setu-ts/common';
import type { EntityKey } from '@setu-ts/common';
import { DatabaseService, PrismaAdapter } from '../../src/index.ts';
import { mysqlHarness } from '../fixtures/mysql-harness.ts';
import { mysqlConditionCells } from '../fixtures/mysql-condition-cells.ts';
import { prismaDecimalCells } from '../fixtures/prisma-decimal-cells.ts';

it(
  'mariadb serves FK, NOT NULL, length and lock timeout with rollback',
  { skip: !process.env['MYSQL_URL'] },
  async () => {
    await mysqlConditionCells('prisma');
  },
);

describe('Prisma real MySQL repository', { skip: !process.env['MYSQL_URL'] }, () => {
  it('answers 400 for a value an ENUM column lacks', async () => {
    const h = await mysqlHarness('prisma');
    try {
      await h.pool.query("ALTER TABLE `rows` MODIFY name ENUM('on', 'off')");
      const repo = h.database.getRepository<Record<string, unknown>>('Row');
      await repo.create({ id: 'enum', name: 'on', version: 1, balance: 1 });
      const refused = await repo
        .update('enum', { name: 'broken' })
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(InvalidFieldValueError);
      expect(String(refused)).not.toContain('broken');
      expect(await repo.findById('enum')).toMatchObject({ name: 'on' });
    } finally {
      await h.dispose();
    }
  });

  it('stores a decimal object and refuses one that only resembles it', async () => {
    const h = await mysqlHarness('prisma');
    try {
      await h.pool.query(
        'CREATE TABLE amounts (id varchar(191) PRIMARY KEY, amount decimal(20,5))',
      );
      await prismaDecimalCells(h.database, 'Amount', { id: 'decimal' });
    } finally {
      await h.dispose();
    }
  });

  it('refuses a fraction on an Int field, in a transaction too, and touches no row', async () => {
    const h = await mysqlHarness('prisma');
    try {
      const repo = h.database.getRepository<Record<string, unknown>>('Row');
      await repo.create({ id: 'whole', version: 1, balance: 1 });
      const refused = { name: 'InvalidFieldValueError' };
      const filter = {
        type: 'comparison',
        field: 'version',
        operator: 'in',
        value: [1.5],
      } as const;
      await expect(repo.findAll({ where: { version: 1.5 } })).rejects.toMatchObject(refused);
      await expect(repo.count({ filter })).rejects.toMatchObject(refused);
      await expect(repo.deleteWhere!('whole', { version: 1.5 })).rejects.toMatchObject(refused);
      await h.database.transaction(async (uow) => {
        const tx = uow.getRepository<Record<string, unknown>>('Row');
        await expect(
          tx.updateWhere!('whole', { version: 1.5 }, { balance: 9 }),
        ).rejects.toMatchObject(refused);
      });
      expect(await repo.findAll({ where: { version: 1 } })).toMatchObject([
        { id: 'whole', balance: 1 },
      ]);
    } finally {
      await h.dispose();
    }
  });

  it('answers EntityNotFoundError for an update of a missing row', async () => {
    const h = await mysqlHarness('prisma');
    try {
      const repo = h.database.getRepository<Record<string, unknown>>('BusinessMember');
      await expect(repo.update('nobody', { businessId: null })).rejects.toBeInstanceOf(
        EntityNotFoundError,
      );
    } finally {
      await h.dispose();
    }
  });

  it('writes the own columns of a model, through an extended client too', async () => {
    const h = await mysqlHarness('prisma');
    try {
      const extended = new PrismaAdapter({
        prismaClient: h.client!.$extends({
          result: { row: { label: { needs: { name: true }, compute: () => 'label' } } },
          query: {
            $allModels: {
              $allOperations: ({ args, query }: { args: unknown; query(args: unknown): unknown }) =>
                query(args),
            },
          },
        }) as never,
        provider: 'mysql',
      });
      await extended.connect();
      const database = new DatabaseService(
        extended,
        (entity) => extended.createDataSource(entity),
        'prisma',
      );
      for (const [index, db] of [h.database, database].entries()) {
        const id = `own-${index}`;
        const members = db.getRepository<Record<string, unknown>>('BusinessMember');
        const refused = { name: 'UnknownPayloadFieldError' };
        for (const business of [
          { create: { id: 'other' } },
          { connect: { id: 'other' } },
          { connectOrCreate: { where: { id: 'other' }, create: { id: 'other' } } },
          { disconnect: true },
        ]) {
          await expect(members.create({ id, business })).rejects.toMatchObject(refused);
          await expect(members.update(id, { business })).rejects.toMatchObject(refused);
          await expect(members.updateWhere!(id, { id }, { business })).rejects.toMatchObject(
            refused,
          );
        }
        // Each record through its own repository, in one transaction.
        await db.transaction(async (uow) => {
          await uow.getRepository<Record<string, unknown>>('Business').create({ id });
          await uow
            .getRepository<Record<string, unknown>>('BusinessMember')
            .create({ id, businessId: id });
        });
        const [stored] = await h.database.query<{ business_id: string }>(
          'SELECT business_id FROM business_members WHERE id = ?',
          [id],
        );
        expect(stored).toEqual({ business_id: id });

        const rows = db.getRepository<Record<string, unknown>>('Row');
        const profile = { create: { deep: [1, { connect: true }] } };
        await rows.create({ id, version: 1, balance: 5, profile });
        await rows.update(id, { id, balance: { increment: 2 }, name: { set: 'a' } });
        expect(await rows.findById(id)).toMatchObject({ balance: 7, name: 'a', profile });
        expect(
          await rows.updateWhere!(id, { version: 1 }, { version: { increment: 1 }, profile: {} }),
        ).toMatchObject({ version: 2, profile: {} });
      }
      const [other] = await h.database.query<{ count: number }>(
        "SELECT COUNT(*) AS count FROM business WHERE id = 'other'",
      );
      expect(Number(other!.count)).toBe(0);
    } finally {
      await h.dispose();
    }
  });

  it(
    'stores JSON data with a marker key and as deep as MySQL allows, and reads both back',
    { skip: !process.env['MYSQL_URL'] },
    async () => {
      const h = await mysqlHarness('prisma');
      try {
        const rows = h.database.getRepository<Record<string, unknown>>('Row');
        const marked = { $type: 'Json', value: 'x' };
        let value: Record<string, unknown> = {};
        for (let level = 1; level < 100; level += 1) value = { a: value };
        await rows.create({ id: 'marked-json', version: 1, balance: 1, profile: marked });
        await rows.create({ id: 'deep-json', version: 1, balance: 1, profile: value });
        expect(await rows.findById('marked-json')).toMatchObject({ profile: marked });
        expect(await rows.findById('deep-json')).toMatchObject({ profile: value });
        await expect(
          rows.create({ id: 'too-deep-json', version: 1, balance: 1, profile: { a: value } }),
        ).rejects.toBeInstanceOf(InvalidFieldValueError);
        expect(await rows.findById('too-deep-json')).toBeNull();
      } finally {
        await h.dispose();
      }
    },
  );

  it('conjoins composite keys and tenant predicates on root and transaction clients', async () => {
    const h = await mysqlHarness('prisma');
    try {
      const repo = h.database.getRepository<Record<string, unknown>, EntityKey>('Compound');
      const key = { tenantId: 'a', id: 'row' };
      await repo.create({ ...key, version: 1, balance: 100 });
      expect(await repo.updateWhere!(key, { tenantId: 'b' }, { balance: 0 })).toBeNull();
      await h.database.transaction(async (uow) => {
        const tx = uow.getRepository<Record<string, unknown>, EntityKey>('Compound');
        expect(await tx.updateWhere!(key, { version: 1 }, { version: 2 })).toMatchObject({
          version: 2,
        });
        expect(await tx.deleteWhere!(key, { version: 1 })).toBe(false);
      });
      expect(await repo.findById(key)).toMatchObject({ balance: 100, version: 2 });
      await h.database.query('INSERT INTO `rows` (id, version, balance) VALUES (?, ?, ?)', [
        'duplicate',
        1,
        100,
      ]);
      await expect(
        h.database.query('INSERT INTO `rows` (id, version, balance) VALUES (?, ?, ?)', [
          'duplicate',
          1,
          100,
        ]),
      ).rejects.toBeInstanceOf(DuplicateKeyError);
    } finally {
      await h.dispose();
    }
  });
});

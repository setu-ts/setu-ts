/** MYSQL_URL, like POSTGRES_URL, selects a shared backend and runs in isolation. */
import { describe, expect, it } from 'vitest';
import { DuplicateKeyError, EntityNotFoundError, InvalidFieldValueError } from '@setu-ts/common';
import type { EntityKey } from '@setu-ts/common';
import { mysqlHarness } from '../fixtures/mysql-harness.ts';
import { mysqlConditionCells } from '../fixtures/mysql-condition-cells.ts';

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

  it('tells a missing row from a missing related row in a nested write', async () => {
    const h = await mysqlHarness('prisma');
    try {
      const repo = h.database.getRepository<Record<string, unknown>>('BusinessMember');
      const connect = { business: { connect: { id: 'nowhere' } } };
      await expect(repo.update('nobody', connect)).rejects.toBeInstanceOf(EntityNotFoundError);
      await repo.create({ id: 'member' });
      const related: unknown = await repo
        .update('member', connect)
        .catch((error: unknown) => error);
      expect(related).not.toBeInstanceOf(EntityNotFoundError);
      expect(related).toMatchObject({ code: 'P2025' });
    } finally {
      await h.dispose();
    }
  });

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

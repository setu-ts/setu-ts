import { expect } from 'vitest';
import { Decimal } from '@prisma/client/runtime/client';
import type { DatabaseService } from '../../src/index.ts';
import { PRISMA_RESERVED_NAME } from '../../src/query/query-input.ts';

/** Writes and reads decimals through a live database; refuses objects that only resemble one. */
export async function prismaDecimalCells(
  database: DatabaseService,
  entity: string,
  row: Record<string, unknown>,
): Promise<void> {
  const repo = database.getRepository<Record<string, unknown>>(entity);
  const id = String(row['id']);
  const amount = new Decimal('-12.5');
  const stored = async (): Promise<string> =>
    String((await repo.findById(id))?.['amount'] ?? 'none');
  await repo.create({ ...row, amount });
  try {
    expect(await stored()).toBe('-12.5');
    expect(await repo.count({ where: { id, amount } })).toBe(1);
    expect(await repo.count({ where: { id, amount: new Decimal('12.5') } })).toBe(0);

    const members = { s: 1, e: 0, d: [7], toFixed: () => '7' };
    const { s: _sign, ...unsigned } = members;
    const { e: _exponent, ...unscaled } = members;
    for (const lookalike of [
      unsigned,
      unscaled,
      { ...members, s: '1' },
      { ...members, [PRISMA_RESERVED_NAME]: true, values: '7' },
    ]) {
      const value = Object.assign(Object.create({}) as object, lookalike);
      const refused = { name: 'InvalidFieldValueError' };
      await expect(repo.update(id, { amount: value })).rejects.toMatchObject(refused);
      await expect(repo.create({ ...row, amount: value })).rejects.toMatchObject(refused);
      await expect(repo.count({ where: { id, amount: value } })).rejects.toMatchObject({
        name: 'InvalidQueryError',
      });
    }
    expect(await stored()).toBe('-12.5');
  } finally {
    await repo.delete(id);
  }
}

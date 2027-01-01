/** The adapters that know their entities say whether a name is one of them. */
import { expect, it } from 'vitest';
import { DrizzleAdapter } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import { PrismaAdapter } from '../../src/adapters/prisma/prisma-adapter.ts';

it('answers for the tables of drizzle and for the models of prisma', async () => {
  const drizzle = new DrizzleAdapter({ drizzleTables: { orders: {} } } as never);
  expect(['orders', 'ordres', 'toString'].map((name) => drizzle.hasEntity(name))).toEqual([
    true,
    false,
    false,
  ]);

  const prisma = new PrismaAdapter({
    prismaClient: {
      order: { findMany: () => Promise.resolve([]) },
      $connect: async () => {},
      $disconnect: async () => {},
      $transaction: async () => {},
    },
  } as never);
  expect(prisma.hasEntity('Order')).toBe(false);
  await prisma.connect();
  expect(
    ['Order', 'order', 'Ordre', '$connect', 'toString', '__proto__'].map((name) =>
      prisma.hasEntity(name),
    ),
  ).toEqual([true, true, false, false, false, false]);
});

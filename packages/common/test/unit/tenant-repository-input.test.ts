/**
 * The tenant repository accepts a generated `interface` as the input of
 * `create` and `update` without being spread. The CLI generates entity inputs
 * as interfaces, and an interface carries no index signature, so a bare
 * `Readonly<Record<string, unknown>>` parameter refuses it with TS2345 — the
 * application had to spread the input to compile.
 *
 * The assertions below are type-level: they fail `tsc` (and so
 * `pnpm run check`) when the parameter is narrowed again, and the calls run
 * so the file is a real test, not only a type pin.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { ITenantRepository } from '../../src/index.ts';

/** The shape the CLI generates for an entity's write input. */
interface PaymentInput {
  amount: number;
  currency: string;
}

interface Payment {
  id: string;
  amount: number;
  currency: string;
}

/** A repository stand-in that records the data it was handed. */
function recordingRepository(): {
  readonly repository: ITenantRepository<Payment, string>;
  readonly received: unknown[];
} {
  const received: unknown[] = [];
  const repository: ITenantRepository<Payment, string> = {
    findAll: () => Promise.resolve([]),
    findById: () => Promise.resolve(null),
    find: () => Promise.resolve([]),
    create: (data) => {
      received.push(data);
      return Promise.resolve({ id: 'p1', amount: 1, currency: 'eur' });
    },
    update: (_id, data) => {
      received.push(data);
      return Promise.resolve(null);
    },
    delete: () => Promise.resolve(false),
  };
  return { repository, received };
}

describe('ITenantRepository write input', () => {
  it('accepts a generated interface as the data of create', async () => {
    const { repository, received } = recordingRepository();
    const input: PaymentInput = { amount: 25, currency: 'eur' };
    const created = await repository.create(input);
    expect(created.id).toBe('p1');
    expect(received[0]).toEqual({ amount: 25, currency: 'eur' });
  });

  it('accepts a generated interface as the data of update', async () => {
    const { repository, received } = recordingRepository();
    const input: PaymentInput = { amount: 25, currency: 'eur' };
    await expect(repository.update('p1', input)).resolves.toBeNull();
    expect(received[0]).toEqual({ amount: 25, currency: 'eur' });
  });

  it('still accepts a plain record as the data of create and update', async () => {
    const { repository, received } = recordingRepository();
    const record: Readonly<Record<string, unknown>> = { amount: 25, currency: 'eur' };
    await repository.create(record);
    await repository.update('p1', record);
    expect(received).toEqual([record, record]);
  });
});

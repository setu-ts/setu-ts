import { expect, it } from 'vitest';
import { createDrizzleDataSource } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import { UnsupportedQueryFeatureError } from '../../src/errors.ts';
import { operators } from '../fixtures/conditional-sources.ts';
import {
  createFakeDrizzleInstance,
  createFakeDrizzleTable,
} from '../fixtures/fake-drizzle-instance.ts';

it('requires an IS NULL operator only when the where value is null', async () => {
  const legacy = { ...operators };
  delete legacy.isNull;
  const native = createFakeDrizzleInstance();
  const source = createDrizzleDataSource(
    native,
    'user',
    { user: createFakeDrizzleTable('user') },
    legacy,
  );
  await source.create({ id: 'example', deletedAt: null });
  expect(await source.count({ id: 'example' })).toBe(1);
  await expect(source.count({ deletedAt: null })).rejects.toBeInstanceOf(
    UnsupportedQueryFeatureError,
  );
});

/**
 * Conditional writes inside a D1 transaction, and columns a table does not have,
 * on wrangler's local D1: the engine's own error text, its rollback of a failed
 * `batch()`, and its values.
 *
 * Guarded like the other workerd tests: skipped off CI when the `wrangler`
 * binary cannot run, failed on CI. Production D1 is not covered here.
 *
 * @module
 */
import { afterAll, beforeAll, describe, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import type { ID1Database } from '../../src/index.ts';
import { D1_CONFIGURED_COLUMN_CASES } from '../d1-configured-column-cases.ts';
import { D1_COLUMN_CASES } from '../d1-column-cases.ts';
import { D1_TRANSACTION_CASES } from '../d1-transaction-cases.ts';
import { D1_TYPED_COLUMN_CASES } from '../d1-typed-column-cases.ts';

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const wrangler = at('../../node_modules/.bin/wrangler');
const onCi = process.env['CI'] === 'true';
const hasWrangler = spawnSync(wrangler, ['--version'], { encoding: 'utf8' }).status === 0;

describe.skipIf(!hasWrangler && !onCi)('conditional writes and unknown columns on local D1', () => {
  let db: ID1Database;
  let dispose: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const { getPlatformProxy } = await import('wrangler');
    const platform = await getPlatformProxy<{ DB: ID1Database }>({
      configPath: at('./fixtures/workerd-d1/wrangler.toml'),
      persist: false,
    });
    db = platform.env.DB;
    dispose = platform.dispose;
  }, 120_000);

  afterAll(async () => {
    await dispose?.();
  });

  for (const [name, run] of Object.entries({
    ...D1_TRANSACTION_CASES,
    ...D1_COLUMN_CASES,
    ...D1_CONFIGURED_COLUMN_CASES,
    ...D1_TYPED_COLUMN_CASES,
  })) {
    it(name, () => run(db), 60_000);
  }
});

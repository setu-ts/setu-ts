/**
 * The shared storage conformance table over wrangler's local R2, through
 * `R2Storage` directly. Every case runs with its own key prefix, so the
 * table's empty-store assumption holds against one shared bucket.
 *
 * Guarded like the other workerd tests: skipped off CI when the `wrangler`
 * binary cannot run, failed on CI. Production R2 is not covered here.
 *
 * @module
 */
import { afterAll, beforeAll, describe, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import type { IR2Bucket } from '../../src/index.ts';
import { R2Storage } from '../../src/index.ts';
import {
  STORAGE_CASES,
  type StorageConformanceFeatures,
} from '../../../storage-plugin/test/fixtures/storage-conformance.ts';

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const wrangler = at('../../node_modules/.bin/wrangler');
const onCi = process.env['CI'] === 'true';
const hasWrangler = spawnSync(wrangler, ['--version'], { encoding: 'utf8' }).status === 0;

const FEATURES: StorageConformanceFeatures = {
  keepsAttributes: true,
  signs: false,
  keyWithEmptyPart: true,
};

describe.skipIf(!hasWrangler && !onCi)('STORAGE_CASES over local R2', () => {
  let bucket: IR2Bucket;
  let dispose: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const { getPlatformProxy } = await import('wrangler');
    const platform = await getPlatformProxy<{ BUCKET: IR2Bucket }>({
      configPath: at('./fixtures/workerd-r2/wrangler.toml'),
      persist: false,
    });
    bucket = platform.env.BUCKET;
    dispose = platform.dispose;
  }, 120_000);

  afterAll(async () => {
    await dispose?.();
  });

  let caseIndex = 0;
  for (const [name, run] of Object.entries(STORAGE_CASES)) {
    const prefix = `case-${caseIndex++}/`;
    it(name, () => run(new R2Storage(bucket, { prefix }), FEATURES), 60_000);
  }
});

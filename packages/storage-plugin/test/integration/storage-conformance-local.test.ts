/**
 * Runs the shared {@linkcode STORAGE_CASES} table over the local backend
 * through `StorageService`, against a real file system. Every case runs
 * on its own folder with a unique name, created before and removed after
 * the case, so the table's empty-store assumption holds.
 *
 * @module
 */
import { rm } from 'node:fs/promises';
import { describe, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { tempDir } from '../../../../test/node-helpers.ts';
import { LocalStorageProvider } from '../../src/providers/local-provider.ts';
import { StorageService } from '../../src/services/storage-service.ts';
import { STORAGE_CASES, type StorageConformanceFeatures } from '../fixtures/storage-conformance.ts';

const FEATURES: StorageConformanceFeatures = {
  keepsAttributes: false,
  signs: false,
  keyWithEmptyPart: false,
};

describe('STORAGE_CASES over local', () => {
  for (const [name, run] of Object.entries(STORAGE_CASES)) {
    it(name, async () => {
      const directory = await tempDir({ prefix: 'setu-local-conformance-' });
      const root = `${directory}/root`;
      const runtime = await createNodeRuntimeServices();
      const provider = new LocalStorageProvider(runtime.fs, { rootDir: root });
      await provider.connect();
      try {
        await run(new StorageService(provider), FEATURES);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
});

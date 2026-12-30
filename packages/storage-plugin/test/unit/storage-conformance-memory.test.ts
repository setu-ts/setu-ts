/**
 * Runs the shared {@linkcode STORAGE_CASES} table over the memory backend
 * through `StorageService`. Later backends add one entry to `BACKENDS`
 * below; the table itself does not change.
 *
 * @module
 */
import { describe, it } from 'vitest';
import type { IStorage } from '@setu-ts/common';
import { MemoryProvider } from '../../src/providers/memory-provider.ts';
import { StorageService } from '../../src/services/storage-service.ts';
import { STORAGE_CASES, type StorageConformanceFeatures } from '../fixtures/storage-conformance.ts';

/** One backend the shared table runs over: a factory and its features. */
interface BackendUnderTest {
  readonly name: string;
  readonly create: () => IStorage;
  readonly features: StorageConformanceFeatures;
}

const BACKENDS: readonly BackendUnderTest[] = [
  {
    name: 'memory',
    create: () => new StorageService(new MemoryProvider(() => 1_700_000_000_000)),
    features: { keepsAttributes: true, signs: true, keyWithEmptyPart: true },
  },
];

for (const backend of BACKENDS) {
  describe(`STORAGE_CASES over ${backend.name}`, () => {
    for (const [name, run] of Object.entries(STORAGE_CASES)) {
      it(name, async () => {
        await run(backend.create(), backend.features);
      });
    }
  });
}

/**
 * A storage outage stays visible to health without withdrawing the instance
 * from readiness rotation. Through the REAL kernel: the storage indicator is
 * registered with `readiness: false`, yet still reports the outage when asked
 * (what `/health` reads). An application opts back in through the health
 * plugin's per-indicator override; that override lives in another package, so
 * this test asserts the registration and the reporting indicator directly.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { StoragePlugin } from '../../src/index.ts';
import type { IS3Backend } from '../../src/interfaces/index.ts';

/** The shape the kernel stores for each registered health indicator. */
interface IndicatorRegistration {
  readonly name: string;
  readonly check: () => Promise<{ status: string; data?: unknown }>;
  readonly readiness?: boolean;
}

/** An S3 backend whose bucket probe always fails: a storage outage. */
function unreachableBackend(): IS3Backend {
  return {
    put: () => Promise.resolve(),
    get: () => Promise.resolve(null),
    delete: () => Promise.resolve(false),
    head: () => Promise.reject(new Error('storage unavailable')),
    getSignedUrl: () => Promise.resolve(''),
    getStream: () => Promise.resolve(null),
  };
}

describe('storage readiness through the kernel', () => {
  it('registers storage outside readiness while its indicator still reports the outage', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        StoragePlugin({
          provider: 's3',
          options: { bucket: 'b', client: unreachableBackend() },
        }),
      ],
    });
    await app.start();
    try {
      const indicators = app.services.getAll<IndicatorRegistration>(CAPABILITIES.HEALTH_INDICATOR);
      const storage = indicators.find((indicator) => indicator.name === CAPABILITIES.STORAGE);
      expect(storage).toBeDefined();
      // Excluded from readiness by default: an outage must not drain replicas.
      expect(storage!.readiness).toBe(false);
      // Still a reporting indicator: asked directly (as /health does), it
      // answers the real outage rather than disappearing.
      const result = await storage!.check();
      expect(result.status).toBe('down');
      expect(result.data).toMatchObject({ provider: 's3', reachable: false });
    } finally {
      await app.stop();
    }
  });
});

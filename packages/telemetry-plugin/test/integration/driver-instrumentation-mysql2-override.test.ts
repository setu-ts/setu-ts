/**
 * REAL mysql2 statement-masking override: an app config of
 * `maskStatement: false` turns the loader's masking default back off, and the
 * real driver then records the RAW statement — the inlined literal included.
 *
 * This lives in its OWN file on purpose. `require-in-the-middle` caches a
 * patched driver module for the life of the process, so a second instrumentation
 * for the SAME module (`mysql2`) never re-patches it — the default-masking probe
 * in `driver-instrumentation-real.test.ts` already holds that patch. One mysql2
 * scenario per process keeps both probes honest against the real driver.
 *
 * The probe is marked skipped when `MYSQL_URL` or an optional package is missing.
 *
 * @module
 * @since 0.14.0
 */
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import {
  closeProbe,
  type ProbeInstrumentation,
  realProvider,
  recordedStatement,
} from '../fixtures/driver-probe.ts';
import { loadOptionalProbePackage } from '../fixtures/optional-probe-package.ts';

import { loadMysql2Instrumentation } from '../../src/instrumentation/database-instrumentation.ts';

describe('REAL mysql2 maskStatement override', () => {
  it('an app config with maskStatement: false overrides the masking default (guarded)', async (ctx) => {
    const url = process.env['MYSQL_URL'];
    if (url === undefined) {
      ctx.skip();
      return;
    }
    const { exporter, provider } = await realProvider(ctx);
    let instrumentation: ProbeInstrumentation | undefined;
    let connection: import('mysql2/promise').Connection | undefined;
    try {
      const { instance } = await loadOptionalProbePackage(
        ctx,
        '@opentelemetry/instrumentation-mysql2',
        () => loadMysql2Instrumentation({ maskStatement: false }),
      );
      instrumentation = instance as ProbeInstrumentation;
      instrumentation.setTracerProvider(provider);
      instrumentation.enable();
      // Use Node's loader so the enabled instrumentation can patch the driver.
      const mysql = await loadOptionalProbePackage(
        ctx,
        'mysql2/promise',
        () => createRequire(import.meta.url)('mysql2/promise') as typeof import('mysql2/promise'),
      );
      connection = await mysql.createConnection({ uri: url, allowPublicKeyRetrieval: true });
      // The app switched masking off: the RAW statement — the inlined literal
      // included — is what the span records.
      await connection.query('SELECT 42 AS answer');
      const statement = recordedStatement(exporter, 'full_query_text');
      expect(statement).toBeDefined();
      expect(statement).toContain('42');
    } finally {
      await closeProbe(provider, instrumentation, () => connection?.end());
    }
  });
});

/**
 * Public positive control for the guarded fetch (plan M151 §6): one real
 * HTTPS call to a public target, TLS verified with the runtime's default
 * settings. Skipped unless `GUARDED_FETCH_PUBLIC_URL` names the target, so a
 * network-less environment stays green. This file runs it on Node; with the
 * same variable set, `guarded-fetch-bun-deno.test.ts` runs it on Bun and Deno.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createRuntimeServices } from '../../src/index.ts';

const publicUrl = process.env['GUARDED_FETCH_PUBLIC_URL'];

describe.runIf(publicUrl !== undefined && publicUrl !== '')('guarded fetch public control', () => {
  it(`reaches ${publicUrl} with TLS verified`, async () => {
    const runtime = createRuntimeServices();
    expect(typeof runtime.createGuardedFetch).toBe('function');
    const guarded = runtime.createGuardedFetch!();
    // No trusted origins, no injected resolver: the public target must pass
    // the real classification and the real node:dns lookup, over the
    // runtime's own TLS verification (never relaxed by the guard).
    const response = await guarded(publicUrl!);
    expect(response.status).toBeGreaterThanOrEqual(200);
    expect(response.status).toBeLessThan(300);
    expect(await response.text()).not.toBe('');
  }, 30_000);
});

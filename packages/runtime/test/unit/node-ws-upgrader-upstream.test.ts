/**
 * `upgradeUrl` and `validateRequestTarget` in `node-ws-upgrader.ts` are a copy
 * of the `src/url.ts` rules of `@hono/node-server` 2.1.13, which the package
 * does not export. This test fingerprints that block of the installed copy, so
 * a lockfile move to a release that changes it fails here until the copy is
 * ported again and the fingerprint updated.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** sha256 of `//#region src/url.ts` … `//#endregion` in 2.1.13's `dist/index.mjs`. */
const PORTED_URL_RULES = 'bf7f4d708a5c4dbd53ac906921ab7a9f53b65d2352c6ec3cc559be8bc3733dbc';

describe('the URL rules copied from @hono/node-server', () => {
  it('match the installed release, so the upgrade path agrees with the plain path', () => {
    const entry = createRequire(import.meta.url).resolve('@hono/node-server');
    const source = readFileSync(join(dirname(entry), 'index.mjs'), 'utf8');
    const start = source.indexOf('//#region src/url.ts');
    expect(start).toBeGreaterThanOrEqual(0);
    const block = source.slice(start, source.indexOf('//#endregion', start));
    expect(createHash('sha256').update(block).digest('hex')).toBe(PORTED_URL_RULES);
  });
});

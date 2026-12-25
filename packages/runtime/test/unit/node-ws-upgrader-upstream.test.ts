/**
 * `upgradeUrl` and `validateRequestTarget` in `node-ws-upgrader.ts` copy rules
 * of `@hono/node-server` 2.1.13 that the package does not export: the
 * `src/url.ts` block (`buildUrl`, `validateRequestTarget` and their patterns)
 * and its WebSocket `createUpgradeRequest` (the absolute-form branch, and a
 * missing `Host` read as `localhost`). This test fingerprints both in the
 * installed copy, so a lockfile move to a release that changes either fails
 * here until the copy is ported again and the fingerprints updated.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** sha256 of `//#region src/url.ts` … `//#endregion` in 2.1.13's `dist/index.mjs`. */
const PORTED_URL_RULES = 'bf7f4d708a5c4dbd53ac906921ab7a9f53b65d2352c6ec3cc559be8bc3733dbc';
/** sha256 of 2.1.13's `const createUpgradeRequest = …};` in the same file. */
const PORTED_UPGRADE_REQUEST = '080c08ecabcf0da26e055c2ac413a74407b1ed6a7944d69be221923885b132fb';

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

describe('the rules copied from @hono/node-server', () => {
  const entry = createRequire(import.meta.url).resolve('@hono/node-server');
  const source = readFileSync(join(dirname(entry), 'index.mjs'), 'utf8');

  it('match the installed URL rules, so the upgrade path agrees with the plain path', () => {
    const start = source.indexOf('//#region src/url.ts');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(sha256(source.slice(start, source.indexOf('//#endregion', start)))).toBe(
      PORTED_URL_RULES,
    );
  });

  it('match the installed upgrade-request builder', () => {
    const start = source.indexOf('const createUpgradeRequest = ');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(sha256(source.slice(start, source.indexOf('\n};\n', start) + 3))).toBe(
      PORTED_UPGRADE_REQUEST,
    );
  });
});

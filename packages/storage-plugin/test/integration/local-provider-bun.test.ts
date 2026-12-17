import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Bun would resolve `@setu-ts/*` through each package's `exports` to a built
// `dist/`, absent on a fresh checkout and stale after an edit. The repository's
// type-check config maps every workspace export to source, as Vitest does.
const SOURCE_PATHS = fileURLToPath(new URL('../../../../tsconfig.check.json', import.meta.url));

describe('local storage on Bun', () => {
  it('preserves ENOENT and publishes complete streamed files through the real Bun writer', (context) => {
    const result = spawnSync(
      'bun',
      [
        `--tsconfig-override=${SOURCE_PATHS}`,
        fileURLToPath(new URL('../fixtures/bun-local-absence.ts', import.meta.url)),
      ],
      { encoding: 'utf8', timeout: 15_000 },
    );
    if (result.error && 'code' in result.error && result.error.code === 'ENOENT') context.skip();
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
});

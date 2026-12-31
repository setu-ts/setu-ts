import { WorkersResponse } from '../../../../test/node-helpers.ts';
import { afterAll, beforeAll } from 'vitest';
const nativeResponse = globalThis.Response;
beforeAll(() => {
  globalThis.Response = WorkersResponse;
});
afterAll(() => {
  globalThis.Response = nativeResponse;
});
/**
 * The `env` partition through the real `RuntimePlugin`: what an application's
 * `runtime.env` actually carries for each kind of `[vars]` value. `common`
 * owns the partition's table; this file owns the runtime wiring, which a test
 * in `common` may not import.
 */

import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';

/** One row of the table, as an application passes it to `RuntimePlugin`. */
const CASES: readonly {
  readonly name: string;
  readonly value: unknown;
  readonly inEnv: string | undefined;
}[] = [
  { name: 'a string', value: 'secret', inEnv: 'secret' },
  { name: 'an empty string', value: '', inEnv: '' },
  { name: 'a finite number', value: 8787, inEnv: '8787' },
  { name: 'a boolean', value: true, inEnv: 'true' },
  { name: 'NaN', value: Number.NaN, inEnv: undefined },
  { name: 'a plain object', value: { body: 1000 }, inEnv: '{"body":1000}' },
  { name: 'an array', value: ['a'], inEnv: '["a"]' },
  { name: 'a binding', value: { get: () => {} }, inEnv: undefined },
  { name: 'null', value: null, inEnv: undefined },
  { name: 'undefined', value: undefined, inEnv: undefined },
];

describe('RuntimePlugin env partition', () => {
  // `platform: 'cloudflare-workers'` stands in for the Workers runtime, so
  // the env reaches runtime.env through splitWorkerEnv instead of
  // `process.env` on the Node detection path.
  it.each(CASES)(
    'carries $name for runtime.env as the partition says',
    async ({ value, inEnv }) => {
      const app = createApplication({
        plugins: [RuntimePlugin({ platform: 'cloudflare-workers', env: { ENTRY: value } })],
      });
      await app.start();
      try {
        const runtime = app.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
        expect(runtime.env['ENTRY']).toBe(inEnv);
      } finally {
        await app.stop();
      }
    },
  );
});

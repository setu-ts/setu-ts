import { createTestApp } from '@setu-ts/testing';
import type { IKernelApplication } from '@setu-ts/kernel';

import { createApp } from '../../setu.config.ts';

/**
 * This file belongs to the application: setu writes it once and never overwrites
 * it. Every generated test that boots the application in process (`npm test`)
 * builds it here, so one edit keeps them all offline: when `setu add` wires
 * a backend the tests cannot reach, its note shows the `without`/`overrides`
 * to add inside this function. (A full-stack module's `<name>.test.ts` drives
 * its service directly and does not import this file.) The `*.e2e.test.ts`
 * files boot the real application through `test/support/server.ts` instead.
 */
export async function createTestApplication(): Promise<IKernelApplication> {
  return createTestApp({ app: await createApp() });
}

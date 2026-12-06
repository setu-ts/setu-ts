/**
 * @module microservice-starter unit tests — null tier arms
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { CapabilityToken } from '@setu-ts/common';
import { createMicroserviceApp } from '../../src/index.ts';

/**
 * The four tier arms and the capability each plugin registers under. A `null`
 * value must be treated as absent — the plugin is always registered, with
 * its default configuration.
 */
const TIERS: ReadonlyArray<readonly [string, CapabilityToken]> = [
  ['messaging', CAPABILITIES.MESSAGING],
  ['queue', CAPABILITIES.QUEUE],
  ['resilience', CAPABILITIES.RESILIENCE],
  ['telemetry', CAPABILITIES.TELEMETRY],
];

describe('microservice-starter / null tier arms', () => {
  for (const [arm, capability] of TIERS) {
    it(`${arm} accepts null and the plugin stays registered`, async () => {
      const app = createMicroserviceApp({ [arm]: null } as never);
      await app.start({ port: 0, hostname: '127.0.0.1' });
      try {
        expect(app.services.has(capability)).toBe(true);
      } finally {
        await app.stop();
      }
    });
  }
});

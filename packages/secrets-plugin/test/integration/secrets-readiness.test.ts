import { describe, expect, it } from 'vitest';
import type { HealthReport } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { HealthPlugin } from '@setu-ts/health-plugin';
import { SecretsPlugin } from '../../src/index.ts';

describe('secrets readiness through the kernel', () => {
  it.each([false, true])(
    'reports a provider outage without draining unless included (%s)',
    async (include) => {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          HealthPlugin({
            details: true,
            ...(include ? { readiness: { include: ['secrets'] } } : {}),
          }),
          SecretsPlugin({
            provider: 'aws-secrets-manager',
            options: {
              client: {
                getSecretValue: (): Promise<string | null> => Promise.resolve('v'),
                putSecretValue: (): Promise<void> => Promise.resolve(),
                isHealthy: (): Promise<boolean> => Promise.resolve(false),
              },
            },
          }),
        ],
      });
      await app.start();
      try {
        const ready = await app.inject({ method: 'GET', url: '/ready' });
        expect(ready.statusCode).toBe(include ? 503 : 200);
        expect(Object.keys(ready.json<HealthReport>().checks)).toEqual(include ? ['secrets'] : []);
        const health = await app.inject({ method: 'GET', url: '/health' });
        expect(health.statusCode).toBe(503);
        expect(health.json<HealthReport>().checks.secrets).toMatchObject({
          status: 'down',
          data: { reachable: false },
        });
      } finally {
        await app.stop();
      }
    },
  );
});

/**
 * What the log says about a failing health check. The public page keeps only a
 * short code, so the log is where the reason is.
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { HealthCheckResult, ILogger, IPlugin } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { HealthPlugin } from '../../src/index.ts';

type Line = [level: string, message: string, metadata: unknown];

function recordingLogger(lines: Line[], broken = false): IPlugin {
  const write = (level: string) => (message: string, metadata?: unknown) => {
    if (broken) throw new Error('the log is gone');
    lines.push([level, message, metadata]);
  };
  const logger = {
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
    debug: () => {},
    child: () => logger,
  } as unknown as ILogger;
  return {
    name: 'recording-logger',
    version: '1.0.0',
    provides: [CAPABILITIES.LOGGER],
    register: (ctx) => ctx.services.register(CAPABILITIES.LOGGER, logger),
  };
}

async function boot(check: () => Promise<HealthCheckResult>, plugins: IPlugin[]) {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      HealthPlugin({ indicatorTimeoutMs: 30, indicators: [{ name: 'db', check }] }),
      ...plugins,
    ],
  });
  await app.start();
  const status = async (url: string) => (await app.inject({ method: 'GET', url })).statusCode;
  return { app, status };
}
const health = (lines: Line[]) => lines.filter(([, message]) => /health check|ready/.test(message));

describe('the log of failing health checks', () => {
  it('has one line with the reason when a check starts to fail, and one when it recovers', async () => {
    const lines: Line[] = [];
    let check: () => Promise<HealthCheckResult> = () => Promise.reject(new Error('no route to db'));
    const { app, status } = await boot(() => check(), [recordingLogger(lines)]);
    try {
      expect([await status('/ready'), await status('/ready'), await status('/health')]).toEqual([
        503, 503, 503,
      ]);
      expect(health(lines)).toEqual([
        ['warn', 'health check failed', { check: 'db', reason: 'error', error: expect.anything() }],
        ['warn', 'service is not ready', { failing: ['db'] }],
      ]);
      expect(JSON.stringify(lines)).toContain('no route to db');
      expect((await app.inject({ method: 'GET', url: '/health' })).body).not.toContain('no route');

      lines.length = 0;
      check = () => Promise.resolve({ status: 'up' });
      expect([await status('/ready'), await status('/ready')]).toEqual([200, 200]);
      expect(health(lines)).toEqual([
        ['info', 'health check recovered', { check: 'db' }],
        ['info', 'service is ready again', {}],
      ]);
    } finally {
      await app.stop();
    }
  });

  it('names a check that makes /ready answer 503 without being down', async () => {
    const lines: Line[] = [];
    const { app, status } = await boot(
      () => Promise.resolve({ status: 'degraded' }),
      [recordingLogger(lines)],
    );
    try {
      expect(await status('/ready')).toBe(503);
      expect(health(lines)).toEqual([['warn', 'service is not ready', { failing: ['db'] }]]);
    } finally {
      await app.stop();
    }
  });

  it('names a check that does not answer in time, and what a check says itself', async () => {
    for (const [check, metadata] of [
      [() => new Promise<never>(() => {}), { check: 'db', reason: 'timeout' }],
      [
        () => Promise.resolve({ status: 'down', data: { free: 0 } } as const),
        { check: 'db', free: 0 },
      ],
    ] as const) {
      const lines: Line[] = [];
      const { app, status } = await boot(check, [recordingLogger(lines)]);
      try {
        await status('/health');
        expect(health(lines)).toEqual([['warn', 'health check failed', metadata]]);
      } finally {
        await app.stop();
      }
    }
  });

  it('answers as before without a logger, and with one that fails', async () => {
    for (const plugins of [[], [recordingLogger([], true)]]) {
      const { app, status } = await boot(() => Promise.reject(new Error('down')), plugins);
      try {
        expect(await status('/ready')).toBe(503);
      } finally {
        await app.stop();
      }
    }
  });
});

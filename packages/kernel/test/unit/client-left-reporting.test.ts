/**
 * The kernel's report of an unhandled request error when the client has left:
 * its own abort is an info line with the access-log 499, a real fault is
 * still an error line with 500, and without a logger the abort is written
 * nowhere.
 *
 * @module
 */
import { expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger } from '@setu-ts/common';

import { createApplication } from '../../src/application/application.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

interface RecordedCall {
  level: string;
  message: string;
  meta?: Record<string, unknown>;
}

/** A logger that records every level the report can use. */
function recordingLogger(): { logger: ILogger; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const record =
    (level: string) =>
    (message: string, meta?: Record<string, unknown>): void => {
      calls.push({ level, message, ...(meta === undefined ? {} : { meta }) });
    };
  const logger = {
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
  } as unknown as ILogger;
  return { logger, calls };
}

async function start(logger: ILogger | undefined, report: (record: object) => void) {
  const fake = createFakeRuntime();
  fake.runtime.reportError = report;
  const app = createApplication({
    plugins: [
      {
        name: 'runtime',
        version: '1.0.0',
        provides: [CAPABILITIES.RUNTIME],
        register(ctx) {
          ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
          if (logger !== undefined) {
            ctx.services.register(CAPABILITIES.LOGGER, logger, { override: true });
          }
        },
      },
    ],
  });
  await app.start();
  return app;
}

it('reports the abort of a client that left at info with 499', async () => {
  const { logger, calls } = recordingLogger();
  const app = await start(logger, () => {});
  const client = new AbortController();
  try {
    app.router.get('/left', (ctx) => {
      client.abort(new Error('gone'));
      throw ctx.signal.reason;
    });
    const response = await app.inject({ method: 'GET', url: '/left', signal: client.signal });
    expect(response.statusCode).toBe(500);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.level).toBe('info');
    expect(calls[0]?.message).toBe('Unhandled request error');
    expect(calls[0]?.meta?.status).toBe(499);
  } finally {
    await app.stop();
  }
});

it('reports a disk error after the client left as an error with 500 (control)', async () => {
  const { logger, calls } = recordingLogger();
  const app = await start(logger, () => {});
  const client = new AbortController();
  try {
    app.router.get('/disk', () => {
      client.abort(new Error('gone'));
      throw new Error('disk full');
    });
    const response = await app.inject({ method: 'GET', url: '/disk', signal: client.signal });
    expect(response.statusCode).toBe(500);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.level).toBe('error');
    expect(calls[0]?.meta?.status).toBe(500);
  } finally {
    await app.stop();
  }
});

it('writes nothing for the abort of a client that left without a logger', async () => {
  const report = vi.fn();
  const app = await start(undefined, report as (record: object) => void);
  const client = new AbortController();
  try {
    app.router.get('/left', (ctx) => {
      client.abort(new Error('gone'));
      throw ctx.signal.reason;
    });
    const response = await app.inject({ method: 'GET', url: '/left', signal: client.signal });
    expect(response.statusCode).toBe(500);
    expect(report).not.toHaveBeenCalled();
  } finally {
    await app.stop();
  }
});

it('reports an ordinary fault without a logger through the runtime sink (control)', async () => {
  const report = vi.fn();
  const app = await start(undefined, report as (record: object) => void);
  const client = new AbortController();
  try {
    app.router.get('/disk', () => {
      client.abort(new Error('gone'));
      throw new Error('disk full');
    });
    await app.inject({ method: 'GET', url: '/disk', signal: client.signal });
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }));
  } finally {
    await app.stop();
  }
});

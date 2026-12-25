import process from 'node:process';
import { describe, expect, it, vi } from 'vitest';

import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { LoggerPlugin } from '@setu-ts/logger-plugin';
import { CachePlugin } from '../../src/index.ts';

/** The log line `CachePlugin` writes at registration never decides the start. */
describe("CachePlugin's registration log line", () => {
  it('reaches the console through the real ConsoleLogger', async () => {
    const printed = vi.spyOn(console, 'log').mockImplementation(() => {});
    const app = createApplication({
      plugins: [RuntimePlugin(), LoggerPlugin({ level: 'debug' }), CachePlugin()],
    });
    try {
      await app.start();
      // The kernel's guard hides a lost `this`, so the line itself is the proof.
      expect(printed.mock.calls.flat().join('\n')).toContain('CachePlugin registered');
    } finally {
      printed.mockRestore();
      await app.stop();
    }
  });

  it.each([
    [
      'throws',
      (): unknown => {
        throw new Error('sink');
      },
    ],
    ['rejects', (): unknown => Promise.reject(new Error('sink'))],
  ])('starts with a logger registered by hand that %s', async (_how, fail) => {
    const lines: string[] = [];
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => void unhandled.push(reason);
    // A plain function: a spy would mark the rejection as handled.
    const method = (message: string): unknown => {
      lines.push(message);
      return fail();
    };
    const logger = {
      level: 'debug',
      fatal: method,
      error: method,
      warn: method,
      info: method,
      debug: method,
      trace: method,
      child: () => logger,
    };
    const app = createApplication({ plugins: [RuntimePlugin(), CachePlugin()] });
    app.services.register(CAPABILITIES.LOGGER, logger as unknown as ILogger);
    process.on('unhandledRejection', record);
    try {
      await app.start();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await app.stop();
    } finally {
      process.off('unhandledRejection', record);
    }
    expect(lines).toContain('CachePlugin registered');
    expect(unhandled).toEqual([]);
  });
});

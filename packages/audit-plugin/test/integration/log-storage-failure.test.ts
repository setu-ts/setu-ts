/**
 * `storage: 'log'` with a logger that fails: the caller hears about the lost
 * record, whichever way the logger was given.
 */
import process from 'node:process';
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { AuthenticationEvent, IApplication, ILogger } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { AuditPlugin } from '../../src/index.ts';

const entry = { action: 'create', resource: 'user', result: 'success' } as const;

/** A plain-function logger whose `info` fails; a spy would handle its rejection. */
function brokenLogger(info: () => unknown): { logger: ILogger; warnings: string[] } {
  const warnings: string[] = [];
  const quiet = (): void => {};
  const logger = {
    level: 'info',
    fatal: quiet,
    error: quiet,
    warn: (message: string): void => void warnings.push(message),
    info: (message: string): unknown => (message === 'audit' ? info() : undefined),
    debug: quiet,
    trace: quiet,
    child: () => logger,
  };
  return { logger: logger as unknown as ILogger, warnings };
}

const failures: ReadonlyArray<readonly [string, () => unknown]> = [
  [
    'throws',
    () => {
      throw new Error('sink');
    },
  ],
  ['rejects', () => Promise.reject(new Error('sink'))],
];

/** Runs `work` on a started application and returns what nothing handled. */
async function onApplication(
  app: IApplication,
  work: () => Promise<void>,
): Promise<readonly unknown[]> {
  const unhandled: unknown[] = [];
  const record = (reason: unknown): void => void unhandled.push(reason);
  process.on('unhandledRejection', record);
  try {
    await app.start();
    await work();
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    await app.stop();
    process.off('unhandledRejection', record);
  }
  return unhandled;
}

describe("AuditPlugin({ storage: 'log' }) with a logger that fails", () => {
  it.each(failures)('rejects log() when the registered logger %s', async (_how, info) => {
    const app = createApplication({ plugins: [RuntimePlugin(), AuditPlugin({ storage: 'log' })] });
    app.services.register(CAPABILITIES.LOGGER, brokenLogger(info).logger);
    const unhandled = await onApplication(app, async () => {
      await expect(app.services.get(CAPABILITIES.AUDIT).log(entry)).rejects.toThrow('sink');
    });
    expect(unhandled).toEqual([]);
  });

  it.each(failures)('rejects log() when options.logger %s', async (_how, info) => {
    const { logger } = brokenLogger(info);
    const app = createApplication({
      plugins: [RuntimePlugin(), AuditPlugin({ storage: 'log', options: { logger } })],
    });
    const unhandled = await onApplication(app, async () => {
      await expect(app.services.get(CAPABILITIES.AUDIT).log(entry)).rejects.toThrow('sink');
    });
    expect(unhandled).toEqual([]);
  });

  it.each(failures)('leaves a sign-in unchanged and warns when it %s', async (_how, info) => {
    const { logger, warnings } = brokenLogger(info);
    const listeners: Array<(event: AuthenticationEvent) => void | Promise<void>> = [];
    const app = createApplication({
      plugins: [RuntimePlugin(), AuditPlugin({ storage: 'log', record: { authentication: true } })],
    });
    app.services.register(CAPABILITIES.LOGGER, logger);
    app.services.register(CAPABILITIES.AUTH_EVENTS, {
      subscribe: (listener: (event: AuthenticationEvent) => void | Promise<void>) => {
        listeners.push(listener);
        return () => {};
      },
    });
    const unhandled = await onApplication(app, async () => {
      await listeners[0]({ type: 'signed-in', method: 'password', userId: 'alice' });
    });
    expect(unhandled).toEqual([]);
    expect(warnings).toEqual([
      'audit-plugin: failed to record an authentication event in the audit trail; the sign-in is unchanged',
    ]);
  });
});

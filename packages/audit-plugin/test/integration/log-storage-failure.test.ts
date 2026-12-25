/**
 * `storage: 'log'` with a logger that fails: the caller hears about the lost
 * record, whichever way the logger was given.
 */
import process from 'node:process';
import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { AuthenticationEvent, IApplication, ILogger, IRuntimeServices } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { AuditPlugin } from '../../src/index.ts';

const entry = { action: 'create', resource: 'user', result: 'success' } as const;

const warning =
  'audit-plugin: failed to record an authentication event in the audit trail; the sign-in is unchanged';

/** A logger whose every method fails the same way. */
function deadLogger(fail: () => unknown): ILogger {
  const logger = {
    level: 'info',
    fatal: fail,
    error: fail,
    warn: fail,
    info: fail,
    debug: fail,
    trace: fail,
    child: () => logger,
  };
  return logger as unknown as ILogger;
}

/** An application recording sign-ins, and the listener its auth events reach. */
function recordingApplication(
  logger: ILogger,
  plugin = AuditPlugin({ storage: 'log', record: { authentication: true } }),
): { app: IApplication; signIn: () => Promise<void> } {
  const listeners: Array<(event: AuthenticationEvent) => void | Promise<void>> = [];
  const app = createApplication({ plugins: [RuntimePlugin(), plugin] });
  app.services.register(CAPABILITIES.LOGGER, logger);
  app.services.register(CAPABILITIES.AUTH_EVENTS, {
    subscribe: (listener: (event: AuthenticationEvent) => void | Promise<void>) => {
      listeners.push(listener);
      return () => {};
    },
  });
  return {
    app,
    signIn: async () => {
      await listeners[0]({
        type: 'signed-in',
        method: 'password',
        occurredAt: 1_798_000_000_000,
        userId: 'alice',
      });
    },
  };
}

/** Replaces the runtime's last-resort channel and returns what reaches it. */
function captureReports(app: IApplication): unknown[] {
  const reports: unknown[] = [];
  const runtime = app.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
  vi.spyOn(runtime, 'reportError').mockImplementation((record) => void reports.push(record));
  return reports;
}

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
    const { app, signIn } = recordingApplication(logger);
    expect(await onApplication(app, signIn)).toEqual([]);
    expect(warnings).toEqual([warning]);
  });

  it.each(failures)(
    'names a lost sign-in record on the last-resort channel when every level %s',
    async (_how, fail) => {
      const { app, signIn } = recordingApplication(deadLogger(fail));
      let reports: unknown[] = [];
      const unhandled = await onApplication(app, async () => {
        reports = captureReports(app);
        await signIn();
      });
      expect(unhandled).toEqual([]);
      // The whole record: no user id, no method and no error text.
      expect(reports).toEqual([{ level: 'warn', msg: warning }]);
    },
  );

  it('leaves a sign-in unchanged when the last-resort channel fails too', async () => {
    const { app, signIn } = recordingApplication(deadLogger(failures[0]![1]));
    let calls = 0;
    const unhandled = await onApplication(app, async () => {
      const runtime = app.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
      vi.spyOn(runtime, 'reportError').mockImplementation(() => {
        calls++;
        throw new Error('stderr');
      });
      await expect(signIn()).resolves.toBeUndefined();
    });
    expect(calls).toBe(1);
    expect(unhandled).toEqual([]);
  });

  it('keeps to the logger when the records are stored elsewhere', async () => {
    const { logger, warnings } = brokenLogger(() => undefined);
    const client = { execute: () => Promise.reject(new Error('database')) };
    const { app, signIn } = recordingApplication(
      logger,
      AuditPlugin({
        storage: 'database',
        options: { client } as never,
        record: { authentication: true },
      }),
    );
    let reports: unknown[] = [];
    await onApplication(app, async () => {
      reports = captureReports(app);
      await signIn();
    });
    expect(warnings).toEqual([warning]);
    expect(reports).toEqual([]);
  });
});

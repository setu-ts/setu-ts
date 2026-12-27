import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, IServiceRegistry } from '@setu-ts/common';
import { InvalidPrincipalError } from '../../src/errors.ts';
import { FAILURE_LOG_INTERVAL_MS, reportAuthFailure } from '../../src/utils/failure-log.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { flush, recordingLogger } from '../fixtures/scoped.ts';

/** A registry holding exactly these services. */
function registry(services: Readonly<Record<string, unknown>>): IServiceRegistry {
  return {
    has: (token: string) => Object.hasOwn(services, token),
    get: (token: string) => services[token],
  } as IServiceRegistry;
}

describe('reportAuthFailure', () => {
  it('warns once a minute for each source and error class, and debugs in between', () => {
    const runtime = createFakeRuntime();
    const logger = recordingLogger();
    const services = registry({ [CAPABILITIES.LOGGER]: logger, [CAPABILITIES.RUNTIME]: runtime });
    const levels = () => logger.records.map(({ level }) => level);
    reportAuthFailure(services, 'the store', new Error('canary-77'));
    reportAuthFailure(services, 'the store', new Error('other text'));
    reportAuthFailure(services, 'the store', new TypeError('x'));
    reportAuthFailure(services, 'the mapper', new Error('x'));
    expect(levels()).toEqual(['warn', 'debug', 'warn', 'warn']);
    runtime.setHrtime(FAILURE_LOG_INTERVAL_MS);
    reportAuthFailure(services, 'the store', new Error('x'));
    expect(levels().at(-1)).toBe('warn');
    expect(JSON.stringify(logger.records)).not.toContain('canary');
  });

  it('writes an unusable user whole: the text is the plugin’s own', () => {
    const logger = recordingLogger();
    const error = new InvalidPrincipalError('toPrincipal', 'its id is missing');
    reportAuthFailure(registry({ [CAPABILITIES.LOGGER]: logger }), 'x', error);
    expect(logger.records.map(({ message }) => message)).toEqual([error.message]);
  });

  it('never fails for want of a logger, or because of one', async () => {
    let calls = 0;
    const broken = (warn: () => unknown) =>
      registry({ [CAPABILITIES.LOGGER]: { warn } as unknown as ILogger });
    const rejecting = broken(() => {
      calls += 1;
      return Promise.reject(new Error('disk full'));
    });
    const throwing = broken(() => {
      calls += 1;
      throw new Error('disk full');
    });
    for (const services of [registry({}), rejecting, throwing]) {
      expect(() => reportAuthFailure(services, 'the store', new Error('x'))).not.toThrow();
    }
    // An unhandled rejection would fail this test file.
    await flush();
    expect(calls).toBe(2);
  });
});

import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';
import { reportAuthFailure } from '../../src/utils/failure-log.ts';
import { CAPABILITIES } from '@setu-ts/common';
import { buildAccountApp } from '../fixtures/account-app.ts';

containsLoggerFailure(
  'authentication failure logging preserves the result',
  async (logger) => {
    const app = createApplication({ plugins: [RuntimePlugin(), registeredLogger(logger)] });
    app.router.get('/line', (ctx) => {
      reportAuthFailure(ctx.services, 'lookup', new Error('unavailable'));
      reportAuthFailure(ctx.services, 'lookup', new Error('unavailable'));
      return ctx.response.text('anonymous');
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/line' });
      return [response.statusCode, response.body];
    } finally {
      await app.stop();
    }
  },
  'lookup failed',
);

containsLoggerFailure(
  'account delivery logging preserves the completion',
  async (logger) => {
    const kept: Promise<unknown>[] = [];
    const built = await buildAccountApp({
      logger,
      waitUntil: (work) => {
        kept.push(work);
      },
    });
    built.directory.findByEmail = () => Promise.reject(new Error('directory unavailable'));
    try {
      const result = await built.app.services
        .get(CAPABILITIES.ACCOUNT_FLOWS)
        .requestPasswordReset('person@example.test');
      await Promise.all(kept);
      return [result, built.mailer.sent.length];
    } finally {
      await built.app.stop();
    }
  },
  'password reset delivery failed',
);

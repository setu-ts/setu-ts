/**
 * Integration — a TOTP store that cannot be reached answers as a backend
 * outage instead of a refusal, on every store operation the service makes, and
 * without the store's error text reaching a client.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { BackendUnavailableError, CAPABILITIES, httpStatusHintOf } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { errorHandler } from '@setu-ts/exceptions';
import { createRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';

import { MemoryTotpStore, TotpService } from '../../src/index.ts';
import type { ITotpStore, ReserveAttemptResult, TotpEnrolment } from '../../src/index.ts';
import { decodeBase32 } from '../../src/mfa/base32.ts';
import { computeTotpCode, totpCounter } from '../../src/mfa/totp-codes.ts';

/** The connection-refused shape a Redis driver throws. */
function connectionRefused(): Error {
  return Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), {
    code: 'ECONNREFUSED',
  });
}

/** A timeout shape a driver throws when the store does not answer. */
function storeTimeout(): Error {
  return new Error('Command timed out');
}

/** A real memory store whose named method can be switched to fail. */
class OutageStore implements ITotpStore {
  readonly base = new MemoryTotpStore();
  failOn: keyof ITotpStore | undefined;
  failure: () => Error = connectionRefused;

  async #run<T>(method: keyof ITotpStore, call: () => Promise<T>): Promise<T> {
    if (this.failOn === method) throw this.failure();
    return await call();
  }

  getEnrolment(principalId: string): Promise<TotpEnrolment | null> {
    return this.#run('getEnrolment', () => this.base.getEnrolment(principalId));
  }

  stageSecret(principalId: string, secret: string, label: string): Promise<void> {
    return this.#run('stageSecret', () => this.base.stageSecret(principalId, secret, label));
  }

  confirmSecret(principalId: string, secret: string, minStep: number): Promise<boolean> {
    return this.#run('confirmSecret', () => this.base.confirmSecret(principalId, secret, minStep));
  }

  deleteEnrolment(principalId: string): Promise<void> {
    return this.#run('deleteEnrolment', () => this.base.deleteEnrolment(principalId));
  }

  claimStep(principalId: string, step: number): Promise<boolean> {
    return this.#run('claimStep', () => this.base.claimStep(principalId, step));
  }

  reserveAttempt(
    principalId: string,
    now: number,
    options: { readonly limit: number; readonly windowMs: number },
  ): Promise<ReserveAttemptResult> {
    return this.#run('reserveAttempt', () => this.base.reserveAttempt(principalId, now, options));
  }

  clearAttempts(principalId: string): Promise<void> {
    return this.#run('clearAttempts', () => this.base.clearAttempts(principalId));
  }

  saveRecoveryCodes(principalId: string, digests: readonly string[]): Promise<void> {
    return this.#run('saveRecoveryCodes', () => this.base.saveRecoveryCodes(principalId, digests));
  }

  consumeRecoveryCode(principalId: string, digest: string): Promise<boolean> {
    return this.#run('consumeRecoveryCode', () =>
      this.base.consumeRecoveryCode(principalId, digest),
    );
  }
}

interface CaseContext {
  readonly store: OutageStore;
  readonly service: TotpService;
  readonly runtime: IRuntimeServices;
}

/** The code `step` produces for the base32 `secretText`. */
async function codeAt(
  runtime: IRuntimeServices,
  secretText: string,
  step: number,
): Promise<string> {
  return await computeTotpCode(runtime.subtle, decodeBase32(secretText), step);
}

/** Enrols and confirms a factor, returning its secret and recovery codes. */
async function enrolConfirmed(ctx: CaseContext): Promise<{
  readonly secret: string;
  readonly recoveryCodes: readonly string[];
}> {
  const { secret } = await ctx.service.beginEnrolment('u1', 'alice');
  const code = await codeAt(ctx.runtime, secret, totpCounter(ctx.runtime.now()));
  const result = await ctx.service.confirmEnrolment('u1', code);
  if (result.status !== 'ok') throw new Error(`confirmation refused: ${result.status}`);
  return { secret, recoveryCodes: result.recoveryCodes };
}

type StoreMethod = keyof ITotpStore;

/** One way to reach each store method through the real service flow. */
const CASES: ReadonlyArray<readonly [StoreMethod, (ctx: CaseContext) => Promise<unknown>]> = [
  [
    'getEnrolment',
    (ctx) => {
      ctx.store.failOn = 'getEnrolment';
      return ctx.service.confirmEnrolment('u1', '000000');
    },
  ],
  [
    'stageSecret',
    (ctx) => {
      ctx.store.failOn = 'stageSecret';
      return ctx.service.beginEnrolment('u1', 'alice');
    },
  ],
  [
    'confirmSecret',
    async (ctx) => {
      const { secret } = await ctx.service.beginEnrolment('u1', 'alice');
      const code = await codeAt(ctx.runtime, secret, totpCounter(ctx.runtime.now()));
      ctx.store.failOn = 'confirmSecret';
      return await ctx.service.confirmEnrolment('u1', code);
    },
  ],
  [
    'claimStep',
    async (ctx) => {
      const { secret } = await enrolConfirmed(ctx);
      const code = await codeAt(ctx.runtime, secret, totpCounter(ctx.runtime.now()) + 1);
      ctx.store.failOn = 'claimStep';
      return await ctx.service.verify('u1', code);
    },
  ],
  [
    'reserveAttempt',
    (ctx) => {
      ctx.store.failOn = 'reserveAttempt';
      return ctx.service.verify('u1', '000000');
    },
  ],
  [
    'clearAttempts',
    async (ctx) => {
      const { secret } = await enrolConfirmed(ctx);
      const code = await codeAt(ctx.runtime, secret, totpCounter(ctx.runtime.now()) + 1);
      ctx.store.failOn = 'clearAttempts';
      return await ctx.service.verify('u1', code);
    },
  ],
  [
    'clearAttempts',
    async (ctx) => {
      const { secret } = await ctx.service.beginEnrolment('u1', 'alice');
      const code = await codeAt(ctx.runtime, secret, totpCounter(ctx.runtime.now()));
      ctx.store.failOn = 'clearAttempts';
      return await ctx.service.confirmEnrolment('u1', code);
    },
  ],
  [
    'clearAttempts',
    async (ctx) => {
      const { recoveryCodes } = await enrolConfirmed(ctx);
      const code = recoveryCodes[0];
      if (code === undefined) throw new Error('expected a recovery code');
      ctx.store.failOn = 'clearAttempts';
      return await ctx.service.verifyRecoveryCode('u1', code);
    },
  ],
  [
    'saveRecoveryCodes',
    async (ctx) => {
      const { secret } = await ctx.service.beginEnrolment('u1', 'alice');
      const code = await codeAt(ctx.runtime, secret, totpCounter(ctx.runtime.now()));
      ctx.store.failOn = 'saveRecoveryCodes';
      return await ctx.service.confirmEnrolment('u1', code);
    },
  ],
  [
    'consumeRecoveryCode',
    async (ctx) => {
      const { recoveryCodes } = await enrolConfirmed(ctx);
      const code = recoveryCodes[0];
      if (code === undefined) throw new Error('expected a recovery code');
      ctx.store.failOn = 'consumeRecoveryCode';
      return await ctx.service.verifyRecoveryCode('u1', code);
    },
  ],
  [
    'deleteEnrolment',
    async (ctx) => {
      await ctx.service.beginEnrolment('u1', 'alice');
      ctx.store.failOn = 'deleteEnrolment';
      return await ctx.service.disable('u1');
    },
  ],
];

describe('a TOTP store outage', () => {
  it.each(CASES)('case %#: answers 503 when %s fails', async (method, exercise) => {
    const runtime = createRuntimeServices();
    const store = new OutageStore();
    const context: CaseContext = {
      store,
      runtime,
      service: new TotpService({ store, runtime, issuer: 'TestApp' }),
    };

    const error = await exercise(context).then(
      () => undefined,
      (failure: unknown) => failure,
    );

    expect(method).toBe(store.failOn);
    expect(error).toBeInstanceOf(BackendUnavailableError);
    expect(httpStatusHintOf(error)?.status).toBe(503);
    expect((error as Error).cause).toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('answers 503 and 504 without the store text, and recovers', async () => {
    const store = new OutageStore();
    const app: IKernelApplication = createApplication({
      plugins: [RuntimePlugin()],
    });
    app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0 });
    app.router.post('/enrol', async (ctx) => {
      const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
      const service = new TotpService({ store, runtime, issuer: 'TestApp' });
      return ctx.response.json(await service.beginEnrolment('u1', 'alice'));
    });
    await app.start();
    try {
      store.failOn = 'stageSecret';
      const refused = await app.inject({ method: 'POST', url: '/enrol' });
      expect(refused.statusCode).toBe(503);
      expect(refused.headers.get('content-type')).toBe('application/problem+json');
      expect(refused.json()).toMatchObject({
        status: 503,
        title: 'Service Unavailable',
      });
      expect(refused.body).not.toContain('ECONNREFUSED');
      expect(refused.body).not.toContain('6379');

      store.failure = storeTimeout;
      const timedOut = await app.inject({ method: 'POST', url: '/enrol' });
      expect(timedOut.statusCode).toBe(504);
      expect(timedOut.json()).toMatchObject({
        status: 504,
        title: 'Gateway Timeout',
      });
      expect(timedOut.body).not.toContain('Command timed out');

      store.failOn = undefined;
      const recovered = await app.inject({ method: 'POST', url: '/enrol' });
      expect(recovered.statusCode).toBe(200);
      expect(recovered.json()).toMatchObject({
        secret: expect.any(String),
        uri: expect.any(String),
      });
    } finally {
      await app.stop();
    }
  });
});

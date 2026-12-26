/**
 * The yes-or-no answers of the stores an application may write itself. Every
 * method is listed once, with a call that reaches it. Two have their own tests:
 * the SAML store in `saml-acs.test.ts`, where a signed answer is available, and
 * the access-token revocation store, whose answer ends in a 503.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { decodeBase32 } from '../../src/mfa/base32.ts';
import { computeTotpCode, totpCounter } from '../../src/mfa/totp-codes.ts';
import { TotpService } from '../../src/mfa/totp-service.ts';
import { MemoryQuotaStore } from '../../src/quota/memory-quota-store.ts';
import { createQuota } from '../../src/quota/quota.ts';
import { QuotaExceededError } from '../../src/quota/refusal.ts';
import { JwtService } from '../../src/services/jwt-service.ts';
import { RefreshTokenService } from '../../src/services/refresh-token-service.ts';
import { MemoryRefreshTokenStore } from '../../src/stores/refresh-token-store.ts';
import type { IRefreshTokenRotation } from '../../src/stores/refresh-token-store.ts';
import { MemoryTotpStore } from '../../src/stores/totp-store.ts';
import type { ReserveAttemptResult } from '../../src/stores/totp-store.ts';
import { storeAnswer } from '../../src/utils/store-answer.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { createCeremoniesHarness, registrationOptionsOf } from '../fixtures/passkey-ceremonies.ts';
import { fromBase64Url, VirtualAuthenticator } from '../fixtures/virtual-authenticator.ts';

/** Starts an enrolment; `code` is the code of the current step. */
async function totp() {
  const runtime = createFakeRuntime(59_000);
  const store = new MemoryTotpStore();
  const service = new TotpService({ store, runtime, issuer: 'TestApp' });
  const { secret } = await service.beginEnrolment('u1', 'alice');
  const code = async () =>
    (await computeTotpCode(runtime.subtle, decodeBase32(secret), totpCounter(runtime.now()))).slice(
      -6,
    );
  const confirm = async () => service.confirmEnrolment('u1', await code());
  /** Confirms the factor, then moves on to a step no code has used. */
  const confirmed = async () => {
    const result = await confirm();
    if (result.status !== 'ok') throw new Error(result.status);
    runtime.setNow(runtime.now() + 60_000);
    return result.recoveryCodes;
  };
  return { store, service, code, confirm, confirmed };
}

/** Registers a passkey and answers with a sign-in that has not been verified yet. */
async function passkey() {
  const harness = createCeremoniesHarness();
  const authenticator = await VirtualAuthenticator.create('ES256');
  const options = await registrationOptionsOf(harness);
  const registration = await authenticator.registrationResult({ challenge: options!.challenge });
  await harness.ceremonies.verifyRegistration(harness.ctx, registration, { id: 'alice' });
  authenticator.userHandle = fromBase64Url(options!.user.id);
  const { challenge } = await harness.ceremonies.authenticationOptions(harness.ctx);
  const assertion = await authenticator.assertionResult({ challenge });
  return {
    store: harness.store,
    signIn: () => harness.ceremonies.verifyAuthentication(harness.ctx, assertion),
  };
}

/** Makes one store method answer `answer`, then calls what reads it. */
const CALLS: Record<string, (answer: boolean) => Promise<unknown>> = {
  'IQuotaStore.reserve().admitted': (admitted) => {
    const runtime = createFakeRuntime(0);
    const store = new MemoryQuotaStore(runtime);
    vi.spyOn(store, 'reserve').mockResolvedValue({ admitted, used: 100 });
    const quota = createQuota({ name: 'spend', limit: 100, window: 'utc-day', store, runtime });
    return quota.reserve('u1', 1).then(
      () => 'ok',
      (error: unknown) => {
        if (error instanceof QuotaExceededError) return 'refused';
        throw error;
      },
    );
  },
  'ITotpStore.getEnrolment().confirmed': async (confirmed) => {
    const { store, service, code, confirm } = await totp();
    const enrolment = await store.getEnrolment('u1');
    vi.spyOn(store, 'getEnrolment').mockResolvedValue({ ...enrolment!, confirmed });
    if (typeof confirmed !== 'boolean') {
      const proof = await code();
      for (const call of [
        confirm,
        () => service.generateRecoveryCodes('u1', proof),
        () => service.disable('u1', proof),
      ]) {
        await expect(call()).rejects.toThrow('ITotpStore.getEnrolment().confirmed');
      }
    }
    return service.verify('u1', await code());
  },
  'ITotpStore.claimStep': async (answer) => {
    const { store, service, code, confirmed } = await totp();
    await confirmed();
    vi.spyOn(store, 'claimStep').mockResolvedValue(answer);
    return service.verify('u1', await code());
  },
  'ITotpStore.confirmSecret': async (answer) => {
    const { store, confirm } = await totp();
    vi.spyOn(store, 'confirmSecret').mockResolvedValue(answer);
    return (await confirm()).status;
  },
  'ITotpStore.reserveAttempt().allowed': async (allowed) => {
    const { store, service, code, confirmed } = await totp();
    await confirmed();
    const result: ReserveAttemptResult = { allowed, count: 1 };
    vi.spyOn(store, 'reserveAttempt').mockResolvedValue(result);
    return service.verify('u1', await code());
  },
  'ITotpStore.consumeRecoveryCode': async (answer) => {
    const { store, service, confirmed } = await totp();
    const [recoveryCode] = await confirmed();
    vi.spyOn(store, 'consumeRecoveryCode').mockResolvedValue(answer);
    return service.verifyRecoveryCode('u1', recoveryCode!);
  },
  'IPasskeyStore.claimChallenge': async (answer) => {
    const { store, signIn } = await passkey();
    vi.spyOn(store, 'claimChallenge').mockResolvedValue(answer);
    return (await signIn()).ok ? 'ok' : 'refused';
  },
  'IPasskeyStore.updateCounter': async (answer) => {
    const { store, signIn } = await passkey();
    vi.spyOn(store, 'updateCounter').mockResolvedValue(answer);
    return (await signIn()).ok ? 'ok' : 'refused';
  },
  'RefreshTokenStore.rotate().rotated': async (rotated) => {
    const runtime = createFakeRuntime(0);
    const store = new MemoryRefreshTokenStore(runtime);
    const service = new RefreshTokenService({
      resolvePrincipal: (stored) => stored,
      jwt: new JwtService(runtime, {
        algorithm: 'HS256',
        secret: 'test-secret-at-least-32-characters',
      }),
      store,
      runtime,
    });
    const { refreshToken } = await service.issue({ id: 'u1' });
    const result = { rotated, record: null } as unknown as IRefreshTokenRotation;
    vi.spyOn(store, 'rotate').mockResolvedValue(result);
    return (await service.refresh(refreshToken)) === null ? 'refused' : 'ok';
  },
};

describe('the answer of a store', () => {
  it.each(Object.entries(CALLS))('%s: true and false are answers', async (_method, call) => {
    expect(await call(true)).toBe('ok');
    expect(await call(false)).not.toBe('ok');
  });

  it.each(Object.entries(CALLS))('%s: anything else is refused by name', async (method, call) => {
    for (const answer of [{ rowCount: 0 }, 1, 0, 'true', null, undefined]) {
      await expect(call(answer as unknown as boolean)).rejects.toThrow(
        new TypeError(
          `auth-plugin: ${method} must be true or false, not a number, text or a database result. ` +
            'For a row count, answer count === 1.',
        ),
      );
    }
  });

  it('never repeats the answer in the message', () => {
    expect(() => storeAnswer('canary-77', 'IStore.method')).toThrow(
      /^(?!.*canary).*IStore\.method/,
    );
  });
});

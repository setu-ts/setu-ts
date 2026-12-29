/**
 * Unit — TotpService: enrolment, confirmation, verification, the ±1 step window,
 * replay protection, recovery-code shape, and the completeSignIn /
 * completeSignInWithRecoveryCode paths.
 *
 * The completion paths run against the REAL `AuthSessionService`, because the
 * pending-record TTL it owns is part of what these tests assert — a fake that
 * answers `pending()` and nothing else cannot show that a configured
 * `signIn.mfa.pendingTtlMs` is honoured.
 *
 * Step arithmetic: `confirmEnrolment` claims the step its code was computed for,
 * so a test verifies on a LATER step (`advanceToStep`) rather than the one
 * confirmation spent.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IAuthSessionService, IRequestContext } from '@setu-ts/common';
import { CAPABILITIES, describeValueKind } from '@setu-ts/common';
import { TotpService } from '../../src/mfa/totp-service.ts';
import { MemoryTotpStore } from '../../src/stores/totp-store.ts';
import type {
  ITotpStore,
  ReserveAttemptResult,
  TotpEnrolment,
} from '../../src/stores/totp-store.ts';
import { AuthSessionService } from '../../src/sign-in/auth-session-service.ts';
import { decodeBase32 } from '../../src/mfa/base32.ts';
import { computeTotpCode, TOTP_PERIOD_SECONDS, totpCounter } from '../../src/mfa/totp-codes.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { createFakeSession, createFakeSessionService } from '../fixtures/fake-session.ts';

interface TestContext {
  service: TotpService;
  runtime: ReturnType<typeof createFakeRuntime>;
  store: MemoryTotpStore;
}

function buildService(nowMs: number): TestContext {
  const runtime = createFakeRuntime(nowMs);
  const store = new MemoryTotpStore();
  const service = new TotpService({ store, runtime, issuer: 'TestApp' });
  return { service, runtime, store };
}

/** The wall-clock ms at the start of the given TOTP counter. */
function startOfStep(counter: number): number {
  return counter * TOTP_PERIOD_SECONDS * 1000;
}

/** Moves the controllable clock to the middle of the given TOTP counter. */
function advanceToStep(ctx: TestContext, counter: number): void {
  ctx.runtime.setNow(startOfStep(counter) + 1_000);
}

/** The code `step` produces for `secretText`, independent of the current clock. */
async function codeForSecret(ctx: TestContext, secretText: string, step: number): Promise<string> {
  return (await computeTotpCode(ctx.runtime.subtle, decodeBase32(secretText), step)).slice(-6);
}

/** The code for the secret currently stored as active, at `step`. */
async function codeAtStep(ctx: TestContext, principalId: string, step: number): Promise<string> {
  const enrolment = await ctx.store.getEnrolment(principalId);
  if (enrolment === null) throw new Error('not enrolled');
  return codeForSecret(ctx, enrolment.secret, step);
}

/** The code for the current counter. */
function currentCode(ctx: TestContext, principalId: string): Promise<string> {
  return codeAtStep(ctx, principalId, totpCounter(ctx.runtime.now()));
}

/**
 * Enrols and confirms a factor at counter 1, spending that step, and returns
 * the recovery codes confirmation minted.
 */
async function enrolledAndConfirmed(
  ctx: TestContext,
  principalId: string,
): Promise<readonly string[]> {
  await ctx.service.beginEnrolment(principalId, 'alice');
  const code = await currentCode(ctx, principalId);
  const result = await ctx.service.confirmEnrolment(principalId, code);
  if (result.status !== 'ok') throw new Error(`confirmation refused: ${result.status}`);
  return result.recoveryCodes;
}

describe('TotpService', () => {
  it.each([undefined, null, 429, {}, ['App'], Promise.resolve('App')])(
    'refuses an issuer that is no text (%j), naming its kind',
    (issuer) => {
      expect(
        () =>
          new TotpService({
            store: new MemoryTotpStore(),
            runtime: createFakeRuntime(),
            issuer,
          } as never),
      ).toThrow(
        new TypeError(
          `TotpService: 'issuer' must be a string; received ${describeValueKind(issuer)}`,
        ),
      );
    },
  );

  it('accepts an empty issuer', () => {
    expect(
      () =>
        new TotpService({
          store: new MemoryTotpStore(),
          runtime: createFakeRuntime(),
          issuer: '',
        } as never),
    ).not.toThrow();
  });

  describe('store method checks', () => {
    /** Every method the service calls, each answering through a memory store. */
    const completeStore = (): Record<string, unknown> => {
      const memory = new MemoryTotpStore();
      return {
        getEnrolment: (principalId: string) => memory.getEnrolment(principalId),
        stageSecret: (principalId: string, secret: string, label: string) =>
          memory.stageSecret(principalId, secret, label),
        confirmSecret: (principalId: string, secret: string, minStep: number) =>
          memory.confirmSecret(principalId, secret, minStep),
        deleteEnrolment: (principalId: string) => memory.deleteEnrolment(principalId),
        claimStep: (principalId: string, step: number) => memory.claimStep(principalId, step),
        reserveAttempt: (
          principalId: string,
          now: number,
          options: { readonly limit: number; readonly windowMs: number },
        ) => memory.reserveAttempt(principalId, now, options),
        clearAttempts: (principalId: string) => memory.clearAttempts(principalId),
        saveRecoveryCodes: (principalId: string, digests: readonly string[]) =>
          memory.saveRecoveryCodes(principalId, digests),
        consumeRecoveryCode: (principalId: string, digest: string) =>
          memory.consumeRecoveryCode(principalId, digest),
      };
    };

    const STORE_METHODS: readonly string[] = Object.keys(completeStore());

    it.each(STORE_METHODS)(
      'refuses a store whose %s is missing, when the service is built',
      (method) => {
        const store = completeStore();
        delete store[method];
        let caught: unknown;
        try {
          new TotpService({
            store: store as unknown as ITotpStore,
            runtime: createFakeRuntime(),
            issuer: 'App',
          });
        } catch (error) {
          caught = error;
        }
        expect(caught, method).toBeInstanceOf(TypeError);
        expect((caught as Error).message, method).toBe(
          `TotpService: 'store.${method}' must be a function; received undefined. Supply a callback.`,
        );
      },
    );

    it.each([
      ['null', null],
      ['a list', [(): Promise<null> => Promise.resolve(null)]],
      ['text', 'memory'],
      ['a promise', Promise.resolve(completeStore())],
    ])('refuses a store that is %s', (_label, store) => {
      let caught: unknown;
      try {
        new TotpService({ store, runtime: createFakeRuntime(), issuer: 'App' } as never);
      } catch (error) {
        caught = error;
      }
      expect(caught, _label).toBeInstanceOf(TypeError);
      expect((caught as Error).message, _label).toMatch(/'store(\.\w+)?' must be/);
    });

    it('refuses an empty store by naming the first method it lacks', () => {
      let caught: unknown;
      try {
        new TotpService({ store: {}, runtime: createFakeRuntime(), issuer: 'App' } as never);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as Error).message).toMatch(
        /'store\.[A-Za-z]+' must be a function; received undefined/,
      );
    });

    it('accepts any object that carries the methods', () => {
      const store = Object.assign(new Map(), completeStore());
      expect(
        () => new TotpService({ store, runtime: createFakeRuntime(), issuer: 'App' } as never),
      ).not.toThrow();
    });

    it('drives an enrolment through a class instance whose methods sit on the prototype and use this', async () => {
      const runtime = createFakeRuntime(59_000);
      const memory = new MemoryTotpStore();

      class PrototypeStore implements ITotpStore {
        staged: { principalId: string; secret: string; label: string } | undefined;

        getEnrolment(principalId: string): Promise<TotpEnrolment | null> {
          return memory.getEnrolment(principalId);
        }

        stageSecret(principalId: string, secret: string, label: string): Promise<void> {
          // Written through `this`, so a copied or bound stand-in would lose it.
          this.staged = { principalId, secret, label };
          return memory.stageSecret(principalId, secret, label);
        }

        confirmSecret(principalId: string, secret: string, minStep: number): Promise<boolean> {
          return memory.confirmSecret(principalId, secret, minStep);
        }

        deleteEnrolment(principalId: string): Promise<void> {
          return memory.deleteEnrolment(principalId);
        }

        claimStep(principalId: string, step: number): Promise<boolean> {
          return memory.claimStep(principalId, step);
        }

        reserveAttempt(
          principalId: string,
          now: number,
          options: { readonly limit: number; readonly windowMs: number },
        ): Promise<ReserveAttemptResult> {
          return memory.reserveAttempt(principalId, now, options);
        }

        clearAttempts(principalId: string): Promise<void> {
          return memory.clearAttempts(principalId);
        }

        saveRecoveryCodes(principalId: string, digests: readonly string[]): Promise<void> {
          return memory.saveRecoveryCodes(principalId, digests);
        }

        consumeRecoveryCode(principalId: string, digest: string): Promise<boolean> {
          return memory.consumeRecoveryCode(principalId, digest);
        }
      }

      const store = new PrototypeStore();
      const service = new TotpService({ store, runtime, issuer: 'TestApp' });
      const { secret, uri } = await service.beginEnrolment('user1', 'alice');
      // The method ran on the instance itself: the state `this` holds recorded it.
      expect(store.staged).toEqual({ principalId: 'user1', secret, label: 'alice' });
      expect(uri).toContain(`secret=${secret}`);
      // The enrolment also completes through the same instance.
      const code = (
        await computeTotpCode(runtime.subtle, decodeBase32(secret), totpCounter(runtime.now()))
      ).slice(-6);
      expect((await service.confirmEnrolment('user1', code)).status).toBe('ok');
    });
  });

  describe('runtime checks', () => {
    it.each([
      ['missing', undefined],
      ['null', null],
      ['a runtime without randomBytes', { now: () => 0, subtle: globalThis.crypto.subtle }],
    ])('refuses a runtime that is %s, by name', (_label, runtime) => {
      let caught: unknown;
      try {
        new TotpService({ store: new MemoryTotpStore(), runtime: runtime as never, issuer: 'App' });
      } catch (error) {
        caught = error;
      }
      expect(caught, _label).toBeInstanceOf(TypeError);
      expect((caught as Error).message, _label).toMatch(
        /TotpService: 'runtime(\.randomBytes)?' must be/,
      );
    });

    it('accepts a real runtime and mints codes with it', async () => {
      const runtime = createFakeRuntime(59_000);
      const service = new TotpService({
        store: new MemoryTotpStore(),
        runtime,
        issuer: 'App',
      });
      const { secret } = await service.beginEnrolment('user1', 'alice');
      expect(secret).toMatch(/^[A-Z2-7]+$/);
    });
  });

  it('beginEnrolment produces a valid otpauth:// URI', async () => {
    const { service } = buildService(59_000);
    const { secret, uri } = await service.beginEnrolment('user1', 'alice@example.com');
    expect(secret).toMatch(/^[A-Z2-7]+$/);
    expect(uri).toContain('otpauth://totp/');
    expect(uri).toContain('TestApp:alice%40example.com');
    expect(uri).toContain(`secret=${secret}`);
    expect(uri).toContain('issuer=TestApp');
    expect(uri).toContain('algorithm=SHA1');
    expect(uri).toContain('digits=6');
    expect(uri).toContain('period=30');
  });

  it('confirmEnrolment confirms with a valid code', async () => {
    const ctx = buildService(59_000);
    await ctx.service.beginEnrolment('user1', 'alice');
    const code = await currentCode(ctx, 'user1');
    const result = await ctx.service.confirmEnrolment('user1', code);
    expect(result.status).toBe('ok');
    // Confirmation mints the first recovery-code set.
    expect(result.status === 'ok' ? result.recoveryCodes : []).toHaveLength(10);
    const enrolment = await ctx.store.getEnrolment('user1');
    expect(enrolment?.confirmed).toBe(true);
  });

  it('verify returns not-enrolled for an unknown principal', async () => {
    const { service } = buildService(59_000);
    expect(await service.verify('unknown', '123456')).toBe('not-enrolled');
  });

  it('verify returns ok for a valid code on a confirmed factor', async () => {
    const ctx = buildService(59_000);
    await enrolledAndConfirmed(ctx, 'user1');
    advanceToStep(ctx, 3);
    expect(await ctx.service.verify('user1', await currentCode(ctx, 'user1'))).toBe('ok');
  });

  it('verify returns invalid for a wrong code', async () => {
    const ctx = buildService(59_000);
    await enrolledAndConfirmed(ctx, 'user1');
    advanceToStep(ctx, 3);
    expect(await ctx.service.verify('user1', '000000')).toBe('invalid');
  });

  it('an unconfirmed enrolment never verifies', async () => {
    const ctx = buildService(59_000);
    await ctx.service.beginEnrolment('user1', 'alice');
    // The code is perfectly correct for the secret that was just generated, and
    // there is still no factor: confirmation is what makes a secret a factor.
    const code = await currentCode(ctx, 'user1');
    expect(await ctx.service.verify('user1', code)).toBe('not-enrolled');
    // confirmEnrolment is the one path that accepts the unconfirmed secret, and
    // that same code confirms it.
    expect((await ctx.service.confirmEnrolment('user1', code)).status).toBe('ok');
  });

  it('a re-enrolment does not destroy the confirmed factor', async () => {
    const ctx = buildService(59_000);
    await enrolledAndConfirmed(ctx, 'user1'); // claims counter 1
    advanceToStep(ctx, 3);
    // Spend step 3 under the old secret.
    expect(await ctx.service.verify('user1', await currentCode(ctx, 'user1'))).toBe('ok');

    const oldSecret = (await ctx.store.getEnrolment('user1'))?.secret;
    const { secret: newSecret } = await ctx.service.beginEnrolment('user1', 'alice@new');
    const stored = await ctx.store.getEnrolment('user1');
    expect(stored?.confirmed).toBe(true);
    expect(stored?.secret).toBe(oldSecret);
    expect(stored?.pendingSecret).toBe(newSecret);

    // The OLD secret still verifies (step 4 is in the window and unclaimed).
    expect(await ctx.service.verify('user1', await codeAtStep(ctx, 'user1', 4))).toBe('ok');
    // The NEW secret does not verify while it awaits confirmation.
    expect(await ctx.service.verify('user1', await codeForSecret(ctx, newSecret, 3))).toBe(
      'invalid',
    );

    // Confirmation needs proof of the CURRENT factor; with it, it swaps the
    // pending secret in and keeps the step monotonic.
    advanceToStep(ctx, 5);
    expect(
      (
        await ctx.service.confirmEnrolment(
          'user1',
          await codeForSecret(ctx, newSecret, 5),
          await codeForSecret(ctx, oldSecret ?? '', 5),
        )
      ).status,
    ).toBe('ok');
    const after = await ctx.store.getEnrolment('user1');
    expect(after?.secret).toBe(newSecret);
    // The pending label becomes the active one; the pending fields are cleared.
    expect(after?.label).toBe('alice@new');
    expect(after?.pendingLabel).toBeUndefined();
    expect(after?.pendingSecret).toBeUndefined();
    expect(after?.lastClaimedStep).toBe(5);
    // A step claimed before the swap is still refused after it.
    expect(await ctx.service.verify('user1', await codeForSecret(ctx, newSecret, 4))).toBe(
      'invalid',
    );
  });

  it('replay of the same step is refused', async () => {
    const ctx = buildService(59_000);
    await enrolledAndConfirmed(ctx, 'user1');
    advanceToStep(ctx, 3);
    const code = await currentCode(ctx, 'user1');
    // First verification succeeds and claims the step.
    expect(await ctx.service.verify('user1', code)).toBe('ok');
    // Second verification of the same code is refused (replay).
    expect(await ctx.service.verify('user1', code)).toBe('invalid');
  });

  it('an earlier step is refused after a newer one was accepted', async () => {
    const ctx = buildService(59_000);
    await enrolledAndConfirmed(ctx, 'user1');
    advanceToStep(ctx, 3);
    const code3 = await codeAtStep(ctx, 'user1', 3);
    expect(await ctx.service.verify('user1', code3)).toBe('ok');
    // Advance: step 3 is now earlier than the current one and already claimed.
    advanceToStep(ctx, 4);
    expect(await ctx.service.verify('user1', code3)).toBe('invalid');
  });

  it('the ±1 step window is accepted, two steps out is not', async () => {
    const ctx = buildService(59_000);
    await enrolledAndConfirmed(ctx, 'user1'); // claims counter 1
    advanceToStep(ctx, 3);
    // One step before and one step after the current counter are both accepted.
    expect(await ctx.service.verify('user1', await codeAtStep(ctx, 'user1', 2))).toBe('ok');
    expect(await ctx.service.verify('user1', await codeAtStep(ctx, 'user1', 4))).toBe('ok');
    // Two steps after the current counter is never computed.
    expect(await ctx.service.verify('user1', await codeAtStep(ctx, 'user1', 6))).toBe('invalid');
  });

  it('a wrong new code does not spend a recovery code offered as proof', async () => {
    const ctx = buildService(59_000);
    const codes = await enrolledAndConfirmed(ctx, 'user1');
    advanceToStep(ctx, 3);
    await ctx.service.beginEnrolment('user1', 'new-device');
    const result = await ctx.service.confirmEnrolment('user1', '000000', codes[0]);
    expect(result.status).toBe('invalid');
    // The proof was never consulted, so the recovery code is still unused.
    expect(await ctx.service.verifyRecoveryCode('user1', codes[0] ?? '')).toBe('ok');
  });

  it('a non-string proof or code answers invalid rather than throwing', async () => {
    const ctx = buildService(59_000);
    await enrolledAndConfirmed(ctx, 'user1');
    advanceToStep(ctx, 3);
    const { secret } = await ctx.service.beginEnrolment('user1', 'new-device');
    const fromJson = 123456 as unknown as string;
    const newCode = await codeForSecret(ctx, secret, 3);
    expect((await ctx.service.confirmEnrolment('user1', newCode, fromJson)).status).toBe('invalid');
    expect((await ctx.service.generateRecoveryCodes('user1', fromJson)).status).toBe('invalid');
    expect(await ctx.service.verifyRecoveryCode('user1', fromJson)).toBe('invalid');
    expect(await ctx.service.verify('user1', fromJson)).toBe('invalid');
    // Every JSON shape that is not a string, including the two that pass a bare
    // length check (an array of six, `{ length: 6 }`), answers invalid.
    // A fresh principal per shape, so the lockout never answers in its place.
    const shapes = [null, ['1', '2', '3', '4', '5', '6'], { length: 6 }, 123456];
    for (const [index, shape] of shapes.entries()) {
      const principalId = `shape-${index}`;
      await enrolledAndConfirmed(ctx, principalId);
      const code = shape as unknown as string;
      expect(await ctx.service.verify(principalId, code)).toBe('invalid');
      expect((await ctx.service.confirmEnrolment(principalId, code)).status).toBe('invalid');
    }
  });

  it('a secret staged during a confirmation is not confirmed by it (M1)', async () => {
    // A shared store's read takes real time. The victim's confirmation reads
    // their secret; while that read is in flight a password holder, pending as
    // the victim, stages their OWN secret. Confirming whatever is staged at
    // write time would hand the attacker the factor while telling the victim
    // it succeeded — so the confirmation must refuse instead.
    const runtime = createFakeRuntime(59_000);
    const inner = new MemoryTotpStore();
    let slowReads = false;
    // Every write delegates to the real store; only the read is slowed.
    const store: ITotpStore = {
      getEnrolment: async (principalId) => {
        const record = await inner.getEnrolment(principalId);
        if (slowReads) await new Promise((resolve) => setTimeout(resolve, 20));
        return record;
      },
      stageSecret: (id, secret, label) => inner.stageSecret(id, secret, label),
      confirmSecret: (id, secret, minStep) => inner.confirmSecret(id, secret, minStep),
      deleteEnrolment: (id) => inner.deleteEnrolment(id),
      claimStep: (id, step) => inner.claimStep(id, step),
      reserveAttempt: (id, now, options) => inner.reserveAttempt(id, now, options),
      clearAttempts: (id) => inner.clearAttempts(id),
      saveRecoveryCodes: (id, digests) => inner.saveRecoveryCodes(id, digests),
      consumeRecoveryCode: (id, digest) => inner.consumeRecoveryCode(id, digest),
    };
    const service = new TotpService({ store, runtime, issuer: 'TestApp' });
    const ctx: TestContext = { service, runtime, store: inner };

    const { secret: victim } = await service.beginEnrolment('user1', 'victim');
    const victimCode = await codeForSecret(ctx, victim, totpCounter(runtime.now()));
    slowReads = true;
    const confirming = service.confirmEnrolment('user1', victimCode);
    const { secret: attacker } = await service.beginEnrolment('user1', 'attacker');
    const result = await confirming;

    expect(result.status).toBe('invalid');
    const stored = await inner.getEnrolment('user1');
    expect(stored?.secret).toBe(attacker);
    expect(stored?.confirmed).toBe(false);
  });

  it('disable removes the enrolment given proof of the factor', async () => {
    const ctx = buildService(59_000);
    await enrolledAndConfirmed(ctx, 'user1');
    advanceToStep(ctx, 3);
    expect(await ctx.service.disable('user1', await currentCode(ctx, 'user1'))).toBe('ok');
    expect(await ctx.store.getEnrolment('user1')).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Proof of the current factor (security audit H1): replacing, regenerating
  // for, or removing a confirmed factor takes the factor.
  // --------------------------------------------------------------------------

  it('a re-enrolment without proof is refused and changes nothing', async () => {
    const ctx = buildService(59_000);
    const codes = await enrolledAndConfirmed(ctx, 'user1');
    const before = await ctx.store.getEnrolment('user1');
    advanceToStep(ctx, 3);
    // The attacker begins an enrolment and confirms their OWN secret.
    const { secret: attacker } = await ctx.service.beginEnrolment('user1', 'mallory');
    const own = await codeForSecret(ctx, attacker, 3);
    expect((await ctx.service.confirmEnrolment('user1', own)).status).toBe('proof-required');
    expect((await ctx.service.confirmEnrolment('user1', own, '000000')).status).toBe('invalid');
    expect((await ctx.service.confirmEnrolment('user1', own, 'AAAAAAAAAAAAAAAA')).status).toBe(
      'invalid',
    );
    // The victim's factor and recovery codes still work.
    const after = await ctx.store.getEnrolment('user1');
    expect(after?.secret).toBe(before?.secret);
    expect(after?.confirmed).toBe(true);
    expect(await ctx.service.verify('user1', await currentCode(ctx, 'user1'))).toBe('ok');
    expect(await ctx.service.verifyRecoveryCode('user1', codes[0])).toBe('ok');
  });

  it('a recovery code proves the current factor for a re-enrolment', async () => {
    const ctx = buildService(59_000);
    const codes = await enrolledAndConfirmed(ctx, 'user1');
    advanceToStep(ctx, 3);
    const { secret } = await ctx.service.beginEnrolment('user1', 'new-device');
    const result = await ctx.service.confirmEnrolment(
      'user1',
      await codeForSecret(ctx, secret, 3),
      codes[0],
    );
    expect(result.status).toBe('ok');
    expect((await ctx.store.getEnrolment('user1'))?.secret).toBe(secret);
    // The swap minted a fresh set: the old set no longer works.
    expect(await ctx.service.verifyRecoveryCode('user1', codes[1])).toBe('invalid');
    const fresh = result.status === 'ok' ? result.recoveryCodes : [];
    expect(await ctx.service.verifyRecoveryCode('user1', fresh[0] ?? '')).toBe('ok');
  });

  it('a re-enrolment with valid proof but a wrong new code is refused', async () => {
    const ctx = buildService(59_000);
    await enrolledAndConfirmed(ctx, 'user1');
    advanceToStep(ctx, 3);
    const { secret } = await ctx.service.beginEnrolment('user1', 'new-device');
    const result = await ctx.service.confirmEnrolment(
      'user1',
      '000000',
      await currentCode(ctx, 'user1'),
    );
    expect(result.status).toBe('invalid');
    expect((await ctx.store.getEnrolment('user1'))?.pendingSecret).toBe(secret);
  });

  it('a locked account refuses the proof without consulting it', async () => {
    const ctx = buildService(59_000);
    await enrolledAndConfirmed(ctx, 'user1');
    advanceToStep(ctx, 3);
    for (let i = 0; i < 5; i++) await ctx.service.verify('user1', '000000');
    const { secret } = await ctx.service.beginEnrolment('user1', 'new-device');
    const result = await ctx.service.confirmEnrolment(
      'user1',
      await codeForSecret(ctx, secret, 3),
      await currentCode(ctx, 'user1'),
    );
    expect(result.status).toBe('locked');
    expect((await ctx.service.generateRecoveryCodes('user1', '123456')).status).toBe('locked');
    expect(await ctx.service.disable('user1', '123456')).toBe('locked');
  });

  it('confirmEnrolment answers not-enrolled for an unknown principal', async () => {
    const { service } = buildService(59_000);
    expect((await service.confirmEnrolment('nobody', '123456')).status).toBe('not-enrolled');
  });

  it('generateRecoveryCodes requires proof and replaces the set', async () => {
    const ctx = buildService(59_000);
    const first = await enrolledAndConfirmed(ctx, 'user1');
    expect((await ctx.service.generateRecoveryCodes('user1')).status).toBe('proof-required');
    expect((await ctx.service.generateRecoveryCodes('user1', '000000')).status).toBe('invalid');
    // The first set still works: nothing was regenerated.
    advanceToStep(ctx, 3);
    const result = await ctx.service.generateRecoveryCodes(
      'user1',
      await currentCode(ctx, 'user1'),
    );
    expect(result.status).toBe('ok');
    const second = result.status === 'ok' ? result.recoveryCodes : [];
    expect(second).toHaveLength(10);
    expect(await ctx.service.verifyRecoveryCode('user1', first[0] ?? '')).toBe('invalid');
    expect(await ctx.service.verifyRecoveryCode('user1', second[0] ?? '')).toBe('ok');
  });

  it('generateRecoveryCodes refuses a principal with no confirmed factor', async () => {
    const ctx = buildService(59_000);
    expect((await ctx.service.generateRecoveryCodes('nobody', '123456')).status).toBe(
      'not-enrolled',
    );
    await ctx.service.beginEnrolment('user1', 'alice');
    expect((await ctx.service.generateRecoveryCodes('user1')).status).toBe('not-enrolled');
  });

  it('disable refuses a confirmed factor without valid proof', async () => {
    const ctx = buildService(59_000);
    await enrolledAndConfirmed(ctx, 'user1');
    expect(await ctx.service.disable('user1')).toBe('proof-required');
    expect(await ctx.service.disable('user1', '000000')).toBe('invalid');
    expect((await ctx.store.getEnrolment('user1'))?.confirmed).toBe(true);
  });

  it('disable removes an unconfirmed enrolment without proof, and reports none', async () => {
    const ctx = buildService(59_000);
    expect(await ctx.service.disable('user1')).toBe('not-enrolled');
    await ctx.service.beginEnrolment('user1', 'alice');
    expect(await ctx.service.disable('user1')).toBe('ok');
    expect(await ctx.store.getEnrolment('user1')).toBeNull();
  });

  // --------------------------------------------------------------------------
  // completeSignIn / completeSignInWithRecoveryCode — through the REAL
  // AuthSessionService, whose configured pendingTtlMs governs promotion.
  // --------------------------------------------------------------------------

  interface CompleteHarness extends TestContext {
    authSession: AuthSessionService;
    ctx: IRequestContext;
  }

  function buildCompleteHarness(
    nowMs: number,
    mfa: { readonly required: () => boolean; readonly pendingTtlMs?: number } | undefined,
  ): CompleteHarness {
    const runtime = createFakeRuntime(nowMs);
    const store = new MemoryTotpStore();
    const service = new TotpService({ store, runtime, issuer: 'TestApp' });

    const session = createFakeSession();
    const sessionService = createFakeSessionService(session);
    const authSession = new AuthSessionService({
      sessionService,
      now: () => runtime.now(),
      ...(mfa === undefined ? {} : { mfa }),
    });

    const ctx = {
      id: 'test',
      request: {} as never,
      response: {} as never,
      services: {
        get: (token: string) => {
          if (token === CAPABILITIES.AUTH_SESSION) return authSession;
          if (token === CAPABILITIES.SESSION) return sessionService;
          throw new Error(`unexpected token: ${token}`);
        },
        has: (token: string) =>
          token === CAPABILITIES.AUTH_SESSION || token === CAPABILITIES.SESSION,
        register: () => {},
        registerScoped: () => {},
        getScoped: () => null,
      },
      params: {},
      query: {},
      state: new Map(),
      startTime: nowMs,
      signal: new AbortController().signal,
    } as unknown as IRequestContext;

    return { service, runtime, store, authSession, ctx };
  }

  /** Puts the session into the pending state through the real signIn. */
  async function signInAndPend(harness: CompleteHarness): Promise<void> {
    const outcome = await harness.authSession.signIn(
      harness.ctx,
      { id: 'user1', roles: [] },
      { methods: ['pwd'] },
    );
    expect(outcome.status).toBe('second-factor-required');
  }

  it('completeSignIn returns no-pending when there is no pending record', async () => {
    const { service, ctx } = buildCompleteHarness(59_000, undefined);
    expect(await service.completeSignIn(ctx, '123456')).toBe('no-pending');
  });

  it('completeSignIn returns invalid for a wrong code', async () => {
    const harness = buildCompleteHarness(59_000, { required: () => true });
    await enrolledAndConfirmed(harness, 'user1');
    await signInAndPend(harness);
    advanceToStep(harness, 3);
    expect(await harness.service.completeSignIn(harness.ctx, '000000')).toBe('invalid');
  });

  it('completeSignIn returns not-enrolled for an unconfirmed factor', async () => {
    const harness = buildCompleteHarness(59_000, { required: () => true });
    await harness.service.beginEnrolment('user1', 'alice');
    await signInAndPend(harness);
    advanceToStep(harness, 3);
    const code = await currentCode(harness, 'user1');
    expect(await harness.service.completeSignIn(harness.ctx, code)).toBe('not-enrolled');
  });

  it('completeSignIn returns locked when the account is locked out', async () => {
    const harness = buildCompleteHarness(59_000, { required: () => true });
    await enrolledAndConfirmed(harness, 'user1');
    await signInAndPend(harness);
    // Exhaust the lockout: 5 failed attempts.
    for (let i = 0; i < 5; i++) {
      expect(await harness.service.verify('user1', '000000')).toBe('invalid');
    }
    expect(await harness.service.completeSignIn(harness.ctx, '123456')).toBe('locked');
  });

  it('completeSignIn honours the configured signIn.mfa.pendingTtlMs', async () => {
    const harness = buildCompleteHarness(startOfStep(1) + 1_000, {
      required: () => true,
      pendingTtlMs: 1,
    });
    await enrolledAndConfirmed(harness, 'user1');
    await signInAndPend(harness);
    // Advance past the configured TTL on the same controllable clock the service
    // reads; the code itself is valid for the new step.
    advanceToStep(harness, 3);
    const code = await currentCode(harness, 'user1');
    expect(await harness.service.completeSignIn(harness.ctx, code)).toBe('no-pending');
  });

  it('completeSignIn signs in inside the default TTL (control for the one above)', async () => {
    const harness = buildCompleteHarness(startOfStep(1) + 1_000, { required: () => true });
    await enrolledAndConfirmed(harness, 'user1');
    await signInAndPend(harness);
    advanceToStep(harness, 3);
    const code = await currentCode(harness, 'user1');
    expect(await harness.service.completeSignIn(harness.ctx, code)).toBe('signed-in');
    expect(harness.authSession.current(harness.ctx)?.id).toBe('user1');
  });

  it('completeSignIn refuses to promote through a service with no promotion seam', async () => {
    // A hand-built IAuthSessionService that can report a pending record but has
    // no promotePending: the verifier must refuse rather than promote something
    // the service never agreed to promote.
    const harness = buildCompleteHarness(startOfStep(1) + 1_000, { required: () => true });
    await enrolledAndConfirmed(harness, 'user1');
    advanceToStep(harness, 3);
    const code = await currentCode(harness, 'user1');

    const foreign: IAuthSessionService = {
      signIn: () => Promise.resolve({ status: 'signed-in' }),
      current: () => null,
      pending: () => ({ principal: { id: 'user1' }, methods: ['pwd'], at: harness.runtime.now() }),
      signOut: () => {},
    };
    const ctx = {
      services: {
        get: (token: string) => {
          if (token === CAPABILITIES.AUTH_SESSION) return foreign;
          throw new Error(`unexpected token: ${token}`);
        },
      },
    } as unknown as IRequestContext;

    // The code verifies (the step is claimed), and then promotion is refused.
    expect(await harness.service.completeSignIn(ctx, code)).toBe('no-pending');
  });

  it('completeSignInWithRecoveryCode returns no-pending when there is no pending record', async () => {
    const { service, ctx } = buildCompleteHarness(59_000, undefined);
    expect(await service.completeSignInWithRecoveryCode(ctx, 'ABCDEFGHIJKLMNOP')).toBe(
      'no-pending',
    );
  });

  it('completeSignInWithRecoveryCode returns invalid for an unknown recovery code', async () => {
    const harness = buildCompleteHarness(59_000, { required: () => true });
    await signInAndPend(harness);
    expect(
      await harness.service.completeSignInWithRecoveryCode(harness.ctx, 'ABCDEFGHIJKLMNOP'),
    ).toBe('invalid');
  });

  it('completeSignInWithRecoveryCode returns locked when the account is locked out', async () => {
    const harness = buildCompleteHarness(59_000, { required: () => true });
    await enrolledAndConfirmed(harness, 'user1');
    await signInAndPend(harness);
    // Exhaust the lockout: 5 failed TOTP attempts.
    for (let i = 0; i < 5; i++) {
      await harness.service.verify('user1', '000000');
    }
    expect(
      await harness.service.completeSignInWithRecoveryCode(harness.ctx, 'ABCDEFGHIJKLMNOP'),
    ).toBe('locked');
  });

  it('completeSignInWithRecoveryCode honours the configured pendingTtlMs', async () => {
    const harness = buildCompleteHarness(startOfStep(1) + 1_000, {
      required: () => true,
      pendingTtlMs: 1,
    });
    const codes = await enrolledAndConfirmed(harness, 'user1');
    await signInAndPend(harness);
    advanceToStep(harness, 3);
    expect(await harness.service.completeSignInWithRecoveryCode(harness.ctx, codes[0])).toBe(
      'no-pending',
    );
  });

  it('completeSignInWithRecoveryCode signs in inside the default TTL (control)', async () => {
    const harness = buildCompleteHarness(startOfStep(1) + 1_000, { required: () => true });
    const codes = await enrolledAndConfirmed(harness, 'user1');
    await signInAndPend(harness);
    expect(await harness.service.completeSignInWithRecoveryCode(harness.ctx, codes[0])).toBe(
      'signed-in',
    );
    expect(harness.authSession.current(harness.ctx)?.id).toBe('user1');
  });
});

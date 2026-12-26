/**
 * Authentication events: the source behind `CAPABILITIES.AUTH_EVENTS`,
 * and every sign-in path that reports through it.
 *
 * The sign-in paths run through REAL kernel applications (the same fixtures the
 * sign-in route tests use) and REAL ceremonies over the REAL `AuthSessionService`,
 * so a passing test here has exercised the emission from the code that decides
 * the outcome, not a hand-built event. O8 — a failed sign-in event carries no
 * submitted identifier or secret — is asserted by driving each failure path with
 * marked secrets and checking the serialised events. The password refusal runs
 * through the REAL `AuthService` over the REAL source, with the plugin's wiring
 * (the app's `local.verify` callback and the source as the optional sink); the
 * kernel-app wiring is proved end to end by the audit plugin's integration test.
 *
 * @module
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  AuthenticationEvent,
  IPrincipal,
  IRequest,
  IRequestContext,
  IRuntimeServices,
} from '@setu-ts/common';
import type { IKernelApplication } from '@setu-ts/kernel';
import { AUTH_SESSION_KEY, AuthSessionService } from '../../src/sign-in/auth-session-service.ts';
import { AuthEventSource, discardedWarning, eventMethodOf } from '../../src/events/auth-events.ts';
import type { ReportedAuthenticationEvent } from '../../src/events/auth-events.ts';
import {
  droppedWarning,
  LISTENER_FAILED_WARNING,
  REWAKES_PER_MS,
  slowListenerWarning,
} from '../../src/events/listener-queue.ts';
import type { AuthEventOptions } from '../../src/index.ts';
import { AuthService, LocalStrategy } from '../../src/services/auth-service.ts';
import { TotpService } from '../../src/mfa/totp-service.ts';
import { MemoryTotpStore } from '../../src/stores/totp-store.ts';
import { PasskeyCeremonies, compilePasskeys } from '../../src/passkeys/ceremonies.ts';
import { MemoryPasskeyStore } from '../../src/stores/passkey-store.ts';
import { decodeBase32 } from '../../src/mfa/base32.ts';
import { computeTotpCode, totpCounter } from '../../src/mfa/totp-codes.ts';
import { encodeBase64Url } from '../../src/utils/base64url.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { createFakeSession, createFakeSessionService } from '../fixtures/fake-session.ts';
import { fromBase64Url, VirtualAuthenticator } from '../fixtures/virtual-authenticator.ts';
import { recordingLogger } from '../fixtures/scoped.ts';
import { buildSignInApp, callback, CookieJar, followLogin } from '../fixtures/sign-in-app.ts';
import type { SignInHarness } from '../fixtures/sign-in-app.ts';
import {
  buildSamlApp,
  generateSigningKey,
  MultiCookieJar,
  postAcs,
  signedResponse,
  startLogin,
} from '../fixtures/saml-idp.ts';
import type { SamlHarness, TestSigningKey } from '../fixtures/saml-idp.ts';

/** Collects the events a source delivers, for assertions. */
interface EventLog {
  readonly events: ReportedAuthenticationEvent[];
}

/** A listener that records every event it receives, without the time it must carry. */
function recorder(
  into: ReportedAuthenticationEvent[],
): (event: AuthenticationEvent) => Promise<void> {
  return ({ occurredAt, ...event }) => {
    expect(occurredAt).toBeGreaterThan(0);
    into.push(event);
    return Promise.resolve();
  };
}

/** Subscribes a recorder to the app's auth-event source. */
function recordOn(app: IKernelApplication): EventLog {
  const source = app.services.get(CAPABILITIES.AUTH_EVENTS);
  const events: ReportedAuthenticationEvent[] = [];
  source.subscribe(recorder(events));
  return { events };
}

// ─────────────────────────────────────────────────────────────────────────────
// The source itself
// ─────────────────────────────────────────────────────────────────────────────

describe('AuthEventSource — the source behind CAPABILITIES.AUTH_EVENTS', () => {
  type Listener = (event: AuthenticationEvent) => Promise<void>;
  const signIn = (userId?: string): ReportedAuthenticationEvent => ({
    type: 'signed-in',
    method: 'password',
    ...(userId === undefined ? {} : { userId }),
  });
  const failure = (userId?: string): ReportedAuthenticationEvent => ({
    ...signIn(userId),
    type: 'sign-in-failed',
    reason: 'invalid-credentials',
  });
  const forever = (): Promise<void> => new Promise(() => {});

  /** Runs every continuation that is due, however many calls follow one another. */
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  /**
   * A source on a clock the test moves. `waitUntil` collects what each emission
   * hands over, as a runtime whose requests end does.
   */
  function setup(
    options: AuthEventOptions & {
      requestsEnd?: boolean;
      /** Timers that fire although stopped, as another request's timer does on Workers. */
      cannotStop?: (ms: number) => boolean;
      onWarn?: () => void;
    } = {},
  ) {
    const { requestsEnd = false, cannotStop, onWarn, ...limits } = options;
    let time = 1_000_000;
    let ids = 0;
    const timers = new Map<number, { at: number; ms: number; fn: () => void }>();
    const handed: Promise<unknown>[] = [];
    const unrefs: number[] = [];
    const runtime: IRuntimeServices = {
      ...createFakeRuntime(),
      now: () => time + 5,
      hrtime: () => time,
      setTimeout: (fn, ms) => {
        timers.set(++ids, { at: time + ms, ms, fn });
        return { id: ids } as never;
      },
      unrefTimer: (handle) => {
        unrefs.push((handle as unknown as { id: number }).id);
        throw new Error('unsupported');
      },
      clearTimeout: (handle) => {
        const { id } = handle as unknown as { id: number };
        if (cannotStop?.(timers.get(id)?.ms ?? 0) !== true) timers.delete(id);
      },
      ...(requestsEnd
        ? {
            waitUntil: (work: Promise<unknown>): void => {
              handed.push(work);
            },
          }
        : {}),
    };
    const warnings: string[] = [];
    const warn = (message: string): void => {
      warnings.push(message);
      onWarn?.();
    };
    const source = new AuthEventSource(warn, runtime, {
      maxPending: 100,
      listenerTimeoutMs: 5_000,
      drainTimeoutMs: 5_000,
      ...limits,
    });
    const advance = async (ms: number): Promise<void> => {
      await settle();
      const end = time + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end);
        if (due.length === 0) break;
        const [id, timer] = due.reduce((a, b) => (b[1].at < a[1].at ? b : a));
        timers.delete(id);
        time = Math.max(time, timer.at);
        timer.fn();
        await settle();
      }
      time = end;
    };
    /** Moves the clock in one step: no timer and no continuation runs. */
    const skip = (ms: number): void => {
      time += ms;
    };
    return { source, warnings, timers, unrefs, handed, runtime, advance, skip, now: () => time };
  }

  /** A listener whose calls the test finishes one at a time. */
  function gated() {
    const calls: string[] = [];
    const finish: (() => void)[] = [];
    const listener: Listener = (event) => {
      calls.push(event.userId ?? event.type);
      return new Promise((resolve) => finish.push(resolve));
    };
    return { calls, finish, listener };
  }

  it('stamps the time of the event and delivers it to every listener, never synchronously', async () => {
    const { source, runtime } = setup();
    const seen: [string, AuthenticationEvent][] = [];
    source.subscribe((event) => Promise.resolve(void seen.push(['first', event])));
    source.subscribe((event) => Promise.resolve(void seen.push(['second', event])));
    source.emit(signIn('alice'));
    expect(seen).toEqual([]);
    await settle();
    const event = { ...signIn('alice'), occurredAt: runtime.now() };
    expect(seen).toEqual([
      ['first', event],
      ['second', event],
    ]);
  });

  it('keeps the time of the event when it is delivered later', async () => {
    const { source, runtime, advance } = setup();
    const times: number[] = [];
    const finish: (() => void)[] = [];
    source.subscribe(({ occurredAt }) => {
      times.push(occurredAt);
      return new Promise((resolve) => finish.push(resolve));
    });
    const first = runtime.now();
    source.emit(signIn());
    await advance(100);
    const second = runtime.now();
    source.emit(signIn());
    await advance(3_000);
    finish[0]();
    await settle();
    expect(times).toEqual([first, second]);
  });

  it('delivers what was emitted before a listener left, and nothing after; leaving twice is a no-op', async () => {
    const { source } = setup();
    const { calls, finish, listener } = gated();
    const off = source.subscribe(listener);
    const again = source.subscribe(listener);
    source.emit(signIn('one'));
    off();
    off();
    source.emit(signIn('two'));
    again();
    source.emit(signIn('three'));
    await settle();
    // The same function subscribed twice shares one queue: one call at a time.
    expect(calls).toEqual(['one']);
    for (let i = 0; i < 3; i++) {
      finish[i]?.();
      await settle();
    }
    expect(calls).toEqual(['one', 'one', 'two']);
  });

  it('does nothing at all when nobody is subscribed', async () => {
    const { source, handed, timers, warnings } = setup({ requestsEnd: true });
    source.emit(signIn());
    await source.drain(true);
    expect([handed.length, timers.size, warnings.length]).toEqual([0, 0, 0]);
  });

  it('refuses a non-function listener before registering anything', async () => {
    const { source } = setup();
    expect(() => source.subscribe(undefined as never)).toThrow(TypeError);
    const events: ReportedAuthenticationEvent[] = [];
    source.subscribe(recorder(events));
    source.emit(signIn());
    await settle();
    expect(events).toHaveLength(1);
  });

  it.each([
    [
      'throws',
      (): Promise<void> => {
        throw new Error('listener text must never surface');
      },
    ],
    ['rejects', () => Promise.reject(new Error('listener text must never surface'))],
  ])('warns with a fixed line about a listener that %s, and goes on', async (_how, broken) => {
    const { source, warnings } = setup();
    const events: ReportedAuthenticationEvent[] = [];
    source.subscribe(broken);
    source.subscribe(recorder(events));
    source.emit(signIn('one'));
    source.emit(signIn('two'));
    await settle();
    expect(events).toEqual([signIn('one'), signIn('two')]);
    expect(warnings).toEqual([LISTENER_FAILED_WARNING, LISTENER_FAILED_WARNING]);
  });

  it('survives a warn that throws, and none at all', async () => {
    const throwing = (): void => {
      throw new Error('logger down');
    };
    for (const warn of [undefined, throwing]) {
      const source = new AuthEventSource(warn, createFakeRuntime());
      const events: ReportedAuthenticationEvent[] = [];
      source.subscribe(() => Promise.reject(new Error('x')));
      source.subscribe(recorder(events));
      source.emit(signIn());
      await source.drain(true);
      expect(events).toHaveLength(1);
    }
  });

  it('a hung listener delays nobody else, is called once, and is reported once a minute', async () => {
    const { source, warnings, advance } = setup();
    let hungCalls = 0;
    const events: ReportedAuthenticationEvent[] = [];
    source.subscribe(() => {
      hungCalls += 1;
      return forever();
    });
    source.subscribe(recorder(events));
    source.emit(signIn('one'));
    source.emit(signIn('two'));
    source.emit(failure());
    await settle();
    expect(events).toHaveLength(3);
    await advance(4_999);
    expect(warnings).toEqual([]);
    await advance(1);
    expect(warnings).toEqual([slowListenerWarning(2)]);
    source.emit(signIn('three'));
    await advance(59_999);
    expect(warnings).toHaveLength(1);
    await advance(1);
    expect(warnings).toEqual([slowListenerWarning(2), slowListenerWarning(3)]);
    expect(hungCalls).toBe(1);
    expect(warnings.join()).not.toMatch(/alice|password|one|invalid-credentials/);
  });

  it('skips nothing: a listener past its limit gets every event once its call settles', async () => {
    const { source, warnings, timers, advance } = setup();
    const { calls, finish, listener } = gated();
    source.subscribe(listener);
    source.emit(signIn('one'));
    source.emit(signIn('two'));
    await advance(6_000);
    expect(calls).toEqual(['one']);
    finish[0]();
    await settle();
    expect(calls).toEqual(['one', 'two']);
    // The second call is slow as well, but the minute has not passed.
    await advance(6_000);
    expect(warnings).toEqual([slowListenerWarning(1)]);
    finish[1]();
    await settle();
    expect(timers.size).toBe(0);
  });

  it('delivers a sign-in before queued failures, and one failure after ten in a row', async () => {
    const { source } = setup();
    const { calls, finish, listener } = gated();
    source.subscribe(listener);
    source.emit(failure('f0'));
    for (let i = 1; i <= 3; i++) source.emit(failure(`f${i}`));
    for (let i = 1; i <= 22; i++) source.emit(signIn(`s${i}`));
    for (let i = 0; i < 26; i++) {
      await settle();
      finish[i]?.();
    }
    const signIns = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => `s${from + i}`);
    expect(calls).toEqual([
      'f0',
      ...signIns(1, 10),
      'f1',
      ...signIns(11, 20),
      'f2',
      's21',
      's22',
      'f3',
    ]);
  });

  it('keeps a sign-in through a flood of failures, and a failure through a flood of sign-ins', async () => {
    for (const [flood, rare] of [
      [failure, signIn],
      [signIn, failure],
    ] as const) {
      const { source, warnings } = setup();
      const { calls, finish, listener } = gated();
      source.subscribe(listener);
      for (let i = 0; i < 500; i++) source.emit(flood('flood'));
      source.emit(rare('rare'));
      for (let i = 0; i < 12; i++) {
        await settle();
        finish[i]?.();
      }
      expect(calls).toContain('rare');
      expect(warnings).toEqual([droppedWarning(flood === failure, 1)]);
    }
  });

  it('drops only what a full queue cannot hold, for that listener and kind, and counts it', async () => {
    const { source, warnings, advance } = setup({ maxPending: 2 });
    const { calls, finish, listener } = gated();
    const others: ReportedAuthenticationEvent[] = [];
    source.subscribe(listener);
    source.subscribe(recorder(others));
    // One runs, two wait, the rest are dropped.
    for (const id of ['1', '2', '3', '4', '5', '6']) {
      source.emit(signIn(id));
      await settle();
    }
    source.emit(failure('f'));
    await settle();
    expect(others).toHaveLength(7);
    expect(warnings).toEqual([droppedWarning(false, 1)]);
    await advance(60_000);
    source.emit(signIn('7'));
    expect(warnings.filter((line) => line.includes('missed'))).toEqual([
      droppedWarning(false, 1),
      droppedWarning(false, 2),
    ]);
    for (let i = 0; i < 4; i++) {
      finish[i]?.();
      await settle();
    }
    expect(calls).toEqual(['1', '2', '3', 'f']);
    // Drops nobody has reported yet are reported at the end.
    await source.drain(true);
    expect(warnings.at(-1)).toBe(droppedWarning(false, 1));
  });

  it('forgets the queue of a listener that left once it is idle', async () => {
    const { source, timers } = setup();
    const sizes = vi.spyOn(Map.prototype, 'delete');
    const { calls, finish, listener } = gated();
    try {
      const off = source.subscribe(listener);
      source.emit(signIn('one'));
      await settle();
      off();
      expect(sizes.mock.calls.some(([key]) => key === listener)).toBe(false);
      finish[0]();
      await settle();
      expect(sizes.mock.calls.some(([key]) => key === listener)).toBe(true);
      source.subscribe(listener)();
      source.subscribe(listener);
      source.emit(signIn('two'));
      await settle();
      expect(calls).toEqual(['one', 'two']);
      finish[1]();
      await settle();
      expect(timers.size).toBe(0);
    } finally {
      sizes.mockRestore();
    }
  });

  describe('drain', () => {
    it('waits for every event, also one emitted meanwhile', async () => {
      const { source, warnings, timers } = setup();
      const { finish, listener } = gated();
      source.subscribe(listener);
      source.emit(signIn());
      let drained = false;
      const draining = source.drain(true).then(() => {
        drained = true;
      });
      source.emit(signIn());
      await settle();
      finish[0]();
      await settle();
      expect(drained).toBe(false);
      finish[1]();
      await draining;
      expect([warnings.length, timers.size]).toEqual([0, 0]);
    });

    it('gives up at its bound, keeping the events until the last drain discards them', async () => {
      const { source, warnings, timers, advance } = setup({
        drainTimeoutMs: 700,
        listenerTimeoutMs: 60_000,
      });
      let calls = 0;
      source.subscribe(() => {
        calls += 1;
        return forever();
      });
      for (let i = 0; i < 4; i++) source.emit(i === 3 ? failure() : signIn());
      const first = source.drain();
      await advance(699);
      await advance(1);
      await first;
      expect(warnings).toEqual([]);
      const last = source.drain(true);
      await advance(700);
      await last;
      expect(warnings).toEqual([discardedWarning(4)]);
      expect([calls, timers.size]).toEqual([1, 0]);
      // What was discarded stays discarded.
      await source.drain(true);
      expect(warnings).toHaveLength(2);
    });
  });

  describe('on a runtime whose requests end (waitUntil)', () => {
    const settled = async (promise: Promise<unknown>): Promise<boolean> => {
      let done = false;
      void promise.then(() => {
        done = true;
      });
      await settle();
      return done;
    };

    it('hands over one promise per event, settled once every listener has had it', async () => {
      const { source, handed, timers } = setup({ requestsEnd: true });
      const { finish, listener } = gated();
      const events: ReportedAuthenticationEvent[] = [];
      source.subscribe(listener);
      source.subscribe(recorder(events));
      source.emit(signIn());
      expect(handed).toHaveLength(1);
      expect(await settled(handed[0])).toBe(false);
      expect(events).toHaveLength(1);
      finish[0]();
      expect(await settled(handed[0])).toBe(true);
      expect(timers.size).toBe(0);
    });

    it('settles that promise after 25 s when a listener hangs', async () => {
      const { source, handed, advance } = setup({ requestsEnd: true });
      source.subscribe(forever);
      source.emit(signIn());
      await advance(24_999);
      expect(await settled(handed[0])).toBe(false);
      await advance(1);
      expect(await settled(handed[0])).toBe(true);
    });

    it('does not keep the process alive to report a slow call', async () => {
      const { source, timers, unrefs } = setup();
      source.subscribe(() => forever());
      source.emit(signIn('a'));
      await settle();
      expect(unrefs).toEqual([...timers.keys()]);
      expect(unrefs).toHaveLength(1);
    });

    it('starts nothing when a call settles after the last drain gave up on it', async () => {
      const { source, advance } = setup();
      const { calls, finish, listener } = gated();
      source.subscribe(listener);
      source.emit(signIn('a'));
      source.emit(signIn('b'));
      const last = source.drain(true);
      await advance(5_000);
      await last;
      finish[0]();
      await settle();
      expect(calls).toEqual(['a']);
    });

    it('delivers each event once when a logger emits events of its own', async () => {
      const box: { emit?: () => void } = {};
      const { source, warnings } = setup({ maxPending: 1, onWarn: () => box.emit?.() });
      box.emit = () => source.emit(signIn('from the logger'));
      const { calls, finish, listener } = gated();
      source.subscribe(listener);
      for (const id of ['a', 'b', 'c']) source.emit(signIn(id));
      await settle();
      finish[0]();
      await settle();
      expect(warnings).toHaveLength(1);
      expect(calls).toEqual(['a', 'b']);
    });

    it('drops an expired event once when the logger of that drop emits another', async () => {
      const box: { emit?: () => void } = {};
      const { source, warnings, skip } = setup({ requestsEnd: true, onWarn: () => box.emit?.() });
      box.emit = () => {
        delete box.emit;
        source.emit(signIn('from the logger'));
      };
      const { calls, finish, listener } = gated();
      source.subscribe(listener);
      // The request of the first event ends before its own turn runs.
      source.emit(signIn('a'));
      skip(25_000);
      source.emit(signIn('b'));
      await settle();
      // The drop freed the turn before `b` was in line, so the logger's event took it.
      expect(calls).toEqual(['from the logger']);
      finish[0]();
      await settle();
      expect(calls).toEqual(['from the logger', 'b']);
      expect(warnings).toHaveLength(1);
    });

    it('still stops the slow-call timer after an old expiry timer has fired', async () => {
      // 'b' waits for the expiry of 'a', 15 s away; its own is 25 s away.
      const { source, timers, advance } = setup({
        requestsEnd: true,
        cannotStop: (ms) => ms === 15_000,
      });
      const { calls, finish, listener } = gated();
      source.subscribe(listener);
      source.emit(signIn('a'));
      await advance(10_000);
      source.emit(signIn('b'));
      await settle();
      finish[0]();
      await advance(20_000);
      expect(calls).toEqual(['a', 'b']);
      // The bound of its waitUntil promise, and the slow-call timer.
      expect(timers.size).toBe(2);
      finish[1]();
      await settle();
      expect(timers.size).toBe(0);
    });

    it('takes a timer that fires after it was stopped for no slow call', async () => {
      const { source, warnings, advance } = setup({
        requestsEnd: true,
        cannotStop: () => true,
      });
      const { calls, finish, listener } = gated();
      source.subscribe(listener);
      source.emit(signIn('a'));
      source.emit(signIn('b'));
      await settle();
      finish[0]();
      await settle();
      finish[1]();
      await advance(120_000);
      expect(calls).toEqual(['a', 'b']);
      expect(warnings).toEqual([]);
    });

    it('delivers when waitUntil throws', async () => {
      const runtime: IRuntimeServices = {
        ...createFakeRuntime(),
        waitUntil: () => {
          throw new Error('no request');
        },
      };
      const source = new AuthEventSource(undefined, runtime);
      const events: ReportedAuthenticationEvent[] = [];
      source.subscribe(recorder(events));
      expect(() => source.emit(signIn())).not.toThrow();
      await source.drain();
      expect(events).toHaveLength(1);
    });

    it("starts each call in its own event's request, whoever hands out the turn", async () => {
      const { source } = setup({ requestsEnd: true });
      const request = new AsyncLocalStorage<string>();
      const ranIn: [string | undefined, string | undefined][] = [];
      const finish: (() => void)[] = [];
      source.subscribe((event) => {
        ranIn.push([event.userId, request.getStore()]);
        return new Promise((resolve) => finish.push(resolve));
      });
      for (const id of ['a', 'b', 'c']) request.run(id, () => source.emit(signIn(id)));
      for (let i = 0; i < 3; i++) {
        await settle();
        finish[i]();
      }
      expect(ranIn).toEqual([
        ['a', 'a'],
        ['b', 'b'],
        ['c', 'c'],
      ]);
    });

    it('gives the turn of a hung call to the one event waiting, with no further emission', async () => {
      const { source, warnings, timers, advance } = setup({ requestsEnd: true });
      const { calls, finish, listener } = gated();
      source.subscribe(listener);
      source.emit(signIn('hung'));
      await advance(10_000);
      source.emit(signIn('next'));
      await advance(14_999);
      expect(calls).toEqual(['hung']);
      await advance(1);
      expect(calls).toEqual(['hung', 'next']);
      finish[1]();
      await settle();
      expect(warnings.filter((line) => line.includes('missed'))).toEqual([]);
      expect(timers.size).toBe(0);
    });

    it('wakes a full queue behind a hung listener a bounded number of times', async () => {
      const { source, warnings, runtime, handed, advance } = setup({
        requestsEnd: true,
        maxPending: 1_000,
      });
      const setTimer = vi.spyOn(runtime, 'setTimeout');
      const { calls, listener } = gated();
      source.subscribe(listener);
      for (let i = 0; i < 400; i++) {
        source.emit(failure());
        await advance(1);
      }
      setTimer.mockClear();
      await advance(26_000);
      // Unbounded, each of the 400 expiries woke every event still waiting: 80,000 timers.
      expect(setTimer.mock.calls.length).toBeLessThan(400 * REWAKES_PER_MS * 2);
      await Promise.all(handed);
      // The bound costs no event its turn: each hung call hands over in time.
      expect(calls).toHaveLength(400);
      expect(warnings.filter((line) => line.includes('missed'))).toEqual([]);
    });

    it.each([
      ['hung', false],
      ['killed', true],
    ])(
      'delivers a sign-in behind two %s calls although failures flood in',
      async (_how, killed) => {
        const { source, timers, unrefs, advance } = setup({ requestsEnd: true, maxPending: 1_000 });
        const calls: string[] = [];
        source.subscribe((event) => {
          calls.push(event.userId ?? event.type);
          // A killed request takes the timer of its running call with it.
          if (killed) timers.delete(unrefs.at(-1)!);
          return forever();
        });
        source.emit(signIn('first'));
        await advance(5);
        source.emit(signIn('second'));
        await advance(45);
        source.emit(signIn('real'));
        for (let i = 0; i < 1_000; i++) source.emit(failure());
        // Nothing further is emitted: only the timers already set can run.
        await advance(24_949);
        expect(calls).toEqual(['first']);
        await advance(7);
        expect(calls).toEqual(['first', 'second', 'real']);
      },
    );

    it('a hung call hands over its turn itself, although a fast drain left nobody awake', async () => {
      const { source, warnings, advance } = setup({ requestsEnd: true, maxPending: 10_000 });
      const calls: string[] = [];
      source.subscribe((event) => {
        const id = event.userId ?? '';
        if (id !== 'burst') calls.push(id);
        return id.startsWith('hung') ? forever() : Promise.resolve();
      });
      source.emit(signIn('hung 1'));
      await advance(1);
      source.emit(signIn('hung 2'));
      await advance(9);
      for (let i = 0; i < 2_000; i++) source.emit(signIn('burst'));
      await advance(10);
      source.emit(signIn('hung 3'));
      await advance(8);
      source.emit(signIn('real'));
      await advance(12);
      for (let i = 0; i < 200; i++) source.emit(failure('burst'));
      await advance(25_000);
      expect(calls).toEqual(['hung 1', 'hung 2', 'hung 3', 'real']);
      expect(warnings.filter((line) => line.includes('missed'))).toEqual([]);
    });

    it('a lone hung call ends inside its own request, whose timers die with it', async () => {
      const { source, timers, runtime, advance } = setup({ requestsEnd: true });
      const request = new AsyncLocalStorage<Set<number>>();
      const { setTimeout, waitUntil } = runtime;
      Object.assign(runtime, {
        setTimeout: (fn: () => void, ms: number) => {
          // A timer runs in the request that set it.
          const handle = setTimeout(AsyncLocalStorage.bind(fn), ms);
          request.getStore()?.add((handle as unknown as { id: number }).id);
          return handle;
        },
        // As on Workers: the request ends once its last promise settles.
        waitUntil: (work: Promise<unknown>) => {
          const own = request.getStore()!;
          waitUntil!(work.then(() => own.forEach((id) => timers.delete(id))));
        },
      });
      source.subscribe(forever);
      request.run(new Set(), () => source.emit(signIn('hung')));
      await advance(24_999);
      expect(await settled(source.drain())).toBe(false);
      await advance(1);
      // Nothing is left to wait for, so the drain ends at once.
      expect(await settled(source.drain())).toBe(true);
      expect(timers.size).toBe(0);
    });

    it('takes the turn of a call whose request was killed with its timers', async () => {
      const { source, timers, unrefs, advance } = setup({ requestsEnd: true });
      const { calls, listener } = gated();
      source.subscribe(listener);
      source.emit(signIn('killed'));
      await settle();
      expect(timers.delete(unrefs.at(-1)!)).toBe(true);
      await advance(1_000);
      source.emit(signIn('next'));
      await advance(24_000);
      expect(calls).toEqual(['killed', 'next']);
    });

    it('does not report a call as slow when its request ended before the limit', async () => {
      const { source, warnings, advance } = setup({
        requestsEnd: true,
        listenerTimeoutMs: 30_000,
      });
      const { calls, listener } = gated();
      source.subscribe(listener);
      source.emit(signIn('hung'));
      await advance(1_000);
      source.emit(signIn('next'));
      await advance(60_000);
      expect(calls).toEqual(['hung', 'next']);
      expect(warnings).toEqual([]);
    });

    it('drops the events whose requests ended, and only those', async () => {
      const { source, warnings, advance } = setup({ requestsEnd: true });
      const { calls, listener } = gated();
      source.subscribe(listener);
      source.emit(signIn('hung'));
      for (const id of ['a', 'b', 'c']) source.emit(failure(id));
      await advance(5_000);
      source.emit(signIn('live'));
      await advance(20_000);
      expect(calls).toEqual(['hung', 'live']);
      await advance(60_000);
      source.emit(failure('later'));
      await settle();
      expect(calls).toEqual(['hung', 'live', 'later']);
      const missed = warnings.filter((line) => line.includes('missed'));
      expect(missed).toEqual([droppedWarning(true, 1), droppedWarning(true, 2)]);
    });

    it('reaches a third event when the first call finishes and the second hangs', async () => {
      const { source, advance } = setup({ requestsEnd: true });
      const { calls, finish, listener } = gated();
      source.subscribe(listener);
      source.emit(signIn('one'));
      await advance(1_000);
      source.emit(signIn('two'));
      await advance(1_000);
      source.emit(signIn('three'));
      await advance(1_000);
      finish[0]();
      await settle();
      expect(calls).toEqual(['one', 'two']);
      await advance(23_000);
      expect(calls).toEqual(['one', 'two', 'three']);
    });

    it('serves a sign-in between two hung failures without losing the second', async () => {
      const { source, advance } = setup({ requestsEnd: true });
      const { calls, finish, listener } = gated();
      source.subscribe(listener);
      source.emit(failure('f1'));
      await advance(1_000);
      source.emit(failure('f2'));
      await advance(1_000);
      source.emit(signIn('s'));
      await advance(1_000);
      source.emit(failure('f3'));
      await advance(22_000);
      expect(calls).toEqual(['f1', 's']);
      finish[1]();
      await settle();
      expect(calls).toEqual(['f1', 's', 'f2']);
      await advance(1_000);
      expect(calls).toEqual(['f1', 's', 'f2', 'f3']);
    });

    it('a call that finishes after losing its turn starts nothing', async () => {
      const { source, advance } = setup({ requestsEnd: true });
      const { calls, finish, listener } = gated();
      source.subscribe(listener);
      source.emit(signIn('late'));
      await advance(20_000);
      source.emit(signIn('two'));
      source.emit(signIn('three'));
      await advance(5_000);
      expect(calls).toEqual(['late', 'two']);
      finish[0]();
      await settle();
      expect(calls).toEqual(['late', 'two']);
      finish[1]();
      await settle();
      expect(calls).toEqual(['late', 'two', 'three']);
    });

    it('counts an event whose request ended between getting its turn and being called', async () => {
      const { source, warnings, skip } = setup({ requestsEnd: true });
      const { calls, listener } = gated();
      source.subscribe(listener);
      source.emit(signIn('lost'));
      // No continuation ran: the request ended at once.
      skip(25_000);
      source.emit(signIn('next'));
      await settle();
      expect(calls).toEqual(['next']);
      expect(warnings).toEqual([droppedWarning(false, 1)]);
    });
  });

  it('maps the recorded methods to the event method by the LAST factor', () => {
    expect(eventMethodOf(['pwd'])).toBe('password');
    expect(eventMethodOf(['otp'])).toBe('mfa');
    expect(eventMethodOf(['pop'])).toBe('passkey');
    expect(eventMethodOf(['pwd', 'otp'])).toBe('mfa');
    expect(eventMethodOf(['fed'])).toBeNull();
    expect(eventMethodOf(['fed', 'otp'])).toBe('mfa');
    expect(eventMethodOf([])).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The sign-in owner: tenant, sign-out, the documented gaps
// ─────────────────────────────────────────────────────────────────────────────

describe('AuthSessionService events — the sign-in owner', () => {
  function buildService(events: AuthenticationEvent[]): {
    service: AuthSessionService;
    source: AuthEventSource;
  } {
    const source = new AuthEventSource(undefined, createFakeRuntime());
    source.subscribe(recorder(events));
    const service = new AuthSessionService({
      sessionService: createFakeSessionService(createFakeSession()),
      now: () => 1_000,
      events: source,
    });
    return { service, source };
  }

  it('reports a password sign-in with the resolved tenant', async () => {
    const events: AuthenticationEvent[] = [];
    const { service, source } = buildService(events);
    const ctx = { request: { tenant: { id: 'acme' } } } as unknown as IRequestContext;
    await service.signIn(ctx, { id: 'alice', roles: ['user'] }, { methods: ['pwd'] });
    await source.drain();
    expect(events).toEqual([
      { type: 'signed-in', method: 'password', userId: 'alice', tenantId: 'acme' },
    ]);
  });

  it('reports signOut from the record, and an anonymous sign-out reports nothing', async () => {
    const events: AuthenticationEvent[] = [];
    const { service, source } = buildService(events);
    const ctx = { request: {} } as unknown as IRequestContext;
    await service.signIn(ctx, { id: 'alice' }, { methods: ['pwd'] });
    await source.drain();
    service.signOut(ctx);
    await source.drain();
    expect(events).toEqual([
      { type: 'signed-in', method: 'password', userId: 'alice' },
      { type: 'signed-out', method: 'password', userId: 'alice' },
    ]);
    // The session is destroyed: a second sign-out has no record and reports
    // nothing — claiming a sign-out that never happened would be a false claim.
    service.signOut(ctx);
    await source.drain();
    expect(events).toHaveLength(2);
  });

  it('a federation record with no stored event method still reports nothing', async () => {
    const events: AuthenticationEvent[] = [];
    const { service, source } = buildService(events);
    const ctx = { request: {} } as unknown as IRequestContext;
    // `signIn` does not report `'fed'` sign-ins — the owning route does — and
    // a record whose completing route stored no event method cannot say which
    // federation carried it: sign-out will not guess.
    await service.signIn(ctx, { id: 'alice' }, { methods: ['fed'] });
    await source.drain();
    service.signOut(ctx);
    await source.drain();
    expect(events).toEqual([]);
  });

  it('an OAuth sign-in followed by logout emits signed-out/oauth with the userId', async () => {
    const events: AuthenticationEvent[] = [];
    const { service, source } = buildService(events);
    const ctx = { request: {} } as unknown as IRequestContext;
    // What the OAuth callback passes: the fed record plus the event method it
    // reports, stored with the record `signIn` owns.
    await service.signIn(ctx, { id: 'idp:user-1' }, { methods: ['fed'], eventMethod: 'oauth' });
    await source.drain();
    service.signOut(ctx);
    await source.drain();
    // `signIn` reports no `'fed'` sign-in — the owning route does — so only
    // the sign-out carries the stored method here.
    expect(events).toEqual([{ type: 'signed-out', method: 'oauth', userId: 'idp:user-1' }]);
  });

  it('a SAML sign-in followed by logout emits signed-out/saml with the userId', async () => {
    const events: AuthenticationEvent[] = [];
    const { service, source } = buildService(events);
    const ctx = { request: { tenant: { id: 'acme' } } } as unknown as IRequestContext;
    await service.signIn(ctx, { id: 'saml:alice' }, { methods: ['fed'], eventMethod: 'saml' });
    await source.drain();
    service.signOut(ctx);
    await source.drain();
    expect(events).toEqual([
      { type: 'signed-out', method: 'saml', userId: 'saml:alice', tenantId: 'acme' },
    ]);
  });

  it('reports a held-back sign-in only when it completes', async () => {
    const events: AuthenticationEvent[] = [];
    const source = new AuthEventSource(undefined, createFakeRuntime());
    source.subscribe(recorder(events));
    const service = new AuthSessionService({
      sessionService: createFakeSessionService(createFakeSession()),
      now: () => 1_000,
      mfa: { required: () => true },
      events: source,
    });
    const ctx = { request: {} } as unknown as IRequestContext;
    const outcome = await service.signIn(ctx, { id: 'alice' }, { methods: ['pwd'] });
    expect(outcome.status).toBe('second-factor-required');
    expect(events).toEqual([]);
    expect(service.promotePending(ctx, 'otp')).toBe('signed-in');
    // The promotion seam is synchronous: the CALLER reports the completion
    // (the TOTP verifier and the passkey ceremony do, and are tested below).
    await source.drain();
    expect(events).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Real kernel applications: password, OAuth 2.0 / OpenID Connect, SAML, logout
// ─────────────────────────────────────────────────────────────────────────────

describe('sign-in paths — real kernel applications', () => {
  let harness: SignInHarness | undefined;
  let saml: SamlHarness | undefined;
  let key: TestSigningKey;

  beforeAll(async () => {
    key = await generateSigningKey();
  });

  afterEach(async () => {
    await harness?.app.stop();
    harness = undefined;
    await saml?.app.stop();
    saml = undefined;
  });

  it('a password sign-in emits signed-in/password', async () => {
    harness = await buildSignInApp();
    const log = recordOn(harness.app);
    const jar = new CookieJar();
    const response = await jar.fetch(harness.app, '/password-login', { method: 'POST' });
    expect(response.status).toBe(200);
    await vi.waitFor(() =>
      expect(log.events).toEqual([{ type: 'signed-in', method: 'password', userId: 'alice' }]),
    );
  });

  it('stop drains the source twice: onStopping and then onShutdown', async () => {
    const drains: string[] = [];
    const spy = vi
      .spyOn(AuthEventSource.prototype, 'drain')
      .mockImplementation((): Promise<void> => {
        drains.push('drain');
        return Promise.resolve();
      });
    harness = await buildSignInApp();
    try {
      const jar = new CookieJar();
      const response = await jar.fetch(harness.app, '/password-login', { method: 'POST' });
      expect(response.status).toBe(200);
      await harness.app.stop();
      // One drain per phase: onStopping while traffic still flows, and
      // onShutdown after the kernel's request drain — the second drain is
      // what waits for an event a request emitted while it was still in
      // flight at stop.
      expect(drains).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('an OAuth callback emits signed-in/oauth with the mapped principal', async () => {
    harness = await buildSignInApp();
    const log = recordOn(harness.app);
    const jar = new CookieJar();
    const params = await followLogin(harness, jar, 'idp');
    const response = await callback(harness, jar, {
      state: params.get('state') ?? '',
      code: 'the-code',
    });
    expect(response.status).toBe(302);
    await vi.waitFor(() =>
      expect(log.events).toEqual([{ type: 'signed-in', method: 'oauth', userId: 'idp:user-1' }]),
    );
  });

  it('a provider-reported failure emits sign-in-failed/oauth/provider-denied', async () => {
    harness = await buildSignInApp();
    const log = recordOn(harness.app);
    const jar = new CookieJar();
    const state = (await followLogin(harness, jar, 'idp')).get('state') ?? '';
    const response = await callback(harness, jar, { error: 'SECRET-DENIED', state });
    expect(response.status).toBe(401);
    await vi.waitFor(() =>
      expect(log.events).toEqual([
        { type: 'sign-in-failed', method: 'oauth', reason: 'provider-denied' },
      ]),
    );
    expect(JSON.stringify(log.events)).not.toContain('SECRET-DENIED');
    expect(JSON.stringify(log.events)).not.toContain(state);
  });

  it('an unknown state emits sign-in-failed/oauth/state-invalid, never the state', async () => {
    harness = await buildSignInApp();
    const log = recordOn(harness.app);
    const jar = new CookieJar();
    const response = await jar.fetch(
      harness.app,
      '/auth/idp/callback?state=SECRET-STATE&code=SECRET-CODE',
    );
    expect(response.status).toBe(401);
    await vi.waitFor(() =>
      expect(log.events).toEqual([
        { type: 'sign-in-failed', method: 'oauth', reason: 'state-invalid' },
      ]),
    );
    const serialized = JSON.stringify(log.events);
    expect(serialized).not.toContain('SECRET-STATE');
    expect(serialized).not.toContain('SECRET-CODE');
  });

  it('a refused token exchange emits sign-in-failed/oauth/exchange-failed, never the code', async () => {
    harness = await buildSignInApp();
    const log = recordOn(harness.app);
    const jar = new CookieJar();
    const params = await followLogin(harness, jar, 'idp');
    harness.state.tokenAnswer = { status: 400, body: 'SECRET-TOKEN' };
    const response = await callback(harness, jar, {
      state: params.get('state') ?? '',
      code: 'SECRET-CODE',
    });
    expect(response.status).toBe(401);
    await vi.waitFor(() =>
      expect(log.events).toEqual([
        { type: 'sign-in-failed', method: 'oauth', reason: 'exchange-failed' },
      ]),
    );
    const serialized = JSON.stringify(log.events);
    expect(serialized).not.toContain('SECRET-CODE');
    expect(serialized).not.toContain('SECRET-TOKEN');
  });

  it('a userinfo refusal emits sign-in-failed/oauth/profile-unavailable', async () => {
    harness = await buildSignInApp();
    const log = recordOn(harness.app);
    const jar = new CookieJar();
    const params = await followLogin(harness, jar, 'gh');
    harness.state.userinfo = { status: 403, body: '{}' };
    const response = await callback(
      harness,
      jar,
      { state: params.get('state') ?? '', code: 'SECRET-CODE' },
      'gh',
    );
    expect(response.status).toBe(401);
    await vi.waitFor(() =>
      expect(log.events).toEqual([
        { type: 'sign-in-failed', method: 'oauth', reason: 'profile-unavailable' },
      ]),
    );
    expect(JSON.stringify(log.events)).not.toContain('SECRET-CODE');
  });

  it('a refused principal emits sign-in-failed/oauth/principal-refused with no user id', async () => {
    harness = await buildSignInApp({ oidc: { toPrincipal: () => null } });
    const log = recordOn(harness.app);
    const jar = new CookieJar();
    const params = await followLogin(harness, jar, 'idp');
    const response = await callback(harness, jar, {
      state: params.get('state') ?? '',
      code: 'SECRET-CODE',
    });
    expect(response.status).toBe(403);
    await vi.waitFor(() =>
      expect(log.events).toEqual([
        { type: 'sign-in-failed', method: 'oauth', reason: 'principal-refused' },
      ]),
    );
    // Neither the submitted code nor the provider's user id: the server knew
    // no identity independently of the submission.
    const serialized = JSON.stringify(log.events);
    expect(serialized).not.toContain('SECRET-CODE');
    expect(serialized).not.toContain('user-1');
  });

  it('a SAML assertion emits signed-in/saml', async () => {
    saml = await buildSamlApp(key);
    const log = recordOn(saml.app);
    const jar = new MultiCookieJar();
    const requestId = await startLogin(saml, jar);
    const response = await postAcs(saml, jar, signedResponse(key, requestId));
    expect(response.status).toBe(302);
    await vi.waitFor(() =>
      expect(log.events).toEqual([{ type: 'signed-in', method: 'saml', userId: 'corp:alice' }]),
    );
  });

  it('a junk SAML response emits sign-in-failed/saml/assertion-invalid, never the assertion', async () => {
    saml = await buildSamlApp(key);
    const log = recordOn(saml.app);
    const jar = new MultiCookieJar();
    await startLogin(saml, jar);
    const response = await postAcs(saml, jar, 'SECRET-ASSERTION-not-base64');
    expect(response.status).toBe(401);
    await vi.waitFor(() =>
      expect(log.events).toEqual([
        { type: 'sign-in-failed', method: 'saml', reason: 'assertion-invalid' },
      ]),
    );
    expect(JSON.stringify(log.events)).not.toContain('SECRET-ASSERTION');
  });

  it('a refused SAML principal emits sign-in-failed/saml/principal-refused', async () => {
    saml = await buildSamlApp(key, { provider: { toPrincipal: () => null } });
    const log = recordOn(saml.app);
    const jar = new MultiCookieJar();
    const requestId = await startLogin(saml, jar);
    const response = await postAcs(saml, jar, signedResponse(key, requestId));
    expect(response.status).toBe(403);
    await vi.waitFor(() =>
      expect(log.events).toEqual([
        { type: 'sign-in-failed', method: 'saml', reason: 'principal-refused' },
      ]),
    );
  });

  it('the logout route emits signed-out after the password sign-in', async () => {
    harness = await buildSignInApp();
    const log = recordOn(harness.app);
    const jar = new CookieJar();
    const login = await jar.fetch(harness.app, '/password-login', { method: 'POST' });
    expect(login.status).toBe(200);
    const logout = await jar.fetch(harness.app, '/auth/logout', { method: 'POST' });
    expect(logout.status).toBe(302);
    await vi.waitFor(() =>
      expect(log.events).toEqual([
        { type: 'signed-in', method: 'password', userId: 'alice' },
        { type: 'signed-out', method: 'password', userId: 'alice' },
      ]),
    );
  });

  it('a never-settling listener does not hang the password sign-in', async () => {
    harness = await buildSignInApp();
    const source = harness.app.services.get(CAPABILITIES.AUTH_EVENTS);
    // The worst possible audit sink: subscribed, and never settling.
    source.subscribe(() => new Promise<void>(() => {}));
    const jar = new CookieJar();
    const response = await jar.fetch(harness.app, '/password-login', { method: 'POST' });
    // The sign-in answers while the listener is still running: delivery is
    // detached from the response (plan §3.5).
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('an OAuth sign-in followed by logout emits signed-out/oauth with the userId', async () => {
    harness = await buildSignInApp();
    const log = recordOn(harness.app);
    const jar = new CookieJar();
    const params = await followLogin(harness, jar, 'idp');
    const signedIn = await callback(harness, jar, {
      state: params.get('state') ?? '',
      code: 'the-code',
    });
    expect(signedIn.status).toBe(302);
    const logout = await jar.fetch(harness.app, '/auth/logout', { method: 'POST' });
    expect(logout.status).toBe(302);
    // The callback stored its event method with the record, so the sign-out
    // reports the federation the sign-in actually used.
    await vi.waitFor(() =>
      expect(log.events).toEqual([
        { type: 'signed-in', method: 'oauth', userId: 'idp:user-1' },
        { type: 'signed-out', method: 'oauth', userId: 'idp:user-1' },
      ]),
    );
  });

  it('a throwing and a rejecting listener leave the outcome unchanged and log one warn each', async () => {
    const logger = recordingLogger();
    harness = await buildSignInApp({ logger });
    const source = harness.app.services.get(CAPABILITIES.AUTH_EVENTS);
    source.subscribe(() => {
      throw new Error('SECRET-DETAIL');
    });
    source.subscribe(() => Promise.reject(new Error('SECRET-DETAIL')));
    const jar = new CookieJar();
    const response = await jar.fetch(harness.app, '/password-login', { method: 'POST' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    const warns = logger.records.filter((record) => record.level === 'warn');
    expect(warns).toHaveLength(2);
    // Message only: no event payload (the user id), no error text.
    expect(warns.every((record) => record.message === LISTENER_FAILED_WARNING)).toBe(true);
    expect(JSON.stringify(warns)).not.toContain('SECRET-DETAIL');
    expect(JSON.stringify(warns)).not.toContain('alice');
  });

  it('emits nothing when nobody subscribed, and a later subscriber still receives events', async () => {
    harness = await buildSignInApp();
    const jar = new CookieJar();
    // Nobody subscribed: the sign-in completes as usual.
    const first = await jar.fetch(harness.app, '/password-login', { method: 'POST' });
    expect(first.status).toBe(200);
    // A subscriber added afterwards still receives the next sign-in's event.
    const log = recordOn(harness.app);
    const second = await jar.fetch(harness.app, '/password-login', { method: 'POST' });
    expect(second.status).toBe(200);
    await vi.waitFor(() => expect(log.events).toHaveLength(1));
  });

  it('O8: one app, every OAuth failure path — the serialised events carry no submission', async () => {
    harness = await buildSignInApp({ oidc: { toPrincipal: () => null } });
    const log = recordOn(harness.app);
    const jar = new CookieJar();
    // provider-denied: the provider's own error value is read by nobody.
    const denied = (await followLogin(harness, jar, 'idp')).get('state') ?? '';
    await callback(harness, jar, { error: 'SECRET-DENIED', state: denied });
    // state-invalid: the unknown state is never carried.
    await jar.fetch(harness.app, '/auth/idp/callback?state=SECRET-STATE&code=SECRET-CODE');
    // provider-unavailable: a fresh login, then a failing token endpoint.
    const first = await followLogin(harness, jar, 'idp');
    harness.state.tokenAnswer = { status: 500, body: 'SECRET-TOKEN' };
    await callback(harness, jar, { state: first.get('state') ?? '', code: 'SECRET-CODE' });
    // principal-refused: the exchange succeeds, the application refuses.
    harness.state.tokenAnswer = null;
    const second = await followLogin(harness, jar, 'idp');
    await callback(harness, jar, { state: second.get('state') ?? '', code: 'SECRET-CODE' });
    await vi.waitFor(() => expect(log.events).toHaveLength(4));
    expect(log.events.map((event) => 'reason' in event && event.reason)).toEqual([
      'provider-denied',
      'state-invalid',
      'provider-unavailable',
      'principal-refused',
    ]);
    const serialized = JSON.stringify(log.events);
    for (const secret of [
      'SECRET-DENIED',
      'SECRET-STATE',
      'SECRET-CODE',
      'SECRET-TOKEN',
      'user-1',
      'idp:user-1',
    ]) {
      expect(serialized).not.toContain(secret);
    }
    // No failure event carries a userId at all: the server knew none of them
    // independently of the submission.
    expect(log.events.every((event) => event.userId === undefined)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Passkeys: real ceremonies over the real sign-in owner
// ─────────────────────────────────────────────────────────────────────────────

interface PasskeyHarness {
  readonly ceremonies: PasskeyCeremonies;
  readonly authSession: AuthSessionService;
  readonly ctx: IRequestContext;
  readonly events: AuthenticationEvent[];
  readonly source: AuthEventSource;
}

function buildPasskeyHarness(options: { mfaRequired?: boolean } = {}): PasskeyHarness {
  const runtime = createFakeRuntime(1_000);
  const session = createFakeSession();
  // Enrolment needs a signed-in session: the registration gate refuses an
  // anonymous one. The seeded record is the first factor a FIRST credential
  // is admitted on (the ceremonies here configure no `mfa`), and the
  // authentication flows below never read it — they read the pending record.
  session.set(AUTH_SESSION_KEY, {
    principal: { id: 'alice', roles: ['user'] },
    methods: ['pwd'],
    at: runtime.now(),
  });
  const events: AuthenticationEvent[] = [];
  const source = new AuthEventSource(undefined, runtime);
  source.subscribe(recorder(events));
  const authSession = new AuthSessionService({
    sessionService: createFakeSessionService(session),
    now: () => runtime.now(),
    ...(options.mfaRequired === true ? { mfa: { required: () => true } } : {}),
    events: source,
  });
  const config = compilePasskeys({
    rpId: 'localhost',
    rpName: 'Setu Test',
    origins: ['http://localhost'],
    store: new MemoryPasskeyStore(),
    resolvePrincipal: () => Promise.resolve({ id: 'alice', roles: ['user'] }),
  });
  const ctx = { request: {} } as unknown as IRequestContext;
  const ceremonies = new PasskeyCeremonies({
    config,
    runtime,
    sessionService: createFakeSessionService(session),
    authSession,
  });
  return { ceremonies, authSession, ctx, events, source };
}

/** Enrols one credential and returns the authenticator holding it. */
async function enrolPasskey(harness: PasskeyHarness): Promise<VirtualAuthenticator> {
  const authenticator = await VirtualAuthenticator.create('ES256');
  const options = await harness.ceremonies.registrationOptions(harness.ctx);
  if (typeof options === 'string') {
    throw new Error(`registration options refused: ${options}`);
  }
  const body = await authenticator.registrationResult({ challenge: options.challenge });
  const outcome = await harness.ceremonies.verifyRegistration(harness.ctx, body, { id: 'alice' });
  if (!outcome.ok) {
    throw new Error(`enrolment failed: ${JSON.stringify(outcome)}`);
  }
  authenticator.userHandle = fromBase64Url(options.user.id);
  return authenticator;
}

describe('passkey paths — real ceremonies', () => {
  it('a passkey sign-in emits signed-in/passkey', async () => {
    const harness = buildPasskeyHarness();
    const authenticator = await enrolPasskey(harness);
    const options = await harness.ceremonies.authenticationOptions(harness.ctx);
    const body = await authenticator.assertionResult({ challenge: options.challenge });
    const outcome = await harness.ceremonies.verifyAuthentication(harness.ctx, body);
    expect(outcome).toEqual({ ok: true, status: 'signed-in' });
    await harness.source.drain();
    expect(harness.events).toEqual([{ type: 'signed-in', method: 'passkey', userId: 'alice' }]);
  });

  it('a passkey completing a pending sign-in emits signed-in/passkey', async () => {
    const harness = buildPasskeyHarness({ mfaRequired: true });
    const authenticator = await enrolPasskey(harness);
    const outcome = await harness.authSession.signIn(
      harness.ctx,
      { id: 'alice', roles: ['user'] },
      { methods: ['pwd'] },
    );
    expect(outcome.status).toBe('second-factor-required');
    const options = await harness.ceremonies.authenticationOptions(harness.ctx);
    const body = await authenticator.assertionResult({ challenge: options.challenge });
    const verified = await harness.ceremonies.verifyAuthentication(harness.ctx, body);
    expect(verified).toEqual({ ok: true, status: 'signed-in' });
    await harness.source.drain();
    expect(harness.events).toEqual([{ type: 'signed-in', method: 'passkey', userId: 'alice' }]);
  });

  it('a counter refusal emits sign-in-failed/passkey with the stored credential owner', async () => {
    const harness = buildPasskeyHarness();
    const authenticator = await enrolPasskey(harness);
    const firstOptions = await harness.ceremonies.authenticationOptions(harness.ctx);
    const first = await authenticator.assertionResult({
      challenge: firstOptions.challenge,
      counter: 7,
    });
    expect((await harness.ceremonies.verifyAuthentication(harness.ctx, first)).ok).toBe(true);
    harness.events.splice(0, harness.events.length);
    // A counter below the stored one: refused as a possible cloned
    // authenticator. The owner is server-side knowledge the event may carry;
    // the submitted credential id never is.
    const secondOptions = await harness.ceremonies.authenticationOptions(harness.ctx);
    const second = await authenticator.assertionResult({
      challenge: secondOptions.challenge,
      counter: 6,
    });
    const outcome = await harness.ceremonies.verifyAuthentication(harness.ctx, second);
    expect(outcome).toEqual({ ok: false, reason: 'counter-refused' });
    await harness.source.drain();
    expect(harness.events).toEqual([
      { type: 'sign-in-failed', method: 'passkey', reason: 'counter-refused', userId: 'alice' },
    ]);
    const serialized = JSON.stringify(harness.events);
    expect(serialized).not.toContain(encodeBase64Url(authenticator.credentialId));
  });

  it('a pending sign-in refused for a user-handle mismatch names the pending principal, not the credential owner', async () => {
    const harness = buildPasskeyHarness({ mfaRequired: true });
    const authenticator = await enrolPasskey(harness); // owned by alice
    // Carol's password sign-in is pending a second factor.
    const outcome = await harness.authSession.signIn(
      harness.ctx,
      { id: 'carol', roles: ['user'] },
      { methods: ['pwd'] },
    );
    expect(outcome.status).toBe('second-factor-required');
    // Alice's authenticator answers with a user handle that is not the
    // stored one: refused before the wrong-principal check runs.
    authenticator.userHandle = new Uint8Array([1, 2, 3, 4]);
    const options = await harness.ceremonies.authenticationOptions(harness.ctx);
    const body = await authenticator.assertionResult({ challenge: options.challenge });
    const verified = await harness.ceremonies.verifyAuthentication(harness.ctx, body);
    expect(verified).toEqual({ ok: false, reason: 'user-handle-mismatch' });
    await harness.source.drain();
    expect(harness.events).toEqual([
      {
        type: 'sign-in-failed',
        method: 'passkey',
        reason: 'user-handle-mismatch',
        userId: 'carol',
      },
    ]);
  });

  it('a refusal before the credential lookup carries no user id', async () => {
    const harness = buildPasskeyHarness();
    // No options request: the challenge check fails before any credential
    // exists to name a principal.
    const outcome = await harness.ceremonies.verifyAuthentication(harness.ctx, {
      id: 'cred-1',
      rawId: 'cred-1',
      type: 'public-key',
      response: { clientDataJSON: 'x', authenticatorData: 'y', signature: 'z' },
    });
    expect(outcome).toEqual({ ok: false, reason: 'challenge-missing' });
    await harness.source.drain();
    expect(harness.events).toEqual([
      { type: 'sign-in-failed', method: 'passkey', reason: 'challenge-missing' },
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// TOTP: the real verifier over the real sign-in owner
// ─────────────────────────────────────────────────────────────────────────────

interface TotpHarness {
  readonly service: TotpService;
  readonly authSession: AuthSessionService;
  readonly runtime: ReturnType<typeof createFakeRuntime>;
  readonly store: MemoryTotpStore;
  readonly ctx: IRequestContext;
  readonly events: AuthenticationEvent[];
  readonly source: AuthEventSource;
}

function buildTotpHarness(): TotpHarness {
  // The middle of TOTP counter 1, as the service's own tests start.
  const runtime = createFakeRuntime(31_000);
  const store = new MemoryTotpStore();
  const service = new TotpService({ store, runtime, issuer: 'TestApp' });
  const session = createFakeSession();
  const events: AuthenticationEvent[] = [];
  const source = new AuthEventSource(undefined, runtime);
  source.subscribe(recorder(events));
  const authSession = new AuthSessionService({
    sessionService: createFakeSessionService(session),
    now: () => runtime.now(),
    mfa: { required: () => true },
    events: source,
  });
  // TotpService resolves the auth-session service from the context's registry.
  const ctx = {
    request: {},
    services: {
      get: (token: string) => {
        if (token === CAPABILITIES.AUTH_SESSION) return authSession;
        throw new Error(`unexpected token: ${token}`);
      },
      has: (token: string) => token === CAPABILITIES.AUTH_SESSION,
    },
  } as unknown as IRequestContext;
  return { service, authSession, runtime, store, ctx, events, source };
}

/** Puts the session into the pending state through the real signIn. */
async function signInAndPend(harness: TotpHarness): Promise<void> {
  const outcome = await harness.authSession.signIn(
    harness.ctx,
    { id: 'user1', roles: [] },
    { methods: ['pwd'] },
  );
  expect(outcome.status).toBe('second-factor-required');
}

/** The code the stored secret produces at the current counter. */
async function currentCode(harness: TotpHarness, principalId: string): Promise<string> {
  const enrolment = await harness.store.getEnrolment(principalId);
  if (enrolment === null) throw new Error('not enrolled');
  const step = totpCounter(harness.runtime.now());
  return (
    await computeTotpCode(harness.runtime.subtle, decodeBase32(enrolment.secret), step)
  ).slice(-6);
}

/** Enrols and confirms a factor, moving the clock to a LATER step afterwards. */
async function enrolledAndPended(harness: TotpHarness): Promise<void> {
  await harness.service.beginEnrolment('user1', 'alice');
  const confirmCode = await currentCode(harness, 'user1');
  const confirmed = await harness.service.confirmEnrolment('user1', confirmCode);
  if (confirmed.status !== 'ok') throw new Error(`confirmation refused: ${confirmed.status}`);
  await signInAndPend(harness);
  // Confirmation claimed counter 1; verify on counter 2.
  harness.runtime.setNow(61_000);
}

describe('TOTP paths — the real verifier', () => {
  it('a TOTP completion emits signed-in/mfa with the pending principal', async () => {
    const harness = buildTotpHarness();
    await enrolledAndPended(harness);
    const code = await currentCode(harness, 'user1');
    expect(await harness.service.completeSignIn(harness.ctx, code)).toBe('signed-in');
    await harness.source.drain();
    expect(harness.events).toEqual([{ type: 'signed-in', method: 'mfa', userId: 'user1' }]);
  });

  it('a recovery-code completion emits signed-in/mfa', async () => {
    const harness = buildTotpHarness();
    await harness.service.beginEnrolment('user1', 'alice');
    const confirmCode = await currentCode(harness, 'user1');
    const confirmed = await harness.service.confirmEnrolment('user1', confirmCode);
    if (confirmed.status !== 'ok') throw new Error(`confirmation refused: ${confirmed.status}`);
    const recoveryCode = confirmed.recoveryCodes[0];
    if (recoveryCode === undefined) throw new Error('no recovery codes');
    await signInAndPend(harness);
    expect(await harness.service.completeSignInWithRecoveryCode(harness.ctx, recoveryCode)).toBe(
      'signed-in',
    );
    await harness.source.drain();
    expect(harness.events).toEqual([{ type: 'signed-in', method: 'mfa', userId: 'user1' }]);
  });

  it('a pending record that expires before its promotion emits sign-in-failed/mfa/no-pending on both paths', async () => {
    // The code path: the code verifies, then the promotion finds the pending
    // record gone (it expired between the read and the promotion).
    const harness = buildTotpHarness();
    await enrolledAndPended(harness);
    vi.spyOn(harness.authSession, 'promotePending').mockReturnValue('no-pending');
    const code = await currentCode(harness, 'user1');
    expect(await harness.service.completeSignIn(harness.ctx, code)).toBe('no-pending');
    await harness.source.drain();
    expect(harness.events).toEqual([
      { type: 'sign-in-failed', method: 'mfa', reason: 'no-pending', userId: 'user1' },
    ]);
    // The recovery-code path, the same way.
    const recovery = buildTotpHarness();
    await recovery.service.beginEnrolment('user1', 'alice');
    const confirmCode = await currentCode(recovery, 'user1');
    const confirmed = await recovery.service.confirmEnrolment('user1', confirmCode);
    if (confirmed.status !== 'ok') throw new Error(`confirmation refused: ${confirmed.status}`);
    const recoveryCode = confirmed.recoveryCodes[0];
    if (recoveryCode === undefined) throw new Error('no recovery codes');
    await signInAndPend(recovery);
    vi.spyOn(recovery.authSession, 'promotePending').mockReturnValue('no-pending');
    expect(await recovery.service.completeSignInWithRecoveryCode(recovery.ctx, recoveryCode)).toBe(
      'no-pending',
    );
    await recovery.source.drain();
    expect(recovery.events).toEqual([
      { type: 'sign-in-failed', method: 'mfa', reason: 'no-pending', userId: 'user1' },
    ]);
  });

  it('a wrong code emits sign-in-failed/mfa/invalid-code, never the code', async () => {
    const harness = buildTotpHarness();
    await enrolledAndPended(harness);
    // A code from a step OUTSIDE the ±1 window: invalid by construction, so
    // the test cannot flake on a coincidental match.
    const enrolment = await harness.store.getEnrolment('user1');
    if (enrolment === null) throw new Error('not enrolled');
    const wrong = (
      await computeTotpCode(
        harness.runtime.subtle,
        decodeBase32(enrolment.secret),
        totpCounter(harness.runtime.now()) + 2,
      )
    ).slice(-6);
    expect(await harness.service.completeSignIn(harness.ctx, wrong)).toBe('invalid');
    await harness.source.drain();
    expect(harness.events).toEqual([
      { type: 'sign-in-failed', method: 'mfa', reason: 'invalid-code', userId: 'user1' },
    ]);
    expect(JSON.stringify(harness.events)).not.toContain(wrong);
  });

  it('an unconfirmed factor emits sign-in-failed/mfa/not-enrolled', async () => {
    const harness = buildTotpHarness();
    await harness.service.beginEnrolment('user1', 'alice');
    await signInAndPend(harness);
    expect(await harness.service.completeSignIn(harness.ctx, '123456')).toBe('not-enrolled');
    await harness.source.drain();
    expect(harness.events).toEqual([
      { type: 'sign-in-failed', method: 'mfa', reason: 'not-enrolled', userId: 'user1' },
    ]);
  });

  it('a wrong recovery code emits sign-in-failed/mfa/invalid-code', async () => {
    const harness = buildTotpHarness();
    await enrolledAndPended(harness);
    // Well-formed (16 base32 characters) but unknown to the store.
    expect(
      await harness.service.completeSignInWithRecoveryCode(harness.ctx, 'ABCDEFGH23456723'),
    ).toBe('invalid');
    await harness.source.drain();
    expect(harness.events).toEqual([
      { type: 'sign-in-failed', method: 'mfa', reason: 'invalid-code', userId: 'user1' },
    ]);
  });

  it('a completion with nothing pending emits sign-in-failed/mfa/no-pending without a user id', async () => {
    const harness = buildTotpHarness();
    expect(await harness.service.completeSignIn(harness.ctx, '123456')).toBe('no-pending');
    await harness.source.drain();
    expect(harness.events).toEqual([
      { type: 'sign-in-failed', method: 'mfa', reason: 'no-pending' },
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The password refusal: the real AuthService over the real source
// ─────────────────────────────────────────────────────────────────────────────

/** The pieces a password-refusal test drives and observes. */
interface PasswordHarness {
  readonly service: AuthService;
  /** Every event the source delivered, in subscription order. */
  readonly events: AuthenticationEvent[];
  /** Every line the source's warn reporter received. */
  readonly warnings: string[];
  /** The source, for draining its detached deliveries. */
  readonly source: AuthEventSource;
}

/**
 * The real `AuthService` over the real `AuthEventSource`, with the plugin's
 * wiring: the app's `local.verify` callback (omitted, the always-refusing
 * default) and the source as the optional sink.
 */
function buildPasswordHarness(
  options: {
    /** The application's local verify callback; omitted, the default refuses. */
    readonly localVerify?: (identifier: string, secret: string) => Promise<IPrincipal | null>;
    /** Subscribes a listener that throws AFTER the recorder: the source absorbs it. */
    readonly throwingListener?: boolean;
  } = {},
): PasswordHarness {
  const events: AuthenticationEvent[] = [];
  const warnings: string[] = [];
  const source = new AuthEventSource((message) => {
    warnings.push(message);
  }, createFakeRuntime());
  source.subscribe(recorder(events));
  if (options.throwingListener === true) {
    source.subscribe(() => {
      throw new Error('listener text must never surface');
    });
  }
  const localStrategy =
    options.localVerify === undefined
      ? new LocalStrategy(() => Promise.resolve(null))
      : new LocalStrategy(options.localVerify, true);
  return {
    service: new AuthService([], localStrategy, undefined, source),
    events,
    warnings,
    source,
  };
}

describe('verifyCredentials password refusals — the real AuthService', () => {
  it('a refused password emits exactly one sign-in-failed/password/invalid-credentials, never the submission', async () => {
    const harness = buildPasswordHarness({ localVerify: () => Promise.resolve(null) });
    const principal = await harness.service.verifyCredentials({
      identifier: 'SECRET-ID-alice',
      secret: 'SECRET-PW-hunter2',
    });
    expect(principal).toBeNull();
    await harness.source.drain();
    expect(harness.events).toEqual([
      { type: 'sign-in-failed', method: 'password', reason: 'invalid-credentials' },
    ]);
    // O8: the marked identifier and secret appear nowhere in the event.
    const serialized = JSON.stringify(harness.events);
    expect(serialized).not.toContain('SECRET-ID-alice');
    expect(serialized).not.toContain('SECRET-PW-hunter2');
    expect(harness.warnings).toEqual([]);
  });

  it('carries the tenant the request resolved and no identity the server does not know', async () => {
    const harness = buildPasswordHarness({ localVerify: () => Promise.resolve(null) });
    await harness.service.verifyCredentials(
      { identifier: 'SECRET-ID-alice', secret: 'SECRET-PW-hunter2' },
      { tenant: { id: 'acme' } } as unknown as IRequest,
    );
    await harness.source.drain();
    expect(harness.events).toEqual([
      {
        type: 'sign-in-failed',
        method: 'password',
        reason: 'invalid-credentials',
        tenantId: 'acme',
      },
    ]);
  });

  it('an accepted password emits nothing from verifyCredentials', async () => {
    // Success is `signIn`'s report, not this method's: the login handler calls
    // `signIn` next, and emitting here too would double the same sign-in.
    const principal: IPrincipal = { id: 'alice', roles: ['user'] };
    const harness = buildPasswordHarness({ localVerify: () => Promise.resolve(principal) });
    expect(await harness.service.verifyCredentials({ identifier: 'alice', secret: 'pw' })).toEqual(
      principal,
    );
    await harness.source.drain();
    expect(harness.events).toEqual([]);
  });

  it('emits nothing when no local callback is configured', async () => {
    // The default always refuses: that is a configuration, not a failed attempt.
    const harness = buildPasswordHarness();
    expect(
      await harness.service.verifyCredentials({ identifier: 'alice', secret: 'pw' }),
    ).toBeNull();
    await harness.source.drain();
    expect(harness.events).toEqual([]);
  });

  it('emits nothing and does not throw when the plugin registered no source', async () => {
    // The sink exists only when `signIn` is configured; without it the refusal
    // is simply the result — no source, no report, no error.
    const localStrategy = new LocalStrategy(() => Promise.resolve(null), true);
    const service = new AuthService([], localStrategy);
    expect(await service.verifyCredentials({ identifier: 'alice', secret: 'pw' })).toBeNull();
  });

  it('a throwing callback emits nothing and rethrows unchanged', async () => {
    const failure = new Error('the application lookup failed');
    const harness = buildPasswordHarness({
      localVerify: () => Promise.reject(failure),
    });
    await expect(
      harness.service.verifyCredentials({ identifier: 'alice', secret: 'pw' }),
    ).rejects.toBe(failure);
    await harness.source.drain();
    expect(harness.events).toEqual([]);
  });

  it('a throwing listener leaves the result unchanged and logs one warn', async () => {
    const harness = buildPasswordHarness({
      localVerify: () => Promise.resolve(null),
      throwingListener: true,
    });
    expect(
      await harness.service.verifyCredentials({
        identifier: 'SECRET-ID-alice',
        secret: 'SECRET-PW-hunter2',
      }),
    ).toBeNull();
    // The recorder ran before the thrower: the event was still delivered.
    await harness.source.drain();
    expect(harness.events).toEqual([
      { type: 'sign-in-failed', method: 'password', reason: 'invalid-credentials' },
    ]);
    expect(harness.warnings).toEqual([LISTENER_FAILED_WARNING]);
  });
});

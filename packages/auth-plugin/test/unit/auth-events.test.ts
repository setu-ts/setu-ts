/**
 * M148 D5 — authentication events: the source behind `CAPABILITIES.AUTH_EVENTS`,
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
import {
  AuthEventSource,
  BACKLOG_FULL_WARNING,
  DRAIN_TIMED_OUT_WARNING,
  eventMethodOf,
  LISTENER_FAILED_WARNING,
  LISTENER_BUSY_WARNING,
  LISTENER_TIMED_OUT_WARNING,
  FAILED_BACKLOG_FULL_WARNING,
  MAX_PENDING_DELIVERIES,
} from '../../src/events/auth-events.ts';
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
  readonly events: AuthenticationEvent[];
}

/** A listener that records every event it receives and resolves. */
function recorder(into: AuthenticationEvent[]): (event: AuthenticationEvent) => Promise<void> {
  return (event) => {
    into.push(event);
    return Promise.resolve();
  };
}

/** Subscribes a recorder to the app's auth-event source. */
function recordOn(app: IKernelApplication): EventLog {
  const source = app.services.get(CAPABILITIES.AUTH_EVENTS);
  const events: AuthenticationEvent[] = [];
  source.subscribe(recorder(events));
  return { events };
}

// ─────────────────────────────────────────────────────────────────────────────
// The source itself
// ─────────────────────────────────────────────────────────────────────────────

describe('AuthEventSource (M148 D5) — the source behind CAPABILITIES.AUTH_EVENTS', () => {
  /** The fake runtime gives `drain` real timers and `emit` a real `waitUntil`. */
  const sourceRuntime = (): IRuntimeServices => createFakeRuntime();

  /**
   * Flushes the microtask hops a fired timer unblocked — the limit firing
   * lets `#deliver` warn, return, advance `#chain`, and deliver the next
   * event, each step one microtask. Deterministic: no sleeps, no timers.
   */
  async function flushDelivery(): Promise<void> {
    for (let hop = 0; hop < 50; hop++) await Promise.resolve();
  }

  /** Starts the delivery and waits for it (and every earlier one) to settle. */
  async function emitAndDrain(source: AuthEventSource, event: AuthenticationEvent): Promise<void> {
    source.emit(event);
    await source.drain();
  }

  it('delivers events to every live listener in subscription order', async () => {
    const source = new AuthEventSource(undefined, sourceRuntime());
    const order: string[] = [];
    source.subscribe(() => {
      order.push('first');
      return Promise.resolve();
    });
    source.subscribe(() => {
      order.push('second');
      return Promise.resolve();
    });
    await emitAndDrain(source, { type: 'signed-in', method: 'password' });
    expect(order).toEqual(['first', 'second']);
  });

  it('stops delivering after unsubscribe, and a second unsubscribe is a no-op', async () => {
    const source = new AuthEventSource(undefined, sourceRuntime());
    const events: AuthenticationEvent[] = [];
    const unsubscribe = source.subscribe(recorder(events));
    await emitAndDrain(source, { type: 'signed-in', method: 'password' });
    unsubscribe();
    unsubscribe();
    await emitAndDrain(source, { type: 'signed-in', method: 'password' });
    expect(events).toHaveLength(1);
  });

  it('unsubscribing one of two registrations of the same function removes exactly that one', async () => {
    const source = new AuthEventSource(undefined, sourceRuntime());
    const order: string[] = [];
    const a = (): Promise<void> => {
      order.push('A');
      return Promise.resolve();
    };
    source.subscribe(a);
    source.subscribe(() => {
      order.push('B');
      return Promise.resolve();
    });
    const offSecondA = source.subscribe(a);
    offSecondA();
    await emitAndDrain(source, { type: 'signed-in', method: 'password' });
    // The FIRST registration of `a` keeps its place ahead of B.
    expect(order).toEqual(['A', 'B']);
  });

  it('snapshots the list: a subscription removed during an emit still receives that event, not the next', async () => {
    const source = new AuthEventSource(undefined, sourceRuntime());
    const seen: string[] = [];
    // A holder rather than a `let`: the first listener needs the second
    // subscription's unsubscribe, which does not exist when it is written.
    const holder: { offSecond: (() => void) | undefined } = { offSecond: undefined };
    source.subscribe(() => {
      seen.push('first');
      holder.offSecond?.();
      return Promise.resolve();
    });
    holder.offSecond = source.subscribe(() => {
      seen.push('second');
      return Promise.resolve();
    });
    await emitAndDrain(source, { type: 'signed-in', method: 'password' });
    expect(seen).toEqual(['first', 'second']);
    await emitAndDrain(source, { type: 'signed-in', method: 'password' });
    expect(seen).toEqual(['first', 'second', 'first']);
  });

  it('warns once about a throwing listener, keeps delivering, and never rejects', async () => {
    const warnings: string[] = [];
    const source = new AuthEventSource((message) => {
      warnings.push(message);
    }, sourceRuntime());
    const seen: string[] = [];
    // A synchronous throw: the source catches it exactly like a rejection.
    source.subscribe(() => {
      throw new Error('listener text must never surface');
    });
    source.subscribe(() => {
      seen.push('after');
      return Promise.resolve();
    });
    await emitAndDrain(source, { type: 'signed-in', method: 'password' });
    expect(seen).toEqual(['after']);
    expect(warnings).toEqual([LISTENER_FAILED_WARNING]);
  });

  it('warns once about a rejecting listener, keeps delivering, and never rejects', async () => {
    const warnings: string[] = [];
    const source = new AuthEventSource((message) => {
      warnings.push(message);
    }, sourceRuntime());
    const seen: string[] = [];
    source.subscribe(() => Promise.reject(new Error('listener text must never surface')));
    source.subscribe(() => {
      seen.push('after');
      return Promise.resolve();
    });
    await emitAndDrain(source, { type: 'signed-in', method: 'password' });
    expect(seen).toEqual(['after']);
    expect(warnings).toEqual([LISTENER_FAILED_WARNING]);
  });

  it('drops the line when the warn reporting itself throws', async () => {
    const source = new AuthEventSource(() => {
      throw new Error('logger down');
    }, sourceRuntime());
    source.subscribe(() => {
      throw new Error('x');
    });
    await emitAndDrain(source, { type: 'signed-in', method: 'password' });
  });

  it('never rejects for a failing listener when no warn reporting is configured', async () => {
    const source = new AuthEventSource(undefined, sourceRuntime());
    const seen: string[] = [];
    source.subscribe(() => {
      throw new Error('listener text must never surface');
    });
    source.subscribe(() => {
      seen.push('after');
      return Promise.resolve();
    });
    await emitAndDrain(source, { type: 'signed-in', method: 'password' });
    expect(seen).toEqual(['after']);
  });

  it('does nothing at all when nobody is subscribed', async () => {
    const warnings: string[] = [];
    const source = new AuthEventSource((message) => {
      warnings.push(message);
    }, sourceRuntime());
    source.emit({ type: 'signed-in', method: 'password' });
    // Nothing was queued, so the drain has nothing to wait for either.
    await source.drain();
    expect(warnings).toEqual([]);
  });

  it('detaches the delivery: a never-settling listener times out and later events still reach the other listeners (D40)', async () => {
    vi.useFakeTimers();
    try {
      const warnings: string[] = [];
      const source = new AuthEventSource((message) => {
        warnings.push(message);
      }, sourceRuntime());
      const hungCalls: string[] = [];
      const delivered: string[] = [];
      // The first listener never settles; the second records every event.
      source.subscribe((event) => {
        hungCalls.push(event.type);
        return new Promise<void>(() => {});
      });
      source.subscribe((event) => {
        delivered.push(event.type);
        return Promise.resolve();
      });
      // The delivery starts on a microtask (the flush), parks on the hung
      // call's 5000 ms limit, and the limit fires: one timeout warn, and the
      // second listener receives the event. The second event is emitted
      // after that and reaches the second listener too.
      source.emit({ type: 'signed-in', method: 'password' });
      await flushDelivery();
      vi.runAllTimers();
      await flushDelivery();
      source.emit({ type: 'signed-out', method: 'password' });
      await flushDelivery();
      expect(delivered).toEqual(['signed-in', 'signed-out']);
      // D41: the hung listener is skipped while its first call is pending.
      expect(hungCalls).toEqual(['signed-in']);
      expect(warnings).toEqual([LISTENER_TIMED_OUT_WARNING, LISTENER_BUSY_WARNING]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('D41: a listener whose call timed out is skipped until that call settles, then receives events again', async () => {
    vi.useFakeTimers();
    try {
      const warnings: string[] = [];
      const source = new AuthEventSource((message) => {
        warnings.push(message);
      }, sourceRuntime());
      const calls: string[] = [];
      const finished: string[] = [];
      let releaseFirst: (() => void) | undefined;
      source.subscribe(async (event) => {
        calls.push(event.type);
        if (calls.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        finished.push(event.type);
      });
      source.emit({ type: 'signed-in', method: 'password' });
      await flushDelivery();
      vi.runAllTimers(); // the first call outlives its limit
      await flushDelivery();
      // Two events while the first call is still running: both skipped, ONE
      // busy warn for the run, and no second call overlaps the first.
      source.emit({ type: 'sign-in-failed', method: 'password', reason: 'invalid-credentials' });
      source.emit({ type: 'sign-in-failed', method: 'password', reason: 'invalid-credentials' });
      await flushDelivery();
      expect(calls).toEqual(['signed-in']);
      expect(warnings).toEqual([LISTENER_TIMED_OUT_WARNING, LISTENER_BUSY_WARNING]);
      // The first call settles: the listener is back, and its writes stay in
      // emission order (the sign-in finished before the sign-out).
      releaseFirst?.();
      await flushDelivery();
      source.emit({ type: 'signed-out', method: 'password' });
      await flushDelivery();
      expect(calls).toEqual(['signed-in', 'signed-out']);
      expect(finished).toEqual(['signed-in', 'signed-out']);
      expect(warnings).toEqual([LISTENER_TIMED_OUT_WARNING, LISTENER_BUSY_WARNING]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('D41: a never-settling listener holds exactly one call however many events follow', async () => {
    vi.useFakeTimers();
    try {
      const source = new AuthEventSource(() => {}, sourceRuntime());
      let inFlight = 0;
      source.subscribe(() => {
        inFlight++;
        return new Promise<void>(() => {});
      });
      source.emit({ type: 'signed-in', method: 'password' });
      await flushDelivery();
      vi.runAllTimers();
      await flushDelivery();
      for (let index = 0; index < 20; index++) {
        source.emit({ type: 'signed-in', method: 'password' });
      }
      await flushDelivery();
      vi.runAllTimers();
      await flushDelivery();
      expect(inFlight).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('D41: a busy listener that unsubscribes and comes back is still skipped until its call settles', async () => {
    vi.useFakeTimers();
    try {
      const warnings: string[] = [];
      const source = new AuthEventSource((message) => {
        warnings.push(message);
      }, sourceRuntime());
      let calls = 0;
      let releaseFirst: (() => void) | undefined;
      const listener = (): Promise<void> => {
        calls++;
        return calls === 1
          ? new Promise<void>((resolve) => {
              releaseFirst = resolve;
            })
          : Promise.resolve();
      };
      const off = source.subscribe(listener);
      source.emit({ type: 'signed-in', method: 'password' });
      await flushDelivery();
      vi.runAllTimers();
      await flushDelivery();
      off();
      source.subscribe(listener);
      source.emit({ type: 'signed-out', method: 'password' });
      await flushDelivery();
      // The first call is still running: the returning listener is skipped,
      // never given a second, overlapping call.
      expect(calls).toBe(1);
      expect(warnings).toEqual([LISTENER_TIMED_OUT_WARNING, LISTENER_BUSY_WARNING]);
      releaseFirst?.();
      await flushDelivery();
      source.emit({ type: 'signed-out', method: 'password' });
      await flushDelivery();
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('D41: a listener that unsubscribes mid-delivery is not called again while its timed-out call runs', async () => {
    vi.useFakeTimers();
    try {
      const source = new AuthEventSource(() => {}, sourceRuntime());
      let calls = 0;
      const holder: { off: (() => void) | undefined } = { off: undefined };
      const listener = (): Promise<void> => {
        calls++;
        return new Promise<void>(() => {}); // never settles
      };
      // Subscribed FIRST: on the second event it unsubscribes the listener
      // below, which that delivery has already listed.
      source.subscribe((event) => {
        if (event.type === 'signed-out') holder.off?.();
        return Promise.resolve();
      });
      holder.off = source.subscribe(listener);
      source.emit({ type: 'signed-in', method: 'password' });
      await flushDelivery();
      vi.runAllTimers(); // the listener's first call outlives its limit
      await flushDelivery();
      source.emit({ type: 'signed-out', method: 'password' });
      await flushDelivery();
      vi.runAllTimers();
      await flushDelivery();
      // The second delivery listed the listener before it left, yet it is
      // skipped: its first call is still running.
      expect(calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('D41: a later timeout after the listener recovered starts a new run that warns again', async () => {
    vi.useFakeTimers();
    try {
      const warnings: string[] = [];
      const source = new AuthEventSource((message) => {
        warnings.push(message);
      }, sourceRuntime());
      const releases: (() => void)[] = [];
      source.subscribe(
        () =>
          new Promise<void>((resolve) => {
            releases.push(resolve);
          }),
      );
      const timeoutThenSkip = async (): Promise<void> => {
        source.emit({ type: 'signed-in', method: 'password' });
        await flushDelivery();
        vi.runAllTimers(); // the call outlives its limit
        await flushDelivery();
        source.emit({ type: 'signed-out', method: 'password' }); // skipped
        await flushDelivery();
      };
      await timeoutThenSkip();
      releases.shift()?.(); // the first abandoned call settles
      await flushDelivery();
      await timeoutThenSkip();
      expect(warnings).toEqual([
        LISTENER_TIMED_OUT_WARNING,
        LISTENER_BUSY_WARNING,
        LISTENER_TIMED_OUT_WARNING,
        LISTENER_BUSY_WARNING,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('D40: events past the backlog cap are dropped with ONE warn per run, a run ending only when the backlog drains', async () => {
    // Fake timers keep the per-call limits mocked (never fired here), so the
    // only wake-ups are the gates and the drain.
    vi.useFakeTimers();
    try {
      const warnings: string[] = [];
      const source = new AuthEventSource((message) => {
        warnings.push(message);
      }, sourceRuntime());
      const delivered: string[] = [];
      // One gate per delivery, released one at a time to model a sustained
      // flood where deliveries finish while new events keep arriving.
      const gates: (() => void)[] = [];
      source.subscribe((event) => {
        delivered.push(event.type);
        return new Promise<void>((resolve) => {
          gates.push(resolve);
        });
      });
      for (let index = 0; index < MAX_PENDING_DELIVERIES; index++) {
        source.emit({ type: 'signed-in', method: 'password' });
      }
      source.emit({ type: 'signed-out', method: 'password' }); // dropped
      expect(warnings).toEqual([BACKLOG_FULL_WARNING]);
      // Sustained flood: each finished delivery lets one event in, and the
      // next event is dropped again — still the same run, no second warn.
      for (let round = 0; round < 5; round++) {
        await flushDelivery();
        gates.shift()?.();
        await flushDelivery();
        source.emit({ type: 'signed-in', method: 'password' }); // accepted
        source.emit({ type: 'signed-out', method: 'password' }); // dropped
      }
      expect(warnings).toEqual([BACKLOG_FULL_WARNING]);
      // Drain to empty: the run ends.
      for (;;) {
        await flushDelivery();
        const next = gates.shift();
        if (next === undefined) break;
        next();
      }
      await source.drain();
      expect(warnings).toEqual([BACKLOG_FULL_WARNING]);
      // A second flood is a second run: exactly two warns in total.
      for (let index = 0; index <= MAX_PENDING_DELIVERIES; index++) {
        source.emit({ type: 'signed-in', method: 'password' });
      }
      expect(warnings).toEqual([BACKLOG_FULL_WARNING, BACKLOG_FULL_WARNING]);
      expect(delivered.filter((type) => type === 'signed-out')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('A1: a flood of failed sign-ins never drops a sign-in or a sign-out', async () => {
    const warnings: string[] = [];
    const source = new AuthEventSource((message) => {
      warnings.push(message);
    }, sourceRuntime());
    const delivered: string[] = [];
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    source.subscribe(async (event) => {
      await gate;
      delivered.push(event.type);
    });
    // An unauthenticated client fills the failure class and overflows it.
    for (let index = 0; index <= MAX_PENDING_DELIVERIES; index++) {
      source.emit({ type: 'sign-in-failed', method: 'password', reason: 'invalid-credentials' });
    }
    expect(warnings).toEqual([FAILED_BACKLOG_FULL_WARNING]);
    // A real user's sign-in and sign-out still get in.
    source.emit({ type: 'signed-in', method: 'password', userId: 'alice' });
    source.emit({ type: 'signed-out', method: 'password', userId: 'alice' });
    open();
    await source.drain();
    expect(delivered.filter((type) => type === 'sign-in-failed')).toHaveLength(
      MAX_PENDING_DELIVERIES,
    );
    expect(delivered.slice(-2)).toEqual(['signed-in', 'signed-out']);
  });

  it('A1: each class warns its own run — a sign-in overflow during a failure flood is not hidden', async () => {
    const warnings: string[] = [];
    const source = new AuthEventSource((message) => {
      warnings.push(message);
    }, sourceRuntime());
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    source.subscribe(async () => {
      await gate;
    });
    for (let index = 0; index <= MAX_PENDING_DELIVERIES; index++) {
      source.emit({ type: 'sign-in-failed', method: 'password', reason: 'invalid-credentials' });
    }
    expect(warnings).toEqual([FAILED_BACKLOG_FULL_WARNING]);
    for (let index = 0; index <= MAX_PENDING_DELIVERIES; index++) {
      source.emit({ type: 'signed-in', method: 'password' });
    }
    expect(warnings).toEqual([FAILED_BACKLOG_FULL_WARNING, BACKLOG_FULL_WARNING]);
    // Neither line names an event.
    expect(warnings.join('\n')).not.toMatch(/password|invalid-credentials/);
    open();
    await source.drain();
  });

  for (const [first, second, firstLine] of [
    ['signed-in', 'sign-in-failed', 'sign-in'],
    ['sign-in-failed', 'signed-in', 'failure'],
  ] as const) {
    it(`A1: the ${firstLine} class re-arms its warn once it drains, while the other class is still pending`, async () => {
      const warnings: string[] = [];
      const source = new AuthEventSource((message) => {
        warnings.push(message);
      }, sourceRuntime());
      const gates = new Map<string, () => void>();
      const opened = new Map<string, Promise<void>>();
      for (const type of [first, second]) {
        opened.set(
          type,
          new Promise<void>((resolve) => {
            gates.set(type, resolve);
          }),
        );
      }
      const delivered: string[] = [];
      source.subscribe(async (event) => {
        await opened.get(event.type);
        delivered.push(event.type);
      });
      const emit = (type: typeof first | typeof second): void => {
        source.emit(
          type === 'sign-in-failed'
            ? { type, method: 'password', reason: 'invalid-credentials' }
            : { type, method: 'password' },
        );
      };
      const line = first === 'sign-in-failed' ? FAILED_BACKLOG_FULL_WARNING : BACKLOG_FULL_WARNING;
      // The first class overflows once, then the other class queues behind it.
      for (let index = 0; index <= MAX_PENDING_DELIVERIES; index++) emit(first);
      emit(second);
      expect(warnings).toEqual([line]);
      // Only the first class is delivered: it drains to empty while the other
      // class is still pending.
      gates.get(first)?.();
      await vi.waitFor(() => expect(delivered).toHaveLength(MAX_PENDING_DELIVERIES));
      // A second overflow of the first class is a new run: a second warn.
      for (let index = 0; index <= MAX_PENDING_DELIVERIES; index++) emit(first);
      expect(warnings).toEqual([line, line]);
      gates.get(second)?.();
      await source.drain();
    });
  }

  it('without a runtime: calls are awaited unbounded and drain returns at once (D40)', async () => {
    const source = new AuthEventSource();
    const seen: string[] = [];
    let release: (() => void) | undefined;
    source.subscribe((event) => {
      seen.push(event.type);
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    source.emit({ type: 'signed-in', method: 'password' });
    await flushDelivery();
    expect(seen).toEqual(['signed-in']);
    // drain(): without a runtime there is no bound — it returns at once
    // instead of hanging on the parked delivery.
    await source.drain();
    release?.();
  });

  it('D40: a drain that gives up with deliveries still pending warns once', async () => {
    vi.useFakeTimers();
    try {
      const warnings: string[] = [];
      const source = new AuthEventSource((message) => {
        warnings.push(message);
      }, sourceRuntime());
      source.subscribe(() => new Promise<void>(() => {})); // never settles
      source.emit({ type: 'signed-in', method: 'password' });
      await flushDelivery(); // the delivery starts and parks on its call
      const drained = source.drain().then(
        (): string => 'settled',
        (): string => 'rejected',
      );
      // The bound wins: the delivery is abandoned and one warn is logged.
      // runAllTimers fires the hung call's own limit too — its timed-out warn
      // comes first, the abandoned-drain warn second.
      vi.runAllTimers();
      await flushDelivery();
      expect(await drained).toBe('settled');
      expect(warnings).toEqual([LISTENER_TIMED_OUT_WARNING, DRAIN_TIMED_OUT_WARNING]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hands each delivery to the runtime waitUntil, tracked until it settles', async () => {
    const handed: Promise<unknown>[] = [];
    const base = createFakeRuntime();
    const runtime = Object.assign(Object.create(base) as IRuntimeServices, {
      waitUntil: (promise: Promise<unknown>): void => {
        handed.push(promise);
      },
    });
    const source = new AuthEventSource(undefined, runtime);
    const events: AuthenticationEvent[] = [];
    source.subscribe(recorder(events));
    source.emit({ type: 'signed-in', method: 'password' });
    expect(handed.length).toBe(1); // handed synchronously, with the emit
    await source.drain();
    expect(events).toHaveLength(1); // and the delivery really settled
  });

  it('a throwing waitUntil changes nothing: the delivery still runs', async () => {
    const base = createFakeRuntime();
    const runtime = Object.assign(Object.create(base) as IRuntimeServices, {
      waitUntil: (): void => {
        throw new Error('host does not support waitUntil');
      },
    });
    const source = new AuthEventSource(undefined, runtime);
    const events: AuthenticationEvent[] = [];
    source.subscribe(recorder(events));
    expect(() => source.emit({ type: 'signed-in', method: 'password' })).not.toThrow();
    await source.drain();
    expect(events).toHaveLength(1);
  });

  it('delivers two quick events in emission order even when the first listener is slow', async () => {
    const source = new AuthEventSource(undefined, sourceRuntime());
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    source.subscribe(async (event) => {
      if (order.length === 0) {
        // The FIRST delivery is slow: the second must queue behind it, not
        // overtake it — an audit trail never records a sign-out before its
        // sign-in.
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      order.push(event.type);
    });
    source.emit({ type: 'signed-in', method: 'password' });
    source.emit({ type: 'signed-out', method: 'password' });
    await new Promise((resolve) => {
      globalThis.setTimeout(resolve, 10);
    });
    expect(order).toEqual([]); // nothing ran past the slow first listener
    releaseFirst?.();
    await source.drain();
    expect(order).toEqual(['signed-in', 'signed-out']);
  });

  it('refuses a non-function listener before registering anything', async () => {
    const source = new AuthEventSource(undefined, sourceRuntime());
    expect(() => source.subscribe(undefined as never)).toThrow(TypeError);
    // The registry is untouched: a real subscription still receives events.
    const events: AuthenticationEvent[] = [];
    source.subscribe(recorder(events));
    await emitAndDrain(source, { type: 'signed-in', method: 'password' });
    expect(events).toHaveLength(1);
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

describe('AuthSessionService events (M148 D5) — the sign-in owner', () => {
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

describe('sign-in paths (M148 D5) — real kernel applications', () => {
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

  it('stop drains the source twice: onStopping and then onShutdown (M148 D40)', async () => {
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
      // flight at stop (M148 D40).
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
    const response = await jar.fetch(
      harness.app,
      '/auth/idp/callback?error=SECRET-DENIED&state=SECRET-STATE',
    );
    expect(response.status).toBe(401);
    await vi.waitFor(() =>
      expect(log.events).toEqual([
        { type: 'sign-in-failed', method: 'oauth', reason: 'provider-denied' },
      ]),
    );
    expect(JSON.stringify(log.events)).not.toContain('SECRET-DENIED');
    expect(JSON.stringify(log.events)).not.toContain('SECRET-STATE');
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

  it('a failed token exchange emits sign-in-failed/oauth/exchange-failed, never the code', async () => {
    harness = await buildSignInApp();
    const log = recordOn(harness.app);
    const jar = new CookieJar();
    const params = await followLogin(harness, jar, 'idp');
    harness.state.tokenAnswer = { status: 500, body: 'SECRET-TOKEN' };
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

  it('a userinfo failure emits sign-in-failed/oauth/profile-unavailable', async () => {
    harness = await buildSignInApp();
    const log = recordOn(harness.app);
    const jar = new CookieJar();
    const params = await followLogin(harness, jar, 'gh');
    harness.state.userinfo = { status: 500, body: 'down' };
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
    await jar.fetch(harness.app, '/auth/idp/callback?error=SECRET-DENIED&state=SECRET-STATE');
    // state-invalid: the unknown state is never carried.
    await jar.fetch(harness.app, '/auth/idp/callback?state=SECRET-STATE&code=SECRET-CODE');
    // exchange-failed: a fresh login, then a failing token endpoint.
    const first = await followLogin(harness, jar, 'idp');
    harness.state.tokenAnswer = { status: 500, body: 'SECRET-TOKEN' };
    await callback(harness, jar, { state: first.get('state') ?? '', code: 'SECRET-CODE' });
    // principal-refused: the exchange succeeds, the application refuses.
    harness.state.tokenAnswer = null;
    const second = await followLogin(harness, jar, 'idp');
    await callback(harness, jar, { state: second.get('state') ?? '', code: 'SECRET-CODE' });
    await vi.waitFor(() => expect(log.events).toHaveLength(4));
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
  const runtime = createFakeRuntime(0);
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

describe('passkey paths (M148 D5) — real ceremonies', () => {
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

describe('TOTP paths (M148 D5) — the real verifier', () => {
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
// The password refusal (M148 D5): the real AuthService over the real source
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

describe('verifyCredentials password refusals (M148 D5) — the real AuthService', () => {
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

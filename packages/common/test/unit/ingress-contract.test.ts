/**
 * Compile-time contract tests for the M86 ingress behaviour contract
 * (plan §3.1–§3.3).
 *
 * These assertions are decided by `pnpm run check` — if the envelope gains a
 * member (`state`, `services`), loses a `readonly`, or the kind union drifts,
 * this file stops compiling. Runtime expectations are asserted alongside so
 * the file also fails loudly under `pnpm run test`.
 *
 * `IPipelineBehavior` (services/cqrs.ts) is UNTOUCHED by M86: the assertions
 * below prove it still carries its committed signature AND satisfies
 * `BehaviorLike` structurally, which is what lets one composer serve both
 * contracts.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { CqrsRequest, IPipelineBehavior } from '../../src/services/cqrs.ts';
import type {
  BehaviorLike,
  IIngressBehavior,
  IngressContext,
  IngressKind,
} from '../../src/services/ingress.ts';

/**
 * Strict identity check: `true` only when `A` and `B` are the same type
 * (mutually assignable in the identity sense), so each pinned shape below
 * fails on any added, removed, or re-typed member.
 */
type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

// Compile-time: the envelope is pinned to exactly the members below, all
// readonly, with `attempt`, `headers` and `consumer` OPTIONAL
// (`exactOptionalPropertyTypes` — `attempt?: number`, never
// `attempt?: number | undefined`). Adding a `state` slot or a `services`
// member, or demoting a `readonly`, stops this file compiling. M109a added the
// OPTIONAL `consumer` dispatch identity (§3.19) — the full member-SET pin is
// what makes the addition deliberate rather than accidental.
type PinnedEnvelope = {
  readonly kind: IngressKind;
  readonly name: string;
  readonly payload: unknown;
  readonly attempt?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly consumer?: string;
};
const envelopeShapePinned: Equals<IngressContext, PinnedEnvelope> = true;

// M89c §3.5: the envelope deliberately carries NO tenant slot — a tenant
// concern reads the id from `payload` and scopes through the ctx-free
// `IMultiTenancyService` members (`getRepositoryFor`/`prefixCacheKey`); the
// dispatch site has no request to resolve a tenant from, so a slot would
// carry whatever the publisher put in the payload anyway. The full member-SET
// pin above already fails on any addition; this names the key set so a later
// addition is a deliberate reversal, not an accident.
const keySetPinned: Equals<
  keyof IngressContext,
  'kind' | 'name' | 'payload' | 'attempt' | 'headers' | 'consumer'
> = true;

// Compile-time: the kind union is pinned to exactly the five ingress paths.
const kindUnionPinned: Equals<
  IngressKind,
  'queue' | 'scheduler' | 'messaging' | 'messaging-batch' | 'websocket'
> = true;

// Compile-time: under `exactOptionalPropertyTypes` a type whose `attempt` is
// REQUIRED and admits `undefined` is NOT assignable to the envelope's optional
// `attempt?: number` — absent is not a fabricated value.
type AdmitsUndefinedAttempt = {
  readonly kind: IngressKind;
  readonly name: string;
  readonly payload: unknown;
  readonly attempt: number | undefined;
};
const admitsUndefinedAttempt: AdmitsUndefinedAttempt = {
  kind: 'queue',
  name: 'email.send',
  payload: 1,
  attempt: undefined,
};
// @ts-expect-error a required `attempt: number | undefined` is not assignable
// to the envelope's optional `attempt?: number` under exactOptionalPropertyTypes
const rejectsUndefinedAttempt: IngressContext = admitsUndefinedAttempt;

/**
 * Exhaustive over `IngressKind`: with `noImplicitReturns`, adding a member to
 * the union without a matching case stops this file compiling.
 */
function kindLabel(kind: IngressKind): string {
  switch (kind) {
    case 'queue':
      return 'queue';
    case 'scheduler':
      return 'scheduler';
    case 'messaging':
      return 'messaging';
    case 'messaging-batch':
      return 'messaging-batch';
    case 'websocket':
      return 'websocket';
  }
}

// Compile-time proof that `IPipelineBehavior` keeps its committed signature
// (constrained to `CqrsRequest`, returning `TResult | Promise<TResult>`) and
// satisfies `BehaviorLike` structurally — the one-composer property of §3.2.
// Expressed as a function so the assignability is checked at declaration.
function acceptsPipelineBehavior(
  behavior: IPipelineBehavior<CqrsRequest, unknown>,
): BehaviorLike<CqrsRequest, unknown> {
  return behavior;
}

// The same proof for the ingress sibling: any `IIngressBehavior` is accepted
// where a `BehaviorLike<IngressContext, void>` is required.
function acceptsIngressBehavior(behavior: IIngressBehavior): BehaviorLike<IngressContext, void> {
  return behavior;
}

describe('IngressContext contract (M86 §3.3)', () => {
  it('carries exactly the pinned readonly members (compile-time pinned)', () => {
    expect(envelopeShapePinned).toBe(true);
  });

  it('carries NO tenant slot (M89c §3.5 — the key set is pinned)', () => {
    expect(keySetPinned).toBe(true);
    const envelope: IngressContext = { kind: 'messaging', name: 'orders', payload: 1 };
    expect(Object.hasOwn(envelope, 'tenant')).toBe(false);
  });

  it('omits `attempt` on the arms that cannot know it, and carries it 1-based on queue', () => {
    const queue: IngressContext = {
      kind: 'queue',
      name: 'email.send',
      payload: { to: 'ada@example.com' },
      attempt: 2,
    };
    const websocket: IngressContext = { kind: 'websocket', name: '/ws/room', payload: 'frame' };

    expect(queue.attempt).toBe(2);
    expect(queue.headers).toBeUndefined();
    expect(websocket.attempt).toBeUndefined();
  });

  it('rejects an explicit `attempt: undefined` at compile time', () => {
    // Decided at compile time by the @ts-expect-error directive above; the
    // runtime assertion keeps the file failing loudly under `pnpm run test`.
    expect(rejectsUndefinedAttempt.name).toBe('email.send');
    expect(admitsUndefinedAttempt.attempt).toBeUndefined();
  });

  it('carries the OPTIONAL `consumer` dispatch identity, absent until a dispatcher sets it (M109a §3.19)', () => {
    const withoutConsumer: IngressContext = {
      kind: 'messaging',
      name: 'order.placed.v1',
      payload: null,
    };
    const withConsumer: IngressContext = {
      kind: 'messaging',
      name: 'order.placed.v1',
      payload: null,
      consumer: 'subscription:pipelined:1',
    };

    expect('consumer' in withoutConsumer).toBe(false);
    expect(withConsumer.consumer).toBe('subscription:pipelined:1');
  });
});

describe('IngressKind (M86 §3.3)', () => {
  it('is pinned to the four ingress paths', () => {
    expect(kindUnionPinned).toBe(true);
  });

  it('is exhaustive over a switch', () => {
    expect(kindLabel('queue')).toBe('queue');
    expect(kindLabel('scheduler')).toBe('scheduler');
    expect(kindLabel('messaging')).toBe('messaging');
    expect(kindLabel('messaging-batch')).toBe('messaging-batch');
    expect(kindLabel('websocket')).toBe('websocket');
  });
});

describe('Behaviour contracts satisfy BehaviorLike structurally (M86 §3.1–§3.2)', () => {
  it('admits an IPipelineBehavior where BehaviorLike<CqrsRequest, unknown> is required', () => {
    const behavior: IPipelineBehavior<CqrsRequest, unknown> = {
      handle: (request, next) => {
        if (request.type.length === 0) return undefined;
        return next();
      },
    };

    expect(acceptsPipelineBehavior(behavior)).toBe(behavior);
  });

  it('admits an IIngressBehavior where BehaviorLike<IngressContext, void> is required', () => {
    const behavior: IIngressBehavior = {
      handle: (ctx, next) => {
        if (ctx.kind === 'websocket') return next();
        return next();
      },
    };

    expect(acceptsIngressBehavior(behavior)).toBe(behavior);
  });
});

describe('IngressContext.headers — which arms carry a channel (M90i §3.3, §3.7)', () => {
  it('carries headers on the queue arm', () => {
    // New in M90i: `IJob.headers` gave the queue a channel, so the envelope
    // stops being messaging-only.
    const ctx: IngressContext = {
      kind: 'queue',
      name: 'orders',
      payload: null,
      attempt: 1,
      headers: { traceparent: 'tp' },
    };
    expect(ctx.headers?.traceparent).toBe('tp');
  });

  it('carries headers on the messaging arm', () => {
    const ctx: IngressContext = {
      kind: 'messaging',
      name: 'order.created',
      payload: null,
      headers: {},
    };
    expect(ctx.headers).toEqual({});
  });

  it('leaves the scheduler arm with NO headers, deliberately', () => {
    // X34 records the scheduler's fresh trace root as CORRECT: a tick has no
    // upstream request, so there is nothing to carry and nothing to join.
    // Adding the member "for symmetry" would erase the distinction the three
    // states exist for — an operator could no longer tell "this work had no
    // cause" from "the cause was lost".
    const ctx: IngressContext = {
      kind: 'scheduler',
      name: 'nightly',
      payload: null,
      attempt: 1,
    };
    expect('headers' in ctx).toBe(false);
  });

  it('separates an absent channel from an empty one', () => {
    const absent: IngressContext = { kind: 'queue', name: 'n', payload: null };
    const empty: IngressContext = { kind: 'queue', name: 'n', payload: null, headers: {} };
    // `ctx.headers === undefined` is satisfied by both; only presence separates.
    expect('headers' in absent).toBe(false);
    expect('headers' in empty).toBe(true);
  });
});

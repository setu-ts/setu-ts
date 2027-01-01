/**
 * The shared retry-delay schedule: `retryDelayFor`'s zero-delay
 * guard, growth, cap-before-jitter order, jitter defaults and the
 * injected-random draws, plus `fullJitterDelay`'s moved bounds. Table-driven
 * with fixed draws (0, 0.5, 0.999) so every expected value is exact.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { RetryPolicy } from '../../src/index.ts';
import { fullJitterDelay } from '../../src/reconnect/reconnect-supervisor.ts';
import { retryDelayFor } from '../../src/services/retry-delay.ts';

const TIMER_MAX = 2_147_483_647;

interface Row {
  readonly name: string;
  readonly policy: RetryPolicy;
  readonly attempt: number;
  readonly random: () => number;
  readonly expected: number;
}

const rows: readonly Row[] = [
  // The zero-delay guard runs FIRST: `0 * 2 ** 1024` is NaN.
  {
    name: 'zero delay stays zero on the first attempt',
    policy: { limit: 3, delayMs: 0, backoff: 'exponential' },
    attempt: 1,
    random: () => 0.999,
    expected: 0,
  },
  {
    name: 'zero delay stays zero past 2^1024 (re-audit O-2)',
    policy: { limit: 2000, delayMs: 0, backoff: 'exponential' },
    attempt: 1025,
    random: () => 0.999,
    expected: 0,
  },
  // Fixed backoff: constant, and jitterless by default.
  {
    name: 'fixed is constant on attempt 1',
    policy: { limit: 3, delayMs: 100, backoff: 'fixed' },
    attempt: 1,
    random: () => 0,
    expected: 100,
  },
  {
    name: 'fixed is constant on a large attempt',
    policy: { limit: 3, delayMs: 100, backoff: 'fixed' },
    attempt: 40,
    random: () => 0.999,
    expected: 100,
  },
  // Exponential: full jitter by default, drawn from [0, base].
  {
    name: 'exponential attempt 1 draws 0 at random 0',
    policy: { limit: 3, delayMs: 100, backoff: 'exponential' },
    attempt: 1,
    random: () => 0,
    expected: 0,
  },
  {
    name: 'exponential attempt 1 draws half at random 0.5',
    policy: { limit: 3, delayMs: 100, backoff: 'exponential' },
    attempt: 1,
    random: () => 0.5,
    expected: 50,
  },
  {
    name: 'exponential attempt 1 draws the ceiling at random 0.999',
    policy: { limit: 3, delayMs: 100, backoff: 'exponential' },
    attempt: 1,
    random: () => 0.999,
    expected: 100,
  },
  {
    name: 'exponential attempt 3 (base 400) draws half',
    policy: { limit: 4, delayMs: 100, backoff: 'exponential' },
    attempt: 3,
    random: () => 0.5,
    expected: 200,
  },
  {
    name: 'exponential caps at the timer maximum on a large attempt',
    policy: { limit: 50, delayMs: 100, backoff: 'exponential' },
    attempt: 40,
    random: () => 0.5,
    expected: 1_073_741_824,
  },
  {
    name: 'exponential caps at the timer maximum at random 0.999',
    policy: { limit: 50, delayMs: 100, backoff: 'exponential' },
    attempt: 40,
    random: () => 0.999,
    expected: 2_145_336_164,
  },
  // Explicit jitter.
  {
    name: "jitter 'none' returns the exponential base exactly",
    policy: { limit: 4, delayMs: 100, backoff: 'exponential', jitter: 'none' },
    attempt: 3,
    random: () => 0.5,
    expected: 400,
  },
  {
    name: "jitter 'none' caps a large exponential attempt",
    policy: { limit: 50, delayMs: 100, backoff: 'exponential', jitter: 'none' },
    attempt: 40,
    random: () => 0.5,
    expected: TIMER_MAX,
  },
  {
    name: "fixed with jitter 'full' draws from [0, delay] at random 0",
    policy: { limit: 3, delayMs: 100, backoff: 'fixed', jitter: 'full' },
    attempt: 1,
    random: () => 0,
    expected: 0,
  },
  {
    name: "fixed with jitter 'full' draws from [0, delay] at random 0.5",
    policy: { limit: 3, delayMs: 100, backoff: 'fixed', jitter: 'full' },
    attempt: 1,
    random: () => 0.5,
    expected: 50,
  },
  {
    name: "fixed with jitter 'full' draws from [0, delay] at random 0.999",
    policy: { limit: 3, delayMs: 100, backoff: 'fixed', jitter: 'full' },
    attempt: 1,
    random: () => 0.999,
    expected: 100,
  },
  {
    name: "fixed with jitter 'full' does not grow with the attempt",
    policy: { limit: 3, delayMs: 100, backoff: 'fixed', jitter: 'full' },
    attempt: 10,
    random: () => 0.5,
    expected: 50,
  },
  // maxDelayMs caps BEFORE the jitter draws, for both backoffs.
  {
    name: 'maxDelayMs caps an exponential schedule (jitter none)',
    policy: { limit: 4, delayMs: 1000, backoff: 'exponential', maxDelayMs: 1500, jitter: 'none' },
    attempt: 3,
    random: () => 0.5,
    expected: 1500,
  },
  {
    name: 'maxDelayMs caps before a full-jitter draw',
    policy: { limit: 4, delayMs: 1000, backoff: 'exponential', maxDelayMs: 1500 },
    attempt: 3,
    random: () => 0.5,
    expected: 750,
  },
  {
    name: 'maxDelayMs caps a fixed delay too',
    policy: { limit: 3, delayMs: 1000, backoff: 'fixed', maxDelayMs: 100, jitter: 'none' },
    attempt: 1,
    random: () => 0.999,
    expected: 100,
  },
  {
    name: 'maxDelayMs caps before a fixed full-jitter draw',
    policy: { limit: 3, delayMs: 1000, backoff: 'fixed', maxDelayMs: 100, jitter: 'full' },
    attempt: 1,
    random: () => 0.999,
    expected: 100,
  },
  {
    name: 'maxDelayMs caps below the initial delay for exponential',
    policy: { limit: 3, delayMs: 1000, backoff: 'exponential', maxDelayMs: 100 },
    attempt: 1,
    random: () => 0.999,
    expected: 100,
  },
  {
    name: 'maxDelayMs 0 collapses every wait to zero',
    policy: { limit: 5, delayMs: 1000, backoff: 'exponential', maxDelayMs: 0, jitter: 'none' },
    attempt: 5,
    random: () => 0.5,
    expected: 0,
  },
  {
    // A fractional cap: the draw spans whole milliseconds up to floor(cap), so
    // a high draw cannot round past 1.5 to 2.
    name: 'full jitter stays at or below a fractional maxDelayMs',
    policy: { limit: 3, delayMs: 100, backoff: 'exponential', maxDelayMs: 1.5 },
    attempt: 1,
    random: () => 0.99,
    expected: 1,
  },
  {
    name: 'the largest legal maxDelayMs is honoured',
    policy: { limit: 3, delayMs: 1000, backoff: 'fixed', maxDelayMs: TIMER_MAX, jitter: 'none' },
    attempt: 2,
    random: () => 0.5,
    expected: 1000,
  },
];

describe('retryDelayFor', () => {
  for (const row of rows) {
    it(row.name, () => {
      expect(retryDelayFor(row.policy, row.attempt, row.random)).toBe(row.expected);
    });
  }

  it('draws within the capped base through the default Math.random', () => {
    const policy: RetryPolicy = { limit: 6, delayMs: 100, backoff: 'exponential' };
    for (let attempt = 1; attempt <= 5; attempt++) {
      const delay = retryDelayFor(policy, attempt);
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThanOrEqual(Math.min(100 * 2 ** (attempt - 1), TIMER_MAX));
    }
  });

  it('reads a policy without an explicit backoff as fixed', () => {
    // A merged policy can omit `backoff` when no plugin default is configured;
    // an absent backoff behaves like 'fixed' (constant, jitterless by default).
    expect(retryDelayFor({ delayMs: 100, maxDelayMs: TIMER_MAX }, 10, () => 0.999)).toBe(100);
  });
});

describe('fullJitterDelay', () => {
  it('draws floor(random * (ceiling + 1)) through the injected random', () => {
    expect(fullJitterDelay(2, 100, 1000, () => 0)).toBe(0);
    expect(fullJitterDelay(2, 100, 1000, () => 0.5)).toBe(200);
    expect(fullJitterDelay(2, 100, 1000, () => 0.999)).toBe(400);
    expect(fullJitterDelay(0, 500, 30_000, () => 0.5)).toBe(250);
  });

  it('stays within [0, ceiling] through the default Math.random', () => {
    for (let attempt = 0; attempt < 6; attempt++) {
      const ceiling = Math.min(30_000, 500 * 2 ** attempt);
      for (let i = 0; i < 50; i++) {
        const delay = fullJitterDelay(attempt, 500, 30_000);
        expect(delay).toBeGreaterThanOrEqual(0);
        expect(delay).toBeLessThanOrEqual(ceiling);
      }
    }
  });
});

it.each([
  ['delay', 'delayMs'],
  ['maxDelay', 'maxDelayMs'],
])('refuses the old retry key %s even when the new option is set', (oldName, newName) => {
  expect(() => retryDelayFor({ delayMs: 1, [oldName]: undefined }, 1)).toThrow(
    new RegExp(`${oldName}.*${newName}`),
  );
});

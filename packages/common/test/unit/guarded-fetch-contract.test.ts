/**
 * The `GuardedFetch` contract: a value of the type is a drop-in for any
 * `fetch` seam, checked at COMPILE time against the SDK client's seam shape
 * (plan M151 §3.1, §4). Type-only — there is no guarded fetch in `common`,
 * only the contract the runtime implements.
 *
 * @module
 */
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { GuardedFetch, GuardedFetchOptions, IRuntimeServices } from '../../src/index.ts';

/** The SDK client's injectable fetch seam (`packages/sdk` ClientOptions.fetch). */
type SdkFetch = (input: RequestInfo, init?: RequestInit) => Promise<Response>;

describe('GuardedFetch contract', () => {
  it('is assignable to the SDK client fetch seam shape', () => {
    const guarded: GuardedFetch = (input, init) => {
      expectTypeOf(input).toExtend<string | URL | Request>();
      return Promise.resolve(new Response(null, init?.signal ? { status: 200 } : {}));
    };
    expectTypeOf<GuardedFetch>().toExtend<SdkFetch>();
    // The assignment itself is the assertion: it fails the build if the
    // guarded shape ever stops fitting a fetch seam.
    const asSdkFetch: SdkFetch = guarded;
    expect(asSdkFetch).toBe(guarded);
  });

  it('is an optional member of the runtime services, created with the options type', () => {
    // Compile-time: an implementor may omit the member, and a caller must
    // read it as possibly absent — the same contract as `createDnsResolver?`.
    expectTypeOf<IRuntimeServices['createGuardedFetch']>().toExtend<
      ((options?: GuardedFetchOptions) => GuardedFetch) | undefined
    >();
  });
});

/**
 * `cspNonceOf` and `markPerVisitorResponse`.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';

import type { CspNonceSlot, IRequestContext } from '../../src/index.ts';
import {
  CSP_NONCE_STATE_KEY,
  cspNonceOf,
  markPerVisitorResponse,
  PER_VISITOR_RESPONSE_STATE_KEY,
  PRIVATE_NO_STORE,
} from '../../src/index.ts';

function makeCtx(): { ctx: IRequestContext; headers: Map<string, string> } {
  const headers = new Map<string, string>();
  const state = new Map<string, unknown>();
  const response = {
    header(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
      return response;
    },
  };
  return { ctx: { state, response } as unknown as IRequestContext, headers };
}

describe('cspNonceOf', () => {
  it('should answer undefined and mark nothing when no nonce is published', () => {
    const { ctx, headers } = makeCtx();
    expect(cspNonceOf(ctx)).toBeUndefined();
    expect(ctx.state.has(PER_VISITOR_RESPONSE_STATE_KEY)).toBe(false);
    expect(headers.size).toBe(0);
  });

  it('should answer the nonce, record the read and mark the response per-visitor', () => {
    const { ctx, headers } = makeCtx();
    const slot: CspNonceSlot = { value: 'abc', read: false };
    ctx.state.set(CSP_NONCE_STATE_KEY, slot);
    expect(cspNonceOf(ctx)).toBe('abc');
    expect(slot.read).toBe(true);
    expect(ctx.state.get(PER_VISITOR_RESPONSE_STATE_KEY)).toBe(true);
    expect(headers.get('cache-control')).toBe('private, no-store');
  });
});

describe('markPerVisitorResponse', () => {
  it('should set the state mark and Cache-Control: private, no-store', () => {
    const { ctx, headers } = makeCtx();
    markPerVisitorResponse(ctx);
    expect(PRIVATE_NO_STORE).toBe('private, no-store');
    expect(ctx.state.get(PER_VISITOR_RESPONSE_STATE_KEY)).toBe(true);
    expect(headers.get('cache-control')).toBe(PRIVATE_NO_STORE);
  });
});

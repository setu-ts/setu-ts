/**
 * How the transport calls of one attempt ended.
 *
 * Internal; not exported from `src/index.ts`.
 *
 * @module
 * @since 0.15.0
 */

import { isConnectFailure } from './call-outcome.ts';

/**
 * Watches every transport call one attempt makes: an interceptor may make none,
 * several, or one that it does not wait for. Only when none of them got a
 * connection is it known that no server saw the request.
 *
 * @since 0.15.0
 */
export class TransportCalls {
  #pending = 0;
  #connected = false;
  readonly #failures = new Set<unknown>();

  /** Whether the attempt called the transport at all. */
  get reached(): boolean {
    return this.#pending > 0 || this.#connected || this.#failures.size > 0;
  }

  /**
   * Runs one transport call and records how it ended.
   *
   * @typeParam T - What the call resolves with
   * @param call - Starts the call
   * @returns The call's own result or rejection, unchanged
   */
  async watch<T>(call: () => Promise<T>): Promise<T> {
    this.#pending++;
    try {
      const result = await call();
      this.#connected = true;
      return result;
    } catch (error) {
      if (isConnectFailure(error)) this.#failures.add(error);
      else this.#connected = true;
      throw error;
    } finally {
      this.#pending--;
    }
  }

  /**
   * Whether `error` ended an attempt that reached no server: every transport
   * call failed to connect, none is still running, and `error` is one of
   * theirs. An interceptor's own error never qualifies, whatever its cause.
   *
   * @param error - What the attempt rejected with
   * @returns `true` when the request was certainly not sent
   */
  neverConnected(error: unknown): boolean {
    return this.#pending === 0 && !this.#connected && this.#failures.has(error);
  }
}

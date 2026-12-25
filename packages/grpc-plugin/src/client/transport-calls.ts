/**
 * How the transport calls of one attempt ended.
 *
 * Internal; not exported from `src/index.ts`.
 *
 * @module
 * @since 0.15.0
 */

/**
 * Watches every transport call one attempt makes: an interceptor may make none,
 * several, or one that it does not wait for. The attempt can be sent again only
 * when no server processed any of them.
 *
 * @since 0.15.0
 */
export class TransportCalls {
  readonly #isUnprocessed: (error: unknown) => boolean;
  #pending = 0;
  #processed = false;
  #sealed: { readonly reason: unknown } | undefined;
  readonly #errors = new Set<unknown>();

  /**
   * @param isUnprocessed - Whether a transport call's error proves that no
   * server processed it: no connection was made, or the server refused it first
   */
  constructor(isUnprocessed: (error: unknown) => boolean) {
    this.#isUnprocessed = isUnprocessed;
  }

  /** Whether the attempt called the transport at all. */
  get reached(): boolean {
    return this.#pending > 0 || this.#processed || this.#errors.size > 0;
  }

  /**
   * Runs one transport call and records how it ended.
   *
   * A call whose signal is aborted rejects with the abort's reason, which can
   * be the refusal of another call. That says nothing about the call itself, so
   * it counts as one that a server may have processed.
   *
   * @typeParam T - What the call resolves with
   * @param call - Starts the call
   * @param signal - The signal the call was given
   * @returns The call's own result or rejection, unchanged
   * @throws The reason given to {@linkcode TransportCalls.seal}, once sealed
   */
  async watch<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.#sealed !== undefined) throw this.#sealed.reason;
    this.#pending++;
    try {
      const result = await call();
      this.#processed = true;
      return result;
    } catch (error) {
      this.#errors.add(error);
      if (signal?.aborted || !this.#isUnprocessed(error)) this.#processed = true;
      throw error;
    } finally {
      this.#pending--;
    }
  }

  /**
   * Whether a transport call of the attempt rejected with `error` itself. An
   * error an interceptor made is not one, whatever its cause, unless it aborted
   * a transport call with that error.
   *
   * @param error - What the attempt rejected with
   * @returns `true` when the error is a transport call's
   */
  raised(error: unknown): boolean {
    return this.#errors.has(error);
  }

  /**
   * Whether `error` ended an attempt that no server processed: every transport
   * call has ended, each one unprocessed, and `error` is one of theirs.
   *
   * @param error - What the attempt rejected with
   * @returns `true` when the attempt is safe to send again
   */
  unprocessed(error: unknown): boolean {
    return this.#pending === 0 && !this.#processed && this.#errors.has(error);
  }

  /**
   * Refuses every later call of the attempt, for an attempt that is sent again:
   * one an interceptor starts late, from a timer for example, would run beside
   * the new attempt.
   *
   * @param reason - What a later call rejects with
   */
  seal(reason: unknown): void {
    this.#sealed = { reason };
  }
}

/**
 * Lifecycle manager — registers and executes lifecycle hooks in the correct
 * ordering. Stopping, shutdown and close hooks run in reverse (LIFO).
 *
 * @module
 */
import type { IRequestContext } from '@setu-ts/common';
import type { ILifecycleApi } from '@setu-ts/common';
import { optionChecks } from '@setu-ts/common';

import { monotonicElapsed } from '../diagnostics/projection.ts';

const checks = optionChecks('kernel');

type VoidHook = () => void | Promise<void>;
type RequestHook = (ctx: IRequestContext) => void | Promise<void>;
type ErrorHook = (error: Error, ctx: IRequestContext) => void | Promise<void>;
type ShutdownPhase = 'stopping' | 'shutdown' | 'close';
type ShutdownHookRunner = (phase: ShutdownPhase, hook: VoidHook) => void | Promise<void>;

/**
 * The lifecycle phases the manager itself drains, named exactly as the
 * diagnostics stage vocabulary spells them. The request-scoped hooks
 * (`onRequest`/`onResponse`/`onError`) are invoked by the application and
 * observed there.
 *
 * @since 0.8.0
 */
export type LifecycleHookPhase =
  'register-hook' | 'init' | 'bootstrap' | 'stopping' | 'shutdown' | 'close';

/**
 * One hook invocation observed with its fixed phase plus execution ordinal —
 * ownership is NEVER inferred, because the manager does not record it.
 *
 * @since 0.8.0
 */
export interface LifecycleHookObservation {
  /** The lifecycle phase being drained. */
  readonly phase: LifecycleHookPhase;
  /**
   * 1-based EXECUTION order within the phase: the first hook run is `1`. In
   * the LIFO phases (`stopping`, `shutdown`, `close`) that first hook is the one
   * registered last, so the ordinal counts runs, not registrations.
   */
  readonly ordinal: number;
  /** Whether the hook threw (the error itself is never retained). */
  readonly failed: boolean;
  /** Monotonic start offset, or `null` when no runtime clock is available. */
  readonly startedAtMs: number | null;
  /** Inclusive monotonic elapsed ms, or `null`. */
  readonly durationMs: number | null;
}

/**
 * The diagnostics observer the application passes to instrument hook
 * execution. Observation never changes hook ordering, aggregation, or
 * propagation semantics.
 *
 * @since 0.8.0
 */
export interface LifecycleObserver {
  /** Monotonic clock; returns `null` when no runtime clock is available. */
  readonly clock: () => number | null;
  /** Called once per executed hook, in execution order. */
  readonly onHook: (observation: LifecycleHookObservation) => void;
}

/**
 * Default implementation of {@linkcode ILifecycleApi}. Stores hook arrays
 * and exposes execution methods for each lifecycle phase.
 */
export class LifecycleManager implements ILifecycleApi {
  readonly #register: VoidHook[] = [];
  /** Count of onRegister hooks already drained by {@linkcode runRegister}. */
  #registerCursor = 0;
  readonly #init: VoidHook[] = [];
  readonly #bootstrap: VoidHook[] = [];
  readonly #request: RequestHook[] = [];
  readonly #response: RequestHook[] = [];
  readonly #error: ErrorHook[] = [];
  readonly #stopping: VoidHook[] = [];
  readonly #shutdown: VoidHook[] = [];
  readonly #close: VoidHook[] = [];
  #observer: LifecycleObserver | undefined;
  /** Set once a start was cancelled: late close hooks go here, other registrations are dropped. */
  #lateClose: ((fn: VoidHook) => void) | undefined;
  /** Set once the close phase began: a later close hook can no longer join it. */
  #closeStarted = false;

  /**
   * Clears the close phase of an earlier, failed start. Otherwise a close hook
   * registered while the next start is cancelled would run on its own, and
   * `stop()` would not wait for it.
   *
   * @since 0.15.0
   */
  beginStart(): void {
    this.#closeStarted = false;
  }

  /**
   * Installs the diagnostics observer for hook invocations. Pass `undefined`
   * to detach (teardown).
   *
   * @param observer - The observer, or `undefined`
   * @since 0.8.0
   */
  setLifecycleObserver(observer: LifecycleObserver | undefined): void {
    this.#observer = observer;
  }

  /**
   * Switches the manager into its post-cancellation mode, after `stop()`
   * cancelled a `start()` whose plugin work may still be running. A close hook
   * registered after the close phase began is handed to `runLateClose` at once,
   * so a resource that work connects late is still released; an earlier one
   * joins the phase. Every other registration is ignored.
   *
   * @param runLateClose - Runs one late close hook
   */
  cancelRegistrations(runLateClose: (fn: VoidHook) => void): void {
    this.#lateClose = runLateClose;
  }

  /** Binds shutdown hook registration to the plugin's hook runner. */
  forPlugin(run: ShutdownHookRunner): ILifecycleApi {
    return {
      onRegister: this.onRegister.bind(this),
      onInit: this.onInit.bind(this),
      onBootstrap: this.onBootstrap.bind(this),
      onRequest: this.onRequest.bind(this),
      onResponse: this.onResponse.bind(this),
      onError: this.onError.bind(this),
      onStopping: (fn) => this.onStopping(fn, run),
      onShutdown: (fn) => this.onShutdown(fn, run),
      onClose: (fn) => this.onClose(fn, run),
    };
  }

  onRegister(fn: () => void | Promise<void>): void {
    checks.required.func('onRegister', fn);
    if (this.#lateClose !== undefined) return;
    this.#register.push(fn);
  }

  onInit(fn: () => void | Promise<void>): void {
    checks.required.func('onInit', fn);
    if (this.#lateClose !== undefined) return;
    this.#init.push(fn);
  }

  onBootstrap(fn: () => void | Promise<void>): void {
    checks.required.func('onBootstrap', fn);
    if (this.#lateClose !== undefined) return;
    this.#bootstrap.push(fn);
  }

  onRequest(fn: (ctx: IRequestContext) => void | Promise<void>): void {
    checks.required.func('onRequest', fn);
    if (this.#lateClose !== undefined) return;
    this.#request.push(fn);
  }

  onResponse(fn: (ctx: IRequestContext) => void | Promise<void>): void {
    checks.required.func('onResponse', fn);
    if (this.#lateClose !== undefined) return;
    this.#response.push(fn);
  }

  onError(fn: (error: Error, ctx: IRequestContext) => void | Promise<void>): void {
    checks.required.func('onError', fn);
    if (this.#lateClose !== undefined) return;
    this.#error.push(fn);
  }

  onStopping(fn: VoidHook, run?: ShutdownHookRunner): void {
    checks.required.func('onStopping', fn);
    if (this.#lateClose !== undefined) return;
    this.#stopping.push(run === undefined ? fn : () => run('stopping', fn));
  }

  onShutdown(fn: VoidHook, run?: ShutdownHookRunner): void {
    checks.required.func('onShutdown', fn);
    if (this.#lateClose !== undefined) return;
    this.#shutdown.push(run === undefined ? fn : () => run('shutdown', fn));
  }

  onClose(fn: VoidHook, run?: ShutdownHookRunner): void {
    checks.required.func('onClose', fn);
    const hook = run === undefined ? fn : (): void | Promise<void> => run('close', fn);
    if (this.#lateClose !== undefined && this.#closeStarted) {
      this.#lateClose(hook);
      return;
    }
    this.#close.push(hook);
  }

  /**
   * Runs onRegister hooks added since the previous call, in registration
   * order. The kernel invokes this immediately after each plugin's
   * `register()` returns, so a plugin's onRegister hooks run "during the
   * owning plugin's registration" (per {@linkcode ILifecycleApi.onRegister})
   * — after that plugin and before the next one. A cursor tracks how many
   * hooks have already run so each plugin only fires the hooks it added; a
   * hook that registers a further onRegister hook drains it in the same pass.
   */
  async runRegister(): Promise<void> {
    while (this.#registerCursor < this.#register.length) {
      // A cancelled start runs no further startup hook: its close hooks have run.
      if (this.#lateClose !== undefined) return;
      const fn = this.#register[this.#registerCursor]!;
      this.#registerCursor++;
      await this.#runObserved('register-hook', this.#registerCursor, fn);
    }
  }

  /** Runs all onInit hooks in registration order. */
  async runInit(): Promise<void> {
    let ordinal = 0;
    for (const fn of this.#init) {
      if (this.#lateClose !== undefined) return;
      ordinal++;
      await this.#runObserved('init', ordinal, fn);
    }
  }

  /** Runs all onBootstrap hooks in registration order. */
  async runBootstrap(): Promise<void> {
    let ordinal = 0;
    for (const fn of this.#bootstrap) {
      if (this.#lateClose !== undefined) return;
      ordinal++;
      await this.#runObserved('bootstrap', ordinal, fn);
    }
  }

  /**
   * Whether any onStopping hook is registered.
   *
   * `Application` checks this rather than awaiting unconditionally: awaiting
   * an already-resolved promise still defers the rest of `stop()` by a
   * microtask, which would move when `#stopping` flips and change the answer a
   * request arriving in that same tick gets. Branching keeps the new phase
   * genuinely zero-width for an application that registers no hook.
   */
  hasStopping(): boolean {
    return this.#stopping.length > 0;
  }

  /**
   * Runs every stopping hook in reverse registration order (LIFO), before the
   * application starts refusing requests, then reports any failures.
   *
   * @throws {AggregateError} When more than one hook rejected
   */
  async runStopping(): Promise<void> {
    await this.#runHooks('stopping', this.#stopping);
  }

  /**
   * Runs every shutdown hook in reverse registration order (LIFO cleanup),
   * then reports any failures.
   *
   * @throws {AggregateError} When more than one hook rejected
   */
  async runShutdown(): Promise<void> {
    await this.#runHooks('shutdown', this.#shutdown);
  }

  /**
   * Runs every close hook in reverse registration order (LIFO).
   * Reports failures after all hooks run, preserving a single failure as itself.
   *
   * @throws {AggregateError} When more than one hook rejected
   */
  async runClose(): Promise<void> {
    this.#closeStarted = true;
    await this.#runHooks('close', this.#close);
  }

  /** Runs every hook in its phase order and reports all failures after the phase drains. */
  async #runHooks(phase: ShutdownPhase, hooks: readonly VoidHook[]): Promise<void> {
    const errors: unknown[] = [];
    // Snapshot the hooks so registrations during the phase cannot extend it.
    const order = [...hooks].reverse();
    for (let ordinal = 0; ordinal < order.length; ordinal++) {
      try {
        await this.#runObserved(phase, ordinal + 1, order[ordinal]!);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, `One or more ${phase} hooks failed.`);
    }
  }

  /**
   * Returns the request hooks list for the application to invoke during
   * request processing.
   */
  getRequestHooks(): readonly RequestHook[] {
    return this.#request;
  }

  /**
   * Returns the response hooks list for the application to invoke after
   * the response is produced.
   */
  getResponseHooks(): readonly RequestHook[] {
    return this.#response;
  }

  /**
   * Returns the error hooks list for the application to invoke when an
   * error escapes middleware or a handler.
   */
  getErrorHooks(): readonly ErrorHook[] {
    return this.#error;
  }

  /**
   * Runs one hook, observing its completion when an observer is installed.
   * With no observer this is a bare `await fn()` — zero added work. A
   * throwing hook is recorded as `failed` (never with the error itself) and
   * re-thrown with its identity intact, so ordering, aggregation, and
   * propagation semantics are unchanged.
   */
  async #runObserved(phase: LifecycleHookPhase, ordinal: number, fn: VoidHook): Promise<void> {
    const observer = this.#observer;
    if (observer === undefined) {
      await fn();
      return;
    }
    const startedAtMs = observer.clock();
    let failed = false;
    try {
      await fn();
    } catch (error) {
      failed = true;
      observer.onHook({
        phase,
        ordinal,
        failed,
        startedAtMs,
        durationMs: monotonicElapsed(observer.clock, startedAtMs),
      });
      throw error;
    }
    observer.onHook({
      phase,
      ordinal,
      failed,
      startedAtMs,
      durationMs: monotonicElapsed(observer.clock, startedAtMs),
    });
  }
}

/**
 * Middleware pipeline — ordered execution with priority
 * bands, short-circuiting, and double-next protection.
 *
 * @module
 */
import type {
  IMiddlewareApi,
  IRequestContext,
  MiddlewareFunction,
  MiddlewareOptions,
} from '@setu-ts/common';
import { optionChecks } from '@setu-ts/common';

import { executeChain } from './execute-chain.ts';
import type { LostErrorReporter } from './execute-chain.ts';
import type { ChainObserver } from './execute-chain.ts';

const checks = optionChecks('kernel');

interface MiddlewareEntry {
  fn: MiddlewareFunction;
  priority: number;
  name: string;
  index: number;
}

const DEFAULT_PRIORITY = 500;

/**
 * One compiled global middleware stage, projected for diagnostics: the
 * declared name, its priority, and its execution position in the stable
 * priority sort.
 *
 * @since 0.8.0
 */
export interface MiddlewareStageDescriptor {
  /** The name passed through `MiddlewareOptions`, or the generated placeholder. */
  readonly name: string;
  /** The stage's execution priority. */
  readonly priority: number;
  /** 1-based execution position in the compiled chain. */
  readonly position: number;
}

/**
 * Middleware pipeline: collect middleware with priorities, compile into a
 * sorted chain, then execute with classic next()-chaining semantics.
 */
export class MiddlewarePipeline implements IMiddlewareApi {
  readonly #entries: MiddlewareEntry[] = [];
  #compiled: MiddlewareFunction[] | null = null;
  /** Diagnostic names, positionally matching {@linkcode MiddlewarePipeline.compile}'s output. */
  #compiledNames: string[] | null = null;
  /** Compiled stage descriptors, positionally matching the chain (diagnostics seam). */
  #compiledDescriptors: MiddlewareStageDescriptor[] | null = null;

  /**
   * Adds middleware to the global pipeline.
   *
   * @param middleware - The middleware function
   * @param options - A finite `priority` (any sign, fractions allowed) and a
   *   diagnostic `name`
   * @throws {TypeError} When the middleware is not a function, or `priority`
   *   or `name` has the wrong type
   * @throws {RangeError} When `priority` is not a finite number
   */
  add(middleware: MiddlewareFunction, options?: MiddlewareOptions): void {
    if (this.#compiled !== null) {
      throw new Error('Cannot add middleware after the pipeline has been compiled.');
    }
    const fn = checks.required.func('middleware', middleware);
    checks.object('options', options);
    const priority = checks.number('priority', options?.priority) ?? DEFAULT_PRIORITY;
    const name = checks.text('name', options?.name);
    this.#entries.push({
      fn,
      priority,
      name: name ?? `<anonymous-${this.#entries.length}>`,
      index: this.#entries.length,
    });
  }

  /**
   * Sorts middleware stably by (priority, insertion order) and freezes the
   * chain. After calling, no further middleware may be added.
   */
  compile(): readonly MiddlewareFunction[] {
    if (this.#compiled !== null) {
      return this.#compiled;
    }
    const sorted = [...this.#entries].sort((a, b) => a.priority - b.priority || a.index - b.index);
    this.#compiled = sorted.map((entry) => entry.fn);
    this.#compiledNames = sorted.map((entry) => entry.name);
    this.#compiledDescriptors = sorted.map((entry, position) => ({
      name: entry.name,
      priority: entry.priority,
      position: position + 1,
    }));
    return this.#compiled;
  }

  /**
   * Diagnostic names of the compiled chain, in execution order.
   *
   * Each entry is the `name` passed through {@linkcode MiddlewareOptions}, or a
   * generated `<anonymous-N>` placeholder. Returns an empty array before
   * {@linkcode MiddlewarePipeline.compile} runs.
   *
   * @returns The compiled stage names, positionally matching the compiled chain
   * @internal Diagnostics seam — the kernel passes these to `executeChain` so a
   * double-`next()` error can name the offending stage.
   */
  compiledNames(): readonly string[] {
    return this.#compiledNames ?? [];
  }

  /**
   * The compiled stages projected as bounded descriptors, in execution order.
   *
   * @returns Empty before {@linkcode MiddlewarePipeline.compile} runs
   * @internal Diagnostics seam — the collector captures these once, at
   * compile, so middleware nodes and stage records carry the same identity.
   * @since 0.8.0
   */
  compiledDescriptors(): readonly MiddlewareStageDescriptor[] {
    return this.#compiledDescriptors ?? [];
  }

  /**
   * Executes the compiled pipeline using classic next()-chaining.
   *
   * @param ctx - The request context
   * @param terminal - Called when all middleware have completed
   * @param observer - Optional diagnostics observer, forwarded to the shared
   * chain executor; absent performs no additional work
   * @param checkResponseShape - Whether any route can leave a failed response shape check
   * @param onLost - Told about an error of a `next()` nobody awaited
   * @throws {Error} If next() is called multiple times in a single middleware
   */
  execute(
    ctx: IRequestContext,
    terminal: () => Promise<void>,
    observer?: ChainObserver,
    checkResponseShape = false,
    onLost?: LostErrorReporter,
  ): Promise<void> {
    // Returns the chain's own promise: an `async` wrapper here would add a
    // promise and a tick to every request for nothing.
    const chain = this.#compiled ?? this.compile();
    return executeChain(
      chain,
      ctx,
      terminal,
      this.compiledNames(),
      observer,
      checkResponseShape,
      onLost,
    );
  }
}

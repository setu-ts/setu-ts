/**
 * Internal shared request bus implementation.
 *
 * INTERNAL: not exported from the barrel.
 *
 * @module
 */
import { composeBehaviorChain, describeValueKind } from '@setu-ts/common';
import type { CqrsRequest, IPipelineBehavior } from '@setu-ts/common';
import { HandlerNotFoundError } from '../errors/handler-not-found.ts';

/**
 * Internal handler adapter type (type-erased).
 */
type ErasedHandler = (request: CqrsRequest) => Promise<unknown>;

/**
 * Internal shared bus for commands and queries.
 *
 * Provides handler registration, pipeline composition, and execution.
 *
 * @since 0.1.0
 */
export class RequestBus {
  private readonly handlers = new Map<string, ErasedHandler>();
  /** The plugin option entry that declares each type's handler, for refusing a second one. */
  readonly declared: Map<string, string> = new Map();
  private behaviors: readonly IPipelineBehavior[];
  private readonly kind: 'command' | 'query';

  /**
   * Creates a new request bus.
   *
   * @param behaviors - Behaviors to apply to every execution (default: `[]`)
   * @param kind - Which bus this is, handed to every behavior
   */
  constructor(behaviors: readonly IPipelineBehavior[] = [], kind: 'command' | 'query' = 'command') {
    this.behaviors = behaviors;
    this.kind = kind;
  }

  /**
   * Replaces the behavior list.
   *
   * INTERNAL: not exported from the barrel. Used by the CqrsPlugin's `onInit`
   * hook to install the fully-resolved behavior list (instances plus factory
   * entries, in declared order). `execute` composes the pipeline per call, so
   * replacing the field takes effect on the next execution with nothing to
   * re-compose.
   *
   * @param behaviors - The new behavior list, replacing the current one
   */
  setBehaviors(behaviors: readonly IPipelineBehavior[]): void {
    this.behaviors = behaviors;
  }

  /**
   * Registers a handler for a request type.
   *
   * @param type - The request type name
   * @param handler - The handler function
   */
  registerHandler(type: string, handler: ErasedHandler): void {
    this.handlers.set(type, handler);
  }

  /**
   * Executes a request through the pipeline.
   *
   * @param request - The request to execute
   * @returns The result of the terminal handler
   * @throws {TypeError} if `request.type` is not a string
   * @throws {HandlerNotFoundError} if no handler is registered for the type
   */
  // Declared `async` so BOTH failure modes reject rather than throwing
  // synchronously. `execute` returns a promise, so a caller writing
  // `bus.execute(cmd).catch(handle)` — or `Promise.allSettled([...])` over a
  // batch — would otherwise never see these errors: the throw escapes the
  // promise chain entirely. Same correction M14c applied to
  // `KafkaBroker.request`/`respond`.
  async execute<TResult>(request: CqrsRequest): Promise<TResult> {
    if (typeof request.type !== 'string') {
      throw new TypeError(
        `CQRS request must have a string \`type\`; received ${describeValueKind(request.type)}.`,
      );
    }

    const handler = this.handlers.get(request.type);
    if (handler === undefined) {
      throw new HandlerNotFoundError(request.type);
    }

    return await (composeBehaviorChain(
      request,
      this.behaviors,
      // Async, so that a handler that throws at once still rejects `next()`.
      async () => await handler(request),
      this.kind,
    ) as Promise<TResult>);
  }

  /**
   * The number of registered handlers.
   */
  get handlerCount(): number {
    return this.handlers.size;
  }

  /**
   * Clears all registered handlers.
   */
  clear(): void {
    this.handlers.clear();
  }
}

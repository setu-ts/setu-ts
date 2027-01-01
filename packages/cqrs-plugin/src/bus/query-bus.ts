/**
 * Query bus implementation.
 *
 * @module
 */
import type { CqrsQuery, IPipelineBehavior, IQueryBus, IQueryHandler } from '@setu-ts/common';
import { RequestBus } from './request-bus.ts';

/**
 * Concrete query bus implementing {@linkcode IQueryBus}.
 *
 * @since 0.1.0
 */
export class QueryBus implements IQueryBus {
  private readonly bus: RequestBus;

  /**
   * Creates a new query bus.
   *
   * @param behaviors - Behaviors to apply to every query execution (default: `[]`)
   */
  constructor(behaviors: readonly IPipelineBehavior[] = []) {
    this.bus = new RequestBus(behaviors, 'query');
  }

  /**
   * Registers a query handler.
   *
   * @param type - The query type name
   * @param handler - The query handler
   */
  register<TQuery extends CqrsQuery, TResult>(
    type: string,
    handler: IQueryHandler<TQuery, TResult>,
  ): void {
    this.bus.registerHandler(type, (req) => Promise.resolve(handler.handle(req as TQuery)));
  }

  /**
   * Executes a query.
   *
   * @param query - The query to execute
   * @returns The handler's result
   */
  execute<TResult = unknown>(query: CqrsQuery): Promise<TResult> {
    return this.bus.execute<TResult>(query);
  }

  /**
   * Notes which plugin option declares the handler of a type.
   *
   * Internal (concrete class only, NOT on the bus interface).
   *
   * @param type - The query type name
   * @param label - The name of the declared entry
   */
  declare(type: string, label: string): void {
    this.bus.declared.set(type, label);
  }

  /**
   * The declared entry of a type. The decorator plugin asks for it, to refuse a
   * decorated second handler; a handler registered in code has none.
   *
   * Internal (concrete class only, NOT on the bus interface).
   *
   * @param type - The query type name
   * @returns The name of the entry, or `undefined`
   */
  declaredBy(type: string): string | undefined {
    return this.bus.declared.get(type);
  }

  /**
   * Replaces the behavior list.
   *
   * INTERNAL: not part of the `IQueryBus` interface.
   */
  setBehaviors(behaviors: readonly IPipelineBehavior[]): void {
    this.bus.setBehaviors(behaviors);
  }

  /**
   * The number of registered query handlers.
   *
   * INTERNAL: not part of the `IQueryBus` interface.
   */
  get handlerCount(): number {
    return this.bus.handlerCount;
  }

  /**
   * Clears all registered query handlers.
   *
   * INTERNAL: not part of the `IQueryBus` interface.
   */
  clear(): void {
    this.bus.clear();
  }
}

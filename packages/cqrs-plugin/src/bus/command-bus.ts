/**
 * Command bus implementation.
 *
 * @module
 */
import type { CqrsCommand, ICommandBus, ICommandHandler, IPipelineBehavior } from '@setu-ts/common';
import { RequestBus } from './request-bus.ts';

/**
 * Concrete command bus implementing {@linkcode ICommandBus}.
 *
 * @since 0.1.0
 */
export class CommandBus implements ICommandBus {
  private readonly bus: RequestBus;

  /**
   * Creates a new command bus.
   *
   * @param behaviors - Behaviors to apply to every command execution (default: `[]`)
   */
  constructor(behaviors: readonly IPipelineBehavior[] = []) {
    this.bus = new RequestBus(behaviors, 'command');
  }

  /**
   * Registers a command handler.
   *
   * @param type - The command type name
   * @param handler - The command handler
   */
  register<TCommand extends CqrsCommand, TResult>(
    type: string,
    handler: ICommandHandler<TCommand, TResult>,
  ): void {
    this.bus.registerHandler(type, (req) => Promise.resolve(handler.handle(req as TCommand)));
  }

  /**
   * Executes a command.
   *
   * @param command - The command to execute
   * @returns The handler's result
   */
  execute<TResult = unknown>(command: CqrsCommand): Promise<TResult> {
    return this.bus.execute<TResult>(command);
  }

  /**
   * Notes which plugin option declares the handler of a type.
   *
   * Internal (concrete class only, NOT on the bus interface).
   *
   * @param type - The command type name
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
   * @param type - The command type name
   * @returns The name of the entry, or `undefined`
   */
  declaredBy(type: string): string | undefined {
    return this.bus.declared.get(type);
  }

  /**
   * Replaces the behavior list.
   *
   * INTERNAL: not part of the `ICommandBus` interface.
   */
  setBehaviors(behaviors: readonly IPipelineBehavior[]): void {
    this.bus.setBehaviors(behaviors);
  }

  /**
   * The number of registered command handlers.
   *
   * INTERNAL: not part of the `ICommandBus` interface.
   */
  get handlerCount(): number {
    return this.bus.handlerCount;
  }

  /**
   * Clears all registered command handlers.
   *
   * INTERNAL: not part of the `ICommandBus` interface.
   */
  clear(): void {
    this.bus.clear();
  }
}
